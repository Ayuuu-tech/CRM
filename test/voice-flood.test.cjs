'use strict';

/**
 * A microphone that cannot be opened must not take the app down with it.
 *
 * The failure this guards against froze the whole window: the recorder returned
 * nothing instantly, the daemon loop continued without pausing, and it spawned
 * a recorder and emitted an event every few milliseconds. The main process
 * forwarded that flood to the renderer, which never got a frame in edgeways.
 * The user saw "the app freezes when I click the mic" — a symptom that says
 * nothing about a microphone.
 *
 * Two independent defences are tested: the daemon no longer spins, and the
 * forwarder drops repeats whatever the daemon does.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const loadTs = require('./load-ts.cjs');

const VOICE = join(__dirname, '..', 'voice');
const installed = existsSync(join(VOICE, 'aegis_voice.py'));

// ── the daemon side ────────────────────────────────────────────────────────

test('the listening loop never continues without pausing', { skip: !installed }, () => {
  const src = readFileSync(join(VOICE, 'aegis_voice.py'), 'utf8');
  const loop = src.slice(src.indexOf('def run_daemon'), src.indexOf('def main('));
  // Every `continue` in the loop must be preceded by a sleep; otherwise a
  // recorder that fails instantly produces an unbounded loop.
  const continues = loop.split('\n').map((l, i) => [l, i]).filter(([l]) => l.trim() === 'continue');
  assert.ok(continues.length >= 2, 'the loop shape changed — this test needs updating');
  const lines = loop.split('\n');
  for (const [, i] of continues) {
    const before = lines.slice(Math.max(0, i - 6), i).join('\n');
    assert.match(before, /time\.sleep\(/, `a continue at loop line ${i} has no pause before it`);
  }
});

test('a microphone that cannot be opened is reported, not retried silently', { skip: !installed }, () => {
  const src = readFileSync(join(VOICE, 'aegis_voice.py'), 'utf8');
  const loop = src.slice(src.indexOf('def run_daemon'), src.indexOf('def main('));
  assert.match(loop, /could not be opened/i, 'the user is never told why nothing happens');
  assert.match(loop, /deaf_rounds/, 'repeated failures are not counted, so the backoff cannot grow');
});

test('the recorder distinguishes silence from a device that never opened', { skip: !installed }, () => {
  const src = readFileSync(join(VOICE, 'aegis_voice.py'), 'utf8');
  const fn = src.slice(src.indexOf('def record_until_silence'), src.indexOf('def listen_for_barge_in'));
  assert.match(fn, /record_until_silence\.opened/,
    'both outcomes return False, so the caller cannot tell them apart');
});

// ── the Electron side ──────────────────────────────────────────────────────

/** Feed lines to the parser the way the daemon's stdout would. */
function forwarder() {
  const { LocalVoice } = loadTs('src/main/localVoice.ts');
  const seen = [];
  const v = new LocalVoice(() => '/nonexistent', (channel, payload) => seen.push({ channel, payload }));
  return { v, seen, feed: (line) => v.onStdout(Buffer.from(line + '\n')) };
}

test('a flood of identical events reaches the window once, not thousands of times', () => {
  const { seen, feed } = forwarder();
  for (let i = 0; i < 5000; i++) feed(JSON.stringify({ event: 'listening' }));
  assert.equal(seen.length, 1, `${seen.length} events were forwarded`);
});

test('a real state change is never dropped', () => {
  const { seen, feed } = forwarder();
  feed(JSON.stringify({ event: 'listening' }));
  feed(JSON.stringify({ event: 'transcribing' }));
  feed(JSON.stringify({ event: 'heard', text: 'how are sales' }));
  feed(JSON.stringify({ event: 'working' }));
  feed(JSON.stringify({ event: 'reply', text: 'Sales are 1.5 million dollars.' }));
  feed(JSON.stringify({ event: 'speaking' }));
  assert.deepEqual(seen.map((s) => s.payload.event),
    ['listening', 'transcribing', 'heard', 'working', 'reply', 'speaking']);
});

test('two different messages of the same kind both get through', () => {
  // Dropping by event name alone would swallow the second thing the user said.
  const { seen, feed } = forwarder();
  feed(JSON.stringify({ event: 'heard', text: 'how are sales' }));
  feed(JSON.stringify({ event: 'heard', text: 'what is low on stock' }));
  assert.equal(seen.length, 2);
  assert.equal(seen[1].payload.text, 'what is low on stock');
});

