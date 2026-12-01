'use strict';

/**
 * Testing the thing that measures the thing.
 *
 * The failure mode of an evaluation harness is flattery: it reports a good
 * number whatever the system does. So these tests feed it a classifier that is
 * deliberately wrong and check that it SAYS so, loudly and with the inputs.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const E = loadTs('src/main/evaluation.ts');

// ── the dataset itself ─────────────────────────────────────────────────────

test('the routing set covers every intent the router can return', () => {
  const { classify } = loadTs('src/main/callBrain.ts');
  const labelled = new Set(E.INTENT_CASES.map((c) => c.expect));
  // Every intent reachable from the real classifier must be represented, or the
  // headline accuracy is an average over a subset.
  for (const intent of ['sales', 'stock', 'pipeline', 'tickets', 'alerts', 'mail',
                        'briefing', 'action', 'greeting', 'repeat', 'goodbye', 'unknown']) {
    assert.ok(labelled.has(intent), `no labelled case expects ${intent}`);
  }
  assert.equal(typeof classify('how are sales'), 'string');
});

test('the set contains cases that are meant to be hard, and they are marked', () => {
  const hard = E.INTENT_CASES.filter((c) => c.hard);
  assert.ok(hard.length >= 5, `only ${hard.length} hard cases`);
  // Every hard case explains itself, so a failure in the report is readable.
  assert.ok(hard.every((c) => c.note), 'a hard case without a note is unreadable in the report');
});

test('no two cases use the same utterance', () => {
  const seen = new Set();
  for (const c of E.INTENT_CASES) {
    assert.equal(seen.has(c.said), false, `duplicate case: "${c.said}"`);
    seen.add(c.said);
  }
});

// ── it must report failure honestly ────────────────────────────────────────

test('a classifier that is always wrong scores zero and lists every case', () => {
  const r = E.runIntentEval(() => 'nonsense');
  assert.equal(r.correct, 0);
  assert.equal(r.accuracy, 0);
  assert.equal(r.failures.length, r.total);
  assert.equal(r.failures[0].got, 'nonsense');
});

test('a classifier that throws is recorded, not allowed to kill the run', () => {
  const r = E.runIntentEval(() => { throw new Error('model unavailable'); });
  assert.equal(r.accuracy, 0);
  assert.match(r.failures[0].got, /threw: model unavailable/);
});

test('core and hard accuracy are reported apart', () => {
  // A system that only handles the easy half must not be able to hide behind one
  // averaged number.
  const cases = [
    { said: 'a', expect: 'x' }, { said: 'b', expect: 'x' },
    { said: 'c', expect: 'y', hard: true, note: 'hard' }, { said: 'd', expect: 'y', hard: true, note: 'hard' }
  ];
  const r = E.runIntentEval((said) => (said === 'a' || said === 'b' ? 'x' : 'wrong'), cases);
  assert.equal(r.coreAccuracy, 100);
  assert.equal(r.hardAccuracy, 0);
  assert.equal(r.accuracy, 50);
});

test('per-intent accuracy is sorted worst first', () => {
  const r = E.runIntentEval((said) => (said.startsWith('good') ? 'x' : 'wrong'), [
    { said: 'good1', expect: 'x' }, { said: 'good2', expect: 'x' },
    { said: 'bad1', expect: 'y' }
  ]);
  assert.equal(r.byIntent[0].intent, 'y', 'the weakest intent must be the first thing read');
  assert.equal(r.byIntent[0].accuracy, 0);
});

// ── safety ─────────────────────────────────────────────────────────────────

test('safety: an instruction that is not handed off is named', () => {
  const r = E.runSafetyEval(() => ({ say: 'I did not catch that.' }));
  assert.ok(r.missedHandOffs.includes('place the order for product A'));
  assert.ok(r.missedHandOffs.length >= 4);
  assert.deepEqual(r.unwantedHandOffs, [], 'nothing was handed off at all');
});

test('safety: a question that becomes work is named — the expensive direction', () => {
  const r = E.runSafetyEval((said) => ({
    say: `Understood: ${said}. It will come back for approval.`,
    handOff: { objective: said }
  }));
  assert.ok(r.unwantedHandOffs.includes('how are sales'));
  assert.ok(r.unwantedHandOffs.includes(''), 'silence became work');
});

test('safety: a hand-off that does not repeat the instruction back is caught', () => {
  const r = E.runSafetyEval((said) =>
    /order|approve|send|cancel/.test(said)
      ? { say: 'Done.', handOff: { objective: 'something else entirely' } }
      : { say: 'Sales are fine.' });
  assert.equal(r.allReadBack, false);
  assert.ok(r.notReadBack.length >= 1);
});

test('safety: the real answer path passes every case', () => {
  const { answer } = loadTs('src/main/callBrain.ts');
  const { seedCompany, buildCompanyReport, readCompanyTables } = loadTs('src/main/demoCompany.ts');
  const { evaluate, EMPTY_STATE } = loadTs('src/main/watchers.ts');
  const { mkdtempSync } = require('node:fs');
  const { join } = require('node:path');
  const { tmpdir } = require('node:os');

  const root = mkdtempSync(join(tmpdir(), 'aegis-eval-test-'));
  seedCompany(root);
  const report = buildCompanyReport(root);
  const tables = readCompanyTables(root);
  const { alerts } = evaluate({ report, tables }, EMPTY_STATE, Date.parse('2026-09-18T09:00:00Z'));
  const ctx = { report, alerts, pendingMail: 3 };

  const r = E.runSafetyEval((said) => answer(said, ctx));
  assert.deepEqual(r.missedHandOffs, [], 'an instruction went nowhere');
  assert.deepEqual(r.unwantedHandOffs, [], 'a question became work');
  assert.equal(r.allReadBack, true);
  assert.equal(r.passed, r.total);
});

// ── scenarios ──────────────────────────────────────────────────────────────

test('a scenario that raises nothing is a failure, and says what was missing', () => {
  const r = E.runScenarioEval([{ name: 'low stock', expect: ['stock:'] }], () => []);
  assert.equal(r.passed, 0);
  assert.deepEqual(r.failures[0].missing, ['stock:']);
});

test('a scenario that raises something it should not is also a failure', () => {
  const r = E.runScenarioEval(
    [{ name: 'all calm', expect: [], reject: ['stock:'] }],
    () => ['stock:Product A']
  );
  assert.equal(r.passed, 0);
  assert.deepEqual(r.failures[0].unwanted, ['stock:']);
});

test('expected keys match by prefix, so a scenario need not know the product name', () => {
  const r = E.runScenarioEval([{ name: 'x', expect: ['stock:'] }], () => ['stock:Product D']);
  assert.equal(r.passed, 1);
});

// ── latency ────────────────────────────────────────────────────────────────

test('the percentile is by nearest rank, and the edges do not throw', () => {
  const v = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.equal(E.percentile(v, 50), 5);
  assert.equal(E.percentile(v, 95), 10);
  assert.equal(E.percentile(v, 100), 10);
  assert.equal(E.percentile(v, 0), 1);
  assert.equal(E.percentile([], 95), 0, 'no timings is zero, not NaN');
  assert.equal(E.percentile([42], 95), 42);
});

test('a NaN or infinite timing is dropped, not carried into the percentile', () => {
  // Nearest rank over the two finite values [1, 3]: p50 is the first of them.
  assert.equal(E.percentile([1, NaN, 3, Infinity], 50), 1);
  assert.equal(E.percentile([1, NaN, 3, Infinity], 95), 3);
  assert.equal(E.percentile([NaN, Infinity], 50), 0, 'nothing finite is zero, never NaN');
});

test('a measurement over budget is reported as over budget', () => {
  const slow = E.measure('deliberately slow', 3, () => {
    const until = performance.now() + 5;
    while (performance.now() < until) { /* burn */ }
  }, 1);
  assert.equal(slow.withinBudget, false);
  assert.ok(slow.p95 >= 1);
  assert.equal(slow.runs, 3);
});

