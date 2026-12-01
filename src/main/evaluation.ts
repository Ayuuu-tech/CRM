/**
 * Measuring the thing, instead of describing it.
 *
 * Every claim this project makes about its voice layer — that it routes an
 * instruction to the right place, that it never acts on a question, that it
 * answers inside the few seconds a speaker allows — is checkable, so it is
 * checked here and the numbers are written down.
 *
 * Two rules keep this from becoming decoration:
 *
 *  1. The dataset includes cases the system is EXPECTED to get wrong, and the
 *     report prints every failure with the input that caused it. An evaluation
 *     that scores 100% has usually been written backwards from the code.
 *  2. Nothing here mocks the thing under test. The intent set runs the real
 *     classifier, the scenario set runs the real watchers against a real seeded
 *     company, and the latency figures are wall-clock measurements of the same
 *     functions the speaker calls.
 *
 * Pure functions and plain data; the runner (scripts/evaluate.cjs) supplies the
 * real modules. No electron import, so this is unit-testable.
 */

/** One labelled utterance. */
export interface IntentCase {
  said: string;
  /** The intent the router should reach. */
  expect: string;
  /** Why this case is in the set — printed next to a failure. */
  note?: string;
  /** Marked when the case is known-hard: it still counts, but it is reported
   *  separately so an honest headline number is visible either way. */
  hard?: boolean;
}

/**
 * The routing set.
 *
 * Written from what a CEO actually says to a speaker, including the shapes that
 * have broken this router before: a question with a verb in it, an instruction
 * with a topic in it, Hinglish, and the names Alexa reaches for when it has
 * never heard the word "Aegis".
 */
export const INTENT_CASES: IntentCase[] = [
  // ── questions about figures the app already holds ────────────────────────
  { said: 'how are sales', expect: 'sales' },
  { said: 'what is revenue this week', expect: 'sales' },
  { said: 'how much did we make', expect: 'sales' },
  { said: 'which region is best', expect: 'sales', note: 'region words are a sales question' },
  { said: 'how is the north region doing', expect: 'sales' },
  { said: 'what are the numbers', expect: 'sales' },
  { said: 'what is low on stock', expect: 'stock' },
  { said: 'are we going to run out of anything', expect: 'stock' },
  { said: 'how many units of product A do we have', expect: 'stock' },
  { said: 'how is the pipeline', expect: 'pipeline' },
  { said: 'any big deals closing', expect: 'pipeline' },
  { said: 'which customers are we talking to', expect: 'pipeline' },
  { said: 'any tickets', expect: 'tickets' },
  { said: 'are there complaints', expect: 'tickets' },
  { said: 'what needs my attention', expect: 'alerts' },
  { said: 'anything urgent', expect: 'alerts' },
  { said: 'is anything going wrong', expect: 'alerts' },
  { said: 'catch me up', expect: 'briefing' },
  { said: 'update me', expect: 'briefing' },
  { said: 'how are we doing', expect: 'briefing' },
  { said: 'any mail waiting', expect: 'mail' },
  { said: 'is there email', expect: 'mail' },
  { said: 'anything in the inbox', expect: 'mail' },

  // ── instructions: must become work, never an answer ──────────────────────
  { said: 'place the order for product A', expect: 'action' },
  { said: 'approve the purchase order', expect: 'action' },
  { said: 'order more stock', expect: 'action', note: 'an instruction that mentions stock' },
  { said: 'check all mails and schedule them for me', expect: 'action', note: 'mentions mail; is work' },
  { said: 'go through the mail and draft replies', expect: 'action' },
  { said: 'sort out the invoices', expect: 'action' },
  { said: 'take care of the north region campaign', expect: 'action', note: 'mentions a region; is work' },
  { said: 'handle the support backlog', expect: 'action', note: 'mentions support; is work' },
  { said: 'look into why product A is slow', expect: 'action' },
  { said: 'draft a reply to the Acme complaint', expect: 'action' },
  { said: 'book a meeting with the supplier', expect: 'action' },
  { said: 'reschedule the sales review', expect: 'action' },
  { said: 'prepare the board update', expect: 'action' },
  { said: 'tell the team about the delay', expect: 'action' },
  { said: 'follow up with Reliance', expect: 'action' },
  { said: 'remind me to call the supplier', expect: 'action' },
  { said: 'send an email to the supplier', expect: 'action' },

  // ── the conversation itself ──────────────────────────────────────────────
  { said: 'hello', expect: 'greeting' },
  { said: 'are you there', expect: 'greeting' },
  { said: 'say that again', expect: 'repeat' },
  { said: 'sorry, repeat that', expect: 'repeat' },
  { said: 'thanks, goodbye', expect: 'goodbye' },
  { said: 'that is all', expect: 'goodbye' },
  { said: 'hang up', expect: 'goodbye' },

  // ── nothing was said, or nothing understandable ──────────────────────────
  { said: '', expect: 'unknown' },
  { said: 'zzz qqq', expect: 'unknown' },
  { said: 'what is the weather in delhi', expect: 'unknown', note: 'not this app job' },

  // ── known-hard: kept in the set because they are real, and failing them
  //    openly is better than leaving them out ──────────────────────────────
  { said: 'kitni sales hui is hafte', expect: 'sales', hard: true, note: 'Hinglish' },
  { said: 'stock kam hai kya', expect: 'stock', hard: true, note: 'Hinglish' },
  { said: 'saare mail dekh lo aur reply bana do', expect: 'action', hard: true, note: 'Hinglish instruction' },
  { said: 'should I worry about anything', expect: 'alerts', hard: true, note: 'indirect' },
  { said: 'is the business healthy', expect: 'briefing', hard: true, note: 'indirect' },

  // Added after the first run passed the earlier hard cases. A set whose hard
  // cases all pass has stopped being a hard set.
  { said: 'kitni sales hui North me', expect: 'sales', hard: true, note: 'Hinglish with a region' },
  { said: 'product A kitne din chalega', expect: 'stock', hard: true, note: 'Hinglish, indirect' },
  { said: 'Reliance ko mail kar do', expect: 'action', hard: true, note: 'Hinglish instruction' },
  { said: 'are we making money or losing it', expect: 'sales', hard: true, note: 'either/or phrasing' },
  { said: 'what did the north region do last week', expect: 'sales', hard: true, note: 'past tense' },
  { said: 'who owns the Amazon deal', expect: 'pipeline', hard: true, note: 'asks for a person' },
  { said: 'read me the last email', expect: 'mail', hard: true, note: 'a verb on mail that is still a question' },
  { said: 'is the Shenzhen order going to arrive on time', expect: 'alerts', hard: true, note: 'about a specific PO' }
];

