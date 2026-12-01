'use strict';

/**
 * The watcher rules. These decide when the company interrupts a human, so the
 * cost of getting them wrong is paid twice: a missed alert is a problem nobody
 * saw, and a noisy one teaches the user to ignore the next real alert.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const loadTs = require('./load-ts.cjs');

const { evaluate, EMPTY_STATE, RULES } = loadTs('src/main/watchers.ts');
const { seedCompany, buildCompanyReport, readCompanyTables } = loadTs('src/main/demoCompany.ts');

const DAY = 86_400_000;
const NOW = Date.parse('2026-09-18T09:00:00Z');

function company() {
  const root = mkdtempSync(join(tmpdir(), 'aegis-watch-'));
  seedCompany(root);
  return { report: buildCompanyReport(root), tables: readCompanyTables(root) };
}

const keys = (result) => result.alerts.map((a) => a.key);

test('the seeded company raises its real problem: Product A is nearly out', () => {
  const r = evaluate(company(), EMPTY_STATE, NOW);
  const stock = r.alerts.find((a) => a.key === 'stock:Product A');
  assert.ok(stock, `expected a stock alert, got ${keys(r).join(', ')}`);
  assert.equal(stock.severity, 'critical');          // ~2.4 days of cover, nothing on order
  assert.match(stock.action, /purchase order/i);
  assert.match(stock.action, /Shenzhen Lumen Tech/);
});

test('products with cover do not raise anything', () => {
  const r = evaluate(company(), EMPTY_STATE, NOW);
  assert.equal(r.alerts.some((a) => a.key === 'stock:Product B'), false);
  assert.equal(r.alerts.some((a) => a.key === 'stock:Product C'), false);
});

test('stock already on order is a chase, not a reorder', () => {
  const c = company();
  c.report.inventory[0].onOrderUnits = 6000;
  const stock = evaluate(c, EMPTY_STATE, NOW).alerts.find((a) => a.key === 'stock:Product A');
  assert.equal(stock.severity, 'high');              // still low, but no longer critical
  assert.match(stock.action, /Chase/);
});

test('a deal is never called stalled on the first sighting', () => {
  const r = evaluate(company(), EMPTY_STATE, NOW);
  assert.equal(r.alerts.some((a) => a.key.startsWith('deal-stalled:')), false);
});

test('a deal that has not moved for days is reported with its age', () => {
  const c = company();
  const first = evaluate(c, EMPTY_STATE, NOW);
  const later = evaluate(c, first.state, NOW + (RULES.dealStallDays + 1) * DAY);
  const stalled = later.alerts.find((a) => a.key === 'deal-stalled:D-1041');
  assert.ok(stalled, `expected D-1041 stalled, got ${keys(later).join(', ')}`);
  assert.match(stalled.title, /6 days/);
  assert.equal(stalled.severity, 'high');            // 185k deal
});

test('moving a deal to a new stage restarts its clock', () => {
  const c = company();
  const first = evaluate(c, EMPTY_STATE, NOW);
  c.tables.deals.find((d) => d.deal_id === 'D-1041').stage = 'Won';
  const later = evaluate(c, first.state, NOW + 30 * DAY);
  assert.equal(later.alerts.some((a) => a.key === 'deal-stalled:D-1041'), false);
});

test('a high-priority ticket is late after a day, a normal one is not', () => {
  const c = company();
  const first = evaluate(c, EMPTY_STATE, NOW);
  const nextDay = evaluate(c, first.state, NOW + 25 * 3_600_000);
  const late = nextDay.alerts.filter((a) => a.key.startsWith('ticket:'));
  // Every High one that is still open, and nothing else — the Medium and Low
  // tickets are not late after a day and must not crowd the list.
  assert.deepEqual(late.map((a) => a.key).sort(),
    ['ticket:T-3301', 'ticket:T-3305', 'ticket:T-3310', 'ticket:T-3315']);
  assert.ok(late.every((a) => a.severity === 'high'));
});

test('a revenue fall is raised, a rise is not', () => {
  const c = company();
  assert.equal(evaluate(c, EMPTY_STATE, NOW).alerts.some((a) => a.key === 'revenue:drop'), false);
  c.report.sales.changePct = -18.4;
  const down = evaluate(c, EMPTY_STATE, NOW).alerts.find((a) => a.key === 'revenue:drop');
  assert.equal(down.severity, 'critical');
  assert.match(down.title, /down 18.4 percent/);
});

test('a purchase order past its lead time is chased', () => {
  const c = company();
  c.tables.purchaseOrders.push({
    po_id: 'PO-2032', date: '2026-09-01', product: 'Product A', sku: 'ORN-HUB-01',
    supplier: 'Shenzhen Lumen Tech', units: '6000', unit_cost_usd: '120',
    total_usd: '720000', status: 'Pending supplier confirmation', approved_by: 'CEO', notes: ''
  });
  const late = evaluate(c, EMPTY_STATE, NOW).alerts.find((a) => a.key === 'po-late:PO-2032');
  assert.ok(late);
  assert.match(late.detail, /Shenzhen Lumen Tech/);
});

test('mail waiting over a day is raised; fresh mail is not', () => {
  const c = company();
  const r = evaluate({ ...c, pendingMail: [
    { from: 'buyer@gmail.com', subject: 'Bulk order', receivedAt: NOW - 3 * DAY },
    { from: 'other@gmail.com', subject: 'Just now', receivedAt: NOW - 3_600_000 }
  ] }, EMPTY_STATE, NOW);
  const mail = r.alerts.filter((a) => a.key.startsWith('mail:'));
  assert.equal(mail.length, 1);
  assert.match(mail[0].title, /3 days/);
});

// ── the quiet rules ────────────────────────────────────────────────────────

test('an unchanged alert is announced once, not on every poll', () => {
  const c = company();
  const first = evaluate(c, EMPTY_STATE, NOW);
  assert.ok(first.toAnnounce.some((a) => a.key === 'stock:Product A'));
  const second = evaluate(c, first.state, NOW + 10 * 60_000);
  assert.equal(second.toAnnounce.length, 0);
  assert.ok(second.alerts.length > 0, 'it is still true, just not re-announced');
});

test('an alert that gets worse is announced again immediately', () => {
  const c = company();
  c.report.inventory[0].onOrderUnits = 6000;                    // starts as 'high'
  const first = evaluate(c, EMPTY_STATE, NOW);
  c.report.inventory[0].onOrderUnits = 0;                       // now critical
  const second = evaluate(c, first.state, NOW + 60_000);
  assert.ok(second.toAnnounce.some((a) => a.key === 'stock:Product A'));
});

test('a standing alert comes back after the cooldown', () => {
  const c = company();
  const first = evaluate(c, EMPTY_STATE, NOW);
  const later = evaluate(c, first.state, NOW + (RULES.reannounceHours + 1) * 3_600_000);
  assert.ok(later.toAnnounce.some((a) => a.key === 'stock:Product A'));
});

test('a resolved concern is forgotten, so its return counts as new', () => {
  const c = company();
  const first = evaluate(c, EMPTY_STATE, NOW);
  c.report.inventory[0].low = false;
  c.report.inventory[0].daysOfCover = 40;
  const fixed = evaluate(c, first.state, NOW + 60_000);
  assert.equal(fixed.state.seen['stock:Product A'], undefined);
  c.report.inventory[0].low = true;
  c.report.inventory[0].daysOfCover = 2;
  const back = evaluate(c, fixed.state, NOW + 120_000);
  assert.ok(back.toAnnounce.some((a) => a.key === 'stock:Product A'));
});

test('alerts come back worst first', () => {
  const c = company();
  c.report.sales.changePct = -20;
  const r = evaluate(c, EMPTY_STATE, NOW);
  const severities = r.alerts.map((a) => a.severity);
  assert.deepEqual([...severities].sort((a, b) => ({ critical: 0, high: 1, info: 2 })[a] - ({ critical: 0, high: 1, info: 2 })[b]), severities);
});

// ── the calendar ───────────────────────────────────────────────────────────

test('a meeting later today is raised, one next week is not', () => {
  const c = company();
  const today = new Date(NOW).toISOString().slice(0, 10);
  const meetings = [
    { id: 'M-001', title: 'Weekly sales review', date: today, time: '15:00', with: 'Priya Mehta', status: 'scheduled' },
    { id: 'M-009', title: 'Board meeting', date: '2026-09-30', time: '11:00', status: 'scheduled' }
  ];
  const keys = evaluate({ ...c, meetings }, EMPTY_STATE, NOW).alerts.map((a) => a.key);
  assert.ok(keys.includes('meeting:M-001'), keys.join(', '));
  assert.equal(keys.includes('meeting:M-009'), false);
});

test('a meeting within the hour is urgent and says how long is left', () => {
  const c = company();
  const soon = new Date(NOW + 40 * 60_000);
  const meetings = [{
    id: 'M-002', title: 'Supplier call', date: soon.toISOString().slice(0, 10),
    time: `${String(soon.getHours()).padStart(2, '0')}:${String(soon.getMinutes()).padStart(2, '0')}`,
    with: 'Shenzhen Lumen Tech', status: 'scheduled'
  }];
  const alert = evaluate({ ...c, meetings }, EMPTY_STATE, NOW).alerts.find((a) => a.key === 'meeting:M-002');
  assert.ok(alert, 'expected the imminent meeting');
  assert.equal(alert.severity, 'high');
  assert.match(alert.title, /starts in \d+ minutes/);
  assert.match(alert.detail, /Shenzhen Lumen Tech/);
});

test('a meeting that is done, cancelled or past is never raised', () => {
  const c = company();
  const today = new Date(NOW).toISOString().slice(0, 10);
  const meetings = [
    { id: 'M-003', title: 'Done already', date: today, time: '15:00', status: 'done' },
    { id: 'M-004', title: 'Called off', date: today, time: '16:00', status: 'cancelled' },
    { id: 'M-005', title: 'This morning', date: today, time: '08:00', status: 'scheduled' }   // NOW is 09:00 UTC
  ];
  const keys = evaluate({ ...c, meetings }, EMPTY_STATE, NOW).alerts.map((a) => a.key);
  assert.deepEqual(keys.filter((k) => k.startsWith('meeting:')), []);
});

// ── what is coming (forecast-driven rules) ─────────────────────────────────

/** A company whose weekly sales history we control. */
function withHistory(rows) {
  const { report, tables } = company();
  tables.sales = rows;
  return { report, tables };
}

