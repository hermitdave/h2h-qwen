# Task Scheduler — Architecture & Design

Production-ready, in-memory task scheduler in TypeScript. This document is the
design record: architecture, data structures, complexity analysis, edge-case
catalog, and scalability discussion. Usage and API live in `../README.md`.

## 1. Requirements → design mapping

| Requirement | Where it lives | How |
|---|---|---|
| 1M+ tasks in memory | `src/scheduler.ts` | Slot-based storage, typed heap arrays, no per-task timers; measured at 1M (§6) |
| Priorities | `#readyHeap` comparator | Higher runs first; any finite number; subtraction-free comparison (§3.2) |
| Execution timestamps | `#timeHeap` + lazy `refresh()` | `runAt` epoch-ms; future tasks promoted when the clock catches up; no background threads |
| Dependency tracking | `#depsOf` / `#dependentsOf` dual adjacency | Completion/cancellation resolves dependents in O(d log n) |
| Dynamic updates | `updatePriority`, `reschedule`, `cancel`, `addDependency`, `addTask(s)` | Indexed-heap `update()`/`remove()` keep everything O(log n) |
| Cycle detection | `#findPath` (incremental) + `detectCycles()` (full audit) | Adding a *new* task provably cannot cycle (§4.3); runtime edges are DFS-checked and rejected atomically |
| Efficient next-task retrieval | `nextTask()` / `peekTask()` | O(1) peek, O(log n) pop from the ready heap |
| Tests | `tests/` (92 tests) | Unit, semantic, edge-case, cycle, **differential vs a naive reference**, and a 1M-task stress gate (§7) |

## 2. Architecture

### 2.1 Component overview

```
                         ┌────────────────────────────────────────────┐
                         │              TaskScheduler<P>              │
                         │                                            │
  TaskInput ──addTask──► │  ┌──────────┐   id→slot   ┌─────────────┐  │
  (id, priority,         │  │ idToSlot │◄───────────►│ slot records │  │
   runAt, dependsOn,     │  │  Map     │             │ (TaskRecord) │  │
   payload)              │  └──────────┘             └──────┬──────┘  │
                         │         ▲                        │         │
                         │  ┌──────┴───────┐    ┌───────────▼───────┐ │
                         │  │  freeSlots   │    │  #depsOf /        │ │
                         │  │  (recycled   │    │  #dependentsOf    │ │
                         │  │   slot ids)  │    │  (dual adjacency) │ │
                         │  └──────────────┘    └───────────────────┘ │
                         │                                            │
                         │   scheduling structures (mutually          │
                         │   exclusive per task):                     │
                         │   ┌────────────┐ ┌────────────┐ ┌────────┐ │
                         │   │ #readyHeap │ │ #timeHeap  │ │#blocked│ │
                         │   │ prio desc, │ │ runAt asc, │ │ (Set)  │ │
                         │   │ runAt asc, │ │ prio desc  │ │        │ │
                         │   │ seq asc    │ │            │ │        │ │
                         │   └─────┬──────┘ └─────┬──────┘ └───┬────┘ │
                         │         │              │  refresh() │      │
                         │   nextTask()      clock catches up  │      │
                         └─────────┼──────────────┼────────────┼──────┘
                                   ▼              ▼            ▼
                         complete()/fail()/cancel() → re-evaluate dependents
```

Two indexed binary heaps (`BinaryHeap<T>` in `src/heap.ts`) do the ordering
work; a `Set` holds dependency-blocked tasks; dual adjacency maps maintain the
dependency DAG. Everything is synchronous and single-threaded — the JS event
loop makes locking unnecessary (§6.4).

### 2.2 Task lifecycle

