'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, appendFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const loadTs = require('./load-ts.cjs');

const d = loadTs('src/main/demoCompany.ts');
const { seedCompany, buildCompanyReport, refreshCompanyReport } = d;

function freshHive() {
  const root = mkdtempSync(join(tmpdir(), 'aegis-company-'));
  seedCompany(root);
  return root;
}

test('the seeded week matches the AegisAI demo script', () => {
  const r = buildCompanyReport(freshHive());
  assert.equal(r.sales.revenue, 1494000);
  assert.equal(r.sales.previousRevenue, 1264000);
  assert.equal(r.sales.changeUsd, 230000);
  assert.equal(r.sales.changePct, 18.2);
  assert.equal(r.sales.bestRegion, 'North');
  const a = r.inventory.find((i) => i.product === 'Product A');
  assert.equal(a.low, true);
  assert.equal(a.onOrderUnits, 0);
  assert.equal(a.suggestedOrderUsd, 720000);
});

test('an open purchase order shows as on order in the report', () => {
  const root = freshHive();
  appendFileSync(join(root, 'company', 'purchase_orders.csv'),
    'PO-2032,2026-09-18,Product A,ORN-HUB-01,Shenzhen Lumen Tech,6000,120,720000,Pending supplier confirmation,CEO,Restock\n');
  const r = refreshCompanyReport(root);
  assert.equal(r.inventory.find((i) => i.product === 'Product A').onOrderUnits, 6000);
  assert.match(readFileSync(join(root, 'company', 'REPORT.md'), 'utf8'), /LOW, PO placed/);
});

test('seeding never overwrites work an agent already wrote', () => {
  const root = freshHive();
  const decisions = join(root, 'company', 'decisions.md');
  writeFileSync(decisions, '# kept\n');
  seedCompany(root);
  assert.equal(readFileSync(decisions, 'utf8'), '# kept\n');
});

// ── what counts as stock that is actually coming ───────────────────────────

test('a purchase order status is read as a state, not searched for a word', () => {
  // "confirmation not received" once matched a search for "received", and six
  // thousand units silently stopped counting as incoming.
  assert.equal(d.poState('Received'), 'arrived');
  assert.equal(d.poState('Overdue - supplier confirmation not received'), 'incoming');
  assert.equal(d.poState('Partially received'), 'incoming');
  assert.equal(d.poState('Cancelled'), 'cancelled');
  assert.equal(d.poState('In transit'), 'incoming');
  assert.equal(d.poState('Pending supplier confirmation'), 'incoming');
  assert.equal(d.poState(''), 'incoming');
  assert.equal(d.poState(undefined), 'incoming');
});

test('an order waiting on the CEO is not incoming stock', () => {
  // The failure this prevents: telling the one person who can unblock an order
  // that the stock is already on its way.
  assert.equal(d.poState('Awaiting CEO approval'), 'needs-approval');
  assert.equal(d.poState('Pending approval'), 'needs-approval');
  assert.equal(d.poState('Needs CEO approval'), 'needs-approval');
  assert.equal(d.poState('Draft'), 'needs-approval');
});

test('the two kinds of pending are counted apart, in the seeded company', () => {
  const root = mkdtempSync(join(tmpdir(), 'aegis-po-'));
  seedCompany(root);
  const inv = buildCompanyReport(root).inventory;
  const dProduct = inv.find((i) => i.product === 'Product D');
  assert.equal(dProduct.awaitingApprovalUnits, 1800, 'PO-2033 is awaiting the CEO');
  // PO-2028 for the same product was received, so nothing is in flight.
  assert.equal(dProduct.onOrderUnits, 0, 'nothing of it is on its way yet');

  // Product A's order is overdue with no supplier confirmation. It still counts
  // as incoming -- it was genuinely placed -- which is what the old substring
  // search got wrong.
  const a = inv.find((i) => i.product === 'Product A');
  assert.equal(a.onOrderUnits, 0, 'the seeded company has no open order for Product A');
  assert.equal(a.awaitingApprovalUnits, 0);
});