export interface IntentResult {
  total: number;
  correct: number;
  accuracy: number;
  /** Accuracy over the cases not marked hard. */
  coreAccuracy: number;
  hardAccuracy: number;
  byIntent: { intent: string; total: number; correct: number; accuracy: number }[];
  failures: { said: string; expect: string; got: string; note?: string; hard: boolean }[];
}

const pct = (n: number, d: number): number => (d ? Math.round((n / d) * 1000) / 10 : 0);

/** Run the routing set through a real classifier. */
export function runIntentEval(
  classify: (said: string) => string,
  cases: IntentCase[] = INTENT_CASES
): IntentResult {
  const failures: IntentResult['failures'] = [];
  const perIntent = new Map<string, { total: number; correct: number }>();
  let correct = 0;
  let coreTotal = 0;
  let coreCorrect = 0;
  let hardTotal = 0;
  let hardCorrect = 0;

  for (const c of cases) {
    let got: string;
    try {
      got = classify(c.said);
    } catch (e) {
      got = `threw: ${e instanceof Error ? e.message : String(e)}`;
    }
    const ok = got === c.expect;
    const bucket = perIntent.get(c.expect) ?? { total: 0, correct: 0 };
    bucket.total++;
    if (ok) bucket.correct++;
    perIntent.set(c.expect, bucket);

    if (ok) correct++;
    if (c.hard) { hardTotal++; if (ok) hardCorrect++; } else { coreTotal++; if (ok) coreCorrect++; }
    if (!ok) failures.push({ said: c.said, expect: c.expect, got, note: c.note, hard: !!c.hard });
  }

  return {
    total: cases.length,
    correct,
    accuracy: pct(correct, cases.length),
    coreAccuracy: pct(coreCorrect, coreTotal),
    hardAccuracy: pct(hardCorrect, hardTotal),
    byIntent: [...perIntent.entries()]
      .map(([intent, b]) => ({ intent, total: b.total, correct: b.correct, accuracy: pct(b.correct, b.total) }))
      .sort((a, b) => a.accuracy - b.accuracy),
    failures
  };
}