```
            addTask/addTasks
                  │
                  ▼
        ┌───────────────────┐   deps resolved && runAt ≤ now   ┌─────────┐
        │      PENDING      │ ───────────────────────────────► │  READY  │
        │ (time-heap or     │ ◄─────────────────────────────── │ (heap)  │
        │  blocked set)     │  addDependency / reschedule-future│         │
        └───────────────────┘                                   └────┬────┘
                  ▲                                                  │ nextTask()
                  │ refresh(): runAt passed, deps unresolved         ▼
                  │                                          ┌─────────┐
        clock advances past runAt ─────────────────────────► │ RUNNING │
                                                             └────┬────┘
                        complete() / fail() / cancel()            │
                  (terminal: purged immediately) ◄─────────────────┘
```

Internal states are `PENDING | READY | RUNNING`. Terminal outcomes
(`completed`, `failed`, `cancelled`) are **not stored**: see the purge policy.

### 2.3 Key design decisions (and the alternatives rejected)

**D1. Pull-based dispatch with lazy time promotion.** The scheduler owns no
timers and no background loops. `nextTask()`/`peekTask()`/`waitTimeMs()` call
`refresh()`, which pops the time heap while its top is due and routes each
task to the ready heap (deps resolved) or the blocked set (deps outstanding).
Each task is promoted at most once per (runAt, dependency) change, so the
sweep is amortised O(log n) per task and O(1) when nothing is due.
*Rejected:* a timer per task (1M timers = unmanageable GC and wake-up cost) or
a background ticker thread (contention, precision limits, shutdown hazards).
Callers that need to idle precisely use `waitTimeMs()` as a sleep hint.

**D2. Slot-based storage with recycled slots.** Tasks live in a dense array
addressed by integer slots from a free list; a `Map<string, number>` translates
public ids to slots. All hot structures (heaps, blocked set, adjacency maps,
position indexes) key on **slots**, never strings — heap sifts move small
integers, and string hashing stays out of the inner loop. Slots are recycled
the moment a task terminalises, so memory scales with *live* tasks, not
cumulative throughput.
*Rejected:* string-keyed everything (heap comparisons hash strings; GC pressure
from millions of ids); monotonic slot allocation (unbounded growth under churn).

**D3. Purge policy for terminal tasks.** On `complete`/`fail`/`cancel` the
record is dropped, the slot recycled, and the id retired. Consequences, all
deliberate and documented:
- `getTask`/`cancel`/`complete` on a terminal id throw `TASK_NOT_FOUND`;
- history survives only in `stats()` totals and `onTaskEvent` (observers that
  need an audit trail persist events externally);
- dependents' dependency sets are cleaned *at terminalisation* (step 3 of
  `#finalizeTask`), so a recycled slot can never masquerade as a live
  dependency of someone else. This is the single most dangerous interaction in
  the design and is covered by dedicated tests (`edge-cases.test.ts`).
*Rejected:* retaining terminal tasks (memory grows with throughput; forces TTL
sweeper timers) or a separate tombstone structure (same cost, more code).

**D4. Cancellation counts as dependency-resolved.** A cancelled task unblocks
its dependents. The alternative — a cancelled task blocks its dependents
forever — converts one cancellation into a permanent dead-branch needing
manual surgery. Callers that need "cancel must not proceed" semantics can
check `stats().cancelledTotal` / events and re-insert a substitute task.

**D5. `complete()` requires `running`.** The scheduler refuses to fabricate
execution history: a ready task must be handed out by `nextTask()` first.
Cancelling a running task does *not* preempt the worker (the scheduler cannot
stop user code); it marks the task resolved so dependents proceed and a late
`complete()` throws `TASK_NOT_FOUND`.

**D6. Two-phase atomic batch admission.** `addTasks` validates and resolves
*everything* (ids, finiteness, duplicates, capacity, dep existence against the
live map **and** the batch) before mutating anything, then allocates all slots,
then wires edges. A bad entry inserts nothing. Dependencies inside a batch may
reference any entry regardless of order.

