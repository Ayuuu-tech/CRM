/**
 * Watchers — the proactive half of the CRM.
 *
 * Everything else in this app waits to be asked. This module asks the business
 * the questions nobody remembered to ask: is anything about to run out, has a
 * deal gone quiet, is a ticket aging, did revenue turn down, is a purchase order
 * late. It turns those into ALERTS with a suggested action, and the briefing and
 * the voice layer carry them to the human.
 *
 * `evaluate()` is a pure function of (data, previous state, clock). That is what
 * makes the rules testable without a database, a mailbox or a clock — and the
 * rules are the part that must not drift, because a false alert trains the user
 * to ignore the real one.
 *
 * Two things keep it quiet enough to be trusted:
 *  - an alert is announced ONCE per key, and again only if it gets worse or the
 *    cooldown has passed; nothing re-announces just because the poll ran again.
 *  - a deal or ticket has to be stale for days, not minutes, before it counts.
 *
 * Runs in the Electron main process; no electron import (unit-testable).
 */
import type { CompanyReport } from './demoCompany';
import type { CompanyTables } from './demoCompany';
import { stockoutDate, anomalies, trend } from './forecast';
import { poState } from './demoCompany';

export type Severity = 'critical' | 'high' | 'info';

export interface Alert {
  /** Stable identity for this concern, e.g. `stock:Product A`. Re-raising the
   *  same key is an update, never a second alert. */
  key: string;
  severity: Severity;
  /** One spoken sentence: what happened. */
  title: string;
  /** The specifics, for the card and the log. */
  detail: string;
  /** What the human (or the CEO Agent) should do about it. */
  action: string;
  /** When this concern was first seen, so "for three days" is honest. */
  firstSeen: number;
}

export interface WatchState {
  /** key → what we knew last time. */
  seen: Record<string, { firstSeen: number; severity: Severity; lastAnnounced: number; fingerprint: string }>;
  /** dealId → when we first saw it in its current stage (for "stalled"). */
  dealStage: Record<string, { stage: string; since: number }>;
  /** ticketId → when we first saw it open. */
  ticketOpen: Record<string, number>;
}

export const EMPTY_STATE: WatchState = { seen: {}, dealStage: {}, ticketOpen: {} };

/** Thresholds. Named and gathered so the policy is one place, not scattered. */
export const RULES = {
  /** Days of stock cover under which stock is a critical concern. */
  stockCoverDays: 7,
  /** A deal sitting in one stage this long has stalled. */
  dealStallDays: 5,
  /** A deal closing within this many days needs attention now. */
  dealClosingDays: 3,
  /** A high-priority ticket open this long is late. */
  ticketHighHours: 24,
  /** Any ticket open this long is late. */
  ticketAnyHours: 72,
  /** Week-on-week revenue drop (percent) worth raising. */
  revenueDropPct: 5,
  /** Grace on top of a supplier's lead time before a PO counts as late. */
  poGraceDays: 2,
  /** Don't repeat an unchanged alert more often than this. */
  reannounceHours: 24,
  /** Raise a scheduled meeting once it is this close. */
  meetingWithinHours: 12
};

const DAY = 86_400_000;
const HOUR = 3_600_000;
const num = (v: unknown): number => (typeof v === 'string' ? Number(v) || 0 : typeof v === 'number' ? v : 0);
const money = (n: number): string => `$${Math.round(n).toLocaleString('en-US')}`;
const days = (ms: number): number => Math.max(0, Math.round(ms / DAY));

/** Parse a `YYYY-MM-DD` date as local midnight; invalid dates are ignored. */
function dateOf(value: string | undefined): number | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const t = new Date(`${value}T00:00:00`).getTime();
  return Number.isFinite(t) ? t : null;
}

export interface WatchInput {
  report: CompanyReport;
  tables: CompanyTables;
  /** Inbound mail that has had no reply yet, oldest first. Optional. */
  pendingMail?: { from: string; subject: string; receivedAt: number }[];
  /** Scheduled meetings, so the assistant's calendar can raise what is next. */
  meetings?: { id: string; title: string; date: string; time: string; with?: string; status?: string }[];
}

export interface WatchResult {
  /** Everything currently true, worst first — the dashboard view. */
  alerts: Alert[];
  /** The subset worth interrupting a human for right now. */
  toAnnounce: Alert[];
  state: WatchState;
}

