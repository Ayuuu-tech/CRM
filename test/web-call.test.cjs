'use strict';

/**
 * The call page: the same conversation as the phone line, served to a browser.
 *
 * What would actually go wrong here is not the happy path. It is (a) serving the
 * page with no token, which puts the company's figures on the open internet,
 * (b) leaking which token is right one character at a time, (c) a silent or
 * noisy recording turning into a confident wrong answer, and (d) an instruction
 * being acted on without the caller hearing it read back. All four are tested.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync, existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const loadTs = require('./load-ts.cjs');

const w = loadTs('src/main/webCall.ts');

const { evaluate, EMPTY_STATE } = loadTs('src/main/watchers.ts');
const { seedCompany, buildCompanyReport, readCompanyTables } = loadTs('src/main/demoCompany.ts');

const NOW = Date.parse('2026-09-18T09:00:00Z');

/**
 * The real seeded company, not a hand-written report. A fake report would let a
 * shape change slip past these tests while the live page answered with
 * undefined — exactly the failure the page exists to avoid.
 */
function context() {
  const root = mkdtempSync(join(tmpdir(), 'aegis-webcall-'));
  seedCompany(root);
  const report = buildCompanyReport(root);
  const tables = readCompanyTables(root);
  const { alerts } = evaluate({ report, tables }, EMPTY_STATE, NOW);
  return { root, ctx: { report, alerts, tasks: { doing: 1, blocked: 0, openQuestions: 1 }, pendingMail: 1 } };
}

/** A context callback for the cases that do not care about the folder. */
const anyContext = () => context().ctx;

function settings(over = {}) {
  return { ...w.DEFAULT_WEB_CALL, enabled: true, token: 'a'.repeat(24), port: 0, ...over };
}

// ── the token is the whole lock ────────────────────────────────────────────

test('a token is long and URL-safe — it travels in a link', () => {
  const t = w.newToken();
  assert.ok(t.length >= 20, t);
  assert.match(t, /^[A-Za-z0-9_-]+$/, 'must survive being pasted into a URL');
  assert.notEqual(t, w.newToken(), 'two calls must not mint the same token');
});

test('a wrong token of the right length is refused, and so is a prefix', () => {
  const real = w.newToken();
  assert.equal(w.tokenMatches(real, real), true);
  assert.equal(w.tokenMatches(real, real.slice(0, -1) + (real.endsWith('a') ? 'b' : 'a')), false);
  assert.equal(w.tokenMatches(real, real.slice(0, 10)), false, 'a prefix must not open the page');
});

test('an empty token never matches — an unconfigured page is not a public one', () => {
  assert.equal(w.tokenMatches('', ''), false);
  assert.equal(w.tokenMatches('', 'anything'), false);
  assert.equal(w.tokenMatches('real-token-here-0000', ''), false);
});

test('the page refuses to start without a token rather than serving itself open', async () => {
  const call = new w.WebCall({
    settings: () => settings({ token: '' }),
    context: anyContext, root: () => null, handOff: () => {},
    transcribe: async () => '', synthesize: async () => false
  });
  const r = await call.start();
  assert.equal(r.ok, false);
  assert.match(r.error, /token/i);
  call.stop();
});

// ── what the caller hears ──────────────────────────────────────────────────

test('silence asks for a repeat instead of answering a question nobody asked', () => {
  const turn = w.takeWebTurn('   ', anyContext(), () => {});
  assert.equal(turn.heard, '');
  assert.match(turn.say, /again/i);
  assert.equal(turn.handedOff, undefined);
});

test('a figure is answered from the report, not invented', () => {
  const turn = w.takeWebTurn('what is revenue this week', anyContext(), () => {});
  assert.match(turn.say, /1\.5 million dollars/i, turn.say);
  assert.match(turn.say, /18\.2 percent/i, turn.say);
  assert.equal(/\$|%/.test(turn.say), false, 'a symbol read aloud is noise');
});

test('an instruction is read back and handed off — never executed on the call', () => {
  const taken = [];
  const turn = w.takeWebTurn('place the purchase order for product A', anyContext(), (o) => taken.push(o));
  assert.equal(turn.handedOff, true);
  assert.equal(taken.length, 1);
  assert.match(turn.say, /Understood: place the purchase order/i, 'the caller must hear what was taken down');
  assert.match(turn.say, /approval/i, 'and that it still needs their approval');
});

test('goodbye ends the call', () => {
  const turn = w.takeWebTurn('thanks, goodbye', anyContext(), () => {});
  assert.equal(turn.hangUp, true);
});

// ── the link ───────────────────────────────────────────────────────────────

test('the link carries the token and no trailing slash', () => {
  const call = new w.WebCall({
    settings: () => settings({ publicUrl: 'https://example.test/' }),
    context: anyContext, root: () => null, handOff: () => {},
    transcribe: async () => '', synthesize: async () => false
  });
  assert.equal(call.link(), 'https://example.test/call/' + 'a'.repeat(24));
});

