/**
 * Email — the company's inbox and outbox.
 *
 * Two directions, one safety model:
 *
 *  OUT. An agent never reaches the network. It writes one JSON file into
 *       `<hive>/company/outbox_mail/` and this module decides what happens to it:
 *       in 'draft' mode (the default) it is rendered to an .eml file and NOTHING
 *       is sent; in 'send' mode it goes out only if the recipient's domain is on
 *       the allowlist and the hourly cap has room. Every outcome — sent, drafted,
 *       refused — is appended to `company/mail_log.md`, so the record is the same
 *       whether or not a message left the building.
 *
 *  IN.  IMAP is polled for unseen mail. Each new message is written to
 *       `company/inbox_mail/` and announced to the CEO Agent as a hive message,
 *       so it reaches the floor the same way a Slack message or a webhook does.
 *
 * The password is read through the injected `getSecret` (OS-encrypted store); it
 * is never written to a file, a log line, or a hive message.
 *
 * Runs in the Electron main process; no electron import, so it can be tested as
 * a plain Node module.
 */
import { createTransport, type Transporter } from 'nodemailer';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import {
  appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync
} from 'node:fs';
import { join } from 'node:path';

export type MailSendMode = 'draft' | 'send';

export interface MailSettings {
  enabled: boolean;
  /** The mailbox address — also the SMTP/IMAP username. */
  address: string;
  smtpHost: string;
  smtpPort: number;
  imapHost: string;
  imapPort: number;
  /** 'draft' writes an .eml and sends nothing. The default, deliberately. */
  mode: MailSendMode;
  /** Domains an agent may write to. Empty = nothing may be sent. */
  allowedDomains: string[];
  /** Cap on messages actually sent per rolling hour. */
  maxPerHour: number;
  /** Poll the inbox for new mail. */
  readInbox: boolean;
  /** Also upload drafts to the mailbox's own Drafts folder, so they show up in
   *  Gmail (or any client) instead of only as a local .eml file. */
  serverDrafts: boolean;
}

export const DEFAULT_MAIL_SETTINGS: MailSettings = {
  enabled: false,
  address: '',
  smtpHost: 'smtp.gmail.com',
  smtpPort: 465,
  imapHost: 'imap.gmail.com',
  imapPort: 993,
  mode: 'draft',
  allowedDomains: [],
  maxPerHour: 20,
  readInbox: true,
  serverDrafts: true
};

/** One outgoing message, as an agent writes it. */
interface OutgoingRequest {
  to?: unknown;
  subject?: unknown;
  body?: unknown;
  /** Set by the CEO Agent once the human approved this specific message. */
  approved?: unknown;
  /** Free text the log keeps — which deal or ticket this belongs to. */
  context?: unknown;
}

export interface MailDeps {
  /** The hive root, or null when no hive is open. */
  root: () => string | null;
  /** Current settings (read fresh each tick — the user can change them live). */
  settings: () => MailSettings;
  /** The mailbox password / Gmail app password. */
  password: () => string | undefined;
  /** Announce something to the floor (a hive message to the CEO Agent). */
  announce: (subject: string, body: string) => void;
  /** Structured event for the activity log. */
  log?: (event: Record<string, unknown>) => void;
  /** Why a message was sent, drafted or refused (src/main/audit.ts). */
  audit?: (entry: {
    action: string; actor: 'ceo-human' | 'ceo-agent' | 'agent' | 'watchers' | 'schedule' | 'system';
    subject?: string; evidence?: Record<string, string | number | boolean | null>;
    rule?: string; reason?: string; allowed?: boolean; by?: string; ts: number;
  }) => void;
}

/** How many new messages one poll may hand to the floor. A real mailbox can hold
 *  thousands of unread messages, and "unseen" alone would march every one of them
 *  into the CEO Agent's inbox at real cost. With the cutoff below, the floor only
 *  ever sees mail that arrived AFTER email was switched on — newest first, this
 *  many at a time. */
const MAX_PER_POLL = 5;

