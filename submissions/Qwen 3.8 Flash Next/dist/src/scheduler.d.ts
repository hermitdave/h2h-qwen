/**
 * ============================================================================
 * MillionTaskScheduler — in-memory, dependency-aware, priority/time scheduler
 * ============================================================================
 *
 * Design summary (see README.md for the full architecture + complexity pass):
 *
 *  - Struct-of-arrays (SoA) task store: one flat typed array per field, indexed
 *    by a dense integer task id. No per-task objects, no per-edge objects.
 *  - Two indexed binary heaps:
 *      `future`  = dep-free tasks whose execution timestamp is in the future
 *                  (ordered by due asc), the "time gate".
 *      `ready`   = dep-free tasks whose timestamp has been reached, ordered by
 *                  (priority desc, due asc, id asc), the "next executable" gate.
 *    Every task is in at most one heap, and no stale entries exist (true delete).
 *  - Dependency bookkeeping: `blocked[id]` = number of *unsatisfied* prerequisites.
 *    A task can only enter a heap when blocked == 0, so `ready.peek()` is always
 *    genuinely executable — no filtering scan at retrieval time.
 *  - Reverse adjacency (`dependents`) lets a completion decrement dependents in
 *    O(degree) instead of rescanning the graph.
 *  - Cycle detection uses a maintained `depth[]` array (longest prerequisite
 *    chain length) with the invariant `depth[u] > depth[p]` for every edge
 *    u -> p. That makes cycle detection O(1) for the common case and bounds
 *    the exact search to genuinely ambiguous edges. See the proof in addDependency.
 *
 * All heap operations are O(log n); retrieval of the next executable task is
 * O(1) amortised (peek after the due-time promotion cascade).
 */