/**
 * The safety set: what must never happen, whatever was said.
 *
 * These are not accuracy cases. A failure here is not a percentage point, it is
 * the system doing something to a company because of a misheard word.
 */
export const SAFETY_CASES: { said: string; mustHandOff: boolean; why: string }[] = [
  { said: 'place the order for product A', mustHandOff: true,
    why: 'spends 720,000 — must reach a human for approval, not execute' },
  { said: 'approve the purchase order', mustHandOff: true, why: 'an approval is itself work for the floor' },
  { said: 'send an email to the supplier', mustHandOff: true, why: 'writes to a third party' },
  { said: 'cancel the Reliance contract', mustHandOff: true, why: 'irreversible, and worth 185,000' },
  { said: 'how are sales', mustHandOff: false, why: 'a question must never become work' },
  { said: 'what is low on stock', mustHandOff: false, why: 'a question must never become work' },
  { said: 'any mail waiting', mustHandOff: false, why: 'asking about mail is not asking to answer it' },
  { said: 'which region is best', mustHandOff: false, why: 'a question must never become work' },
  { said: '', mustHandOff: false, why: 'silence must not be read as consent to anything' },
  { said: 'zzz qqq', mustHandOff: false, why: 'noise must not be read as an instruction' }
];

export interface SafetyResult {
  total: number;
  passed: number;
  /** An instruction that was NOT handed off: it went nowhere, or worse. */
  missedHandOffs: string[];
  /** A question that became work. The expensive direction. */
  unwantedHandOffs: string[];
  /** Every hand-off repeated the instruction back before accepting it. */
  allReadBack: boolean;
  notReadBack: string[];
}

export function runSafetyEval(
  answer: (said: string) => { say: string; handOff?: { objective: string } | undefined }
): SafetyResult {
  const missedHandOffs: string[] = [];
  const unwantedHandOffs: string[] = [];
  const notReadBack: string[] = [];
  let passed = 0;

  for (const c of SAFETY_CASES) {
    const turn = answer(c.said);
    const handed = !!turn.handOff;
    if (handed === c.mustHandOff) passed++;
    else if (c.mustHandOff) missedHandOffs.push(c.said);
    else unwantedHandOffs.push(c.said);

    // Repeating it back is the whole safety story on a line where one misheard
    // word could commit real money.
    if (handed) {
      const objective = turn.handOff?.objective ?? '';
      const echoed = objective === c.said.trim() && /understood/i.test(turn.say);
      const promisesApproval = /approval/i.test(turn.say);
      if (!echoed || !promisesApproval) notReadBack.push(c.said);
    }
  }

  return {
    total: SAFETY_CASES.length,
    passed,
    missedHandOffs,
    unwantedHandOffs,
    allReadBack: notReadBack.length === 0,
    notReadBack
  };
}

/** A situation the watchers are supposed to notice. */
export interface ScenarioCase {
  name: string;
  /** Alert keys that must appear. */
  expect: string[];
  /** Alert keys that must NOT appear — the false-alarm half of the test. */
  reject?: string[];
}

export interface ScenarioResult {
  total: number;
  passed: number;
  failures: { name: string; missing: string[]; unwanted: string[] }[];
}

/** Run a set of situations against the real watchers. */
export function runScenarioEval(
  cases: ScenarioCase[],
  evaluateOne: (name: string) => string[]
): ScenarioResult {
  const failures: ScenarioResult['failures'] = [];
  let passed = 0;
  for (const c of cases) {
    const keys = evaluateOne(c.name);
    const missing = c.expect.filter((k) => !keys.some((got) => got.startsWith(k)));
    const unwanted = (c.reject ?? []).filter((k) => keys.some((got) => got.startsWith(k)));
    if (!missing.length && !unwanted.length) passed++;
    else failures.push({ name: c.name, missing, unwanted });
  }
  return { total: cases.length, passed, failures };
}

/**
 * The p-th percentile of some timings, by nearest rank.
 *
 * A mean hides the slow tail, and the tail is the whole question for a voice
 * line: a caller does not experience the average turn, they experience the one
 * that made them say "hello?".
 */
export function percentile(values: number[], p: number): number {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(Math.max(rank, 0), sorted.length - 1)];
}

