import type { SchedulerOptions, SchedulerStats, TaskInput, TaskView } from './types.js';
/**
 * Production-grade in-memory task scheduler.
 *
 * ── What it does ───────────────────────────────────────────────────────────
 * Holds up to `capacity` live tasks, each with a numeric priority, an earliest
 * execution timestamp (`runAt`), and a dependency list. `nextTask()` returns
 * the highest-priority time-eligible task whose dependencies have all reached
 * a terminal state; callers then `complete()` / `fail()` it, which unblocks
 * dependents. Tasks can be added, cancelled, rescheduled, re-prioritised and
 * given new dependencies at any time; every mutation is O(log n) except
 * `addDependency`, which pays an O(V+E) cycle check on the affected component.
 *
 * ── Storage model ──────────────────────────────────────────────────────────
 * Tasks live in a slot array (objects), addressed by dense integer slots from
 * a free-list; a `Map<string, number>` translates public ids to slots. All
 * hot-path structures key on slots (numbers), not strings:
 *
 *   - #readyHeap  — indexed binary min-heap of eligible tasks, ordered
 *                   (priority desc, runAt asc, seq asc). `peek()` is O(1),
 *                   the next-task answer.
 *   - #timeHeap   — indexed binary min-heap of future-scheduled tasks, ordered
 *                   (runAt asc, priority desc, seq asc). Lazily promoted by
 *                   `refresh()` when the clock catches up — no timers, no
 *                   background work.
 *   - #blocked    — Set of tasks whose runAt has passed but whose dependencies
 *                   are unresolved. No ordering needed: they become ready only
 *                   via dependency completion.
 *   - #depsOf / #dependentsOf — dual adjacency maps (slot → Set<slot>) for the
 *                   dependency DAG.
 *
 * A task is in at most one of {#readyHeap, #timeHeap, #blocked} at any time,
 * and never while running. `validate()` audits these invariants.
 *
 * ── Purge policy ───────────────────────────────────────────────────────────
 * Terminal tasks are forgotten immediately: the record is dropped, the slot
 * recycled, and id→slot mapping removed. Memory therefore scales with *live*
 * tasks, not cumulative throughput. Consequences (documented deliberately):
 *   - `getTask()`/`cancel()`/`complete()` on a terminal id throw TASK_NOT_FOUND.
 *   - Historical accounting lives in `stats()` totals and `onTaskEvent`.
 *   - Dependents' dependency sets are cleaned when a task terminalises, so
 *     recycled slots can never masquerade as stale dependencies.
 *
 * ── Concurrency model ──────────────────────────────────────────────────────
 * Single-threaded, synchronous, lock-free by construction (JS event loop).
 * All methods are reentrant-safe *only if* the `onTaskEvent` callback does not
 * mutate the scheduler (it is invoked after state is consistent, but a
 * re-entrant mutation from inside the callback sees mid-operation state).
 * Not shareable across worker_threads without an external mutex.
 *
 * ── Cycle safety ───────────────────────────────────────────────────────────
 * Adding a *new* task can never create a cycle: a fresh node has no incoming
 * edges, and cycles require a closed loop (proof in docs/ARCHITECTURE.md).
 * `addDependency` on an existing task therefore performs an incremental DFS
 * cycle check (iterative — safe for 1M-deep chains) and rejects the edge
 * atomically with the cycle path in a `CycleError`.
 */