test('with no public URL the link still works on the LAN — the phone is on the same Wi-Fi', () => {
  const call = new w.WebCall({
    settings: () => settings({ port: 3861 }),
    context: anyContext, root: () => null, handOff: () => {},
    transcribe: async () => '', synthesize: async () => false
  });
  const link = call.link();
  assert.match(link, /^http:\/\/[\d.]+:3861\/call\//, link);
});

test('a LAN address is never the loopback one — a phone cannot reach that', () => {
  const url = w.lanUrl(3861);
  if (url) assert.equal(url.includes('127.0.0.1'), false, url);
});

// ── a real request, over a real socket ─────────────────────────────────────

/** GET/POST against the running page. */
async function hit(port, path, init) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, init);
  return { status: res.status, body: await res.text() };
}

test('a live page serves itself to the right token and 404s every other path', async () => {
  const { root, ctx } = context();
  const token = w.newToken();
  const handed = [];
  const logged = [];
  const call = new w.WebCall({
    settings: () => settings({ token, port: 38619 }),
    context: () => ctx,
    root: () => root,
    handOff: (o) => handed.push(o),
    transcribe: async () => 'place the purchase order for product A',
    synthesize: async (text, out) => { writeFileSync(out, 'RIFFfake'); return true; },
    record: (line) => logged.push(line)
  });
  const started = await call.start();
  assert.equal(started.ok, true, started.error);
  try {
    const page = await hit(38619, `/call/${token}`);
    assert.equal(page.status, 200);
    assert.match(page.body, /<html|<!doctype/i);
    assert.equal(page.body.includes(token), true, 'the page needs its own token to post back');

    const wrong = await hit(38619, `/call/${w.newToken()}`);
    assert.equal(wrong.status, 404, 'a wrong token must not even confirm the page exists');
    assert.equal(wrong.body.includes('1,494,000'), false, 'no figures leak to a stranger');

    const bare = await hit(38619, '/');
    assert.equal(bare.status, 404);

    // A turn: audio in, words + spoken reply out.
    const r = await hit(38619, `/call/${token}/turn`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.from('fake opus bytes')
    });
    assert.equal(r.status, 200, r.body);
    const turn = JSON.parse(r.body);
    assert.match(turn.heard, /purchase order/i);
    assert.equal(turn.handedOff, true);
    assert.equal(handed.length, 1, 'the instruction reached the CEO Agent exactly once');
    assert.match(turn.audio ?? '', /^data:audio/, 'the reply is spoken, not just printed');
  } finally {
    call.stop();
  }
});

test('an oversized upload is refused rather than buffered into memory', async () => {
  const token = w.newToken();
  const call = new w.WebCall({
    settings: () => settings({ token, port: 38620 }),
    context: anyContext, root: () => null, handOff: () => {},
    transcribe: async () => 'hello', synthesize: async () => false
  });
  await call.start();
  try {
    const r = await hit(38620, `/call/${token}/turn`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.alloc(5 * 1024 * 1024)
    });
    assert.equal(r.status, 413, r.body);
    // Not a dropped connection: the caller must see words, not a browser error.
    assert.match(JSON.parse(r.body).say, /shorter/i);
  } finally {
    call.stop();
  }
});

test('stopping twice is harmless — a restart must not need a relaunch', async () => {
  const call = new w.WebCall({
    settings: () => settings({ token: w.newToken(), port: 38621 }),
    context: anyContext, root: () => null, handOff: () => {},
    transcribe: async () => '', synthesize: async () => false
  });
  await call.start();
  call.stop();
  call.stop();
  const again = await call.start();
  assert.equal(again.ok, true, again.error);
  call.stop();
});

// ── reachable from the phone, not just from this machine ───────────────────

test('the page is served on the LAN address, not only on loopback', async () => {
  // The bug this guards: bound to 127.0.0.1, every link looked right and the
  // phone got "this site can't be reached" — unreachable by design, silently.
  const lan = w.lanUrl(38622);
  if (!lan) return; // no network interface in this environment
  const token = w.newToken();
  const call = new w.WebCall({
    settings: () => settings({ token, port: 38622 }),
    context: anyContext, root: () => null, handOff: () => {},
    transcribe: async () => '', synthesize: async () => false
  });
  await call.start();
  try {
    const res = await fetch(`${lan}/call/${token}`);
    assert.equal(res.status, 200, `a phone on this Wi-Fi must reach ${lan}`);
  } finally {
    call.stop();
  }
});

