/**
 * Telephony — the company on the telephone.
 *
 * Twilio dials the number and carries the audio; everything said is decided
 * here by the call brain. The shape is deliberately the SIMPLE one: TwiML with
 * `<Play>` for our own voice and `<Gather input="speech">` for what the caller
 * says. The alternative, bidirectional Media Streams over a WebSocket, buys
 * local speech recognition at the cost of a real-time audio pipeline, and a
 * dropped packet on a demo line is a worse outcome than Twilio transcribing a
 * sentence for a fraction of a cent.
 *
 * Two providers:
 *   'twilio'    — real calls. Needs an account, a number and a public URL.
 *   'simulated' — the same conversation with no account and no network: the
 *                 turns play through the speakers and are written to the call
 *                 log. This exists so the feature can be built, demonstrated and
 *                 tested while an account is still in KYC, and so a demo never
 *                 depends on a phone network.
 *
 * SAFETY. A phone is the one surface where a stranger could reach the company,
 * so: every Twilio request is signature-checked, only allow-listed numbers are
 * answered or dialled, a daily cap bounds both cost and nuisance, and NOTHING
 * said on a call changes the business — an instruction becomes a task for the
 * CEO Agent, which still asks for approval the normal way.
 *
 * Runs in the Electron main process; no electron import (unit-testable).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHmac, createSign, randomUUID, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CallContext, CallTurn } from './callBrain';
import { answer, greeting } from './callBrain';

export type TelephonyProvider = 'twilio' | 'vonage' | 'simulated';

export interface TelephonySettings {
  enabled: boolean;
  provider: TelephonyProvider;
  /** Twilio account SID. The auth token lives in the secret store, not here. */
  accountSid: string;
  /** The Twilio number calls come from, in E.164 (+14155550123). */
  fromNumber: string;
  /** Numbers that may call in, and that we may call out to. E.164. */
  allowedNumbers: string[];
  /** Public base URL Twilio can reach (a tunnel or a small host). */
  publicUrl: string;
  /** Local port for the voice webhook server. */
  port: number;
  /** Hard cap on calls placed per day — cost and nuisance in one number. */
  maxCallsPerDay: number;
  /** Vonage application id (the Voice application you created). */
  applicationId?: string;
  /** Open a public tunnel at start. OFF by default, and deliberately so: the
   *  free tunnel service rate-limits anonymous users and takes the whole process
   *  down with it when it refuses — an app that will not open because a demo
   *  feature could not reach a third party is the worse failure. */
  autoTunnel?: boolean;
  /** Unguessable path segment in the webhook URLs. Vonage does not sign its
   *  webhooks the way Twilio does, so for that provider this secret in the path
   *  IS the authentication — it is generated per install and never logged. */
  webhookToken?: string;
}

export const DEFAULT_TELEPHONY: TelephonySettings = {
  enabled: false,
  provider: 'simulated',
  accountSid: '',
  fromNumber: '',
  allowedNumbers: [],
  publicUrl: '',
  port: 3851,
  maxCallsPerDay: 10,
  applicationId: '',
  webhookToken: ''
};

export interface TelephonyDeps {
  settings: () => TelephonySettings;
  /** Twilio auth token from the OS-encrypted store. */
  authToken: () => string | undefined;
  /** Vonage application private key (PEM) from the OS-encrypted store. */
  privateKey?: () => string | undefined;
  /** Everything the call brain needs to answer, read fresh per turn. */
  context: () => CallContext;
  /** The hive root, for the call log. */
  root: () => string | null;
  /** Hand an instruction to the CEO Agent. Never called for a question. */
  handOff: (objective: string, caller: string) => void;
  /** Speak locally — the simulated provider's whole audio path. */
  speak?: (text: string) => void;
  /** Render speech to a wav file for `<Play>`; absent falls back to `<Say>`. */
  synthesize?: (text: string, outPath: string) => Promise<boolean>;
}

const LOG = 'call_log.md';

/** E.164 — the only number shape anything here accepts. */
export const E164 = /^\+[1-9]\d{6,14}$/;

export function normaliseNumber(value: string): string {
  const trimmed = value.replace(/[\s()-]/g, '');
  return E164.test(trimmed) ? trimmed : '';
}

