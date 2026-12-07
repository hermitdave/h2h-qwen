import type { Clock } from './clock.js';
/**
 * Public lifecycle states.
 *
 * Terminal outcomes (`completed`, `failed`, `cancelled`) are deliberately NOT
 * part of this union: terminal tasks are purged from the scheduler immediately
 * (their slots are recycled), so they are unobservable through the task API.
 * History is available via `stats()` totals and the `onTaskEvent` callback.
 * Rationale and trade-offs: docs/ARCHITECTURE.md §"Purge policy".
 */
export type TaskStatus = 'pending' | 'ready' | 'running';
/** Input accepted by `addTask` / `addTasks`. */
export interface TaskInput<P = unknown> {
    /** Unique task identifier. Must be a non-empty string. */
    id: string;
    /**
     * Higher priority runs first. Default `0`. Any finite number is valid
     * (negatives included); NaN/±Infinity are rejected. Comparisons are
     * subtraction-free, so extreme finite values (±1.797e308) cannot corrupt
     * the heap comparators.
     */
    priority?: number;
    /**
     * Earliest execution time, epoch milliseconds. The task is *time-eligible*
     * when `runAt <= now`. Default: `clock.now()` (immediately time-eligible).
     * Any finite number is valid, including past and negative values.
     */
    runAt?: number;
    /**
     * Ids of tasks that must reach a terminal state before this task becomes
     * eligible. Cancelled tasks satisfy dependencies (documented policy:
     * cancellation counts as resolved — blocking dependents forever on a
     * cancelled task would be a self-inflicted deadlock).
     */
    dependsOn?: readonly string[];
    /** Arbitrary user payload, returned verbatim in {@link TaskView}. */
    payload?: P;
}
/** Immutable snapshot of a task, returned by read APIs. */
export interface TaskView<P = unknown> {
    id: string;
    priority: number;
    runAt: number;
    /** `clock.now()` at insertion time. */
    createdAt: number;
    /** User payload, if any. */
    payload?: P;
    /**
     * Ids of dependencies that are still *unresolved* at snapshot time.
     * Resolved (terminal) dependencies are removed from this list as soon as
     * they terminalise, so an empty array means "no outstanding dependencies".
     */
    dependencies: string[];
    state: TaskStatus;
}
/** Lifecycle event emitted through `SchedulerOptions.onTaskEvent`. */
export type TaskEventType = 'added' | 'started' | 'completed' | 'failed' | 'cancelled' | 'unblocked';
export interface TaskEvent {
    type: TaskEventType;
    taskId: string;
    /** `clock.now()` when the event was emitted. */
    at: number;
}
export interface SchedulerOptions<P = unknown> {
    /** Time source. Default: {@link systemClock} (Date.now). Inject a fake for
     *  deterministic tests. */
    clock?: Clock;
    /**
     * Maximum number of *live* (non-terminal) tasks. Admission control: adding
     * beyond capacity throws `CapacityExceeded`. Default: Infinity. A bounded
     * capacity is the primary guard against unbounded memory growth in a
     * long-running process; see docs/ARCHITECTURE.md §"Scalability".
     */
    capacity?: number;
    /**
     * Observability hook. Called synchronously on lifecycle transitions
     * (`added`, `started`, `completed`, `failed`, `cancelled`, and `unblocked`
     * when a dependency-blocked task becomes ready). The callback must not
     * throw: exceptions raised inside it are swallowed so an observer failure
     * can never corrupt or stall the scheduler.
     */
    onTaskEvent?: (event: TaskEvent) => void;
}
/** Point-in-time counters. O(1) to produce (maintained incrementally). */
export interface SchedulerStats {
    /** Non-terminal tasks currently held. */
    liveTasks: number;
    /** Live tasks not yet in the ready heap (waiting on time and/or deps). */
    pending: number;
    /** Live tasks in the ready heap (eligible now, dependencies satisfied). */
    ready: number;
    /** Live tasks handed out by `nextTask()` and not yet terminalised. */
    running: number;
    /** Pending tasks whose runAt has passed but dependencies are unresolved. */
    blocked: number;
    /** Pending tasks waiting on a future `runAt` (time-heap occupancy). */
    scheduledForFuture: number;
    /** Earliest `runAt` among future-scheduled tasks, or null if none.
     *  `stats()` does not refresh the scheduler, so this can be stale if the
     *  clock moved since the last refresh — it is a lower bound hint. */
    nextFutureRunAt: number | null;
    completedTotal: number;
    failedTotal: number;
    cancelledTotal: number;
    capacity: number;
}
//# sourceMappingURL=types.d.ts.map