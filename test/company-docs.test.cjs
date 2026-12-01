'use strict';

/**
 * Keeping the company's prose in the knowledge index. The costly mistakes here
 * are re-chunking everything on every poll (the floor stutters), and indexing
 * generated files so a question gets yesterday's computed figures instead of
 * today's exact ones. Both are tested.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const loadTs = require('./load-ts.cjs');

const d = loadTs('src/main/companyDocs.ts');

function company(files = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aegis-docs-'));
  const dir = join(root, 'company');
  mkdirSync(join(dir, 'campaigns'), { recursive: true });
  const defaults = {
    'profile.md': '# Orion\n\nApproval policy: anything over $50,000 needs the CEO.',
    'decisions.md': '# CEO decision log\n\n- Approved PO-2032.',
    'notifications.md': '# Team notifications\n\n- Logistics told about PO-2032.',
    'REPORT.md': '# Executive report\n\nRevenue $1,494,000.',
    'sales_weekly.csv': 'week_start,revenue_usd\n2026-09-14,1494000',
    'campaigns/north-push.md': '# SmartHub North Push\n\nBudget $60,000.'
  };
  for (const [rel, text] of Object.entries({ ...defaults, ...files })) {
    writeFileSync(join(dir, rel), text, 'utf8');
  }
  return dir;
}

/** Record what the index was asked to do. */
function recorder() {
  const ingested = [];
  const removed = [];
  return {
    calls: { ingested, removed },
    deps: {
      ingestFile: (path, opts) => ingested.push({ path, ...opts }),
      removeByTitle: (title) => removed.push(title)
    }
  };
}

// ── what gets indexed ──────────────────────────────────────────────────────

test('prose is indexed; the CRM rows are not', () => {
  const docs = d.listDocuments(company()).map((f) => f.rel);
  assert.ok(docs.includes('profile.md'));
  assert.ok(docs.includes('decisions.md'));
  assert.ok(docs.includes('campaigns/north-push.md'));
  assert.equal(docs.includes('sales_weekly.csv'), false, 'figures are answered from the report, exactly');
});

test('generated files are left out — they would answer with stale arithmetic', () => {
  const docs = d.listDocuments(company()).map((f) => f.rel);
  assert.equal(docs.includes('REPORT.md'), false);
  assert.equal(docs.includes('mail_log.md'), false);
});

test('an empty file carries nothing and is skipped', () => {
  const dir = company({ 'empty.md': '' });
  assert.equal(d.listDocuments(dir).some((f) => f.rel === 'empty.md'), false);
});

test('hidden files and unknown folders are ignored', () => {
  const dir = company();
  writeFileSync(join(dir, '.kg-state.json'), '{}');
  mkdirSync(join(dir, 'inbox_mail'), { recursive: true });
  writeFileSync(join(dir, 'inbox_mail', 'a-message.md'), '# A customer email');
  const docs = d.listDocuments(dir).map((f) => f.rel);
  assert.equal(docs.some((r) => r.startsWith('.')), false);
  assert.equal(docs.includes('inbox_mail/a-message.md'), false, 'mail is its own pipeline');
});

// ── only what changed ──────────────────────────────────────────────────────

test('the first sync indexes everything, the second indexes nothing', () => {
  const dir = company();
  const first = recorder();
  const a = d.syncCompanyDocs(dir, first.deps);
  assert.ok(a.ingested.length >= 4, a.ingested.join(', '));

  const second = recorder();
  const b = d.syncCompanyDocs(dir, second.deps);
  assert.deepEqual(b.ingested, [], 'a poll must not re-chunk an unchanged folder');
  assert.equal(b.skipped, a.ingested.length);
});

test('an edited document is re-indexed, its neighbours are not', () => {
  const dir = company();
  d.syncCompanyDocs(dir, recorder().deps);

  const edited = join(dir, 'profile.md');
  writeFileSync(edited, '# Orion\n\nApproval policy: anything over $25,000 needs the CEO.');
  const later = new Date(Date.now() + 5000);
  utimesSync(edited, later, later);

  const run = recorder();
  const result = d.syncCompanyDocs(dir, run.deps);
  assert.deepEqual(result.ingested, ['profile.md']);
  assert.equal(run.calls.ingested.length, 1);
});

test('a deleted document is dropped from the index', () => {
  const dir = company();
  d.syncCompanyDocs(dir, recorder().deps);
  rmSync(join(dir, 'campaigns', 'north-push.md'));

  const run = recorder();
  const result = d.syncCompanyDocs(dir, run.deps);
  assert.deepEqual(result.removed, ['campaigns/north-push.md']);
  assert.deepEqual(run.calls.removed, ['campaigns · north push']);
});

test('a document that fails to index does not stop the rest, and is retried', () => {
  const dir = company();
  const failing = {
    ingestFile: (path) => { if (path.endsWith('profile.md')) throw new Error('index is busy'); },
    removeByTitle: () => {}
  };
  const first = d.syncCompanyDocs(dir, failing);
  assert.equal(first.ingested.includes('profile.md'), false);
  assert.ok(first.ingested.length >= 3, 'the others still went in');

  const run = recorder();
  const second = d.syncCompanyDocs(dir, run.deps);
  assert.deepEqual(second.ingested, ['profile.md'], 'the failure is retried, not forgotten');
});

// ── how a passage is labelled ──────────────────────────────────────────────

test('every document is tagged as the company, subfolders keep their own tag', () => {
  assert.deepEqual(d.tagsFor('profile.md'), ['company']);
  assert.deepEqual(d.tagsFor('campaigns/north-push.md'), ['company', 'campaigns']);
});

test('titles read like something a person would say', () => {
  assert.equal(d.titleFor('profile.md'), 'profile');
  assert.equal(d.titleFor('campaigns/north-push.md'), 'campaigns · north push');
  assert.equal(d.titleFor('policies/refund_policy.txt'), 'policies · refund policy');
});

// ── the edges ──────────────────────────────────────────────────────────────

test('a folder that does not exist syncs to nothing, quietly', () => {
  const result = d.syncCompanyDocs('/tmp/definitely-not-here-aegis', recorder().deps);
  assert.deepEqual(result, { ingested: [], removed: [], skipped: 0 });
});

test('a corrupt state file costs one re-index, not a crash', () => {
  const dir = company();
  d.syncCompanyDocs(dir, recorder().deps);
  writeFileSync(join(dir, '.kg-state.json'), '{not json');
  const run = recorder();
  const result = d.syncCompanyDocs(dir, run.deps);
  assert.ok(result.ingested.length >= 4, 'it starts over rather than giving up');
});
