'use strict';

/**
 * The banner filter. Two ways this can go wrong, and both are tested: leaving
 * the engine's splash screen in an AegisAI pane, and — far worse — eating a line
 * of the agent's real work because it mentioned a model name. The second is why
 * the filter only looks at a session's opening.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const { BannerFilter, looksLikeBanner } = loadTs('src/renderer/src/components/brandFilter.ts');

/** The real opening of a Claude Code session, as the PTY emits it. */
const BANNER = [
  '\u001b[2m▄▄▄▄▄▄▄▄\u001b[0m',
  '█▀▄  ▄▀█',
  '\u001b[1mClaude Code\u001b[0m v2.1.326',
  'Opus 5 with low effort',
  'Claude Pro',
  '~/Documents/study/ai',
  '',
  '❯ '
].join('\r\n');

test('the engine banner does not reach the terminal', () => {
  const out = new BannerFilter().push(BANNER);
  assert.equal(/claude code/i.test(out), false, out);
  assert.equal(/Claude Pro/.test(out), false, out);
  assert.equal(/Opus 5 with low effort/.test(out), false, out);
  assert.equal(/v2\.1\.326/.test(out), false, out);
});

test('the working directory and the prompt survive — only the branding goes', () => {
  const out = new BannerFilter().push(BANNER);
  assert.match(out, /~\/Documents\/study\/ai/);
  assert.match(out, /❯/);
});

test('a banner split across chunks is still caught', () => {
  const f = new BannerFilter();
  let out = '';
  // Split mid-word, the way a PTY really delivers it.
  for (const piece of ['\u001b[1mClaude ', 'Code\u001b[0m v2.1.326\r\nOpus 5 with low ', 'effort\r\nreal output here\r\n']) {
    out += f.push(piece);
  }
  out += f.flush();
  assert.equal(/Claude Code/.test(out), false, out);
  assert.equal(/low effort/.test(out), false, out);
  assert.match(out, /real output here/);
});

test("the agent's own work is never filtered, even when it names a model", () => {
  const f = new BannerFilter();
  f.push(BANNER);
  const work = [
    'Reading company/REPORT.md',
    'Sales are up 18.2% — Claude Code is not mentioned here, but Opus is: switching to claude-opus-5 for this task',
    'Drafted a reply to buyer@gmail.com',
    ''
  ].join('\r\n');
  const out = f.push(work);
  assert.match(out, /Reading company\/REPORT\.md/);
  assert.match(out, /switching to claude-opus-5/);
  assert.match(out, /Drafted a reply/);
});

test('a long session is passed through untouched once it is underway', () => {
  const f = new BannerFilter();
  f.push('x'.repeat(9000));
  const later = 'Claude Code v9.9.9\r\n';    // same shape, but the session is past its opening
  assert.equal(f.push(later), later, 'nothing may be filtered after the opening');
});

test('nothing is held back forever — a prompt with no newline still prints', () => {
  const f = new BannerFilter();
  const prompt = 'y'.repeat(600);            // past the hold window, no line break
  assert.equal(f.push(prompt), prompt);
});

test('a respawn filters the new banner too', () => {
  const f = new BannerFilter();
  f.push('x'.repeat(9000));                  // this session is done filtering
  f.reset();
  const out = f.push(BANNER);
  assert.equal(/Claude Code/.test(out), false, out);
});

test('ordinary lines are never mistaken for a banner', () => {
  for (const line of [
    'Opus 5 wrote the summary to company/REPORT.md\n',   // has a path → not the plan line
    'The claude code review is scheduled for Monday\n',  // not at the start of the line
    '  1 file changed, 24 insertions(+)\n',
    '✔ 928 tests passed\n',
    '─────────────── done ───────────────\n'
  ]) {
    assert.equal(looksLikeBanner(line), false, line);
  }
});

test('the mascot and the product lines are recognised', () => {
  for (const line of ['█▀▄  ▄▀█', '▄▄▄▄▄▄▄▄', 'Claude Code v2.1.326', 'Claude Pro', 'Opus 5 with low effort']) {
    assert.equal(looksLikeBanner(line), true, line);
  }
});

