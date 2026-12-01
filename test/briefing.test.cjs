'use strict';

/**
 * The briefing is read aloud, so these tests are mostly about what must NOT be
 * in it: markdown, file paths, ids, or a number written the way it is typed
 * rather than the way it is said.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const loadTs = require('./load-ts.cjs');

const { composeBriefing, spokenMoney, spokenPercent } = loadTs('src/main/briefing.ts');
const { evaluate, EMPTY_STATE } = loadTs('src/main/watchers.ts');
const { seedCompany, buildCompanyReport, readCompanyTables } = loadTs('src/main/demoCompany.ts');

const NOW = Date.parse('2026-09-18T09:00:00Z');

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'aegis-brief-'));
  seedCompany(root);
  const report = buildCompanyReport(root);
  const tables = readCompanyTables(root);
  const { alerts } = evaluate({ report, tables }, EMPTY_STATE, NOW);
  return { report, alerts };
}

test('money and percentages are spelled the way they are spoken', () => {
  assert.equal(spokenMoney(1_494_000), '1.5 million dollars');
  assert.equal(spokenMoney(230_000), '230 thousand dollars');
  assert.equal(spokenMoney(720), '720 dollars');
  assert.equal(spokenPercent(18.2), '18.2 percent');
  assert.equal(spokenPercent(-18.2), '18.2 percent');
});

test('the morning brief leads with sales and then the real problem', () => {
  const { report, alerts } = fixture();
  const text = composeBriefing({ kind: 'morning', report, alerts, hour: 9 });
  assert.match(text, /^Good morning\./);
  assert.match(text, /1\.5 million dollars/);
  assert.match(text, /up 18\.2 percent/);
  assert.match(text, /North leading/);
  assert.match(text, /Product A is running low/);
  assert.match(text, /purchase order/i);
});

test('nothing in a spoken brief is markdown, a path, or an id', () => {
  const { report, alerts } = fixture();
  const text = composeBriefing({
    kind: 'morning', report, alerts,
    tasks: { doing: 2, blocked: 1, openQuestions: 1 }, pendingMail: 2, hour: 9
  });
  for (const forbidden of ['**', '`', '#', '- [', '.csv', '.md', '/', 'company/']) {
    assert.equal(text.includes(forbidden), false, `briefing contains ${forbidden}: ${text}`);
  }
});

test('a quiet company gets a short, honest brief — not an invented one', () => {
  const { report } = fixture();
  const text = composeBriefing({ kind: 'morning', report, alerts: [], hour: 9 });
  assert.match(text, /Nothing needs your attention right now\./);
  assert.ok(text.length < 400, 'a quiet brief should be short');
});

test('the board and the mailbox are mentioned only when they hold something', () => {
  const { report, alerts } = fixture();
  const bare = composeBriefing({ kind: 'morning', report, alerts, hour: 9 });
  assert.equal(/on the board/i.test(bare), false);
  assert.equal(/waiting for a reply/i.test(bare), false);

  const loaded = composeBriefing({
    kind: 'morning', report, alerts,
    tasks: { doing: 3, blocked: 1, openQuestions: 2 }, pendingMail: 1, hour: 9
  });
  assert.match(loaded, /3 tasks are in progress and 1 is blocked/);
  assert.match(loaded, /2 questions are waiting on you/);
  assert.match(loaded, /1 email is waiting for a reply/);
});

test('midday reads fewer concerns than morning, and evening closes the day', () => {
  const { report } = fixture();
  // Four concerns, so the per-kind cap is what decides, not how many exist.
  const alerts = ['a', 'b', 'c', 'd'].map((k, i) => ({
    key: `k${i}`, severity: 'high', firstSeen: NOW,
    title: `Concern ${k} needs looking at.`, detail: '', action: 'Do something.'
  }));
  const count = (text) => alerts.filter((a) => text.includes(a.title)).length;

  const morning = composeBriefing({ kind: 'morning', report, alerts, hour: 9 });
  const midday = composeBriefing({ kind: 'midday', report, alerts, hour: 13 });
  const evening = composeBriefing({ kind: 'evening', report, alerts, hour: 19 });

  assert.equal(count(morning), 3);
  assert.equal(count(midday), 2);
  assert.match(midday, /^Quick midday update\./);
  assert.match(morning, /4 things need attention/);   // says how many it left out
  assert.match(evening, /^Here is how the day went\./);
  assert.match(evening, /tomorrow/);
});

test('a spoken brief never reads a currency symbol or a percent sign aloud', () => {
  const { speakable } = loadTs('src/main/briefing.ts');
  assert.equal(speakable('Place a purchase order: 6000 units, $720,000.'),
    'Place a purchase order: 6000 units, 720 thousand dollars.');
  assert.equal(speakable("Amazon's $240,000 deal"), "Amazon's 240 thousand dollars deal");
  assert.equal(speakable('Revenue fell 18.2%'), 'Revenue fell 18.2 percent');

  const { report } = fixture();
  const alerts = [{
    key: 'k', severity: 'critical', firstSeen: NOW,
    title: 'Product A is low.', detail: '', action: 'Order 6000 units for $720,000.'
  }];
  const text = composeBriefing({ kind: 'morning', report, alerts, hour: 9 });
  assert.equal(text.includes('$'), false, text);
  assert.match(text, /720 thousand dollars/);
});

const { speakable: say } = loadTs('src/main/briefing.ts');

// ── dates have to be sayable ───────────────────────────────────────────────

test('an ISO date is spoken as a date, not as digits and dashes', () => {
  // Alexa read "2026-11-19" out as its digits. A date the CEO is meant to act
  // on has to land as a date.
  const year = new Date().getFullYear();
  assert.equal(say(`Product A runs out around ${year}-11-19.`),
    'Product A runs out around November 19.');
  assert.equal(say(`the delivery has to beat ${year + 1}-01-05`),
    `the delivery has to beat January 5 ${year + 1}`,
    'a different year is worth saying out loud');
});

test('a number that is not a date is left alone', () => {
  assert.match(say('invoice 1234-56-78 is open'), /1234-56-78/);
  assert.match(say('order 2026-13-01 is open'), /2026-13-01/, 'month 13 is not a month');
  assert.match(say('order 2026-11-45 is open'), /2026-11-45/, 'day 45 is not a day');
});

test('a date inside a spoken alert carries no dashes at all', () => {
  const year = new Date().getFullYear();
  const line = say(`Place the order now: the delivery has to beat ${year}-11-19.`);
  assert.equal(line.includes('-'), false, line);
});
