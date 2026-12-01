/**
 * Everything waiting on the human, in one list.
 *
 * The approvals the system needs are scattered by design — a question lives on a
 * kanban card, an unsent reply is a draft in the mailbox, a purchase order is a
 * row in a CSV, a severe alert is a watcher's output. That is fine for the
 * agents and useless for the person who has to say yes: they cannot answer what
 * they cannot find, and the whole "human in the loop" claim rests on them
 * finding it.
 *
 * This module gathers those sources into one ranked list. It is a pure function
 * of what the bridges return, so the ranking and the wording are testable —
 * which matters, because an approvals list that buries the expensive decision
 * under three newsletters is worse than no list at all.
 */

export type ApprovalKind = 'question' | 'email' | 'purchase' | 'alert';
export type Urgency = 'critical' | 'high' | 'normal';

export interface ApprovalItem {
  /** Stable across polls, so the open row does not jump while you read it. */
  id: string;
  kind: ApprovalKind;
  /** One line: what is being asked. */
  title: string;
  /** The specifics — the figures, the recipient, the card. */
  detail: string;
  /** Who is waiting on the answer. */
  from?: string;
  /** Epoch ms; older items rise within their urgency band. */
  waitingSince: number;
  urgency: Urgency;
  /** What the primary button does, in the user's words. */
  approveLabel: string;
  /** Present when an item can be sent back rather than approved. */
  rejectLabel?: string;
  /** Free-text answer expected (a question), rather than a yes/no. */
  needsAnswer?: boolean;
  /** Where it came from, for the row's "open" affordance. */
  source: { taskId?: string; file?: string; agentId?: string };
}

export interface HumanQA { q: string; a?: string; askedAt?: string; answeredAt?: string }
export interface Task {
  id: string; title: string; status: string; assignee?: string;
  humanQA?: HumanQA[]; description?: string;
}
export interface Draft {
  /** The file the draft lives in, which is also its identity. */
  file: string;
  to: string;
  subject: string;
  body: string;
  /** Epoch ms. */
  writtenAt: number;
}
export interface PurchaseOrder {
  po_id: string; date: string; product: string; supplier: string;
  units: string | number; total_usd: string | number; status: string; approved_by?: string;
}
export interface Alert {
  key: string; severity: 'critical' | 'high' | 'info';
  title: string; detail: string; action: string; firstSeen: number;
}

export interface ApprovalSources {
  tasks: Task[];
  drafts: Draft[];
  purchaseOrders: PurchaseOrder[];
  alerts: Alert[];
  /** Anything above this needs the CEO per the company's own policy. */
  approvalThresholdUsd?: number;
  now?: number;
}

const DAY = 86_400_000;
const money = (v: string | number): number => (typeof v === 'number' ? v : Number(v) || 0);

/** `$720,000` — the figure as the policy is written, not compacted. */
export function formatUsd(amount: number): string {
  return `$${Math.round(amount).toLocaleString('en-US')}`;
}

/** "3 days" / "4 hours" / "just now" — how long someone has been waiting. */
export function waitedFor(since: number, now: number): string {
  const ms = Math.max(0, now - since);
  if (ms < 60_000) return 'just now';
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${mins} ${mins === 1 ? 'minute' : 'minutes'}`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  const days = Math.round(hours / 24);
  return `${days} ${days === 1 ? 'day' : 'days'}`;
}

/** The first line of a markdown ask, with its emphasis and bullets stripped. */
export function firstLine(text: string, max = 120): string {
  const line = (text || '')
    .split('\n')
    .map((l) => l.replace(/^[\s>*-]+/, '').replace(/\*\*/g, '').replace(/`/g, '').trim())
    .find((l) => l.length > 0) ?? '';
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** Unanswered questions on blocked cards — the agents' own escalations. */
export function questionItems(tasks: Task[], now: number): ApprovalItem[] {
  const out: ApprovalItem[] = [];
  for (const task of tasks) {
    const qa = task.humanQA ?? [];
    qa.forEach((entry, i) => {
      if (!entry?.q || entry.a) return;                 // answered ones are history
      const asked = entry.askedAt ? Date.parse(entry.askedAt) : NaN;
      const waitingSince = Number.isFinite(asked) ? asked : now;
      out.push({
        id: `question:${task.id}:${i}`,
        kind: 'question',
        title: firstLine(entry.q),
        detail: entry.q,
        from: task.assignee,
        waitingSince,
        // A card that has been blocked for days is the thing most likely to be
        // silently holding up everything behind it.
        urgency: now - waitingSince > 2 * DAY ? 'high' : 'normal',
        approveLabel: 'send answer',
        needsAnswer: true,
        source: { taskId: task.id, agentId: task.assignee }
      });
    });
  }
  return out;
}

