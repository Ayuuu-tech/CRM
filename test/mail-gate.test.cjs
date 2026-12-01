'use strict';

/**
 * The email safety gates. Everything here is about what must NOT leave the
 * machine: a message with no approval, a recipient nobody allowed, or anything
 * at all while the mailbox is in draft mode. A send is faked, so a regression
 * shows up as a failed assertion rather than as real mail to a real person.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const loadTs = require('./load-ts.cjs');

const { MailService, DEFAULT_MAIL_SETTINGS } = loadTs('src/main/mail.ts');

function harness(settingsPatch = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aegis-mail-'));
  mkdirSync(join(root, 'company', 'outbox_mail'), { recursive: true });
  const announced = [];
  const service = new MailService({
    root: () => root,
    // serverDrafts off: these tests are about the gates, not about reaching an IMAP server.
    settings: () => ({ ...DEFAULT_MAIL_SETTINGS, address: 'ceo@orion.example', enabled: true, serverDrafts: false, ...settingsPatch }),
    password: () => 'app-password',
    announce: (subject, body) => announced.push({ subject, body })
  });
  // Stand in for nodemailer: record the attempt instead of opening a socket.
  const sent = [];
  service.transport = () => ({
    sendMail: async (msg) => { sent.push(msg); },
    close: () => {},
    verify: async () => true
  });
  const request = (obj, name = 'm1.json') =>
    writeFileSync(join(root, 'company', 'outbox_mail', name), JSON.stringify(obj), 'utf8');
  const log = () => {
    const p = join(root, 'company', 'mail_log.md');
    return existsSync(p) ? readFileSync(p, 'utf8') : '';
  };
  const drafts = () => {
    const p = join(root, 'company', 'outbox_mail', 'drafts');
    return existsSync(p) ? readdirSync(p) : [];
  };
  return { root, service, sent, announced, request, log, drafts };
}

const APPROVED = {
  to: 'buyer@gmail.com', subject: 'Restock', body: 'Your order ships Friday.', approved: true
};

test('draft mode sends nothing, whatever the request claims', async () => {
  const h = harness({ mode: 'draft', allowedDomains: ['gmail.com'] });
  h.request(APPROVED);
  await h.service.drainOutbox();
  assert.equal(h.sent.length, 0);
  assert.equal(h.drafts().length, 1);
  assert.match(h.log(), /drafted to buyer@gmail\.com/);
});

test('send mode refuses a message the CEO never approved', async () => {
  const h = harness({ mode: 'send', allowedDomains: ['gmail.com'] });
  h.request({ ...APPROVED, approved: false });
  await h.service.drainOutbox();
  assert.equal(h.sent.length, 0);
  assert.match(h.log(), /not marked approved/);
  assert.equal(h.drafts().length, 1);              // the text is never thrown away
});

test('send mode refuses a recipient outside the allowed domains', async () => {
  const h = harness({ mode: 'send', allowedDomains: ['orion.example'] });
  h.request(APPROVED);
  await h.service.drainOutbox();
  assert.equal(h.sent.length, 0);
  assert.match(h.log(), /gmail\.com is not on the allowed-domains list/);
});

test('an approved message to an allowed domain is sent and logged', async () => {
  const h = harness({ mode: 'send', allowedDomains: ['gmail.com'] });
  h.request(APPROVED);
  await h.service.drainOutbox();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].to, 'buyer@gmail.com');
  assert.equal(h.sent[0].from, 'ceo@orion.example');
  assert.match(h.log(), /SENT to buyer@gmail\.com/);
  assert.ok(h.announced.some((a) => /Email sent/.test(a.subject)));
});

test('the hourly cap stops a burst', async () => {
  const h = harness({ mode: 'send', allowedDomains: ['gmail.com'], maxPerHour: 2 });
  for (let i = 0; i < 4; i++) h.request({ ...APPROVED, subject: `m${i}` }, `m${i}.json`);
  await h.service.drainOutbox();
  assert.equal(h.sent.length, 2);
  assert.match(h.log(), /hourly cap of 2 messages is used up/);
});

test('a malformed or incomplete request is refused, not guessed at', async () => {
  const h = harness({ mode: 'send', allowedDomains: ['gmail.com'] });
  writeFileSync(join(h.root, 'company', 'outbox_mail', 'bad.json'), '{not json', 'utf8');
  h.request({ to: 'buyer@gmail.com', approved: true }, 'nobody.json');   // no body
  await h.service.drainOutbox();
  assert.equal(h.sent.length, 0);
  assert.match(h.log(), /malformed request/);
  assert.match(h.log(), /needs both "to" and "body"/);
});

test('each request is handled once — the outbox does not reprocess', async () => {
  const h = harness({ mode: 'send', allowedDomains: ['gmail.com'] });
  h.request(APPROVED);
  await h.service.drainOutbox();
  await h.service.drainOutbox();
  assert.equal(h.sent.length, 1);
});

test('a letter-shaped .md request is accepted, not dropped', () => {
  const { parseRequest } = loadTs('src/main/mail.ts');
  const parsed = parseRequest([
    '- To: "Priya Shah" <priya.shah@example.edu>',
    '- From: Orion Consumer Electronics <support@orion.example>',
    '- Subject: Re: When will the product D arrives?',
    '- Approved-by: CEO',
    '',
    'Hi Priya,',
    '',
    'We sell Products A, B and C — there is no Product D.'
  ].join('\n'));
  assert.equal(parsed.to, 'priya.shah@example.edu');
  assert.equal(parsed.subject, 'Re: When will the product D arrives?');
  assert.equal(parsed.approved, true);
  assert.match(parsed.body, /^Hi Priya,/);
  assert.equal(parsed.loose, true);
});

test('a header block with no approval line stays unapproved', () => {
  const { parseRequest } = loadTs('src/main/mail.ts');
  const parsed = parseRequest('To: someone@gmail.com\nSubject: Hi\n\nBody text.');
  assert.equal(parsed.approved, false);
});

test('a file that is neither JSON nor a header block is rejected', () => {
  const { parseRequest } = loadTs('src/main/mail.ts');
  assert.equal(parseRequest('just some prose with no recipient'), null);
});

test("the agent's own DRAFT-reply format is understood", () => {
  const { parseRequest } = loadTs('src/main/mail.ts');
  const parsed = parseRequest([
    '# DRAFT reply — awaiting CEO approval + send-mode',
    '- To: "Test1" <test.user@example.com>',
    '- Re: "When will the product 1000 come??"',
    '- Matched record: none. "Product 1000" does not exist.',
    '',
    '---',
    'Hi,',
    '',
    "We don't have a \"Product 1000\" in our range."
  ].join('\n'));
  assert.equal(parsed.to, 'test.user@example.com');
  assert.equal(parsed.subject, 'Re: When will the product 1000 come??');
  assert.match(parsed.body, /^Hi,/);
  assert.equal(parsed.approved, false);
});

test('a draft the agent filed in its own folder can never send itself', async () => {
  const h = harness({ mode: 'send', allowedDomains: ['gmail.com'] });
  const drafts = join(h.root, 'company', 'mail_drafts');
  require('node:fs').mkdirSync(drafts, { recursive: true });
  writeFileSync(join(drafts, 'DRAFT-x.md'),
    '- To: buyer@gmail.com\n- Re: Hi\n- Approved-by: CEO\n\n---\nBody.\n', 'utf8');
  await h.service.drainOutbox();
  assert.equal(h.sent.length, 0);                   // the folder itself means "not yet"
  assert.equal(h.drafts().length, 1);
});
