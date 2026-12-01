/**
 * The dashboard's numbers, separated from the pixels that draw them.
 *
 * Everything here is a pure function of the company store's rows, so the figures
 * on screen can be tested without a renderer — and so the failures that actually
 * happen to a dashboard (an empty company on first run, one week of history, a
 * product with no sales, a zero divisor) are covered by tests rather than by a
 * NaN in front of the user.
 *
 * Shaping only: no colors, no SVG, no DOM. `DashboardPanel.tsx` draws this.
 */

export interface SalesRegionRow { region: string; revenue: number; previousRevenue: number }
export interface SalesWeekRow { week: string; revenue: number }
export interface ProductRow { product: string; units: number; revenue: number }
export interface InventoryRow {
  product: string; sku: string;
  on_hand_units: number; reorder_point_units: number;
  supplier: string; unit_cost_usd: number; suggested_order_units: number;
}
export interface StageRow { stage: string; deals: number; value: number }
export interface TicketRow { ticket_id: string; customer: string; priority: string; subject: string }

export type Status = 'good' | 'warning' | 'critical';

/** Money for a tile or a label: compact, never more than one decimal. */
export function compactMoney(amount: number): string {
  if (!Number.isFinite(amount)) return '—';
  const n = Math.abs(Math.round(amount));
  const sign = amount < 0 ? '-' : '';
  if (n >= 1_000_000) return `${sign}$${trimZero(n / 1_000_000)}M`;
  if (n >= 1_000) return `${sign}$${trimZero(n / 1_000)}K`;
  return `${sign}$${n}`;
}

/** Counts (units, deals, tickets) — same compaction, no currency. */
export function compactCount(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const n = Math.abs(Math.round(value));
  const sign = value < 0 ? '-' : '';
  if (n >= 1_000_000) return `${sign}${trimZero(n / 1_000_000)}M`;
  if (n >= 10_000) return `${sign}${trimZero(n / 1_000)}K`;
  return `${sign}${n.toLocaleString('en-US')}`;
}

function trimZero(value: number): string {
  const one = Math.round(value * 10) / 10;
  return Number.isInteger(one) ? String(one) : one.toFixed(1);
}

export interface Delta {
  /** Percent change, one decimal. Null when there is nothing to compare against. */
  pct: number | null;
  /** The absolute move, for the label. */
  abs: number;
  /** 'up' | 'down' | 'flat' — direction only; whether that is GOOD is the caller's. */
  direction: 'up' | 'down' | 'flat';
  /** Ready-to-read label, e.g. "+18.2% vs last week" or "no comparison yet". */
  label: string;
}

/**
 * Change against a previous value.
 *
 * A first week has no previous week, and a product that sold nothing last week
 * divides by zero — both are real on day one, and both must read as "no
 * comparison" rather than as an infinite rise.
 */
export function delta(current: number, previous: number, period = 'last week'): Delta {
  const abs = current - previous;
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous <= 0) {
    return { pct: null, abs, direction: abs > 0 ? 'up' : abs < 0 ? 'down' : 'flat', label: 'no comparison yet' };
  }
  const pct = Math.round((abs / previous) * 1000) / 10;
  const direction = pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat';
  const sign = pct > 0 ? '+' : '';
  return { pct, abs, direction, label: `${sign}${pct}% vs ${period}` };
}

/** How long the stock lasts at this week's rate, in days. 0 when nothing sells. */
export function daysOfCover(onHand: number, unitsPerWeek: number): number {
  if (!(unitsPerWeek > 0) || !Number.isFinite(onHand)) return 0;
  return Math.round((onHand / (unitsPerWeek / 7)) * 10) / 10;
}

/**
 * Stock severity. Deliberately NOT a pure threshold on days: a product can be
 * under its reorder point with weeks of cover (slow seller) or above it with two
 * days left (a sudden run), and both deserve attention.
 */
export function stockStatus(onHand: number, reorderPoint: number, cover: number): Status {
  if (cover > 0 && cover <= 3) return 'critical';
  if (onHand < reorderPoint) return cover <= 7 ? 'critical' : 'warning';
  return cover > 0 && cover <= 7 ? 'warning' : 'good';
}

export interface Bar { label: string; value: number; ratio: number; sub?: string }

/**
 * Bars on a shared baseline: each ratio is the value against the LARGEST value,
 * not against the total, because these bars compare magnitudes.
 * A zero or negative max would make every ratio meaningless, so it draws nothing.
 */
export function toBars(rows: { label: string; value: number; sub?: string }[]): Bar[] {
  const max = rows.reduce((m, r) => (Number.isFinite(r.value) && r.value > m ? r.value : m), 0);
  return rows.map((r) => ({
    label: r.label,
    value: Number.isFinite(r.value) ? r.value : 0,
    sub: r.sub,
    ratio: max > 0 && r.value > 0 ? Math.min(1, r.value / max) : 0
  }));
}

/** Regions, strongest first, each carrying its own week-on-week move. */
export function regionBars(rows: SalesRegionRow[]): (Bar & { delta: Delta })[] {
  const sorted = [...rows].sort((a, b) => b.revenue - a.revenue);
  const bars = toBars(sorted.map((r) => ({ label: r.region, value: r.revenue })));
  return bars.map((b, i) => ({ ...b, delta: delta(sorted[i].revenue, sorted[i].previousRevenue) }));
}