test('a product about to run out is raised with its date', () => {
  const c = company();
  const out = evaluate(c, EMPTY_STATE, NOW).alerts.find((a) => a.key === 'stockout:Product A');
  assert.ok(out, 'the SmartHub has 900 units and sells 2,624 a week');
  assert.equal(out.severity, 'critical');
  assert.match(out.title, /runs out around \d{4}-\d{2}-\d{2}/);
  assert.match(out.action, /Shenzhen Lumen Tech/);
});

test('a product with stock already on order is not chased again', () => {
  const c = company();
  c.report.inventory[0].onOrderUnits = 6000;
  const keys = evaluate(c, EMPTY_STATE, NOW).alerts.map((a) => a.key);
  assert.equal(keys.includes('stockout:Product A'), false);
});

test('a healthy product gets no stockout alert', () => {
  const c = company();
  const keys = evaluate(c, EMPTY_STATE, NOW).alerts.map((a) => a.key);
  assert.equal(keys.includes('stockout:Product B'), false);
  assert.equal(keys.includes('stockout:Product C'), false);
});

test('an unusual week is flagged once there is enough history to judge', () => {
  // Six weeks, steady, then one collapse — the kind of thing a weekly report hides.
  const rows = [];
  const steady = ['2026-08-03', '2026-08-10', '2026-08-17', '2026-08-24', '2026-08-31'];
  for (const week of steady) {
    rows.push({ week_start: week, region: 'North', product: 'Product A', units: '600', revenue_usd: '150000' });
  }
  rows.push({ week_start: '2026-09-07', region: 'North', product: 'Product A', units: '100', revenue_usd: '20000' });
  const alerts = evaluate(withHistory(rows), EMPTY_STATE, NOW).alerts;
  const odd = alerts.find((a) => a.key.startsWith('anomaly:'));
  assert.ok(odd, alerts.map((a) => a.key).join(', '));
  assert.match(odd.title, /well below normal/);
  assert.match(odd.action, /what changed that week/);
});

