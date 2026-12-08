/**
 * TaskScheduler — production-grade in-memory task scheduler.
 *
 * Design summary (full write-up in README.md):
 *
 *  - Two indexed binary heaps partition the *unblocked* tasks:
 *      timeHeap  — ordered by scheduledAt (earliest first). Holds tasks whose
 *                  execution time is still in the future.
 *      readyHeap — ordered by (priority DESC, scheduledAt ASC, seq ASC).
 *                  Holds tasks that are executable *right now*.
 *  - Blocked tasks (unmet dependencies) live in neither heap; they are tracked
 *    only by a per-task `remainingDependencies` counter and the reverse-edge
 *    list (`dependents`), so completion cascades are O(degree).
 *  - `drain(now)` moves every timeHeap task whose time has arrived into
 *    readyHeap. It runs lazily at the start of every time-sensitive read, so
 *    each task is moved exactly once: amortised O(log n) per task over the
 *    lifetime of the scheduler.
 *  - `nextExecutableTask()` is therefore O(log n) worst case (drain is
 *    amortised O(1) per task; peek is O(1)).
 *  - Cycle safety: the dependency graph is a DAG by construction. Every
 *    operation that can introduce an edge (`addDependencies`) runs a targeted
 *    iterative DFS first and rejects the mutation with a CycleError carrying
 *    the offending path. `findCycle()` / `validate()` offer whole-graph
 *    diagnostics.
 *
 * Concurrency model: JavaScript is single-threaded; every public method is
 * synchronous and therefore atomic with respect to other scheduler calls.
 * Event listeners run *after* all state mutations of the triggering operation
 * are committed (events are buffered and flushed at the end), so listeners
 * can re-enter the scheduler safely.
 */
