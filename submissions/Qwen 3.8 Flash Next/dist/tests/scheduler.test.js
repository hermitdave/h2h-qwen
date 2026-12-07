"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const node_assert_1 = __importDefault(require("node:assert"));
const node_test_1 = require("node:test");
const heap_1 = require("../src/heap");
const scheduler_1 = require("../src/scheduler");
const naive_1 = require("./naive");
// ---------------------------------------------------------------- heap
(0, node_test_1.test)('heap: pops in comparator order and stays consistent under remove/update', () => {
    const h = new heap_1.IndexedHeap(16, (a, b) => a > b);
    for (const x of [5, 1, 9, 3, 7, 2, 8])
        h.insert(x);
    const out = [];
    while (h.heapSize > 0)
        out.push(h.pop());
    node_assert_1.default.deepStrictEqual(out, [9, 8, 7, 5, 3, 2, 1]);
    node_assert_1.default.ok(h.checkInvariant());
});
(0, node_test_1.test)('heap: duplicate insert rejected, remove of absent id returns false', () => {
    const h = new heap_1.IndexedHeap(16, (a, b) => a > b);
    node_assert_1.default.strictEqual(h.insert(1), true);
    node_assert_1.default.strictEqual(h.insert(1), false);
    node_assert_1.default.strictEqual(h.remove(2), false);
    node_assert_1.default.strictEqual(h.heapSize, 1);
});
(0, node_test_1.test)('heap: update after key change re-heaps in both directions', () => {
    const key = new Map();
    const h = new heap_1.IndexedHeap(16, (a, b) => (key.get(a) ?? 0) > (key.get(b) ?? 0));
    for (const x of [1, 2, 3, 4, 5]) {
        key.set(x, x);
        h.insert(x);
    }
    key.set(1, 100); // weakest -> strongest
    h.update(1);
    node_assert_1.default.strictEqual(h.peek(), 1);
    node_assert_1.default.ok(h.checkInvariant());
    key.set(5, -10); // strong -> weakest
    h.update(5);
    const drained = [];
    while (h.heapSize > 0)
        drained.push(h.pop());
    node_assert_1.default.deepStrictEqual(drained, [1, 4, 3, 2, 5]);
});
(0, node_test_1.test)('heap: grow preserves membership and invariant', () => {
    const h = new heap_1.IndexedHeap(4, (a, b) => a < b);
    for (let i = 0; i < 50; i++)
        h.insert(i);
    h.grow(64);
    node_assert_1.default.strictEqual(h.heapSize, 50);
    node_assert_1.default.ok(h.checkInvariant());
    const drained = [];
    while (h.heapSize > 0)
        drained.push(h.pop());
    node_assert_1.default.deepStrictEqual(drained, Array.from({ length: 50 }, (_, i) => i));
});
// ---------------------------------------------------------------- ordering semantics
(0, node_test_1.test)('priority mode: priority dominates, due breaks ties, id breaks double ties', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const a = s.addTask({ priority: 1, due: 0 });
    const b = s.addTask({ priority: 5, due: 0 });
    const c = s.addTask({ priority: 5, due: -10 });
    const d = s.addTask({ priority: 5, due: -10 });
    node_assert_1.default.deepStrictEqual(s.plan(0), [c, d, b, a]);
});
(0, node_test_1.test)('deadline mode: earliest due wins, priority is only a tie-breaker', () => {
    // Both tasks are due in the future, so at clock 0 nothing is executable —
    // the time gate must refuse them rather than leak a future task.
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16, mode: 'deadline' });
    const hiLate = s.addTask({ priority: 10, due: 100 });
    const loEarly = s.addTask({ priority: 1, due: 10 });
    node_assert_1.default.strictEqual(s.peekNext(0), -1);
    node_assert_1.default.strictEqual(s.peekNext(10), loEarly);
    // At clock 100 loEarly is still unexecuted and due-first ordering keeps it
    // ahead of hiLate; draining consumes it first, then hiLate.
    node_assert_1.default.strictEqual(s.popNext(100), loEarly);
    node_assert_1.default.strictEqual(s.peekNext(100), hiLate);
    node_assert_1.default.deepStrictEqual(s.plan(1000), [hiLate]);
    // Same test with everything already due: due ordering dominates priority.
    const s2 = new scheduler_1.MillionTaskScheduler({ capacity: 16, mode: 'deadline' });
    const lateHigh = s2.addTask({ priority: 10, due: 0 });
    const earlyLow = s2.addTask({ priority: 1, due: -50 });
    node_assert_1.default.strictEqual(s2.peekNext(0), earlyLow);
    node_assert_1.default.deepStrictEqual(s2.plan(0), [earlyLow, lateHigh]);
});
(0, node_test_1.test)('time gate: future tasks are not retrievable until their timestamp', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const now = s.addTask({ priority: 1, due: 0 });
    const later = s.addTask({ priority: 9, due: 100 });
    node_assert_1.default.strictEqual(s.peekNext(0), now);
    node_assert_1.default.strictEqual(s.peekNext(50), now);
    node_assert_1.default.strictEqual(s.peekNext(100), later);
    node_assert_1.default.deepStrictEqual(s.plan(100), [later, now]);
});
(0, node_test_1.test)('keys: string refs resolve to ids, duplicates rejected, unknown refs throw', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const id = s.addTask({ key: 'ingest', priority: 3, due: 0 });
    node_assert_1.default.strictEqual(s.hasKey('ingest'), true);
    node_assert_1.default.strictEqual(s.peekNextKey(0), 'ingest');
    node_assert_1.default.throws(() => s.addTask({ key: 'ingest' }), /Duplicate task key/);
    node_assert_1.default.strictEqual(s.popNext(0), id);
    node_assert_1.default.throws(() => s.getTask('nope'), /Unknown task key/);
    node_assert_1.default.throws(() => s.getTask(999), /Unknown task id/);
});
// ---------------------------------------------------------------- dependencies
(0, node_test_1.test)('deps: a task is not executable until every prerequisite is done', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const a = s.addTask({ priority: 1, due: 0 });
    const b = s.addTask({ priority: 9, due: 0 });
    s.addDependency(b, a);
    node_assert_1.default.strictEqual(s.peekNext(0), a);
    s.complete(a, 0);
    node_assert_1.default.strictEqual(s.peekNext(0), b);
    // a is already DONE, so the remaining drain is just b.
    node_assert_1.default.deepStrictEqual(s.plan(0), [b]);
    // Fresh scheduler: full drain must respect the dependency despite b's
    // higher priority.
    const s2 = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const x = s2.addTask({ priority: 1, due: 0 });
    const y = s2.addTask({ priority: 9, due: 0 });
    s2.addDependency(y, x);
    node_assert_1.default.deepStrictEqual(s2.plan(0), [x, y]);
});
(0, node_test_1.test)('deps: high-priority blocked task does not jump the queue', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const chainHead = s.addTask({ priority: 1, due: 0 });
    const blocked = s.addTask({ priority: 99, due: 0 });
    const free = s.addTask({ priority: 50, due: 0 });
    s.addDependency(blocked, chainHead);
    node_assert_1.default.strictEqual(s.blockedCount, 1);
    node_assert_1.default.deepStrictEqual(s.plan(0), [free, chainHead, blocked]);
});
(0, node_test_1.test)('deps: multi-prerequisite task unblocks only after the last prerequisite', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const x = s.addTask({ priority: 1, due: 0 });
    const y = s.addTask({ priority: 1, due: 0 });
    const z = s.addTask({ priority: 9, due: 0 });
    s.addDependency(z, x);
    s.addDependency(z, y);
    node_assert_1.default.strictEqual(s.getTask(z).blocked, 2);
    node_assert_1.default.strictEqual(s.peekNext(0), x);
    s.complete(x, 0);
    node_assert_1.default.strictEqual(s.getTask(z).blocked, 1);
    node_assert_1.default.strictEqual(s.peekNext(0), y);
    s.complete(y, 0);
    node_assert_1.default.strictEqual(s.peekNext(0), z);
});
(0, node_test_1.test)('deps: duplicate edge is a no-op, self-edge throws, edge count stays exact', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const a = s.addTask({ priority: 1, due: 0 });
    const b = s.addTask({ priority: 1, due: 0 });
    node_assert_1.default.strictEqual(s.addDependency(b, a), true);
    node_assert_1.default.strictEqual(s.addDependency(b, a), false);
    node_assert_1.default.strictEqual(s.edgeCount, 1);
    node_assert_1.default.throws(() => s.addDependency(a, a), scheduler_1.CycleError);
});
(0, node_test_1.test)('deps: adding a dependency to a READY task re-blocks and re-queues it', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const a = s.addTask({ priority: 1, due: 0 });
    const b = s.addTask({ priority: 9, due: 0 });
    node_assert_1.default.strictEqual(s.peekNext(0), b);
    s.addDependency(b, a);
    node_assert_1.default.strictEqual(s.getTask(b).status, scheduler_1.Status.PENDING);
    node_assert_1.default.strictEqual(s.readyCount, 1);
    node_assert_1.default.deepStrictEqual(s.plan(0), [a, b]);
    node_assert_1.default.ok(s.invariants().queueConsistency);
});
(0, node_test_1.test)('deps: removing a dependency re-unblocks and re-queues correctly', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const a = s.addTask({ priority: 1, due: 0 });
    const b = s.addTask({ priority: 9, due: 0 });
    s.addDependency(b, a);
    node_assert_1.default.strictEqual(s.removeDependency(b, a), true);
    node_assert_1.default.strictEqual(s.removeDependency(b, a), false);
    node_assert_1.default.strictEqual(s.getTask(b).blocked, 0);
    node_assert_1.default.deepStrictEqual(s.plan(0), [b, a]);
});
(0, node_test_1.test)('deps: removing an edge to an already-DONE prerequisite must not under-block', () => {
    // `blocked` counts *unsatisfied* prerequisites only. A DONE prerequisite was
    // already decremented when it completed, so removing that edge must not
    // decrement again — otherwise the dependent would run before its real
    // remaining prerequisite.
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const a = s.addTask({ priority: 1, due: 0 });
    const c = s.addTask({ priority: 5, due: 0 });
    const b = s.addTask({ priority: 9, due: 0 });
    s.addDependency(b, a);
    s.addDependency(b, c);
    s.complete(a, 0);
    node_assert_1.default.strictEqual(s.getTask(b).blocked, 1);
    s.removeDependency(b, a);
    node_assert_1.default.strictEqual(s.getTask(b).blocked, 1); // must NOT drop to 0
    node_assert_1.default.strictEqual(s.peekNext(0), c);
    s.complete(c, 0);
    node_assert_1.default.strictEqual(s.peekNext(0), b);
    node_assert_1.default.ok(s.invariants().queueConsistency);
});
// ---------------------------------------------------------------- cycle detection
(0, node_test_1.test)('cycles: direct two-node cycle is rejected and the graph stays drainable', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const a = s.addTask({ priority: 1, due: 0 });
    const b = s.addTask({ priority: 1, due: 0 });
    s.addDependency(b, a);
    node_assert_1.default.throws(() => s.addDependency(a, b), scheduler_1.CycleError);
    node_assert_1.default.ok(s.isAcyclic());
    node_assert_1.default.strictEqual(s.edgeCount, 1);
    node_assert_1.default.strictEqual(s.plan(0).length, 2);
});
(0, node_test_1.test)('cycles: long chain closure A->B->C->A is rejected', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const a = s.addTask({ priority: 1, due: 0 });
    const b = s.addTask({ priority: 1, due: 0 });
    const c = s.addTask({ priority: 1, due: 0 });
    s.addDependency(a, b);
    s.addDependency(b, c);
    node_assert_1.default.throws(() => s.addDependency(c, a), scheduler_1.CycleError);
    node_assert_1.default.ok(s.isAcyclic());
    node_assert_1.default.strictEqual(s.plan(0).length, 3);
});
(0, node_test_1.test)('cycles: safe cross-edge where levels look suspicious is accepted via DFS', () => {
    // b <- a, c <- b (level b=1, c=2), d <- a (level d=1). Adding d -> b has
    // level[b] <= level[d], so the fast path cannot veto it; DFS proves acyclicity.
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const a = s.addTask({ priority: 1, due: 0 });
    const b = s.addTask({ priority: 1, due: 0 });
    const c = s.addTask({ priority: 1, due: 0 });
    const d = s.addTask({ priority: 1, due: 0 });
    s.addDependency(b, a);
    s.addDependency(c, b);
    s.addDependency(d, a);
    node_assert_1.default.strictEqual(s.addDependency(d, b), true);
    node_assert_1.default.ok(s.isAcyclic());
    const drained = s.plan(0);
    node_assert_1.default.strictEqual(drained.length, 4);
    node_assert_1.default.ok(drained.indexOf(b) < drained.indexOf(d), 'd must run after its prerequisite b');
    node_assert_1.default.ok(drained.indexOf(a) < drained.indexOf(b), 'b must run after a');
});
(0, node_test_1.test)('cycles: a cycle hidden behind a diamond is detected', () => {
    // A depends on B and C; B and C both depend on D. Adding D -> A closes
    // D -> A -> B -> D, which is a real cycle and must be rejected.
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const a = s.addTask({ priority: 1, due: 0 });
    const b = s.addTask({ priority: 1, due: 0 });
    const c = s.addTask({ priority: 1, due: 0 });
    const d = s.addTask({ priority: 1, due: 0 });
    s.addDependency(a, b);
    s.addDependency(a, c);
    s.addDependency(b, d);
    s.addDependency(c, d);
    node_assert_1.default.throws(() => s.addDependency(d, a), scheduler_1.CycleError);
    node_assert_1.default.ok(s.isAcyclic());
    const drained = s.plan(0);
    node_assert_1.default.strictEqual(drained.length, 4);
    // D must precede A (through B) in the surviving DAG.
    node_assert_1.default.ok(drained.indexOf(d) < drained.indexOf(a), 'D must precede A');
    node_assert_1.default.ok(drained.indexOf(b) < drained.indexOf(a), 'B must precede A');
    node_assert_1.default.ok(drained.indexOf(d) < drained.indexOf(b), 'D must precede B');
});
(0, node_test_1.test)('cycles: a back-edge into a deep chain is rejected (DFS fallback path)', () => {
    // Chain of prerequisites: c1 needs c0, c2 needs c1, c3 needs c2, x needs c3.
    // Adding c0 -> x closes x -> c3 -> c2 -> c1 -> c0 -> x. Here the prerequisite
    // (x) already has its own prerequisites, so the O(1) prune cannot decide and
    // the DFS fallback must run and find the cycle.
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const c0 = s.addTask({ priority: 1, due: 0 });
    const c1 = s.addTask({ priority: 1, due: 0 });
    const c2 = s.addTask({ priority: 1, due: 0 });
    const c3 = s.addTask({ priority: 1, due: 0 });
    const x = s.addTask({ priority: 1, due: 0 });
    s.addDependency(c1, c0);
    s.addDependency(c2, c1);
    s.addDependency(c3, c2);
    s.addDependency(x, c3);
    node_assert_1.default.throws(() => s.addDependency(c0, x), scheduler_1.CycleError);
    node_assert_1.default.ok(s.isAcyclic());
    const drained = s.plan(0);
    node_assert_1.default.strictEqual(drained.length, 5);
    // topological order must be c0 before c1 before c2 before c3 before x
    for (const [a, b] of [[c0, c1], [c1, c2], [c2, c3], [c3, x]]) {
        node_assert_1.default.ok(drained.indexOf(a) < drained.indexOf(b), `${a} must precede ${b}`);
    }
});
(0, node_test_1.test)('cycles: adding an edge to a DONE prerequisite is a no-op', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const a = s.addTask({ priority: 1, due: 0 });
    const b = s.addTask({ priority: 1, due: 0 });
    s.complete(a, 0);
    node_assert_1.default.strictEqual(s.addDependency(b, a), false);
    node_assert_1.default.strictEqual(s.getTask(b).blocked, 0);
    node_assert_1.default.strictEqual(s.peekNext(0), b);
});
(0, node_test_1.test)('cycles: cancelled prerequisite is reported, never silently satisfied', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const a = s.addTask({ priority: 1, due: 0 });
    const b = s.addTask({ priority: 1, due: 0 });
    s.cancel(a);
    node_assert_1.default.throws(() => s.addDependency(b, a), /cancelled/);
    node_assert_1.default.deepStrictEqual(s.unsatisfiable(), []);
});
(0, node_test_1.test)('edge: cancelled prerequisite leaves dependents permanently unsatisfiable', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16, cascadeCancel: false });
    const a = s.addTask({ priority: 1, due: 0 });
    const b = s.addTask({ priority: 9, due: 0 });
    s.addDependency(b, a);
    s.cancel(a);
    node_assert_1.default.strictEqual(s.getTask(b).status, scheduler_1.Status.PENDING);
    node_assert_1.default.strictEqual(s.peekNext(0), -1);
    node_assert_1.default.deepStrictEqual(s.unsatisfiable(), [b]);
});
// ---------------------------------------------------------------- dynamic updates
(0, node_test_1.test)('update: priority change reorders without rebuilding the queue (raise and lower)', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const a = s.addTask({ priority: 1, due: 0 });
    const b = s.addTask({ priority: 2, due: 0 });
    const c = s.addTask({ priority: 3, due: 0 });
    s.setPriority(a, 10);
    node_assert_1.default.deepStrictEqual(s.plan(0), [a, c, b]);
    const s2 = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const x = s2.addTask({ priority: 10, due: 0 });
    const y = s2.addTask({ priority: 5, due: 0 });
    const z = s2.addTask({ priority: 7, due: 0 });
    s2.setPriority(x, 1); // lowering must also re-heap correctly
    node_assert_1.default.deepStrictEqual(s2.plan(0), [z, y, x]);
    node_assert_1.default.ok(s2.invariants().heap);
});
(0, node_test_1.test)('update: due pushed into the future removes a task from the ready queue', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const a = s.addTask({ priority: 9, due: 0 });
    const b = s.addTask({ priority: 1, due: 0 });
    s.setDue(a, 100, 0);
    node_assert_1.default.strictEqual(s.getTask(a).status, scheduler_1.Status.FUTURE);
    node_assert_1.default.strictEqual(s.readyCount, 1);
    node_assert_1.default.strictEqual(s.futureCount, 1);
    node_assert_1.default.strictEqual(s.peekNext(0), b);
    node_assert_1.default.strictEqual(s.peekNext(100), a);
    node_assert_1.default.ok(s.invariants().queueConsistency);
});
(0, node_test_1.test)('update: due moved from future to past lands in the ready queue', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const a = s.addTask({ priority: 9, due: 100 });
    const b = s.addTask({ priority: 1, due: 0 });
    node_assert_1.default.strictEqual(s.peekNext(0), b);
    s.setDue(a, 0, 0);
    node_assert_1.default.strictEqual(s.peekNext(0), a);
    node_assert_1.default.strictEqual(s.readyCount, 2);
});
(0, node_test_1.test)('update: combined updateTask (priority + dependency) keeps ordering sane', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const a = s.addTask({ priority: 1, due: 0 });
    const b = s.addTask({ priority: 9, due: 0 });
    s.updateTask(b, { priority: 0, addDeps: [a] }, 0);
    node_assert_1.default.deepStrictEqual(s.plan(0), [a, b]);
});
(0, node_test_1.test)('update: updateTask can swap dependencies in one call', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const a = s.addTask({ priority: 1, due: 0 });
    const c = s.addTask({ priority: 1, due: 0 });
    const b = s.addTask({ priority: 9, due: 0 });
    s.addDependency(b, a);
    s.updateTask(b, { removeDeps: [a], addDeps: [c] }, 0);
    // b now depends on c only, so it must not run before c despite priority 9.
    node_assert_1.default.strictEqual(s.getTask(b).blocked, 1);
    node_assert_1.default.strictEqual(s.getTask(b).status, scheduler_1.Status.PENDING);
    node_assert_1.default.deepStrictEqual(s.plan(0), [a, c, b]);
    node_assert_1.default.ok(s.isAcyclic());
});
(0, node_test_1.test)('update: cancel removes a task permanently; repeat cancel is a no-op', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const a = s.addTask({ priority: 9, due: 0 });
    const b = s.addTask({ priority: 5, due: 0 });
    s.cancel(a);
    node_assert_1.default.strictEqual(s.getTask(a).status, scheduler_1.Status.CANCELLED);
    node_assert_1.default.deepStrictEqual(s.plan(0), [b]);
    s.cancel(b);
    node_assert_1.default.strictEqual(s.peekNext(0), -1);
});
(0, node_test_1.test)('cascade cancel: transitive dependents are cancelled when enabled', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16, cascadeCancel: true });
    const a = s.addTask({ priority: 1, due: 0 });
    const b = s.addTask({ priority: 1, due: 0 });
    const c = s.addTask({ priority: 1, due: 0 });
    s.addDependency(b, a);
    s.addDependency(c, b);
    s.cancel(a);
    node_assert_1.default.strictEqual(s.getTask(b).status, scheduler_1.Status.CANCELLED);
    node_assert_1.default.strictEqual(s.getTask(c).status, scheduler_1.Status.CANCELLED);
    node_assert_1.default.strictEqual(s.readyCount, 0);
    node_assert_1.default.strictEqual(s.peekNext(0), -1);
});
(0, node_test_1.test)('blocked future task lands in READY once deps clear after its time passed', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const a = s.addTask({ priority: 1, due: 0 });
    const b = s.addTask({ priority: 9, due: 100 });
    s.addDependency(b, a);
    s.complete(a, 200);
    node_assert_1.default.strictEqual(s.getTask(b).status, scheduler_1.Status.READY);
    node_assert_1.default.strictEqual(s.futureCount, 0);
    node_assert_1.default.strictEqual(s.readyCount, 1);
    node_assert_1.default.strictEqual(s.peekNext(200), b);
});
(0, node_test_1.test)('blocked task whose time has not arrived goes to FUTURE, not READY', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    const a = s.addTask({ priority: 1, due: 0 });
    const b = s.addTask({ priority: 9, due: 500 });
    s.addDependency(b, a);
    s.complete(a, 100);
    node_assert_1.default.strictEqual(s.getTask(b).status, scheduler_1.Status.FUTURE);
    node_assert_1.default.strictEqual(s.readyCount, 0);
    node_assert_1.default.strictEqual(s.peekNext(100), -1);
    node_assert_1.default.strictEqual(s.peekNext(500), b);
});
// ---------------------------------------------------------------- property-based oracle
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
/** Reference cycle test for "`from` depends on `to`": is `from` reachable from `to`? */
function createsCycle(naive, from, to) {
    const stack = [to];
    const seen = new Set([to]);
    while (stack.length) {
        const cur = stack.pop();
        if (cur === from)
            return true;
        for (const d of naive.tasks[cur].deps) {
            if (!seen.has(d)) {
                seen.add(d);
                stack.push(d);
            }
        }
    }
    return false;
}
/**
 * Build a random DAG + random mutations, then drain BOTH schedulers at several
 * clock values and assert the execution sequences are identical. This is the
 * main correctness gate: the optimised two-queue design must agree with an
 * exhaustive O(n) scan on every step.
 *
 * Clock convention (needed for a fair oracle): the scheduler clock is monotone
 * and a task promoted into the ready queue stays there, so a `setDue` mutation
 * at clock t places the task at time >= t. The oracle is therefore queried at
 * the SAME effective clock, otherwise it is being asked for a "past" view the
 * scheduler deliberately cannot reproduce — harness bug, not product bug.
 */
