/**
 * Local voice — the offline speech backend behind the talk button.
 *
 * Runs `voice/aegis_voice.py --daemon` (faster-whisper in, Piper out) as a child
 * process and relays its newline-delimited JSON events to the renderer. Nothing
 * here touches a cloud API or a key: this is what makes the talk button work for
 * a user with no OpenAI account, and it is why the button is no longer gated.
 *
 * The child owns the microphone and the speakers; this module owns only its
 * lifecycle. One daemon at a time — a second start is a no-op, because two
 * listeners would race for the same microphone.
 *
 * Runs in the Electron main process.
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export interface LocalVoiceEvent {
  event: string;
  text?: string;
  message?: string;
}

/** Largest JSON line we accept from the child, so a runaway write can't grow the buffer. */
const MAX_LINE_BYTES = 64 * 1024;

/**
 * How often the same repeated event may reach the window.
 *
 * The microphone daemon can, if its recorder fails, produce events far faster
 * than a UI can render them. One such loop froze the whole app: the main
 * process forwarded thousands of identical 'listening' events a second and the
 * renderer never got a frame in edgeways. The daemon no longer spins, and this
 * is the second line of defence — a flood from ANY future cause cannot lock the
 * window, because a repeat of the event already on screen is simply dropped.
 */
const REPEAT_EVENT_MS = 250;

/**
 * Where the running daemon records its process id.
 *
 * The microphone daemon holds the device and about 650 MB of speech model. If
 * the app crashes, or is killed, that process survives with nothing driving it
 * — and the next launch spawns another beside it. Four of them accumulated
 * during development, 2.3 GB between them, with one pegging two cores; the
 * machine became unresponsive and the symptom reported was "the app freezes
 * when I click the microphone".
 *
 * So exactly one may exist, enforced across app restarts rather than only
 * within one process's memory.
 */
const PID_FILE = '.daemon.pid';

export class LocalVoice {
  private child: ChildProcessByStdio<null, Readable, Readable> | null = null;
  private buf = '';
  private lastEvent = '';
  private lastEventAt = 0;
  private dropped = 0;

  constructor(
    /** The app root that holds `voice/` (app.getAppPath()). */
    private appRoot: () => string,
    private emit: (channel: string, payload: unknown) => void
  ) {}

  private paths(): { dir: string; python: string; script: string } {
    const dir = join(this.appRoot(), 'voice');
    return {
      dir,
      python: join(dir, '.venv', 'bin', process.platform === 'win32' ? 'python.exe' : 'python'),
      script: join(dir, 'aegis_voice.py')
    };
  }

  /** Is the offline stack installed? The renderer asks before offering the button. */
  available(): boolean {
    const p = this.paths();
    return existsSync(p.python) && existsSync(p.script);
  }

  running(): boolean {
    return this.child !== null;
  }

