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
export declare const systemClock: Clock;
export interface ManualClock extends Clock {
    /** Jump the clock to an absolute time. */
    set(time: number): void;
    /** Advance the clock by a delta (ms). */
    advance(deltaMs: number): void;
    /** Current time. */
    now(): number;
}
/** Deterministic clock for tests and simulations. */
export declare function createManualClock(startTime?: number): ManualClock;
//# sourceMappingURL=clock.d.ts.map