import { type CascadePolicy, type SchedulerEventMap, type SchedulerOptions, type SchedulerStats, type TaskInput, type TaskPatch, type TaskSnapshot } from './types.ts';
type EventName = keyof SchedulerEventMap;
export declare class TaskScheduler {
    private readonly records;
    private readonly readyHeap;
    private readonly timeHeap;
    private readonly clock;
    private readonly defaultCascadePolicy;
    private readonly emitter;
    /** Buffered events, flushed after each public operation's mutations commit. */
    private readonly pendingEvents;
    private seqCounter;
    private readonly stateCounts;
    private totalAdded;
    private totalStarted;
    private totalCompleted;
    private totalFailed;
    private totalCancelled;
    private drainCount;
    private drainedTaskCount;
    constructor(options?: SchedulerOptions);
    /**
     * Register a task. Dependencies must already exist (strict referential
     * integrity — a dangling dependency is almost always a bug).
     *
     * O(k log n) for k dependencies + O(log n) heap insert.
     * Cycles are impossible here: a brand-new task has no outgoing edges, so
     * new edges into it cannot close a loop (the graph stays a DAG).
     */
    addTask(input: TaskInput): TaskSnapshot;
    getTask(id: string): TaskSnapshot | undefined;
    hasTask(id: string): boolean;
    /**
     * The task that would run next, without claiming it. O(log n) worst case
     * (the drain it may trigger is amortised O(1) per task across the
     * scheduler's lifetime); O(1) in the steady state.
     *
     * Returns undefined when nothing is executable *right now* — either the
     * ready heap is empty and all remaining work is scheduled for the future
     * (see nextWakeupAt()) or everything left is blocked on dependencies.
     */
    nextExecutableTask(): TaskSnapshot | undefined;
    /**
     * When the scheduler will next have something executable:
     *  - now, if something is ready this instant;
     *  - the earliest future scheduledAt otherwise;
     *  - undefined if nothing is scheduled at all (remaining tasks, if any,
     *    are blocked on dependencies — completing those unblocks them).
     */
    nextWakeupAt(): number | undefined;
    /** All currently executable tasks, in execution order. O(r log r). */
    listExecutableTasks(): TaskSnapshot[];
    /**
     * Change priority and/or scheduled time of a live task.
     * O(log n) per heap re-sift. Allowed on Pending/Scheduled/Ready/Running
     * tasks (a Running task's new time applies if it is ever re-queued);
     * rejected on terminal tasks.
     */
    updateTask(id: string, patch: TaskPatch): TaskSnapshot;
    /**
     * Add dependencies to an existing task (re-blocks it if needed).
     *
     * This is the only public operation that can introduce a cycle, so it runs
     * a targeted iterative DFS from the task's dependents: if any new
     * dependency is reachable, the mutation is rejected with a CycleError
     * carrying the cycle path. O(V + E) worst case over the reachable
     * subgraph, typically O(fan-out) in practice.
     */
    addDependencies(id: string, dependencyIds: readonly string[]): TaskSnapshot;
    /**
     * Remove one dependency from a blocked task. When the last outstanding
     * dependency is removed the task is routed normally (ready or scheduled).
     * O(k) for the edge removal + O(log n) routing.
     */
    removeDependency(id: string, dependencyId: string): TaskSnapshot;
    /** Claim a specific ready task for execution. O(log n). */
    startTask(id: string): TaskSnapshot;
    /**
     * Claim the next executable task (highest priority among those due).
     * O(log n). Returns undefined when nothing is executable right now.
     */
    claimNext(): TaskSnapshot | undefined;
    /**
     * Complete a task. Legal from Ready, Scheduled or Running (completing a
     * not-yet-started task is an explicit "resolve without executing" — useful
     * for manual interventions and idempotent producers). Pending tasks must
     * have their dependencies satisfied first; terminal tasks are rejected.
     *
     * Completing a task decrements the remaining-dependency counter of every
     * dependent and routes those that hit zero. O(d log n) for d dependents.
     */
    completeTask(id: string): void;
    /**
     * Fail a task. Depends on `cascade` (parameter or instance default):
     *  - 'block':   dependents stay Pending forever (their prerequisite will
     *               never complete — this is the honest state).
     *  - 'cascade': every transitive dependent is also marked Failed
     *               (iterative BFS — no recursion, safe at 1M scale).
     */
    failTask(id: string, options?: {
        cascade?: CascadePolicy;
    }): void;
    /** Cancel a task; cascade semantics mirror failTask(). */
    cancelTask(id: string, options?: {
        cascade?: CascadePolicy;
    }): void;
    /**
     * Whole-graph cycle scan (iterative DFS). Returns one cycle as a path with
     * first === last, or undefined when the graph is a DAG. O(V + E).
     *
     * The scheduler maintains the DAG invariant internally, so this is for
     * operational diagnostics (e.g. after loading state from an external
     * source) rather than routine use.
     */
    findCycle(): string[] | undefined;
    /**
     * Full validation pass: cycle check plus Kahn's algorithm to identify
     * tasks that can never run because they sit in/downstream of a cycle.
     * O(V + E). Use for startup checks or after bulk imports.
     */
    validate(): {
        valid: boolean;
        cycle?: readonly string[];
        unreachableTasks?: readonly string[];
    };
    /** Tasks that can never become executable (in/downstream of a cycle). */
    stuckTasks(): readonly string[];
    getStats(): SchedulerStats;
    /** Total registered tasks (including terminal ones). O(1). */
    get size(): number;
    /** The scheduler's current view of time (from the injected clock). O(1).
     *  Useful for computing sleep/until-next-wakeup deltas externally. */
    get now(): number;
    get readyCount(): number;
    get pendingCount(): number;
    on<K extends EventName>(event: K, listener: (payload: SchedulerEventMap[K]) => void): this;
    off<K extends EventName>(event: K, listener: (payload: SchedulerEventMap[K]) => void): this;
    once<K extends EventName>(event: K, listener: (payload: SchedulerEventMap[K]) => void): this;
    private mustGet;
    private validateId;
    private setState;
    private markRunning;
    /** Remove from whichever heap the task currently occupies, if any. */
    private dequeIfQueued;
    /** Re-sift a task in whatever heap contains it (after a key mutation). */
    private reheapIfQueued;
    /**
     * Move a just-unblocked task into the right heap based on its time.
     * Called on add (no deps), on dependency completion, and on
     * removeDependency hitting zero.
     */
    private routeUnblocked;
    /**
     * Drain pass: move every timeHeap task whose scheduledAt <= `now` into
     * readyHeap. Each task is moved at most once in its lifetime, so the total
     * cost across all drains is O(n log n); any individual call is amortised
     * O(log n) per task it moves.
     */
    private drain;
    /** After a task completes, release its dependents. O(d log n), d = dependents. */
    private releaseDependents;
    /** Shared implementation of failTask/cancelTask, including cascade BFS. */
    private terminate;
    /**
     * Targeted cycle probe for addDependencies: iterative DFS from `start`
     * over `dependents` edges, stopping at the first reachable member of
     * `targets`. Returns the cycle path [start, ..., target, start] or
     * undefined. O(V + E) over the reachable subgraph.
     */
    private findPathToTargets;
    private snapshot;
    private enqueueEvent;
    /**
     * Flush buffered events. Called only after all mutations of the current
     * public operation have committed, so listeners always observe a
     * consistent state and may safely re-enter the scheduler.
     */
    private flushEvents;
}
export {};
//# sourceMappingURL=scheduler.d.ts.map