const OUTBOX = 'outbox_mail';
/** A second place the CEO Agent writes replies to. It is told to use
 *  `outbox_mail/`, and mostly does — but when it is drafting rather than sending
 *  it reaches for a drafts folder of its own, and those letters then reached
 *  nobody: not the mailbox, not the log, not the user's Gmail. Watching the
 *  folder costs nothing and turns a prompt-shaped failure into a draft. Anything
 *  found here is treated as UNAPPROVED whatever it says, because this is the path
 *  the agent uses precisely when it has not asked the CEO yet. */
const AGENT_DRAFTS = 'mail_drafts';
const INBOX = 'inbox_mail';
const LOG = 'mail_log.md';
/** The inbox cutoff + handled ids, so a restart does not re-announce old mail. */
const STATE = '.mail-state.json';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Extensions a request may use. See parseRequest for why this is not just JSON. */
const REQUEST_EXTENSIONS = ['.json', '.md', '.txt'];

/** Pull the address out of `"Name" <someone@example.com>` as well as a bare one. */
function addressOf(value: string): string {
  const angled = value.match(/<([^>]+)>/);
  return (angled ? angled[1] : value).trim();
}

/**
 * Read one outgoing request, in JSON or in the header-block form.
 *
 * The documented shape is JSON, and the prompt says so — but a model drafting a
 * letter writes a letter, and the first real run produced three perfectly good
 * replies as `.md` files with a `To:/Subject:` header block, which the harness
 * then ignored because they were not `.json`. Refusing them taught nobody
 * anything: the mail simply did not go, with no error anywhere a human looks.
 * So both forms are accepted and the looser one is logged, which keeps the drift
 * visible without costing the message.
 */
