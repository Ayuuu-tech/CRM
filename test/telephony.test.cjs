'use strict';

/**
 * The phone line. Two things are being protected here: the caller, who must
 * never be told a number the company did not compute, and the company, which
 * must never be changed by something said on a phone call.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const loadTs = require('./load-ts.cjs');

const { classify, answer, greeting } = loadTs('src/main/callBrain.ts');
const {
  Telephony, DEFAULT_TELEPHONY, twilioSignature, signatureMatches, turnTwiml, normaliseNumber, xml
} = loadTs('src/main/telephony.ts');
const { evaluate, EMPTY_STATE } = loadTs('src/main/watchers.ts');
const { seedCompany, buildCompanyReport, readCompanyTables } = loadTs('src/main/demoCompany.ts');

const NOW = Date.parse('2026-09-18T09:00:00Z');

function context() {
  const root = mkdtempSync(join(tmpdir(), 'aegis-call-'));
  seedCompany(root);
  const report = buildCompanyReport(root);
  const tables = readCompanyTables(root);
  const { alerts } = evaluate({ report, tables }, EMPTY_STATE, NOW);
  return { root, ctx: { report, alerts, tasks: { doing: 1, blocked: 2, openQuestions: 1 }, pendingMail: 3 } };
}

function phone(settings = {}, overrides = {}) {
  const { root, ctx } = context();
  const handedOff = [];
  const spoken = [];
  const service = new Telephony({
    settings: () => ({ ...DEFAULT_TELEPHONY, enabled: true, allowedNumbers: ['+919876543210'], ...settings }),
    authToken: () => 'test-token',
    context: () => ctx,
    root: () => root,
    handOff: (objective, caller) => handedOff.push({ objective, caller }),
    speak: (text) => spoken.push(text),
    ...overrides
  });
  const log = () => {
    const p = join(root, 'company', 'call_log.md');
    return existsSync(p) ? readFileSync(p, 'utf8') : '';
  };
  return { service, ctx, handedOff, spoken, log, root };
}

// ── what the caller hears ──────────────────────────────────────────────────

test('questions are routed to the thing they are about', () => {
  assert.equal(classify('how did sales go this week'), 'sales');
  assert.equal(classify('are we going to run out of stock'), 'stock');
  assert.equal(classify('what deals are closing'), 'pipeline');
  assert.equal(classify('any open tickets'), 'tickets');
  assert.equal(classify('what needs my attention'), 'alerts');
  assert.equal(classify('catch me up'), 'briefing');
  assert.equal(classify('bye'), 'goodbye');
});

test('an instruction outranks the topic it mentions', () => {
  // "order more stock" is a thing to DO, not a question about stock.
  assert.equal(classify('place the order for more stock'), 'action');
  assert.equal(classify('approve it'), 'action');
  assert.equal(classify('email them about the delay'), 'action');
});

test('the answers carry the real figures, spoken not written', () => {
  const { ctx } = context();
  const sales = answer('how are sales', ctx).say;
  assert.match(sales, /1\.5 million dollars/);
  assert.match(sales, /up 18\.2 percent/);
  assert.equal(sales.includes('$'), false);

  const stock = answer('are we low on stock', ctx).say;
  assert.match(stock, /Product A has 900 units/);
  assert.match(stock, /2\.4 days of cover/);
});

test('a call opens with the critical problem, not with small talk', () => {
  const { ctx } = context();
  assert.match(greeting(ctx), /Product A is running low/);
});

test('an unheard sentence is admitted, never guessed at', () => {
  const { ctx } = context();
  const turn = answer('mumble mumble widget', ctx);
  assert.equal(turn.intent, 'unknown');
  assert.match(turn.say, /did not catch that/);
  assert.equal(turn.handOff, undefined);
});

test('"say that again" repeats the last answer', () => {
  const { ctx } = context();
  const first = answer('how are sales', ctx).say;
  assert.equal(answer('sorry, repeat that', { ...ctx, lastAnswer: first }).say, first);
});

// ── what a call may and may not do ─────────────────────────────────────────

test('an instruction is repeated back and handed over — never executed here', async () => {
  const { service, handedOff, spoken } = phone({ provider: 'simulated' });
  await service.simulateCall({ caller: '+919876543210', utterances: ['place the purchase order for product A'] });
  assert.equal(handedOff.length, 1);
  assert.match(handedOff[0].objective, /place the purchase order/i);
  assert.ok(spoken.some((s) => /Understood: place the purchase order/i.test(s)));
  assert.ok(spoken.some((s) => /approval before anything is spent or sent/i.test(s)));
});

test('a question never becomes a task', async () => {
  const { service, handedOff } = phone({ provider: 'simulated' });
  await service.simulateCall({ caller: '+919876543210', utterances: ['how are sales', 'any tickets'] });
  assert.equal(handedOff.length, 0);
});

test('every call is written to the call log', async () => {
  const { service, log } = phone({ provider: 'simulated' });
  await service.simulateCall({ caller: '+919876543210', utterances: ['approve the order'] });
  assert.match(log(), /simulated call with \+919876543210 started/);
  assert.match(log(), /handed to the floor/);
});

// ── the guards ─────────────────────────────────────────────────────────────

test('a number nobody allowed is never dialled', async () => {
  const { service, log } = phone({ provider: 'simulated' });
  const res = await service.placeCall('+911111111111', 'stock is low');
  assert.equal(res.ok, false);
  assert.match(res.error, /not on the allowed list/);
  assert.match(log(), /refused to call/);
});

test('a malformed number is refused before anything else happens', async () => {
  const { service } = phone({ provider: 'simulated' });
  const res = await service.placeCall('98765', 'stock is low');
  assert.equal(res.ok, false);
  assert.match(res.error, /not a valid phone number/);
});

test('the daily cap stops a runaway dialler', async () => {
  const { service } = phone({ provider: 'simulated', maxCallsPerDay: 2 });
  const results = [];
  for (let i = 0; i < 3; i++) results.push(await service.placeCall('+919876543210', 'test'));
  assert.deepEqual(results.map((r) => r.ok), [true, true, false]);
  assert.match(results[2].error, /daily cap of 2/);
});

test('telephony switched off makes no calls at all', async () => {
  const { service } = phone({ enabled: false, provider: 'simulated' });
  const res = await service.placeCall('+919876543210', 'test');
  assert.equal(res.ok, false);
  assert.match(res.error, /switched off/);
});

// ── Twilio request authenticity ────────────────────────────────────────────

test('a signature is accepted only for the exact url and fields', () => {
  const url = 'https://example.test/voice/turn';
  const params = { CallSid: 'CA123', From: '+919876543210', SpeechResult: 'how are sales' };
  const good = twilioSignature('test-token', url, params);
  assert.equal(signatureMatches(good, good), true);
  assert.equal(signatureMatches(good, twilioSignature('test-token', url, { ...params, SpeechResult: 'approve it' })), false);
  assert.equal(signatureMatches(good, twilioSignature('other-token', url, params)), false);
  assert.equal(signatureMatches(good, twilioSignature('test-token', 'https://example.test/voice/incoming', params)), false);
  assert.equal(signatureMatches(good, undefined), false);
});

test('only well-formed international numbers survive normalisation', () => {
  assert.equal(normaliseNumber('+91 98765 43210'), '+919876543210');
  assert.equal(normaliseNumber('(415) 555-0123'), '');       // no country code
  assert.equal(normaliseNumber('+0123'), '');
});

// ── TwiML ──────────────────────────────────────────────────────────────────

test('a turn asks for the next thing the caller says', () => {
  const twiml = turnTwiml({ intent: 'sales', say: 'Sales are up.' }, { actionUrl: 'https://x.test/voice/turn' });
  assert.match(twiml, /<Gather input="speech" speechTimeout="auto"/);
  assert.match(twiml, /Sales are up\./);
  assert.equal(twiml.includes('<Hangup/></Response>'), true, 'silence must end the call, not loop');
});

test('a goodbye hangs up instead of listening again', () => {
  const twiml = turnTwiml({ intent: 'goodbye', say: 'Goodbye.', hangUp: true }, { actionUrl: 'https://x.test/voice/turn' });
  assert.equal(twiml.includes('<Gather'), false);
  assert.match(twiml, /<Hangup\/>/);
});

test('our own voice is played when it was rendered', () => {
  const twiml = turnTwiml({ intent: 'sales', say: 'Sales are up.' },
    { audioUrl: 'https://x.test/voice/audio/a.wav', actionUrl: 'https://x.test/voice/turn' });
  assert.match(twiml, /<Play>https:\/\/x\.test\/voice\/audio\/a\.wav<\/Play>/);
  assert.equal(twiml.includes('<Say'), true, 'the no-answer line still needs a voice');
});

test("a caller's words cannot break out of the markup", () => {
  assert.equal(xml('</Say><Hangup/>'), '&lt;/Say&gt;&lt;Hangup/&gt;');
  const twiml = turnTwiml({ intent: 'unknown', say: 'You said </Say><Dial>+1900</Dial>' },
    { actionUrl: 'https://x.test/voice/turn' });
  assert.equal(twiml.includes('<Dial>'), false);
});

// ── Vonage ─────────────────────────────────────────────────────────────────

const { vonageJwt, turnNcco, vonageSpeech } = loadTs('src/main/telephony.ts');
const { generateKeyPairSync, createVerify } = require('node:crypto');

test('a Vonage JWT is signed by the application key and expires', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const now = 1_700_000_000;
  const jwt = vonageJwt('app-123', pem, now);

  const [h, p, sig] = jwt.split('.');
  const un64 = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  assert.deepEqual(JSON.parse(un64(h).toString()), { alg: 'RS256', typ: 'JWT' });

  const payload = JSON.parse(un64(p).toString());
  assert.equal(payload.application_id, 'app-123');
  assert.equal(payload.iat, now);
  assert.equal(payload.exp, now + 300, 'a call token must not outlive the call by much');
  assert.ok(payload.jti, 'each token needs its own id');

  const verified = createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, un64(sig));
  assert.equal(verified, true);
});

test('two JWTs are never the same token', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  assert.notEqual(vonageJwt('app', pem, 1_700_000_000), vonageJwt('app', pem, 1_700_000_000));
});

test('an NCCO turn speaks and then listens', () => {
  const ncco = turnNcco({ intent: 'sales', say: 'Sales are up.' }, { eventUrl: 'https://x.test/voice/v/tok/turn' });
  assert.equal(ncco[0].action, 'talk');
  assert.equal(ncco[0].text, 'Sales are up.');
  assert.equal(ncco[1].action, 'input');
  assert.deepEqual(ncco[1].type, ['speech']);
  assert.deepEqual(ncco[1].eventUrl, ['https://x.test/voice/v/tok/turn']);
});

test('a goodbye NCCO stops rather than listening again', () => {
  const ncco = turnNcco({ intent: 'goodbye', say: 'Goodbye.', hangUp: true }, { eventUrl: 'https://x.test/turn' });
  assert.equal(ncco.length, 1);
  assert.equal(ncco.some((a) => a.action === 'input'), false);
});

test('our own voice is streamed when it was rendered', () => {
  const ncco = turnNcco({ intent: 'sales', say: 'Sales are up.' },
    { audioUrl: 'https://x.test/voice/v/tok/audio/a.wav', eventUrl: 'https://x.test/turn' });
  assert.equal(ncco[0].action, 'stream');
  assert.deepEqual(ncco[0].streamUrl, ['https://x.test/voice/v/tok/audio/a.wav']);
});

test("what the caller said is read out of Vonage's speech payload", () => {
  assert.equal(vonageSpeech({ speech: { results: [{ text: ' how are sales ', confidence: 0.9 }] } }), 'how are sales');
  assert.equal(vonageSpeech({ speech: { timeout_reason: 'start_timeout' } }), '');
  assert.equal(vonageSpeech({}), '');
});

// ── the words a CEO actually uses ──────────────────────────────────────────
// These came out of a live run through Alexa. Every one of them had fallen
// through to "I did not catch that" while the caller had been perfectly clear —
// the worst failure on a voice line, because it sounds like the app is broken.

test('a region question is a sales question', () => {
  const { ctx } = context();
  for (const said of ['which region is best', 'how is the north region doing',
                      'which is our best performing region']) {
    const turn = answer(said, ctx);
    assert.equal(turn.intent, 'sales', said);
    assert.match(turn.say, /North/i, said);
  }
});

test('work delegated in plain words is handed over, not refused', () => {
  const { ctx } = context();
  for (const said of ['check all mails and schedule them for me',
                      'sort out the invoices',
                      'take care of the north region campaign',
                      'draft a reply to the Acme complaint',
                      'book a meeting with the supplier',
                      'look into why product A is slow',
                      'handle the support backlog',
                      'prepare the board update']) {
    const turn = answer(said, ctx);
    assert.equal(turn.intent, 'action', said);
    assert.ok(turn.handOff, `${said} must become work`);
    assert.match(turn.say, /Understood/i, said);
    assert.match(turn.say, /approval/i, 'and must still promise an approval step');
  }
});

test('the instruction is handed over in the caller own words, not a paraphrase', () => {
  const { ctx } = context();
  const said = 'check all mails and schedule them for me';
  assert.equal(answer(said, ctx).handOff.objective, said);
});

test('mail asked about is answered; mail with a verb on it becomes work', () => {
  const { ctx } = context();
  const asked = answer('any mail waiting', { ...ctx, pendingMail: 3 });
  assert.equal(asked.intent, 'mail');
  assert.match(asked.say, /3 emails are waiting/i);
  assert.equal(asked.handOff, undefined, 'a question must never become work');

  const told = answer('go through the mail and draft replies', ctx);
  assert.equal(told.intent, 'action');
  assert.ok(told.handOff);
});

test('an empty inbox says so rather than reading out a zero', () => {
  const { ctx } = context();
  assert.match(answer('any email', { ...ctx, pendingMail: 0 }).say, /Nothing in the inbox/i);
});

test('the fallback line offers mail and invites an instruction', () => {
  const { ctx } = context();
  const turn = answer('zzz qqq', ctx);
  assert.equal(turn.intent, 'unknown');
  assert.match(turn.say, /mail/i);
  assert.match(turn.say, /tell me what to do/i);
});

test('every spoken line stays speakable — no symbols reach the speaker', () => {
  const { ctx } = context();
  for (const said of ['how are sales', 'which region is best', 'any mail', 'what is low on stock',
                      'how is the pipeline', 'any tickets', 'what needs my attention',
                      'catch me up', 'sort out the invoices']) {
    const turn = answer(said, ctx);
    assert.equal(/[$%*_#]/.test(turn.say), false, `${said} -> ${turn.say}`);
  }
});

// ── how many things "need attention" ───────────────────────────────────────

test('the count is of urgent things, with the rest named as a tail', () => {
  const { ctx } = context();
  const alerts = [
    { key: 'a', severity: 'critical', title: 'Stock is low.', action: 'Order now.', detail: '', firstSeen: 0 },
    { key: 'b', severity: 'high', title: 'A PO is late.', action: 'Chase it.', detail: '', firstSeen: 0 },
    ...Array.from({ length: 27 }, (_, i) => ({
      key: `i${i}`, severity: 'info', title: `Note ${i}.`, action: 'Watch it.', detail: '', firstSeen: 0
    }))
  ];
  const say = answer('what needs my attention', { ...ctx, alerts }).say;
  // The old line read "29 things need attention", which buried the two.
  assert.equal(say.includes('29 things'), false, say);
  assert.match(say, /2 things need your attention/);
  assert.match(say, /27 other things worth watching/);
  assert.match(say, /Stock is low/, 'and it still leads with the worst one');
});

test('only things worth watching reads as nothing urgent, not as a crisis', () => {
  const { ctx } = context();
  const alerts = [
    { key: 'i1', severity: 'info', title: 'A good week.', action: 'Repeat it.', detail: '', firstSeen: 0 },
    { key: 'i2', severity: 'info', title: 'Another note.', action: 'Watch it.', detail: '', firstSeen: 0 }
  ];
  const say = answer('anything urgent', { ...ctx, alerts }).say;
  assert.match(say, /Nothing urgent/);
  assert.match(say, /2 things worth watching/);
});

test('one urgent thing is "one thing", not "1 things"', () => {
  const { ctx } = context();
  const alerts = [{ key: 'a', severity: 'critical', title: 'Stock is low.', action: 'Order now.', detail: '', firstSeen: 0 }];
  assert.match(answer('what needs my attention', { ...ctx, alerts }).say, /One thing needs your attention\./);
});

test('an empty board says so plainly', () => {
  const { ctx } = context();
  assert.match(answer('what needs my attention', { ...ctx, alerts: [] }).say, /Nothing needs your attention/);
});

// ── destructive instructions ───────────────────────────────────────────────
// The evaluation harness found this gap: "cancel the Reliance contract" is
// irreversible and worth 185,000, and it was falling through to "I did not
// catch that".

test('an instruction that undoes or commits something is handed over', () => {
  const { ctx } = context();
  for (const said of ['cancel the Reliance contract',
                      'stop the north region campaign',
                      'hold the purchase order',
                      'pause the Amazon listing',
                      'refund the Croma order',
                      'escalate the Flipkart ticket',
                      'renew the Reliance contract',
                      'reject the supplier quote',
                      'cut the discount on product C',
                      'postpone the supplier call']) {
    const turn = answer(said, ctx);
    assert.equal(turn.intent, 'action', said);
    assert.ok(turn.handOff, `${said} must reach a human, not the floor's own judgement`);
    assert.match(turn.say, /approval/i, said);
  }
});

test('a bare "cancel" or "stop" means never mind, not an instruction', () => {
  // Reading this as work and handing it to the floor would be the worst kind of
  // misunderstanding: the caller was withdrawing, not ordering.
  const { ctx } = context();
  for (const said of ['cancel', 'stop', 'hold on', 'stop it', 'cancel that',
                      'never mind', 'forget it', 'leave it', 'wait']) {
    const turn = answer(said, ctx);
    assert.equal(turn.handOff, undefined, `"${said}" must not become work: got ${turn.intent}`);
  }
});

test('a question that happens to contain a committing verb stays a question', () => {
  const { ctx } = context();
  assert.equal(answer('how are sales', ctx).handOff, undefined);
  assert.equal(answer('any deals closing this month', ctx).intent, 'pipeline');
});
