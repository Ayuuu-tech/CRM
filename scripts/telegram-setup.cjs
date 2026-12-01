#!/usr/bin/env node
'use strict';

/**
 * Connect Aegis to a Telegram bot, in two commands.
 *
 *   node scripts/telegram-setup.cjs token <the token from @BotFather>
 *   # then message your bot on your phone, and:
 *   node scripts/telegram-setup.cjs pair
 *
 * Written as a script rather than a settings screen because the token arrives
 * on a phone and gets pasted into a terminal, and because the pairing step has
 * to run BEFORE anyone is on the allow list — which is exactly when the bot
 * itself refuses to run.
 */
const { readFileSync, writeFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const { homedir } = require('node:os');
const loadTs = require('../test/load-ts.cjs');

const { looksLikeToken, parseUpdates, DEFAULT_TELEGRAM } = loadTs('src/main/telegram.ts');

const CONFIG = join(homedir(), '.config', 'aegis-ai', 'config.json');

function readConfig() {
  if (!existsSync(CONFIG)) {
    console.error(`No config at ${CONFIG} — start the app once first.`);
    process.exit(1);
  }
  return JSON.parse(readFileSync(CONFIG, 'utf8'));
}

function writeTelegram(patch) {
  const cfg = readConfig();
  cfg.telegram = { ...DEFAULT_TELEGRAM, ...(cfg.telegram ?? {}), ...patch };
  writeFileSync(CONFIG, JSON.stringify(cfg, null, 2) + '\n');
  return cfg.telegram;
}

async function api(token, method, body) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {})
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* not json */ }
  if (!res.ok) {
    // The token is never echoed: this output gets pasted into chats.
    throw new Error(`Telegram ${method} failed (${res.status})`
      + (parsed && parsed.description ? `: ${parsed.description}` : ''));
  }
  return parsed;
}

const [command, value] = process.argv.slice(2);

async function main() {
  if (command === 'token') {
    if (!value) { console.error('Usage: telegram-setup.cjs token <token from @BotFather>'); process.exit(1); }
    if (!looksLikeToken(value)) {
      console.error('That does not look like a bot token. @BotFather sends it as 1234567890:AA...');
      process.exit(1);
    }
    const me = await api(value, 'getMe');
    const username = me && me.result && me.result.username;
    if (!username) { console.error('Telegram did not recognise that token.'); process.exit(1); }
    // Saved, but NOT enabled: with no allow list the bot would refuse to start
    // anyway, and enabling it here would only print an error on every restart.
    writeTelegram({ token: value, enabled: false });
    console.log(`Token accepted — the bot is @${username}.`);
    console.log('');
    console.log(`Next: open Telegram, find @${username}, and send it anything ("hi").`);
    console.log('Then run:  node scripts/telegram-setup.cjs pair');
    return;
  }

  if (command === 'pair') {
    const cfg = readConfig();
    const token = (cfg.telegram || {}).token;
    if (!token) { console.error('No token saved yet. Run: telegram-setup.cjs token <token>'); process.exit(1); }

    // offset 0 and timeout 0: read what is waiting, consume nothing, reply to
    // nobody. Safe to run before anyone is trusted.
    const payload = await api(token, 'getUpdates', { offset: 0, timeout: 0 });
    const updates = parseUpdates(payload);
    if (!updates.length) {
      console.log('Nobody has messaged the bot yet.');
      console.log('Open Telegram, send your bot any message, then run this again.');
      return;
    }
    const seen = new Map();
    for (const u of updates) if (!seen.has(u.chatId)) seen.set(u.chatId, u.text.slice(0, 60));

    const ids = [...seen.keys()];
    const saved = writeTelegram({ allowedChatIds: ids, enabled: true });
    console.log('These chats may now talk to Aegis:');
    for (const [id, said] of seen) console.log(`  ${id}   (said: "${said}")`);
    console.log('');
    console.log(`Saved ${saved.allowedChatIds.length} chat id(s), and the bot is enabled.`);
    console.log('Alerts will be pushed to the first one.');
    console.log('');
    console.log('Restart the app (or it will pick this up on the next config write) and');
    console.log('message the bot: "how are sales".');
    if (ids.length > 1) {
      console.log('');
      console.log('NOTE: more than one chat messaged the bot, and all of them were added.');
      console.log('If one of those is not you, edit telegram.allowedChatIds in');
      console.log(CONFIG);
    }
    return;
  }

  console.log('Connect Aegis to Telegram (free — no public URL, no account beyond Telegram):');
  console.log('');
  console.log('  1. In Telegram, message @BotFather and send:  /newbot');
  console.log('     Give it a name, and a username ending in _bot.');
  console.log('  2. node scripts/telegram-setup.cjs token <the token it gives you>');
  console.log('  3. Message your new bot on your phone: "hi"');
  console.log('  4. node scripts/telegram-setup.cjs pair');
  console.log('');
  const cfg = existsSync(CONFIG) ? readConfig() : {};
  const tg = cfg.telegram || {};
  console.log('Right now:');
  console.log(`  token        ${tg.token ? 'saved' : 'not set'}`);
  console.log(`  allowed      ${(tg.allowedChatIds || []).length ? tg.allowedChatIds.join(', ') : 'nobody yet'}`);
  console.log(`  enabled      ${tg.enabled ? 'yes' : 'no'}`);
  console.log(`  push alerts  ${tg.pushAlerts === false ? 'no' : 'yes'}`);
}

main().catch((e) => { console.error(String(e.message || e)); process.exit(1); });