export function parseRequest(text: string): (OutgoingRequest & { loose?: boolean }) | null {
  try {
    const json = JSON.parse(text) as OutgoingRequest;
    if (json && typeof json === 'object') return json;
  } catch { /* not JSON — try the header-block form below */ }

  const lines = text.split(/\r?\n/);
  const headers: Record<string, string> = {};
  const unquote = (v: string): string => v.replace(/^["'](.*)["']$/, '$1').trim();
  let i = 0;
  for (; i < lines.length; i++) {
    const raw = lines[i].trim();
    // A model writes a letter, not a record: it opens with a markdown title and
    // separates the headers from the body with a rule. Skip both rather than
    // treat the first one as the end of the headers.
    if (!Object.keys(headers).length && (raw.startsWith('#') || /^-{3,}$/.test(raw) || !raw)) continue;
    const line = raw.replace(/^[-*]\s+/, '');              // tolerate a markdown bullet
    if (!line) break;
    // Keys may carry a space ("Matched record:"), so allow one and normalise it.
    const m = line.match(/^([A-Za-z][A-Za-z -]{0,30}?)\s*:\s*(.*)$/);
    if (!m) break;
    headers[m[1].toLowerCase().replace(/\s+/g, '-')] = unquote(m[2]);
  }
  const to = headers['to'];
  if (!to) return null;
  // Past the headers, drop a leading rule and any blank lines before the letter.
  while (i < lines.length && (!lines[i].trim() || /^-{3,}$/.test(lines[i].trim()))) i++;
  const body = lines.slice(i).join('\n').trim();
  if (!body) return null;
  const approvedRaw = (headers['approved'] ?? headers['approved-by'] ?? '').toLowerCase();
  // `Re: "their subject"` is how a reply draft names what it answers.
  const re = headers['re'];
  const subject = headers['subject'] ?? (re ? (/^re:/i.test(re) ? re : `Re: ${re}`) : '');
  return {
    to: addressOf(to),
    subject,
    body,
    context: headers['context'] ?? headers['matched-record'] ?? headers['matched'],
    // "Approved-by: CEO" is the same claim as `"approved": true` — a human said
    // yes. It is not a weaker gate: draft mode, the allowlist and the hourly cap
    // all still apply after this.
    approved: approvedRaw === 'true' || approvedRaw === 'yes' || approvedRaw === 'ceo',
    loose: true
  };
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/** `.eml` for a drafted message — openable in any mail client. */
function renderEml(from: string, to: string, subject: string, body: string): string {
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Date: ${new Date().toUTCString()}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    body,
    ''
  ].join('\n');
}

export class MailService {
  private sentAt: number[] = [];
  private imap: ImapFlow | null = null;
  private polling = false;
  private timer: NodeJS.Timeout | null = null;
  private seenUids = new Set<number>();

  /** The cutoff and handled ids, read from disk so a restart keeps its place. */
  private state(): { since: string; handled: string[] } {
    const root = this.deps.root();
    const fresh = { since: new Date().toISOString(), handled: [] as string[] };
    if (!root) return fresh;
    try {
      const raw = JSON.parse(readFileSync(join(root, 'company', STATE), 'utf8')) as
        { since?: unknown; handled?: unknown };
      return {
        since: typeof raw.since === 'string' ? raw.since : fresh.since,
        handled: Array.isArray(raw.handled) ? raw.handled.filter((x): x is string => typeof x === 'string') : []
      };
    } catch {
      // First run: the cutoff starts at NOW, so switching email on never drags a
      // mailbox's whole history onto the floor.
      this.writeState(fresh);
      return fresh;
    }
  }

  private writeState(next: { since: string; handled: string[] }): void {
    const root = this.deps.root();
    if (!root) return;
    // Bounded: the cutoff does the real work; the ids only cover the edge where
    // two messages share a timestamp.
    const trimmed = { since: next.since, handled: next.handled.slice(-200) };
    try {
      mkdirSync(join(root, 'company'), { recursive: true });
      writeFileSync(join(root, 'company', STATE), JSON.stringify(trimmed, null, 2), 'utf8');
    } catch { /* best-effort */ }
  }

  constructor(private deps: MailDeps) {}

  private dir(name: string): string | null {
    const root = this.deps.root();
    if (!root) return null;
    const p = join(root, 'company', name);
    mkdirSync(p, { recursive: true });
    return p;
  }

  /** Append one line to the human-readable mail log. */
  private record(line: string): void {
    const root = this.deps.root();
    if (!root) return;
    const p = join(root, 'company', LOG);
    const header = existsSync(p) ? '' : '# Mail log\n\n_Every message this company sent, drafted, or refused._\n\n';
    try { appendFileSync(p, `${header}- ${new Date().toISOString()} — ${line}\n`, 'utf8'); } catch { /* best-effort */ }
  }

  /** Is this recipient allowed, and is there room under the hourly cap? */
  private gate(to: string): { ok: true } | { ok: false; reason: string } {
    const s = this.deps.settings();
    if (!EMAIL_RE.test(to)) return { ok: false, reason: `"${to}" is not a valid email address` };
    const domain = to.split('@')[1]?.toLowerCase() ?? '';
    const allowed = s.allowedDomains.map((d) => d.toLowerCase().replace(/^@/, ''));
    if (!allowed.includes(domain)) {
      return { ok: false, reason: `${domain} is not on the allowed-domains list` };
    }
    const hourAgo = Date.now() - 3_600_000;
    this.sentAt = this.sentAt.filter((t) => t > hourAgo);
    if (this.sentAt.length >= s.maxPerHour) {
      return { ok: false, reason: `hourly cap of ${s.maxPerHour} messages is used up` };
    }
    return { ok: true };
  }

  private transport(): Transporter | null {
    const s = this.deps.settings();
    const pass = this.deps.password();
    if (!s.address || !pass) return null;
    return createTransport({
      host: s.smtpHost,
      port: s.smtpPort,
      secure: s.smtpPort === 465,
      auth: { user: s.address, pass }
    });
  }

  /** Process every request an agent has written, in either folder. */
  async drainOutbox(): Promise<number> {
    const out = await this.drainDir(OUTBOX, false);
    const drafts = await this.drainDir(AGENT_DRAFTS, true);
    return out + drafts;
  }

  /** @param draftsOnly force every request found here to be unapproved. */
  private async drainDir(dirName: string, draftsOnly: boolean): Promise<number> {
    const dir = this.dir(dirName);
    if (!dir) return 0;
    mkdirSync(join(dir, '.done'), { recursive: true });
    let handled = 0;
    for (const file of readdirSync(dir)) {
      if (!REQUEST_EXTENSIONS.some((ext) => file.endsWith(ext))) continue;
      const full = join(dir, file);
      let req: OutgoingRequest & { loose?: boolean };
      try {
        const parsed = parseRequest(readFileSync(full, 'utf8'));
        if (!parsed) throw new Error('neither JSON nor a To:/Subject: header block');
        req = parsed;
      } catch {
        this.record(`refused a malformed request (${file})`);
        try { renameSync(full, join(dir, '.done', `bad-${file}`)); } catch { /* noop */ }
        continue;
      }
      if (req.loose && !draftsOnly) {
        this.record(`accepted ${file} as a header-block request (JSON is the documented form)`);
      }
      if (draftsOnly) req.approved = false;
      await this.handleRequest(req, file);
      try { renameSync(full, join(dir, '.done', file)); } catch { /* noop */ }
      handled++;
    }
    return handled;
  }

  private async handleRequest(req: OutgoingRequest, file: string): Promise<void> {
    const s = this.deps.settings();
    const to = str(req.to);
    const subject = str(req.subject) || '(no subject)';
    const body = str(req.body);
    const context = str(req.context);
    const suffix = context ? ` [${context}]` : '';

    if (!to || !body) {
      this.record(`refused ${file}: it needs both "to" and "body"`);
      return;
    }

    // Draft mode is the default and it is absolute: nothing reaches the network,
    // whatever the request says. The .eml is the deliverable.
    if (s.mode !== 'send') {
      this.writeDraft(to, subject, body);
      await this.appendServerDraft(to, subject, body);
      this.record(`drafted to ${to} — "${subject}"${suffix} (draft mode; nothing was sent)`);
      this.deps.announce(
        `Email drafted for ${to}`,
        `A draft to ${to} with the subject "${subject}" is written to company/${OUTBOX}/drafts/. `
        + 'Email is in DRAFT mode, so nothing was sent. Tell the CEO it is ready and that sending '
        + 'needs Settings → Email switched to send mode.'
      );
      return;
    }

    if (req.approved !== true) {
      this.writeDraft(to, subject, body);
      await this.appendServerDraft(to, subject, body);
      this.record(`held a message to ${to} — "${subject}"${suffix}: it was not marked approved`);
      this.deps.audit?.({
        ts: Date.now(), action: 'email send', actor: 'system', by: 'mail', allowed: false,
        subject: to, evidence: { subject }, rule: 'needs CEO approval',
        reason: 'the request was not marked approved, so it was kept as a draft'
      });
      this.deps.announce(
        `Email to ${to} was NOT sent`,
        'The request had no "approved": true field, so it was held as a draft. Ask the CEO to approve '
        + 'it in plain words, then write the request again with "approved": true.'
      );
      return;
    }

    const gate = this.gate(to);
    if (!gate.ok) {
      this.writeDraft(to, subject, body);
      await this.appendServerDraft(to, subject, body);
      this.record(`refused a message to ${to} — "${subject}"${suffix}: ${gate.reason}`);
      this.deps.audit?.({
        ts: Date.now(), action: 'email send', actor: 'system', by: 'mail', allowed: false,
        subject: to, evidence: { subject }, rule: 'send gate', reason: gate.reason
      });
      this.deps.announce(
        `Email to ${to} was refused`,
        `It was held as a draft because ${gate.reason}. Tell the CEO; this is theirs to change in `
        + 'Settings → Email, not something you can work around.'
      );
      return;
    }

    const transport = this.transport();
    if (!transport) {
      this.record(`could not send to ${to} — "${subject}"${suffix}: the mailbox is not configured`);
      return;
    }
    try {
      await transport.sendMail({ from: s.address, to, subject, text: body });
      this.sentAt.push(Date.now());
      this.record(`SENT to ${to} — "${subject}"${suffix}`);
      this.deps.audit?.({
        ts: Date.now(), action: 'email sent', actor: 'ceo-human', by: 'mail',
        subject: to, evidence: { subject, context: context || null },
        rule: 'approved by the CEO, recipient on the allowed list'
      });
      this.deps.log?.({ kind: 'mail-sent', to, subject });
      this.deps.announce(
        `Email sent to ${to}`,
        `Subject: "${subject}". It is in company/${LOG}. Record the decision and update the related `
        + 'deal or ticket.'
      );
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      this.writeDraft(to, subject, body);
      this.record(`FAILED to send to ${to} — "${subject}"${suffix}: ${why}`);
      this.deps.announce(`Email to ${to} failed`, `The mail server refused it: ${why}. The text is saved as a draft.`);
    } finally {
      transport.close();
    }
  }

  /** Upload a draft to the mailbox's Drafts folder (IMAP APPEND with the \\Draft
   *  flag). This is what makes a drafted reply visible where the user actually
   *  looks — their mail client — rather than only in a local file they would have
   *  to be told about. Best-effort: a failure leaves the local .eml as the record. */
  private async appendServerDraft(to: string, subject: string, body: string): Promise<void> {
    const s = this.deps.settings();
    const pass = this.deps.password();
    if (!s.serverDrafts || !s.address || !pass) return;
    const client = new ImapFlow({
      host: s.imapHost, port: s.imapPort, secure: true,
      auth: { user: s.address, pass }, logger: false
    });
    try {
      await client.connect();
      // Gmail names it '[Gmail]/Drafts'; other servers just 'Drafts'. Ask the
      // server which mailbox is the drafts one instead of guessing a name.
      let box = 'Drafts';
      try {
        for (const m of await client.list()) {
          if ((m.specialUse === '\\Drafts') || /(^|\/)drafts$/i.test(m.path)) { box = m.path; break; }
        }
      } catch { /* fall back to 'Drafts' */ }
      await client.append(box, renderEml(s.address, to, subject, body), ['\\Draft']);
      console.log(`[mail] draft for ${to} saved to ${box}`);
    } catch (e) {
      console.error('[mail] could not save the draft to the server:', e instanceof Error ? e.message : e);
    } finally {
      try { await client.logout(); } catch { /* already gone */ }
    }
  }

  private writeDraft(to: string, subject: string, body: string): void {
    const dir = this.dir(OUTBOX);
    if (!dir) return;
    const drafts = join(dir, 'drafts');
    mkdirSync(drafts, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const name = `${stamp}-${to.replace(/[^a-z0-9]+/gi, '-').slice(0, 40)}.eml`;
    try {
      writeFileSync(join(drafts, name), renderEml(this.deps.settings().address || 'aegis@localhost', to, subject, body), 'utf8');
    } catch { /* best-effort */ }
  }

  // ── inbound ────────────────────────────────────────────────────────────────

  /** Fetch unseen mail and hand each message to the floor. */
  async pollInbox(): Promise<number> {
    const s = this.deps.settings();
    const pass = this.deps.password();
    if (!s.enabled || !s.readInbox || !s.address) return 0;
    if (!pass) {
      // The one failure that looks exactly like "no new mail": a mailbox that is
      // configured and switched on, with no password the app can decrypt. Say so
      // once per poll rather than returning a quiet zero.
      console.error('[mail] no usable password for', s.address, '— set it again in Settings → Connections → Email');
      return 0;
    }
    if (this.polling) return 0;                       // a slow fetch must not stack
    this.polling = true;
    let delivered = 0;
    const client = new ImapFlow({
      host: s.imapHost,
      port: s.imapPort,
      secure: true,
      auth: { user: s.address, pass },
      logger: false
    });
    try {
      await client.connect();
      this.imap = client;
      const lock = await client.getMailboxLock('INBOX');
      try {
        const st = this.state();
        const cutoff = new Date(st.since);
        const handled = new Set(st.handled);
        // Only mail that arrived AFTER email was switched on, newest first, a few
        // at a time. `since` is a server-side filter, so a mailbox with thousands
        // of messages costs one cheap search instead of a full walk.
        //
        // Deliberately NOT filtered on \Seen. That was the first version and it
        // had the mailbox's owner as a silent competitor: open the message in
        // Gmail before the poll ran and the agent never saw it, which looks
        // exactly like the feature being broken. Our own cutoff plus the handled
        // ids decide what is new here — the read state belongs to the human.
        const batch: { uid: number; source: Buffer; date: Date }[] = [];
        for await (const msg of client.fetch({ since: cutoff }, { source: true, uid: true, envelope: true })) {
          if (!msg.source) continue;                  // fetch returned no body
          if (this.seenUids.has(msg.uid) || handled.has(String(msg.uid))) continue;
          const date = msg.envelope?.date ? new Date(msg.envelope.date) : new Date();
          if (date <= cutoff) continue;
          batch.push({ uid: msg.uid, source: msg.source, date });
        }
        batch.sort((a, b) => b.date.getTime() - a.date.getTime());
        let newest = cutoff;
        for (const msg of batch.slice(0, MAX_PER_POLL)) {
          this.seenUids.add(msg.uid);
          handled.add(String(msg.uid));
          if (msg.date > newest) newest = msg.date;
          const parsed = await simpleParser(msg.source);
          const from = parsed.from?.text ?? 'unknown sender';
          const subject = parsed.subject ?? '(no subject)';
          const text = (parsed.text ?? '').trim().slice(0, 4000);
          this.writeInbound(from, subject, text);
          this.deps.announce(
            `New email from ${from}`,
            `Subject: "${subject}"\n\n${text}\n\n`
            + `The full message is in company/${INBOX}/. Work out which customer, deal or ticket it `
            + 'belongs to (crm_deals.csv, support_tickets.csv), handle it, and draft any reply for the '
            + 'CEO to approve before it goes out.'
          );
          this.deps.log?.({ kind: 'mail-received', from, subject });
          delivered++;
        }
        if (batch.length) {
          this.writeState({ since: newest.toISOString(), handled: [...handled] });
          if (batch.length > MAX_PER_POLL) {
            this.record(`held ${batch.length - MAX_PER_POLL} further new message(s) for the next poll`);
          }
        }
      } finally {
        lock.release();
      }
    } catch (e) {
      // A mailbox that is down must never take the floor down with it.
      console.error('[mail] inbox poll failed:', e instanceof Error ? e.message : e);
    } finally {
      try { await client.logout(); } catch { /* already gone */ }
      this.imap = null;
      this.polling = false;
    }
    return delivered;
  }

  private writeInbound(from: string, subject: string, text: string): void {
    const dir = this.dir(INBOX);
    if (!dir) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const name = `${stamp}-${from.replace(/[^a-z0-9]+/gi, '-').slice(0, 40)}.md`;
    const doc = `# ${subject}\n\n- From: ${from}\n- Received: ${new Date().toISOString()}\n\n${text}\n`;
    try { writeFileSync(join(dir, name), doc, 'utf8'); } catch { /* best-effort */ }
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────

  /** Start the outbox drain + inbox poll loop. Safe to call repeatedly. */
  start(intervalMs = 60_000): void {
    this.stop();
    if (!this.deps.settings().enabled) return;
    const s = this.deps.settings();
    console.log(`[mail] started for ${s.address || '(no address)'} — mode ${s.mode}, inbox ${s.readInbox ? 'on' : 'off'}`);
    const tick = async (): Promise<void> => {
      try {
        const sent = await this.drainOutbox();
        if (sent) console.log(`[mail] handled ${sent} outgoing request(s)`);
      } catch (e) { console.error('[mail] outbox:', e); }
      try {
        const got = await this.pollInbox();
        if (got) console.log(`[mail] ${got} new message(s) handed to the floor`);
      } catch (e) { console.error('[mail] inbox:', e); }
    };
    void tick();
    this.timer = setInterval(() => void tick(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    const client = this.imap;
    this.imap = null;
    if (client) { void client.logout().catch(() => undefined); }
  }

  /** Prove the settings work, without sending anything. Used by the Settings test button. */
  async verify(): Promise<{ ok: boolean; smtp?: string; imap?: string; error?: string }> {
    const s = this.deps.settings();
    const pass = this.deps.password();
    if (!s.address || !pass) return { ok: false, error: 'address and password are required' };
    const result: { ok: boolean; smtp?: string; imap?: string; error?: string } = { ok: true };
    const transport = this.transport();
    try {
      await transport?.verify();
      result.smtp = 'ok';
    } catch (e) {
      result.ok = false;
      result.smtp = e instanceof Error ? e.message : String(e);
    } finally {
      transport?.close();
    }
    const client = new ImapFlow({
      host: s.imapHost, port: s.imapPort, secure: true,
      auth: { user: s.address, pass }, logger: false
    });
    try {
      await client.connect();
      result.imap = 'ok';
      await client.logout();
    } catch (e) {
      result.ok = false;
      result.imap = e instanceof Error ? e.message : String(e);
    }
    return result;
  }
}