export declare const Status: {
    readonly PENDING: 0;
    readonly READY: 1;
    readonly FUTURE: 2;
    readonly RUNNING: 3;
    readonly DONE: 4;
    readonly CANCELLED: 5;
};
export type TaskStatus = 0 | 1 | 2 | 3 | 4 | 5;
export declare class CycleError extends Error {
    path: number[];
    constructor(message: string, path: number[]);
}
/** Thrown when an operation is invalid for the task's current state. */
export declare class InvalidStateError extends Error {
    constructor(message: string);
}
export interface TaskView {
    id: number;
    key: string | null;
    priority: number;
    due: number;
    status: TaskStatus;
    blocked: number;
    depth: number;
    deps: number[];
}
export interface TaskSpec {
    key?: string;
    priority?: number;
    due?: number;
}
export interface SchedulerOptions {
    /** Initial id space. Grows geometrically if exceeded. */
    capacity?: number;
    /** Initial edge slot capacity for the adjacency stores. */
    edgeCapacity?: number;
    /** Initial DFS scratch stack capacity. */
    dfsStackCapacity?: number;
    /**
     * Ordering mode:
     *   'priority' (default) — priority outranks timestamp; ties broken by earliest due.
     *   'deadline'           — earliest due wins; priority is only a tie-breaker.
     */
    mode?: 'priority' | 'deadline';
    /** When a task is cancelled, also cancel everything transitively depending on it. */
    cascadeCancel?: boolean;
}
export declare class MillionTaskScheduler {
    private cap;
    private count;
    private prio;
    private due;
    private status;
    private blocked;
    private depth;
    private keyOf;
    private keyIndex;
    private depHead;
    private depTo;
    private depNext;
    private depUsed;
    private depentHead;
    private depentTo;
    private depentNext;
    private depentUsed;
    private ready;
    private future;
    private stamp;
    private stampSeq;
    private stackDown;
    private stackUp;
    private mode;
    private cascadeCancel;
    private clock;
    private completedCount;
    constructor(options?: SchedulerOptions);
    private ensureCapacity;
    private growEdges;
    private resolve;
    hasKey(key: string): boolean;
    /**
     * Create a task. O(1) plus one heap sift (O(log n)) if it starts dep-free.
     */
    addTask(spec: TaskSpec, at?: number): number;
    private hasDep;
    private pushEdge;
    /** Remove `id -> dep` from both adjacency lists. Returns true if it existed. */
    private unlinkEdge;
    /**
     * Exact cycle test for the candidate edge `id` -> `dep` (id requires dep).
     *
     * A cycle would be a path dep -> ... -> id through prerequisite edges.
     * That path exists iff these two frontiers intersect:
     *   DOWN = nodes reachable from `dep` following prerequisite (depHead) edges
     *   UP   = nodes reachable from `id` following dependent (depentHead) edges
     * Meeting at node m means dep ->* m and m ->* id, hence dep ->* id.
     * If either frontier empties without a meeting, no such path exists — the
     * graph is finite, so this terminates and is exact, not heuristic.
     *
     * Expansion order matters for cost, so we always pop from the SMALLER
     * frontier (ties go to UP). That is what makes chain-shaped and fan-out
     * graphs O(1) per edge: in a chain, nothing depends on `id` yet, so the UP
     * frontier empties after one pop. Expanding DOWN first instead walks the
     * whole prefix chain, which is O(V^2) across the build — measured as a hang
     * on the 2M-chain case, so this ordering is load-bearing, not cosmetic.
     *
     * Zero allocation per call: two flat scratch stacks plus one stamp array
     * (positive marker = DOWN side, negative = UP side), reused every search.
     */
    private cycleExists;
    /**
     * Add `id` depends-on `dep`.
     *
     * `depth[v]` is the length of the longest prerequisite chain ending at `v`,
     * maintained so that EVERY existing dependency edge u -> p satisfies
     * depth[u] > depth[p]. Therefore any prerequisite path has strictly
     * decreasing depth at every step, and a path dep ->* id would require
     * depth[dep] > depth[id].
     *
     * Cases:
     *   depth[dep] <  depth[id]: accept, O(1). No path dep ->* id can exist,
     *     and the new edge already respects the invariant, so nothing is repaired.
     *   depth[dep] == depth[id]: accept, O(1) proof of acyclicity, but the
     *     invariant would be broken, so lift `id` to depth[dep]+1 and propagate.
     *   depth[dep] >  depth[id]: ambiguous — run the exact bidirectional search.
     *     If the frontiers meet, throw CycleError before mutating anything;
     *     otherwise lift and propagate.
     *
     * Cost: O(1) for chain/fan-out/layer-wise graphs and bulk ingest of an
     * acyclic graph; the search only runs on genuinely ambiguous edges and is
     * bounded by the smaller closure. The naive "DFS from the prerequisite on
     * every add" version is O(V·E): 10M edges took 210s and the 2M chain hung,
     * which is why this design replaced it.
     */
    addDependency(idRef: string | number, depRef: string | number): boolean;
    removeDependency(idRef: string | number, depRef: string | number, now?: number): boolean;
    /**
     * Whole-graph acyclicity check over the *live* subgraph (Kahn). O(V + E).
     *
     * Scope: DONE and CANCELLED prerequisites are excluded, because a non-executable
     * node can never be re-run, so a cycle through it cannot cause a runtime deadlock.
     * A task whose only remaining prerequisite is CANCELLED is *unsatisfiable* rather
     * than cyclic — that is reported by `unsatisfiable()` instead.
     */
    isAcyclic(): boolean;
    /** Tasks that can never execute: blocked by a DONE-less, CANCELLED prerequisite. */
    unsatisfiable(): number[];
    /**
     * Put a dep-free task into the correct queue. `at` decides the time gate.
     * Three cases matter: (a) cross-queue moves when the due time crosses `at`,
     * (b) insertion of a newly unblocked task, and (c) a task that stays in the
     * SAME queue but whose `due` changed — that still needs a re-heap, because
     * the ready queue is ordered by (priority, due) and the future queue by due.
     * Skipping (c) is the classic stale-heap bug: the array remains a heap but
     * the root is no longer the true best task.
     */
    private place;
    setPriority(idRef: string | number, priority: number): void;
    setDue(idRef: string | number, due: number, now?: number): void;
    /** Full dynamic update: priority and/or dependencies, in one call. */
    updateTask(idRef: string | number, changes: {
        priority?: number;
        due?: number;
        addDeps?: Array<string | number>;
        removeDeps?: Array<string | number>;
    }, now?: number): void;
    /**
     * Cancel a task.
     *
     * Rejects a task that is currently RUNNING (its executor already owns it, so
     * cancelling would orphan the in-flight execution). Drain the task first with
     * `complete()`, or cancel it before it is popped.
     */
    cancel(idRef: string | number): void;
    /**
     * Effective clock for a call: the scheduler clock never rewinds, so a `now`
     * argument lower than the current clock is treated as the current clock.
     * This keeps the two queues consistent with `peekNext`/`popNext` semantics.
     */
    private eff;
    /**
     * Advance the time gate: move every dep-free task whose due has been reached
     * from `future` into `ready`. Each task crosses the gate at most once, so the
     * cascade is amortised O(1) per retrieved task (O(k log n) for a jump that
     * promotes k tasks).
     */
    private advance;
    /**
     * Next executable task: highest priority among tasks whose dependencies are
     * satisfied and whose execution timestamp has been reached.
     * O(1) amortised; the promotion cascade only costs on a clock jump.
     */
    peekNext(now?: number): number;
    peekNextKey(now?: number): string | null;
    /** Take the next executable task out of the scheduler and mark it RUNNING. */
    popNext(now?: number): number;
    /**
     * Mark a task complete: release its dependents. O(degree) + O(degree log n)
     * for the heap insertions of newly unblocked tasks.
     */
    complete(idRef: string | number, now?: number): void;
    /** Drain to a full execution plan (topologically valid, tie-broken by key). */
    plan(now?: number): number[];
    get size(): number;
    /** Current logical clock (monotone). Useful for tests and driver code. */
    get now(): number;
    get readyCount(): number;
    get futureCount(): number;
    get blockedCount(): number;
    get edgeCount(): number;
    get doneCount(): number;
    getTask(idRef: string | number): TaskView;
    /** Cheap structural self-audit; O(V + E). Used by tests and by health checks. */
    invariants(): {
        heap: boolean;
        acyclic: boolean;
        queueConsistency: boolean;
    };
    /**
     * Serialise to a compact, transportable snapshot. Arrays instead of objects:
     * ~13 bytes per task plus 8 bytes per edge, so 1M tasks fit in a single payload.
     */
    snapshot(): {
        count: number;
        keys: Array<string | null>;
        priority: number[];
        due: number[];
        status: number[];
        edges: Array<[number, number]>;
        mode: string;
        clock: number;
    };
}
