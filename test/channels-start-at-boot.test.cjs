'use strict';

/**
 * Every channel must be started when the app OPENS, not only when its settings
 * are saved.
 *
 * This has now been the same bug three times — telephony, the call page, and
 * Telegram — and it is invisible in every other test: the code is correct, the
 * settings are correct, the channel simply never starts, and the app looks
 * broken in exactly the way that is hardest to diagnose ("kuch reply nahi aa
 * raha"). The source comment at the telephony call site documents the first
 * occurrence; this test is what stops the fourth.
 *
 * It reads src/main/index.ts as text rather than running Electron: the thing
 * being asserted is a wiring fact, and a wiring fact is checkable without a
 * window.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');

const SOURCE = readFileSync('src/main/index.ts', 'utf8');

/** Every channel that has to survive a cold start. */
const CHANNELS = ['reconcileMail', 'reconcileTelephony', 'reconcileWebCall', 'reconcileTelegram',
                  'reconcileLocalVoice'];

/**
 * The block that runs when a hive is opened — where the channels belong.
 * Anchored on the mail call, which has been in the right place from the start.
 */
function bootBlock() {
  const start = SOURCE.indexOf('  reconcileMail();');
  assert.notEqual(start, -1, 'the boot path no longer calls reconcileMail — this test needs a new anchor');
  // Up to the watcher interval, which closes that startup sequence.
  const end = SOURCE.indexOf('setInterval(runWatchers', start);
  assert.notEqual(end, -1, 'the boot path no longer starts the watchers — this test needs a new anchor');
  return SOURCE.slice(start, end);
}

test('every channel is started in the boot path', () => {
  const boot = bootBlock();
  for (const fn of CHANNELS) {
    assert.ok(boot.includes(`${fn}();`),
      `${fn}() is not called when the app opens, so a channel that is already `
      + 'switched on in config will sit there doing nothing');
  }
});

test('every channel is also re-started when its settings change', () => {
  // The other half: a channel switched on in the UI must come up without a
  // restart.
  for (const fn of CHANNELS) {
    assert.ok(SOURCE.includes(`onConfigWritten(() => ${fn}())`) || SOURCE.match(new RegExp(`${fn}\\(\\);`, 'g')).length >= 2,
      `${fn}() is only called once — switching it on in settings would not start it`);
  }
});

test('no channel is started only from inside an unrelated IPC handler', () => {
  // How the Telegram bug actually happened: the boot call was patched into the
  // webCall:enable handler, which nothing calls at startup. The channel was
  // configured, enabled, and never started.
  const handlerStarts = [...SOURCE.matchAll(/ipcMain\.handle\('([^']+)'/g)];
  for (const fn of CHANNELS) {
    const channel = fn.replace('reconcile', '').toLowerCase();
    for (const m of handlerStarts) {
      const name = m[1];
      const body = SOURCE.slice(m.index, SOURCE.indexOf('});', m.index));
      if (!body.includes(`${fn}();`)) continue;
      // A handler may reconcile its OWN channel; it may not be the only place
      // another channel is started from.
      assert.ok(name.toLowerCase().startsWith(channel) || name.toLowerCase().includes(channel),
        `${fn}() is called from the '${name}' handler, which is not its own — `
        + 'that is how this channel silently never started');
    }
  }
});

test('the channels are declared before the boot path uses them', () => {
  // Function declarations hoist, so this is about the module-level objects the
  // reconcilers close over: if one is constructed after the boot sequence runs,
  // the call throws at startup instead of starting the channel.
  const boot = SOURCE.indexOf('  reconcileMail();');
  for (const [decl, fn] of [['const telegram = new TelegramBot', 'reconcileTelegram'],
                            ['const webCall = new WebCall', 'reconcileWebCall'],
                            ['const localVoice = new LocalVoice', 'reconcileLocalVoice']]) {
    const at = SOURCE.indexOf(decl);
    assert.notEqual(at, -1, `${decl} not found — did it get renamed?`);
    assert.ok(at < boot, `${fn}() runs at boot before ${decl} exists`);
  }
});

// ── the microphone specifically ────────────────────────────────────────────

test('turning the microphone on is remembered, and turning it off is too', () => {
  // The failure this prevents: the user switches voice on, the app restarts,
  // and the microphone is silently off while they believe it is listening —
  // which is indistinguishable from the feature being broken.
  const start = SOURCE.slice(SOURCE.indexOf("ipcMain.handle('localVoice:start'"),
                             SOURCE.indexOf("ipcMain.handle('localVoice:stop'"));
  assert.match(start, /writeConfig\(\{ voiceListening: true \}\)/,
    'starting the microphone does not record that it is on');

  const stop = SOURCE.slice(SOURCE.indexOf("ipcMain.handle('localVoice:stop'"));
  assert.match(stop.slice(0, 300), /writeConfig\(\{ voiceListening: false \}\)/,
    'stopping the microphone does not record that it is off');
});

test('a microphone that failed to start is not remembered as on', () => {
  // Otherwise every future boot retries something that cannot work, and logs
  // an error each time.
  const start = SOURCE.slice(SOURCE.indexOf("ipcMain.handle('localVoice:start'"),
                             SOURCE.indexOf("ipcMain.handle('localVoice:stop'"));
  // The write must sit inside the success branch, not run unconditionally.
  const okBranch = start.slice(start.indexOf('if (r.ok)'));
  assert.ok(start.includes('if (r.ok)'), 'the start handler does not check whether it started');
  assert.match(okBranch.slice(0, 400), /voiceListening: true/,
    'the start handler records success unconditionally');
  assert.equal(/voiceListening: true/.test(start.slice(0, start.indexOf('if (r.ok)'))), false,
    'it is recorded before the result is known');
});

test('restoring the microphone checks the stack is installed first', () => {
  const fn = SOURCE.slice(SOURCE.indexOf('function reconcileLocalVoice'),
                          SOURCE.indexOf("ipcMain.handle('localVoice:start'"));
  assert.match(fn, /voiceListening !== true/, 'it restores even when it was switched off');
  assert.match(fn, /localVoice\.available\(\)/,
    'it would try to spawn a Python that is not installed');
});

test('the microphone is not restarted by an unrelated settings change', () => {
  // It is a device the user is holding open, not a server: restarting it when
  // some other setting is saved would cut them off mid-sentence.
  const fn = SOURCE.slice(SOURCE.indexOf('function reconcileLocalVoice'),
                          SOURCE.indexOf("ipcMain.handle('localVoice:start'"));
  assert.match(fn, /voiceStartedWith === want/,
    'it restarts the microphone whenever any config is written');
  assert.match(fn, /localVoice\.running\(\)/);
});

test('switching the microphone off in settings actually stops it', () => {
  const fn = SOURCE.slice(SOURCE.indexOf('function reconcileLocalVoice'),
                          SOURCE.indexOf("ipcMain.handle('localVoice:start'"));
  const offBranch = fn.slice(fn.indexOf('voiceListening !== true'));
  assert.match(offBranch.slice(0, 220), /localVoice\.stop\(\)/,
    'turning it off leaves the microphone running');
});
