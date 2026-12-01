/**
 * Aegis on Telegram: the company in your pocket.
 *
 * Why Telegram, after a phone line and a browser page and a speaker:
 *
 *  - It is genuinely free. No trial, no number to buy, no caller ID to verify.
 *  - It needs no public address. The bot API supports long polling, so this
 *    process ASKS Telegram for new messages rather than being called back. No
 *    tunnel (one of those took the whole app down at boot), no https
 *    certificate, nothing that stops working on a different network.
 *  - It is the only channel here that can reach the CEO when the laptop is
 *    closed, which is what makes it the right place for an alert rather than
 *    just another place to ask questions.
 *
 * The conversation is the same brain as the phone and the call page: questions
 * answered from figures already computed, instructions repeated back and handed
 * to the CEO Agent, nothing executed here. What is different is that this
 * channel PUSHES: the watchers can send a critical alert to the phone, and the
 * reply comes back on the same thread.
 *
 * Runs in the Electron main process; no electron import (unit-testable).
 */
import { answer, greeting, type CallContext } from './callBrain';

export interface TelegramSettings {
  enabled: boolean;
  /** From @BotFather. Free, and the only thing this needs. */
  token: string;
  /**
   * The chats allowed to talk to it, as numeric chat ids.
   *
   * A bot's username is public and anyone who finds it can message it, so an
   * empty list means NOBODY is served: the company's figures do not go to a
   * stranger because they guessed a bot name. The first id is where pushed
   * alerts go.
   */
  allowedChatIds: number[];
  /** Push critical alerts without being asked. */
  pushAlerts: boolean;
  /** Don't push the same concern again within this many minutes. */
  pushCooldownMin: number;
}

export const DEFAULT_TELEGRAM: TelegramSettings = {
  enabled: false,
  token: '',
  allowedChatIds: [],
  pushAlerts: true,
  pushCooldownMin: 120
};

/** One message as Telegram hands it over, reduced to what matters. */
export interface TelegramUpdate {
  updateId: number;
  chatId: number;
  /** Numeric id of the sender, for the audit line. */
  fromId?: number;
  text: string;
}

/** What to send back. */
export interface TelegramReply {
  chatId: number;
  text: string;
  handOff?: { objective: string };
}

export interface TelegramDeps {
  settings: () => TelegramSettings;
  context: () => CallContext;
  handOff: (objective: string, from: string) => void;
  /** POST to the bot API. Injected so the conversation is testable offline. */
  call: (method: string, body: unknown) => Promise<unknown>;
  record?: (line: string) => void;
}

/** A token that looks like one, so an obvious paste error is caught early. */
export function looksLikeToken(token: string): boolean {
  return /^\d{6,}:[A-Za-z0-9_-]{30,}$/.test(token.trim());
}

/**
 * Pull the messages out of a getUpdates response.
 *
 * Tolerant on purpose: Telegram sends edited messages, channel posts, joins,
 * stickers and photos through the same endpoint, and a bot that throws on the
 * first sticker is a bot that stops answering.
 */
export function parseUpdates(payload: unknown): TelegramUpdate[] {
  const result = (payload as { result?: unknown })?.result;
  if (!Array.isArray(result)) return [];
  const out: TelegramUpdate[] = [];
  for (const raw of result) {
    // A null or non-object entry threw here and took the whole poll with it —
    // and a bot that throws on one bad entry is a bot that has gone silent.
    if (!raw || typeof raw !== 'object') continue;
    const u = raw as Record<string, unknown>;
    const updateId = Number(u.update_id);
    const msg = (u.message ?? u.edited_message) as Record<string, unknown> | undefined;
    const chat = msg?.chat as { id?: unknown } | undefined;
    const from = msg?.from as { id?: unknown } | undefined;
    const text = typeof msg?.text === 'string' ? msg.text : '';
    if (!Number.isFinite(updateId) || !Number.isFinite(Number(chat?.id))) continue;
    out.push({
      updateId,
      chatId: Number(chat?.id),
      fromId: Number.isFinite(Number(from?.id)) ? Number(from?.id) : undefined,
      text
    });
  }
  return out;
}

/** The offset to ask for next: one past the highest update seen. */
export function nextOffset(updates: TelegramUpdate[], current = 0): number {
  return updates.reduce((max, u) => Math.max(max, u.updateId + 1), current);
}

export const HELP = [
  'Ask me about the company and I will answer from its own figures:',
  '',
  '• how are sales',
  '• what is low on stock',
  '• how is the pipeline',
  '• any tickets',
  '• what needs my attention',
  '• any mail waiting',
  '',
  'Or just tell me what to do — "check all mail and draft replies", "place the',
  'order for product A". I repeat it back and hand it to the floor; nothing is',
  'spent or sent without your approval.'
].join('\n');

/**
 * Decide the reply to one message. Pure, so every line is testable.
 *
 * Returns null when the message must be ignored entirely — which is the right
 * answer for a stranger: no reply at all, rather than "you are not authorised",
 * which confirms the bot is worth attacking.
 */
