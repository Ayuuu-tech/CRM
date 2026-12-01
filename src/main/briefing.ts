/**
 * Briefings — what the company would tell you if you walked in and asked.
 *
 * Takes the computed report, the live alerts and the board, and writes something
 * a voice can READ ALOUD: no markdown, no file paths, no ids the ear cannot
 * hold, numbers spelled the way a person says them. Thirty to forty-five seconds
 * is the budget; past that nobody listens, so the composer ranks and cuts rather
 * than reading everything it knows.
 *
 * Pure functions of their input, so the wording is testable and cannot drift
 * into "here is the data" — the whole point is that it reads like a person.
 *
 * Runs in the Electron main process; no electron import.
 */
import type { CompanyReport } from './demoCompany';
import type { Alert } from './watchers';

export type BriefingKind = 'morning' | 'midday' | 'evening';

export interface BriefingInput {
  kind: BriefingKind;
  report: CompanyReport;
  alerts: Alert[];
  /** Board counts, so the brief can say what is in flight. */
  tasks?: { doing: number; blocked: number; openQuestions: number };
  /** Inbound mail with no reply yet. */
  pendingMail?: number;
  /** Local hour, for the greeting. Defaults to the clock. */
  hour?: number;
}

/** Money the way it is said, not the way it is written: "two hundred thirty thousand dollars". */
export function spokenMoney(amount: number): string {
  const n = Math.round(Math.abs(amount));
  const sign = amount < 0 ? 'minus ' : '';
  if (n >= 1_000_000) {
    const m = Math.round(n / 100_000) / 10;
    return `${sign}${m} million dollars`;
  }
  if (n >= 1_000) {
    const k = Math.round(n / 1_000);
    return `${sign}${k} thousand dollars`;
  }
  return `${sign}${n} dollars`;
}

export function spokenPercent(pct: number): string {
  const rounded = Math.round(Math.abs(pct) * 10) / 10;
  return `${rounded} percent`;
}

/** Rewrite anything written for the eye into something a voice can read.
 *  The alerts are authored once and shown in two places — a card, where
 *  "$720,000" is right, and a spoken brief, where it is not. Converting here
 *  keeps one source for the text and still lets the voice say "720 thousand
 *  dollars" instead of spelling out a currency symbol. */
export function speakable(text: string): string {
  return text
    .replace(/\$\s?([\d,]+(?:\.\d+)?)/g, (_m, digits: string) => spokenMoney(Number(digits.replace(/,/g, ''))))
    .replace(/(\d+(?:\.\d+)?)\s?%/g, (_m, n: string) => spokenPercent(Number(n)))
    .replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (m, y: string, mo: string, d: string) => spokenDate(m, y, mo, d))
    .replace(/\s+/g, ' ')
    .trim();
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
                'July', 'August', 'September', 'October', 'November', 'December'];

/**
 * An ISO date is unspeakable: a voice reads "2026-11-19" out as its digits and
 * a dash, which is where a date a human was supposed to act on stops landing.
 * The figures stay exact — only the shape of them changes.
 */
function spokenDate(whole: string, year: string, month: string, day: string): string {
  const name = MONTHS[Number(month) - 1];
  if (!name) return whole;                       // not a real date; leave it alone
  const d = Number(day);
  if (!(d >= 1 && d <= 31)) return whole;
  const thisYear = new Date().getFullYear();
  const tail = Number(year) === thisYear ? '' : ` ${year}`;
  return `${name} ${d}${tail}`;
}

function greeting(kind: BriefingKind, hour: number): string {
  if (kind === 'evening') return 'Here is how the day went.';
  if (kind === 'midday') return 'Quick midday update.';
  return hour < 12 ? 'Good morning.' : 'Here is where things stand.';
}

/** The most important concerns, worst first, capped so the brief stays short. */
function headlineAlerts(alerts: Alert[], limit: number): Alert[] {
  const ranked = [...alerts].sort((a, b) => {
    const rank = { critical: 0, high: 1, info: 2 } as const;
    return rank[a.severity] - rank[b.severity];
  });
  return ranked.slice(0, limit);
}

/**
 * The spoken briefing. One paragraph of plain sentences — this string goes
 * straight to text-to-speech, so anything that is not a word is a mistake.
 */
export function composeBriefing(input: BriefingInput): string {
  const { report, alerts, kind } = input;
  const hour = input.hour ?? new Date().getHours();
  const sales = report.sales;
  const lines: string[] = [greeting(kind, hour)];

  // 1. The number the human came for.
  const direction = sales.changePct >= 0 ? 'up' : 'down';
  lines.push(
    `Sales this week are ${spokenMoney(sales.revenue)}, ${direction} ${spokenPercent(sales.changePct)}`
    + ` on last week${sales.bestRegion ? `, with ${sales.bestRegion} leading` : ''}.`
  );

  // 2. What needs them. Evening leans on what changed; morning on what to do.
  const top = headlineAlerts(alerts, kind === 'midday' ? 2 : 3);
  if (!top.length) {
    lines.push('Nothing needs your attention right now.');
  } else {
    const critical = alerts.filter((a) => a.severity === 'critical').length;
    const high = alerts.filter((a) => a.severity === 'high').length;
    const count = critical + high;
    lines.push(
      count > top.length
        ? `${count} things need attention. The ones that matter most:`
        : top.length === 1 ? 'One thing needs your attention.' : `${top.length} things need your attention.`
    );
    for (const a of top) lines.push(speakable(`${a.title} ${a.action}`));
  }

  // 3. What the floor is holding, and what is waiting on the human specifically.
  const t = input.tasks;
  if (t && (t.doing || t.blocked)) {
    const parts: string[] = [];
    if (t.doing) parts.push(`${t.doing} ${t.doing === 1 ? 'task is' : 'tasks are'} in progress`);
    if (t.blocked) parts.push(`${t.blocked} ${t.blocked === 1 ? 'is' : 'are'} blocked`);
    lines.push(`On the board, ${parts.join(' and ')}.`);
  }
  if (t?.openQuestions) {
    lines.push(`${t.openQuestions} ${t.openQuestions === 1 ? 'question is' : 'questions are'} waiting on you.`);
  }
  if (input.pendingMail) {
    lines.push(`${input.pendingMail} ${input.pendingMail === 1 ? 'email is' : 'emails are'} waiting for a reply.`);
  }

  // 4. One closing line that invites the next move, never a sign-off.
  lines.push(
    kind === 'evening'
      ? 'Tell me what you want picked up first tomorrow.'
      : top.length ? 'Say the word and I will start on any of these.' : 'Ask me anything about the business.'
  );
  return lines.join(' ');
}

/** The same content as text for the activity feed and the hive message. */
export function briefingDetail(input: BriefingInput): string {
  const { report, alerts } = input;
  const rows = alerts.slice(0, 8).map((a) => `- [${a.severity}] ${a.title} → ${a.action}`);
  return [
    `Sales ${report.sales.changePct >= 0 ? 'up' : 'down'} ${Math.abs(report.sales.changePct)}% `
    + `(${report.sales.revenue.toLocaleString('en-US')} vs ${report.sales.previousRevenue.toLocaleString('en-US')}), `
    + `best region ${report.sales.bestRegion ?? 'n/a'}.`,
    '',
    rows.length ? 'Open concerns:' : 'No open concerns.',
    ...rows
  ].join('\n');
}