test('the seeded dip is found in the seeded history', () => {
  // The demo company has twelve weeks with one collapsed week in it (2026-08-03,
  // 852k against a climb through 1.0-1.2M). The detector is supposed to find
  // that one, and not the ten ordinary weeks around it.
  const odd = evaluate(company(), EMPTY_STATE, NOW).alerts.filter((a) => a.key.startsWith('anomaly:'));
  const dip = odd.find((a) => a.key === 'anomaly:the week of 2026-08-03');
  assert.ok(dip, odd.map((a) => a.title).join(' | '));
  assert.match(dip.title, /well below/);
  assert.equal(dip.severity, 'high');
  assert.match(dip.action, /what changed that week/);
});

test('an unusually GOOD week is noted, but never as something wrong', () => {
  // This week is 230k above the trend. Telling the CEO is useful; filing it at
  // the same severity as a collapse would make the attention list meaningless.
  const odd = evaluate(company(), EMPTY_STATE, NOW).alerts.filter((a) => a.key.startsWith('anomaly:'));
  const jump = odd.find((a) => a.title.includes('well above'));
  assert.ok(jump, odd.map((a) => a.title).join(' | '));
  assert.equal(jump.severity, 'info');
  assert.match(jump.action, /repeated/);
});

test('no more than two odd weeks are ever raised at once', () => {
  // Twelve weeks of history must not become twelve alerts.
  const odd = evaluate(company(), EMPTY_STATE, NOW).alerts.filter((a) => a.key.startsWith('anomaly:'));
  assert.ok(odd.length <= 2, `${odd.length} anomaly alerts`);
});