/** Replies an agent has written but nobody has sent. */
export function draftItems(drafts: Draft[], now: number): ApprovalItem[] {
  return drafts.map((d) => ({
    id: `email:${d.file}`,
    kind: 'email' as const,
    title: `Reply to ${d.to}`,
    detail: d.subject ? `${d.subject}\n\n${d.body}`.trim() : d.body,
    from: 'Gmail agent',
    waitingSince: d.writtenAt,
    urgency: now - d.writtenAt > DAY ? 'high' : 'normal',
    approveLabel: 'send it',
    rejectLabel: 'discard',
    source: { file: d.file }
  }));
}

/**
 * Purchase orders still waiting on a supplier, above the policy threshold.
 *
 * An order BELOW the threshold is not an approval: the policy says the floor may
 * place it, and putting it here would teach the user to click through the list
 * without reading — which is how a real approval gets rubber-stamped.
 */
export function purchaseItems(
  orders: PurchaseOrder[], thresholdUsd: number, now: number
): ApprovalItem[] {
  return orders
    .filter((po) => /pending/i.test(po.status) && money(po.total_usd) >= thresholdUsd)
    .map((po) => {
      const placed = Date.parse(`${po.date}T00:00:00`);
      const waitingSince = Number.isFinite(placed) ? placed : now;
      return {
        id: `purchase:${po.po_id}`,
        kind: 'purchase' as const,
        title: `${po.po_id}: ${formatUsd(money(po.total_usd))} to ${po.supplier}`,
        detail: `${money(po.units).toLocaleString('en-US')} units of ${po.product}, ${formatUsd(money(po.total_usd))}. Status: ${po.status}.`,
        from: 'Operations',
        waitingSince,
        urgency: 'critical' as const,          // it spends real money
        approveLabel: 'confirm order',
        rejectLabel: 'cancel order',
        source: { file: 'company/purchase_orders.csv' }
      };
    });
}

/** Watcher alerts that genuinely need a decision rather than a notification. */
export function alertItems(alerts: Alert[], now: number): ApprovalItem[] {
  return alerts
    .filter((a) => a.severity === 'critical')
    .map((a) => ({
      id: `alert:${a.key}`,
      kind: 'alert' as const,
      title: a.title,
      detail: `${a.detail}\n\nSuggested action: ${a.action}`,
      from: 'Watchers',
      waitingSince: a.firstSeen || now,
      urgency: 'critical' as const,
      approveLabel: 'do it',
      rejectLabel: 'dismiss',
      source: {}
    }));
}

const RANK: Record<Urgency, number> = { critical: 0, high: 1, normal: 2 };

/**
 * The list, worst first and oldest first within that.
 *
 * Ordering is the whole product here: the user reads from the top and stops when
 * they run out of patience, so whatever is most expensive or has waited longest
 * has to be above the things that can wait.
 */
export function buildApprovals(src: ApprovalSources): ApprovalItem[] {
  const now = src.now ?? Date.now();
  const threshold = src.approvalThresholdUsd ?? 50_000;
  return [
    ...purchaseItems(src.purchaseOrders ?? [], threshold, now),
    ...alertItems(src.alerts ?? [], now),
    ...questionItems(src.tasks ?? [], now),
    ...draftItems(src.drafts ?? [], now)
  ].sort((a, b) => RANK[a.urgency] - RANK[b.urgency] || a.waitingSince - b.waitingSince);
}

/**
 * Read one drafted reply back off disk.
 *
 * The drafts are `.eml` files this app wrote itself, so the parse is deliberately
 * minimal: the headers we emit, then everything after the first blank line. A
 * file that is not one of ours yields empty fields rather than throwing — a bad
 * draft must not take the whole approvals list down with it.
 */
export function parseEml(text: string): { to: string; subject: string; body: string } {
  const [head, ...rest] = String(text ?? '').split(/\r?\n\r?\n/);
  const header = (name: string): string =>
    new RegExp(`^${name}:\\s*(.+)$`, 'im').exec(head ?? '')?.[1]?.trim() ?? '';
  return { to: header('To'), subject: header('Subject'), body: rest.join('\n\n').trim() };
}

/** Counts for the tab badge: total, and how many are the expensive kind. */
export function approvalCounts(items: ApprovalItem[]): { total: number; critical: number } {
  return { total: items.length, critical: items.filter((i) => i.urgency === 'critical').length };
}
