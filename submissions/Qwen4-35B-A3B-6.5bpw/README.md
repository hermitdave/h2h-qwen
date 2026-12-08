# In-Memory Task Scheduler

A production-grade, dependency-free TypeScript task scheduler designed for **1,000,000+ tasks** with priorities, execution timestamps, dependency DAGs, dynamic updates, cycle detection, and O(log n) retrieval of the next executable task.

Built to the brief in [`PROMPT.md`](./PROMPT.md): no simplifications, senior-engineer review bar.

## Requirements coverage

| Requirement | Where |
|---|---|
| Priorities | `TaskInput.priority` — higher runs first; deterministic tie-breaks (scheduledAt, then FIFO) |
| Execution timestamps | `TaskInput.scheduledAt` — time heap + lazy drain; past timestamps eligible immediately |
| Dependency tracking | DAG with per-task outstanding-dep counters; completion cascades release dependents |
| Dynamic updates | `updateTask` (priority/time), `addDependencies`, `removeDependency` — all heap-safe |
| Cycle detection | Incremental targeted DFS on every edge insertion (`CycleError` with the cycle path) + whole-graph `findCycle()`/`validate()` diagnostics |
| Efficient next-executable retrieval | `nextExecutableTask()` / `claimNext()` — O(log n) worst case, O(1) steady state |
| 1M tasks | Measured: ingest 414k tasks/s, full lifecycle 234k claim+complete/s, ~555 MB heap (see [Scalability](#scalability-discussion)) |
| Architecture / data structures / complexity / tests / edge cases | This document + `src/` + `test/` |

## Quick start

```bash
npm install          # dev deps only (typescript + @types/node); zero runtime deps
npm run typecheck    # strict TS over src + test + bench
npm test             # node:test suites (runs .ts directly on Node >= 22.18)
npm run build        # emit dist/ (ESM + .d.ts)
npm run bench        # micro-benchmarks (100k scale)
npm run test:scale   # 1M-task scale harness
```

```ts
import { TaskScheduler, TaskState, TaskRunner } from 'in-memory-task-scheduler';

const scheduler = new TaskScheduler();

scheduler.addTask({ id: 'fetch', priority: 10 });
scheduler.addTask({ id: 'render', dependencies: ['fetch'], priority: 5 });
scheduler.addTask({ id: 'report', scheduledAt: Date.now() + 60_000 });

// Decide-and-run loop (or use TaskRunner for a bounded-concurrency engine):
const next = scheduler.claimNext();          // 'fetch' — highest priority due task
if (next) {
  // ... execute work for `next` ...
  scheduler.completeTask(next.id);           // 'render' becomes ready automatically
}

// Async execution engine with concurrency cap, failure reporting, graceful stop:
const runner = new TaskRunner(scheduler, {
  concurrency: 8,
  handler: async (task) => { /* ... */ },
});
runner.start();
// ... later
await runner.stop();
```

## Architecture

### Component view

```
                        ┌────────────────────────────────────────────────────┐
                        │                  TaskScheduler                     │
                        │                                                    │
  addTask ────────────► │  records: Map<id, TaskRecord>      (single source  │
  updateTask ─────────► │    of truth; O(1) lookup)          of truth)       │
  addDependencies ────► │                                                    │
  removeDependency ───► │  ┌──────────────┐        ┌───────────────┐         │
  completeTask ───────► │  │  timeHeap    │ drain  │  readyHeap    │         │
  failTask/cancelTask  │  │ (scheduledAt │ ─────► │ (priority,    │         │
  startTask/claimNext ◄─┤  │  asc order)  │  ≤now  │  scheduledAt, │         │
  nextExecutableTask ◄──┤  └──────────────┘        │  seq order)   │         │
  nextWakeupAt ───────► │   indexed binary heaps   └───────┬───────┘         │
                        │   (Map<record, index> each)      │                 │
                        │                                  ▼                 │
                        │        claimNext() pops readyHeap top → Running    │
                        │                                                    │
                        │  dependency graph: record.dependencies[] (out) +    │
                        │  record.dependents[] (reverse edges) +              │
                        │  record.remainingDependencies counter                │
                        │                                                    │
                        │  events: buffered, flushed after mutations commit  │
                        └────────────────────────────────────────────────────┘
                                              │
                                              ▼
                        ┌────────────────────────────────────────────────────┐
                        │ TaskRunner (optional policy layer)                 │
                        │  bounded concurrency, handler errors → failTask,   │
                        │  event-driven pump, timer sleep until nextWakeupAt │
                        └────────────────────────────────────────────────────┘
```

### The two-heap design

The central idea: **partition unblocked tasks by time**, and keep blocked tasks out of every heap.

- **`timeHeap`** — min-heap on `scheduledAt`. Holds unblocked tasks whose execution time is still in the future. `nextWakeupAt()` is a single peek.
- **`readyHeap`** — ordered by `(priority DESC, scheduledAt ASC, insertion seq ASC)`. Holds unblocked tasks that are executable *right now*. `claimNext()` pops the top.
- **Blocked tasks** (unmet dependencies) live in *neither* heap. They are tracked solely by a `remainingDependencies` counter and reverse-edge lists, so completing a dependency is an O(dependents) decrement — no heap traffic for tasks that can't run yet.

A lazy **drain** moves every time-heap task whose time has arrived into the ready heap. Drains are triggered at the start of every time-sensitive read (`nextExecutableTask`, `claimNext`, `listExecutableTasks`, `nextWakeupAt`) and after clock-relevant mutations. Because each task is moved at most once in its lifetime, total drain cost across the scheduler's life is O(n log n); any single call pays only for the tasks it actually moves (amortised O(1) per task, O(log n) worst case per move).

**Why not one heap?** A single heap keyed by `(scheduledAt, priority)` would make priority a tie-breaker of time — wrong semantics (a high-priority overdue task must beat a low-priority one scheduled earlier). A single heap keyed by `(priority, scheduledAt)` would put not-yet-due tasks at the top of the executable set — wrong too. The partition is what makes "next *executable* task" O(log n) with correct semantics.

**Why not a time wheel?** Fine-grained time wheels win when timers are dense and deltas are small and bounded. Here `scheduledAt` is an arbitrary epoch-ms timestamp (unbounded horizon, sparse future work), so a comparison-heap keyed on the actual timestamp is both simpler and exact. The drain is O(log n) per newly-due task either way.

### Task state machine

```
                 addTask (no deps, due)          addTask (deps) / blocked
        ┌──────────────────────────────► READY ◄────────────────┐
        │                             │  ▲   │                  │
        │  addTask (future)           │  │   │ claimNext/       │ removeDependency
        │         ▼                   │  │   │ startTask        │ hits 0
    PENDING ─── (deps unmet)          │  │   ▼                  │
        │                             │  │ RUNNING              │
        │  last dep completes ────────┤  │   │                  │
        │  (routeUnblocked:           │  │   │ completeTask     │
        │   due → READY,              │  │   ▼                  │
        │   future → SCHEDULED)       │  │ COMPLETED            │
        ▼                             │  │                      │
   SCHEDULED ─── drain (time ≤ now) ──┘  │                      │
                                         │                      │
   any non-terminal ── failTask ──► FAILED                      │
   any non-terminal ── cancelTask ──► CANCELLED                 │
                                         │                      │
   (fail/cancel with cascade:'cascade' marks all transitive     │
    dependents terminal too — iterative BFS, no recursion)      │
                                         └──────────────────────┘
```

State semantics (deliberate, documented): **`state` reflects heap residency.** A task whose time has arrived but which has not been drained yet still reports `scheduled`. Every execution-decision API drains first, so callers never observe stale scheduling; `getTask()` is a pure read and does not drain.

### Invariants (enforced by construction, checked by fuzz tests)

1. `records` is the single source of truth; every task id maps to exactly one `TaskRecord`.
2. A task is in **at most one** heap: `readyHeap` ⟺ state `ready`; `timeHeap` ⟺ state `scheduled`. Blocked (`pending`) and terminal tasks are in neither.
3. `remainingDependencies === 0` ⟺ task is unblocked (for non-terminal tasks).
4. The dependency graph is a **DAG at all times** — every edge-inserting operation runs a cycle probe first and mutates nothing on rejection.
5. Heap index maps are consistent with heap arrays at all times (verified structurally by the heap fuzz test).
6. Events are buffered during mutation and flushed only after the operation's state is fully committed — listeners observe a consistent state and may re-enter the scheduler.
7. Terminal tasks never change state again (all mutating operations throw `IllegalTransitionError`).

### Event model

`task:added`, `task:ready`, `task:started`, `task:completed`, `task:failed`, `task:cancelled`, `scheduler:drained`. Buffered-and-flushed semantics (invariant 6) make re-entrant listeners safe — a `task:ready` listener can call `claimNext()` without corrupting anything.

## Data structures

| Structure | Type | Purpose | Cost notes |
|---|---|---|---|
| `records` | `Map<string, TaskRecord>` | O(1) id → task lookup | V8 Map, ~50 B/entry overhead |
| `readyHeap` | `IndexedBinaryHeap<TaskRecord>` | executable-now ordering | array + `Map<record, index>`; all ops O(log n) |
| `timeHeap` | `IndexedBinaryHeap<TaskRecord>` | future-time ordering | same |
| `TaskRecord.dependencies` | `string[]` | declared deps (history incl. completed) | linear scan fine for realistic fan-in (≤ tens) |
| `TaskRecord.dependents` | `string[]` | reverse edges for completion cascades | O(fan-out) per completion |
| `TaskRecord.remainingDependencies` | `number` | outstanding dep counter | O(1) blocked/unblocked test |
| `stateCounts` | `Record<TaskState, number>` | incrementally maintained stats | O(1) `getStats()` |
| `pendingEvents` | buffer array | flush-after-commit events | amortised O(1) |

The **indexed** heap is the load-bearing choice: arbitrary `remove` and key-mutating `update` are O(log n) instead of O(n). Dynamic updates (`updateTask`, `addDependencies` re-blocking, fail/cancel removing from heaps) all depend on this. The heap fuzz test verifies the structural invariant (heap property at every node + index-map consistency) after random operation sequences — it caught a real `parent(i) = i >> 1` vs `(i-1) >> 1` off-by-one during development, which is exactly the class of bug indexed heaps are notorious for.

Arrays (not `Set`s) are used for dependency edges: at 1M tasks with ~1.1M edges, arrays cut per-edge memory roughly in half and iterate faster; duplicate prevention is handled by validation, and `removeDependency`'s O(k) splice is rare-path.

## API reference

| Method | Complexity | Notes |
|---|---|---|
| `addTask(input)` | O(k log n) | k = deps; validates everything before mutating anything |
| `getTask(id)` / `hasTask(id)` | O(1) | pure reads, no drain |
| `nextExecutableTask()` | O(log n) worst, O(1) steady | peek, doesn't consume; drains first |
| `nextWakeupAt()` | O(log n) worst | `now` if ready, else earliest future time, else undefined |
| `listExecutableTasks()` | O(r log r) | all executable tasks in execution order |
| `updateTask(id, patch)` | O(log n) | priority and/or scheduledAt; heap re-sift |
| `addDependencies(id, ids)` | O(V+E) worst on reachable subgraph | cycle probe first; rejects atomically |
| `removeDependency(id, depId)` | O(k + log n) | unblocks/reroutes when counter hits 0 |
| `startTask(id)` / `claimNext()` | O(log n) | ready → running |
| `completeTask(id)` | O(d log n) | d = dependents released |
| `failTask(id, opts?)` / `cancelTask(id, opts?)` | O(d log n); cascade O(V+E) | `opts.cascade: 'block' \| 'cascade'` |
| `findCycle()` / `validate()` / `stuckTasks()` | O(V + E) | iterative DFS / Kahn; diagnostics |
| `getStats()` | O(1) | incrementally maintained counters |
| events `on/off/once` | — | buffered-flush, re-entrancy safe |

Errors are a typed hierarchy (`SchedulerError` base): `TaskNotFoundError`, `DuplicateTaskError`, `InvalidTaskError`, `CycleError` (carries the cycle path), `IllegalTransitionError`, `DependencyError`.

## Complexity analysis

n = tasks, r = ready set, d = dependents of a completing task, k = fan-in/fan-out of one task, E = edges.

| Operation | Complexity | At n = 1M |
|---|---|---|
| `addTask` | O(k log n) | ~20 comparator calls per heap op |
| `nextExecutableTask` | O(1) steady; O(log n) + amortised drain | measured 28M/s steady-state |
| `claimNext` | O(log n) | measured 725k/s (100k scale, full lifecycle) |
| `completeTask` | O(d log n) | d typically ≤ 10 |
| `updateTask` | O(log n) | measured 3.6M/s on a 100k ready heap |
| `addDependencies` cycle probe | O(V+E) worst, O(fan-out) typical | measured ~1M edge-mutations/s |
| `failTask`/`cancelTask` cascade | O(V+E) over transitive dependents | iterative BFS — no stack risk |
| `findCycle` / `validate` | O(V + E) | measured 1.36s for 1M nodes / 1.1M edges |
| Memory | O(n + E) | ~555 MB heap for 1M tasks + 1.1M edges |

**Drain amortisation, made explicit:** each task enters `timeHeap` once and leaves once; every heap op on it is O(log n). Summed over the scheduler's lifetime, drains cost O(n log n) — at 1M tasks that's ~20M elementary operations spread across however many reads trigger them. No read ever pays for another read's backlog.

**Why the cycle probe is safe to keep cheap:** the probe only runs on `addDependencies` (the sole public edge-insertion path for existing tasks). `addTask` needs no probe — a brand-new task has no outgoing edges, so incoming edges cannot close a loop. The probe is a targeted DFS from the task's own dependents, stopping at the first reachable new dependency: typically a handful of nodes, worst case the full reachable subgraph.

## Edge cases

All of the following are covered by tests (`test/edge-cases.test.ts`, `test/scheduler.test.ts`, `test/fuzz.test.ts`):

| Case | Behaviour |
|---|---|
| Empty scheduler | every read returns `undefined`/`[]`/`{valid:true}`; no crashes |
| Unknown ids | typed `TaskNotFoundError` on every id-taking operation |
| Duplicate ids | `DuplicateTaskError`; rejected adds leave zero trace (validate-then-mutate) |
| Empty/NaN/Infinity inputs | `InvalidTaskError` for ids, priorities, timestamps |
| Self-dependency | `DependencyError` (also via `addDependencies`) |
| Dependency on completed/failed/cancelled task | `DependencyError` — refuses to build permanently-blocked tasks |
| Dangling dependency at `addTask` | `TaskNotFoundError` (strict referential integrity) |
| Duplicate deps in one call | deduped; counter counts each dep once |
| `addDependencies` idempotency | re-adding an existing dep is a no-op |
| Direct & transitive cycles | `CycleError` with the full path (`["a","b","c","a"]`); graph unchanged after rejection |
| 1000-node cycle closure | iterative DFS — no stack overflow, full path reported |
| Priority ties | scheduledAt, then insertion seq (FIFO fairness — no starvation) |
| `-0` vs `0`, floats, `MAX_SAFE_INTEGER` priorities | deterministic ordering |
| `scheduledAt === now` | ready (boundary is `<=`) |
| Past timestamps | immediately eligible |
| Clock jumping backwards (NTP) | drained tasks are not demoted (documented tolerance); new scheduling uses the corrected clock |
| Completing a not-yet-started task | legal from ready/scheduled ("resolve without executing"); rejected from pending |
| Double complete / fail-after-complete | `IllegalTransitionError` |
| Fail/cancel with `cascade:'block'` (default) | dependents stay pending forever — honest semantics |
| Fail/cancel with `cascade:'cascade'` | transitive dependents marked terminal; skips already-terminal; diamond-safe |
| Hub with 5000+ dependents | cascade BFS uses explicit queues (no `push(...arr)` argument-limit blowup) |
| 5000-deep completion chain | iterative release — no recursion anywhere in the hot paths |
| 2000-fan-in sink | all dependents release on last completion |
| Cancel mid-flight (runner) | handler result conflicts route to `onStateError`, never crash the loop |
| Snapshot mutation | snapshots are detached copies; scheduler immune to JS callers mutating them |
| `null` payload | preserved (only `undefined` is omitted) |
| Whitespace ids | accepted verbatim — ids are opaque |

## Design decisions & trade-offs

1. **Strict referential integrity.** Dependencies must exist at `addTask` time. Dangling deps are almost always producer bugs; failing fast beats carrying phantom edges. (Trade-off: no forward-referencing task graphs in one call — build parents first.)
2. **Physical state, logical reads.** `state` reports heap residency; decision APIs drain first. Alternative considered: computing logical state on read in `getTask()` — rejected because it would desynchronise `getTask()` from `getStats()` counters and event timing, making observability worse.
3. **Default cascade policy is `block`.** Mass-marking dependents failed is surprising; the conservative default keeps blast radius explicit, with per-call and per-instance opt-in to `'cascade'`.
4. **Events buffered until commit.** Re-entrant listeners are a real pattern (the runner itself subscribes). Flush-after-commit makes re-entrancy safe by construction instead of by discipline.
5. **Arrays over Sets for edges.** ~2× memory saving per edge at 1M scale, faster iteration; duplicate prevention lives in validation instead.
6. **Iterative everywhere.** DFS cycle probes, cascade BFS, drain loops — all explicit-stack/queue. Recursive traversal over 1M-node chains overflows the V8 stack; this is a hard production requirement, not a style choice.
7. **Snapshots, not records.** Public reads return copied `TaskSnapshot`s. One allocation per read; in exchange the scheduler's internals can never be corrupted by consumers, and the API surface stays stable.
8. **Strict terminal semantics.** No idempotent double-completes. Silently absorbing a second `completeTask` hides double-delivery bugs; callers that want idempotency can check state first.
9. **Single-instance, single-threaded.** JavaScript's run-to-now semantics make every public method atomic w.r.t. other scheduler calls — no locks, no data races. Horizontal scale is discussed below (sharding), not hidden behind fake thread-safety.

## Scalability discussion

### Measured (this repo, Node v24.22.0, Apple Silicon laptop)

Micro-bench, 100k scale (`npm run bench`):

| Operation | Throughput |
|---|---|
| `addTask` | ~1.5M ops/s |
| `nextExecutableTask` (steady-state peek) | ~28M ops/s |
| `claimNext` + `completeTask` | ~725k cycles/s |
| `updateTask` priority re-sift (100k ready heap) | ~3.6M ops/s |
| `addDependencies` edge-mutation toggle (cycle DFS) | ~1M ops/s |

Scale harness, 1M tasks + ~1.1M edges (`npm run test:scale`):

| Phase | Time | Rate |
|---|---|---|
| Ingest 1M tasks (45% with 1–3 deps, 30% future-dated) | 2.41 s | 414k tasks/s |
| `validate()` (full cycle scan + Kahn) | 1.36 s | — |
| Drain 1M scheduled tasks | 1.78 s | — |
| Execute: 1M claim+complete cycles | 4.27 s | 234k cycles/s |
| Heap after full lifecycle | **555 MB** (804 MB RSS) | — |

### Memory model at 1M

~555 MB retained heap ≈ **~500 bytes/task** with ~1.1 edges/task, comprising: `TaskRecord` (~200 B), Map entries for `records` + two heap index maps (~150 B), edge arrays and dep-list slots (~100 B), stats/events overhead, plus scalar payloads. Strings for ids are shared between `records` keys, dep arrays and edge arrays (one allocation, many references).

Levers if you need less: drop `payload` (biggest variable cost — keep tasks lean, fetch bodies out-of-band); purge terminal tasks once your audit window closes (records are retained for history by design — a `purge`/TTL policy is deployment-specific); intern ids.

### Beyond 1M: where this design bends and what to do

- **Single instance ceiling.** At ~0.5 KB/task, 10M tasks ≈ 5 GB heap — feasible on a large instance, but one process means one failure domain and one GC pause profile. The honest answer at that scale is **sharding**: partition tasks by tenant/routing-key across N scheduler instances (each fully independent — the design has no shared state), with a router in front. The per-instance complexity analysis is unchanged by shard count.
- **Restart durability.** This scheduler is deliberately in-memory: state is lost on process exit. Production patterns: (a) treat it as a *working set* cache rebuilt from a durable source of truth (DB/event log) on boot — `addTask` is 414k/s, so rebuilding 1M tasks takes ~2.4 s; (b) snapshot periodic state + replay a write-ahead journal. The event stream (`task:*`) is a natural journal feed.
- **Very high completion churn.** `completeTask` is O(d log n) because every released dependent may enter a heap. If dependents vastly outnumber completions, batch completions and drain once — the API already amortises drains, but batching cuts event/snapshot overhead too.
- **Huge fan-in hubs.** A task with 1M dependents makes its completion O(n log n) — unavoidable (all those tasks genuinely become eligible), but it means one hub completion can stall the loop for seconds. Mitigation: cap fan-in at the schema level, or chunk hub completions across event-loop turns.
- **Backpressure.** The ready heap grows without bound if production outpaces consumption. `getStats().readyHeapSize` + `readyCount` are the monitoring hooks; a production deployment should alert on ready-heap growth rate, not just size.
- **Clock assumptions.** Wall-clock (or injected monotonic) time is assumed non-decreasing for best behaviour; backwards jumps don't corrupt state (tested) but can promote a task slightly early. For strict ordering, inject a monotonic clock — the `Clock` interface exists precisely for this.
- **Multi-process sharing.** Don't. Two processes over one in-memory scheduler is a split-brain waiting to happen; shard by key instead (above), or move to a durable broker if true sharing is a requirement — at which point this library's role becomes the per-worker local scheduler, which is exactly what `TaskRunner` is shaped for.

## Testing

| Suite | File | What it proves |
|---|---|---|
| Heap unit + fuzz | `test/heap.test.ts` | ordering, indexed remove/update, 20k-op random sequences vs sorted-array oracle **with full structural invariant checks** (heap property at every node + index-map consistency) |
| Graph/cycles | `test/graph.test.ts` | 2-cycles, self-loops, 50-node transitive cycles, cross-edge false positives, 100k-deep chains (stack safety), Kahn stuck-task identification |
| Scheduler behaviour | `test/scheduler.test.ts` | 44 tests: ordering semantics, time boundaries, dependency cascades, dynamic updates, lifecycle guards, fail/cancel policies, events, re-entrancy, stats consistency |
| Edge cases | `test/edge-cases.test.ts` | 21 tests: empty states, hostile inputs, clock anomalies, 2000-fan-in, 5000-deep chains, 5000-dependent hubs, 1000-node cycle closure |
| Oracle fuzz | `test/fuzz.test.ts` | random op sequences (add/update/re-block/remove-dep/complete/fail/cancel/claim + clock drift) vs a from-first-principles oracle: full state vector **and exact ready-order** verified after every op. Seed-tunable: `FUZZ_SEED=… FUZZ_OPS=… npm test` |
| Runner | `test/runner.test.ts` | concurrency cap, failure handling + cascade, graceful stop, abort signalling, mid-flight cancel, timer wakeup, pipeline ordering |

Run everything: `npm test` (~1 s). Scale gate: `npm run test:scale` (exit 1 on bound violations).

Development note worth keeping: the fuzz-with-structural-invariants approach earned its place immediately — it caught an `i >> 1` vs `(i - 1) >> 1` parent-index off-by-one in the indexed heap that every behaviour-level test missed (the bug only corrupted *internal* structure at even indices, rarely changing the visible minimum).

## Production checklist

- [x] Zero runtime dependencies; strict TS (`strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `erasableSyntaxOnly`)
- [x] Typed error hierarchy with operational context (ids, cycle paths)
- [x] Injectable clock (tests deterministic; monotonic clocks pluggable)
- [x] Observability: `getStats()` (O(1)), seven event types, heap sizes
- [x] No recursion in any traversal (stack-safe at 1M depth)
- [x] No unbounded spreads (argument-limit safe at 100k+ fan-out)
- [x] Validate-then-mutate: rejected operations leave zero trace
- [x] Re-entrancy-safe event delivery
- [x] Graceful runner shutdown + abort signalling
- [ ] Deployment-specific: persistence/rebuild strategy, sharding, alerting on ready-heap growth (see Scalability)

## Project layout

```
src/
  index.ts       public API surface
  scheduler.ts   TaskScheduler (core)
  runner.ts      TaskRunner (bounded-concurrency execution engine)
  heap.ts        IndexedBinaryHeap
  graph.ts       iterative cycle detection + Kahn analysis
  clock.ts       Clock interface, systemClock, createManualClock
  types.ts       TaskState, inputs, snapshots, events, stats
  errors.ts      typed error hierarchy
test/            node:test suites (run .ts directly, no build step)
bench/
  bench.ts       micro-benchmarks (100k)
  scale-1m.ts    1M-task harness with sanity bounds
dist/            npm run build output (ESM + declarations)
```