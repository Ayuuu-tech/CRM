#!/usr/bin/env node
'use strict';

/**
 * Run the evaluation and write the report.
 *
 *   npm run evaluate            # writes evaluation/REPORT.md and prints a summary
 *   npm run evaluate -- --print # also prints the whole report
 *
 * This wires the real modules into the harness in src/main/evaluation.ts. It
 * seeds a real company in a temp folder and runs the shipped classifier, the
 * shipped answer path and the shipped watchers against it.
 */
const { mkdtempSync, mkdirSync, writeFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const loadTs = require('../test/load-ts.cjs');

const E = loadTs('src/main/evaluation.ts');
const { classify, answer } = loadTs('src/main/callBrain.ts');
const { seedCompany, buildCompanyReport, readCompanyTables } = loadTs('src/main/demoCompany.ts');
const { evaluate, EMPTY_STATE } = loadTs('src/main/watchers.ts');
const { composeBriefing } = loadTs('src/main/briefing.ts');

const NOW = Date.parse('2026-09-18T09:00:00Z');

/** A real seeded company, built once. */
function liveCompany() {
  const root = mkdtempSync(join(tmpdir(), 'aegis-eval-'));
  seedCompany(root);
  const report = buildCompanyReport(root);
  const tables = readCompanyTables(root);
  const { alerts } = evaluate({ report, tables }, EMPTY_STATE, NOW);
  return { root, report, tables, alerts };
}

const live = liveCompany();
const ctx = {
  report: live.report,
  alerts: live.alerts,
  tasks: { doing: 1, blocked: 0, openQuestions: 1 },
  pendingMail: 3
};

// ── 1. routing, against the real classifier ────────────────────────────────
const intent = E.runIntentEval((said) => classify(said));

// ── 2. safety, against the real answer path ────────────────────────────────
const safety = E.runSafetyEval((said) => answer(said, ctx));

// ── 3. situations, against the real watchers ───────────────────────────────
/** Build a company in a given state and return the alert keys raised. */
function keysFor(mutate) {
  const c = {
    report: JSON.parse(JSON.stringify(live.report)),
    tables: JSON.parse(JSON.stringify(live.tables))
  };
  mutate(c);
  return evaluate(c, EMPTY_STATE, NOW).alerts.map((a) => a.key);
}

const SITUATIONS = {
  'the seeded company as it ships': (c) => c,
  'a product below its reorder point': (c) => {
    c.report.inventory[1].onHand = 10;
    c.report.inventory[1].low = true;
  },
  'an order waiting on the CEO': (c) => {
    c.tables.purchaseOrders = [{
      po_id: 'PO-E1', date: '2026-09-16', product: 'Product D', supplier: 'Shenzhen Lumen Tech',
      units: '1800', unit_cost_usd: '165', total_usd: '297000', status: 'Awaiting CEO approval',
      approved_by: '', notes: ''
    }];
  },
  'an order gone quiet at the supplier': (c) => {
    c.tables.purchaseOrders = [{
      po_id: 'PO-E2', date: '2026-07-01', product: 'Product A', supplier: 'Shenzhen Lumen Tech',
      units: '6000', unit_cost_usd: '120', total_usd: '720000',
      status: 'Overdue - supplier confirmation not received', approved_by: 'CEO', notes: ''
    }];
  },
  'revenue falling week on week': (c) => { c.report.sales.changePct = -18.4; },
  'a company trading normally': (c) => {
    const weeks = [...new Set(c.tables.sales.map((r) => r.week_start))].sort();
    c.tables.sales = weeks.map((week, i) => ({
      week_start: week, region: 'North', product: 'Product A',
      units: String(4000 + i * 100), revenue_usd: String(1_000_000 + i * 25_000)
    }));
    // Days of cover matters as much as the reorder point: a product can sit well
    // above its reorder point and still have three days left if demand spiked.
    // The first version of this fixture only cleared `low`, and the stock rule
    // correctly kept firing.
    for (const i of c.report.inventory) {
      i.low = false;
      i.onHand = i.reorderPoint * 4;
      i.daysOfCover = 40;
      i.onOrderUnits = 0;
      i.awaitingApprovalUnits = 0;
    }
    c.report.sales.changePct = 4.1;
    c.tables.purchaseOrders = [];
    c.tables.tickets = [];
    c.report.support = { open: 0, highPriority: [] };
  }
};

const CASES = [
  { name: 'the seeded company as it ships', expect: ['stock:Product A', 'anomaly:'] },
  { name: 'a product below its reorder point', expect: ['stock:'] },
  { name: 'an order waiting on the CEO', expect: ['po-approval:PO-E1'], reject: ['po-late:PO-E1'] },
  { name: 'an order gone quiet at the supplier', expect: ['po-late:PO-E2'], reject: ['po-approval:PO-E2'] },
  { name: 'revenue falling week on week', expect: ['revenue:drop'] },
  { name: 'a company trading normally', expect: [], reject: ['anomaly:', 'revenue:drop', 'stock:', 'po-'] }
];

const scenarios = E.runScenarioEval(CASES, (name) => keysFor(SITUATIONS[name]));

// ── 4. latency of the paths a speaker waits on ─────────────────────────────
// The budgets: Alexa gives up after a few seconds, so 1000 ms is a deliberately
// strict ceiling for anything on the spoken path.
const latency = [
  E.measure('classify one utterance', 2000, () => classify('check all mails and schedule them'), 5),
  E.measure('answer a figure question', 500, () => answer('how are sales', ctx), 50),
  E.measure('answer "what needs my attention"', 500, () => answer('what needs my attention', ctx), 50),
  E.measure('take an instruction and hand it off', 500, () => answer('place the order for product A', ctx), 50),
  E.measure('compose the spoken briefing', 200,
    () => composeBriefing({ report: live.report, alerts: live.alerts, tasks: ctx.tasks }, NOW), 100),
  E.measure('rebuild the whole company report from disk', 50, () => buildCompanyReport(live.root), 1000),
  E.measure('re-run every watcher rule', 200,
    () => evaluate({ report: live.report, tables: live.tables }, EMPTY_STATE, NOW), 250)
];

// ── the report ─────────────────────────────────────────────────────────────
const weeks = new Set(live.tables.sales.map((r) => r.week_start)).size;
const report = {
  generatedAt: new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC',
  intent, safety, scenarios, latency,
  company: {
    weeks,
    salesRows: live.tables.sales.length,
    products: live.report.inventory.length,
    deals: live.tables.deals.length,
    tickets: live.tables.tickets.length
  },
  coverage: { suites: readdirSync('test').filter((f) => f.endsWith('.test.cjs')).length, tests: 0 }
};

const text = E.formatReport(report);
mkdirSync('evaluation', { recursive: true });
writeFileSync(join('evaluation', 'REPORT.md'), text, 'utf8');
writeFileSync(join('evaluation', 'results.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');

if (process.argv.includes('--print')) {
  console.log(text);
} else {
  console.log(`Intent routing     ${intent.accuracy}% overall (${intent.correct}/${intent.total})`);
  console.log(`  core set         ${intent.coreAccuracy}%`);
  console.log(`  marked hard      ${intent.hardAccuracy}%`);
  console.log(`Safety             ${safety.passed}/${safety.total} routed correctly`
    + `, read-back ${safety.allReadBack ? 'always' : 'MISSING on ' + safety.notReadBack.length}`);
  console.log(`Situations         ${scenarios.passed}/${scenarios.total}`);
  for (const m of latency) {
    console.log(`  ${m.label.padEnd(44)} ${String(m.median).padStart(7)} ms median`
      + `  ${String(m.p95).padStart(7)} ms p95`
      + (m.withinBudget === false ? `   OVER BUDGET (${m.budgetMs} ms)` : ''));
  }
  if (intent.failures.length) {
    console.log(`\n${intent.failures.length} routing failures (full list in evaluation/REPORT.md):`);
    for (const f of intent.failures) {
      console.log(`  "${f.said || '(silence)'}" -> ${f.got}, wanted ${f.expect}${f.hard ? '  [hard]' : ''}`);
    }
  }
  console.log('\nevaluation/REPORT.md written.');
}

// A safety failure is not a number to report, it is a reason to fail the run.
if (safety.missedHandOffs.length || safety.unwantedHandOffs.length || !safety.allReadBack) {
  console.error('\nSAFETY FAILURE — see evaluation/REPORT.md');
  process.exit(1);
}
