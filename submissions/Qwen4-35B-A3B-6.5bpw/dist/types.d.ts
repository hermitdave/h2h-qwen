/**
 * Public types for the task scheduler.
 */
/** Task lifecycle states. String-literal union (not a TS enum) so the code
 *  stays erasable-syntax-only and runs under native type stripping. */
export declare const TaskState: {
    /** Blocked: at least one dependency has not completed. Not in any heap. */
    readonly Pending: "pending";
    /** Unblocked but scheduledAt is in the future. Sits in the time heap. */
    readonly Scheduled: "scheduled";
    /** Unblocked and scheduledAt <= now. Sits in the priority heap; executable. */
    readonly Ready: "ready";
    /** Claimed for execution (startTask / claimNext). */
    readonly Running: "running";
    /** Terminal: completed successfully. */
    readonly Completed: "completed";
    /** Terminal: failed (failTask). */
    readonly Failed: "failed";
    /** Terminal: cancelled (cancelTask). */
    readonly Cancelled: "cancelled";
};
export type TaskState = (typeof TaskState)[keyof typeof TaskState];
export declare const TERMINAL_STATES: readonly TaskState[];
export declare function isTerminalState(state: TaskState): boolean;
/** Input for {@link TaskScheduler.addTask}. */
export interface TaskInput {
    /** Unique, non-empty task id. */
    id: string;
    /** Higher runs first among executable tasks. Default 0. Any finite number. */
    priority?: number;
    /** Earliest execution time, epoch ms. Default: clock.now() (immediately
     *  eligible, subject to dependencies). Past timestamps are allowed and
     *  become eligible immediately. */
    scheduledAt?: number;
    /** Ids of tasks that must complete first. Must already exist. */
    dependencies?: readonly string[];
    /** Opaque user data, returned verbatim in snapshots. Never inspected. */
    payload?: unknown;
    /** Opaque user metadata (labels, tenant id, trace id, ...). */
    metadata?: Readonly<Record<string, string>>;
}
/** Fields mutable via {@link TaskScheduler.updateTask}. */
export interface TaskPatch {
    priority?: number;
    scheduledAt?: number;
}
/** Immutable point-in-time view of a task. The scheduler never hands out
 *  internal records; every read returns a fresh snapshot. */
export interface TaskSnapshot {
    readonly id: string;
    readonly priority: number;
    readonly scheduledAt: number;
    readonly state: TaskState;
    /** All declared dependencies (including completed ones, for history). */
    readonly dependencies: readonly string[];
    /** Dependencies that have not completed yet (0 => unblocked). */
    readonly remainingDependencies: number;
    readonly createdAt: number;
    readonly startedAt?: number;
    readonly finishedAt?: number;
    readonly payload?: unknown;
    readonly metadata?: Readonly<Record<string, string>>;
}
/** Cascade policy when a task fails or is cancelled.
 *  - `block` (default): dependents stay Pending forever (honest semantics:
 *    an unfinished prerequisite will never finish).
 *  - `cascade`: all transitive dependents are marked Failed/Cancelled too. */
export type CascadePolicy = 'block' | 'cascade';
export interface SchedulerOptions {
    /** Time source. Default: system wall clock. */
    clock?: import('./clock.ts').Clock;
    /** Default cascade policy for failTask/cancelTask. Default: 'block'. */
    defaultCascadePolicy?: CascadePolicy;
    /** Max event-listener warning threshold passthrough (Node EventEmitter). */
    maxListeners?: number;
}
/** Events emitted by {@link TaskScheduler}. */
export interface SchedulerEventMap {
    'task:added': TaskSnapshot;
    /** Task became executable (deps satisfied AND time due). */
    'task:ready': TaskSnapshot;
    'task:started': TaskSnapshot;
    'task:completed': TaskSnapshot;
    'task:failed': TaskSnapshot;
    'task:cancelled': TaskSnapshot;
    /** Fired after a drain pass moved >=1 task from the time heap to ready. */
    'scheduler:drained': {
        moved: number;
        at: number;
    };
}
/** Incrementally-maintained counters. O(1) to read. */
export interface SchedulerStats {
    total: number;
    byState: Record<TaskState, number>;
    /** Tasks in the priority (ready) heap. */
    readyHeapSize: number;
    /** Tasks in the time (future) heap. */
    timeHeapSize: number;
    totalAdded: number;
    totalStarted: number;
    totalCompleted: number;
    totalFailed: number;
    totalCancelled: number;
    /** Times the time-heap was drained into the ready heap. */
    drainCount: number;
    /** Total tasks moved time-heap -> ready-heap across all drains. */
    drainedTaskCount: number;
}
//# sourceMappingURL=types.d.ts.map