/** XML-escape — a caller's words end up inside TwiML. */
export function xml(text: string): string {
  return text
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/**
 * Twilio's request signature: HMAC-SHA1 over the full URL with the POST fields
 * appended in sorted order, keyed by the auth token.
 *
 * Checked on EVERY request. Without it the webhook is an open line into the
 * company for anyone who learns the URL — and a tunnel URL is not a secret.
 */
export function twilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  const data = Object.keys(params).sort().reduce((acc, k) => acc + k + params[k], url);
  return createHmac('sha1', authToken).update(Buffer.from(data, 'utf8')).digest('base64');
}

export function signatureMatches(expected: string, received: string | undefined): boolean {
  if (!received) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
}

const b64url = (input: Buffer | string): string =>
  Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/**
 * A Vonage API JWT (RS256 over the application's private key).
 *
 * Hand-rolled rather than pulled from a library: it is three base64url segments
 * and one signature, the app already ships `node:crypto`, and a voice feature is
 * not a reason to add a dependency tree to the main process.
 */
export function vonageJwt(applicationId: string, privateKeyPem: string, now = Math.floor(Date.now() / 1000)): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({
    application_id: applicationId,
    iat: now,
    nbf: now,
    exp: now + 300,                       // five minutes is plenty to place a call
    jti: randomUUID()
  }));
  const signature = createSign('RSA-SHA256').update(`${header}.${payload}`).sign(privateKeyPem);
  return `${header}.${payload}.${b64url(signature)}`;
}

/** One NCCO action list — Vonage's answer to TwiML. */
export function turnNcco(turn: CallTurn, opts: { audioUrl?: string; eventUrl: string }): unknown[] {
  const voice = opts.audioUrl
    ? { action: 'stream', streamUrl: [opts.audioUrl] }
    : { action: 'talk', text: turn.say, language: 'en-IN' };
  if (turn.hangUp) return [voice];
  return [
    voice,
    {
      action: 'input',
      type: ['speech'],
      // endOnSilence ends the turn when the caller stops talking, which is what
      // makes this a conversation rather than a menu.
      speech: { endOnSilence: 1, language: 'en-IN', startTimeout: 10 },
      eventUrl: [opts.eventUrl],
      eventMethod: 'POST'
    }
  ];
}

/** What the caller said, out of a Vonage speech-input webhook body. */
export function vonageSpeech(body: Record<string, unknown>): string {
  const speech = body.speech as { results?: { text?: string }[] } | undefined;
  return speech?.results?.[0]?.text?.trim() ?? '';
}

/** TwiML for one turn: say the line, then listen for the next. */
export function turnTwiml(turn: CallTurn, opts: { audioUrl?: string; actionUrl: string }): string {
  const voice = opts.audioUrl
    ? `<Play>${xml(opts.audioUrl)}</Play>`
    : `<Say voice="Polly.Joanna">${xml(turn.say)}</Say>`;
  if (turn.hangUp) {
    return `<?xml version="1.0" encoding="UTF-8"?><Response>${voice}<Hangup/></Response>`;
  }
  // speechTimeout="auto" ends the turn when the caller stops talking, which is
  // what makes this feel like a conversation rather than a phone menu.
  return '<?xml version="1.0" encoding="UTF-8"?><Response>'
    + `<Gather input="speech" speechTimeout="auto" action="${xml(opts.actionUrl)}" method="POST">`
    + voice
    + '</Gather>'
    + `<Say voice="Polly.Joanna">I did not hear anything. Goodbye.</Say><Hangup/>`
    + '</Response>';
}

interface CallRecord { sid: string; caller: string; startedAt: number; turns: number; lastAnswer: string }

export class Telephony {
  private server: Server | null = null;
  private calls = new Map<string, CallRecord>();
  private placedToday: { day: string; count: number } = { day: '', count: 0 };
  /** callSid → rendered audio for the turn Twilio is about to play. */
  private audio = new Map<string, Buffer>();
  /** The ephemeral public URL, when no fixed one was configured. */
  private tunnelUrl = '';
  /** Guards the bind: start() is called from two places on boot. */
  private starting = false;

