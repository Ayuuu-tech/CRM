/**
 * Local voice — renderer side of the offline talk button.
 *
 * Mirrors the shape of `useRealtimeMichael()` (status / error / connect /
 * disconnect) so the toggle component can drive either backend without caring
 * which one it has. The difference is where the work happens: the OpenAI path
 * opens a realtime socket from this renderer, while this one just starts a child
 * process in main (`localVoice.ts`) and reflects the events it reports.
 *
 * A module-level singleton, like the realtime session, because there is one
 * microphone and one talk button.
 */
import { useSyncExternalStore } from 'react';
import type { RealtimeStatus } from './session';

export interface LocalVoiceState {
  status: RealtimeStatus;
  error: string | null;
  /** The last thing the microphone understood — shown so a misheard command is obvious. */
  heard: string | null;
}

let state: LocalVoiceState = { status: 'off', error: null, heard: null };
const listeners = new Set<() => void>();
let off: (() => void) | null = null;

function setState(patch: Partial<LocalVoiceState>): void {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

/** Daemon event → the status vocabulary the toggle already knows how to paint. */
function applyEvent(e: { event: string; text?: string; message?: string }): void {
  switch (e.event) {
    case 'starting':      return setState({ status: 'connecting', error: null });
    // 'ready' only means the speech model finished loading; the daemon emits
    // 'listening' the moment the microphone is actually open.
    case 'ready':         return setState({ status: 'connecting', error: null });
    case 'listening':     return setState({ status: 'listening', error: null });
    case 'transcribing':  return setState({ status: 'listening' });
    case 'heard':         return setState({ heard: e.text ?? null });
    case 'working':       return setState({ status: 'working' });
    case 'speaking':      return setState({ status: 'responding' });
    case 'reply':         return;                       // spoken next; status follows
    case 'error':         return setState({ error: e.message ?? 'voice error' });
    case 'stopped':       return setState({ status: 'off' });
    default:              return;
  }
}

export async function localVoiceAvailable(): Promise<boolean> {
  try { return await window.cth.localVoiceAvailable(); } catch { return false; }
}

export async function connectLocalVoice(): Promise<void> {
  if (state.status !== 'off') return;
  setState({ status: 'connecting', error: null, heard: null });
  if (!off) off = window.cth.onLocalVoiceEvent(applyEvent);
  const res = await window.cth.localVoiceStart().catch((e: unknown) => ({
    ok: false,
    error: e instanceof Error ? e.message : String(e)
  }));
  if (!res.ok) setState({ status: 'off', error: res.error ?? 'could not start offline voice' });
}

export function disconnectLocalVoice(): void {
  void window.cth.localVoiceStop().catch(() => undefined);
  setState({ status: 'off', heard: null });
  off?.();
  off = null;
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useLocalVoice(): LocalVoiceState & {
  connect: () => Promise<void>;
  disconnect: () => void;
} {
  const s = useSyncExternalStore(subscribe, () => state, () => state);
  return { ...s, connect: connectLocalVoice, disconnect: disconnectLocalVoice };
}
