'use strict';

/**
 * The voice loop's decision rules, exercised through the Python that actually
 * runs them. They decide when the microphone acts on what it heard, so the two
 * failures that matter are: ignoring the user because Whisper spelled the name
 * wrong, and acting on a conversation that was never addressed to it.
 *
 * Skipped (not failed) when the offline voice stack is not installed — the app
 * works without it, and so should the suite.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const { join } = require('node:path');

const VOICE = join(__dirname, '..', 'voice');
const PYTHON = join(VOICE, '.venv', 'bin', 'python');
const installed = existsSync(PYTHON) && existsSync(join(VOICE, 'aegis_voice.py'));

/** Run one expression against the module and return its printed value. */
function py(expression) {
  const code = `import json, aegis_voice as a; print(json.dumps(${expression}))`;
  return JSON.parse(execFileSync(PYTHON, ['-c', code], { cwd: VOICE, encoding: 'utf8' }).trim());
}

test('the wake phrase hands back the command that followed it', { skip: !installed }, () => {
  assert.equal(py(`a.matches_wake('Hey Aegis, how did sales perform this week?')`),
    'how did sales perform this week');
  assert.equal(py(`a.matches_wake('Aegis place the purchase order')`), 'place the purchase order');
});

test('a name Whisper spelled wrong still wakes it', { skip: !installed }, () => {
  // Real transcripts of "Hey Aegis" — the model has never been told the name.
  for (const heard of ['Hey, Agis what are sales', 'hey aegus what are sales', 'Hey Aegis. What are sales']) {
    assert.equal(py(`a.matches_wake(${JSON.stringify(heard)})`), 'what are sales', heard);
  }
});

test('speech that was not addressed to it is ignored', { skip: !installed }, () => {
  assert.equal(py(`a.matches_wake('how did sales perform this week')`), null);
  assert.equal(py(`a.matches_wake('I was telling Priya about the order')`), null);
});

test('the wake phrase alone is a wake with no command, not a miss', { skip: !installed }, () => {
  assert.equal(py(`a.matches_wake('hey aegis')`), '');          // '' means "yes?"
  assert.notEqual(py(`a.matches_wake('hey aegis')`), null);
});

test('the wake phrase is configurable', { skip: !installed }, () => {
  assert.equal(py(`a.matches_wake('okay computer, what are sales', 'okay computer')`), 'what are sales');
  assert.equal(py(`a.matches_wake('hey aegis, what are sales', 'okay computer')`), null);
});

test('stop words end the reply, ordinary words do not', { skip: !installed }, () => {
  for (const stop of ['stop', 'Stop!', 'ruko', 'wait wait', 'cancel that']) {
    assert.equal(py(`a.is_stop_request(${JSON.stringify(stop)})`), true, stop);
  }
  for (const keep of ['tell me more about the stock', 'what about the North region']) {
    assert.equal(py(`a.is_stop_request(${JSON.stringify(keep)})`), false, keep);
  }
});

test('silence and hallucinated filler are not commands', { skip: !installed }, () => {
  for (const noise of ['', 'you', 'Thank you.', 'um', 'ok']) {
    assert.equal(py(`a.is_noise(${JSON.stringify(noise)})`), true, noise);
  }
  assert.equal(py(`a.is_noise('what are sales this week')`), false);
});

// ── Hindi ──────────────────────────────────────────────────────────────────

test('Devanagari is Hindi, plain English is English', { skip: !installed }, () => {
  assert.equal(py(`a.detect_language('आज की बिक्री कितनी रही?')`), 'hi');
  assert.equal(py(`a.detect_language('How did sales perform this week?')`), 'en');
  assert.equal(py(`a.detect_language('')`), 'en');
});

test('spoken Hinglish in Latin script is heard as Hindi', { skip: !installed }, () => {
  for (const line of [
    'mujhe sales ka data batao abhi',
    'stock kitna bacha hai',
    'purchase order abhi karo kya'
  ]) {
    assert.equal(py(`a.detect_language(${JSON.stringify(line)})`), 'hi', line);
  }
});

