/**
 * Approvals — everything waiting on the human, in one place.
 *
 * The floor is autonomous right up to the moment it is not: a purchase order
 * that spends real money, a reply about to leave for a customer, a question an
 * agent cannot answer for itself. Those stops are the product's whole safety
 * story, and until now each one lived somewhere different — a kanban card, a
 * drafts folder, a CSV row. Nobody can be "in the loop" on a thing they have to
 * go looking for.
 *
 * Deciding here never writes to the company's files directly. An approval is
 * sent to the agent that owns that work, because single-writer-per-file is what
 * keeps this hive from corrupting itself — and because the agent then reports
 * what it did, so the decision leaves a trail instead of a silent edit.
 *
 * The ranking and the wording live in `approvals/approvalData.ts`, which is pure
 * and tested; this file is the surface.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { PixelPanel } from './PixelPanel';
import { PixelButton } from './PixelButton';
import {
  buildApprovals, approvalCounts, waitedFor,
  parseEml,
  type ApprovalItem, type ApprovalKind, type Draft, type Task
} from './approvals/approvalData';

const KIND_WORD: Record<ApprovalKind, string> = {
  purchase: 'spends money',
  alert: 'needs a decision',
  question: 'an agent is asking',
  email: 'about to be sent'
};
/** Fixed status palette; every use is paired with the word above. */
const URGENCY_COLOR = { critical: '#d03b3b', high: '#fab219', normal: 'var(--cth-ink-300)' } as const;

const label: React.CSSProperties = {
  fontFamily: 'var(--cth-font-display)', fontSize: 8, lineHeight: '12px',
  color: 'var(--cth-ink-500)', textTransform: 'uppercase'
};
const muted: React.CSSProperties = { fontSize: 12, lineHeight: '17px', color: 'var(--cth-ink-500)' };
const body: React.CSSProperties = { fontSize: 13, lineHeight: '19px', color: 'var(--cth-ink-900)' };

export interface ApprovalsInboxProps {
  /** The CEO agent — the fallback owner for anything with no named agent. */
  godId: string;
  pollMs?: number;
}

type AuditEntry = Awaited<ReturnType<typeof window.cth.auditRecent>>[number];

