/**
 * Injectable time source.
 *
 * The scheduler never calls Date.now() directly; every time-sensitive
 * operation reads from an injected Clock. This makes tests deterministic
 * (manual clock) and keeps production behaviour swappable (monotonic clock,
 * simulated time, ...).
 */
/** Default clock: wall-clock epoch millis. */
export const systemClock = {
    now: () => Date.now(),
};
/** Deterministic clock for tests and simulations. */
export function createManualClock(startTime = 0) {
    let current = startTime;
    return {
        now: () => current,
        set(time) {
            if (!Number.isFinite(time)) {
                throw new RangeError(`Manual clock time must be finite, got ${time}`);
            }
            current = time;
        },
        advance(deltaMs) {
            if (!Number.isFinite(deltaMs)) {
                throw new RangeError(`Manual clock delta must be finite, got ${deltaMs}`);
            }
            current += deltaMs;
        },
    };
}
//# sourceMappingURL=clock.js.map