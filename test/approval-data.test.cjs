'use strict';

/**
 * The approvals list. Its job is to put the decision that costs the most, or has
 * waited the longest, in front of the person — so the tests are mostly about
 * ORDER and about what must never appear: an already-answered question, an order
 * the policy lets the floor place on its own, an alert that is only information.
 * Every one of those would train the user to click without reading.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const a = loadTs('src/renderer/src/components/approvals/approvalData.ts');

const NOW = Date.parse('2026-09-18T09:00:00Z');
const HOUR = 3_600_000;
const DAY = 86_400_000;

const task = (over = {}) => ({
  id: 'CS-1', title: 'Reply to Croma', status: 'blocked', assignee: 'sales-x',
  humanQA: [{ q: '**Send the draft reply to Croma Retail?** It offers no firm date.', askedAt: new Date(NOW - 3 * HOUR).toISOString() }],
  ...over
});

const po = (over = {}) => ({
  po_id: 'PO-2032', date: '2026-09-17', product: 'Product A', supplier: 'Shenzhen Lumen Tech',
  units: '6000', unit_cost_usd: '120', total_usd: '720000',
  status: 'Pending supplier confirmation', approved_by: 'CEO', ...over
});

const draft = (over = {}) => ({
  file: 'company/outbox_mail/drafts/2026-09-18-buyer.eml',
  to: 'buyer@gmail.com', subject: 'Re: Product A stock',
  body: 'Hi, the SmartHub is restocking shortly.', writtenAt: NOW - 2 * HOUR, ...over
});

const alert = (over = {}) => ({
  key: 'stock:Product A', severity: 'critical',
  title: 'Product A is running low — about 2.4 days of cover left.',
  detail: '900 units on hand against a reorder point of 3000.',
  action: 'Place a purchase order: 6000 units from Shenzhen Lumen Tech, $720,000.',
  firstSeen: NOW - 30 * 60_000, ...over
});

const build = (over = {}) => a.buildApprovals({
  tasks: [], drafts: [], purchaseOrders: [], alerts: [], now: NOW, ...over
});

// ── what belongs in the list ───────────────────────────────────────────────

test('an unanswered question from a blocked card is an approval', () => {
  const items = build({ tasks: [task()] });
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'question');
  assert.equal(items[0].needsAnswer, true);
  assert.equal(items[0].from, 'sales-x');
  // The title is the ask itself, with the markdown stripped for a one-line row.
  assert.equal(items[0].title, 'Send the draft reply to Croma Retail? It offers no firm date.');
});

test('a question that was already answered never comes back', () => {
  const answered = task({ humanQA: [{ q: 'Send it?', a: 'yes', askedAt: new Date(NOW - DAY).toISOString() }] });
  assert.deepEqual(build({ tasks: [answered] }), []);
});

test('a card with no ask at all contributes nothing', () => {
  assert.deepEqual(build({ tasks: [task({ humanQA: [] })] }), []);
  assert.deepEqual(build({ tasks: [task({ humanQA: undefined })] }), []);
});

test('an unsent draft reply is an approval, with the recipient in the title', () => {
  const items = build({ drafts: [draft()] });
  assert.equal(items[0].kind, 'email');
  assert.equal(items[0].title, 'Reply to buyer@gmail.com');
  assert.match(items[0].detail, /Re: Product A stock/);
  assert.equal(items[0].rejectLabel, 'discard');
});

test('a pending purchase order above the policy threshold needs the CEO', () => {
  const items = build({ purchaseOrders: [po()] });
  assert.equal(items[0].kind, 'purchase');
  assert.equal(items[0].urgency, 'critical');
  assert.match(items[0].title, /PO-2032: \$720,000 to Shenzhen Lumen Tech/);
  assert.match(items[0].detail, /6,000 units of Product A/);
});

test('an order the policy lets the floor place is NOT an approval', () => {
  // $12,000 is under the $50,000 bar in profile.md — asking about it would train
  // the user to click through the list.
  const small = po({ po_id: 'PO-2040', total_usd: '12000' });
  assert.deepEqual(build({ purchaseOrders: [small] }), []);
});

test('a purchase order that already arrived is history, not a decision', () => {
  assert.deepEqual(build({ purchaseOrders: [po({ status: 'Received' })] }), []);
  assert.deepEqual(build({ purchaseOrders: [po({ status: 'Cancelled' })] }), []);
});

test('only a critical alert asks for a decision; information does not', () => {
  const items = build({ alerts: [alert(), alert({ key: 'deal:D-1', severity: 'high' }), alert({ key: 'x', severity: 'info' })] });
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'alert');
  assert.match(items[0].detail, /Suggested action: Place a purchase order/);
});

// ── the order, which is the product ────────────────────────────────────────

test('money first, then the critical alert, then people, then drafts', () => {
  const items = build({
    tasks: [task()], drafts: [draft()], purchaseOrders: [po()], alerts: [alert()]
  });
  assert.deepEqual(items.map((i) => i.kind), ['purchase', 'alert', 'question', 'email']);
});

test('within the same urgency, whoever has waited longest is on top', () => {
  const old = draft({ file: 'a.eml', to: 'old@x.com', writtenAt: NOW - 3 * DAY });
  const fresh = draft({ file: 'b.eml', to: 'fresh@x.com', writtenAt: NOW - 10 * 60_000 });
  const items = build({ drafts: [fresh, old] });
  assert.deepEqual(items.map((i) => i.title), ['Reply to old@x.com', 'Reply to fresh@x.com']);
});

test('a question that has been blocked for days outranks a fresh draft', () => {
  const stale = task({ humanQA: [{ q: 'Approve the campaign budget?', askedAt: new Date(NOW - 4 * DAY).toISOString() }] });
  const items = build({ tasks: [stale], drafts: [draft()] });
  assert.equal(items[0].kind, 'question');
  assert.equal(items[0].urgency, 'high');
});

test('two purchase orders are both listed, oldest first', () => {
  const items = build({
    purchaseOrders: [po({ po_id: 'PO-B', date: '2026-09-17' }), po({ po_id: 'PO-A', date: '2026-09-10' })]
  });
  assert.deepEqual(items.map((i) => i.id), ['purchase:PO-A', 'purchase:PO-B']);
});

// ── the wording people read ────────────────────────────────────────────────

test('waiting time reads the way a person says it', () => {
  assert.equal(a.waitedFor(NOW - 30_000, NOW), 'just now');
  assert.equal(a.waitedFor(NOW - 5 * 60_000, NOW), '5 minutes');
  assert.equal(a.waitedFor(NOW - 60 * 60_000, NOW), '1 hour');
  assert.equal(a.waitedFor(NOW - 5 * DAY, NOW), '5 days');
  assert.equal(a.waitedFor(NOW + 60_000, NOW), 'just now', 'a clock skew must not read as negative');
});

test('a markdown ask becomes one clean line', () => {
  assert.equal(a.firstLine('**Approve the $60,000 campaign?**\n\n- Launch now\n- Hold'), 'Approve the $60,000 campaign?');
  assert.equal(a.firstLine('   \n\n  > quoted ask here'), 'quoted ask here');
  assert.equal(a.firstLine(''), '');
  assert.ok(a.firstLine('x'.repeat(300)).length <= 120);
});

test('counts drive the badge, and say how many are expensive', () => {
  const items = build({ tasks: [task()], purchaseOrders: [po()], alerts: [alert()] });
  assert.deepEqual(a.approvalCounts(items), { total: 3, critical: 2 });
  assert.deepEqual(a.approvalCounts([]), { total: 0, critical: 0 });
});

// ── the real-world edges ───────────────────────────────────────────────────

test('empty everywhere is an empty list, not a crash', () => {
  assert.deepEqual(a.buildApprovals({ tasks: [], drafts: [], purchaseOrders: [], alerts: [] }), []);
  assert.deepEqual(a.buildApprovals({}), []);
});

test('a malformed date or a missing timestamp still sorts and reads', () => {
  const items = build({
    purchaseOrders: [po({ date: 'not-a-date' })],
    tasks: [task({ humanQA: [{ q: 'No timestamp here' }] })]
  });
  for (const i of items) {
    assert.equal(Number.isFinite(i.waitingSince), true, i.id);
    assert.equal(a.waitedFor(i.waitingSince, NOW).includes('NaN'), false);
  }
});

test('ids are stable across polls so an open row does not jump', () => {
  const first = build({ purchaseOrders: [po()], tasks: [task()] }).map((i) => i.id);
  const second = a.buildApprovals({
    tasks: [task()], drafts: [], purchaseOrders: [po()], alerts: [], now: NOW + 5000
  }).map((i) => i.id);
  assert.deepEqual(first, second);
});

// ── reading a draft back off disk ──────────────────────────────────────────

test('a draft .eml is read back into recipient, subject and body', () => {
  const { parseEml } = a;
  const eml = [
    'From: ceo@example.com',
    'To: buyer@gmail.com',
    'Subject: Re: Product A ka stock kab aayega?',
    'Date: Thu, 18 Sep 2026 09:00:00 GMT',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Hi Priya,',
    '',
    'The SmartHub is restocking shortly.'
  ].join('\n');
  const parsed = parseEml(eml);
  assert.equal(parsed.to, 'buyer@gmail.com');
  assert.equal(parsed.subject, 'Re: Product A ka stock kab aayega?');
  assert.match(parsed.body, /^Hi Priya,/);
  assert.match(parsed.body, /restocking shortly\./);
  assert.equal(parsed.body.includes('Content-Type'), false, 'headers must not leak into the body');
});

test('a draft with CRLF line endings parses the same way', () => {
  const { parseEml } = a;
  const parsed = parseEml('To: x@y.com\r\nSubject: Hello\r\n\r\nBody line one.\r\n');
  assert.equal(parsed.to, 'x@y.com');
  assert.equal(parsed.subject, 'Hello');
  assert.match(parsed.body, /Body line one\./);
});

test('a malformed draft yields empty fields instead of throwing', () => {
  const { parseEml } = a;
  const parsed = parseEml('this is not an email at all');
  assert.equal(parsed.to, '');
  assert.equal(parsed.subject, '');
});
