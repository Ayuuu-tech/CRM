/**
 * The call brain — what the company says on the phone.
 *
 * A phone call cannot wait for an agent. The CEO Agent takes anywhere from
 * thirty seconds to two minutes to read files, think and write, which is fine in
 * a terminal and unusable on a line where silence past three seconds reads as a
 * dropped call. So the phone answers from what is ALREADY computed — the report,
 * the alerts, the board — and anything that needs real work is handed to the
 * agent while the caller is told, truthfully, that it is being started.
 *
 * The split that matters:
 *   ANSWER NOW   — facts the app already holds (sales, stock, pipeline, alerts).
 *   HAND OVER    — anything that changes the business. The caller hears what will
 *                  be done, and the CEO Agent gets it as a task. Nothing is
 *                  executed by this module; it has no side effects at all.
 *
 * Pure functions, so every spoken line is testable and the intent routing cannot
 * quietly drift into answering something it did not understand.
 *
 * Runs in the Electron main process; no electron import.
 */
import type { CompanyReport } from './demoCompany';
import type { Alert } from './watchers';
import { spokenMoney, spokenPercent, speakable } from './briefing';

export type CallIntent =
  | 'greeting' | 'sales' | 'stock' | 'pipeline' | 'tickets' | 'alerts'
  | 'mail' | 'briefing' | 'action' | 'repeat' | 'goodbye' | 'unknown';

export interface CallContext {
  report: CompanyReport;
  alerts: Alert[];
  tasks?: { doing: number; blocked: number; openQuestions: number };
  pendingMail?: number;
  /** What was said last turn, so "say that again" works. */
  lastAnswer?: string;
}

export interface CallTurn {
  intent: CallIntent;
  /** What the caller hears. Already speakable: no symbols, no markdown. */
  say: string;
  /** Set when the turn must become work for the CEO Agent. */
  handOff?: { objective: string; spokenConfirmation: string };
  /** True when the call should end after this line. */
  hangUp?: boolean;
}

const ANY = (text: string, ...words: string[]): boolean => words.some((w) => text.includes(w));

/**
 * A verb that commits or undoes something, with an object after it.
 *
 * The trailing `\s+\S` is the whole point: it is what separates "stop the north
 * campaign" (an instruction) from "stop" (a person saying never mind).
 */
const DESTRUCTIVE =
  /\b(cancel|stop|pause|hold|terminate|withdraw|refund|discount|pay|hire|fire|escalate|renew|close|reject|decline|delay|postpone|block|unblock|raise|cut|increase|reduce)\s+(?:the|that|this|our|all|my|a|an)?\s*\S/;

/**
 * The caller withdrawing, not instructing.
 *
 * "cancel the Reliance contract" is work. "cancel", "cancel that", "hold on" and
 * "stop it" are a person taking it back, and handing any of those to the floor
 * as an objective would be the worst kind of misunderstanding. The difference is
 * whether anything NAMED follows the verb, so this matches the whole utterance
 * and is checked before the instruction rules.
 */
const WITHDRAWAL =
  /^(?:please\s+)?(?:cancel|stop|hold|pause|wait|forget|never ?mind|leave it|scrap that)(?:\s+(?:it|that|this|on|off|there|now|please|everything|anyway))*$/;

