/**
 * Typed error taxonomy for the scheduler.
 *
 * Every failure mode a caller can observe maps to exactly one `code`, so
 * applications can branch on machine-readable errors instead of string
 * matching on messages. Messages are for humans; codes are for machines.
 */
export declare const SchedulerErrorCode: {
    /** Malformed input (bad id, non-finite priority/runAt, wrong types). */
    readonly Validation: 'VALIDATION';
    /** No live task with the given id. Terminal tasks are purged, so completed
     *  ids also resolve to TASK_NOT_FOUND — see README for the purge policy. */
    readonly TaskNotFound: 'TASK_NOT_FOUND';
    /** A task with this id already exists (live or previously added in the same
     *  batch). */
    readonly DuplicateId: 'DUPLICATE_ID';
    /** The operation is not legal in the task's current state (e.g. completing a
     *  task that is not running, updating a running task). */
    readonly InvalidState: 'INVALID_STATE';
    /** A dependency edge would close a cycle. Rejected atomically; the graph is
     *  left untouched. Carries the cycle path for diagnostics. */
    readonly CycleDetected: 'CYCLE_DETECTED';
    /** Adding tasks would exceed the configured `capacity`. */
    readonly CapacityExceeded: 'CAPACITY_EXCEEDED';
    /** The scheduler was disposed. */
    readonly Disposed: 'DISPOSED';
    /** Internal invariant violation detected by `validate()`. Indicates a bug
     *  in caller-driven state corruption or in this library; never expected in
     *  normal operation. */
    readonly Internal: 'INTERNAL';
};
export type SchedulerErrorCode = (typeof SchedulerErrorCode)[keyof typeof SchedulerErrorCode];
export declare class SchedulerError extends Error {
    readonly code: SchedulerErrorCode;
    constructor(code: SchedulerErrorCode, message: string, options?: {
        cause?: unknown;
    });
}
/** Thrown when a dependency edge would create a cycle. `cycle` is the loop
 *  body as task ids, starting at the task being modified (`taskId`) and
 *  following its existing dependents chain until `dependsOnId`, e.g.
 *  `['a', 'b', 'c']` for the loop a ← b ← c closed by "a waits on c". The
 *  rejected edge is implicit (it connects the last entry back to the first).
 *  Always has at least two entries. */
export declare class CycleError extends SchedulerError {
    /** Task ids describing the cycle, in dependency direction. */
    readonly cycle: string[];
    constructor(cycle: string[]);
}
//# sourceMappingURL=errors.d.ts.map