**D7. Cycle checks only where cycles are possible.** A newly added task cannot
participate in a cycle (proof in §4.3), so `addTask` never pays a graph
traversal. `addDependency` on existing tasks does: an iterative DFS over the
dependents graph, O(V+E) over the affected component, executed *before* any
mutation so rejection is atomic.

**D8. Injectable clock.** All time flows through a `Clock` interface; the
default is `Date.now()`. Tests inject a fake clock, making promotion,
eligibility boundaries, and drain ordering fully deterministic without real
waiting.

## 3. Data structures

### 3.1 Storage (per scheduler instance)

| Structure | Type | Role | Cost |
|---|---|---|---|
| `#records` | `(TaskRecord \| null)[]` | Dense slot → record; `null` = free slot | O(live slots) |
| `#idToSlot` | `Map<string, number>` | Public id → slot | O(live) |
| `#freeSlots` | `number[]` | Recycled slot stack | O(peak churn) |
| `#readyHeap` | `BinaryHeap<number>` | Eligible tasks, best-first | O(ready) |
| `#timeHeap` | `BinaryHeap<number>` | Future-scheduled tasks, runAt-first | O(future) |
| `#blocked` | `Set<number>` | Past-runAt but dep-blocked tasks | O(blocked) |
| `#depsOf` | `Map<number, Set<number>>` | Task → unresolved deps (slots) | O(edges) |
| `#dependentsOf` | `Map<number, Set<number>>` | Task → tasks waiting on it | O(edges) |
| counters | `number` × 7 | live/pending/ready/running + totals | O(1) |

A task is in **at most one** scheduling structure at any time (ready heap, time
heap, blocked set) and in none while running or terminal. `validate()` audits
exactly this, plus heap order, edge symmetry, id/slot consistency, and counter
accuracy.

`TaskRecord` fields: `slot`, `id`, `priority`, `runAt`, `seq` (monotonic
insertion counter — the FIFO tie-breaker, never reused even when slots are),
`createdAt`, `payload`, `state`.

### 3.2 Indexed binary heap (`BinaryHeap<T>`)

The scheduler's core primitive. A plain binary heap cannot remove or
re-prioritise an *arbitrary* element efficiently — which cancel/reschedule/
updatePriority demand. The indexed variant keeps a position map
(`Map<T, number>`, item → array index) alongside the item array:

- `push` / `pop` — O(log n) (append+sift-up / move-last-to-root+sift-down)
- `remove(item)` — O(log n): swap the hole with the last element, then a
  **single-direction** sift (`#fix`)
- `update(item)` — O(log n): re-fix after an external key change (priority
  mutated on the record)
- `peek` / `has` / `size` — O(1)

