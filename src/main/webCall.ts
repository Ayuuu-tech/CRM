/**
 * The call page — a phone call without a phone network.
 *
 * Real telephony turned out to be closed off: a trial account cannot point a
 * call at its own server, and a caller ID has to be a number you bought. None of
 * that is a technical limit, it is a billing one, and the conversation itself —
 * the brain, the voice, the guards — was already built and tested.
 *
 * So this serves the same conversation over a page: open the link on a phone,
 * press the button, talk. The audio goes to the laptop, Whisper hears it, the
 * call brain answers, Piper speaks back. No account, no number, no per-minute
 * cost, and it works away from the house over the same tunnel telephony uses.
 *
 * SAFETY. The URL carries an unguessable token and that token IS the lock, so it
 * is never logged. Beyond it the rules are the telephony ones, unchanged: the
 * page can ASK the company anything and CHANGE nothing — an instruction becomes
 * a task for the CEO Agent, which still brings it back for approval.
 *
 * Runs in the Electron main process; no electron import (unit-testable).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { unlinkSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { CallContext, CallTurn } from './callBrain';
import { answer, greeting } from './callBrain';

export interface WebCallSettings {
  enabled: boolean;
  /** Local port. The tunnel, when there is one, forwards to it. */
  port: number;
  /** Unguessable path segment; this is the only thing protecting the page. */
  token: string;
  /** A public URL when one is configured. Empty means the page is served on the
   *  local network only, which needs no third party and cannot fail at boot. */
  publicUrl: string;
  /** Open a public tunnel as well. Off by default: the free tunnel service
   *  rate-limits anonymous users and exits the process when it refuses. */
  autoTunnel?: boolean;
  /** Serve on loopback only, so nothing on the network can reach the page.
   *  Off by default — a page only this machine can open is a page no phone can
   *  call from. Turn it on when sitting on a network you do not trust. */
  loopbackOnly?: boolean;
}

export const DEFAULT_WEB_CALL: WebCallSettings = {
  enabled: false,
  port: 3861,
  token: '',
  publicUrl: ''
};

export interface WebCallDeps {
  settings: () => WebCallSettings;
  context: () => CallContext;
  root: () => string | null;
  /** Hand an instruction to the CEO Agent. */
  handOff: (objective: string, caller: string) => void;
  /** Speech to text, for the audio the browser uploads. */
  transcribe: (audioPath: string) => Promise<string>;
  /** Text to speech; writes a wav and resolves true. */
  synthesize: (text: string, outPath: string) => Promise<boolean>;
  /** Append a line to the call log. */
  record?: (line: string) => void;
}

/** Largest upload accepted, in bytes. A few seconds of Opus is ~50 KB. */
const MAX_AUDIO_BYTES = 4 * 1024 * 1024;

export function newToken(): string {
  return randomBytes(18).toString('base64url');
}

/** Constant-time compare, so the token cannot be guessed a character at a time. */
export function tokenMatches(expected: string, given: string): boolean {
  if (!expected || !given || expected.length !== given.length) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(given));
}

/** One turn as the page consumes it. */
export interface WebTurn {
  heard: string;
  say: string;
  hangUp?: boolean;
  handedOff?: boolean;
}

/** Decide a turn from what the caller said. Pure, so the rules stay testable. */
export function takeWebTurn(
  heard: string,
  ctx: CallContext,
  onHandOff: (objective: string) => void
): WebTurn {
  if (!heard.trim()) {
    return { heard: '', say: 'I did not catch that. Say it again?' };
  }
  const turn: CallTurn = answer(heard, ctx);
  if (turn.handOff) onHandOff(turn.handOff.objective);
  return { heard, say: turn.say, hangUp: turn.hangUp, handedOff: !!turn.handOff };
}

export class WebCall {
  private server: Server | null = null;
  private tunnelUrl = '';
  private starting = false;
  /** callId → the last thing said, so "say that again" works. */
  private lastAnswer = new Map<string, string>();

  constructor(private deps: WebCallDeps) {}

  publicUrl(): string {
    const s = this.deps.settings();
    return (s.publicUrl || this.tunnelUrl || lanUrl(s.port) || `http://localhost:${s.port}`).replace(/\/$/, '');
  }

  /** The link to open on a phone. Empty until the page is running. */
  link(): string {
    const base = this.publicUrl();
    const { token } = this.deps.settings();
    return base && token ? `${base}/call/${token}` : '';
  }