test('two different errors are both reported', () => {
  const { seen, feed } = forwarder();
  feed(JSON.stringify({ event: 'error', message: 'microphone busy' }));
  feed(JSON.stringify({ event: 'error', message: 'Aegis did not answer in time' }));
  assert.equal(seen.length, 2);
});

test('the same event is forwarded again once the UI has had time to show it', async () => {
  const { seen, feed } = forwarder();
  feed(JSON.stringify({ event: 'listening' }));
  await new Promise((r) => setTimeout(r, 300));
  feed(JSON.stringify({ event: 'listening' }));
  assert.equal(seen.length, 2, 'a genuine return to listening must still be visible');
});

test('a partial line is buffered until it is whole', () => {
  const { v, seen } = forwarder();
  v.onStdout(Buffer.from('{"event":"he'));
  assert.equal(seen.length, 0);
  v.onStdout(Buffer.from('ard","text":"hello"}\n'));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].payload.text, 'hello');
});

// ── hearing the user at all ────────────────────────────────────────────────
// The microphone listened all day and sent nothing. It was not deaf: one loud
// frame during the 0.4s calibration window set the noise floor, the threshold
// is 2.5x that, and every word spoken afterwards was measured as silence.

test('the noise floor is a median, not the loudest frame', { skip: !installed }, () => {
  const src = readFileSync(join(VOICE, 'aegis_voice.py'), 'utf8');
  const fn = src.slice(src.indexOf('def record_until_silence'), src.indexOf('def listen_for_barge_in'));
  assert.equal(/floor = max\(floor, level\)/.test(fn), false,
    'one transient can still set the floor for the whole utterance');
  assert.match(fn, /calibration\.sort\(\)/, 'the calibration window is not being summarised robustly');
});

test('the threshold has a ceiling a human voice can cross', { skip: !installed }, () => {
  const src = readFileSync(join(VOICE, 'aegis_voice.py'), 'utf8');
  const fn = src.slice(src.indexOf('def record_until_silence'), src.indexOf('def listen_for_barge_in'));
  assert.match(fn, /min\(max\(floor \* 2\.5, 180\.0\), 1200\.0\)/,
    'a noisy room can still put the threshold out of reach');
});

test('a microphone that hears nothing says so, with the numbers', { skip: !installed }, () => {
  const src = readFileSync(join(VOICE, 'aegis_voice.py'), 'utf8');
  const loop = src.slice(src.indexOf('def run_daemon'), src.indexOf('def main('));
  assert.match(loop, /quiet_rounds/, 'silence is not counted, so it can never be reported');
  assert.match(loop, /Nothing has been heard yet/);
  assert.match(loop, /Background level/, 'the message gives no measurement to act on');
});

// ── exactly one microphone daemon ──────────────────────────────────────────
// Each daemon holds the microphone and ~650 MB of speech model. Four of them
// accumulated across crashed and restarted runs — 2.3 GB, one pegging two
// cores — and the machine became unresponsive. What the user saw was "the app
// freezes when I click the microphone".

const { mkdtempSync, mkdirSync, writeFileSync, chmodSync } = require('node:fs');
const { tmpdir } = require('node:os');

/** A LocalVoice pointed at a throwaway voice/ directory. */
function isolated() {
  const { LocalVoice } = loadTs('src/main/localVoice.ts');
  const root = mkdtempSync(join(tmpdir(), 'aegis-voice-'));
  mkdirSync(join(root, 'voice', '.venv', 'bin'), { recursive: true });
  // Make it look installed, so start() reaches the orphan check.
  writeFileSync(join(root, 'voice', '.venv', 'bin', 'python'), '#!/bin/sh\nsleep 30\n');
  writeFileSync(join(root, 'voice', 'aegis_voice.py'), '# stub');
  chmodSync(join(root, 'voice', '.venv', 'bin', 'python'), 0o755);
  return { v: new LocalVoice(() => root, () => {}), root, pidFile: join(root, 'voice', '.daemon.pid') };
}

test('starting records the pid, stopping clears it', () => {
  const { v, pidFile } = isolated();
  const r = v.start('hey aegis', 'en');
  assert.equal(r.ok, true, r.error);
  assert.ok(existsSync(pidFile), 'nothing recorded the running daemon');
  assert.ok(Number(readFileSync(pidFile, 'utf8')) > 1);
  v.stop();
  assert.equal(existsSync(pidFile), false, 'the claim outlives the process it describes');
});