  /** @param wake when set, the daemon ignores speech that does not open with
   *  this phrase — the difference between a mic that is on and one that is
   *  listening TO YOU. */
  start(wake?: string, language?: string): { ok: boolean; error?: string } {
    if (this.child) return { ok: true };
    const p = this.paths();
    if (!this.available()) {
      return { ok: false, error: 'Offline voice is not installed. Run voice/setup once.' };
    }
    this.killOrphan();
    try {
      const args = [p.script, '--daemon'];
      if (wake && wake.trim()) args.push('--wake', wake.trim());
      // Anything but plain English switches the speech model; the daemon owns
      // that decision, we only pass what the operator chose.
      if (language && language !== 'en') args.push('--language', language);
      this.child = spawn(p.python, args, {
        cwd: p.dir,
        // Unbuffered, so an event reaches the UI as it happens rather than when
        // Python decides to flush.
        env: { ...process.env, PYTHONUNBUFFERED: '1' },
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      this.child = null;
      return { ok: false, error };
    }

    this.buf = '';
    this.writePid(this.child.pid);
    this.child.stdout.on('data', (chunk: Buffer) => this.onStdout(chunk));
    this.child.stderr.on('data', (chunk: Buffer) => {
      // Model downloads and ALSA chatter land here; keep it out of the UI but
      // visible to whoever is running the app from a terminal.
      console.error('[localVoice]', chunk.toString().trim().slice(0, 500));
    });
    this.child.on('exit', (code, signal) => {
      this.child = null;
      this.buf = '';
      this.emit('localVoice:event', { event: 'stopped', message: signal ? `signal ${signal}` : `exit ${code ?? 0}` });
    });
    this.child.on('error', (err) => {
      this.emit('localVoice:event', { event: 'error', message: err.message });
    });
    this.emit('localVoice:event', { event: 'starting' });
    return { ok: true };
  }

  /** Speak one line now, whether or not the talk button is on. Used by the
   *  briefing and by critical alerts, which must not depend on the user having
   *  opened a voice session. Fire and forget: a missing voice stack is a silent
   *  no-op, never an error in the caller's path. */
  say(text: string): void {
    const line = text.trim();
    if (!line || !this.available()) return;
    const p = this.paths();
    try {
      const child = spawn(p.python, [p.script, '--say', line], {
        cwd: p.dir,
        env: { ...process.env, PYTHONUNBUFFERED: '1' },
        stdio: ['ignore', 'ignore', 'pipe']
      });
      child.stderr.on('data', (c: Buffer) => console.error('[localVoice:say]', c.toString().trim().slice(0, 300)));
      child.on('error', (e) => console.error('[localVoice:say]', e.message));
    } catch (e) {
      console.error('[localVoice:say]', e instanceof Error ? e.message : e);
    }
  }

  /** Render one line to a wav file with the local voice, for the phone line to
   *  play. Returns false when the offline stack is missing, which the caller
   *  treats as "let the carrier read it instead" rather than as an error. */
  renderWav(text: string, outPath: string): Promise<boolean> {
    const line = text.trim();
    if (!line || !this.available()) return Promise.resolve(false);
    const p = this.paths();
    return new Promise((resolve) => {
      try {
        const child = spawn(p.python, [p.script, '--say', line, '--to-file', outPath], {
          cwd: p.dir,
          env: { ...process.env, PYTHONUNBUFFERED: '1' },
          stdio: ['ignore', 'ignore', 'pipe']
        });
        let stderr = '';
        child.stderr.on('data', (c: Buffer) => { stderr += c.toString(); });
        child.on('error', () => resolve(false));
        child.on('exit', (code) => {
          if (code !== 0 && stderr) console.error('[localVoice:render]', stderr.trim().slice(0, 300));
          resolve(code === 0);
        });
      } catch {
        resolve(false);
      }
    });
  }

  /** One-shot speech-to-text for a file someone else recorded — the call page
   *  uploads audio and asks for the words. Resolves to '' when the offline
   *  stack is missing or the recording held nothing, never rejects: a caller
   *  mid-sentence must get "say that again", not a crash. */
  transcribeFile(wavPath: string, whisperModel = 'small'): Promise<string> {
    if (!this.available()) return Promise.resolve('');
    const p = this.paths();
    return new Promise((resolve) => {
      try {
        const child = spawn(
          p.python,
          [p.script, '--transcribe', wavPath, '--whisper', whisperModel],
          { cwd: p.dir, env: { ...process.env, PYTHONUNBUFFERED: '1' }, stdio: ['ignore', 'pipe', 'pipe'] }
        );
        let out = '';
        let stderr = '';
        child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
        child.stderr.on('data', (c: Buffer) => { stderr += c.toString(); });
        child.on('error', () => resolve(''));
        child.on('exit', (code) => {
          if (code !== 0 && stderr) console.error('[localVoice:stt]', stderr.trim().slice(0, 300));
          // Whisper prints the words on the last non-empty line; model-load
          // chatter can precede them.
          const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          resolve(code === 0 ? (lines[lines.length - 1] ?? '') : '');
        });
      } catch {
        resolve('');
      }
    });
  }

  /**
   * Drop a repeat of the event that is already on screen.
   *
   * Only consecutive identical events are affected, so nothing a human would
   * notice is lost: 'heard', 'reply' and 'error' carry text and therefore
   * differ, and a real state change always differs from the state before it.
   */
  private shouldForward(payload: LocalVoiceEvent): boolean {
    const key = `${payload.event}|${(payload as { text?: string }).text ?? ''}`
      + `|${(payload as { message?: string }).message ?? ''}`;
    const now = Date.now();
    if (key === this.lastEvent && now - this.lastEventAt < REPEAT_EVENT_MS) {
      this.dropped++;
      // Said once per burst, not per event, or the log becomes the flood.
      if (this.dropped === 50) {
        console.error('[localVoice] the daemon is repeating itself rapidly — dropping duplicates');
      }
      return false;
    }
    if (this.dropped) {
      console.error(`[localVoice] dropped ${this.dropped} repeated '${this.lastEvent.split('|')[0]}' events`);
      this.dropped = 0;
    }
    this.lastEvent = key;
    this.lastEventAt = now;
    return true;
  }

  /** Where the pid of the running daemon is recorded. */
  private pidPath(): string {
    return join(this.paths().dir, PID_FILE);
  }

  private writePid(pid: number | undefined): void {
    if (!pid) return;
    try { writeFileSync(this.pidPath(), String(pid), 'utf8'); } catch { /* best-effort */ }
  }

  private clearPid(): void {
    try { unlinkSync(this.pidPath()); } catch { /* already gone */ }
  }

  /**
   * End a daemon left behind by a previous run.
   *
   * The pid alone is not enough to act on: process ids are reused, and killing
   * whatever happens to hold this number would be indefensible. So the command
   * line is read first and the process is only ended when it is unmistakably
   * our own microphone daemon.
   */
  private killOrphan(): void {
    let pid = 0;
    try { pid = Number(readFileSync(this.pidPath(), 'utf8').trim()); } catch { return; }
    if (!Number.isInteger(pid) || pid <= 1) { this.clearPid(); return; }
    let cmdline = '';
    try {
      cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
    } catch {
      this.clearPid();                       // the process is gone; so is the claim
      return;
    }
    if (!cmdline.includes('aegis_voice.py') || !cmdline.includes('--daemon')) {
      this.clearPid();                       // the number was reused by something else
      return;
    }
    try {
      process.kill(pid, 'SIGTERM');
      console.log(`[localVoice] ended an orphaned microphone daemon (pid ${pid}) before starting a new one`);
    } catch { /* it exited between the read and the signal */ }
    this.clearPid();
  }

  stop(): void {
    const child = this.child;
    this.lastEvent = '';
    this.dropped = 0;
    this.clearPid();
    if (!child) return;
    this.child = null;
    // The daemon holds an open microphone stream; SIGTERM lets it close that
    // before it goes, and the kill below is the backstop if it does not.
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
    setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, 2000);
    this.emit('localVoice:event', { event: 'stopped' });
  }

  private onStdout(chunk: Buffer): void {
    this.buf += chunk.toString();
    if (this.buf.length > MAX_LINE_BYTES) this.buf = this.buf.slice(-MAX_LINE_BYTES);
    let nl = this.buf.indexOf('\n');
    while (nl >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      nl = this.buf.indexOf('\n');
      if (!line) continue;
      try {
        const payload = JSON.parse(line) as LocalVoiceEvent;
        if (payload && typeof payload.event === 'string') {
          // Log the informative events so "stuck on listening" is diagnosable
          // from aegis.log, not only from the button's tooltip.
          if (payload.event !== 'listening' && payload.event !== 'transcribing') {
            console.log(`[localVoice] ${payload.event}${payload.text ? `: "${payload.text.slice(0, 160)}"` : ''}${payload.message ? `: ${payload.message.slice(0, 200)}` : ''}`);
          }
          if (this.shouldForward(payload)) this.emit('localVoice:event', payload);
        }
      } catch {
        console.error('[localVoice] non-JSON line:', line.slice(0, 200));
      }
    }
  }
}
