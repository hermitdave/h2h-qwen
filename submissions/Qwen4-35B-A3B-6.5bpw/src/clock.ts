/**
 * Injectable time source.
 *
 * The scheduler never calls Date.now() directly; every time-sensitive
 * operation reads from an injected Clock. This makes tests deterministic
 * (manual clock) and keeps production behaviour swappable (monotonic clock,
 * simulated time, ...).
 */

export interface Clock {
  /** Current time in epoch milliseconds. Must be monotonically non-decreasing
   *  for best behaviour (see README: "Clock going backwards"). */
  now(): number;
}

/** Default clock: wall-clock epoch millis. */
export const systemClock: Clock = {
  now: () => Date.now(),
};

export interface ManualClock extends Clock {
  /** Jump the clock to an absolute time. */
  set(time: number): void;
  /** Advance the clock by a delta (ms). */
  advance(deltaMs: number): void;
  /** Current time. */
  now(): number;
}

/** Deterministic clock for tests and simulations. */
export function createManualClock(startTime = 0): ManualClock {
  let current = startTime;
  return {
    now: () => current,
    set(time: number): void {
      if (!Number.isFinite(time)) {
        throw new RangeError(`Manual clock time must be finite, got ${time}`);
      }
      current = time;
    },
    advance(deltaMs: number): void {
      if (!Number.isFinite(deltaMs)) {
        throw new RangeError(
          `Manual clock delta must be finite, got ${deltaMs}`,
        );
      }
      current += deltaMs;
    },
  };
}