const RANK: Record<Severity, number> = { critical: 0, high: 1, info: 2 };

export function evaluate(input: WatchInput, prev: WatchState = EMPTY_STATE, now = Date.now()): WatchResult {
  const { report, tables } = input;
  const state: WatchState = {
    seen: { ...prev.seen },
    dealStage: { ...prev.dealStage },
    ticketOpen: { ...prev.ticketOpen }
  };
  const found: Omit<Alert, 'firstSeen'>[] = [];

  // ── stock ────────────────────────────────────────────────────────────────
  for (const item of report.inventory) {
    if (!item.low && item.daysOfCover > RULES.stockCoverDays) continue;
    const onOrder = item.onOrderUnits > 0;
    const severity: Severity = item.daysOfCover <= 3 && !onOrder ? 'critical' : item.low ? 'high' : 'info';
    found.push({
      key: `stock:${item.product}`,
      severity,
      title: `${item.product} is running low — about ${item.daysOfCover} days of cover left.`,
      detail: `${item.onHand} units on hand against a reorder point of ${item.reorderPoint}.`
        + (onOrder ? ` ${item.onOrderUnits} units are already on order.` : ' Nothing is on order.'),
      action: onOrder
        ? `Chase ${item.supplier} for a delivery date.`
        : `Place a purchase order: ${item.suggestedOrderUnits} units from ${item.supplier}, ${money(item.suggestedOrderUsd)}.`
    });
  }

  // ── pipeline ─────────────────────────────────────────────────────────────
  for (const deal of tables.deals) {
    const id = deal.deal_id;
    const stage = deal.stage ?? '';
    if (!id || /^(won|lost)$/i.test(stage)) { delete state.dealStage[id]; continue; }

    // A stage we have not seen before starts its clock now. That means the first
    // run never reports a stall — correct, because we have no evidence of one.
    const tracked = state.dealStage[id];
    if (!tracked || tracked.stage !== stage) state.dealStage[id] = { stage, since: now };
    const stalledFor = now - state.dealStage[id].since;
    const value = num(deal.value_usd);

    if (stalledFor >= RULES.dealStallDays * DAY) {
      found.push({
        key: `deal-stalled:${id}`,
        severity: value >= 100_000 ? 'high' : 'info',
        title: `${deal.customer}'s ${money(value)} deal has sat in ${stage} for ${days(stalledFor)} days.`,
        detail: `${id}, owned by ${deal.owner || 'nobody'}, expected to close ${deal.expected_close || 'on no set date'}.`,
        action: `Ask ${deal.owner || 'the sales team'} what it is waiting on, or have Sales follow up.`
      });
    }

    const close = dateOf(deal.expected_close);
    if (close !== null && close >= now && close - now <= RULES.dealClosingDays * DAY) {
      found.push({
        key: `deal-closing:${id}`,
        severity: value >= 100_000 ? 'high' : 'info',
        title: `${deal.customer}'s ${money(value)} deal is due to close in ${days(close - now)} days.`,
        detail: `${id} is still in ${stage}.`,
        action: `Confirm with ${deal.owner || 'Sales'} that it will land, or re-forecast it.`
      });
    }
  }

  // ── support ──────────────────────────────────────────────────────────────
  for (const ticket of tables.tickets) {
    const id = ticket.ticket_id;
    if (!id) continue;
    if (!/open/i.test(ticket.status ?? '')) { delete state.ticketOpen[id]; continue; }
    if (!state.ticketOpen[id]) state.ticketOpen[id] = now;
    const openFor = now - state.ticketOpen[id];
    const high = /high/i.test(ticket.priority ?? '');
    const limit = high ? RULES.ticketHighHours * HOUR : RULES.ticketAnyHours * HOUR;
    if (openFor < limit) continue;
    found.push({
      key: `ticket:${id}`,
      severity: high ? 'high' : 'info',
      title: `${high ? 'A high-priority ticket' : 'A ticket'} from ${ticket.customer} has been open ${Math.round(openFor / HOUR)} hours.`,
      detail: `${id}: ${ticket.subject}`,
      action: 'Have Support resolve it or tell the customer where it stands.'
    });
  }

  // ── revenue ──────────────────────────────────────────────────────────────
  if (report.sales.changePct <= -RULES.revenueDropPct) {
    found.push({
      key: 'revenue:drop',
      severity: report.sales.changePct <= -15 ? 'critical' : 'high',
      title: `Revenue is down ${Math.abs(report.sales.changePct)} percent week on week.`,
      detail: `${money(report.sales.revenue)} against ${money(report.sales.previousRevenue)} last week.`,
      action: 'Find which region or product moved, and what changed there.'
    });
  }
  const worst = [...report.sales.byRegion].sort((a, b) => a.changePct - b.changePct)[0];
  if (worst && worst.changePct <= -RULES.revenueDropPct && report.sales.changePct > -RULES.revenueDropPct) {
    found.push({
      key: `revenue-region:${worst.region}`,
      severity: 'info',
      title: `${worst.region} is down ${Math.abs(worst.changePct)} percent even though the company is not.`,
      detail: `${money(worst.revenue)} against ${money(worst.previousRevenue)}.`,
      action: `Ask Sales what happened in ${worst.region} this week.`
    });
  }

  // ── purchase orders ──────────────────────────────────────────────────────
  const leadTime = new Map(tables.inventory.map((i) => [i.product, num(i.lead_time_days)]));
  for (const po of tables.purchaseOrders) {
    const state = poState(po.status);
    if (state === 'arrived' || state === 'cancelled') continue;

    // An order waiting on the CEO is not a supplier problem, and chasing the
    // supplier about it would be absurd — nobody has placed it yet. It is the
    // CEO's own decision, and it is the one thing here they can settle today.
    if (state === 'needs-approval') {
      found.push({
        key: `po-approval:${po.po_id}`,
        severity: 'high',
        title: `Purchase order ${po.po_id} is waiting for your approval.`,
        detail: `${po.units} units of ${po.product} from ${po.supplier}, ${money(num(po.total_usd))}. `
          + 'Nothing has been ordered and no stock is on its way.',
        action: `Approve or decline it — ${po.supplier} needs `
          + `${leadTime.get(po.product) ?? 7} days once it is placed.`
      });
      continue;
    }

    const placed = dateOf(po.date);
    if (placed === null) continue;
    const due = placed + (leadTime.get(po.product) ?? 7) * DAY + RULES.poGraceDays * DAY;
    if (now <= due) continue;
    found.push({
      key: `po-late:${po.po_id}`,
      severity: 'high',
      title: `Purchase order ${po.po_id} is late — ${days(now - due)} days past its lead time.`,
      detail: `${po.units} units of ${po.product} from ${po.supplier}, ${money(num(po.total_usd))}, still ${po.status}.`,
      action: `Chase ${po.supplier} for a shipping date, and warn Operations if stock is short.`
    });
  }

  // ── mail waiting on a reply ──────────────────────────────────────────────
  for (const mail of input.pendingMail ?? []) {
    const waiting = now - mail.receivedAt;
    if (waiting < DAY) continue;
    found.push({
      key: `mail:${mail.from}:${mail.subject}`,
      severity: 'info',
      title: `An email from ${mail.from} has waited ${days(waiting)} days for a reply.`,
      detail: mail.subject,
      action: 'Draft the reply and bring it for approval.'
    });
  }

  // ── what is coming, not just what is ─────────────────────────────────────
  // The rules above read the present. These two read the series: when a product
  // runs out at the rate it is actually selling, and which week does not belong
  // with the others. Both carry their own confidence and stay quiet without it.
  const weeks = [...new Set(tables.sales.map((r) => r.week_start))].sort();
  const unitsByWeek = (product: string): number[] =>
    weeks.map((w) => tables.sales
      .filter((r) => r.week_start === w && r.product === product)
      .reduce((sum, r) => sum + num(r.units), 0));

  for (const item of report.inventory) {
    const history = unitsByWeek(item.product);
    const out = stockoutDate(item.product, item.onHand, history, now);
    // Only worth saying when it is close and nothing is already on the way.
    if (out.days === null || out.days > 14 || item.onOrderUnits > 0) continue;
    found.push({
      key: `stockout:${item.product}`,
      severity: out.days <= 5 ? 'critical' : 'high',
      title: `${item.product} runs out around ${out.date}, in about ${out.days} days.`,
      detail: `${item.onHand} units left${out.acceleratingDemand ? ', and weekly demand is climbing' : ''}.`,
      action: out.acceleratingDemand
        ? `Order from ${item.supplier} now, and above the usual quantity — demand is rising faster than the current rate suggests.`
        : `Place the order with ${item.supplier} now: the delivery has to beat ${out.date}.`
    });
  }

  const revenueByWeek = weeks.map((w) => ({
    label: `the week of ${w}`,
    value: tables.sales.filter((r) => r.week_start === w).reduce((sum, r) => sum + num(r.revenue_usd), 0)
  }));
  for (const odd of anomalies(revenueByWeek).slice(0, 2)) {
    found.push({
      key: `anomaly:${odd.label}`,
      severity: odd.direction === 'below' ? 'high' : 'info',
      title: odd.summary,
      detail: `This is ${odd.score} times the usual variation — ${revenueByWeek.length} weeks of history.`,
      action: odd.direction === 'below'
        ? 'Find what changed that week — a region, a product, or a delivery that slipped.'
        : 'Work out what drove it, and whether it can be repeated.'
    });
  }

  // A sustained fall in the whole business, which no single week would show.
  const revenueTrend = trend(revenueByWeek.map((p) => p.value));
  if (revenueTrend.direction === 'falling' && revenueTrend.confidence !== 'low') {
    found.push({
      key: 'trend:revenue-falling',
      severity: 'high',
      title: `Revenue has been falling for ${revenueTrend.samples} weeks, about ${Math.abs(Math.round(revenueTrend.slope)).toLocaleString('en-US')} dollars a week.`,
      detail: `${revenueTrend.confidence} confidence from ${revenueTrend.samples} weeks.`,
      action: 'Look at the trend by region and product, not at this week alone.'
    });
  }

  // ── the calendar ─────────────────────────────────────────────────────────
  for (const m of input.meetings ?? []) {
    if (m.status && m.status !== 'scheduled') continue;
    const at = dateOf(m.date);
    if (at === null) continue;
    const [hh, mm] = (m.time || '09:00').split(':').map(Number);
    const start = at + (hh || 0) * HOUR + (mm || 0) * 60_000;
    const until = start - now;
    // Today and still ahead. A meeting further out is in the calendar, not in
    // the CEO's face; one that has passed is history, not an alert.
    if (until < 0 || until > RULES.meetingWithinHours * HOUR) continue;
    const mins = Math.round(until / 60_000);
    found.push({
      key: `meeting:${m.id}`,
      severity: until <= HOUR ? 'high' : 'info',
      title: `${m.title} ${mins <= 90 ? `starts in ${mins} minutes` : `is at ${m.time} today`}.`,
      detail: `${m.with ? `With ${m.with}. ` : ''}${m.date} at ${m.time}.`,
      action: 'Make sure the CEO has what they need for it.'
    });
  }

  // ── fold into state: first-seen, escalation, cooldown ────────────────────
  const alerts: Alert[] = [];
  const toAnnounce: Alert[] = [];
  const liveKeys = new Set<string>();
  for (const a of found) {
    liveKeys.add(a.key);
    const fingerprint = `${a.severity}|${a.title}`;
    const before = state.seen[a.key];
    const firstSeen = before?.firstSeen ?? now;
    const full: Alert = { ...a, firstSeen };
    alerts.push(full);

    const isNew = !before;
    const worse = !!before && RANK[a.severity] < RANK[before.severity];
    const changed = !!before && before.fingerprint !== fingerprint;
    const cold = !!before && now - before.lastAnnounced >= RULES.reannounceHours * HOUR;
    const announce = isNew || worse || (changed && cold) || cold;
    if (announce) toAnnounce.push(full);
    state.seen[a.key] = {
      firstSeen,
      severity: a.severity,
      fingerprint,
      lastAnnounced: announce ? now : (before?.lastAnnounced ?? 0)
    };
  }
  // A concern that is no longer true is forgotten, so if it comes back it is new
  // again — which is what a human means by "it is happening again".
  for (const key of Object.keys(state.seen)) if (!liveKeys.has(key)) delete state.seen[key];

  const bySeverity = (a: Alert, b: Alert): number => RANK[a.severity] - RANK[b.severity] || a.key.localeCompare(b.key);
  return { alerts: alerts.sort(bySeverity), toAnnounce: toAnnounce.sort(bySeverity), state };
}