/** Open pipeline by stage, largest first. Won and Lost are history, not pipeline. */
export function pipelineBars(rows: StageRow[]): Bar[] {
  const open = rows.filter((r) => !/^(won|lost)$/i.test(r.stage));
  const sorted = [...open].sort((a, b) => b.value - a.value);
  return toBars(sorted.map((r) => ({
    label: r.stage,
    value: r.value,
    sub: `${r.deals} ${r.deals === 1 ? 'deal' : 'deals'}`
  })));
}

export interface Meter {
  product: string; sku: string; onHand: number; reorderPoint: number;
  cover: number; status: Status;
  /** Fill against the reorder point, capped at 1 — the limit this meter is read against. */
  ratio: number;
  /** What to do about it, when it is not fine. */
  action: string | null;
}

/** One row per product: the name, a bar against its reorder point, and a figure. */
export function inventoryMeters(inventory: InventoryRow[], products: ProductRow[]): Meter[] {
  const weekly = new Map(products.map((p) => [p.product, p.units]));
  return inventory.map((row) => {
    const onHand = Number(row.on_hand_units) || 0;
    const reorderPoint = Number(row.reorder_point_units) || 0;
    const cover = daysOfCover(onHand, weekly.get(row.product) ?? 0);
    const status = stockStatus(onHand, reorderPoint, cover);
    const order = Number(row.suggested_order_units) || 0;
    const cost = Number(row.unit_cost_usd) || 0;
    return {
      product: row.product, sku: row.sku, onHand, reorderPoint, cover, status,
      ratio: reorderPoint > 0 ? Math.min(1, onHand / reorderPoint) : onHand > 0 ? 1 : 0,
      action: status === 'good' ? null
        : `Order ${compactCount(order)} units from ${row.supplier} (${compactMoney(order * cost)})`
    };
  }).sort((a, b) => rank(a.status) - rank(b.status) || a.cover - b.cover);
}

const rank = (s: Status): number => (s === 'critical' ? 0 : s === 'warning' ? 1 : 2);

export interface Kpi {
  key: string;
  label: string;
  value: string;
  delta?: Delta;
  /** True when a RISE is the good direction — the tile colors the delta from this. */
  upIsGood?: boolean;
  /** Up to 12 points for the tile's sparkline, oldest first. */
  trend?: number[];
  status?: Status;
}

export interface DashboardInput {
  weeks: SalesWeekRow[];
  regions: SalesRegionRow[];
  products: ProductRow[];
  inventory: InventoryRow[];
  stages: StageRow[];
  openTickets: TicketRow[];
}

/** The row of headline tiles. Order is the reading order, not the data's order. */
export function kpis(input: DashboardInput): Kpi[] {
  const weeks = [...input.weeks].sort((a, b) => a.week.localeCompare(b.week));
  const current = weeks[weeks.length - 1]?.revenue ?? 0;
  const previous = weeks[weeks.length - 2]?.revenue ?? 0;
  const meters = inventoryMeters(input.inventory, input.products);
  const worst = meters[0];
  const openValue = input.stages
    .filter((s) => !/^(won|lost)$/i.test(s.stage))
    .reduce((sum, s) => sum + (Number(s.value) || 0), 0);
  const openDeals = input.stages
    .filter((s) => !/^(won|lost)$/i.test(s.stage))
    .reduce((sum, s) => sum + (Number(s.deals) || 0), 0);
  const high = input.openTickets.filter((t) => /high/i.test(t.priority)).length;

  return [
    {
      key: 'revenue',
      label: 'Revenue this week',
      value: compactMoney(current),
      delta: delta(current, previous),
      upIsGood: true,
      trend: weeks.slice(-12).map((w) => w.revenue)
    },
    {
      key: 'pipeline',
      label: 'Open pipeline',
      value: compactMoney(openValue),
      delta: undefined,
      upIsGood: true,
      status: undefined,
      trend: undefined,
      ...(openDeals ? { } : { })
    },
    {
      key: 'cover',
      label: worst ? `Stock cover — ${worst.product}` : 'Stock cover',
      value: worst ? `${worst.cover} days` : '—',
      status: worst?.status ?? 'good'
    },
    {
      key: 'tickets',
      label: 'Open tickets',
      value: compactCount(input.openTickets.length),
      status: high > 0 ? 'warning' : 'good'
    }
  ];
}

/** The pipeline tile's subtitle needs the deal count; kept out of `value`. */
export function openDealCount(stages: StageRow[]): number {
  return stages.filter((s) => !/^(won|lost)$/i.test(s.stage))
    .reduce((sum, s) => sum + (Number(s.deals) || 0), 0);
}

/** Sparkline points in a 0–1 box, oldest first. Flat series sit on the middle. */
export function sparkPoints(values: number[]): { x: number; y: number }[] {
  const points = values.filter((v) => Number.isFinite(v));
  if (points.length < 2) return [];
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min;
  return points.map((v, i) => ({
    x: i / (points.length - 1),
    y: span > 0 ? 1 - (v - min) / span : 0.5
  }));
}