export declare class TaskScheduler<P = unknown> {
    #private;
    constructor(options?: SchedulerOptions<P>);
    /**
     * Add one task. Atomic: on any validation error nothing is inserted.
     * Returns an immutable snapshot of the created task.
     *
     * Complexity: O(1) amortised + O(k) for k dependencies (no cycle check is
     * needed — a new task cannot participate in a cycle; see class docstring).
     */
    addTask(input: TaskInput<P>): TaskView<P>;
    /**
     * Add many tasks in one atomic operation: either all are inserted or none.
     * Dependencies may reference ids from anywhere in the batch (order within
     * the batch is irrelevant) or from previously added live tasks. Duplicate
     * ids (against live tasks or within the batch) and unknown dependencies are
     * rejected before any mutation.
     *
     * Complexity: O(m log n + Σk) for m tasks and their dependency lists.
     */
    addTasks(inputs: Iterable<TaskInput<P>>): void;
    /**
     * Pop and return the next executable task: highest priority, earliest
     * runAt, then FIFO among ties — restricted to tasks whose dependencies are
     * all resolved and whose runAt has passed. Marks it `running`.
     *
     * Complexity: O(log n) — one refresh sweep (amortised) plus one heap pop.
     * Returns null when nothing is currently eligible; pair with
     * {@link waitTimeMs} to learn how long the caller should wait.
     */
    nextTask(): TaskView<P> | null;
    /**
     * Peek at the next executable task without consuming it. Refreshes first,
     * so the returned state is current. O(log n) worst case (refresh sweep).
     */
    peekTask(): TaskView<P> | null;
    /** Snapshot of one live task, or undefined if it does not exist (terminal
     *  tasks are purged). O(1). */
    getTask(id: string): TaskView<P> | undefined;
    /** Snapshot of every live task, in slot order (not sorted). O(n + slots).
     *  Intended for admin/debug surfaces and tests, not hot paths. */
    listTasks(): TaskView<P>[];
    /**
     * Milliseconds until `nextTask()` could return something:
     *   - 0 if a task is ready now, or the scheduler is empty;
     *   - the delta to the earliest future `runAt` if only future tasks remain;
     *   - Infinity if only dependency-blocked tasks remain (their readiness is
     *     event-driven, not clock-driven, so no finite wait bound exists).
     * O(log n) worst case (refresh sweep).
     */
    waitTimeMs(): number;
    /**
     * Promote every future-scheduled task whose runAt has passed and whose
     * dependencies are resolved into the ready heap (dependency-blocked ones
     * into the blocked set). Called automatically by `nextTask`/`peekTask`/
     * `waitTimeMs`; exposed for callers that want to batch promotions (e.g. a
     * worker about to idle).
     *
     * Complexity: amortised O(log n) per promoted task; O(1) when nothing is
     * due. Each task is promoted at most once per (runAt, dependency) change.
     */
    refresh(now?: number): void;
    /**
     * Mark a running task as completed. Unblocks its dependents. Throws
     * INVALID_STATE unless the task is currently running (a ready task must be
     * handed out by `nextTask()` first — the scheduler refuses to fabricate
     * execution history). Terminal tasks are purged, so a second `complete()`
     * throws TASK_NOT_FOUND.
     *
     * Complexity: O(d log n) for d dependents.
     */
    complete(id: string): void;
    /** Like {@link complete} but records a failure. Failure does NOT block
     *  dependents — a failed task is terminal and resolved, exactly like
     *  completed/cancelled. (Policy: the scheduler coordinates *order*, not
     *  retry semantics; callers that need retry-on-failure should re-add the
     *  task or model retries explicitly.) O(d log n) for d dependents. */
    fail(id: string): void;
    /**
     * Cancel a live task in any state (pending, ready, or running). Removal
     * from scheduling structures is immediate. Cancelling a *running* task does
     * not preempt the worker — it marks the task resolved so dependents proceed
     * and a later `complete()` throws TASK_NOT_FOUND (the id is purged).
     * Cancellation counts as dependency-resolved (see TaskInput.dependsOn).
     *
     * Complexity: O((1 + d + k) log n) for d dependents and k dependencies.
     */
    cancel(id: string): void;
    /**
     * Change a live task's priority. Ready tasks are re-ordered in the ready
     * heap; future-scheduled tasks are re-ordered in the time heap (priority is
     * their tie-breaker); blocked tasks need no structural change (they carry no
     * order). Throws INVALID_STATE for running tasks — their execution already
     * started. O(log n).
     */
    updatePriority(id: string, priority: number): void;
    /**
     * Change a live task's earliest execution time. Moving it into the past can
     * make it immediately ready (if dependencies are resolved); moving it into
     * the future re-schedules it on the time heap. Throws INVALID_STATE for
     * running tasks. O(log n).
     */
    reschedule(id: string, runAt: number): void;
    /**
     * Add a dependency edge at runtime: `taskId` will not become eligible until
     * `dependsOnId` reaches a terminal state.
     *
     * Cycle safety: the edge is rejected with a `CycleError` (carrying the
     * cycle path) if `dependsOnId` already transitively waits on `taskId` —
     * equivalently, if `dependsOnId` is reachable from `taskId` through
     * existing dependency edges — i.e. if the new edge would close a loop. The
     * check runs *before* any mutation, so a rejected edge leaves the scheduler
     * bit-identical. Adding a duplicate edge is an idempotent no-op.
     *
     * Throws INVALID_STATE if either task is running, TASK_NOT_FOUND if either
     * id is unknown (terminal tasks are purged).
     *
     * Complexity: O(V + E) worst case over the reachable dependency component
     * (iterative DFS — no recursion-depth limits); O(1) when the component is
     * small, which is the common case.
     */
    addDependency(taskId: string, dependsOnId: string): void;
    /** O(1) snapshot of incrementally-maintained counters. */
    stats(): SchedulerStats;
    /** Number of live (non-terminal) tasks. O(1). */
    get size(): number;
    /**
     * Full-graph cycle audit: returns up to 10 cycles (each as a path of task
     * ids) or an empty array when the graph is acyclic. Because every mutation
     * path cycle-checks, an empty result is the *expected* outcome; this API
     * exists as a defence-in-depth assertion for operators and tests (and would
     * catch corruption introduced by future refactors).
     *
     * Complexity: O(V + E) per audit (iterative DFS with colours).
     */
    detectCycles(): string[][];
    /**
     * Structural invariant audit (heap order, membership exclusivity, id/slot
     * mapping consistency, dependency-edge symmetry, counter accuracy, finite
     * fields). Throws INTERNAL listing up to 10 violations (collects up to 50)
     * if the scheduler's invariants are broken — this indicates a bug, since
     * all public APIs maintain them by construction.
     *
     * Note: this audits *structural* invariants, which hold at any clock value.
     * Semantic eligibility ("every time-eligible task with resolved deps is in
     * the ready heap") holds after `refresh()`; call refresh() first if you
     * want that guarantee too.
     *
     * Complexity: O(n + E).
     */
    validate(): void;
    /**
     * Release all state and mark the scheduler disposed. Subsequent calls throw
     * DISPOSED. O(slots). Useful for tests and graceful shutdown.
     */
    dispose(): void;
}
//# sourceMappingURL=scheduler.d.ts.map