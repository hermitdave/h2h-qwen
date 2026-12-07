"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MillionTaskScheduler = exports.InvalidStateError = exports.CycleError = exports.Status = void 0;
const heap_1 = require("./heap");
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
exports.Status = {
    PENDING: 0, // deps unsatisfied
    READY: 1, // dep-free, timestamp reached, sits in `ready`
    FUTURE: 2, // dep-free, timestamp not reached, sits in `future`
    RUNNING: 3,
    DONE: 4,
    CANCELLED: 5,
};
class CycleError extends Error {
    path;
    constructor(message, path) {
        super(message);
        this.name = 'CycleError';
        this.path = path;
    }
}
exports.CycleError = CycleError;
/** Thrown when an operation is invalid for the task's current state. */
class InvalidStateError extends Error {
    constructor(message) {
        super(message);
        this.name = 'InvalidStateError';
    }
}
exports.InvalidStateError = InvalidStateError;
// "no more entries" sentinel for the adjacency linked lists. Task ids and edge
// slots are non-negative, so -1 is unambiguous. (Note: 0xffffffff would NOT
// work here — Int32Array stores it as -1, and `e !== 0xffffffff` would then
// always be true, producing infinite traversals.)
const NO_CHILDREN = -1;
class MillionTaskScheduler {
    cap;
    count = 0;
    // --- SoA task store ---
    prio;
    due;
    status;
    blocked; // unsatisfied prerequisite count
    depth; // longest prerequisite chain; invariant: depth[u] > depth[p] for every edge u -> p
    keyOf = []; // id -> key, for snapshot/reporting
    keyIndex = new Map(); // key -> id, O(1) resolution
    // --- adjacency (linked lists through flat arrays) ---
    depHead; // task -> its prerequisites
    depTo;
    depNext;
    depUsed = 0;
    depentHead; // prerequisite -> dependents
    depentTo;
    depentNext;
    depentUsed = 0;
    // --- queues ---
    ready;
    future;
    // --- DFS scratch (no per-call allocation) ---
    stamp; // scratch: +seq = DOWN frontier, -seq = UP frontier
    stampSeq = 0;
    stackDown;
    stackUp;
    mode;
    cascadeCancel;
    clock = 0; // logical time, monotonically advanced by `now` arguments
    completedCount = 0;
    constructor(options = {}) {
        const cap = options.capacity ?? 1_000_000;
        const ec = options.edgeCapacity ?? 2_000_000;
        this.cap = cap;
        this.prio = new Int32Array(cap);
        this.due = new Float64Array(cap);
        this.status = new Uint8Array(cap);
        this.blocked = new Int32Array(cap);
        this.depth = new Int32Array(cap);
        this.depHead = new Int32Array(cap);
        this.depHead.fill(NO_CHILDREN);
        this.depentHead = new Int32Array(cap);
        this.depentHead.fill(NO_CHILDREN);
        this.depTo = new Int32Array(ec);
        this.depNext = new Int32Array(ec);
        this.depentTo = new Int32Array(ec);
        this.depentNext = new Int32Array(ec);
        this.stamp = new Int32Array(cap);
        const sc = Math.max(1024, options.dfsStackCapacity ?? 1024);
        this.stackDown = new Int32Array(sc);
        this.stackUp = new Int32Array(sc);
        this.mode = options.mode ?? 'priority';
        this.cascadeCancel = options.cascadeCancel ?? false;
        const priorityKey = (a, b) => {
            const pa = this.prio[a];
            const pb = this.prio[b];
            if (this.mode === 'priority') {
                if (pa !== pb)
                    return pa > pb; // higher number = more urgent
                const da = this.due[a];
                const db = this.due[b];
                if (da !== db)
                    return da < db;
                return a < b;
            }
            const da = this.due[a];
            const db = this.due[b];
            if (da !== db)
                return da < db;
            if (pa !== pb)
                return pa > pb;
            return a < b;
        };
        const timeKey = (a, b) => {
            const da = this.due[a];
            const db = this.due[b];
            if (da !== db)
                return da < db;
            return a < b;
        };
        this.ready = new heap_1.IndexedHeap(Math.max(16, cap), priorityKey);
        this.future = new heap_1.IndexedHeap(Math.max(16, cap), timeKey);
    }
    // ---------------------------------------------------------------- capacity
    ensureCapacity(needed) {
        if (needed <= this.cap)
            return;
        let next = this.cap * 2;
        while (next < needed)
            next *= 2;
        const growU32 = (src, fill) => {
            const out = new Int32Array(next);
            if (fill !== 0)
                out.fill(fill);
            out.set(src);
            return out;
        };
        this.prio = growU32(this.prio, 0);
        this.due = (() => {
            const out = new Float64Array(next);
            out.set(this.due);
            return out;
        })();
        this.status = (() => {
            const out = new Uint8Array(next);
            out.set(this.status);
            return out;
        })();
        this.blocked = growU32(this.blocked, 0);
        this.depth = growU32(this.depth, 0);
        this.depHead = growU32(this.depHead, NO_CHILDREN);
        this.depentHead = growU32(this.depentHead, NO_CHILDREN);
        this.stamp = growU32(this.stamp, 0);
        this.ready.grow(next);
        this.future.grow(next);
        this.cap = next;
    }
    growEdges() {
        if (this.depUsed + 1 < this.depTo.length && this.depentUsed + 1 < this.depentTo.length)
            return;
        const next = Math.max(1024, this.depTo.length * 2);
        const aTo = new Int32Array(next);
        aTo.set(this.depTo);
        const aNext = new Int32Array(next);
        aNext.set(this.depNext);
        const bTo = new Int32Array(next);
        bTo.set(this.depentTo);
        const bNext = new Int32Array(next);
        bNext.set(this.depentNext);
        this.depTo = aTo;
        this.depNext = aNext;
        this.depentTo = bTo;
        this.depentNext = bNext;
    }
    // ---------------------------------------------------------------- identity
    resolve(ref) {
        if (typeof ref === 'number') {
            if (ref < 0 || ref >= this.count)
                throw new RangeError(`Unknown task id ${ref}`);
            return ref;
        }
        const id = this.keyIndex.get(ref);
        if (id === undefined)
            throw new RangeError(`Unknown task key ${ref}`);
        return id;
    }
    hasKey(key) {
        return this.keyIndex.has(key);
    }
    // ---------------------------------------------------------------- creation
    /**
     * Create a task. O(1) plus one heap sift (O(log n)) if it starts dep-free.
     */
    addTask(spec, at = this.clock) {
        if (spec.key !== undefined && this.hasKey(spec.key)) {
            throw new RangeError(`Duplicate task key ${spec.key}`);
        }
        if (this.count >= this.cap)
            this.ensureCapacity(this.count + 1);
        const id = this.count++;
        if (spec.key !== undefined)
            this.keyIndex.set(spec.key, id);
        this.keyOf.push(spec.key ?? null);
        this.prio[id] = spec.priority ?? 0;
        this.due[id] = spec.due ?? at;
        this.status[id] = exports.Status.PENDING;
        this.blocked[id] = 0;
        this.depth[id] = 0;
        if (this.due[id] > this.clock) {
            this.future.insert(id);
            this.status[id] = exports.Status.FUTURE;
        }
        else {
            this.ready.insert(id);
            this.status[id] = exports.Status.READY;
        }
        return id;
    }
    // ---------------------------------------------------------------- edges
    hasDep(id, dep) {
        for (let e = this.depHead[id]; e !== NO_CHILDREN; e = this.depNext[e]) {
            if (this.depTo[e] === dep)
                return true;
        }
        return false;
    }
    pushEdge(from, to) {
        this.growEdges();
        const a = this.depUsed++;
        this.depTo[a] = to;
        this.depNext[a] = this.depHead[from];
        this.depHead[from] = a;
        const b = this.depentUsed++;
        this.depentTo[b] = from;
        this.depentNext[b] = this.depentHead[to];
        this.depentHead[to] = b;
    }
    /** Remove `id -> dep` from both adjacency lists. Returns true if it existed. */
    unlinkEdge(id, dep) {
        let prev = NO_CHILDREN;
        for (let e = this.depHead[id]; e !== NO_CHILDREN; e = this.depNext[e]) {
            if (this.depTo[e] === dep) {
                const nxt = this.depNext[e];
                if (prev === NO_CHILDREN)
                    this.depHead[id] = nxt;
                else
                    this.depNext[prev] = nxt;
                break;
            }
            prev = e;
        }
        let prev2 = NO_CHILDREN;
        for (let f = this.depentHead[dep]; f !== NO_CHILDREN; f = this.depentNext[f]) {
            if (this.depentTo[f] === id) {
                const nxt = this.depentNext[f];
                if (prev2 === NO_CHILDREN)
                    this.depentHead[dep] = nxt;
                else
                    this.depentNext[prev2] = nxt;
                break;
            }
            prev2 = f;
        }
        return true;
    }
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
    cycleExists(id, dep) {
        const seq = ++this.stampSeq;
        let topD = 0;
        let topU = 0;
        if (this.stackDown.length < this.cap + 2) {
            this.stackDown = new Int32Array(Math.max(1024, this.cap + 2));
            this.stackUp = new Int32Array(Math.max(1024, this.cap + 2));
        }
        this.stackDown[topD++] = dep;
        this.stackUp[topU++] = id;
        this.stamp[dep] = seq;
        this.stamp[id] = -seq;
        while (topD > 0 && topU > 0) {
            if (topD < topU) {
                const cur = this.stackDown[--topD];
                for (let e = this.depHead[cur]; e !== NO_CHILDREN; e = this.depNext[e]) {
                    const nxt = this.depTo[e];
                    if (this.status[nxt] === exports.Status.DONE || this.status[nxt] === exports.Status.CANCELLED)
                        continue;
                    const mark = this.stamp[nxt];
                    if (mark === -seq)
                        return true; // frontiers met -> path dep -> ... -> id
                    if (mark === seq)
                        continue;
                    this.stamp[nxt] = seq;
                    if (topD >= this.stackDown.length) {
                        this.stackDown = new Int32Array(this.stackDown.length * 2);
                        this.stackUp = new Int32Array(this.stackUp.length * 2);
                    }
                    this.stackDown[topD++] = nxt;
                }
            }
            else {
                const cur = this.stackUp[--topU];
                for (let f = this.depentHead[cur]; f !== NO_CHILDREN; f = this.depentNext[f]) {
                    const nxt = this.depentTo[f];
                    if (this.status[nxt] === exports.Status.DONE || this.status[nxt] === exports.Status.CANCELLED)
                        continue;
                    const mark = this.stamp[nxt];
                    if (mark === seq)
                        return true; // frontiers met -> cycle
                    if (mark === -seq)
                        continue;
                    this.stamp[nxt] = -seq;
                    if (topU >= this.stackUp.length) {
                        this.stackDown = new Int32Array(this.stackDown.length * 2);
                        this.stackUp = new Int32Array(this.stackUp.length * 2);
                    }
                    this.stackUp[topU++] = nxt;
                }
            }
        }
        return false;
    }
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
    addDependency(idRef, depRef) {
        const id = this.resolve(idRef);
        const dep = this.resolve(depRef);
        if (id === dep)
            throw new CycleError(`Task ${id} cannot depend on itself`, [id, id]);
        if (this.status[dep] === exports.Status.DONE)
            return false; // already satisfied
        if (this.status[dep] === exports.Status.CANCELLED) {
            throw new Error(`Dependency ${dep} is cancelled; ${id} can never execute`);
        }
        if (this.hasDep(id, dep))
            return false; // duplicate edge
        if (this.depth[dep] >= this.depth[id]) {
            if (this.depth[dep] > this.depth[id] && this.cycleExists(id, dep)) {
                throw new CycleError(`Adding ${id} -> ${dep} creates a dependency cycle`, [id, dep]);
            }
            // Acyclic, but the new edge would break the depth invariant, so lift
            // `id` above `dep` and push the increase to everything that requires it.
            this.depth[id] = this.depth[dep] + 1;
            const work = [id];
            while (work.length > 0) {
                const cur = work.pop();
                const dp = this.depth[cur];
                for (let e = this.depentHead[cur]; e !== NO_CHILDREN; e = this.depentNext[e]) {
                    const d = this.depentTo[e];
                    if (this.status[d] === exports.Status.DONE || this.status[d] === exports.Status.CANCELLED)
                        continue;
                    if (dp + 1 > this.depth[d]) {
                        this.depth[d] = dp + 1;
                        if (this.depth[d] > this.count + 1)
                            throw new Error('Depth propagation overflow (cycle?)');
                        work.push(d);
                    }
                }
            }
        }
        this.pushEdge(id, dep);
        this.blocked[id] += 1;
        if (this.status[id] === exports.Status.READY || this.status[id] === exports.Status.FUTURE) {
            // It was executable; now it is blocked again.
            this.ready.remove(id);
            this.future.remove(id);
            this.status[id] = exports.Status.PENDING;
        }
        return true;
    }
    removeDependency(idRef, depRef, now = this.clock) {
        const id = this.resolve(idRef);
        const dep = this.resolve(depRef);
        if (!this.hasDep(id, dep))
            return false;
        this.unlinkEdge(id, dep);
        // `blocked` counts only *unsatisfied* prerequisites. A DONE prerequisite was
        // already decremented when it completed, so removing that edge must not
        // decrement again (that would under-block and let a task run too early).
        if (this.status[dep] !== exports.Status.DONE) {
            this.blocked[id] -= 1;
            if (this.blocked[id] === 0)
                this.place(id, now);
        }
        return true;
    }
    /**
     * Whole-graph acyclicity check over the *live* subgraph (Kahn). O(V + E).
     *
     * Scope: DONE and CANCELLED prerequisites are excluded, because a non-executable
     * node can never be re-run, so a cycle through it cannot cause a runtime deadlock.
     * A task whose only remaining prerequisite is CANCELLED is *unsatisfiable* rather
     * than cyclic — that is reported by `unsatisfiable()` instead.
     */
    isAcyclic() {
        const live = (s) => s === exports.Status.PENDING || s === exports.Status.READY || s === exports.Status.FUTURE || s === exports.Status.RUNNING;
        const indeg = new Int32Array(this.count);
        let liveCount = 0;
        for (let i = 0; i < this.count; i++) {
            if (!live(this.status[i]))
                continue;
            liveCount++;
            for (let e = this.depHead[i]; e !== NO_CHILDREN; e = this.depNext[e]) {
                if (live(this.status[this.depTo[e]]))
                    indeg[i] += 1;
            }
        }
        const q = new Int32Array(liveCount || 1);
        let head = 0;
        let tail = 0;
        for (let i = 0; i < this.count; i++)
            if (live(this.status[i]) && indeg[i] === 0)
                q[tail++] = i;
        let processed = 0;
        while (head < tail) {
            const cur = q[head++];
            processed++;
            for (let e = this.depentHead[cur]; e !== NO_CHILDREN; e = this.depentNext[e]) {
                const d = this.depentTo[e];
                if (!live(this.status[d]))
                    continue;
                indeg[d] -= 1;
                if (indeg[d] === 0)
                    q[tail++] = d;
            }
        }
        return processed === liveCount;
    }
    /** Tasks that can never execute: blocked by a DONE-less, CANCELLED prerequisite. */
    unsatisfiable() {
        const out = [];
        for (let i = 0; i < this.count; i++) {
            if (this.status[i] !== exports.Status.PENDING)
                continue;
            for (let e = this.depHead[i]; e !== NO_CHILDREN; e = this.depNext[e]) {
                if (this.status[this.depTo[e]] === exports.Status.CANCELLED) {
                    out.push(i);
                    break;
                }
            }
        }
        return out;
    }
    // ---------------------------------------------------------------- placement
    /**
     * Put a dep-free task into the correct queue. `at` decides the time gate.
     * Three cases matter: (a) cross-queue moves when the due time crosses `at`,
     * (b) insertion of a newly unblocked task, and (c) a task that stays in the
     * SAME queue but whose `due` changed — that still needs a re-heap, because
     * the ready queue is ordered by (priority, due) and the future queue by due.
     * Skipping (c) is the classic stale-heap bug: the array remains a heap but
     * the root is no longer the true best task.
     */
    place(id, at) {
        if (this.blocked[id] !== 0) {
            this.status[id] = exports.Status.PENDING;
            return;
        }
        if (this.due[id] <= at) {
            if (this.future.has(id)) {
                this.future.remove(id);
                this.ready.insert(id);
                this.status[id] = exports.Status.READY;
            }
            else if (this.ready.has(id)) {
                this.ready.update(id);
                this.status[id] = exports.Status.READY;
            }
            else {
                this.ready.insert(id);
                this.status[id] = exports.Status.READY;
            }
        }
        else {
            if (this.ready.has(id)) {
                this.ready.remove(id);
                this.future.insert(id);
                this.status[id] = exports.Status.FUTURE;
            }
            else if (this.future.has(id)) {
                this.future.update(id);
                this.status[id] = exports.Status.FUTURE;
            }
            else {
                this.future.insert(id);
                this.status[id] = exports.Status.FUTURE;
            }
        }
    }
    // ---------------------------------------------------------------- dynamic updates
    setPriority(idRef, priority) {
        const id = this.resolve(idRef);
        if (this.status[id] === exports.Status.DONE || this.status[id] === exports.Status.CANCELLED)
            return;
        this.prio[id] = priority;
        if (this.ready.has(id))
            this.ready.update(id); // remove+reinsert: O(log n), no rebuild
        // `future` is ordered by time only, so a priority change needs no reheap there.
    }
    setDue(idRef, due, now = this.clock) {
        const id = this.resolve(idRef);
        if (this.status[id] === exports.Status.DONE || this.status[id] === exports.Status.CANCELLED)
            return;
        this.due[id] = due;
        if (this.blocked[id] === 0)
            this.place(id, now);
        // Blocked tasks need no queue work; they are re-placed when deps clear.
    }
    /** Full dynamic update: priority and/or dependencies, in one call. */
    updateTask(idRef, changes, now = this.clock) {
        const id = this.resolve(idRef);
        if (changes.priority !== undefined)
            this.setPriority(id, changes.priority);
        if (changes.due !== undefined)
            this.setDue(id, changes.due, now);
        for (const d of changes.removeDeps ?? [])
            this.removeDependency(id, d, now);
        for (const d of changes.addDeps ?? [])
            this.addDependency(id, d);
        if (changes.priority !== undefined && this.ready.has(id))
            this.ready.update(id);
    }
    /**
     * Cancel a task.
     *
     * Rejects a task that is currently RUNNING (its executor already owns it, so
     * cancelling would orphan the in-flight execution). Drain the task first with
     * `complete()`, or cancel it before it is popped.
     */
    cancel(idRef) {
        const id = this.resolve(idRef);
        if (this.status[id] === exports.Status.DONE || this.status[id] === exports.Status.CANCELLED)
            return;
        if (this.status[id] === exports.Status.RUNNING) {
            throw new InvalidStateError(`cannot cancel task ${id}: it is RUNNING (complete it, or cancel before it is popped)`);
        }
        this.ready.remove(id);
        this.future.remove(id);
        this.status[id] = exports.Status.CANCELLED;
        if (this.cascadeCancel) {
            const work = [id];
            while (work.length > 0) {
                const cur = work.pop();
                for (let e = this.depentHead[cur]; e !== NO_CHILDREN; e = this.depentNext[e]) {
                    const d = this.depentTo[e];
                    if (this.status[d] !== exports.Status.DONE && this.status[d] !== exports.Status.CANCELLED) {
                        this.ready.remove(d);
                        this.future.remove(d);
                        this.status[d] = exports.Status.CANCELLED;
                        work.push(d);
                    }
                }
            }
        }
    }
    // ---------------------------------------------------------------- retrieval
    /**
     * Effective clock for a call: the scheduler clock never rewinds, so a `now`
     * argument lower than the current clock is treated as the current clock.
     * This keeps the two queues consistent with `peekNext`/`popNext` semantics.
     */
    eff(now) {
        return now > this.clock ? now : this.clock;
    }
    /**
     * Advance the time gate: move every dep-free task whose due has been reached
     * from `future` into `ready`. Each task crosses the gate at most once, so the
     * cascade is amortised O(1) per retrieved task (O(k log n) for a jump that
     * promotes k tasks).
     */
    advance(now) {
        const t = this.eff(now);
        if (t > this.clock)
            this.clock = t;
        while (this.future.heapSize > 0) {
            const head = this.future.peek();
            if (this.due[head] > t)
                break;
            this.future.remove(head);
            this.ready.insert(head);
            this.status[head] = exports.Status.READY;
        }
        return t;
    }
    /**
     * Next executable task: highest priority among tasks whose dependencies are
     * satisfied and whose execution timestamp has been reached.
     * O(1) amortised; the promotion cascade only costs on a clock jump.
     */
    peekNext(now = this.clock) {
        this.advance(now);
        return this.ready.peek();
    }
    peekNextKey(now = this.clock) {
        const id = this.peekNext(now);
        return id === -1 ? null : this.keyOf[id];
    }
    /** Take the next executable task out of the scheduler and mark it RUNNING. */
    popNext(now = this.clock) {
        this.advance(now);
        const id = this.ready.peek();
        if (id === -1)
            return -1;
        this.ready.remove(id);
        this.status[id] = exports.Status.RUNNING;
        return id;
    }
    /**
     * Mark a task complete: release its dependents. O(degree) + O(degree log n)
     * for the heap insertions of newly unblocked tasks.
     */
    complete(idRef, now = this.clock) {
        const id = this.resolve(idRef);
        if (this.status[id] === exports.Status.DONE)
            return;
        // A cancelled task must never be resurrected: completing it would release
        // its dependents behind a prerequisite that never actually succeeded.
        if (this.status[id] === exports.Status.CANCELLED) {
            throw new InvalidStateError(`cannot complete task ${id}: it is CANCELLED`);
        }
        const t = this.eff(now);
        this.ready.remove(id);
        this.future.remove(id);
        this.status[id] = exports.Status.DONE;
        this.completedCount++;
        for (let e = this.depentHead[id]; e !== NO_CHILDREN; e = this.depentNext[e]) {
            const d = this.depentTo[e];
            if (this.status[d] === exports.Status.DONE || this.status[d] === exports.Status.CANCELLED)
                continue;
            this.blocked[d] -= 1;
            if (this.blocked[d] === 0)
                this.place(d, t);
        }
    }
    /** Drain to a full execution plan (topologically valid, tie-broken by key). */
    plan(now = this.clock) {
        const out = [];
        while (true) {
            const id = this.popNext(now);
            if (id === -1)
                break;
            out.push(id);
            this.complete(id, now);
        }
        return out;
    }
    // ---------------------------------------------------------------- introspection
    get size() {
        return this.count;
    }
    /** Current logical clock (monotone). Useful for tests and driver code. */
    get now() {
        return this.clock;
    }
    get readyCount() {
        return this.ready.heapSize;
    }
    get futureCount() {
        return this.future.heapSize;
    }
    get blockedCount() {
        let n = 0;
        for (let i = 0; i < this.count; i++)
            if (this.status[i] === exports.Status.PENDING)
                n++;
        return n;
    }
    get edgeCount() {
        return this.depUsed;
    }
    get doneCount() {
        return this.completedCount;
    }
    getTask(idRef) {
        const id = this.resolve(idRef);
        const deps = [];
        for (let e = this.depHead[id]; e !== NO_CHILDREN; e = this.depNext[e])
            deps.push(this.depTo[e]);
        return {
            id,
            key: this.keyOf[id],
            priority: this.prio[id],
            due: this.due[id],
            status: this.status[id],
            blocked: this.blocked[id],
            depth: this.depth[id],
            deps,
        };
    }
    /** Cheap structural self-audit; O(V + E). Used by tests and by health checks. */
    invariants() {
        const heap = this.ready.checkInvariant() && this.future.checkInvariant();
        let queueConsistency = true;
        for (let i = 0; i < this.count; i++) {
            const inReady = this.ready.has(i);
            const inFuture = this.future.has(i);
            if (inReady && inFuture)
                queueConsistency = false;
            if (this.blocked[i] === 0 && !inReady && !inFuture && this.status[i] < exports.Status.RUNNING) {
                queueConsistency = false;
            }
        }
        return { heap, acyclic: this.isAcyclic(), queueConsistency };
    }
    /**
     * Serialise to a compact, transportable snapshot. Arrays instead of objects:
     * ~13 bytes per task plus 8 bytes per edge, so 1M tasks fit in a single payload.
     */
    snapshot() {
        const priority = new Array(this.count);
        const dueArr = new Array(this.count);
        const statusArr = new Array(this.count);
        for (let i = 0; i < this.count; i++) {
            priority[i] = this.prio[i];
            dueArr[i] = this.due[i];
            statusArr[i] = this.status[i];
        }
        const edges = [];
        for (let i = 0; i < this.count; i++) {
            for (let e = this.depHead[i]; e !== NO_CHILDREN; e = this.depNext[e])
                edges.push([i, this.depTo[e]]);
        }
        return { count: this.count, keys: this.keyOf.slice(0, this.count), priority, due: dueArr, status: statusArr, edges, mode: this.mode, clock: this.clock };
    }
}
exports.MillionTaskScheduler = MillionTaskScheduler;
//# sourceMappingURL=scheduler.js.map