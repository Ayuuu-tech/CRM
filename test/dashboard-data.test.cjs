'use strict';

/**
 * The dashboard's arithmetic. The cases here are the ones a real company hits:
 * a first run with no history, a week that cannot be compared to anything, a
 * product nobody bought, a supplier row with a blank cell. A dashboard that
 * prints NaN, Infinity or a 100% rise out of a zero is worse than one that says
 * it does not know yet.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const loadTs = require('./load-ts.cjs');

const d = loadTs('src/renderer/src/components/dashboard/dashboardData.ts');
const { seedCompany, buildCompanyReport, readCompanyTables } = loadTs('src/main/demoCompany.ts');

/** The seeded company, shaped the way the company store hands it to the panel. */
function live() {
  const root = mkdtempSync(join(tmpdir(), 'aegis-dash-'));
  seedCompany(root);
  const report = buildCompanyReport(root);
  const tables = readCompanyTables(root);
  const weeks = [...new Set(tables.sales.map((r) => r.week_start))].sort().map((week) => ({
    week,
    revenue: tables.sales.filter((r) => r.week_start === week)
      .reduce((s, r) => s + Number(r.revenue_usd), 0)
  }));
  return {
    weeks,
    regions: report.sales.byRegion.map((r) => ({
      region: r.region, revenue: r.revenue, previousRevenue: r.previousRevenue
    })),
    products: report.sales.byProduct.map((p) => ({ product: p.product, units: p.units, revenue: p.revenue })),
    inventory: tables.inventory,
    stages: report.pipeline.byStage.map((s) => ({ stage: s.stage, deals: s.deals, value: s.value })),
    openTickets: tables.tickets.filter((t) => /open/i.test(t.status))
  };
}

const EMPTY = { weeks: [], regions: [], products: [], inventory: [], stages: [], openTickets: [] };

// ── numbers people read ────────────────────────────────────────────────────

test('money compacts the way a tile needs it', () => {
  assert.equal(d.compactMoney(1_494_000), '$1.5M');
  assert.equal(d.compactMoney(720_000), '$720K');
  assert.equal(d.compactMoney(42_000), '$42K');
  assert.equal(d.compactMoney(960), '$960');
  assert.equal(d.compactMoney(0), '$0');
  assert.equal(d.compactMoney(-230_000), '-$230K');
});

test('a figure that is not a number says so instead of printing NaN', () => {
  assert.equal(d.compactMoney(NaN), '—');
  assert.equal(d.compactMoney(Infinity), '—');
  assert.equal(d.compactCount(undefined), '—');
});

test('counts keep small numbers exact and compact the large ones', () => {
  assert.equal(d.compactCount(6), '6');
  assert.equal(d.compactCount(2624), '2,624');
  assert.equal(d.compactCount(48_000), '48K');
});

// ── change against a previous period ───────────────────────────────────────

test('a rise and a fall both read with their sign and period', () => {
  const up = d.delta(1_494_000, 1_264_000);
  assert.equal(up.pct, 18.2);
  assert.equal(up.direction, 'up');
  assert.equal(up.label, '+18.2% vs last week');

  const down = d.delta(1_000, 1_250);
  assert.equal(down.pct, -20);
  assert.equal(down.direction, 'down');
  assert.equal(down.label, '-20% vs last week');
});

test('the first week has nothing to compare against — never an infinite rise', () => {
  const first = d.delta(1_494_000, 0);
  assert.equal(first.pct, null);
  assert.equal(first.label, 'no comparison yet');
  assert.equal(Number.isFinite(first.abs), true);
});

test('flat is flat, not a tiny rise', () => {
  assert.equal(d.delta(500, 500).direction, 'flat');
  assert.equal(d.delta(500, 500).pct, 0);
});

// ── stock ──────────────────────────────────────────────────────────────────

test('days of cover come from the real sales rate', () => {
  assert.equal(d.daysOfCover(900, 2624), 2.4);     // the seeded SmartHub
  assert.equal(d.daysOfCover(4200, 1360), 21.6);
});

test('a product nobody bought has no cover figure rather than infinite cover', () => {
  assert.equal(d.daysOfCover(500, 0), 0);
  assert.equal(Number.isFinite(d.daysOfCover(500, 0)), true);
});

test('severity reads the run rate, not only the reorder point', () => {
  assert.equal(d.stockStatus(900, 3000, 2.4), 'critical');   // below the point AND days left
  assert.equal(d.stockStatus(4200, 1500, 21.6), 'good');
  // Slow seller under its reorder point: worth flagging, not an emergency.
  assert.equal(d.stockStatus(1000, 3000, 40), 'warning');
  // Above the reorder point but selling out fast: still a warning.
  assert.equal(d.stockStatus(5000, 1500, 5), 'warning');
});

// ── bars ───────────────────────────────────────────────────────────────────

test('bars are scaled against the largest bar, and the largest fills the track', () => {
  const bars = d.toBars([{ label: 'A', value: 100 }, { label: 'B', value: 50 }, { label: 'C', value: 0 }]);
  assert.deepEqual(bars.map((b) => b.ratio), [1, 0.5, 0]);
});

