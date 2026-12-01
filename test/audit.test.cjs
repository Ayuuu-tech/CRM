'use strict';

/**
 * The audit trail. Its whole value is being readable AFTER the fact, when the
 * CSV it came from has moved on and the person asking is annoyed — so the tests
 * cover what survives: evidence copied rather than referenced, refusals kept as
 * first-class rows, a truncated last line not taking the file down with it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync, readFileSync, appendFileSync, mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const loadTs = require('./load-ts.cjs');

const { AuditLog, explain, sanitize } = loadTs('src/main/audit.ts');

function log() {
  const root = mkdtempSync(join(tmpdir(), 'aegis-audit-'));
  return { root, audit: new AuditLog(() => root), file: join(root, 'company', 'audit.jsonl') };
}

const NOW = Date.parse('2026-09-18T09:00:00Z');

const PO_ENTRY = {
  ts: NOW,
  action: 'purchase order placed',
  actor: 'ceo-human',
  by: 'operations-agent',
  subject: 'PO-2032',
  evidence: { product: 'Product A', units: 6000, total_usd: 720000, on_hand: 900, days_of_cover: 2.4 },
  rule: 'CEO approval (over the $50,000 policy threshold)',
  reason: 'Stock was 2.4 days from running out with nothing on order.'
};

// ── recording and reading back ─────────────────────────────────────────────

test('a decision is written with its evidence and read back whole', () => {
  const { audit } = log();
  audit.record(PO_ENTRY);
  const [back] = audit.recent();
  assert.equal(back.action, 'purchase order placed');
  assert.equal(back.subject, 'PO-2032');
  assert.equal(back.evidence.units, 6000);
  assert.equal(back.evidence.days_of_cover, 2.4);
  assert.match(back.rule, /CEO approval/);
});

test('the figures are copied, so a later change to the source does not rewrite history', () => {
  const { audit } = log();
  audit.record(PO_ENTRY);
  // The company moves on: stock is restocked, the deal closes, the CSV changes.
  audit.record({ ...PO_ENTRY, ts: NOW + 86_400_000, action: 'stock received', evidence: { on_hand: 6900 } });
  const entries = audit.recent();
  assert.equal(entries[1].evidence.on_hand, 900, 'the original evidence must not move');
  assert.equal(entries[0].evidence.on_hand, 6900);
});

test('newest first — "what just happened" is the first line, not the last', () => {
  const { audit } = log();
  for (let i = 0; i < 5; i++) audit.record({ ...PO_ENTRY, ts: NOW + i, action: `step ${i}` });
  assert.deepEqual(audit.recent(3).map((e) => e.action), ['step 4', 'step 3', 'step 2']);
});

test('a refusal is recorded as loudly as an action', () => {
  const { audit } = log();
  audit.record({
    ts: NOW, action: 'email send', actor: 'system', by: 'mail',
    subject: 'buyer@gmail.com', allowed: false,
    rule: 'allowed-domains list', reason: 'gmail.com was not on the allowed list'
  });
  const [back] = audit.recent();
  assert.equal(back.allowed, false);
  assert.match(explain(back), /REFUSED/);
});

test('everything about one subject can be pulled out later', () => {
  const { audit } = log();
  audit.record(PO_ENTRY);
  audit.record({ ...PO_ENTRY, ts: NOW + 1000, action: 'supplier confirmed', subject: 'PO-2032' });
  audit.record({ ...PO_ENTRY, ts: NOW + 2000, action: 'unrelated', subject: 'PO-9999' });
  const story = audit.about('PO-2032');
  assert.equal(story.length, 2);
  assert.deepEqual(story.map((e) => e.action), ['supplier confirmed', 'purchase order placed']);
});

// ── the one line a person reads ────────────────────────────────────────────

test('an entry explains itself in one sentence', () => {
  const line = explain(PO_ENTRY);
  assert.match(line, /purchase order placed/);
  assert.match(line, /PO-2032/);
  assert.match(line, /decided by the CEO/);
  assert.match(line, /rule: CEO approval/);
  assert.match(line, /units=6000/);
  assert.match(line, /2026-09-18 09:00/);
});

test('each actor is named the way a person would say it', () => {
  const kinds = {
    'ceo-human': /the CEO\b/, 'ceo-agent': /the CEO Agent/, agent: /operations-agent/,
    watchers: /the watchers/, schedule: /the schedule/, system: /the system/
  };
  for (const [actor, re] of Object.entries(kinds)) {
    assert.match(explain({ ...PO_ENTRY, actor }), re, actor);
  }
});

// ── what must not break it ─────────────────────────────────────────────────

test('a half-written final line does not hide the entries before it', () => {
  const { audit, file, root } = log();
  mkdirSync(join(root, 'company'), { recursive: true });
  audit.record(PO_ENTRY);
  appendFileSync(file, '{"ts":123,"action":"truncated mid-wri');    // a crash mid-append
  const entries = audit.recent();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].subject, 'PO-2032');
});

test('an unbounded field is trimmed instead of swallowing the file', () => {
  const clean = sanitize({
    ts: NOW, action: 'x'.repeat(500), actor: 'system',
    reason: 'y'.repeat(5000),
    evidence: Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, 'z'.repeat(1000)]))
  });
  assert.ok(clean.action.length <= 80);
  assert.ok(clean.reason.length <= 400);
  assert.ok(Object.keys(clean.evidence).length <= 20);
  assert.ok(JSON.stringify(clean).length < 8192);
});

test('numbers stay numbers; only text is clipped', () => {
  const clean = sanitize({ ts: NOW, action: 'a', actor: 'system', evidence: { units: 6000, ok: true, none: null } });
  assert.equal(clean.evidence.units, 6000);
  assert.equal(clean.evidence.ok, true);
  assert.equal(clean.evidence.none, null);
});

test('a missing timestamp or action never writes a broken row', () => {
  const clean = sanitize({ actor: 'system' });
  assert.equal(Number.isFinite(clean.ts), true);
  assert.equal(clean.action, 'unknown action');
});

test('no hive means nothing is written and nothing throws', () => {
  const audit = new AuditLog(() => null);
  audit.record(PO_ENTRY);
  assert.deepEqual(audit.recent(), []);
  assert.deepEqual(audit.about('PO-2032'), []);
});

test('a log that does not exist yet reads as empty', () => {
  const { audit } = log();
  assert.deepEqual(audit.recent(), []);
});
