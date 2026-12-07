import { BinaryHeap } from './heap.js';
import { systemClock } from './clock.js';
import { CycleError, SchedulerError, SchedulerErrorCode as C, } from './errors.js';
// ---------------------------------------------------------------------------
// Internal task states. Terminal outcomes are not states here: terminal tasks
// are purged immediately and their slots recycled (see class docstring).
// ---------------------------------------------------------------------------
const STATE_PENDING = 1;
const STATE_READY = 2;
const STATE_RUNNING = 3;
/** Subtraction-free numeric comparison: safe for ±1.79e308 (no NaN/Inf). */
function cmpNum(a, b) {
    return a === b ? 0 : a < b ? -1 : 1;
}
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
export class TaskScheduler {
    #clock;
    #capacity;
    #onTaskEvent;
    // --- storage -------------------------------------------------------------
    #records = [];
    #idToSlot = new Map();
    #freeSlots = [];
    #nextSeq = 1;
    // --- scheduling structures ------------------------------------------------
    #blocked = new Set();
    #depsOf = new Map();
    #dependentsOf = new Map();
    // --- incremental counters --------------------------------------------------
    #liveCount = 0;
    #pendingCount = 0;
    #readyCount = 0;
    #runningCount = 0;
    #completedTotal = 0;
    #failedTotal = 0;
    #cancelledTotal = 0;
    #disposed = false;
    // --- comparators (declared before the heaps that capture them) ------------
    /** Best-first: priority desc, then earliest runAt, then FIFO. */
    #compareReady = (a, b) => {
        const ra = this.#recordAt(a);
        const rb = this.#recordAt(b);
        if (ra === null || rb === null)
            return ra === rb ? 0 : ra === null ? 1 : -1;
        if (ra.priority !== rb.priority)
            return ra.priority > rb.priority ? -1 : 1;
        if (ra.runAt !== rb.runAt)
            return cmpNum(ra.runAt, rb.runAt);
        return cmpNum(ra.seq, rb.seq);
    };
    /** Time-first: earliest runAt, then priority desc, then FIFO. */
    #compareTime = (a, b) => {
        const ra = this.#recordAt(a);
        const rb = this.#recordAt(b);
        if (ra === null || rb === null)
            return ra === rb ? 0 : ra === null ? 1 : -1;
        if (ra.runAt !== rb.runAt)
            return cmpNum(ra.runAt, rb.runAt);
        if (ra.priority !== rb.priority)
            return ra.priority > rb.priority ? -1 : 1;
        return cmpNum(ra.seq, rb.seq);
    };
    #readyHeap = new BinaryHeap((a, b) => this.#compareReady(a, b));
    #timeHeap = new BinaryHeap((a, b) => this.#compareTime(a, b));
    constructor(options = {}) {
        this.#clock = options.clock ?? systemClock;
        const capacity = options.capacity ?? Number.POSITIVE_INFINITY;
        if (typeof capacity !== 'number' ||
            Number.isNaN(capacity) ||
            capacity < 0 ||
            (capacity !== Number.POSITIVE_INFINITY && !Number.isFinite(capacity))) {
            throw new SchedulerError(C.Validation, `capacity must be a non-negative finite number or Infinity (got ${String(capacity)})`);
        }
        this.#capacity = capacity;
        this.#onTaskEvent = options.onTaskEvent;
    }
    // ===========================================================================
    // Public API — admission
    // ===========================================================================
    /**
     * Add one task. Atomic: on any validation error nothing is inserted.
     * Returns an immutable snapshot of the created task.
     *
     * Complexity: O(1) amortised + O(k) for k dependencies (no cycle check is
     * needed — a new task cannot participate in a cycle; see class docstring).
     */
    addTask(input) {
        return this.#doAdd([input])[0];
    }
    /**
     * Add many tasks in one atomic operation: either all are inserted or none.
     * Dependencies may reference ids from anywhere in the batch (order within
     * the batch is irrelevant) or from previously added live tasks. Duplicate
     * ids (against live tasks or within the batch) and unknown dependencies are
     * rejected before any mutation.
     *
     * Complexity: O(m log n + Σk) for m tasks and their dependency lists.
     */
    addTasks(inputs) {
        this.#doAdd(Array.from(inputs));
    }
    // ===========================================================================
    // Public API — retrieval
    // ===========================================================================
    /**
     * Pop and return the next executable task: highest priority, earliest
     * runAt, then FIFO among ties — restricted to tasks whose dependencies are
     * all resolved and whose runAt has passed. Marks it `running`.
     *
     * Complexity: O(log n) — one refresh sweep (amortised) plus one heap pop.
     * Returns null when nothing is currently eligible; pair with
     * {@link waitTimeMs} to learn how long the caller should wait.
     */
    nextTask() {
        this.#assertAlive();
        this.refresh();
        const slot = this.#readyHeap.pop();
        if (slot === undefined)
            return null;
        const record = this.#records[slot];
        record.state = STATE_RUNNING;
        this.#readyCount--;
        this.#runningCount++;
        this.#emit('started', record.id);
        return this.#viewOf(record);
    }
    /**
     * Peek at the next executable task without consuming it. Refreshes first,
     * so the returned state is current. O(log n) worst case (refresh sweep).
     */
    peekTask() {
        this.#assertAlive();
        this.refresh();
        const slot = this.#readyHeap.peek();
        if (slot === undefined)
            return null;
        const record = this.#recordAt(slot);
        return record === null ? null : this.#viewOf(record);
    }
    /** Snapshot of one live task, or undefined if it does not exist (terminal
     *  tasks are purged). O(1). */
    getTask(id) {
        this.#assertAlive();
        const slot = this.#idToSlot.get(id);
        if (slot === undefined)
            return undefined;
        const record = this.#recordAt(slot);
        return record === null ? undefined : this.#viewOf(record);
    }
    /** Snapshot of every live task, in slot order (not sorted). O(n + slots).
     *  Intended for admin/debug surfaces and tests, not hot paths. */
    listTasks() {
        this.#assertAlive();
        const out = [];
        for (let slot = 0; slot < this.#records.length; slot++) {
            const record = this.#recordAt(slot);
            if (record !== null)
                out.push(this.#viewOf(record));
        }
        return out;
    }
    /**
     * Milliseconds until `nextTask()` could return something:
     *   - 0 if a task is ready now, or the scheduler is empty;
     *   - the delta to the earliest future `runAt` if only future tasks remain;
     *   - Infinity if only dependency-blocked tasks remain (their readiness is
     *     event-driven, not clock-driven, so no finite wait bound exists).
     * O(log n) worst case (refresh sweep).
     */
    waitTimeMs() {
        this.#assertAlive();
        this.refresh();
        if (this.#readyCount > 0)
            return 0;
        if (this.#liveCount === 0)
            return 0;
        if (this.#timeHeap.size > 0) {
            const top = this.#recordAt(this.#timeHeap.peek());
            if (top === null)
                return 0; // defensive; invariant says non-null
            return Math.max(0, top.runAt - this.#clock.now());
        }
        return Number.POSITIVE_INFINITY;
    }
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
    refresh(now = this.#clock.now()) {
        this.#assertAlive();
        while (this.#timeHeap.size > 0) {
            const slot = this.#timeHeap.peek();
            const record = this.#recordAt(slot);
            if (record === null || record.runAt > now)
                break;
            this.#timeHeap.pop();
            const deps = this.#depsOf.get(slot);
            if (deps === undefined || deps.size === 0) {
                record.state = STATE_READY;
                this.#pendingCount--;
                this.#readyCount++;
                this.#readyHeap.push(slot);
            }
            else {
                // Time-eligible but dependency-blocked: joins the blocked set.
                // (Already counted in #pendingCount; no counter change.)
                this.#blocked.add(slot);
            }
        }
    }
    // ===========================================================================
    // Public API — completion & cancellation
    // ===========================================================================
    /**
     * Mark a running task as completed. Unblocks its dependents. Throws
     * INVALID_STATE unless the task is currently running (a ready task must be
     * handed out by `nextTask()` first — the scheduler refuses to fabricate
     * execution history). Terminal tasks are purged, so a second `complete()`
     * throws TASK_NOT_FOUND.
     *
     * Complexity: O(d log n) for d dependents.
     */
    complete(id) {
        this.#assertAlive();
        const slot = this.#lookupSlot(id);
        const record = this.#records[slot];
        if (record.state !== STATE_RUNNING) {
            throw new SchedulerError(C.InvalidState, `Cannot complete task '${id}': state is '${this.#stateLabel(record.state)}', expected 'running'. Call nextTask() first.`);
        }
        this.#finalizeTask(slot, 'completed');
    }
    /** Like {@link complete} but records a failure. Failure does NOT block
     *  dependents — a failed task is terminal and resolved, exactly like
     *  completed/cancelled. (Policy: the scheduler coordinates *order*, not
     *  retry semantics; callers that need retry-on-failure should re-add the
     *  task or model retries explicitly.) O(d log n) for d dependents. */
    fail(id) {
        this.#assertAlive();
        const slot = this.#lookupSlot(id);
        const record = this.#records[slot];
        if (record.state !== STATE_RUNNING) {
            throw new SchedulerError(C.InvalidState, `Cannot fail task '${id}': state is '${this.#stateLabel(record.state)}', expected 'running'.`);
        }
        this.#finalizeTask(slot, 'failed');
    }
    /**
     * Cancel a live task in any state (pending, ready, or running). Removal
     * from scheduling structures is immediate. Cancelling a *running* task does
     * not preempt the worker — it marks the task resolved so dependents proceed
     * and a later `complete()` throws TASK_NOT_FOUND (the id is purged).
     * Cancellation counts as dependency-resolved (see TaskInput.dependsOn).
     *
     * Complexity: O((1 + d + k) log n) for d dependents and k dependencies.
     */
    cancel(id) {
        this.#assertAlive();
        const slot = this.#lookupSlot(id);
        this.#finalizeTask(slot, 'cancelled');
    }
    // ===========================================================================
    // Public API — dynamic updates
    // ===========================================================================
    /**
     * Change a live task's priority. Ready tasks are re-ordered in the ready
     * heap; future-scheduled tasks are re-ordered in the time heap (priority is
     * their tie-breaker); blocked tasks need no structural change (they carry no
     * order). Throws INVALID_STATE for running tasks — their execution already
     * started. O(log n).
     */
    updatePriority(id, priority) {
        this.#assertAlive();
        this.#requireFinite(priority, 'priority');
        const slot = this.#lookupSlot(id);
        const record = this.#records[slot];
        if (record.state === STATE_RUNNING) {
            throw new SchedulerError(C.InvalidState, `Cannot update priority of running task '${id}'.`);
        }
        record.priority = priority;
        if (this.#readyHeap.has(slot)) {
            this.#readyHeap.update(slot);
        }
        else if (this.#timeHeap.has(slot)) {
            this.#timeHeap.update(slot);
        }
        // Blocked tasks: ordering is irrelevant until they unblock; the stored
        // priority is picked up by #reevaluate when they move.
    }
    /**
     * Change a live task's earliest execution time. Moving it into the past can
     * make it immediately ready (if dependencies are resolved); moving it into
     * the future re-schedules it on the time heap. Throws INVALID_STATE for
     * running tasks. O(log n).
     */
    reschedule(id, runAt) {
        this.#assertAlive();
        this.#requireFinite(runAt, 'runAt');
        const slot = this.#lookupSlot(id);
        const record = this.#records[slot];
        if (record.state === STATE_RUNNING) {
            throw new SchedulerError(C.InvalidState, `Cannot reschedule running task '${id}'.`);
        }
        record.runAt = runAt;
        this.#reevaluate(slot);
    }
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
    addDependency(taskId, dependsOnId) {
        this.#assertAlive();
        const aSlot = this.#lookupSlot(taskId);
        const bSlot = this.#lookupSlot(dependsOnId);
        if (taskId === dependsOnId) {
            throw new CycleError([taskId, taskId]);
        }
        const aRecord = this.#records[aSlot];
        if (aRecord.state === STATE_RUNNING) {
            throw new SchedulerError(C.InvalidState, `Cannot add a dependency to running task '${taskId}'.`);
        }
        let aDeps = this.#depsOf.get(aSlot);
        if (aDeps !== undefined && aDeps.has(bSlot)) {
            return; // idempotent no-op
        }
        // Cycle check: would this edge close a loop? Edge semantics: "taskId
        // waits on dependsOnId" adds the arrow dependsOnId → taskId in
        // prerequisite→dependent direction (stored as dependentsOf[dependsOnId] ∋
        // taskId). A cycle exists iff `dependsOnId` already (transitively) waits
        // on `taskId`, i.e. iff `dependsOnId` is reachable from `taskId` by
        // following existing dependents edges. Equivalent mirror: `taskId` is
        // reachable from `dependsOnId` via depsOf edges. We search the dependents
        // graph (taskId → … → dependsOnId); the returned path is the loop body,
        // closed by the rejected edge.
        const path = this.#findPath(aSlot, bSlot);
        if (path !== null) {
            throw new CycleError(path.map((s) => this.#recordAt(s)?.id ?? `#slot-${s}`));
        }
        if (aDeps === undefined) {
            aDeps = new Set();
            this.#depsOf.set(aSlot, aDeps);
        }
        aDeps.add(bSlot);
        let bDependents = this.#dependentsOf.get(bSlot);
        if (bDependents === undefined) {
            bDependents = new Set();
            this.#dependentsOf.set(bSlot, bDependents);
        }
        bDependents.add(aSlot);
        // The task may have been ready; it is no longer eligible.
        this.#reevaluate(aSlot);
    }
    // ===========================================================================
    // Public API — introspection & lifecycle
    // ===========================================================================
    /** O(1) snapshot of incrementally-maintained counters. */
    stats() {
        this.#assertAlive();
        const topSlot = this.#timeHeap.peek();
        const topRecord = topSlot === undefined ? undefined : this.#records[topSlot];
        return {
            liveTasks: this.#liveCount,
            pending: this.#pendingCount,
            ready: this.#readyCount,
            running: this.#runningCount,
            blocked: this.#blocked.size,
            scheduledForFuture: this.#timeHeap.size,
            nextFutureRunAt: topRecord === undefined || topRecord === null ? null : topRecord.runAt,
            completedTotal: this.#completedTotal,
            failedTotal: this.#failedTotal,
            cancelledTotal: this.#cancelledTotal,
            capacity: this.#capacity,
        };
    }
    /** Number of live (non-terminal) tasks. O(1). */
    get size() {
        return this.#liveCount;
    }
    /**
     * Full-graph cycle audit: returns up to 10 cycles (each as a path of task
     * ids) or an empty array when the graph is acyclic. Because every mutation
     * path cycle-checks, an empty result is the *expected* outcome; this API
     * exists as a defence-in-depth assertion for operators and tests (and would
     * catch corruption introduced by future refactors).
     *
     * Complexity: O(V + E) per audit (iterative DFS with colours).
     */
    detectCycles() {
        this.#assertAlive();
        const MAX_CYCLES = 10;
        const cycles = [];
        const n = this.#records.length;
        const color = new Uint8Array(n); // 0 = unvisited, 1 = on stack, 2 = done
        for (let start = 0; start < n && cycles.length < MAX_CYCLES; start++) {
            if (this.#recordAt(start) === null || color[start] !== 0)
                continue;
            // Iterative DFS; the stack *is* the current path (single-descent
            // variant), so a grey hit yields the cycle by slicing the stack.
            const stackSlots = [start];
            const stackChildren = [
                Array.from(this.#dependentsOf.get(start) ?? []),
            ];
            const stackIdx = [0];
            color[start] = 1;
            let found = null;
            while (stackSlots.length > 0) {
                const i = stackSlots.length - 1;
                const children = stackChildren[i];
                if (stackIdx[i] >= children.length) {
                    const popped = stackSlots.pop();
                    color[popped] = 2;
                    stackChildren.pop();
                    stackIdx.pop();
                    continue;
                }
                const child = children[stackIdx[i]];
                stackIdx[i] = stackIdx[i] + 1;
                if (this.#recordAt(child) === null)
                    continue; // defensive: edges are live-only
                const childColor = color[child];
                if (childColor === 1) {
                    const from = stackSlots.indexOf(child);
                    found = stackSlots.slice(from).concat(child);
                    break;
                }
                if (childColor === 0) {
                    color[child] = 1;
                    stackSlots.push(child);
                    stackChildren.push(Array.from(this.#dependentsOf.get(child) ?? []));
                    stackIdx.push(0);
                }
            }
            if (found !== null) {
                cycles.push(found.map((s) => this.#recordAt(s)?.id ?? `#slot-${s}`));
            }
        }
        return cycles;
    }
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
    validate() {
        this.#assertAlive();
        const violations = [];
        const fail = (msg) => {
            if (violations.length < 50)
                violations.push(msg);
        };
        // Per-record structural checks.
        let live = 0;
        let pending = 0;
        let ready = 0;
        let running = 0;
        const seenIds = new Set();
        for (let slot = 0; slot < this.#records.length; slot++) {
            const record = this.#recordAt(slot);
            if (record === null) {
                if (this.#readyHeap.has(slot) ||
                    this.#timeHeap.has(slot) ||
                    this.#blocked.has(slot)) {
                    fail(`slot ${slot} is free but referenced by a scheduling structure`);
                }
                continue;
            }
            live++;
            if (record.slot !== slot)
                fail(`record '${record.id}' has mismatched slot field ${record.slot}`);
            if (this.#idToSlot.get(record.id) !== slot)
                fail(`id→slot map inconsistent for '${record.id}'`);
            if (seenIds.has(record.id))
                fail(`duplicate live id '${record.id}'`);
            seenIds.add(record.id);
            if (!Number.isFinite(record.priority))
                fail(`task '${record.id}' has non-finite priority`);
            if (!Number.isFinite(record.runAt))
                fail(`task '${record.id}' has non-finite runAt`);
            if (record.state !== STATE_PENDING &&
                record.state !== STATE_READY &&
                record.state !== STATE_RUNNING) {
                fail(`task '${record.id}' has invalid internal state ${record.state}`);
            }
            if (record.state === STATE_READY) {
                ready++;
                if (!this.#readyHeap.has(slot))
                    fail(`READY task '${record.id}' is not in the ready heap`);
            }
            else if (record.state === STATE_PENDING) {
                pending++;
                const inReady = this.#readyHeap.has(slot);
                const inTime = this.#timeHeap.has(slot);
                const inBlocked = this.#blocked.has(slot);
                const memberships = (inReady ? 1 : 0) + (inTime ? 1 : 0) + (inBlocked ? 1 : 0);
                if (memberships === 0)
                    fail(`PENDING task '${record.id}' is not scheduled anywhere`);
                if (memberships > 1)
                    fail(`PENDING task '${record.id}' is in ${memberships} structures`);
                if (inBlocked) {
                    const deps = this.#depsOf.get(slot);
                    if (deps === undefined || deps.size === 0) {
                        fail(`blocked task '${record.id}' has no unresolved dependencies`);
                    }
                }
            }
            else {
                // STATE_RUNNING
                running++;
                if (this.#readyHeap.has(slot) ||
                    this.#timeHeap.has(slot) ||
                    this.#blocked.has(slot)) {
                    fail(`RUNNING task '${record.id}' is still in a scheduling structure`);
                }
            }
            // Dependency edge integrity (both directions mirrored, no self-edges,
            // no references to purged slots).
            const deps = this.#depsOf.get(slot);
            if (deps !== undefined) {
                for (const depSlot of deps) {
                    if (depSlot === slot)
                        fail(`task '${record.id}' depends on itself`);
                    if (this.#records[depSlot] === null) {
                        fail(`task '${record.id}' depends on purged slot ${depSlot}`);
                        continue;
                    }
                    const back = this.#dependentsOf.get(depSlot);
                    if (back === undefined || !back.has(slot)) {
                        fail(`dependency edge '${record.id}' → slot ${depSlot} is not mirrored in dependents`);
                    }
                }
            }
            const dependents = this.#dependentsOf.get(slot);
            if (dependents !== undefined) {
                for (const depSlot of dependents) {
                    if (this.#records[depSlot] === null) {
                        fail(`slot ${slot} lists dependent slot ${depSlot} which is purged`);
                        continue;
                    }
                    const back = this.#depsOf.get(depSlot);
                    if (back === undefined || !back.has(slot)) {
                        fail(`dependent edge slot ${slot} → '${depSlot}' is not mirrored in deps`);
                    }
                }
            }
        }
        // Heap ordering.
        this.#auditHeapOrder(this.#readyHeap, this.#compareReady, 'ready-heap', fail);
        this.#auditHeapOrder(this.#timeHeap, this.#compareTime, 'time-heap', fail);
        // Counter accuracy (recomputed independently).
        if (live !== this.#liveCount)
            fail(`liveCount ${this.#liveCount} ≠ recomputed ${live}`);
        if (pending !== this.#pendingCount)
            fail(`pendingCount ${this.#pendingCount} ≠ recomputed ${pending}`);
        if (ready !== this.#readyCount)
            fail(`readyCount ${this.#readyCount} ≠ recomputed ${ready}`);
        if (running !== this.#runningCount)
            fail(`runningCount ${this.#runningCount} ≠ recomputed ${running}`);
        if (this.#idToSlot.size !== live)
            fail(`idToSlot size ${this.#idToSlot.size} ≠ live ${live}`);
        if (this.#blocked.size !== pending - this.#timeHeap.size) {
            // pending = time-waiting + blocked (both live, both counted in pending)
            fail(`blocked size ${this.#blocked.size} ≠ pending - future ${pending - this.#timeHeap.size}`);
        }
        if (violations.length > 0) {
            const shown = violations.slice(0, 10).join('; ');
            throw new SchedulerError(C.Internal, `Scheduler invariant violations (${violations.length}${violations.length >= 50 ? '+' : ''}): ${shown}`);
        }
    }
    /**
     * Release all state and mark the scheduler disposed. Subsequent calls throw
     * DISPOSED. O(slots). Useful for tests and graceful shutdown.
     */
    dispose() {
        this.#records.length = 0;
        this.#idToSlot.clear();
        this.#freeSlots.length = 0;
        this.#readyHeap.clear();
        this.#timeHeap.clear();
        this.#blocked.clear();
        this.#depsOf.clear();
        this.#dependentsOf.clear();
        this.#liveCount = 0;
        this.#pendingCount = 0;
        this.#readyCount = 0;
        this.#runningCount = 0;
        this.#disposed = true;
    }
    // ===========================================================================
    // Internals — insertion
    // ===========================================================================
    /** Shared implementation of addTask/addTasks. Two-phase: validate/resolve
     *  everything first (no mutation), then insert. This is what makes batch
     *  adds atomic. */
    #doAdd(inputs) {
        this.#assertAlive();
        if (inputs.length === 0)
            return [];
        const now = this.#clock.now();
        const batchIds = new Set();
        const validated = [];
        for (const input of inputs) {
            if (input === null || typeof input !== 'object') {
                throw new SchedulerError(C.Validation, 'Task input must be an object');
            }
            const id = input.id;
            if (typeof id !== 'string' || id.length === 0) {
                throw new SchedulerError(C.Validation, 'Task id must be a non-empty string');
            }
            if (this.#idToSlot.has(id) || batchIds.has(id)) {
                throw new SchedulerError(C.DuplicateId, `Task '${id}' already exists`);
            }
            const priority = input.priority === undefined ? 0 : input.priority;
            this.#requireFinite(priority, `priority of task '${id}'`);
            const runAt = input.runAt === undefined ? now : input.runAt;
            this.#requireFinite(runAt, `runAt of task '${id}'`);
            const rawDeps = input.dependsOn ?? [];
            if (!Array.isArray(rawDeps)) {
                throw new SchedulerError(C.Validation, `dependsOn of task '${id}' must be an array of ids`);
            }
            const depIds = [];
            const seenDeps = new Set();
            for (const dep of rawDeps) {
                if (typeof dep !== 'string' || dep.length === 0) {
                    throw new SchedulerError(C.Validation, `dependsOn entries of task '${id}' must be non-empty strings`);
                }
                if (dep === id) {
                    // Self-dependency is a trivial cycle; rejected up front.
                    throw new CycleError([id, id]);
                }
                if (!seenDeps.has(dep)) {
                    seenDeps.add(dep);
                    depIds.push(dep);
                }
            }
            batchIds.add(id);
            validated.push({ input, id, priority, runAt, depIds });
        }
        if (this.#liveCount + validated.length > this.#capacity) {
            throw new SchedulerError(C.CapacityExceeded, `Cannot add ${validated.length} task(s): ${this.#liveCount} live + ${validated.length} > capacity ${this.#capacity}`);
        }
        for (const v of validated) {
            for (const depId of v.depIds) {
                if (!this.#idToSlot.has(depId) && !batchIds.has(depId)) {
                    throw new SchedulerError(C.TaskNotFound, `Dependency '${depId}' of task '${v.id}' not found`);
                }
            }
        }
        // --- Phase 2: insert (cannot fail after phase 1) --------------------------
        // 2a. Allocate slots + records for the whole batch FIRST, so dependency
        //     wiring can reference any batch entry regardless of input order.
        const batchSlot = new Map();
        for (const v of validated) {
            const slot = this.#allocSlot();
            const record = {
                slot,
                id: v.id,
                priority: v.priority,
                runAt: v.runAt,
                seq: this.#nextSeq++,
                createdAt: now,
                payload: v.input.payload,
                state: STATE_PENDING,
            };
            this.#records[slot] = record;
            this.#idToSlot.set(v.id, slot);
            batchSlot.set(v.id, slot);
            this.#liveCount++;
            this.#pendingCount++;
        }
        // 2b. Wire dependency edges (every referenced slot now exists).
        for (const v of validated) {
            if (v.depIds.length === 0)
                continue;
            const slot = this.#idToSlot.get(v.id);
            const depSet = new Set();
            this.#depsOf.set(slot, depSet);
            for (const depId of v.depIds) {
                const depSlot = batchSlot.get(depId) ?? this.#idToSlot.get(depId);
                if (depSlot === undefined) {
                    // Unreachable: phase 1 resolved every dep id against the live map
                    // and the batch. Guard against future refactors instead of trusting
                    // a cast.
                    throw new SchedulerError(C.Internal, `unresolved dependency '${depId}' of task '${v.id}'`);
                }
                depSet.add(depSlot);
                let dependents = this.#dependentsOf.get(depSlot);
                if (dependents === undefined) {
                    dependents = new Set();
                    this.#dependentsOf.set(depSlot, dependents);
                }
                dependents.add(slot);
            }
        }
        // Placement + events.
        const views = [];
        for (const v of validated) {
            const slot = this.#idToSlot.get(v.id);
            const record = this.#records[slot];
            this.#place(record);
            this.#emit('added', v.id);
            views.push(this.#viewOf(record));
        }
        return views;
    }
    /** Put a freshly-added (or newly-eligible) PENDING task into its structure.
     *  Caller guarantees: state === PENDING, not in any structure. */
    #place(record) {
        const now = this.#clock.now();
        const deps = this.#depsOf.get(record.slot);
        const hasDeps = deps !== undefined && deps.size > 0;
        if (!hasDeps && record.runAt <= now) {
            record.state = STATE_READY;
            this.#pendingCount--;
            this.#readyCount++;
            this.#readyHeap.push(record.slot);
        }
        else if (record.runAt > now) {
            this.#timeHeap.push(record.slot);
        }
        else {
            this.#blocked.add(record.slot);
        }
    }
    /**
     * Re-derive a live task's structure membership after its eligibility
     * changed (dependency resolved/added, runAt changed). Detaches it from
     * whatever structure holds it, then re-places it. Counters are normalised
     * through PENDING. Never touches RUNNING tasks (defensive guard).
     */
    #reevaluate(slot) {
        const record = this.#recordAt(slot);
        if (record === null || record.state === STATE_RUNNING)
            return;
        const wasReady = this.#readyHeap.remove(slot);
        this.#timeHeap.remove(slot);
        const wasBlocked = this.#blocked.delete(slot);
        if (wasReady) {
            this.#readyCount--;
            this.#pendingCount++;
        }
        record.state = STATE_PENDING;
        const now = this.#clock.now();
        const deps = this.#depsOf.get(slot);
        const hasDeps = deps !== undefined && deps.size > 0;
        if (!hasDeps && record.runAt <= now) {
            record.state = STATE_READY;
            this.#pendingCount--;
            this.#readyCount++;
            this.#readyHeap.push(slot);
            if (wasBlocked)
                this.#emit('unblocked', record.id);
        }
        else if (record.runAt > now) {
            this.#timeHeap.push(slot);
        }
        else {
            this.#blocked.add(slot);
        }
    }
    /** Terminalise a task: detach, unblock dependents, clean edges, purge. */
    #finalizeTask(slot, kind) {
        const record = this.#recordAt(slot);
        if (record === null)
            return; // defensive
        const id = record.id;
        // 1. Detach from scheduling structures + fix counters.
        if (this.#readyHeap.remove(slot)) {
            this.#readyCount--;
        }
        else if (this.#timeHeap.remove(slot)) {
            this.#pendingCount--;
        }
        else if (this.#blocked.delete(slot)) {
            this.#pendingCount--;
        }
        else if (record.state === STATE_RUNNING) {
            this.#runningCount--;
        }
        // Emit the terminal event *before* unblocking dependents so observers see
        // cause-then-effect ordering ('completed:x' precedes 'unblocked:y').
        this.#emit(kind, id);
        // 2. Unblock dependents: drop this task from their dependency sets and
        //    re-derive their eligibility. (Iterate a copy — reevaluate mutates
        //    structures, and defensive clarity beats micro-allocation here.)
        const dependents = this.#dependentsOf.get(slot);
        if (dependents !== undefined) {
            for (const depSlot of Array.from(dependents)) {
                const depDeps = this.#depsOf.get(depSlot);
                if (depDeps !== undefined)
                    depDeps.delete(slot);
                this.#reevaluate(depSlot);
            }
        }
        // 3. Remove this task's incoming edges so purged/recycled slots can never
        //    be mistaken for live dependencies (critical for slot recycling).
        const myDeps = this.#depsOf.get(slot);
        if (myDeps !== undefined) {
            for (const depSlot of myDeps) {
                const depDependents = this.#dependentsOf.get(depSlot);
                if (depDependents !== undefined) {
                    depDependents.delete(slot);
                    if (depDependents.size === 0)
                        this.#dependentsOf.delete(depSlot);
                }
            }
            this.#depsOf.delete(slot);
        }
        this.#dependentsOf.delete(slot);
        // 4. Purge: drop the record, free the slot, retire the id.
        this.#records[slot] = null;
        this.#idToSlot.delete(id);
        this.#freeSlots.push(slot);
        this.#liveCount--;
        if (kind === 'completed')
            this.#completedTotal++;
        else if (kind === 'failed')
            this.#failedTotal++;
        else
            this.#cancelledTotal++;
    }
    // ===========================================================================
    // Internals — graph helpers
    // ===========================================================================
    /**
     * Iterative DFS over "dependents" edges. Returns the path of slots from
     * `from` to `target` (inclusive) if target is reachable, else null.
     * Iterative on purpose: dependency chains can be ~1M deep and recursion
     * would blow the stack. The stack doubles as the current path (single-
     * descent DFS), which makes cycle-path extraction a simple slice.
     */
    #findPath(from, target) {
        if (from === target)
            return [from];
        const visited = new Set([from]);
        const stackSlots = [from];
        const stackChildren = [Array.from(this.#dependentsOf.get(from) ?? [])];
        const stackIdx = [0];
        while (stackSlots.length > 0) {
            const i = stackSlots.length - 1;
            const children = stackChildren[i];
            if (stackIdx[i] >= children.length) {
                stackSlots.pop();
                stackChildren.pop();
                stackIdx.pop();
                continue;
            }
            const child = children[stackIdx[i]];
            stackIdx[i] = stackIdx[i] + 1;
            if (child === target) {
                stackSlots.push(child);
                return stackSlots.slice();
            }
            if (!visited.has(child)) {
                visited.add(child);
                stackSlots.push(child);
                stackChildren.push(Array.from(this.#dependentsOf.get(child) ?? []));
                stackIdx.push(0);
            }
        }
        return null;
    }
    #auditHeapOrder(heap, compare, label, fail) {
        const items = heap.toArray();
        for (let i = 1; i < items.length; i++) {
            const parent = (i - 1) >> 1;
            if (compare(items[i], items[parent]) < 0) {
                fail(`${label} order violated at index ${i} (slot ${items[i]} above parent slot ${items[parent]})`);
            }
        }
    }
    // ===========================================================================
    // Internals — small helpers
    // ===========================================================================
    #allocSlot() {
        const recycled = this.#freeSlots.pop();
        if (recycled !== undefined)
            return recycled;
        return this.#records.push(null) - 1;
    }
    #recordAt(slot) {
        return slot >= 0 && slot < this.#records.length
            ? (this.#records[slot] ?? null)
            : null;
    }
    #lookupSlot(id) {
        const slot = this.#idToSlot.get(id);
        if (slot === undefined) {
            throw new SchedulerError(C.TaskNotFound, `Task '${id}' not found. Terminal tasks are purged on completion; consult stats() totals and task events for history.`);
        }
        return slot;
    }
    #viewOf(record) {
        const deps = this.#depsOf.get(record.slot);
        return {
            id: record.id,
            priority: record.priority,
            runAt: record.runAt,
            createdAt: record.createdAt,
            ...(record.payload !== undefined ? { payload: record.payload } : {}),
            dependencies: deps !== undefined && deps.size > 0
                ? Array.from(deps, (s) => this.#recordAt(s)?.id ?? `#slot-${s}`)
                : [],
            state: record.state === STATE_READY
                ? 'ready'
                : record.state === STATE_RUNNING
                    ? 'running'
                    : 'pending',
        };
    }
    #stateLabel(state) {
        return state === STATE_READY ? 'ready' : state === STATE_RUNNING ? 'running' : 'pending';
    }
    #requireFinite(value, label) {
        if (typeof value !== 'number' || !Number.isFinite(value)) {
            throw new SchedulerError(C.Validation, `${label} must be a finite number (got ${String(value)})`);
        }
    }
    #assertAlive() {
        if (this.#disposed) {
            throw new SchedulerError(C.Disposed, 'Scheduler has been disposed');
        }
    }
    #emit(type, taskId) {
        const callback = this.#onTaskEvent;
        if (callback === undefined)
            return;
        try {
            callback({ type, taskId, at: this.#clock.now() });
        }
        catch {
            // Observers must never break scheduling. Documented contract: the
            // callback is advisory; failures are intentionally swallowed.
        }
    }
}
//# sourceMappingURL=scheduler.js.map