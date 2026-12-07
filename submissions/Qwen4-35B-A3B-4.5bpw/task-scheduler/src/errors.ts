/**
 * Typed error taxonomy for the scheduler.
 *
 * Every failure mode a caller can observe maps to exactly one `code`, so
 * applications can branch on machine-readable errors instead of string
 * matching on messages. Messages are for humans; codes are for machines.
 */

export const SchedulerErrorCode = {
  /** Malformed input (bad id, non-finite priority/runAt, wrong types). */
  Validation: 'VALIDATION',
  /** No live task with the given id. Terminal tasks are purged, so completed
   *  ids also resolve to TASK_NOT_FOUND — see README for the purge policy. */
  TaskNotFound: 'TASK_NOT_FOUND',
  /** A task with this id already exists (live or previously added in the same
   *  batch). */
  DuplicateId: 'DUPLICATE_ID',
  /** The operation is not legal in the task's current state (e.g. completing a
   *  task that is not running, updating a running task). */
  InvalidState: 'INVALID_STATE',
  /** A dependency edge would close a cycle. Rejected atomically; the graph is
   *  left untouched. Carries the cycle path for diagnostics. */
  CycleDetected: 'CYCLE_DETECTED',
  /** Adding tasks would exceed the configured `capacity`. */
  CapacityExceeded: 'CAPACITY_EXCEEDED',
  /** The scheduler was disposed. */
  Disposed: 'DISPOSED',
  /** Internal invariant violation detected by `validate()`. Indicates a bug
   *  in caller-driven state corruption or in this library; never expected in
   *  normal operation. */
  Internal: 'INTERNAL',
} as const;

export type SchedulerErrorCode =
  (typeof SchedulerErrorCode)[keyof typeof SchedulerErrorCode];

export class SchedulerError extends Error {
  readonly code: SchedulerErrorCode;

  constructor(code: SchedulerErrorCode, message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'SchedulerError';
    this.code = code;
    if (options && 'cause' in options) {
      // ES2022 Error cause.
      (this as { cause?: unknown }).cause = options.cause;
    }
  }
}

/** Thrown when a dependency edge would create a cycle. `cycle` is the loop
 *  body as task ids, starting at the task being modified (`taskId`) and
 *  following its existing dependents chain until `dependsOnId`, e.g.
 *  `['a', 'b', 'c']` for the loop a ← b ← c closed by "a waits on c". The
 *  rejected edge is implicit (it connects the last entry back to the first).
 *  Always has at least two entries. */
export class CycleError extends SchedulerError {
  /** Task ids describing the cycle, in dependency direction. */
  readonly cycle: string[];

  constructor(cycle: string[]) {
    super(
      SchedulerErrorCode.CycleDetected,
      `Dependency cycle detected: ${cycle.join(' -> ')}`,
    );
    this.name = 'CycleError';
    this.cycle = cycle;
  }
}
