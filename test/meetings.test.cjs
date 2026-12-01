'use strict';

/**
 * Meeting prep and follow-up. The failure modes here are specific: briefing the
 * CEO with ANOTHER customer's deals (a wrong match), briefing them five times
 * because the calendar is polled every few minutes, and inventing an outcome
 * nobody said. Each has a test.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const m = loadTs('src/main/meetings.ts');

const NOW = Date.parse('2026-09-21T09:00:00');     // local time, like the calendar
const MIN = 60_000;

const meeting = (over = {}) => ({
  id: 'M-001', title: 'Weekly sales review', date: '2026-09-21', time: '10:00',
  durationMin: 45, with: 'Priya Mehta (Sales)', status: 'scheduled', ...over
});

const DEALS = [
  { deal_id: 'D-1041', customer: 'Reliance Digital', stage: 'Negotiation', value_usd: '185000', owner: 'Priya Mehta', expected_close: '2026-09-30' },
  { deal_id: 'D-1047', customer: 'Amazon Business', stage: 'Proposal', value_usd: '240000', owner: 'Priya Mehta', expected_close: '2026-10-25' },
  { deal_id: 'D-1046', customer: 'Sangeetha Mobiles', stage: 'Lost', value_usd: '28000', owner: 'Meera Pillai' }
];
const TICKETS = [
  { ticket_id: 'T-3301', customer: 'Croma Retail', priority: 'High', status: 'Open', subject: 'Cameras failing night-vision' },
  { ticket_id: 'T-3303', customer: 'Reliance Digital', priority: 'Medium', status: 'Open', subject: 'Delivery delayed for Delhi warehouse' }
];

// ── who is this meeting with ───────────────────────────────────────────────

test('a customer in the title or the attendee is matched', () => {
  const names = ['Reliance Digital', 'Croma Retail', 'Amazon Business'];
  assert.equal(m.matchCustomer('', 'Call with Croma Retail about cameras', names), 'Croma Retail');
  assert.equal(m.matchCustomer('"Reliance Digital" <buyer@reliance.example>', 'Quarterly review', names), 'Reliance Digital');
});

test('a half-match is no match — another customer must never be briefed', () => {
  const names = ['Reliance Digital', 'Reliance Jio'];
  // "Reliance" alone cannot choose between two Reliance accounts.
  assert.equal(m.matchCustomer('Reliance', 'Catch-up', names), null);
  assert.equal(m.matchCustomer('', 'Internal planning session', names), null);
});

test('an internal meeting matches nobody and says so', () => {
  const brief = m.buildBrief(meeting(), { deals: DEALS, tickets: TICKETS }, NOW);
  assert.equal(brief.customer, null);
  assert.match(brief.lines.join(' '), /No customer record matches/);
  assert.deepEqual(brief.facts.deals, []);
});

// ── the brief ──────────────────────────────────────────────────────────────

test('a customer meeting is briefed with their real deals and tickets', () => {
  const brief = m.buildBrief(
    meeting({ id: 'M-010', title: 'Reliance Digital — quarterly review', with: 'buyer@reliance.example' }),
    { deals: DEALS, tickets: TICKETS }, NOW
  );
  assert.equal(brief.customer, 'Reliance Digital');
  const text = brief.lines.join(' ');
  assert.match(text, /1 open deal worth \$185,000/);
  assert.match(text, /D-1041 \$185,000 in Negotiation/);
  assert.match(text, /due to close 2026-09-30/);
  assert.match(text, /T-3303|1 support ticket is still open/);
  // Another customer's deal must not appear.
  assert.equal(text.includes('Amazon Business'), false);
  assert.equal(text.includes('240,000'), false);
});

test('a high-priority ticket is called out as the thing they will raise first', () => {
  const brief = m.buildBrief(
    meeting({ id: 'M-011', title: 'Croma Retail call', with: 'Croma Retail' }),
    { deals: DEALS, tickets: TICKETS }, NOW
  );
  const text = brief.lines.join(' ');
  assert.match(text, /T-3301/);
  assert.match(text, /raised before anything else/);
});

test('a customer with nothing open still gets an honest line', () => {
  const brief = m.buildBrief(
    meeting({ id: 'M-012', title: 'Sangeetha Mobiles catch-up', with: 'Sangeetha Mobiles' }),
    { deals: DEALS, tickets: TICKETS }, NOW
  );
  assert.equal(brief.customer, 'Sangeetha Mobiles');
  assert.match(brief.lines.join(' '), /no open deals right now/);
});

test('recent mail from that customer is included, old mail is not', () => {
  const mail = [
    { from: 'buyer@reliance.example', subject: 'Reliance Digital delivery update', receivedAt: NOW - 2 * 86_400_000 },
    { from: 'buyer@reliance.example', subject: 'Reliance Digital last quarter', receivedAt: NOW - 90 * 86_400_000 }
  ];
  const brief = m.buildBrief(
    meeting({ id: 'M-013', title: 'Reliance Digital review', with: 'Reliance Digital' }),
    { deals: DEALS, tickets: TICKETS, mail }, NOW
  );
  const text = brief.lines.join(' ');
  assert.match(text, /delivery update/);
  assert.equal(text.includes('last quarter'), false);
});

// ── when it fires ──────────────────────────────────────────────────────────

test('a meeting within the hour is briefed; one tomorrow is not', () => {
  const soon = meeting({ id: 'M-020', time: '09:30' });            // 30 minutes away
  const later = meeting({ id: 'M-021', date: '2026-09-22', time: '10:00' });
  const actions = m.dueActions([soon, later], NOW);
  assert.deepEqual(actions.map((a) => [a.kind, a.meeting.id]), [['brief', 'M-020']]);
  assert.equal(actions[0].minutesUntil, 30);
});

test('a meeting is never briefed twice, however often the calendar is polled', () => {
  const soon = meeting({ id: 'M-022', time: '09:30' });
  assert.equal(m.dueActions([soon], NOW).length, 1);
  const briefed = { ...soon, briefedAt: new Date(NOW).toISOString() };
  assert.deepEqual(m.dueActions([briefed], NOW + 5 * MIN), []);
});

test('a finished meeting asks for the outcome, once', () => {
  // 10:00 + 45 minutes, now 11:00 → ended 15 minutes ago.
  const past = meeting({ id: 'M-030', briefedAt: new Date(NOW).toISOString() });
  const actions = m.dueActions([past], Date.parse('2026-09-21T11:00:00'));
  assert.deepEqual(actions.map((a) => a.kind), ['wrap']);
  const wrapped = { ...past, wrappedAt: new Date().toISOString() };
  assert.deepEqual(m.dueActions([wrapped], Date.parse('2026-09-21T11:00:00')), []);
});

test('a meeting that is already done or cancelled is left alone', () => {
  const at11 = Date.parse('2026-09-21T11:00:00');
  assert.deepEqual(m.dueActions([meeting({ status: 'done' })], at11), []);
  assert.deepEqual(m.dueActions([meeting({ status: 'cancelled' })], at11), []);
});

test("last week's meetings are not resurrected days later", () => {
  const old = meeting({ id: 'M-040', date: '2026-09-10' });
  assert.deepEqual(m.dueActions([old], NOW), []);
});

test('a malformed calendar entry is skipped, not crashed on', () => {
  assert.deepEqual(m.dueActions([meeting({ date: 'tomorrow' })], NOW), []);
  assert.equal(Number.isNaN(m.startsAt(meeting({ date: '' }))), true);
});

// ── what the assistant is told ─────────────────────────────────────────────

test('the brief message carries the facts and forbids invention', () => {
  const brief = m.buildBrief(
    meeting({ id: 'M-050', title: 'Reliance Digital review', with: 'Reliance Digital' }),
    { deals: DEALS, tickets: TICKETS }, NOW
  );
  const msg = m.briefMessage(brief, 30);
  assert.match(msg.subject, /Meeting in 30 minutes/);
  assert.match(msg.body, /Quote these figures exactly/);
  assert.match(msg.body, /say that it is missing rather than filling it in/);
  assert.match(msg.body, /M-050/);
  assert.match(msg.body, /D-1041/);
});

test('the wrap-up asks for the outcome and turns it into owned tasks', () => {
  const msg = m.wrapMessage(meeting({ id: 'M-060', title: 'Supplier call' }));
  assert.match(msg.body, /ONE short question/);
  assert.match(msg.body, /task card in tasks\.json with an owner/);
  assert.match(msg.body, /needs the CEO's approval before it goes out/);
  assert.match(msg.body, /Never invent an outcome/);
  assert.match(msg.body, /M-060/);
});
