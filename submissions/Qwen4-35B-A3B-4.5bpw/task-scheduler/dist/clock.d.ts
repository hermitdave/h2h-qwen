/**
 * Injectable time source.
 *
 * The scheduler never reads a global clock directly; everything goes through
 * this interface. Production uses {@link systemClock}; tests inject a fake
 * clock so eligibility transitions are deterministic and no real time is
 * spent waiting.
 */
export interface Clock {
    /** Current time in epoch milliseconds. Must be monotonically non-decreasing
     *  for the scheduler's lazy-promotion invariants to hold (see
     *  docs/ARCHITECTURE.md, "Clock assumptions"). */
    now(): number;
}
/** Default clock: wall-clock time. */
export declare const systemClock: Clock;
//# sourceMappingURL=clock.d.ts.map