export function replyTo(
  update: TelegramUpdate,
  settings: TelegramSettings,
  ctx: CallContext
): TelegramReply | null {
  if (!settings.allowedChatIds.includes(update.chatId)) return null;

  const text = update.text.trim();
  if (!text) {
    return { chatId: update.chatId, text: 'I only read text. Say it in words and I will answer.' };
  }

  // Slash commands, as Telegram users expect them.
  const command = /^\/(\w+)/.exec(text)?.[1]?.toLowerCase();
  if (command === 'start') {
    return { chatId: update.chatId, text: `${greeting(ctx)}\n\n${HELP}` };
  }
  if (command === 'help') return { chatId: update.chatId, text: HELP };
  if (command === 'brief') {
    const turn = answer('catch me up', ctx);
    return { chatId: update.chatId, text: turn.say };
  }
  if (command) {
    return { chatId: update.chatId, text: `I don't know /${command}. Try /brief, or just ask.` };
  }

  const turn = answer(text, ctx);
  return {
    chatId: update.chatId,
    text: turn.say,
    handOff: turn.handOff ? { objective: turn.handOff.objective } : undefined
  };
}

/** Alerts worth interrupting someone's evening for, and the text to send. */
export function pushable(
  alerts: { key: string; severity: string; title: string; action: string }[],
  sentAt: Record<string, number>,
  now: number,
  cooldownMin: number
): { key: string; text: string }[] {
  const cooldown = cooldownMin * 60_000;
  return alerts
    // Only the critical ones. A phone that buzzes for everything is a phone that
    // gets silenced, and then the one that mattered is silenced with it.
    .filter((a) => a.severity === 'critical')
    .filter((a) => now - (sentAt[a.key] ?? 0) >= cooldown)
    .map((a) => ({ key: a.key, text: `${a.title}\n\n${a.action}` }));
}

/** A readable name for a chat, for the pairing step. Best-effort. */
function namesIn(payload: unknown, chatId: number): string | null {
  const result = (payload as { result?: unknown })?.result;
  if (!Array.isArray(result)) return null;
  for (const raw of result) {
    if (!raw || typeof raw !== 'object') continue;
    const msg = ((raw as Record<string, unknown>).message
      ?? (raw as Record<string, unknown>).edited_message) as Record<string, unknown> | undefined;
    const chat = msg?.chat as { id?: unknown; first_name?: unknown; username?: unknown; title?: unknown } | undefined;
    if (Number(chat?.id) !== chatId) continue;
    const name = [chat?.first_name, chat?.title].find((v) => typeof v === 'string' && v);
    if (typeof name === 'string') return name;
    if (typeof chat?.username === 'string') return `@${chat.username}`;
  }
  return null;
}

export class TelegramBot {
  private offset = 0;
  private polling = false;
  private stopped = true;
  private timer: NodeJS.Timeout | null = null;
  private sentAt: Record<string, number> = {};

  constructor(private deps: TelegramDeps) {}

  running(): boolean {
    return !this.stopped;
  }

