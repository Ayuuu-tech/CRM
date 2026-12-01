/**
 * Meetings — the brief before, the actions after.
 *
 * The calendar on its own is a list of times. What a CEO actually needs is the
 * thing an assistant does around a meeting: who is this, what are they worth,
 * what is already broken for them, what did we promise last time — and
 * afterwards, what did we just commit to and who is doing it.
 *
 * Both halves are built here as pure functions over the company's own records,
 * so the brief is assembled from facts (deals, tickets, mail, past notes) rather
 * than recalled by a model. The assistant agent delivers it and writes the
 * follow-ups; this module decides WHAT it should say and WHEN.
 *
 * Runs in the Electron main process; no electron import.
 */

export interface Meeting {
  id: string;
  title: string;
  /** YYYY-MM-DD */
  date: string;
  /** HH:MM, 24h */
  time: string;
  durationMin?: number;
  with?: string;
  location?: string;
  notes?: string;
  status?: 'scheduled' | 'done' | 'cancelled';
  /** Set once a brief has been delivered, so it is not sent twice. */
  briefedAt?: string;
  /** Set once the follow-up has been asked for. */
  wrappedAt?: string;
}

export interface Deal {
  deal_id: string; customer: string; stage: string;
  value_usd: string | number; owner?: string; expected_close?: string; product?: string;
}
export interface Ticket {
  ticket_id: string; customer: string; priority: string; status: string; subject: string;
}
export interface MailNote { from: string; subject: string; receivedAt: number }

const DAY = 86_400_000;
const HOUR = 3_600_000;

/** When a meeting starts, as epoch ms. NaN for a malformed entry. */
export function startsAt(m: Meeting): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(m.date || '')) return NaN;
  const [h, min] = (m.time || '09:00').split(':').map(Number);
  const base = new Date(`${m.date}T00:00:00`).getTime();
  return Number.isFinite(base) ? base + (h || 0) * HOUR + (min || 0) * 60_000 : NaN;
}