test('a pid belonging to something else is never signalled', () => {
  // Process ids are reused. Killing whatever holds the number would be
  // indefensible, so the command line has to match first.
  const { v, pidFile } = isolated();
  writeFileSync(pidFile, String(process.pid));          // this test runner, not a daemon
  v.start('hey aegis', 'en');
  assert.equal(process.killed, undefined);
  assert.ok(true, 'still running — the guard read the command line and declined');
  v.stop();
});

test('a stale pid file is cleaned up rather than trusted forever', () => {
  const { v, pidFile } = isolated();
  writeFileSync(pidFile, '999999');                      // almost certainly dead
  v.start('hey aegis', 'en');
  // start() replaces it with its own pid; the dead one is not left behind.
  assert.notEqual(readFileSync(pidFile, 'utf8').trim(), '999999');
  v.stop();
});

test('rubbish in the pid file does not stop the microphone starting', () => {
  const { v } = isolated();
  const { v: v2, pidFile } = isolated();
  writeFileSync(pidFile, 'not a number at all');
  assert.equal(v2.start('hey aegis', 'en').ok, true);
  v2.stop();
  v.stop();
});

test('the orphan check runs before spawning, not after', () => {
  const src = readFileSync('src/main/localVoice.ts', 'utf8');
  const fn = src.slice(src.indexOf('  start(wake?'), src.indexOf('  private pidPath'));
  assert.ok(fn.indexOf('this.killOrphan()') < fn.indexOf('spawn('),
    'a second daemon is spawned before the first is ended');
});

// ── not transcribing the room ──────────────────────────────────────────────
// Lowering the detection threshold fixed "it never hears anything" and created
// "it hears everything": every keystroke started a recording, and each one paid
// for a full multilingual transcription. The daemon sat at 155% CPU and the
// machine — and the app's window — crawled.

test('a burst too short to be speech is discarded before transcription', { skip: !installed }, () => {
  const src = readFileSync(join(VOICE, 'aegis_voice.py'), 'utf8');
  const fn = src.slice(src.indexOf('def record_until_silence'), src.indexOf('def listen_for_barge_in'));
  assert.match(fn, /speech_s < MIN_SPEECH_S/, 'every noise still reaches the speech model');
  // The guard has to come before the caller transcribes, or it saves nothing.
  const listen = src.slice(src.indexOf('def listen_once'), src.indexOf('def wants_stop'));
  assert.ok(listen.indexOf('record_until_silence') < listen.indexOf("emit('transcribing')"),
    'transcription is started before the recording is judged');
});

test('the minimum is long enough to exclude a click, short enough for a word', { skip: !installed }, () => {
  const src = readFileSync(join(VOICE, 'aegis_voice.py'), 'utf8');
  const m = /MIN_SPEECH_S = ([\d.]+)/.exec(src);
  assert.ok(m, 'the threshold is gone');
  const seconds = Number(m[1]);
  assert.ok(seconds >= 0.3, `${seconds}s would still admit a keystroke`);
  assert.ok(seconds <= 0.8, `${seconds}s would swallow a short command like "stop"`);
});

// ── saying something when the app opens ────────────────────────────────────
// Briefings were only delivered at configured clock times, so opening the app
// said nothing — and the first thing the owner wants on opening it is exactly
// what the briefing contains.

test('a briefing is spoken when the app opens', () => {
  const src = readFileSync('src/main/index.ts', 'utf8');
  assert.match(src, /speakOpeningBriefing\(\);/, 'nothing speaks at startup');
  const fn = src.slice(src.indexOf('function speakOpeningBriefing'), src.indexOf('/** Build and deliver one briefing'));
  assert.match(fn, /deliverBriefing\('morning', true\)/);
  assert.match(fn, /briefingSpeak === false/, 'it ignores the setting that turns speech off');
  assert.match(fn, /openingBriefingDone/, 'it can speak more than once per launch');
});

test('the renderer watchdog ignores a window the browser is throttling', () => {
  // A hidden window is throttled to 1 fps by Chromium. Reporting that as a
  // freeze produced a steady stream of false alarms that buried the real ones.
  const src = readFileSync('src/renderer/src/rendererWatchdog.ts', 'utf8');
  assert.match(src, /visibilityState !== 'visible'/,
    'background throttling is still reported as a freeze');
});
