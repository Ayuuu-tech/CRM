'use strict';

/**
 * Aegis on Telegram.
 *
 * A bot's username is public, so the thing being protected here is the company:
 * anyone who finds the bot can message it, and the figures must not go to them.
 * The second thing is the CEO's attention — a phone that buzzes for everything
 * gets silenced, and then the alert that mattered is silenced with it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const loadTs = require('./load-ts.cjs');

const t = loadTs('src/main/telegram.ts');
const { seedCompany, buildCompanyReport, readCompanyTables } = loadTs('src/main/demoCompany.ts');
const { evaluate, EMPTY_STATE } = loadTs('src/main/watchers.ts');

const NOW = Date.parse('2026-09-18T09:00:00Z');
const CEO = 5550001;
const STRANGER = 9999999;

function context() {
  const root = mkdtempSync(join(tmpdir(), 'aegis-tg-'));
  seedCompany(root);
  const report = buildCompanyReport(root);
  const tables = readCompanyTables(root);
  const { alerts } = evaluate({ report, tables }, EMPTY_STATE, NOW);
  return { report, alerts, tasks: { doing: 1, blocked: 0, openQuestions: 1 }, pendingMail: 3 };
}

function settings(over = {}) {
  return { ...t.DEFAULT_TELEGRAM, enabled: true, token: '1234567890:' + 'a'.repeat(35),
           allowedChatIds: [CEO], ...over };
}

const msg = (text, chatId = CEO, updateId = 1) => ({ updateId, chatId, fromId: chatId, text });

/** A bot wired to a fake API, so nothing here touches the network. */
function bot(over = {}, s = settings()) {
  const sent = [];
  const handed = [];
  const logged = [];
  const calls = [];
  const instance = new t.TelegramBot({
    settings: () => s,
    context,
    handOff: (objective, from) => handed.push({ objective, from }),
    call: async (method, body) => {
      calls.push({ method, body });
      if (method === 'sendMessage') { sent.push(body); return { ok: true, result: {} }; }
      if (method === 'getMe') return { ok: true, result: { username: 'aegis_test_bot' } };
      if (method === 'getUpdates') return over.updates ?? { ok: true, result: [] };
      return { ok: true };
    },
    record: (line) => logged.push(line),
    ...over.deps
  });
  return { instance, sent, handed, logged, calls };
}

// ── who is allowed to talk to it ───────────────────────────────────────────

test('a stranger gets no reply at all — not even a refusal', () => {
  // "You are not authorised" confirms the bot is real and worth attacking, and
  // tells them a company is behind it.
  assert.equal(t.replyTo(msg('how are sales', STRANGER), settings(), context()), null);
});

test('an empty allow list serves nobody, including the CEO', () => {
  // The safe default: a token pasted in before the chat id is set must not put
  // the company's figures in front of whoever finds the bot first.
  assert.equal(t.replyTo(msg('how are sales'), settings({ allowedChatIds: [] }), context()), null);
});

test('the bot refuses to start with no allow list, and says what to do', () => {
  const { instance } = bot({}, settings({ allowedChatIds: [] }));
  const r = instance.start();
  assert.equal(r.ok, false);
  assert.match(r.error, /chat id/i);
  assert.equal(instance.running(), false);
});

test('a stranger message is logged, so an attempt is visible', async () => {
  const { instance, logged, sent } = bot({
    updates: { ok: true, result: [{ update_id: 7, message: { chat: { id: STRANGER }, text: 'how are sales' } }] }
  });
  await instance.pollOnce();
  assert.deepEqual(sent, [], 'nothing was sent to them');
  assert.ok(logged.some((l) => /ignored a message from chat 9999999/.test(l)), logged.join(' | '));
});

// ── the conversation ───────────────────────────────────────────────────────

test('a figure question is answered from the company own numbers', () => {
  const reply = t.replyTo(msg('how are sales'), settings(), context());
  assert.match(reply.text, /1\.5 million dollars/);
  assert.match(reply.text, /18\.2 percent/);
  assert.equal(reply.handOff, undefined, 'a question must never become work');
});