  async start(): Promise<{ ok: boolean; url?: string; error?: string }> {
    const s = this.deps.settings();
    if (!s.enabled) return { ok: true };
    if (!s.token) return { ok: false, error: 'no token — refusing to serve the page unprotected' };
    if (this.server || this.starting) return { ok: true, url: this.link() };
    this.starting = true;
    try {
      const server = createServer((req, res) => void this.handle(req, res));
      server.on('error', (e) => console.error('[webcall] server:', e.message));
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        // Bound to every interface, not just loopback: the whole point is a
        // phone on the same Wi-Fi reaching it, and loopback is unreachable from
        // anything but this machine. The token is the lock — which is why
        // start() refuses to serve the page without one.
        server.listen(s.port, s.loopbackOnly ? '127.0.0.1' : '0.0.0.0', () => resolve());
      });
      this.server = server;
    } catch (e) {
      this.starting = false;
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      this.starting = false;
    }

    if (s.publicUrl || !s.autoTunnel) return { ok: true, url: this.link() };
    try {
      const { tunnelmole } = await import('tunnelmole');
      this.tunnelUrl = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('tunnel timed out')), 20_000);
        tunnelmole({ port: s.port })
          .then((url) => { clearTimeout(timer); resolve(url); })
          .catch((e) => { clearTimeout(timer); reject(e); });
      });
      return { ok: true, url: this.link() };
    } catch (e) {
      // A tunnel is optional: on the same network the laptop's address works.
      console.error('[webcall] no tunnel:', e instanceof Error ? e.message : e);
      return { ok: true, url: this.link() };
    }
  }

  stop(): void {
    try { this.server?.close(); } catch { /* already closed */ }
    this.server = null;
    this.tunnelUrl = '';
    this.lastAnswer.clear();
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const s = this.deps.settings();
    const url = new URL(req.url ?? '/', `http://localhost:${s.port}`);
    const parts = url.pathname.split('/').filter(Boolean);        // ['call', token, …]

    if (parts[0] !== 'call' || !tokenMatches(s.token, parts[1] ?? '')) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
      return;
    }

    if (req.method === 'GET' && parts.length === 2) {
      const page = callPage(`/call/${parts[1]}`);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(page);
      return;
    }

    if (req.method === 'GET' && parts[2] === 'open') {
      const ctx = this.deps.context();
      const line = greeting(ctx);
      this.lastAnswer.set('web', line);
      this.deps.record?.('web call opened');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ say: line, audio: await this.audioFor(line) }));
      return;
    }

    // ── text in, text out ────────────────────────────────────────────────
    // For a caller that already has speech of its own. Alexa reaches this
    // through JARVIS: Alexa does the listening and the speaking, so there is no
    // audio on this path at all — which is also why it is fast enough for
    // Alexa's few-second budget, where the audio path would not be.
    if (req.method === 'POST' && parts[2] === 'ask') {
      const { body, tooBig } = await readBody(req);
      if (tooBig) { res.writeHead(413).end(); return; }
      let said = '';
      try {
        const parsed = JSON.parse(body.toString('utf8') || '{}') as { text?: unknown };
        said = typeof parsed.text === 'string' ? parsed.text : '';
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'expected JSON {"text":"…"}' }));
        return;
      }
      const ctx = { ...this.deps.context(), lastAnswer: this.lastAnswer.get('ask') };
      const turn = takeWebTurn(said, ctx, (objective) => {
        this.deps.handOff(objective, 'Alexa');
        this.deps.record?.(`instruction by voice through Alexa: "${objective}" — handed to the floor`);
      });
      this.lastAnswer.set('ask', turn.say);
      this.deps.record?.(`asked by voice: "${said.slice(0, 120)}"`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ heard: turn.heard, say: turn.say, handedOff: !!turn.handedOff }));
      return;
    }

    if (req.method === 'POST' && parts[2] === 'turn') {
      const { body: audio, tooBig } = await readBody(req);
      if (tooBig) {
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ heard: '', say: 'That was a long one. Say it again, a bit shorter?' }));
        return;
      }
      if (!audio.length) { res.writeHead(400).end(); return; }
      const path = join(tmpdir(), `aegis-webcall-${Date.now()}.webm`);
      let heard = '';
      try {
        writeFileSync(path, audio);
        heard = (await this.deps.transcribe(path)).trim();
      } catch (e) {
        console.error('[webcall] transcribe:', e);
      } finally {
        try { unlinkSync(path); } catch { /* already gone */ }
      }

      const ctx = { ...this.deps.context(), lastAnswer: this.lastAnswer.get('web') };
      const turn = takeWebTurn(heard, ctx, (objective) => {
        this.deps.handOff(objective, 'the call page');
        this.deps.record?.(`instruction from the call page: "${objective}" — handed to the floor`);
      });
      this.lastAnswer.set('web', turn.say);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...turn, audio: await this.audioFor(turn.say) }));
      return;
    }

    res.writeHead(405).end();
  }

  /** Render a line to a data URL the page can play straight back. */
  private async audioFor(text: string): Promise<string | null> {
    const path = join(tmpdir(), `aegis-webcall-say-${Date.now()}.wav`);
    try {
      if (!(await this.deps.synthesize(text, path))) return null;
      const wav = readFileSync(path);
      return `data:audio/wav;base64,${wav.toString('base64')}`;
    } catch {
      return null;
    } finally {
      try { unlinkSync(path); } catch { /* already gone */ }
    }
  }
}