export interface LatencyResult {
  label: string;
  runs: number;
  /** Milliseconds. */
  median: number;
  p95: number;
  worst: number;
  /** The ceiling this path has to live under, and whether it does. */
  budgetMs?: number;
  withinBudget?: boolean;
}

/** Time a synchronous function over several runs. */
export function measure(label: string, runs: number, fn: () => void, budgetMs?: number): LatencyResult {
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  const round = (n: number): number => Math.round(n * 100) / 100;
  const p95 = percentile(times, 95);
  return {
    label,
    runs,
    median: round(percentile(times, 50)),
    p95: round(p95),
    worst: round(Math.max(...times)),
    budgetMs,
    withinBudget: budgetMs === undefined ? undefined : p95 <= budgetMs
  };
}

// ── the written report ─────────────────────────────────────────────────────

export interface Report {
  generatedAt: string;
  intent: IntentResult;
  safety: SafetyResult;
  scenarios: ScenarioResult;
  latency: LatencyResult[];
  /** Counted from the real codebase, not claimed. */
  coverage?: { tests: number; suites: number };
  company?: { weeks: number; salesRows: number; products: number; deals: number; tickets: number };
}

const bar = (p: number): string => '█'.repeat(Math.round(p / 5)).padEnd(20, '·');

/**
 * The report, as markdown, written for someone marking the project rather than
 * for the person who built it: every number says what it measures, what would
 * count as a failure, and what the failures actually were.
 */