/** Normalise a phone transcript: lowercase, no punctuation, single spaces. */
export function normalise(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function classify(utterance: string): CallIntent {
  const t = normalise(utterance);
  if (!t) return 'unknown';
  if (ANY(t, 'bye', 'goodbye', 'thats all', 'that is all', 'hang up', 'nothing else')) return 'goodbye';
  if (ANY(t, 'say that again', 'repeat', 'pardon', 'what did you say')) return 'repeat';
  if (ANY(t, 'hello', 'hi there', 'are you there')) return 'greeting';
  // Checked before every instruction rule: the caller is taking it back.
  if (WITHDRAWAL.test(t)) return 'unknown';
  if (ANY(t, 'brief', 'update me', 'catch me up', 'whats happening', 'what is happening', 'how are we doing',
    // Indirect, and the commonest way it is actually asked out loud.
    'is the business healthy', 'how is the business', 'how is everything', 'everything ok',
    'everything okay', 'all good', 'are we ok', 'are we okay', 'kya hal', 'sab theek')) return 'briefing';
  // An instruction to DO something outranks the topic it mentions — "order more
  // stock" is an action, not a stock question.
  if (ANY(t, 'place the order', 'place an order', 'order more', 'approve', 'go ahead', 'do it',
    'send the', 'send an email', 'email them', 'follow up', 'chase', 'tell the team', 'notify',
    'raise a', 'create a task', 'start it', 'launch',
    // Work the CEO delegates in plain words. Without these, "sort out the
    // invoices" fell through to "I did not catch that" — the caller had been
    // perfectly clear and heard the line that means the opposite.
    'sort out', 'take care of', 'handle', 'deal with', 'look into', 'get on',
    'schedule', 'reschedule', 'book', 'arrange', 'set up a', 'put together',
    'prepare', 'draft', 'reply to', 'answer the', 'respond', 'remind')) return 'action';
  // Destructive and committing verbs, which the list above did not cover: "cancel
  // the Reliance contract" is 185,000 and irreversible, and it was falling
  // through to "I did not catch that".
  //
  // Matched as a verb with something after it, not as a substring, because a
  // bare "cancel" or "stop" on a call means "never mind" — reading that as an
  // instruction and handing it to the floor would be the worst kind of
  // misunderstanding.
  if (DESTRUCTIVE.test(t)) return 'action';
  // Hinglish instructions. The CEO switches language mid-sentence and the verb
  // is what carries the instruction: "saare mail dekh lo aur reply bana do" is
  // work, and was being read as a question about mail because only the English
  // verbs were listed.
  if (ANY(t, 'kar do', 'kar de', 'kardo', 'karde', 'kar dena', 'bana do', 'bana de', 'banado', 'banade',
    'dekh lo', 'dekh le', 'dekhlo', 'bhej do', 'bhej de', 'bhejdo', 'likh do', 'likh de',
    'lga do', 'laga do', 'nikal do', 'bhul jao', 'thik kar', 'theek kar')) return 'action';
  // Mail asked about is a question ("any mail?"); mail with a verb on it is
  // work ("go through the mail and draft replies"), and the verbs above have
  // already claimed it.
  if (ANY(t, 'mail', 'email', 'inbox', 'messages')) return 'mail';
  if (ANY(t, 'sales', 'revenue', 'how much did we', 'turnover', 'numbers',
    'region', 'north', 'south', 'east', 'west', 'best performing',
    'kitni sales', 'kitna revenue', 'kamai')) return 'sales';
  if (ANY(t, 'stock', 'inventory', 'units', 'run out', 'cover', 'low on', 'reorder',
    'maal', 'kam hai')) return 'stock';
  if (ANY(t, 'deal', 'pipeline', 'customers', 'close', 'proposal')) return 'pipeline';
  if (ANY(t, 'ticket', 'support', 'complaint', 'issue')) return 'tickets';
  if (ANY(t, 'alert', 'attention', 'problem', 'wrong', 'urgent', 'risk',
    'should i worry', 'anything i should know', 'anything bad', 'any concerns',
    'anything to worry', 'koi dikkat', 'koi problem')) return 'alerts';
  return 'unknown';
}

/** The opening line of a call, outbound or inbound. */
export function greeting(ctx: CallContext, reason?: string): string {
  const critical = ctx.alerts.filter((a) => a.severity === 'critical');
  if (reason) return speakable(`This is Aegis calling about the business. ${reason} What would you like to do?`);
  if (critical.length) {
    return speakable(`Aegis here. Before anything else: ${critical[0].title} ${critical[0].action} What would you like to do?`);
  }
  return 'Aegis here. The business is running normally. What would you like to know?';
}

function salesLine(ctx: CallContext): string {
  const s = ctx.report.sales;
  return speakable(
    `Sales this week are ${spokenMoney(s.revenue)}, ${s.changePct >= 0 ? 'up' : 'down'} ${spokenPercent(s.changePct)}`
    + ` on last week.${s.bestRegion ? ` ${s.bestRegion} is the strongest region.` : ''}`
  );
}

function stockLine(ctx: CallContext): string {
  const low = ctx.report.inventory.filter((i) => i.low);
  if (!low.length) return 'Every product is above its reorder point.';
  return speakable(low.map((i) => {
    // An order waiting on the CEO is not stock on its way, and saying so is the
    // difference between them acting and them relaxing. It is said FIRST,
    // because it is the only part of this they can fix from a phone call.
    const tail = i.awaitingApprovalUnits > 0
      ? `, and ${i.awaitingApprovalUnits} units are waiting for your approval before anyone can order them.`
      : i.onOrderUnits > 0
        ? `, and ${i.onOrderUnits} units are on order.`
        : ', with nothing on order.';
    return `${i.product} has ${i.onHand} units, about ${i.daysOfCover} days of cover${tail}`;
  }).join(' '));
}

function mailLine(ctx: CallContext): string {
  const n = ctx.pendingMail ?? 0;
  if (!n) return 'Nothing in the inbox is waiting for a reply.';
  return `${n} ${n === 1 ? 'email is' : 'emails are'} waiting for a reply.`;
}

function pipelineLine(ctx: CallContext): string {
  const p = ctx.report.pipeline;
  const top = p.topOpen[0];
  return speakable(
    `There are ${p.openDeals} open deals worth ${spokenMoney(p.openValue)}.`
    + (top ? ` The largest is ${top.customer} at ${spokenMoney(top.value)}, in ${top.stage}, with ${top.owner}.` : '')
  );
}

function ticketLine(ctx: CallContext): string {
  const s = ctx.report.support;
  if (!s.open) return 'No support tickets are open.';
  const high = s.highPriority[0];
  return speakable(
    `${s.open} ${s.open === 1 ? 'ticket is' : 'tickets are'} open.`
    + (high ? ` The urgent one is ${high.customer}: ${high.subject}.` : '')
  );
}

function alertLines(ctx: CallContext, limit = 2): string {
  const ranked = [...ctx.alerts].sort((a, b) => {
    const rank = { critical: 0, high: 1, info: 2 } as const;
    return rank[a.severity] - rank[b.severity];
  });
  if (!ranked.length) return 'Nothing needs your attention right now.';

  // Count what is URGENT, not what exists. Twelve weeks of history and six
  // products generate a long tail of things worth watching, and reading the
  // whole pile as one number — "twenty nine things need attention" — makes the
  // two that matter sound like noise. The tail is still mentioned, as a tail.
  const urgent = ranked.filter((a) => a.severity !== 'info');
  const watching = ranked.length - urgent.length;
  const tail = watching > 0
    ? ` and ${watching} ${watching === 1 ? 'other thing' : 'other things'} worth watching`
    : '';

  let head: string;
  if (!urgent.length) {
    head = `Nothing urgent${tail ? `, though there ${watching === 1 ? 'is' : 'are'} ${watching} ${watching === 1 ? 'thing' : 'things'} worth watching.` : '.'} `;
  } else if (urgent.length > limit) {
    head = `${urgent.length} things need attention${tail}. The most important:`;
  } else {
    head = urgent.length === 1
      ? `One thing needs your attention${tail}.`
      : `${urgent.length} things need your attention${tail}.`;
  }
  const say = (urgent.length ? urgent : ranked).slice(0, limit).map((a) => `${a.title} ${a.action}`);
  return speakable([head, ...say].join(' '));
}

/**
 * One turn of a call. `utterance` is what the caller just said; everything
 * needed to answer is in `ctx`. Never performs an action — an instruction comes
 * back as `handOff` for the caller to confirm and for the agent to carry out.
 */
export function answer(utterance: string, ctx: CallContext): CallTurn {
  const intent = classify(utterance);
  switch (intent) {
    case 'goodbye':
      return { intent, say: 'Right. I will keep an eye on things and call you if anything changes. Goodbye.', hangUp: true };
    case 'repeat':
      return { intent, say: ctx.lastAnswer || 'I had not said anything yet. What would you like to know?' };
    case 'greeting':
      return { intent, say: 'I am here. What would you like to know?' };
    case 'sales':
      return { intent, say: `${salesLine(ctx)} Anything else?` };
    case 'stock':
      return { intent, say: `${stockLine(ctx)} Shall I do anything about it?` };
    case 'pipeline':
      return { intent, say: `${pipelineLine(ctx)} Anything else?` };
    case 'tickets':
      return { intent, say: `${ticketLine(ctx)} Anything else?` };
    case 'alerts':
      return { intent, say: `${alertLines(ctx)} Shall I start on any of them?` };
    case 'mail':
      return { intent, say: `${mailLine(ctx)} Shall I go through them and draft replies?` };
    case 'briefing': {
      const parts = [salesLine(ctx), alertLines(ctx, 2)];
      if (ctx.tasks?.blocked) parts.push(`${ctx.tasks.blocked} ${ctx.tasks.blocked === 1 ? 'task is' : 'tasks are'} blocked on the board.`);
      if (ctx.pendingMail) parts.push(`${ctx.pendingMail} ${ctx.pendingMail === 1 ? 'email is' : 'emails are'} waiting for a reply.`);
      return { intent, say: `${parts.join(' ')} What would you like to do?` };
    }
    case 'action': {
      // The caller said to do something. The phone does not do it — it repeats
      // the instruction back in the caller's own words and hands it to the agent.
      // Repeating it back is the whole safety story on a line where a mis-heard
      // word could otherwise commit real money.
      const objective = utterance.trim();
      return {
        intent,
        say: speakable(`Understood: ${objective}. I am handing that to the floor now and it will come back to you for approval before anything is spent or sent. Anything else?`),
        handOff: {
          objective,
          spokenConfirmation: `Understood: ${objective}.`
        }
      };
    }
    default:
      return {
        intent: 'unknown',
        say: 'I did not catch that. You can ask about sales, stock, deals, tickets, mail, or what needs your attention. Or just tell me what to do.'
      };
  }
}