export function ApprovalsInbox({ godId, pollMs = 5000 }: ApprovalsInboxProps) {
  const [items, setItems] = useState<ApprovalItem[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [hiveRoot, setHiveRoot] = useState<string>('');
  const [history, setHistory] = useState<AuditEntry[]>([]);
  const [showHistory, setShowHistory] = useState(false);

  const load = useCallback(async () => {
    try {
      const cfg = await window.cth.getConfig();
      const root = cfg.harnessHome ? `${cfg.harnessHome}/hive` : '';
      setHiveRoot(root);

      const [tasksRaw, orders, alerts, drafts] = await Promise.all([
        window.cth.hiveTasks().catch(() => null),
        window.cth.companyQuery('purchaseOrders').catch(() => []),
        window.cth.watcherAlerts().catch(() => []),
        readDrafts(root)
      ]);
      const tasks = Array.isArray((tasksRaw as { tasks?: unknown })?.tasks)
        ? ((tasksRaw as { tasks: Task[] }).tasks)
        : [];
      setHistory(await window.cth.auditRecent(40).catch(() => []));
      setItems(buildApprovals({
        tasks,
        drafts,
        purchaseOrders: (orders as Parameters<typeof buildApprovals>[0]['purchaseOrders']) ?? [],
        alerts: (alerts as Parameters<typeof buildApprovals>[0]['alerts']) ?? []
      }));
    } catch (e) {
      setNote(e instanceof Error ? e.message : 'could not read what is waiting');
    }
  }, []);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), pollMs);
    return () => clearInterval(t);
  }, [load, pollMs]);

  const counts = useMemo(() => approvalCounts(items), [items]);
  const now = Date.now();

  /** Tell the owning agent what the human decided. */
  const tell = async (to: string, subject: string, message: string): Promise<void> => {
    await window.cth.hiveSend({ to, act: 'request', subject, body: message }, 'approvals');
  };

  const decide = async (item: ApprovalItem, approved: boolean): Promise<void> => {
    setBusy(item.id);
    setNote(null);
    try {
      const owner = item.source.agentId || godId;
      if (item.kind === 'question') {
        const text = answer.trim();
        if (!text) { setNote('Write an answer first.'); return; }
        await answerCard(item.source.taskId!, text);
        await tell(owner, `Answer: ${item.title.slice(0, 60)}`,
          `The CEO answered your question on card ${item.source.taskId}:\n\n${text}\n\n`
          + 'Carry on with the card and report what you did.');
        setAnswer('');
      } else if (item.kind === 'email') {
        await tell(godId, approved ? 'Approved: send this reply' : 'Rejected: discard this draft',
          approved
            ? `The CEO approved the draft at ${item.source.file}. Send it: write the outbox_mail request `
              + 'with "approved": true, exactly as drafted, then confirm what went out and to whom.'
            : `The CEO rejected the draft at ${item.source.file}. Do not send it. Delete it and say why `
              + 'you think it was rejected, so the next draft is better.');
      } else if (item.kind === 'purchase') {
        const id = item.id.replace('purchase:', '');
        await tell(godId, approved ? `Approved: purchase order ${id}` : `Rejected: purchase order ${id}`,
          approved
            ? `The CEO approved ${id} (${item.title}). Confirm it with the supplier, update its row in `
              + 'company/purchase_orders.csv, notify Logistics, and record the decision in decisions.md.'
            : `The CEO rejected ${id} (${item.title}). Cancel it: set that row's status to Cancelled in `
              + 'company/purchase_orders.csv, tell the supplier if it was already sent, and record why.');
      } else {
        await tell(godId, approved ? `Approved: ${item.title}` : `Dismissed: ${item.title}`,
          approved
            ? `The CEO approved this action:\n\n${item.detail}\n\nCarry it out under the normal rules and report back.`
            : `The CEO dismissed this alert:\n\n${item.title}\n\nStop raising it unless it gets worse.`);
      }
      setOpen(null);
      setNote(approved ? 'Sent to the floor.' : 'Sent back.');
      setTimeout(() => setNote(null), 2500);
      await load();
    } catch (e) {
      setNote(e instanceof Error ? e.message : 'could not send that decision');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 2 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <span style={label}>Waiting on you</span>
        <span style={muted}>
          {counts.total === 0 ? 'nothing right now'
            : `${counts.total} ${counts.total === 1 ? 'item' : 'items'}${counts.critical ? ` · ${counts.critical} urgent` : ''}`}
        </span>
      </div>

      {note && <div style={{ ...muted, color: 'var(--cth-ink-700)' }}>{note}</div>}

      {!items.length && (
        <PixelPanel variant="inset" noPadding>
          <div style={{ padding: 14, ...muted }}>
            The floor is running on its own. Anything that spends money, leaves the company, or needs
            your call will appear here.
          </div>
        </PixelPanel>
      )}

      {/* What the floor decided on its own. The approvals above are what it
          would not decide; this is the other half of the same story, and the
          thing that makes "it is autonomous" checkable rather than claimed. */}
      {!!history.length && (
        <PixelPanel variant="inset" noPadding>
          <div style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
            <button
              onClick={() => setShowHistory((v) => !v)}
              style={{
                display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                background: 'none', border: 'none', padding: 0, cursor: 'pointer', width: '100%'
              }}
            >
              <span style={label}>Why the floor did what it did</span>
              <span style={muted}>{showHistory ? 'hide' : `${history.length} decisions`}</span>
            </button>
            {showHistory && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5, maxHeight: 260, overflowY: 'auto' }}>
                {history.map((entry, i) => (
                  <div key={`${entry.ts}-${i}`} style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                    <span aria-hidden style={{
                      width: 8, height: 8, marginTop: 5, flexShrink: 0,
                      background: entry.allowed === false ? URGENCY_COLOR.critical : 'var(--cth-ink-300)'
                    }} />
                    <span style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
                      <span style={{ ...body, fontSize: 12 }}>
                        {entry.allowed === false ? `${entry.action} — refused` : entry.action}
                        {entry.subject ? ` · ${entry.subject}` : ''}
                      </span>
                      <span style={muted}>
                        {new Date(entry.ts).toLocaleString()} · {actorWord(entry.actor)}
                        {entry.rule ? ` · ${entry.rule}` : ''}
                      </span>
                      {entry.reason && <span style={muted}>{entry.reason}</span>}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </PixelPanel>
      )}

      {items.map((item) => {
        const isOpen = open === item.id;
        return (
          <PixelPanel key={item.id} variant="inset" noPadding>
            <div style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
              <button
                onClick={() => { setOpen(isOpen ? null : item.id); setAnswer(''); }}
                style={{
                  display: 'flex', alignItems: 'flex-start', gap: 8, background: 'none',
                  border: 'none', padding: 0, textAlign: 'left', cursor: 'pointer', width: '100%'
                }}
              >
                <span aria-hidden style={{
                  width: 8, height: 8, marginTop: 6, flexShrink: 0,
                  background: URGENCY_COLOR[item.urgency]
                }} />
                <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                  <span style={body}>{item.title}</span>
                  <span style={muted}>
                    {KIND_WORD[item.kind]}
                    {item.from ? ` · ${item.from}` : ''} · waiting {waitedFor(item.waitingSince, now)}
                  </span>
                </span>
              </button>

              {isOpen && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{
                    padding: 8, background: 'var(--cth-paper-100)',
                    boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
                    fontSize: 12, lineHeight: '18px', color: 'var(--cth-ink-900)',
                    whiteSpace: 'pre-wrap', maxHeight: 220, overflowY: 'auto'
                  }}>
                    {item.detail}
                  </div>

                  {item.needsAnswer && (
                    <textarea
                      value={answer}
                      onChange={(e) => setAnswer(e.target.value)}
                      placeholder="Your answer — the agent gets this and carries on"
                      rows={3}
                      style={{
                        width: '100%', padding: 8, background: 'var(--cth-cream-100)',
                        border: 'none', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
                        fontFamily: 'var(--cth-font-ui)', fontSize: 13, color: 'var(--cth-ink-900)',
                        resize: 'vertical'
                      }}
                    />
                  )}

                  <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <PixelButton
                      size="sm"
                      variant={item.urgency === 'critical' ? 'destructive' : 'primary'}
                      disabled={busy === item.id}
                      onClick={() => void decide(item, true)}
                    >
                      {item.approveLabel}
                    </PixelButton>
                    {item.rejectLabel && (
                      <PixelButton size="sm" variant="secondary" disabled={busy === item.id}
                        onClick={() => void decide(item, false)}>
                        {item.rejectLabel}
                      </PixelButton>
                    )}
                    {item.source.file && <span style={muted}>{shortPath(item.source.file, hiveRoot)}</span>}
                  </div>
                </div>
              )}
            </div>
          </PixelPanel>
        );
      })}
    </div>
  );
}