test('one stray Hindi-looking word does not flip an English sentence', { skip: !installed }, () => {
  // "hai" appears inside plenty of English product names and transcripts; one
  // hint is not enough, or every English command would get a Hindi accent.
  assert.equal(py(`a.detect_language('The Shanghai supplier confirmed the order')`), 'en');
  assert.equal(py(`a.detect_language('Place the purchase order now')`), 'en');
});

test('a language with no voice installed falls back instead of failing', { skip: !installed }, () => {
  const fallback = py(`str(a.voice_for('fr', a.DEFAULT_PIPER))`);
  assert.match(fallback, /en_US-lessac-medium\.onnx$/);
  // Hindi IS installed, so it resolves to its own voice.
  assert.match(py(`str(a.voice_for('hi', a.DEFAULT_PIPER))`), /hi_IN-pratham-medium\.onnx$/);
});

// ── the names a recogniser actually produces ───────────────────────────────
// This set is why the microphone appeared completely dead: every one of these
// returned "not addressed to me", so the daemon ignored the user and said
// nothing about it. Silence is indistinguishable from a crash, which made it
// the hardest failure in the project to diagnose.

test('every word Whisper substitutes for the name still wakes it', { skip: !installed }, () => {
  const heard = {
    'Hey, Ages. What needs my attention?': 'what needs my attention',
    'Hey, Eagles. How are sales?': 'how are sales',
    'Hagis, how are sales': 'how are sales',
    'Hey, Egypt. How are sales?': 'how are sales',
    'Hey Regis, what is low on stock': 'what is low on stock',
    'Hey, Ajis. Sales?': 'sales',
    'Hey, Asia. How are sales?': 'how are sales',
    'Hey, Idris. How are sales?': 'how are sales',
    'Hey edges, how are sales': 'how are sales',
    'Hey, Agents. How are sales?': 'how are sales'
  };
  for (const [said, command] of Object.entries(heard)) {
    assert.equal(py(`a.matches_wake(${JSON.stringify(said)})`), command, said);
  }
});

test('a sentence with none of those words is still ignored', { skip: !installed }, () => {
  // The other half: widening the set must not turn ordinary talk into commands.
  for (const said of ['how are sales this week',
                      'I was telling Priya about the order',
                      'the weather is nice today',
                      'can you pass me the charger']) {
    assert.equal(py(`a.matches_wake(${JSON.stringify(said)})`), null, said);
  }
});

test('the wake word must be near the start, not anywhere in the sentence', { skip: !installed }, () => {
  // Otherwise "I was reading about the ages of the earth" becomes a command.
  assert.equal(py(`a.matches_wake('I was reading a long article about the ages of the earth')`), null);
});

test('a custom wake phrase still works, and keeps its own mishearings', { skip: !installed }, () => {
  assert.equal(py(`a.matches_wake('hey jarvis what are sales', 'hey jarvis')`), 'what are sales');
  assert.equal(py(`a.matches_wake('hey travis what are sales', 'hey jarvis')`), 'what are sales');
  assert.equal(py(`a.matches_wake('hey aegis what are sales', 'hey jarvis')`), null,
    'the other assistant name must not wake this one');
});

test('the daemon speaks only JSON on stdout', { skip: !installed }, () => {
  // The app parses stdout as an event stream; one bare line makes it log a
  // parse error, and a bare line was being printed on every follow-up listen.
  const { readFileSync } = require('node:fs');
  const source = readFileSync(join(VOICE, 'aegis_voice.py'), 'utf8');
  const daemon = source.slice(source.indexOf('def run_daemon'), source.indexOf('def main('));
  assert.equal(/\blog\(/.test(daemon), false,
    'run_daemon prints a human-readable line into a machine-readable stream');
});

test('--language is honoured rather than silently forced to English', { skip: !installed }, () => {
  // It was accepted on the command line and then ignored, so a Hindi command
  // was always transcribed as though it were English.
  const { readFileSync } = require('node:fs');
  const source = readFileSync(join(VOICE, 'aegis_voice.py'), 'utf8');
  const daemon = source.slice(source.indexOf('def run_daemon'), source.indexOf('def main('));
  assert.equal(/language='en'/.test(daemon), false, 'the daemon hardcodes English');
  assert.ok(/args\.language/.test(daemon), 'the daemon never reads the language it was given');
});