const norm = (s: string): string => (s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * Which customer is this meeting with?
 *
 * The attendee is written the way a person writes it — "Priya Mehta (Sales)",
 * "orders@lumentech.example", "Croma Retail" — so matching is on the words that
 * survive all three forms. A wrong match would put another customer's deals in
 * the brief, so a single shared word is never enough.
 */
export function matchCustomer(attendee: string, title: string, customers: string[]): string | null {
  const haystack = `${norm(attendee)} ${norm(title)}`;
  let best: { name: string; score: number } | null = null;
  for (const name of customers) {
    const words = norm(name).split(' ').filter((w) => w.length > 2);
    if (!words.length) continue;
    const hits = words.filter((w) => haystack.includes(w)).length;
    // Every word of a one- or two-word name must appear; longer names may lose one.
    const needed = words.length <= 2 ? words.length : words.length - 1;
    if (hits >= needed && (!best || hits > best.score)) best = { name, score: hits };
  }
  return best?.name ?? null;
}

export interface Brief {
  meetingId: string;
  customer: string | null;
  /** Spoken/readable lines, in the order they should be read. */
  lines: string[];
  /** The facts behind the lines, for the agent to quote exactly. */
  facts: { deals: Deal[]; tickets: Ticket[]; mail: MailNote[] };
}

const money = (v: string | number): number => (typeof v === 'number' ? v : Number(v) || 0);
const usd = (n: number): string => `$${Math.round(n).toLocaleString('en-US')}`;

/** Everything worth knowing before walking into this meeting. */
export function buildBrief(
  meeting: Meeting,
  sources: { deals: Deal[]; tickets: Ticket[]; mail?: MailNote[] },
  now = Date.now()
): Brief {
  const customers = [...new Set(sources.deals.map((d) => d.customer).concat(sources.tickets.map((t) => t.customer)))];
  const customer = matchCustomer(meeting.with ?? '', meeting.title ?? '', customers);

  const deals = customer ? sources.deals.filter((d) => d.customer === customer) : [];
  const open = deals.filter((d) => !/^(won|lost)$/i.test(d.stage));
  const tickets = customer
    ? sources.tickets.filter((t) => t.customer === customer && /open/i.test(t.status))
    : [];
  const mail = (sources.mail ?? [])
    .filter((m) => customer && norm(m.from + ' ' + m.subject).includes(norm(customer).split(' ')[0]))
    .filter((m) => now - m.receivedAt < 30 * DAY)
    .slice(-3);

  const lines: string[] = [];
  const when = `${meeting.date} at ${meeting.time}`;
  lines.push(`${meeting.title}, ${when}${meeting.with ? `, with ${meeting.with}` : ''}.`);

  if (!customer) {
    lines.push('No customer record matches this one, so there is nothing on file to brief from.');
  } else {
    if (open.length) {
      const total = open.reduce((s, d) => s + money(d.value_usd), 0);
      lines.push(
        `${customer} has ${open.length} open ${open.length === 1 ? 'deal' : 'deals'} worth ${usd(total)}: `
        + open.map((d) => `${d.deal_id} ${usd(money(d.value_usd))} in ${d.stage}`).join('; ') + '.'
      );
      const closing = open
        .filter((d) => d.expected_close && Date.parse(`${d.expected_close}T00:00:00`) - now < 14 * DAY)
        .map((d) => `${d.deal_id} is due to close ${d.expected_close}`);
      if (closing.length) lines.push(`${closing.join(' and ')} — expect it to come up.`);
    } else {
      lines.push(`${customer} has no open deals right now.`);
    }

    if (tickets.length) {
      const high = tickets.filter((t) => /high/i.test(t.priority));
      lines.push(
        `${tickets.length} support ${tickets.length === 1 ? 'ticket is' : 'tickets are'} still open`
        + (high.length ? `, including ${high[0].ticket_id}: ${high[0].subject}` : '')
        + '. Expect this to be raised before anything else.'
      );
    }

    if (mail.length) {
      lines.push(`Recent mail: ${mail.map((m) => `"${m.subject}"`).join(', ')}.`);
    }
  }

  if (meeting.notes) lines.push(`Your note on this meeting: ${meeting.notes}`);
  return { meetingId: meeting.id, customer, lines, facts: { deals: open, tickets, mail } };
}

export type MeetingAction =
  | { kind: 'brief'; meeting: Meeting; minutesUntil: number }
  | { kind: 'wrap'; meeting: Meeting; minutesSince: number };

export interface MeetingWindows {
  /** Brief this long before the start. */
  briefBeforeMin: number;
  /** Ask for the follow-up this long after the end. */
  wrapAfterMin: number;
}
export const DEFAULT_WINDOWS: MeetingWindows = { briefBeforeMin: 60, wrapAfterMin: 15 };

/**
 * What needs doing about the calendar right now.
 *
 * Each meeting earns at most one brief and one wrap-up, recorded on the entry
 * itself — a calendar is polled every few minutes, and an assistant that briefs
 * you five times for one meeting is worse than one that never briefs you at all.
 */
export function dueActions(
  meetings: Meeting[],
  now = Date.now(),
  windows: MeetingWindows = DEFAULT_WINDOWS
): MeetingAction[] {
  const out: MeetingAction[] = [];
  for (const m of meetings) {
    if (m.status === 'cancelled') continue;
    const start = startsAt(m);
    if (!Number.isFinite(start)) continue;
    const end = start + (m.durationMin ?? 30) * 60_000;

    const untilStart = start - now;
    if (!m.briefedAt && untilStart > 0 && untilStart <= windows.briefBeforeMin * 60_000) {
      out.push({ kind: 'brief', meeting: m, minutesUntil: Math.round(untilStart / 60_000) });
      continue;                                   // one action per meeting per pass
    }
    const sinceEnd = now - end;
    if (!m.wrappedAt && m.status !== 'done' && sinceEnd >= windows.wrapAfterMin * 60_000 && sinceEnd < 2 * DAY) {
      out.push({ kind: 'wrap', meeting: m, minutesSince: Math.round(sinceEnd / 60_000) });
    }
  }
  return out;
}

/** The message the assistant receives before a meeting. */
export function briefMessage(brief: Brief, minutesUntil: number): { subject: string; body: string } {
  return {
    subject: `Meeting in ${minutesUntil} minutes: ${brief.lines[0]?.split(',')[0] ?? brief.meetingId}`,
    body: [
      `The CEO has a meeting in ${minutesUntil} minutes. Brief them now, in two or three spoken sentences.`,
      '',
      'What is on file:',
      ...brief.lines.map((l) => `- ${l}`),
      '',
      'Quote these figures exactly; do not add anything that is not here. If something important is '
      + 'missing — a price, a promise made last time — say that it is missing rather than filling it in.',
      `Then mark the meeting briefed: set "briefedAt" on ${brief.meetingId} in company/calendar.json.`
    ].join('\n')
  };
}

/** The message the assistant receives after a meeting. */
export function wrapMessage(meeting: Meeting): { subject: string; body: string } {
  return {
    subject: `Capture what came out of: ${meeting.title}`,
    body: [
      `${meeting.title} (${meeting.date} ${meeting.time}${meeting.with ? `, with ${meeting.with}` : ''}) has finished.`,
      '',
      'Ask the CEO for the outcome in ONE short question — what was decided, and what are we doing. Then:',
      `1. Write what they say into the meeting's "notes" in company/calendar.json and set its status to "done".`,
      '2. Turn each commitment into a task card in tasks.json with an owner and, where one was given, a date.',
      '3. If anything was promised to the customer, say so plainly — it needs the CEO\'s approval before it goes out.',
      `4. Set "wrappedAt" on ${meeting.id} so this is not asked again.`,
      '',
      'If the CEO does not answer, leave the meeting alone and try once more tomorrow. Never invent an outcome.'
    ].join('\n')
  };
}