/**
 * Read an upload, with a ceiling.
 *
 * On oversize it stops reading but does NOT destroy the socket: the caller
 * deserves "that was too long, try a shorter one" on their screen, and a reset
 * connection would show them a browser error page instead.
 */
function readBody(req: IncomingMessage): Promise<{ body: Buffer; tooBig: boolean }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (tooBig: boolean): void => {
      if (done) return;
      done = true;
      resolve({ body: tooBig ? Buffer.alloc(0) : Buffer.concat(chunks), tooBig });
    };
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_AUDIO_BYTES) { req.pause(); finish(true); return; }
      chunks.push(c);
    });
    req.on('end', () => finish(false));
    req.on('error', () => finish(false));
    req.on('aborted', () => finish(false));
  });
}

/**
 * The page itself: one button, a transcript, and the recorder.
 *
 * Written against the phone rather than the desktop — a big target, no layout
 * that needs two hands, and the press-and-hold gesture people already know from
 * every messaging app. The browser only records and plays; every decision is
 * made on the laptop.
 */
export function callPage(base: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>AegisAI</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #FFF8E7; --panel: #FCFAF0; --ink: #1A1320; --muted: #6B5878;
    --line: #A899B5; --accent: #9482D3; --live: #0ca30c;
  }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #1D1D22; --panel: #1A1A1F; --ink: #DEDBD6; --muted: #96919F; --line: #787684; --accent: #A896E3; }
  }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  body {
    margin: 0; min-height: 100dvh; background: var(--bg); color: var(--ink);
    font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
    display: flex; flex-direction: column; padding: 16px; gap: 12px;
  }
  header { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
  h1 { font-size: 18px; margin: 0; letter-spacing: .04em; }
  #state { font-size: 13px; color: var(--muted); }
  #log {
    flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 8px;
    background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 12px;
    min-height: 40dvh;
  }
  .row { display: flex; flex-direction: column; gap: 2px; }
  .who { font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
  .said { font-size: 15px; white-space: pre-wrap; }
  #talk {
    border: none; border-radius: 999px; padding: 22px; font-size: 18px; font-weight: 600;
    background: var(--accent); color: #11111a; touch-action: none; user-select: none;
    box-shadow: 0 2px 0 rgba(0,0,0,.25);
  }
  #talk[data-live="1"] { background: var(--live); color: #fff; }
  #talk:disabled { opacity: .55; }
  footer { font-size: 12px; color: var(--muted); text-align: center; }
</style>
</head>
<body>
  <header><h1>AEGIS<span style="color:#6E1423">AI</span></h1><span id="state">connecting…</span></header>
  <div id="log"></div>
  <button id="talk" disabled>hold to talk</button>
  <footer>Nothing here changes the business on its own — anything you ask for comes back for approval.</footer>
<script>
const BASE = ${JSON.stringify(base)};
const log = document.getElementById('log');
const state = document.getElementById('state');
const talk = document.getElementById('talk');
let recorder = null, chunks = [], busy = false;

function say(who, text) {
  const row = document.createElement('div');
  row.className = 'row';
  row.innerHTML = '<span class="who"></span><span class="said"></span>';
  row.children[0].textContent = who;
  row.children[1].textContent = text;
  log.appendChild(row);
  log.scrollTop = log.scrollHeight;
}

