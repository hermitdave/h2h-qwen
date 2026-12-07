"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const node_assert_1 = __importDefault(require("node:assert"));
const node_test_1 = require("node:test");
const scheduler_1 = require("../src/scheduler");
function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 6);
        return ((t ^ (t >>> 22)) >>> 0) / 4294967296;
    };
}
function rss() {
    return Math.round(process.memoryUsage().rss / 1024 / 1024);
}
// Independent acyclicity oracle (Kahn) on an explicit edge list, used to prove
// the scheduler's incremental cycle detector agrees with a whole-graph check.
function acyclicEdges(n, edges) {
    const indeg = new Int32Array(n);
    const dependents = Array.from({ length: n }, () => []);
    for (const [from, to] of edges) {
        indeg[from] += 1;
        dependents[to].push(from);
    }
    const q = [];
    for (let i = 0; i < n; i++)
        if (indeg[i] === 0)
            q.push(i);
    let processed = 0;
    let head = 0;
    while (head < q.length) {
        const cur = q[head++];
        processed++;
        for (const d of dependents[cur]) {
            indeg[d] -= 1;
            if (indeg[d] === 0)
                q.push(d);
        }
    }
    return processed === n;
}
(0, node_test_1.test)('scale: 100k tasks with a 1000-long chain drain in one pass', () => {
    const n = 100_000;
    const s = new scheduler_1.MillionTaskScheduler({ capacity: n + 8, edgeCapacity: 2_000_000 });
    const rnd = mulberry32(42);
    for (let i = 0; i < n; i++) {
        s.addTask({ priority: Math.floor(rnd() * 100), due: Math.floor(rnd() * 10_000) });
    }
    for (let i = 1; i < 1000; i++)
        s.addDependency(i, i - 1);
    const t0 = Date.now();
    const drained = s.plan(10_000);
    const ms = Date.now() - t0;
    node_assert_1.default.strictEqual(drained.length, n);
    node_assert_1.default.strictEqual(new Set(drained).size, n);
    node_assert_1.default.strictEqual(s.doneCount, n);
    node_assert_1.default.strictEqual(s.readyCount, 0);
    node_assert_1.default.strictEqual(s.futureCount, 0);
    node_assert_1.default.ok(s.invariants().heap);
    node_assert_1.default.ok(s.isAcyclic());
    const pos = new Int32Array(n);
    for (let i = 0; i < n; i++)
        pos[drained[i]] = i;
    for (let i = 1; i < 1000; i++)
        node_assert_1.default.ok(pos[i] > pos[i - 1], `chain violated at ${i}`);
    console.log(`100k drain: ${ms}ms, rss ${rss()}MB`);
});
(0, node_test_1.test)('scale: 1M tasks with 1M cross-cutting fan-out edges build and drain correctly', () => {
    // 10 prerequisites per task, one task in every ten => ~1M edges (1 edge per
    // task on average). This is the "wide DAG" shape: mostly O(1) cycle checks.
    const n = 1_000_000;
    const t0 = Date.now();
    const s = new scheduler_1.MillionTaskScheduler({ capacity: n + 16, edgeCapacity: 2_000_000 });
    const rnd = mulberry32(7);
    for (let i = 0; i < n; i++) {
        s.addTask({ priority: Math.floor(rnd() * 10), due: Math.floor(rnd() * 100_000) });
    }
    const buildTaskMs = Date.now() - t0;
    const t1 = Date.now();
    const edges = [];
    for (let i = 20; i < n; i += 10) {
        for (let k = 0; k < 10; k++) {
            s.addDependency(i, i - k - 1);
            edges.push([i, i - k - 1]);
        }
    }
    const buildEdgeMs = Date.now() - t1;
    node_assert_1.default.strictEqual(s.size, n);
    node_assert_1.default.strictEqual(s.edgeCount, edges.length);
    node_assert_1.default.ok(acyclicEdges(n, edges), 'reference oracle must agree the graph is a DAG');
    node_assert_1.default.ok(s.isAcyclic(), 'scheduler must agree the graph is a DAG');
    console.log(`1M build: tasks ${buildTaskMs}ms, edges ${buildEdgeMs}ms, edges=${s.edgeCount}, rss ${rss()}MB`);
    const t2 = Date.now();
    const drained = s.plan(100_000);
    const drainMs = Date.now() - t2;
    node_assert_1.default.strictEqual(drained.length, n);
    node_assert_1.default.strictEqual(s.doneCount, n);
    node_assert_1.default.strictEqual(s.peekNext(100_000), -1);
    console.log(`1M drain: ${drainMs}ms, rss ${rss()}MB`);
    // Verify every created dependency edge is respected in the produced order.
    const pos = new Int32Array(n);
    for (let i = 0; i < n; i++)
        pos[drained[i]] = i;
    for (const [from, to] of edges) {
        node_assert_1.default.ok(pos[to] < pos[from], `dependency violated: ${to} must precede ${from}`);
    }
    console.log(`verified ${edges.length} dependency orderings`);
});
(0, node_test_1.test)('scale: 10M dependency edges (10 per task, 1M tasks) stay linear-ish', () => {
    // 10 prerequisites per task for every task => genuinely 10M edges, which is
    // the case that exposes O(V*E) cycle checking. This must finish in seconds.
    const n = 1_000_000;
    const s = new scheduler_1.MillionTaskScheduler({ capacity: n + 16, edgeCapacity: 12_000_000 });
    const rnd = mulberry32(3);
    for (let i = 0; i < n; i++)
        s.addTask({ priority: Math.floor(rnd() * 10), due: Math.floor(rnd() * 100_000) });
    const t0 = Date.now();
    let added = 0;
    for (let i = 10; i < n; i++) {
        for (let k = 0; k < 10; k++) {
            s.addDependency(i, i - k - 1); // always a lower id => acyclic by construction
            added++;
        }
    }
    const edgeMs = Date.now() - t0;
    node_assert_1.default.strictEqual(added, (n - 10) * 10);
    node_assert_1.default.strictEqual(s.edgeCount, added);
    node_assert_1.default.ok(s.isAcyclic(), 'dense DAG must still be detected as acyclic');
    console.log(`10M edge adds: ${edgeMs}ms, rss ${rss()}MB`);
    // A per-edge full-closure DFS would be ~1e13 operations; keep a generous but
    // meaningful ceiling so a regression to the slow path is caught.
    node_assert_1.default.ok(edgeMs < 60_000, `10M edge adds took ${edgeMs}ms — cycle check regressed to O(V*E)`);
    const drained = s.plan(100_000);
    node_assert_1.default.strictEqual(drained.length, n);
    console.log(`10M-edge drain: ${Date.now() - t0 - edgeMs}ms, rss ${rss()}MB`);
});
(0, node_test_1.test)('scale: 2M tasks in a single linear chain drain in exact chain order', () => {
    const n = 2_000_000;
    const s = new scheduler_1.MillionTaskScheduler({ capacity: n + 16, edgeCapacity: 4_000_000 });
    for (let i = 0; i < n; i++)
        s.addTask({ priority: 0, due: 0 });
    const t0 = Date.now();
    for (let i = 1; i < n; i++)
        s.addDependency(i, i - 1);
    const addMs = Date.now() - t0;
    node_assert_1.default.strictEqual(s.edgeCount, n - 1);
    node_assert_1.default.strictEqual(s.blockedCount, n - 1);
    node_assert_1.default.strictEqual(s.readyCount, 1);
    const t1 = Date.now();
    const drained = s.plan(0);
    const drainMs = Date.now() - t1;
    node_assert_1.default.strictEqual(drained.length, n);
    for (let i = 1; i < n; i++)
        node_assert_1.default.strictEqual(drained[i], i);
    console.log(`2M chain: addDep ${addMs}ms, drain ${drainMs}ms, rss ${rss()}MB`);
});
(0, node_test_1.test)('scale: 1M tasks under 200k dynamic mutations stay correct', () => {
    const n = 1_000_000;
    const s = new scheduler_1.MillionTaskScheduler({ capacity: n + 16, edgeCapacity: 2_000_000 });
    const rnd = mulberry32(99);
    for (let i = 0; i < n; i++)
        s.addTask({ priority: Math.floor(rnd() * 20), due: Math.floor(rnd() * 50_000) });
    for (let i = 1; i < n; i++) {
        if (rnd() < 0.1)
            s.addDependency(i, Math.floor(rnd() * i)); // lower id => acyclic
    }
    const t0 = Date.now();
    let cancels = 0;
    for (let m = 0; m < 200_000; m++) {
        const id = Math.floor(rnd() * n);
        if (rnd() < 0.1) {
            s.cancel(id);
            cancels++;
        }
        else if (rnd() < 0.5) {
            s.setPriority(id, Math.floor(rnd() * 20));
        }
        else {
            s.setDue(id, Math.floor(rnd() * 50_000), 50_000);
        }
    }
    const mutationMs = Date.now() - t0;
    node_assert_1.default.ok(s.invariants().heap, 'heap invariant after 200k mutations');
    node_assert_1.default.ok(s.invariants().queueConsistency, 'queue consistency after 200k mutations');
    node_assert_1.default.ok(s.isAcyclic(), 'graph must remain acyclic');
    const drained = s.plan(50_000);
    const drainMs = Date.now() - t0 - mutationMs;
    node_assert_1.default.strictEqual(new Set(drained).size, drained.length);
    // Starvation check: a drain is complete iff nothing executable is left behind.
    // Any task that could still run would be sitting in `ready` or `future`, so
    // both queues must be empty when plan() returns.
    node_assert_1.default.strictEqual(s.readyCount, 0, 'executable tasks left in ready queue');
    node_assert_1.default.strictEqual(s.futureCount, 0, 'time-reached tasks left in future queue');
    // Everything not drained must be genuinely unexecutable: cancelled, or
    // blocked by a prerequisite that is itself cancelled (directly or transitively).
    // `blockedCount` counts only tasks still blocked; check their blockers never finish.
    let starvation = 0;
    for (let i = 0; i < n; i++) {
        const v = s.getTask(i);
        if (v.status === 4 || v.status === 5)
            continue; // drained or cancelled
        // still pending: it must have at least one prerequisite that is not DONE
        let hasUnfinishedDep = false;
        for (const dep of v.deps) {
            if (s.getTask(dep).status !== 4) {
                hasUnfinishedDep = true;
                break;
            }
        }
        if (!hasUnfinishedDep)
            starvation++;
    }
    node_assert_1.default.strictEqual(starvation, 0, `${starvation} tasks were executable but never drained`);
    // Topological validity of the produced sequence.
    const pos = new Map();
    drained.forEach((id, i) => pos.set(id, i));
    for (const [i, id] of drained.entries()) {
        for (const dep of s.getTask(id).deps) {
            const p = pos.get(dep);
            if (p !== undefined)
                node_assert_1.default.ok(p < i, `dependency ${dep} executed after dependent ${id}`);
        }
    }
    console.log(`1M + 200k mutations: mutation ${mutationMs}ms, drain ${drainMs}ms, cancelled ${cancels}, drained ${drained.length}, rss ${rss()}MB`);
});
(0, node_test_1.test)('scale: cycle rejection at scale — back-edge closing a 1M chain throws fast', () => {
    const n = 1_000_000;
    const s = new scheduler_1.MillionTaskScheduler({ capacity: n + 16, edgeCapacity: 4_000_000 });
    for (let i = 0; i < n; i++)
        s.addTask({ priority: 0, due: 0 });
    for (let i = 1; i < n; i++)
        s.addDependency(i, i - 1); // i depends on i-1
    const t0 = Date.now();
    // Closing the chain: task 0 depending on task n-1 creates one giant cycle.
    node_assert_1.default.throws(() => s.addDependency(0, n - 1), scheduler_1.CycleError);
    const ms = Date.now() - t0;
    node_assert_1.default.ok(ms < 5_000, `cycle check took ${ms}ms`);
    node_assert_1.default.ok(s.isAcyclic(), 'graph must still be acyclic after rejection');
    // And the pre-existing chain order is still fully drainable.
    const drained = s.plan(0);
    node_assert_1.default.strictEqual(drained.length, n);
    for (let i = 1; i < n; i++)
        node_assert_1.default.strictEqual(drained[i], i);
    console.log(`1M-chain back-edge rejection: ${ms}ms`);
});
(0, node_test_1.test)('scale: random graph cycle rejection matches an independent oracle', () => {
    // Generate candidate edges in random order. For each, decide acyclicity with
    // the independent oracle first; the scheduler must accept exactly the edges
    // the oracle accepts and reject exactly the ones it rejects.
    const n = 20_000;
    const rnd = mulberry32(2026);
    const candidates = [];
    for (let i = 0; i < n; i++) {
        for (let k = 0; k < 3; k++) {
            const to = Math.floor(rnd() * n);
            if (to !== i)
                candidates.push([i, to]);
        }
    }
    // Oracle: incrementally track accepted edges and test acyclicity of the
    // tentative graph with Kahn (O(V+E) per candidate is too slow for 60k, so
    // use a small reachable-path check instead).
    const adj = Array.from({ length: n }, () => []); // from -> prereqs
    const accepted = [];
    const s = new scheduler_1.MillionTaskScheduler({ capacity: n + 8, edgeCapacity: 200_000 });
    for (let i = 0; i < n; i++)
        s.addTask({ priority: Math.floor(rnd() * 10), due: 0 });
    let mismatches = 0;
    let rejected = 0;
    const t0 = Date.now();
    for (const [from, to] of candidates) {
        // oracle cycle test: is `from` reachable from `to` via prerequisite edges?
        let cyclic = false;
        const stack = [to];
        const seen = new Uint8Array(n);
        seen[to] = 1;
        while (stack.length) {
            const cur = stack.pop();
            if (cur === from) {
                cyclic = true;
                break;
            }
            for (const p of adj[cur])
                if (!seen[p]) {
                    seen[p] = 1;
                    stack.push(p);
                }
        }
        let schedulerRejected = false;
        try {
            s.addDependency(from, to);
        }
        catch (e) {
            if (!(e instanceof scheduler_1.CycleError))
                throw e;
            schedulerRejected = true;
        }
        if (cyclic !== schedulerRejected) {
            mismatches++;
            if (mismatches <= 5)
                console.log(`MISMATCH ${from}->${to}: oracle cyclic=${cyclic} schedulerRejected=${schedulerRejected}`);
        }
        if (!cyclic) {
            adj[from].push(to);
            accepted.push([from, to]);
        }
        else {
            rejected++;
        }
    }
    const ms = Date.now() - t0;
    node_assert_1.default.strictEqual(mismatches, 0, `cycle detector disagreed with the oracle ${mismatches} times`);
    node_assert_1.default.ok(rejected > 0, 'the test should actually produce cyclic candidates');
    node_assert_1.default.ok(s.isAcyclic(), 'final graph must be acyclic');
    const drained = s.plan(0);
    node_assert_1.default.strictEqual(new Set(drained).size, drained.length);
    const pos = new Map();
    drained.forEach((id, idx) => pos.set(id, idx));
    for (const [from, to] of accepted) {
        node_assert_1.default.ok(pos.get(to) < pos.get(from), `dependency ${to} -> ${from} violated`);
    }
    console.log(`20k graph, ${candidates.length} candidate edges, ${rejected} cycles rejected, matched oracle in ${ms}ms`);
});
//# sourceMappingURL=scale.test.js.map