function randomScenario(seed, n, edgeDensity, mutations) {
    const rnd = mulberry32(seed);
    const fast = new scheduler_1.MillionTaskScheduler({ capacity: n + 4, edgeCapacity: n * 4 + 16 });
    const naive = new naive_1.NaiveScheduler();
    for (let i = 0; i < n; i++) {
        const p = Math.floor(rnd() * 10);
        const d = Math.floor(rnd() * 1000);
        fast.addTask({ priority: p, due: d });
        naive.add(p, d);
    }
    const pairs = [];
    for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
            if (i !== j && rnd() < edgeDensity)
                pairs.push([i, j]);
        }
    }
    for (const [from, to] of pairs) {
        if (naive.tasks[from].deps.has(to))
            continue;
        if (createsCycle(naive, from, to))
            continue;
        fast.addDependency(from, to);
        naive.addDep(from, to);
    }
    node_assert_1.default.ok(fast.isAcyclic(), `seed ${seed}: scheduler reported a cycle in an acyclic graph`);
    for (let m = 0; m < mutations; m++) {
        const id = Math.floor(rnd() * n);
        if (rnd() < 0.5) {
            const p = Math.floor(rnd() * 10);
            fast.setPriority(id, p);
            naive.tasks[id].priority = p;
        }
        else {
            const d = Math.floor(rnd() * 1000);
            fast.setDue(id, d, fast.now);
            naive.tasks[id].due = d;
        }
    }
    const out = [];
    for (const raw of [0, 200, 400, 600, 800, 1000, 2000]) {
        const now = Math.max(raw, fast.now);
        while (true) {
            const fastId = fast.popNext(now);
            if (fastId === -1)
                break;
            const naiveId = naive.next(now);
            node_assert_1.default.strictEqual(fastId, naiveId, `seed ${seed} clock ${now}: oracle wanted ${naiveId}, got ${fastId}`);
            out.push(fastId);
            fast.complete(fastId, now);
            naive.tasks[fastId].done = true;
        }
    }
    node_assert_1.default.ok(fast.invariants().heap, `seed ${seed}: heap invariant broken`);
    node_assert_1.default.ok(fast.invariants().queueConsistency, `seed ${seed}: queue membership inconsistent`);
    return out;
}
(0, node_test_1.test)('oracle: 25 random sparse DAG scenarios match the brute-force scheduler', () => {
    for (let seed = 1; seed <= 25; seed++) {
        const n = 40 + (seed % 7) * 10;
        const drained = randomScenario(seed, n, 0.05, 20);
        node_assert_1.default.strictEqual(drained.length, n, `seed ${seed}: drained ${drained.length} of ${n}`);
        node_assert_1.default.strictEqual(new Set(drained).size, n, `seed ${seed}: duplicate execution`);
    }
});
(0, node_test_1.test)('oracle: dense random DAGs (150 tasks, ~15% edge density) match exactly', () => {
    // High density exercises the DFS cycle fallback and the re-block path for
    // tasks that were already sitting in the ready queue.
    const drained = randomScenario(4242, 150, 0.15, 60);
    node_assert_1.default.strictEqual(drained.length, 150);
    node_assert_1.default.strictEqual(new Set(drained).size, 150);
});
(0, node_test_1.test)('oracle: 300-task graphs with multi-clock drains match exactly', () => {
    for (const seed of [7, 13, 31, 57, 91, 133, 200]) {
        const drained = randomScenario(seed, 300, 0.02, 80);
        node_assert_1.default.strictEqual(drained.length, 300, `seed ${seed}: incomplete drain (${drained.length})`);
        node_assert_1.default.strictEqual(new Set(drained).size, 300);
    }
});
(0, node_test_1.test)('oracle: deadline-mode scheduler also matches the oracle in its own ordering', () => {
    const rnd = mulberry32(555);
    const n = 120;
    const fast = new scheduler_1.MillionTaskScheduler({ capacity: n + 4, mode: 'deadline' });
    for (let i = 0; i < n; i++) {
        fast.addTask({ priority: Math.floor(rnd() * 5), due: Math.floor(rnd() * 200) });
    }
    // every task must be picked in (due, then priority, then id) order
    const expected = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
        const ta = fast.getTask(a);
        const tb = fast.getTask(b);
        if (ta.due !== tb.due)
            return ta.due - tb.due;
        if (ta.priority !== tb.priority)
            return tb.priority - ta.priority;
        return a - b;
    });
    node_assert_1.default.deepStrictEqual(fast.plan(1000), expected);
});
// ---------------------------------------------------------------- scale
// The heavy 100k / 1M / 2M cases live in tests/scale.test.ts so the functional
// suite stays fast; run both with `npm test`.
(0, node_test_1.test)('edge: empty scheduler returns -1 and an empty plan', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 8 });
    node_assert_1.default.strictEqual(s.peekNext(0), -1);
    node_assert_1.default.strictEqual(s.peekNextKey(0), null);
    node_assert_1.default.deepStrictEqual(s.plan(0), []);
    node_assert_1.default.ok(s.invariants().heap);
    node_assert_1.default.ok(s.isAcyclic());
});
(0, node_test_1.test)('edge: negative and fractional timestamps are handled', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 8 });
    const a = s.addTask({ priority: 1, due: -1000 });
    const b = s.addTask({ priority: 1, due: -999.5 });
    node_assert_1.default.deepStrictEqual(s.plan(-1001), [a, b]);
});
(0, node_test_1.test)('edge: capacity auto-growth keeps ids and heap slots valid', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 16 });
    for (let i = 0; i < 5000; i++)
        s.addTask({ priority: i % 7, due: 0 });
    node_assert_1.default.strictEqual(s.size, 5000);
    node_assert_1.default.strictEqual(s.plan(0).length, 5000);
    node_assert_1.default.ok(s.invariants().heap);
});
(0, node_test_1.test)('edge: edge-array auto-growth past the initial edge capacity works', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 64, edgeCapacity: 8 });
    for (let i = 0; i < 60; i++)
        s.addTask({ priority: 1, due: 0 });
    for (let i = 1; i < 60; i++) {
        for (let j = 0; j < i; j++)
            s.addDependency(i, j);
    }
    node_assert_1.default.ok(s.edgeCount > 8);
    node_assert_1.default.ok(s.isAcyclic());
    node_assert_1.default.strictEqual(s.plan(0).length, 60);
});
(0, node_test_1.test)('edge: a far-future task never blocks the queue', () => {
    const s = new scheduler_1.MillionTaskScheduler({ capacity: 8 });
    const far = s.addTask({ priority: 100, due: 1e12 });
    const nowTask = s.addTask({ priority: 1, due: 0 });
    node_assert_1.default.strictEqual(s.peekNext(0), nowTask);
    node_assert_1.default.strictEqual(s.readyCount, 1);
    node_assert_1.default.strictEqual(s.futureCount, 1);
    s.complete(nowTask, 0);
    node_assert_1.default.strictEqual(s.peekNext(0), -1);
    node_assert_1.default.strictEqual(s.peekNext(1e12), far);
});
(0, node_test_1.test)('edge: 50k tasks survive 50k random cancel/priority/due mutations', () => {
    const n = 50_000;
    const s = new scheduler_1.MillionTaskScheduler({ capacity: n + 8, edgeCapacity: 200_000 });
    const rnd = mulberry32(1234);
    for (let i = 0; i < n; i++)
        s.addTask({ priority: Math.floor(rnd() * 50), due: Math.floor(rnd() * 5000) });
    // dependency id is always smaller than the dependent => acyclic by construction
    for (let i = 1; i < n; i++) {
        if (rnd() < 0.3)
            s.addDependency(i, Math.floor(rnd() * i));
    }
    for (let m = 0; m < 50_000; m++) {
        const id = Math.floor(rnd() * n);
        if (rnd() < 0.2)
            s.cancel(id);
        else if (rnd() < 0.5)
            s.setPriority(id, Math.floor(rnd() * 50));
        else
            s.setDue(id, Math.floor(rnd() * 5000), 5000);
    }
    node_assert_1.default.ok(s.invariants().heap, 'heap invariant after 50k mutations');
    node_assert_1.default.ok(s.invariants().queueConsistency, 'queue membership after 50k mutations');
    node_assert_1.default.ok(s.isAcyclic(), 'graph must still be acyclic');
    const drained = s.plan(5000);
    node_assert_1.default.ok(drained.length > 0);
    node_assert_1.default.strictEqual(new Set(drained).size, drained.length);
    // no drained task may have an unfinished prerequisite
    const pos = new Map();
    drained.forEach((id, i) => pos.set(id, i));
    for (const [i, id] of drained.entries()) {
        for (const dep of s.getTask(id).deps) {
            const p = pos.get(dep);
            if (p !== undefined)
                node_assert_1.default.ok(p < i, `dependency ${dep} executed after dependent ${id}`);
        }
    }
});
//# sourceMappingURL=scheduler.test.js.map