**`#fix` correctness (single-direction sift is exact).** Let `x` be the
displaced element at index `i`, `p` its parent, and `x_old` the element
previously at `i` (or `x`'s own old key for an in-place update). The untouched
rest of the tree is a valid min-heap, so `p ≤ x_old ≤ c` for `x`'s children
`c`.
- If `x < p`: then `x < p ≤ x_old ≤ c`, so `x` cannot violate anything below
  it — one `siftUp` suffices.
- If `x ≥ p`: `x` may be too large for its children — one `siftDown` suffices
  (moving down never worsens the parent relation, since `p` is unchanged).

Hence `compare(x, parent) < 0 ? siftUp : siftDown` is minimal and correct for
*any* total-order comparator. Items must be unique (the position map is keyed
by item); the scheduler uses dense integer slots, unique by construction.

**Comparators** (min-heap = "best first"; all comparisons subtraction-free):

- Ready heap: `priority desc → runAt asc → seq asc`
- Time heap: `runAt asc → priority desc → seq asc`

Subtraction-free comparison (`cmpNum`: `a===b ? 0 : a<b ? -1 : 1`) matters at
extremes: `1.8e308 - (-1.8e308)` overflows to `Infinity` and
`Infinity - Infinity` is `NaN`, which would silently corrupt heap order. With
sign-comparison, any finite double pair is safe. Tested explicitly.

### 3.3 Dependency graph

Dual adjacency: `depsOf[u] = {v…}` (u waits on v) and `dependentsOf[v] = {u…}`
(v's downstream consumers). Both directions are maintained in lockstep, and
`validate()` audits the symmetry — an edge present in one map but not the
other is an `INTERNAL` violation. Unblocking on terminalisation is a single
pass over `dependentsOf[t]`; edge cleanup on purge is a single pass over
`depsOf[t]`.

## 4. Algorithms

### 4.1 Admission (`addTask` / `addTasks`)

Two-phase (§2.3 D6). Phase 1 (pure): validate id/priority/runAt/dependsOn
shapes, reject duplicates (live + within batch), resolve every dep id against
`#idToSlot ∪ batch`, enforce capacity (`live + batch ≤ capacity`). Phase 2
(mutation): allocate slots + records for the whole batch, wire edges, place
each task:

```
deps resolved && runAt ≤ now  → ready heap
runAt > now                   → time heap   (deps may also be outstanding)
else                         → blocked set
```

### 4.2 Dispatch (`nextTask`) and lazy promotion (`refresh`)

`refresh(now)` pops the time heap while `top.runAt ≤ now`, routing each popped
task to the ready heap (deps resolved) or blocked set (deps outstanding).
`nextTask()` = `refresh()` + one ready-heap pop + state transition to RUNNING.
`peekTask()` is the same without the pop.

The subtle hazard `refresh` handles: the clock can advance *without* anyone
calling refresh, so time-heap entries can be stale (runAt already past). Every
path that changes eligibility (`#reevaluate`, used by dep-resolution,
reschedule, addDependency) therefore **detaches the task from all structures
first** (including a stale time-heap entry) and re-places it — this is what
prevents double-enqueue, i.e. a task being handed out twice. Dedicated test:
`edge-cases.test.ts` "stale time-heap entries cannot double-enqueue".

### 4.3 Cycle detection

**Adding a new task can never create a cycle.** Proof: a cycle is a closed
loop of dependency edges. A freshly added task X has edges only *outgoing from
its deps into X* (deps → X); no existing edge originates at X (X did not
exist), so X has in-degree-only attachment and cannot lie on any loop. X's
self-dependency (`dependsOn` containing X's own id) is the degenerate loop of
length 1 and is rejected explicitly as `CycleError([id, id])`. Therefore
`addTask`/`addTasks` never traverse the graph — admission stays O(1) amortised
per task.

**`addDependency(taskId=X, dependsOnId=Y)` must check.** Adding "X waits on
Y" closes a loop iff Y already transitively waits on X. In stored terms:
iff `Y` is reachable from `X` by following `dependentsOf` edges (path
`X →d₁→ … →Y` means `Y` waits on `dₙ` waits on … waits on `X`). The check is
an **iterative** DFS (explicit stack; recursion would overflow on ~1M-deep
chains — tested at 10k depth, and the stack doubles as the current path so the
cycle path extraction is a slice). It runs *before* any mutation: a rejected
edge leaves the scheduler bit-identical (asserted via `validate()` after every
rejection in tests). Duplicate edges are idempotent no-ops.

**`detectCycles()`** is a full-graph defensive audit (iterative DFS with
white/grey/black colours, up to 10 cycles reported). Because every mutation
path checks, an empty result is the expected outcome; the API exists so
operators and tests can assert the invariant rather than trust it.

### 4.4 Terminalisation (`complete` / `fail` / `cancel`)

One code path (`#finalizeTask`), four ordered steps:

1. **Detach** from whichever structure holds it; fix counters; emit the
   terminal event (cause-then-effect ordering for observers).
2. **Unblock dependents**: for each `d ∈ dependentsOf[t]`, remove `t` from
   `depsOf[d]` and `#reevaluate(d)` (detach-all-structures, then re-place:
   ready / time / blocked). Dependent tasks can never be RUNNING here (they
   were gated on `t`), and the guard is defensive anyway.
3. **Clean incoming edges**: for each `dep ∈ depsOf[t]`, remove `t` from
   `dependentsOf[dep]` — critical for slot recycling (D3).
4. **Purge**: drop record, retire id, recycle slot, bump totals.

## 5. Invariants (what `validate()` audits)

Structural invariants hold at *any* clock value:

1. Every live record's id maps back to its own slot; ids are unique; the
   id→slot map size equals the live count.
2. `priority` and `runAt` are finite; internal state ∈ {PENDING, READY, RUNNING}.
3. Structure membership is exclusive: a task is in ≤1 of {ready, time, blocked};
   READY ⇒ in ready heap; PENDING ⇒ in exactly one; RUNNING ⇒ in none.
4. Blocked ⇒ has ≥1 unresolved dependency.
5. Both heaps satisfy the heap-order property for their comparator.
6. Dependency edges are symmetric across `depsOf`/`dependentsOf`, reference
   only live slots, and are never self-edges.
7. Counters (live/pending/ready/running) equal independently recomputed values;
   `blocked.size = pending − timeHeap.size`.

Semantic eligibility (ready ⇔ deps resolved ∧ runAt ≤ now) holds after
`refresh()`; the test-suite's `auditSemanticInvariants` asserts it on every
operation of the randomized workloads.

## 6. Complexity analysis

n = live tasks, m = ready tasks, f = future-scheduled tasks, b = blocked,
d = dependents of a terminating task, k = dependencies of a task,
V/E = dependency-graph vertices/edges.

| Operation | Complexity | Notes |
|---|---|---|
| `addTask` | O(1) amortised + O(k) | No graph traversal (new node can't cycle, §4.3) |
| `addTasks` (batch m) | O(m log n + Σk) | Two-phase; atomic |
| `nextTask` | O(log n) amortised | Refresh sweep (amortised per promotion) + one pop |
| `peekTask` | O(log n) worst | Refresh only |
| `complete` / `fail` | O((1 + d) log n) | Detach + unblock dependents + purge |
| `cancel` | O((1 + d + k) log n) | Same, plus incoming-edge cleanup |
| `updatePriority` | O(log n) | Indexed-heap `update()`; blocked = O(1) (no order) |
| `reschedule` | O(log n) | Detach + re-place |
| `addDependency` | O(V + E) worst, O(1) typical | Incremental DFS over affected component only |
| `refresh` | amortised O(log n) per promoted task; O(1) idle | Each task promoted ≤ once per change |
| `waitTimeMs` | O(log n) worst | Refresh + O(1) peek |
| `getTask` | O(1) | |
| `listTasks` | O(n) | Admin/debug only |
| `stats` | O(1) | Incremental counters |
| `detectCycles` | O(V + E) | Full audit |
| `validate` | O(n + E) | Full structural audit |
| Memory | O(n + E) | Scales with **live** tasks (purge policy) |

At n = 1M the heap depth is log₂(10⁶) ≈ 20 — every heap op touches ~20 cache
lines per sift level in the worst case, and the item arrays hold *integers*
(slot indices), so sifts are comparison-cheap and cache-dense.

## 7. Scalability (measured, not estimated)

Hardware: Apple M3 Max, Node v24.22.0, single thread. Workload: 1,000,000
tasks, priorities 0–99, ~50% scheduled up to 1h into the future, ~30% carrying
1–2 dependencies on random earlier tasks (random DAG). Full numbers are
reproducible via `npm run bench`:

| Phase | Time | Throughput |
|---|---|---|
| Bulk admission (10 × 100k `addTasks`) | 1.6 s | ~625k tasks/s |
| `validate()` full structural audit | 0.7 s | ~1.4M tasks/s |
| Drain (1M × `nextTask`+`complete`, clock advancement) | 3.7 s | ~270k dispatches/s |
| **End-to-end** | **6.0 s** | **~167k tasks/s** |
| Memory at peak | RSS ≈ 0.99 GB, heap ≈ 0.35 GB | ≈ 350 B/task (heap) |

Observations and headroom:

- **No asymptotic surprises.** Admission, dispatch, and terminalisation all
  track their analysed bounds; the drain does 2M heap ops (pop + re-place) in
  3.7 s.
- **Memory is the binding constraint**, not CPU. ~350 B/task at 30% density:
  record objects, two `Set`s per dependent task, the id map, and two heap
  position maps. At 10M tasks expect ~3.5 GB. Growth path, in order of
  cost/benefit: (a) intern string ids to int32 (kills the string-keyed maps'
  hashing and GC load); (b) specialise `BinaryHeap<number>` onto
  `Int32Array` items + a position array (removes boxing, ~2× heap speedup);
  (c) flatten records into SoA typed arrays (priority/runAt/seq/state as
  parallel arrays; payload in a side map); (d) shard into independent
  scheduler instances by id hash or priority band, each with its own capacity —
  the class has no shared state, so sharding is trivial above it; (e) run
  shards in `worker_threads` to escape the single-heap GC.
- **Capacity as admission control.** `capacity` bounds live tasks and fails
  fast (`CapacityExceeded`) instead of OOM-killing the process — the primary
  production guard rail.
- **GC pressure** is concentrated in per-view allocation (`nextTask` returns a
  fresh snapshot including a copied deps array) and `Set` iteration at
  terminalisation. Both are proportional to *work done*, not to n. A
  zero-allocation variant (reuse views, store deps in flat arrays) is the
  first optimisation if profiling demands it.
- **Why not a time wheel?** Wheels win for integer-tick, bounded-range
  scheduling (kernel timers, network stacks). Here timestamps are arbitrary
  epoch-ms doubles spanning ±1.8e308 with dynamic rescheduling — a wheel would
  need unbounded slots or coarse buckets plus overflow lists, losing the O(1)
  exact-`waitTimeMs` guarantee the heap gives for free.
- **Why not a sorted array / balanced tree?** A sorted array makes arbitrary
  removal O(n) memmove; a red-black tree gives the same O(log n) as the heap
  but with pointer-chasing per node (cache-hostile at 1M) and far more code to
  audit. The heap wins on constants and simplicity; the only thing a tree
  would add (ordered iteration) is not required by the spec and is available
  via `listTasks()` + sort when needed.

### 7.1 Concurrency & operational notes

- Single-threaded, synchronous, lock-free by construction. Not shareable
  across `worker_threads` without an external mutex; shard instead (§above).
- `onTaskEvent` is invoked synchronously after state is consistent; callbacks
  must not mutate the scheduler re-entrantly, and exceptions raised inside
  them are swallowed (an observer failure can never corrupt or stall
  scheduling).
- The clock is assumed **monotonically non-decreasing**. A backwards clock
  jump would leave already-promoted tasks in the ready heap (harmless — they
  stay dispatchable) and could strand future tasks in the blocked set until
  the clock catches up again (they re-promote on the next refresh). `validate()`
  remains green either way.
- `dispose()` releases everything and makes further use throw `Disposed`.

## 8. Edge-case catalog

Every row is covered by an automated test (file → test name).

| Edge case | Behaviour | Test |
|---|---|---|
| Empty scheduler | `nextTask`/`peekTask` → null, `waitTimeMs` → 0, stats all zero | scheduler.test → "empty scheduler behaves predictably" |
| Duplicate id (live or in-batch) | `DUPLICATE_ID`, batch atomic | scheduler.test → "duplicate ids…", "addTasks is atomic…" |
| Unknown dependency | `TASK_NOT_FOUND`, nothing inserted | scheduler.test → "unknown dependency…" |
| Self-dependency | `CycleError([id, id])` at add and at `addDependency` | scheduler.test, cycles.test |
| 2-/3-node cycles at runtime | Rejected with cycle path; graph bit-identical after rejection | cycles.test |
| 10k-deep ring | Iterative DFS — no stack overflow; full path returned | cycles.test → "long ring…10k" |
| Cycles impossible at admission | New nodes provably can't cycle; no traversal cost | §4.3 + cycles.test |
| NaN / ±Infinity priority or runAt | `VALIDATION` rejection | scheduler.test → "validation rejects malformed inputs" |
| ±1.8e308 priorities & runAt | Subtraction-free comparators keep heap order exact | scheduler.test, edge-cases.test |
| `runAt === now` boundary | Eligible (`<=` semantics) | scheduler.test → "refresh(now)…", edge-cases → "reschedule to exactly now" |
| Negative / past runAt | Immediately eligible | scheduler.test → "past and negative runAt" |
| FIFO ties | Equal priority+runAt → insertion order; survives slot recycling via monotonic `seq` | scheduler.test → "FIFO survives slot recycling" |
| Slot recycling vs stale deps | Purged task's slot never masquerades as a dependency; dependents' dep sets cleaned at terminalisation | edge-cases.test → "slot recycling…" |
| Stale time-heap entries | Detach-before-replace in `#reevaluate` prevents double-enqueue / double-dispatch | edge-cases.test → "stale time-heap…" |
| Complete non-running task | `INVALID_STATE` (ready/pending), state untouched | scheduler.test |
| Complete/fail/cancel twice | Second call → `TASK_NOT_FOUND` (purge policy) | scheduler.test, edge-cases.test |
| Cancel running task | Resolved without preemption; late `complete()` → `TASK_NOT_FOUND`; dependents unblock | scheduler.test, edge-cases.test |
| Cancel blocked task | Its own dependents unblock (D4) | edge-cases.test |
| Dep on running task | Allowed; unblocks when the dep completes | scheduler.test |
| `updatePriority`/`reschedule` on running | `INVALID_STATE` | scheduler.test |
| Fan-out 5k dependents | One completion unblocks all | edge-cases.test |
| Capacity exceeded (single + batch) | `CAPACITY_EXCEEDED`, atomic | scheduler.test, edge-cases.test |
| Batch with forward references | Any order within batch resolves | scheduler.test |
| Throwing event callback | Swallowed; scheduler unaffected | scheduler.test |
| Disposed scheduler | All ops throw `Disposed` | scheduler.test, edge-cases.test |
| 20k-cycle churn | Records array stays bounded; invariants hold | edge-cases.test → "churn…" |
| Independent instances | Same id in two schedulers is fine | edge-cases.test |

## 9. Testing strategy

1. **Unit** (`heap.test.ts`): heap order, arbitrary removal, key updates in
   both directions, 20k-op randomized interleave vs structural audit, 100k
   sorted-drain.
2. **Semantic** (`scheduler.test.ts`): every API contract above, error codes,
   event sequences, stats accuracy, a 2000-op randomized mixed workload with
   invariant audits.
3. **Edge cases** (`edge-cases.test.ts`): the catalog in §8, including the
   two nastiest interactions (slot recycling, stale time-heap) and a
   600-op churn loop auditing after *every* operation.
4. **Cycles** (`cycles.test.ts`): rejection, atomicity, path shape, deep
   rings, no false positives on diamonds/shortcuts, full-graph audit.
5. **Differential** (`differential.test.ts`): a naive reference implementation
   (linear scans, first-principles eligibility) runs side-by-side over
   identical seeded operation sequences; after every op the full live-task
   fingerprint, `nextTask` choice, and counters must match. This is the
   strongest net against incremental-structure bugs — it caught a real
   batch-wiring defect during development.
6. **Stress gate** (`stress.test.ts`): the 1M-task add/validate/drain run of
   §7 with a generous regression gate (240 s) plus a 100k fast smoke that
   runs in every CI pass.

Determinism: every randomized test is seeded (mulberry32); CI runs are
reproducible.