test('loopbackOnly closes the page to the network when it is asked for', async () => {
  const lan = w.lanUrl(38623);
  if (!lan) return;
  const token = w.newToken();
  const call = new w.WebCall({
    settings: () => settings({ token, port: 38623, loopbackOnly: true }),
    context: anyContext, root: () => null, handOff: () => {},
    transcribe: async () => '', synthesize: async () => false
  });
  await call.start();
  try {
    const here = await fetch(`http://127.0.0.1:38623/call/${token}`);
    assert.equal(here.status, 200, 'this machine can still open it');
    await assert.rejects(fetch(`${lan}/call/${token}`), 'nothing on the network can');
  } finally {
    call.stop();
  }
});

// ── which address goes in the link ─────────────────────────────────────────

test('a container bridge is never offered as the link — a phone cannot reach it', () => {
  // docker0 is non-internal and sorts early, so "first non-internal IPv4"
  // produces a link that looks right and reaches nothing.
  for (const addr of w.lanAddresses()) {
    assert.notEqual(addr, '172.17.0.1', 'docker0 must be excluded');
    assert.equal(addr.startsWith('169.254.'), false, 'a DHCP-failed address is not a network');
    assert.equal(addr.startsWith('127.'), false);
  }
});

test('Wi-Fi and ethernet are offered before a VPN address', () => {
  const addrs = w.lanAddresses();
  const vpn = addrs.findIndex((a) => a.startsWith('100.'));
  const wifi = addrs.findIndex((a) => a.startsWith('10.') && !a.startsWith('100.'));
  if (vpn >= 0 && wifi >= 0) assert.ok(wifi < vpn, `${addrs.join(', ')}`);
});

test('the chosen link is one of the offered addresses', () => {
  const addrs = w.lanAddresses();
  const url = w.lanUrl(3861);
  if (!addrs.length) { assert.equal(url, ''); return; }
  assert.equal(url, `http://${addrs[0]}:3861`);
});

test('the page explains itself when the browser will not give it a microphone', () => {
  // Plain http on a LAN address is not a secure context, so getUserMedia is
  // refused and the record button does nothing. Silence there looks like a
  // broken app; the page must say what is wrong and where to open it.
  const page = w.callPage('http://10.0.0.5:3861/call/token');
  assert.match(page, /isSecureContext/, 'the page must check before asking for the mic');
  assert.match(page, /https/i);
  assert.match(page, /localhost/i, 'and must name the place that does work');
});

// ── the text endpoint (Alexa, through JARVIS) ──────────────────────────────

test('text in, spoken text out — no audio on the Alexa path', async () => {
  const { root, ctx } = context();
  const token = w.newToken();
  const handed = [];
  const logged = [];
  const call = new w.WebCall({
    settings: () => settings({ token, port: 38624 }),
    context: () => ctx,
    root: () => root,
    handOff: (objective, caller) => handed.push({ objective, caller }),
    transcribe: async () => { throw new Error('the Alexa path must never transcribe'); },
    synthesize: async () => { throw new Error('the Alexa path must never synthesize'); },
    record: (line) => logged.push(line)
  });
  await call.start();
  const ask = (text) => fetch(`http://127.0.0.1:38624/call/${token}/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text })
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
  try {
    const q = await ask('how are sales');
    assert.equal(q.status, 200);
    assert.match(q.json.say, /1\.5 million dollars/i);
    assert.equal(q.json.audio, undefined, 'Alexa speaks; sending a wav would be waste');
    assert.equal(handed.length, 0, 'a question is never work');

    const i = await ask('place the purchase order for product A');
    assert.equal(i.json.handedOff, true);
    assert.equal(handed.length, 1);
    assert.equal(handed[0].caller, 'Alexa', 'the audit must say where it came from');
    assert.match(i.json.say, /Understood: place the purchase order/i);
    assert.match(i.json.say, /approval/i);

    assert.ok(logged.some((l) => /through Alexa/.test(l)), 'the call log records the channel');
  } finally {
    call.stop();
  }
});

test('the text endpoint needs the token, and rejects a body that is not JSON', async () => {
  const token = w.newToken();
  const call = new w.WebCall({
    settings: () => settings({ token, port: 38625 }),
    context: anyContext, root: () => null, handOff: () => {},
    transcribe: async () => '', synthesize: async () => false
  });
  await call.start();
  try {
    const stranger = await fetch(`http://127.0.0.1:38625/call/${w.newToken()}/ask`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'how are sales' })
    });
    assert.equal(stranger.status, 404, 'the figures are not open to an unauthenticated caller');

    const junk = await fetch(`http://127.0.0.1:38625/call/${token}/ask`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: 'not json at all'
    });
    assert.equal(junk.status, 400);

    const empty = await fetch(`http://127.0.0.1:38625/call/${token}/ask`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({})
    });
    assert.equal(empty.status, 200);
    assert.match((await empty.json()).say, /again/i, 'silence asks for a repeat, it does not guess');
  } finally {
    call.stop();
  }
});