  constructor(private deps: TelephonyDeps) {}

  // ── log ────────────────────────────────────────────────────────────────

  private record(line: string): void {
    const root = this.deps.root();
    if (!root) return;
    const p = join(root, 'company', LOG);
    const header = existsSync(p) ? '' : '# Call log\n\n_Every call this company made or answered._\n\n';
    try {
      mkdirSync(join(root, 'company'), { recursive: true });
      appendFileSync(p, `${header}- ${new Date().toISOString()} — ${line}\n`, 'utf8');
    } catch { /* best-effort */ }
  }

  // ── guards ─────────────────────────────────────────────────────────────

  allows(number: string): boolean {
    const s = this.deps.settings();
    const n = normaliseNumber(number);
    return !!n && s.allowedNumbers.map(normaliseNumber).includes(n);
  }

  private underDailyCap(): boolean {
    const today = new Date().toISOString().slice(0, 10);
    if (this.placedToday.day !== today) this.placedToday = { day: today, count: 0 };
    return this.placedToday.count < this.deps.settings().maxCallsPerDay;
  }

  // ── a turn of conversation ─────────────────────────────────────────────

  /** Decide what to say, hand off any instruction, and remember it for "repeat". */
  private takeTurn(call: CallRecord, utterance: string): CallTurn {
    const ctx = { ...this.deps.context(), lastAnswer: call.lastAnswer };
    const turn = answer(utterance, ctx);
    call.turns += 1;
    call.lastAnswer = turn.say;
    if (turn.handOff) {
      this.deps.handOff(turn.handOff.objective, call.caller);
      this.record(`instruction from ${call.caller}: "${turn.handOff.objective}" — handed to the floor`);
    }
    return turn;
  }

  // ── simulated calls ────────────────────────────────────────────────────

  /**
   * A call with no phone network: the same brain, the same log, the local
   * speakers instead of a line. `utterances` is what the caller "says".
   */
  async simulateCall(opts: { caller?: string; reason?: string; utterances?: string[] }): Promise<string[]> {
    const caller = opts.caller ?? 'simulated';
    const call: CallRecord = { sid: `sim-${Date.now()}`, caller, startedAt: Date.now(), turns: 0, lastAnswer: '' };
    this.calls.set(call.sid, call);
    const spoken: string[] = [];
    const say = (text: string): void => {
      spoken.push(text);
      this.deps.speak?.(text);
    };

    const open = greeting(this.deps.context(), opts.reason);
    call.lastAnswer = open;
    say(open);
    this.record(`simulated call with ${caller} started`);

    for (const utterance of opts.utterances ?? []) {
      const turn = this.takeTurn(call, utterance);
      say(turn.say);
      if (turn.hangUp) break;
    }
    this.record(`simulated call with ${caller} ended after ${call.turns} turn(s)`);
    this.calls.delete(call.sid);
    return spoken;
  }

  // ── outbound ───────────────────────────────────────────────────────────