test('bars with no data draw nothing instead of dividing by zero', () => {
  const bars = d.toBars([{ label: 'A', value: 0 }, { label: 'B', value: 0 }]);
  assert.deepEqual(bars.map((b) => b.ratio), [0, 0]);
  const negative = d.toBars([{ label: 'A', value: -5 }]);
  assert.equal(negative[0].ratio, 0);
});

test('regions come back strongest first, each carrying its own change', () => {
  const bars = d.regionBars(live().regions);
  assert.deepEqual(bars.map((b) => b.label), ['North', 'East', 'South', 'West']);
  assert.equal(bars[0].ratio, 1);
  assert.equal(bars[0].delta.pct, 32.9);
  assert.ok(bars[1].ratio < 1 && bars[1].ratio > 0);
});

test('the pipeline shows what is still open — won and lost are history', () => {
  const bars = d.pipelineBars(live().stages);
  const labels = bars.map((b) => b.label);
  assert.equal(labels.includes('Won'), false);
  assert.equal(labels.includes('Lost'), false);
  // Ordered by value, biggest first — the stage with the most money at stake
  // is the one the CEO reads first.
  assert.deepEqual(labels, ['Negotiation', 'Qualified', 'Proposal']);
  assert.match(bars[0].sub, /5 deals/);
});

test('one open deal is a deal, not "1 deals"', () => {
  const bars = d.pipelineBars([{ stage: 'Proposal', deals: 1, value: 1000 }]);
  assert.equal(bars[0].sub, '1 deal');
});

// ── the meter list ─────────────────────────────────────────────────────────

test('inventory meters put the product in trouble at the top, with what to do', () => {
  const data = live();
  const meters = d.inventoryMeters(data.inventory, data.products);
  assert.equal(meters[0].product, 'Product A');
  assert.equal(meters[0].status, 'critical');
  assert.equal(meters[0].cover, 2.4);
  // An order quantity stays exact — "6K units" is not something anyone orders.
  assert.match(meters[0].action, /Order 6,000 units from Shenzhen Lumen Tech \(\$720K\)/);
  assert.equal(meters[meters.length - 1].status, 'good');
  assert.equal(meters[meters.length - 1].action, null, 'a healthy product needs no action line');
});

test('a meter fills against its own reorder point and never past full', () => {
  const meters = d.inventoryMeters(
    [{ product: 'X', sku: 'X1', on_hand_units: 6000, reorder_point_units: 1500, supplier: 'S', unit_cost_usd: 10, suggested_order_units: 0 }],
    [{ product: 'X', units: 100, revenue: 1000 }]
  );
  assert.equal(meters[0].ratio, 1);
});

test('a blank or missing cell is read as zero, not as NaN', () => {
  const meters = d.inventoryMeters(
    [{ product: 'Y', sku: '', on_hand_units: '', reorder_point_units: '', supplier: '', unit_cost_usd: '', suggested_order_units: '' }],
    []
  );
  assert.equal(meters[0].onHand, 0);
  assert.equal(meters[0].ratio, 0);
  assert.equal(Number.isFinite(meters[0].cover), true);
});

// ── the tiles ──────────────────────────────────────────────────────────────

test('the tiles lead with the figures the seeded company actually has', () => {
  const tiles = d.kpis(live());
  const byKey = Object.fromEntries(tiles.map((t) => [t.key, t]));
  assert.equal(byKey.revenue.value, '$1.5M');
  assert.equal(byKey.revenue.delta.pct, 18.2);
  assert.equal(byKey.revenue.upIsGood, true);
  assert.equal(byKey.pipeline.value, '$2.5M');
  assert.match(byKey.cover.label, /Product A/);
  assert.equal(byKey.cover.value, '2.4 days');
  assert.equal(byKey.cover.status, 'critical');
  assert.equal(byKey.tickets.value, '12');
  assert.equal(byKey.tickets.status, 'warning');   // four of them are high priority
});

test('a brand-new company renders tiles instead of crashing', () => {
  const tiles = d.kpis(EMPTY);
  assert.equal(tiles.length, 4);
  assert.equal(tiles[0].value, '$0');
  assert.equal(tiles[0].delta.pct, null);
  assert.equal(tiles.find((t) => t.key === 'cover').value, '—');
  for (const t of tiles) assert.equal(t.value.includes('NaN'), false, t.key);
});

test('one week of history gives a figure but no comparison', () => {
  const one = { ...EMPTY, weeks: [{ week: '2026-09-14', revenue: 1_494_000 }] };
  const tile = d.kpis(one)[0];
  assert.equal(tile.value, '$1.5M');
  assert.equal(tile.delta.pct, null);
  assert.equal(tile.delta.label, 'no comparison yet');
});

// ── the sparkline ──────────────────────────────────────────────────────────

test('a sparkline normalises into its box, newest last', () => {
  const pts = d.sparkPoints([100, 150, 200]);
  assert.equal(pts.length, 3);
  assert.deepEqual(pts[0], { x: 0, y: 1 });        // lowest sits on the floor
  assert.deepEqual(pts[2], { x: 1, y: 0 });        // highest on the ceiling
});

test('a flat or too-short series draws no sparkline rather than a divide by zero', () => {
  assert.deepEqual(d.sparkPoints([500, 500, 500]).map((p) => p.y), [0.5, 0.5, 0.5]);
  assert.deepEqual(d.sparkPoints([500]), []);
  assert.deepEqual(d.sparkPoints([]), []);
});