/** Write the human's answer onto the card's open question, as AskMeTab does. */
async function answerCard(taskId: string, text: string): Promise<void> {
  const raw = (await window.cth.hiveTasks()) as { tasks?: Task[] } | null;
  const task = raw?.tasks?.find((t) => t.id === taskId);
  if (!task) throw new Error('that card is gone');
  let patched = false;
  const qa = (task.humanQA ?? []).map((entry) => {
    if (patched || !entry?.q || entry.a) return entry;
    patched = true;
    return { ...entry, a: text, answeredAt: new Date().toISOString() };
  });
  await window.cth.hivePatchTask(taskId, { humanQA: qa, status: 'doing' } as never);
}

/** The drafts the mail service has written but nobody has sent. */
async function readDrafts(hiveRoot: string): Promise<Draft[]> {
  if (!hiveRoot) return [];
  const dir = 'company/outbox_mail/drafts';
  const listing = await window.cth.listDir(hiveRoot, dir).catch(() => null);
  if (!listing?.ok) return [];                   // no drafts folder yet
  // Newest last on disk; a long tail of old drafts is not an approvals queue.
  const files = listing.entries.filter((e) => !e.isDir && e.name.endsWith('.eml')).slice(-20);
  const drafts: Draft[] = [];
  for (const file of files) {
    const read = await window.cth.readFile(hiveRoot, `${dir}/${file.name}`).catch(() => null);
    if (!read?.ok) continue;                     // unreadable draft — skip, don't break the list
    drafts.push({
      file: `${dir}/${file.name}`,
      ...parseEml(read.content),
      writtenAt: file.mtime || Date.now()
    });
  }
  return drafts;
}

/** The actor, as a person would name it. */
function actorWord(actor: string): string {
  return ({
    'ceo-human': 'you decided', 'ceo-agent': 'the CEO Agent decided',
    agent: 'an agent decided', watchers: 'the watchers',
    schedule: 'the schedule', system: 'the system'
  } as Record<string, string>)[actor] ?? actor;
}

function shortPath(path: string, root: string): string {
  const rel = root && path.startsWith(root) ? path.slice(root.length + 1) : path;
  const parts = rel.split('/');
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : rel;
}