  /** Confirm the token works, and report the bot's own name. */
  async check(): Promise<{ ok: boolean; username?: string; error?: string }> {
    const s = this.deps.settings();
    if (!s.token) return { ok: false, error: 'no token — get one free from @BotFather' };
    if (!looksLikeToken(s.token)) return { ok: false, error: 'that does not look like a bot token' };
    try {
      const me = await this.deps.call('getMe', {}) as { result?: { username?: string } };
      const username = me?.result?.username;
      return username ? { ok: true, username } : { ok: false, error: 'Telegram did not recognise the token' };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * Who has messaged this bot, without answering any of them.
   *
   * The allow list is what protects the company's figures, so the bot refuses to
   * run without one — which leaves no way to learn your own chat id, because
   * learning it requires reading a message. This is that way: one poll, ids
   * reported, nothing served and nothing sent. It is safe to run before anyone
   * is trusted precisely because it never replies.
   *
   * It does not consume the updates either (no offset is advanced), so the
   * messages are still there for the bot to answer once you are on the list.
   */
  async discoverChats(): Promise<{ ok: boolean; chats?: { chatId: number; name: string; said: string }[]; error?: string }> {
    const s = this.deps.settings();
    if (!s.token) return { ok: false, error: 'no token yet — get one free from @BotFather' };
    if (!looksLikeToken(s.token)) return { ok: false, error: 'that does not look like a bot token' };
    try {
      const payload = await this.deps.call('getUpdates', { offset: this.offset, timeout: 0 });
      const seen = new Map<number, { chatId: number; name: string; said: string }>();
      for (const u of parseUpdates(payload)) {
        if (!seen.has(u.chatId)) {
          seen.set(u.chatId, {
            chatId: u.chatId,
            name: namesIn(payload, u.chatId) ?? `chat ${u.chatId}`,
            said: u.text.slice(0, 60)
          });
        }
      }
      return { ok: true, chats: [...seen.values()] };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  start(): { ok: boolean; error?: string } {
    const s = this.deps.settings();
    if (!s.enabled) return { ok: true };
    if (!s.token) return { ok: false, error: 'no token' };
    if (!s.allowedChatIds.length) {
      // Deliberately refused rather than served openly: a bot username is
      // public, and the company's figures are not.
      return { ok: false, error: 'no allowed chat ids — message the bot and add the id it reports' };
    }
    if (!this.stopped) return { ok: true };
    this.stopped = false;
    void this.loop(++this.generation);
    return { ok: true };
  }

  stop(): void {
    this.stopped = true;
    this.generation++;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  /** Bumped on every start/stop so a superseded loop exits instead of running
   *  beside its replacement. */
  private generation = 0;

  /**
   * Long-poll Telegram until stopped.
   *
   * A stop()+start() (every config write does one, via reconcileTelegram) used
   * to leave the old loop's 25 s getUpdates in flight. The new loop's pollOnce()
   * then returned 0 instantly because `polling` was still set, and
   * `while (!stopped) await pollOnce()` spun on microtasks forever — the Electron
   * main thread never got back to the event loop and the whole app froze (first
   * seen when clicking Talk, which writes `voiceListening`).
   */
  private async loop(gen: number): Promise<void> {
    while (!this.stopped && gen === this.generation) {
      if (this.polling) {
        // The previous loop's request is still out; wait on a real timer so the
        // event loop keeps turning, then re-check.
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      try {
        await this.pollOnce();
      } catch (e) {
        // A network blip must not end the bot for the rest of the session.
        console.error('[telegram] poll:', e instanceof Error ? e.message : e);
        await this.pause(5000);
      }
    }
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => { this.timer = setTimeout(resolve, ms); });
  }

  /** One round of getUpdates, answered. Exposed for tests. */
  async pollOnce(): Promise<number> {
    if (this.polling) return 0;
    this.polling = true;
    try {
      const payload = await this.deps.call('getUpdates', { offset: this.offset, timeout: 25 });
      const updates = parseUpdates(payload);
      this.offset = nextOffset(updates, this.offset);
      const settings = this.deps.settings();
      let answered = 0;
      for (const u of updates) {
        const reply = replyTo(u, settings, this.deps.context());
        if (!reply) {
          this.deps.record?.(`telegram: ignored a message from chat ${u.chatId} (not on the allow list)`);
          continue;
        }
        if (reply.handOff) {
          this.deps.handOff(reply.handOff.objective, `Telegram chat ${u.chatId}`);
          this.deps.record?.(`instruction by Telegram: "${reply.handOff.objective}" — handed to the floor`);
        }
        await this.send(reply.chatId, reply.text);
        // Logged whether or not it became work: without this, a bot that is
        // answering correctly and a bot that never started look identical from
        // outside the process.
        this.deps.record?.(`telegram: "${u.text.slice(0, 80)}" answered`);
        answered++;
      }
      return answered;
    } finally {
      this.polling = false;
    }
  }

  async send(chatId: number, text: string): Promise<void> {
    // Telegram rejects anything over 4096 characters, so a long briefing is cut
    // rather than lost.
    const body = { chat_id: chatId, text: text.slice(0, 4000), disable_notification: false };
    await this.deps.call('sendMessage', body);
  }

  /** Send the critical alerts the CEO has not already been told about. */
  async pushAlerts(alerts: { key: string; severity: string; title: string; action: string }[],
                   now = Date.now()): Promise<number> {
    const s = this.deps.settings();
    if (!s.enabled || !s.pushAlerts || !s.allowedChatIds.length) return 0;
    const due = pushable(alerts, this.sentAt, now, s.pushCooldownMin);
    const to = s.allowedChatIds[0];
    let sent = 0;
    for (const a of due) {
      try {
        await this.send(to, a.text);
        this.sentAt[a.key] = now;
        this.deps.record?.(`telegram: pushed "${a.key}" to the CEO`);
        sent++;
      } catch (e) {
        console.error('[telegram] push:', e instanceof Error ? e.message : e);
      }
    }
    return sent;
  }
}

/** The real bot API call. Kept apart so the bot itself needs no network to test. */
export function botApi(token: string) {
  return async (method: string, body: unknown): Promise<unknown> => {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const text = await res.text();
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    if (!res.ok) {
      const described = (parsed as { description?: string })?.description;
      // 409 has exactly one cause and it is worth naming, because the symptom
      // (no replies) looks like every other failure: two pollers on one token.
      // Telegram serves only one, and they take turns killing each other.
      if (res.status === 409) {
        throw new Error('Telegram is being polled by something else with the same token — '
          + 'another copy of this app, or a script. Only one may run.');
      }
      // The token is in the URL, never in an error that might be logged.
      throw new Error(`Telegram ${method} failed (${res.status})${described ? `: ${described}` : ''}`);
    }
    return parsed;
  };
}