test('an instruction is repeated back and handed over', () => {
  const reply = t.replyTo(msg('place the order for product A'), settings(), context());
  assert.match(reply.text, /Understood: place the order for product A/i);
  assert.match(reply.text, /approval/i);
  assert.equal(reply.handOff.objective, 'place the order for product A');
});

test('the instruction is handed over in the sender own words', () => {
  const said = 'check all mail and draft replies';
  assert.equal(t.replyTo(msg(said), settings(), context()).handOff.objective, said);
});

test('/start introduces itself and lists what it can do', () => {
  const reply = t.replyTo(msg('/start'), settings(), context());
  assert.match(reply.text, /Aegis/);
  assert.match(reply.text, /how are sales/);
  assert.match(reply.text, /without your approval/);
});

test('/brief gives the briefing, /help the help, an unknown command says so', () => {
  const ctx = context();
  assert.match(t.replyTo(msg('/brief'), settings(), ctx).text, /Sales this week/);
  assert.match(t.replyTo(msg('/help'), settings(), ctx).text, /what is low on stock/);
  const unknown = t.replyTo(msg('/launch'), settings(), ctx);
  assert.match(unknown.text, /don't know \/launch/);
  assert.equal(unknown.handOff, undefined, 'a stray command must not become work');
});

test('a sticker or photo gets a sentence, not a crash', () => {
  const reply = t.replyTo(msg(''), settings(), context());
  assert.match(reply.text, /only read text/);
});

// ── reading what Telegram sends ────────────────────────────────────────────

test('messages are pulled out of a getUpdates payload', () => {
  const updates = t.parseUpdates({
    ok: true,
    result: [
      { update_id: 10, message: { chat: { id: CEO }, from: { id: CEO }, text: 'how are sales' } },
      { update_id: 11, edited_message: { chat: { id: CEO }, text: 'how are sales now' } }
    ]
  });
  assert.equal(updates.length, 2);
  assert.equal(updates[0].text, 'how are sales');
  assert.equal(updates[1].text, 'how are sales now', 'an edit is still a message');
});

test('the shapes Telegram also sends through that endpoint do not break it', () => {
  // Stickers, photos, joins and channel posts all arrive here. A bot that
  // throws on the first sticker is a bot that has stopped answering.
  const updates = t.parseUpdates({
    ok: true,
    result: [
      { update_id: 1, message: { chat: { id: CEO }, sticker: { emoji: '👍' } } },
      { update_id: 2, message: { chat: { id: CEO }, photo: [{ file_id: 'x' }] } },
      { update_id: 3, channel_post: { chat: { id: -100 }, text: 'ignored' } },
      { update_id: 4, message: { text: 'no chat at all' } },
      { update_id: 5, message: { chat: { id: CEO }, text: 'real one' } }
    ]
  });
  assert.deepEqual(updates.map((u) => u.updateId), [1, 2, 5]);
  assert.equal(updates.find((u) => u.updateId === 5).text, 'real one');
});

test('junk from the API is nothing, not an exception', () => {
  assert.deepEqual(t.parseUpdates(null), []);
  assert.deepEqual(t.parseUpdates({}), []);
  assert.deepEqual(t.parseUpdates({ result: 'not an array' }), []);
  assert.deepEqual(t.parseUpdates({ result: [null, 42, 'x'] }), []);
});

test('the offset moves past what was seen, so nothing is answered twice', () => {
  const updates = t.parseUpdates({ ok: true, result: [
    { update_id: 40, message: { chat: { id: CEO }, text: 'a' } },
    { update_id: 42, message: { chat: { id: CEO }, text: 'b' } }
  ] });
  assert.equal(t.nextOffset(updates), 43);
  assert.equal(t.nextOffset([], 43), 43, 'an empty round does not rewind');
  assert.equal(t.nextOffset(updates, 99), 99, 'and it never goes backwards');
});

test('a poll answers each message once and advances the offset', async () => {
  const b = bot({
    updates: { ok: true, result: [
      { update_id: 100, message: { chat: { id: CEO }, text: 'how are sales' } },
      { update_id: 101, message: { chat: { id: CEO }, text: 'place the order for product A' } }
    ] }
  });
  assert.equal(await b.instance.pollOnce(), 2);
  assert.equal(b.sent.length, 2);
  assert.equal(b.handed.length, 1, 'only the instruction became work');
  assert.match(b.handed[0].from, /Telegram chat/);
  const second = b.calls.find((c) => c.method === 'getUpdates');
  assert.equal(second.body.offset, 0);
  await b.instance.pollOnce();
  const polls = b.calls.filter((c) => c.method === 'getUpdates');
  assert.equal(polls[1].body.offset, 102, 'the same messages must not be re-answered');
});

// ── pushing, without becoming noise ────────────────────────────────────────

const ALERTS = [
  { key: 'stock:Product A', severity: 'critical', title: 'Product A is running low.', action: 'Order 6000 units.' },
  { key: 'po-late:PO-2030', severity: 'high', title: 'PO-2030 is late.', action: 'Chase the supplier.' },
  { key: 'anomaly:w5', severity: 'info', title: 'A good week.', action: 'Repeat it.' }
];

test('only critical alerts are pushed to a phone', () => {
  const due = t.pushable(ALERTS, {}, NOW, 120);
  assert.deepEqual(due.map((d) => d.key), ['stock:Product A']);
  assert.match(due[0].text, /Product A is running low/);
  assert.match(due[0].text, /Order 6000 units/, 'and it says what to do about it');
});

test('the same concern is not pushed again inside the cooldown', () => {
  const sentAt = { 'stock:Product A': NOW - 30 * 60_000 };
  assert.deepEqual(t.pushable(ALERTS, sentAt, NOW, 120), []);
  // ...and is pushed again once it has been quiet long enough.
  assert.equal(t.pushable(ALERTS, sentAt, NOW + 120 * 60_000, 120).length, 1);
});

test('a push goes to the first allowed chat and is recorded', async () => {
  const b = bot();
  assert.equal(await b.instance.pushAlerts(ALERTS, NOW), 1);
  assert.equal(b.sent[0].chat_id, CEO);
  assert.ok(b.logged.some((l) => /pushed "stock:Product A"/.test(l)));
  // The cooldown is remembered across calls.
  assert.equal(await b.instance.pushAlerts(ALERTS, NOW + 60_000), 0);
});

test('pushing is skipped entirely when it is turned off', async () => {
  const b = bot({}, settings({ pushAlerts: false }));
  assert.equal(await b.instance.pushAlerts(ALERTS, NOW), 0);
  assert.deepEqual(b.sent, []);
});

test('a failed send does not stop the alerts behind it', async () => {
  let first = true;
  const b = bot({ deps: { call: async (method) => {
    if (method === 'sendMessage') {
      if (first) { first = false; throw new Error('network down'); }
      return { ok: true };
    }
    return { ok: true, result: [] };
  } } });
  const two = [
    { key: 'a', severity: 'critical', title: 'One.', action: 'Do it.' },
    { key: 'b', severity: 'critical', title: 'Two.', action: 'Do it.' }
  ];
  assert.equal(await b.instance.pushAlerts(two, NOW), 1, 'the second one still went');
});

// ── the token, and the edges ───────────────────────────────────────────────

test('a token is recognised by shape, so a paste error is caught early', () => {
  assert.equal(t.looksLikeToken('1234567890:' + 'a'.repeat(35)), true);
  assert.equal(t.looksLikeToken('not-a-token'), false);
  assert.equal(t.looksLikeToken(''), false);
  assert.equal(t.looksLikeToken('1234567890'), false, 'the secret half is missing');
  assert.equal(t.looksLikeToken('  1234567890:' + 'a'.repeat(35) + '  '), true, 'pasted with spaces');
});

test('check reports the bot name when the token works', async () => {
  const b = bot();
  assert.deepEqual(await b.instance.check(), { ok: true, username: 'aegis_test_bot' });
});

test('check explains a missing or malformed token instead of failing silently', async () => {
  const missing = bot({}, settings({ token: '' }));
  const r1 = await missing.instance.check();
  assert.equal(r1.ok, false);
  assert.match(r1.error, /BotFather/);

  const malformed = bot({}, settings({ token: 'oops' }));
  const r2 = await malformed.instance.check();
  assert.equal(r2.ok, false);
  assert.match(r2.error, /does not look like/);
});

test('a long reply is cut to what Telegram accepts, not lost', async () => {
  const b = bot();
  await b.instance.send(CEO, 'x'.repeat(9000));
  assert.ok(b.sent[0].text.length <= 4000);
});

test('stopping and starting again is harmless', () => {
  const b = bot();
  assert.equal(b.instance.start().ok, true);
  b.instance.stop();
  b.instance.stop();
  assert.equal(b.instance.running(), false);
});

test('disabled means it does not run at all', () => {
  const b = bot({}, settings({ enabled: false }));
  assert.equal(b.instance.start().ok, true);
  assert.equal(b.instance.running(), false, 'ok, but not running');
});

// ── pairing: learning your own chat id ─────────────────────────────────────
// The allow list protects the company, so the bot refuses to run without one —
// which leaves no way to learn the id that belongs on it. This is that way.

test('pairing reports who has messaged the bot, and answers none of them', async () => {
  const b = bot({
    updates: { ok: true, result: [
      { update_id: 1, message: { chat: { id: CEO, first_name: 'Yash' }, text: 'hi' } },
      { update_id: 2, message: { chat: { id: STRANGER, username: 'someone' }, text: 'hello?' } }
    ] }
  }, settings({ allowedChatIds: [] }));

  const r = await b.instance.discoverChats();
  assert.equal(r.ok, true);
  assert.deepEqual(r.chats.map((c) => c.chatId), [CEO, STRANGER]);
  assert.equal(r.chats[0].name, 'Yash');
  assert.equal(r.chats[1].name, '@someone', 'a username is a usable label too');
  assert.equal(r.chats[0].said, 'hi');

  // The whole point: it is safe to run before anyone is trusted.
  assert.deepEqual(b.sent, [], 'pairing must never reply to anyone');
});

test('pairing does not consume the messages it read', async () => {
  const b = bot({
    updates: { ok: true, result: [{ update_id: 55, message: { chat: { id: CEO }, text: 'hi' } }] }
  }, settings({ allowedChatIds: [] }));
  await b.instance.discoverChats();
  const polls = b.calls.filter((c) => c.method === 'getUpdates');
  assert.equal(polls[0].body.offset, 0);
  // Still at 0: once the id is added, that first message is still answerable.
  await b.instance.discoverChats();
  assert.equal(b.calls.filter((c) => c.method === 'getUpdates')[1].body.offset, 0);
});

test('the same person messaging twice is listed once', async () => {
  const b = bot({
    updates: { ok: true, result: [
      { update_id: 1, message: { chat: { id: CEO, first_name: 'Yash' }, text: 'hi' } },
      { update_id: 2, message: { chat: { id: CEO, first_name: 'Yash' }, text: 'hello' } }
    ] }
  }, settings({ allowedChatIds: [] }));
  const r = await b.instance.discoverChats();
  assert.equal(r.chats.length, 1);
});

test('pairing with nobody yet says so without failing', async () => {
  const b = bot({ updates: { ok: true, result: [] } }, settings({ allowedChatIds: [] }));
  const r = await b.instance.discoverChats();
  assert.equal(r.ok, true);
  assert.deepEqual(r.chats, []);
});

test('pairing explains a missing token rather than returning nothing', async () => {
  const b = bot({}, settings({ token: '', allowedChatIds: [] }));
  const r = await b.instance.discoverChats();
  assert.equal(r.ok, false);
  assert.match(r.error, /BotFather/);
});

test('a chat with no name at all still gets a usable label', async () => {
  const b = bot({
    updates: { ok: true, result: [{ update_id: 1, message: { chat: { id: 777 }, text: 'hi' } }] }
  }, settings({ allowedChatIds: [] }));
  const r = await b.instance.discoverChats();
  assert.equal(r.chats[0].name, 'chat 777');
});

test('an answered message is logged, so a working bot looks different from a dead one', async () => {
  const b = bot({
    updates: { ok: true, result: [{ update_id: 1, message: { chat: { id: CEO }, text: 'how are sales' } }] }
  });
  await b.instance.pollOnce();
  assert.equal(b.sent.length, 1);
  assert.ok(b.logged.some((l) => /"how are sales" answered/.test(l)), b.logged.join(' | '));
});