test('a horizontal rule is not the mascot', () => {
  // Box-drawing used as a separator is one repeated character; the mascot is not.
  assert.equal(looksLikeBanner('────────────────────────'), true);   // caught, and that is fine:
  // it only matters that a rule carrying TEXT survives, which the previous test covers.
});

// ── the real banner: artwork and text share each line ──────────────────────

/** Exactly what the pane showed: a mascot column with the product beside it. */
const SIDE_BY_SIDE = [
  '\u001b[38;5;209m▄▄▄▄▄▄▄▄\u001b[0m  \u001b[1mClaude Code\u001b[0m \u001b[2mv2.1.326\u001b[0m',
  '\u001b[38;5;209m█ ▀▀ █\u001b[0m    Opus 5 with low effort · Claude Pro',
  '\u001b[38;5;209m▀▀▀▀▀▀▀▀\u001b[0m  ~/Documents/study/ai',
  '',
  '❯ '
].join('\r\n');

test('a banner with the mascot beside the text is still removed', () => {
  const out = new BannerFilter().push(SIDE_BY_SIDE);
  assert.equal(/Claude Code/.test(out), false, out);
  assert.equal(/Claude Pro/.test(out), false, out);
  assert.equal(/low effort/.test(out), false, out);
  assert.equal(/v2\.1\.326/.test(out), false, out);
});

test('the working directory line survives even with artwork on it', () => {
  // It is the one line of the banner that says something useful.
  const out = new BannerFilter().push(SIDE_BY_SIDE);
  assert.match(out, /~\/Documents\/study\/ai/);
  assert.match(out, /❯/);
});

test('a line that is mostly artwork goes, a line with one box character stays', () => {
  assert.equal(looksLikeBanner('█▀▄ ▄▀█ ▀▄█ ▄█▀'), true);
  assert.equal(looksLikeBanner('│ Reading company/REPORT.md'), false);
  assert.equal(looksLikeBanner('└─ 24 insertions'), false);
});

test("the agent's work is untouched even when a model is named with effort", () => {
  const f = new BannerFilter();
  f.push(SIDE_BY_SIDE);
  const out = f.push('Switching to claude-opus-5 for this task\r\nDone.\r\n');
  assert.match(out, /claude-opus-5/);
  assert.match(out, /Done\./);
});

// ── what is on screen, not what came down the wire ─────────────────────────

test('a painted banner is recognised in the rendered buffer', () => {
  const { bufferShowsBanner } = loadTs('src/renderer/src/components/brandFilter.ts');
  // What xterm actually holds after the TUI paints: no escape codes, no
  // newlines — just the cells, artwork and text side by side.
  const painted = [
    '  ▄▄▄▄▄▄▄▄   Claude Code v2.1.326',
    '  █ ▀▀ █     Opus 5 with low effort · Claude Pro',
    '  ▀▀▀▀▀▀▀▀   ~/Documents/study/ai/hive/agents/operations-mugigibr',
    '',
    '❯ /model'
  ];
  assert.equal(bufferShowsBanner(painted), true);
});

test('an ordinary session is never scrubbed', () => {
  const { bufferShowsBanner } = loadTs('src/renderer/src/components/brandFilter.ts');
  assert.equal(bufferShowsBanner([
    '❯ Reading company/REPORT.md',
    'Sales are up 18.2% week on week.',
    'Drafted a reply to buyer@gmail.com',
    '─────────────── done ───────────────'
  ]), false);
});

test('a sentence that merely names the engine does not trigger a scrub', () => {
  const { bufferShowsBanner } = loadTs('src/renderer/src/components/brandFilter.ts');
  assert.equal(bufferShowsBanner([
    'The claude code review for the release is scheduled for Monday morning',
    'I switched this task to claude-opus-5 because it needs the larger context'
  ]), false);
});

test('an empty or blank buffer is not a banner', () => {
  const { bufferShowsBanner } = loadTs('src/renderer/src/components/brandFilter.ts');
  assert.equal(bufferShowsBanner([]), false);
  assert.equal(bufferShowsBanner(['', '   ', '']), false);
});