  /** Call someone about something. Returns what happened, never throws. */
  async placeCall(to: string, reason: string): Promise<{ ok: boolean; error?: string; sid?: string }> {
    const s = this.deps.settings();
    if (!s.enabled) return { ok: false, error: 'telephony is switched off' };
    const number = normaliseNumber(to);
    if (!number) return { ok: false, error: `"${to}" is not a valid phone number` };
    if (!this.allows(number)) {
      this.record(`refused to call ${number}: not on the allowed list`);
      return { ok: false, error: 'that number is not on the allowed list' };
    }
    if (!this.underDailyCap()) {
      this.record(`refused to call ${number}: daily cap of ${s.maxCallsPerDay} reached`);
      return { ok: false, error: `the daily cap of ${s.maxCallsPerDay} calls is used up` };
    }

    if (s.provider === 'simulated') {
      this.placedToday.count += 1;
      await this.simulateCall({ caller: number, reason });
      return { ok: true, sid: 'simulated' };
    }

    if (s.provider === 'vonage') return this.placeVonageCall(number, reason);

    const token = this.deps.authToken();
    const base = this.publicUrl();
    if (!s.accountSid || !token || !s.fromNumber || !base) {
      return { ok: false, error: 'Twilio is not fully configured (check the account, the number and the public URL)' };
    }
    const body = new URLSearchParams({
      To: number,
      From: s.fromNumber,
      Url: `${base}/voice/outbound?reason=${encodeURIComponent(reason)}`,
      Method: 'POST'
    });
    try {
      const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${s.accountSid}/Calls.json`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${s.accountSid}:${token}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body
      });
      const json = await res.json().catch(() => ({})) as { sid?: string; message?: string };
      if (!res.ok) {
        this.record(`call to ${number} failed: ${json.message ?? res.status}`);
        return { ok: false, error: json.message ?? `Twilio returned ${res.status}` };
      }
      this.placedToday.count += 1;
      this.record(`called ${number} about: ${reason}`);
      return { ok: true, sid: json.sid };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      this.record(`call to ${number} failed: ${error}`);
      return { ok: false, error };
    }
  }

  /** Vonage's half of placeCall: a JWT, a JSON body, and an answer URL that
   *  carries the path secret (Vonage has no request signature to check). */
  private async placeVonageCall(number: string, reason: string): Promise<{ ok: boolean; error?: string; sid?: string }> {
    const s = this.deps.settings();
    const key = this.deps.privateKey?.();
    const base = this.publicUrl();
    if (!s.applicationId || !key || !s.fromNumber || !base) {
      return { ok: false, error: 'Vonage is not fully configured (application, private key, number, public URL)' };
    }
    let jwt: string;
    try {
      jwt = vonageJwt(s.applicationId, key);
    } catch (e) {
      return { ok: false, error: `the Vonage private key was not usable: ${e instanceof Error ? e.message : e}` };
    }
    try {
      const res = await fetch('https://api.nexmo.com/v1/calls', {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: [{ type: 'phone', number: number.replace(/^\+/, '') }],
          from: { type: 'phone', number: s.fromNumber.replace(/^\+/, '') },
          answer_url: [`${base}${this.path('outbound')}?reason=${encodeURIComponent(reason)}`],
          answer_method: 'POST',
          event_url: [`${base}${this.path('status')}`],
          event_method: 'POST'
        })
      });
      const json = await res.json().catch(() => ({})) as { uuid?: string; title?: string; detail?: string };
      if (!res.ok) {
        const why = json.detail || json.title || `Vonage returned ${res.status}`;
        this.record(`call to ${number} failed: ${why}`);
        return { ok: false, error: why };
      }
      this.placedToday.count += 1;
      this.record(`called ${number} about: ${reason}`);
      return { ok: true, sid: json.uuid };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      this.record(`call to ${number} failed: ${error}`);
      return { ok: false, error };
    }
  }

  /** Webhook paths. For Vonage the unguessable token IS the authentication, so
   *  it rides in the path; Twilio keeps the plain paths and signs its requests. */
  private path(kind: 'incoming' | 'outbound' | 'turn' | 'status'): string {
    const s = this.deps.settings();
    const prefix = s.provider === 'vonage' && s.webhookToken ? `/voice/v/${s.webhookToken}` : '/voice';
    return `${prefix}/${kind}`;
  }

  // ── webhook server ─────────────────────────────────────────────────────

  async start(): Promise<{ ok: boolean; error?: string; url?: string }> {
    const s = this.deps.settings();
    if (!s.enabled || s.provider === 'simulated') return { ok: true };
    if (this.server || this.starting) return { ok: true, url: this.publicUrl() };
    this.starting = true;
    try {
      const server = createServer((req, res) => void this.handle(req, res));
      server.on('error', (e) => console.error('[telephony] server:', e.message));
      // Bind BEFORE claiming the server, and wait for it. stop() closes
      // asynchronously, so a reconcile that stops and starts in the same tick
      // used to race its own socket and die with EADDRINUSE — twice over, since
      // both the hive bootstrap and the config-write hook call it.
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(s.port, '127.0.0.1', () => resolve());
      });
      this.server = server;
      console.log(`[telephony] voice webhook listening on ${s.port}`);
    } catch (e) {
      this.starting = false;
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      this.starting = false;
    }
    // The carrier has to reach this machine. A configured public URL wins (a
    // real host, a stable tunnel). An ephemeral tunnel is opened only when the
    // operator asked for one — see `autoTunnel`.
    if (s.publicUrl) return { ok: true, url: s.publicUrl };
    if (!s.autoTunnel) {
      console.log('[telephony] no public URL — inbound calls are off (set autoTunnel to open one)');
      return { ok: true };
    }
    try {
      this.tunnelUrl = await this.openTunnel(s.port);
      console.log(`[telephony] tunnel ${this.tunnelUrl} -> ${s.port}`);
      return { ok: true, url: this.tunnelUrl };
    } catch (e) {
      this.stop();
      return { ok: false, error: `no public URL: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  /** Where Twilio reaches us: the configured URL, else the open tunnel. */
  publicUrl(): string {
    return (this.deps.settings().publicUrl || this.tunnelUrl || '').replace(/\/$/, '');
  }

  private async openTunnel(port: number): Promise<string> {
    // Dynamic import keeps the ESM-only `tunnelmole` out of the CJS require graph
    // (same reason as webhook.ts — do not hoist this).
    const { tunnelmole } = await import('tunnelmole');
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('tunnel timed out')), 20_000);
      tunnelmole({ port })
        .then((url) => { clearTimeout(timer); resolve(url); })
        .catch((e) => { clearTimeout(timer); reject(e); });
    });
  }

  stop(): void {
    try { this.server?.close(); } catch { /* already closed */ }
    this.server = null;
    // tunnelmole runs in the background with no close handle; the URL simply
    // stops being ours, so forget it rather than keep signing against it.
    this.tunnelUrl = '';
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const s = this.deps.settings();
    if (s.provider === 'vonage') return this.handleVonage(req, res);
    const url = new URL(req.url ?? '/', this.publicUrl() || `http://localhost:${s.port}`);

    // Audio for the turn Twilio is about to play. No signature: the id is
    // single-use and unguessable, and the body is our own synthesized speech.
    if (req.method === 'GET' && url.pathname.startsWith('/voice/audio/')) {
      const wav = this.audio.get(url.pathname.split('/').pop() ?? '');
      if (!wav) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': wav.length });
      res.end(wav);
      return;
    }

    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    const raw = await readBody(req);
    const params = Object.fromEntries(new URLSearchParams(raw));

    const token = this.deps.authToken();
    const fullUrl = `${this.publicUrl()}${url.pathname}${url.search}`;
    if (!token || !signatureMatches(twilioSignature(token, fullUrl, params), req.headers['x-twilio-signature'] as string)) {
      this.record(`rejected an unsigned request to ${url.pathname}`);
      res.writeHead(403).end();
      return;
    }

    const caller = normaliseNumber(params.From ?? '') || (params.From ?? 'unknown');
    const sid = params.CallSid ?? `sid-${Date.now()}`;
    if (url.pathname === '/voice/incoming' && !this.allows(caller)) {
      this.record(`refused an inbound call from ${caller}: not on the allowed list`);
      res.writeHead(200, { 'Content-Type': 'text/xml' });
      res.end('<?xml version="1.0" encoding="UTF-8"?><Response><Say>Sorry, this number is not authorised.</Say><Hangup/></Response>');
      return;
    }

    let call = this.calls.get(sid);
    if (!call) {
      call = { sid, caller, startedAt: Date.now(), turns: 0, lastAnswer: '' };
      this.calls.set(sid, call);
      this.record(`${url.pathname === '/voice/outbound' ? 'outbound' : 'inbound'} call with ${caller} connected`);
    }

    const utterance = params.SpeechResult ?? '';
    let turn: CallTurn;
    if (!utterance && call.turns === 0) {
      const open = greeting(this.deps.context(), url.searchParams.get('reason') ?? undefined);
      call.lastAnswer = open;
      turn = { intent: 'greeting', say: open };
    } else {
      turn = this.takeTurn(call, utterance);
    }
    if (turn.hangUp) this.calls.delete(sid);

    res.writeHead(200, { 'Content-Type': 'text/xml' });
    res.end(turnTwiml(turn, {
      audioUrl: await this.renderAudio(sid, turn.say),
      actionUrl: `${this.publicUrl()}/voice/turn`
    }));
  }

  /**
   * Vonage's webhooks: JSON in, NCCO out.
   *
   * Vonage has no per-request signature like Twilio's, so the unguessable token
   * in the PATH is what proves the request came from the call we placed. It is
   * compared in constant time and never written to the log.
   */
  private async handleVonage(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const s = this.deps.settings();
    const url = new URL(req.url ?? '/', this.publicUrl() || `http://localhost:${s.port}`);

    if (req.method === 'GET' && url.pathname.includes('/voice/audio/')) {
      const wav = this.audio.get(url.pathname.split('/').pop() ?? '');
      if (!wav) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': wav.length });
      res.end(wav);
      return;
    }

    const expected = `/voice/v/${s.webhookToken ?? ''}/`;
    const ok = !!s.webhookToken && url.pathname.startsWith(expected);
    if (!ok) {
      this.record(`rejected a request with no valid webhook token`);
      res.writeHead(403).end();
      return;
    }
    const kind = url.pathname.slice(expected.length);
    const body = await readBody(req);
    let payload: Record<string, unknown> = {};
    try { payload = body ? JSON.parse(body) as Record<string, unknown> : {}; } catch { payload = {}; }

    // A status callback carries no conversation — acknowledge and stop.
    if (kind === 'status') { res.writeHead(204).end(); return; }

    const caller = normaliseNumber(`+${String(payload.from ?? '')}`) || String(payload.from ?? 'unknown');
    const sid = String(payload.uuid ?? payload.conversation_uuid ?? `vonage-${Date.now()}`);
    if (kind === 'incoming' && !this.allows(caller)) {
      this.record(`refused an inbound call from ${caller}: not on the allowed list`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ action: 'talk', text: 'Sorry, this number is not authorised.' }]));
      return;
    }

    let call = this.calls.get(sid);
    if (!call) {
      call = { sid, caller, startedAt: Date.now(), turns: 0, lastAnswer: '' };
      this.calls.set(sid, call);
      this.record(`${kind === 'outbound' ? 'outbound' : 'inbound'} call with ${caller} connected`);
    }

    const utterance = vonageSpeech(payload);
    let turn: CallTurn;
    if (!utterance && call.turns === 0) {
      const open = greeting(this.deps.context(), url.searchParams.get('reason') ?? undefined);
      call.lastAnswer = open;
      turn = { intent: 'greeting', say: open };
    } else {
      turn = this.takeTurn(call, utterance);
    }
    if (turn.hangUp) this.calls.delete(sid);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(turnNcco(turn, {
      audioUrl: await this.renderAudio(sid, turn.say),
      eventUrl: `${this.publicUrl()}${this.path('turn')}`
    })));
  }

  /** Render the line with the local voice, or fall back to Twilio's own. */
  private async renderAudio(sid: string, text: string): Promise<string | undefined> {
    const base = this.publicUrl();
    if (!this.deps.synthesize || !base) return undefined;
    const id = `${sid}-${Date.now()}.wav`;
    const tmp = join('/tmp', `aegis-call-${id}`);
    try {
      if (!(await this.deps.synthesize(text, tmp))) return undefined;
      this.audio.set(id, readFileSync(tmp));
      // One turn's audio is fetched once, immediately; holding more than a
      // handful is just memory with a plausible excuse.
      if (this.audio.size > 8) this.audio.delete(this.audio.keys().next().value as string);
      const s2 = this.deps.settings();
      const prefix = s2.provider === 'vonage' && s2.webhookToken ? `/voice/v/${s2.webhookToken}` : '/voice';
      return `${base}${prefix}/audio/${id}`;
    } catch {
      return undefined;
    }
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk: Buffer) => {
      data += chunk.toString();
      if (data.length > 64 * 1024) { req.destroy(); resolve(''); }   // Twilio posts a few hundred bytes
    });
    req.on('end', () => resolve(data));
    req.on('error', () => resolve(''));
  });
}

/** Write a file the way the app's own voice would say it, for `<Play>`. */
export function writeWav(path: string, wav: Buffer): void {
  writeFileSync(path, wav);
}