function play(dataUrl) {
  if (!dataUrl) return;
  // The button press is the gesture that unlocks audio on a phone, so playing
  // here always works; autoplaying before one never does.
  new Audio(dataUrl).play().catch(() => {});
}

async function open() {
  try {
    const r = await fetch(BASE + '/open');
    const j = await r.json();
    say('Aegis', j.say);
    play(j.audio);
    state.textContent = 'ready';
    talk.disabled = false;
  } catch {
    state.textContent = 'cannot reach the floor';
  }
}

async function send(blob) {
  busy = true;
  state.textContent = 'thinking…';
  try {
    const r = await fetch(BASE + '/turn', { method: 'POST', body: blob });
    const j = await r.json();
    if (j.heard) say('You', j.heard);
    say('Aegis', j.say);
    play(j.audio);
    state.textContent = j.hangUp ? 'call ended' : 'ready';
    talk.disabled = !!j.hangUp;
  } catch {
    state.textContent = 'that did not get through';
  } finally {
    busy = false;
  }
}

async function startRecording() {
  if (busy || recorder) return;
  // A browser hands out the microphone only in a secure context: https, or
  // localhost. Over plain http on a LAN address the page loads and looks fine
  // and this call is refused — so say so, rather than failing silently with a
  // dead button in the middle of a demo.
  if (!window.isSecureContext) {
    state.textContent = 'This page needs https for the microphone. Open it on the laptop at localhost instead.';
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    recorder = new MediaRecorder(stream);
    chunks = [];
    recorder.ondataavailable = (e) => chunks.push(e.data);
    recorder.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
      recorder = null;
      if (blob.size > 800) send(blob); else state.textContent = 'ready';
    };
    recorder.start();
    talk.dataset.live = '1';
    talk.textContent = 'listening — release to send';
    state.textContent = 'recording';
  } catch {
    state.textContent = 'microphone not allowed';
  }
}

function stopRecording() {
  talk.dataset.live = '0';
  talk.textContent = 'hold to talk';
  if (recorder && recorder.state !== 'inactive') recorder.stop();
}

for (const ev of ['pointerdown']) talk.addEventListener(ev, (e) => { e.preventDefault(); startRecording(); });
for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) talk.addEventListener(ev, (e) => { e.preventDefault(); stopRecording(); });
open();
</script>
</body>
</html>`;
}

/**
 * This machine's address on the local network.
 *
 * The phone is almost always on the same Wi-Fi as the laptop, and that path
 * needs no account, no tunnel and no third party that can rate-limit the app out
 * of existence. Returns '' when there is no usable address, and the caller falls
 * back to localhost.
 */
export function lanUrl(port: number): string {
  return lanAddresses().length ? `http://${lanAddresses()[0]}:${port}` : '';
}

/**
 * Every address a phone might reach this machine on, best first.
 *
 * Order matters and "first non-internal IPv4" is wrong: `docker0` (172.17.0.1)
 * is non-internal and sorts early on many machines, and a link to it looks
 * perfectly valid while being unreachable from anything but this host. Real
 * Wi-Fi and ethernet come first, then a VPN address (reachable from a phone on
 * the same VPN, which is better than nothing), and bridges to container
 * networks are dropped entirely.
 */
export function lanAddresses(): string[] {
  const rank = (name: string): number => {
    if (/^(wl|wlan|wlp|en|eth|eno|ens|enp)/i.test(name)) return 0;
    if (/^(tailscale|wg|tun|tap|ppp|zt)/i.test(name)) return 2;
    return 1;
  };
  const skip = (name: string): boolean => /^(docker|br-|virbr|veth|lxc|podman|cni)/i.test(name);
  const found: { name: string; address: string }[] = [];
  try {
    const nets = (require('node:os') as typeof import('node:os')).networkInterfaces();
    for (const [name, addrs] of Object.entries(nets)) {
      if (skip(name)) continue;
      for (const a of addrs ?? []) {
        // 169.254.x is a link-local address handed out when DHCP failed: it
        // means "no network", not "this network".
        if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) {
          found.push({ name, address: a.address });
        }
      }
    }
  } catch { /* no interfaces we can read */ }
  return found
    .sort((a, b) => rank(a.name) - rank(b.name))
    .map((f) => f.address);
}

/** Make sure the company folder exists before the log is appended to. */
export function ensureCompanyDir(root: string): string {
  const dir = join(root, 'company');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}