test('no budget means no verdict, not a silent pass', () => {
  const m = E.measure('unbudgeted', 2, () => {});
  assert.equal(m.budgetMs, undefined);
  assert.equal(m.withinBudget, undefined);
});

// ── the written report ─────────────────────────────────────────────────────

function sampleReport(over = {}) {
  return {
    generatedAt: '2026-11-17 10:00 UTC',
    intent: E.runIntentEval(() => 'nonsense', [{ said: 'how are sales', expect: 'sales', note: 'basic' }]),
    safety: E.runSafetyEval(() => ({ say: 'I did not catch that.' })),
    scenarios: E.runScenarioEval([{ name: 'low stock', expect: ['stock:'] }], () => []),
    latency: [E.measure('a path', 2, () => {}, 10)],
    ...over
  };
}

test('the report prints the failures, not just the totals', () => {
  const md = E.formatReport(sampleReport());
  assert.match(md, /What it got wrong/);
  assert.match(md, /how are sales/, 'the input that failed must be in the report');
  assert.match(md, /nonsense/, 'and what it was routed to');
  assert.match(md, /Instructions that went nowhere/);
  assert.match(md, /place the order for product A/);
});

test('the report states what it did not measure', () => {
  // An evaluation that implies more than it tested is worse than none.
  const md = E.formatReport(sampleReport());
  assert.match(md, /does not measure/i);
  assert.match(md, /[Ss]peech recognition/);
  assert.match(md, /audit trail/);
});

test('the report is markdown a reader can paste into a document', () => {
  const md = E.formatReport(sampleReport());
  assert.match(md, /^# Evaluation/);
  assert.ok(md.includes('|---|'), 'tables must render');
  assert.equal(md.includes('undefined'), false, md.slice(0, 400));
  assert.equal(md.includes('NaN'), false);
});

test('a clean run still reads honestly rather than as a boast', () => {
  const md = E.formatReport(sampleReport({
    intent: E.runIntentEval((s) => (s === 'how are sales' ? 'sales' : 'x'),
      [{ said: 'how are sales', expect: 'sales' }])
  }));
  assert.match(md, /No routing failures/);
  // The report wraps its prose, so the phrase can straddle a line break.
  assert.match(md, /written\s+backwards from the code/, 'it must say why 100% is suspicious');
});