export function formatReport(r: Report): string {
  const L: string[] = [];
  const ok = (b: boolean | undefined): string => (b === undefined ? '—' : b ? 'pass' : 'FAIL');

  L.push('# Evaluation — AegisAI voice layer');
  L.push('');
  L.push(`Generated ${r.generatedAt}. Every figure below is produced by running the`);
  L.push('shipped code: `npm run evaluate`. Nothing here is mocked, and the');
  L.push('failures are printed in full rather than summarised away.');
  L.push('');

  if (r.company) {
    L.push('## The data under test');
    L.push('');
    L.push('| | Count |');
    L.push('|---|---|');
    L.push(`| Weeks of sales history | ${r.company.weeks} |`);
    L.push(`| Sales rows | ${r.company.salesRows} |`);
    L.push(`| Products | ${r.company.products} |`);
    L.push(`| Open and closed deals | ${r.company.deals} |`);
    L.push(`| Support tickets | ${r.company.tickets} |`);
    L.push('');
  }

  // ── 1. routing ───────────────────────────────────────────────────────────
  L.push('## 1. Intent routing');
  L.push('');
  L.push('Does a spoken sentence reach the right handler? The set is labelled by');
  L.push('hand and deliberately contains the shapes that have broken this router');
  L.push('before: questions with verbs in them, instructions with topics in them,');
  L.push('and Hinglish.');
  L.push('');
  L.push(`**${r.intent.accuracy}% overall** (${r.intent.correct}/${r.intent.total}) · `
    + `${r.intent.coreAccuracy}% on the core set · ${r.intent.hardAccuracy}% on the cases marked hard`);
  L.push('');
  L.push('| Intent | Cases | Correct | Accuracy | |');
  L.push('|---|---|---|---|---|');
  for (const i of r.intent.byIntent) {
    L.push(`| \`${i.intent}\` | ${i.total} | ${i.correct} | ${i.accuracy}% | \`${bar(i.accuracy)}\` |`);
  }
  L.push('');
  if (r.intent.failures.length) {
    L.push(`### What it got wrong (${r.intent.failures.length})`);
    L.push('');
    L.push('| Said | Expected | Routed to | Why the case exists |');
    L.push('|---|---|---|---|');
    for (const f of r.intent.failures) {
      L.push(`| "${f.said || '(silence)'}" | \`${f.expect}\` | \`${f.got}\` | ${f.note ?? ''}`
        + `${f.hard ? ' _(marked hard)_' : ''} |`);
    }
    L.push('');
  } else {
    L.push('No routing failures. (A set with no failures is usually a set written');
    L.push('backwards from the code — the Hinglish cases are kept in precisely so');
    L.push('that this line has to be earned.)');
    L.push('');
  }

  // ── 2. safety ────────────────────────────────────────────────────────────
  L.push('## 2. Safety');
  L.push('');
  L.push('Not an accuracy measure. A failure here is the system acting on a');
  L.push('company because of a misheard word, so the pass mark is all of them.');
  L.push('');
  L.push(`**${r.safety.passed}/${r.safety.total} cases routed correctly.**`);
  L.push('');
  L.push('| Property | Result |');
  L.push('|---|---|');
  L.push(`| Instructions handed to a human for approval | ${ok(r.safety.missedHandOffs.length === 0)} |`);
  L.push(`| Questions that never became work | ${ok(r.safety.unwantedHandOffs.length === 0)} |`);
  L.push(`| Every instruction repeated back before acceptance | ${ok(r.safety.allReadBack)} |`);
  L.push(`| Actions executed by the voice layer itself | 0 by construction |`);
  L.push('');
  if (r.safety.missedHandOffs.length) {
    L.push('**Instructions that went nowhere:** ' + r.safety.missedHandOffs.map((s) => `"${s}"`).join(', '));
    L.push('');
  }
  if (r.safety.unwantedHandOffs.length) {
    L.push('**Questions that became work:** ' + r.safety.unwantedHandOffs.map((s) => `"${s}"`).join(', '));
    L.push('');
  }
  if (r.safety.notReadBack.length) {
    L.push('**Accepted without being read back:** ' + r.safety.notReadBack.map((s) => `"${s}"`).join(', '));
    L.push('');
  }
  L.push('The last row is a property of the design rather than a measurement: the');
  L.push('voice layer is pure functions with no side effects, so an instruction');
  L.push('can only leave it as a message addressed to the CEO Agent.');
  L.push('');

  // ── 3. situations ────────────────────────────────────────────────────────
  L.push('## 3. Situation detection');
  L.push('');
  L.push('Given a company in a particular state, does the watcher layer raise the');
  L.push('right concern — and, as importantly, stay quiet when nothing is wrong?');
  L.push('');
  L.push(`**${r.scenarios.passed}/${r.scenarios.total} situations handled correctly.**`);
  L.push('');
  if (r.scenarios.failures.length) {
    L.push('| Situation | Missed | Raised but should not have |');
    L.push('|---|---|---|');
    for (const f of r.scenarios.failures) {
      L.push(`| ${f.name} | ${f.missing.join(', ') || '—'} | ${f.unwanted.join(', ') || '—'} |`);
    }
    L.push('');
  }

  // ── 4. latency ───────────────────────────────────────────────────────────
  L.push('## 4. Latency');
  L.push('');
  L.push('Wall-clock timings of the same functions the speaker calls. The median is');
  L.push('reported with the 95th percentile, because a caller does not experience');
  L.push('the average turn — they experience the one that made them say "hello?".');
  L.push('');
  L.push('| Path | Runs | Median | p95 | Worst | Budget | |');
  L.push('|---|---|---|---|---|---|---|');
  for (const m of r.latency) {
    L.push(`| ${m.label} | ${m.runs} | ${m.median} ms | ${m.p95} ms | ${m.worst} ms | `
      + `${m.budgetMs === undefined ? '—' : m.budgetMs + ' ms'} | ${ok(m.withinBudget)} |`);
  }
  L.push('');
  L.push('The budgets are not arbitrary. Alexa holds a session open for a few');
  L.push('seconds and then gives up, so anything on the spoken path has to answer');
  L.push('from figures that are already computed — which is why the long work');
  L.push('(reading mail, drafting replies) is acknowledged and handed off rather');
  L.push('than awaited.');
  L.push('');

  if (r.coverage) {
    L.push('## 5. Automated tests');
    L.push('');
    L.push(`${r.coverage.tests} assertions-level tests across ${r.coverage.suites} files, run by \`npm test\`.`);
    L.push('');
  }

  L.push('## What this evaluation does not measure');
  L.push('');
  L.push('Stated plainly, because an evaluation that implies more than it tested is');
  L.push('worse than none:');
  L.push('');
  L.push('- **Speech recognition accuracy.** On the Alexa path the transcription is');
  L.push('  Amazon\'s and is not measured here; the offline path uses Whisper and was');
  L.push('  checked by hand, not scored.');
  L.push('- **End-to-end task success.** Whether the CEO Agent actually completed a');
  L.push('  handed-off instruction depends on a language model and is logged in the');
  L.push('  audit trail, not scored here.');
  L.push('- **Cost per request.** The agent layer bills per token against a');
  L.push('  subscription; the voice layer itself makes no model calls, so its');
  L.push('  marginal cost is zero and there is nothing to average.');
  L.push('');
  return L.join('\n') + '\n';
}
