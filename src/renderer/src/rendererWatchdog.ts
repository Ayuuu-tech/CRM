/**
 * The same measurement as the main-process watchdog, for the window itself.
 *
 * A freeze can come from either process and they are indistinguishable to the
 * person using the app: the window stops painting and clicks do nothing. The
 * main-process watchdog cannot see a renderer stall, so without this half the
 * search space is invisible and every conclusion is a guess.
 *
 * Measured on animation frames, because that is exactly what a user perceives:
 * if frames stop arriving, the app has frozen, whatever the cause.
 */

/** A gap longer than this between frames is a freeze, not a slow frame. */
const STALL_MS = 400;

export interface RendererStall { gapMs: number; at: number }

const stalls: RendererStall[] = [];
const MAX_KEPT = 50;

export function rendererStalls(): RendererStall[] {
  return [...stalls].sort((a, b) => b.gapMs - a.gapMs);
}

let running = false;

export function startRendererWatchdog(log: (line: string) => void = console.error): void {
  if (running || typeof requestAnimationFrame !== 'function') return;
  running = true;
  let last = performance.now();
  const tick = (now: number): void => {
    const gap = now - last;
    last = now;
    // A hidden or covered window is throttled to one frame a second by the
    // browser itself. That is not a freeze, and reporting it as one buries the
    // real ones: this probe produced a steady stream of "stopped painting for
    // 1000ms" while the window was merely behind another, and the genuine
    // stalls were indistinguishable from the noise.
    if (document.visibilityState !== 'visible') {
      requestAnimationFrame(tick);
      return;
    }
    if (gap >= STALL_MS) {
      stalls.push({ gapMs: Math.round(gap), at: Date.now() });
      if (stalls.length > MAX_KEPT) stalls.shift();
      log(`[watchdog:renderer] the window stopped painting for ${Math.round(gap)}ms`);
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
