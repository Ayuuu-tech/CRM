/**
 * Event-loop watchdog: find out WHAT froze the window, instead of guessing.
 *
 * An Electron app freezes when the main process stops returning to its event
 * loop — a synchronous read, a `spawnSync`, a long JSON parse. From the outside
 * every cause looks identical: the window stops painting and clicks do nothing.
 * Guessing between the candidates wastes hours, and "it seems better now" is not
 * a diagnosis.
 *
 * So this measures it. A timer that should fire every `TICK_MS` records how late
 * it actually was; anything beyond the threshold is a stall, and the stall is
 * reported with the work that was in flight when it happened. Cheap enough to
 * leave running: one timer and a subtraction.
 */

/** How often the probe fires. Short enough to catch a stall, long enough to cost nothing. */
const TICK_MS = 250;
/** Lateness past this is a stall worth reporting. Below it, ordinary scheduling. */
const STALL_MS = 400;

/** What the main process says it is doing. Set by the code that blocks. */
let activity = '';
let activitySince = 0;

/**
 * Name the work about to run, so a stall can be attributed to it.
 *
 * Wrapping a synchronous call costs nothing and turns an anonymous freeze into
 * a named one.
 */
export function during<T>(what: string, run: () => T): T {
  const previous = activity;
  const previousSince = activitySince;
  activity = what;
  activitySince = Date.now();
  try {
    return run();
  } finally {
    activity = previous;
    activitySince = previousSince;
  }
}

export interface Stall { lateMs: number; activity: string; at: number }

/** The stalls seen so far, worst first. Bounded, so it cannot grow unwatched. */
const stalls: Stall[] = [];
const MAX_KEPT = 50;

export function recentStalls(): Stall[] {
  return [...stalls].sort((a, b) => b.lateMs - a.lateMs);
}

export function recordStall(lateMs: number, what: string, now = Date.now()): void {
  stalls.push({ lateMs, activity: what || 'unattributed', at: now });
  if (stalls.length > MAX_KEPT) stalls.shift();
}

let timer: NodeJS.Timeout | null = null;

export function startLoopWatchdog(log: (line: string) => void = console.error): void {
  if (timer) return;
  let expected = Date.now() + TICK_MS;
  timer = setInterval(() => {
    const now = Date.now();
    const late = now - expected;
    expected = now + TICK_MS;
    if (late < STALL_MS) return;
    const what = activity
      ? `${activity} (running ${now - activitySince}ms)`
      : 'unattributed — no synchronous call declared itself';
    recordStall(late, what, now);
    log(`[watchdog] the main process stalled for ${late}ms — ${what}`);
  }, TICK_MS);
  timer.unref?.();
}

export function stopLoopWatchdog(): void {
  if (timer) { clearInterval(timer); timer = null; }
}