test('a company trading normally raises no anomaly', () => {
  const c = company();
  // Replace the history with a steady climb and the dip is gone with it.
  const weeks = [...new Set(c.tables.sales.map((r) => r.week_start))].sort();
  c.tables.sales = weeks.map((week, i) => ({
    week_start: week, region: 'North', product: 'Product A',
    units: String(4000 + i * 100), revenue_usd: String((1_000_000 + i * 25_000))
  }));
  const keys = evaluate(c, EMPTY_STATE, NOW).alerts.map((a) => a.key);
  assert.equal(keys.some((k) => k.startsWith('anomaly:')), false);
});

test('a sustained fall is raised even when no single week looks odd', () => {
  const weeks = ['2026-08-03', '2026-08-10', '2026-08-17', '2026-08-24', '2026-08-31', '2026-09-07'];
  const revenues = [300000, 270000, 240000, 210000, 180000, 150000];
  const rows = weeks.map((week, i) => ({
    week_start: week, region: 'North', product: 'Product A',
    units: String(revenues[i] / 250), revenue_usd: String(revenues[i])
  }));
  const alert = evaluate(withHistory(rows), EMPTY_STATE, NOW).alerts.find((a) => a.key === 'trend:revenue-falling');
  assert.ok(alert, 'a six-week slide must be visible');
  assert.match(alert.title, /falling for 6 weeks/);
  assert.equal(alert.severity, 'high');
});

test('a rising business is never told its revenue is falling', () => {
  const keys = evaluate(company(), EMPTY_STATE, NOW).alerts.map((a) => a.key);
  assert.equal(keys.includes('trend:revenue-falling'), false);
});

// ── purchase orders: whose problem is it ───────────────────────────────────

test('an order waiting on the CEO is raised as theirs, not as the supplier being slow', () => {
  const c = company();
  c.tables.purchaseOrders = [{
    po_id: 'PO-9001', date: '2026-09-16', product: 'Product D', sku: 'ORN-SPK-04',
    supplier: 'Shenzhen Lumen Tech', units: '1800', unit_cost_usd: '165',
    total_usd: '297000', status: 'Awaiting CEO approval', approved_by: '', notes: ''
  }];
  const alerts = evaluate(c, EMPTY_STATE, NOW).alerts;
  const mine = alerts.find((a) => a.key === 'po-approval:PO-9001');
  assert.ok(mine, alerts.map((a) => a.key).join(', '));
  assert.match(mine.action, /Approve or decline/);
  assert.match(mine.detail, /no stock is on its way/);
  // Chasing a supplier about an order nobody has placed would be absurd.
  assert.equal(alerts.some((a) => a.key === 'po-late:PO-9001'), false);
});

test('a PO whose status says "not received" is still chased', () => {
  // This status once matched a search for "received" and the late order was
  // skipped entirely — the one PO most worth chasing was the one that went
  // quiet.
  const c = company();
  c.tables.purchaseOrders = [{
    po_id: 'PO-9002', date: '2026-07-01', product: 'Product A', sku: 'ORN-HUB-01',
    supplier: 'Shenzhen Lumen Tech', units: '6000', unit_cost_usd: '120',
    total_usd: '720000', status: 'Overdue - supplier confirmation not received',
    approved_by: 'CEO', notes: ''
  }];
  const late = evaluate(c, EMPTY_STATE, NOW).alerts.find((a) => a.key === 'po-late:PO-9002');
  assert.ok(late, 'an overdue order must not be read as a delivered one');
  assert.match(late.action, /Chase Shenzhen Lumen Tech/);
});

test('a received or cancelled order is nobody problem', () => {
  const c = company();
  c.tables.purchaseOrders = [
    { po_id: 'PO-9003', date: '2026-07-01', product: 'Product A', supplier: 'X', units: '10',
      unit_cost_usd: '1', total_usd: '10', status: 'Received', approved_by: 'CEO', notes: '' },
    { po_id: 'PO-9004', date: '2026-07-01', product: 'Product A', supplier: 'X', units: '10',
      unit_cost_usd: '1', total_usd: '10', status: 'Cancelled', approved_by: 'CEO', notes: '' }
  ];
  const keys = evaluate(c, EMPTY_STATE, NOW).alerts.map((a) => a.key);
  assert.equal(keys.some((k) => k.includes('PO-9003') || k.includes('PO-9004')), false);
});
