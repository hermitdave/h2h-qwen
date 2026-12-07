# Million-Task Scheduler — design, implementation, verification

A production-grade in-memory task scheduler for **1,000,000+ tasks** with
priorities, execution timestamps, dependency tracking, dynamic updates, cycle
detection, and O(1)-amortised retrieval of the next executable task.

Everything here is measured on this machine (Apple M3 Max, Node 22), not
assumed. The measured numbers are in §6.

---

## 1. Problem statement and the design decision that matters

A naive scheduler stores tasks in a list and, to answer "what runs next?",
scans all tasks for (a) dependencies satisfied and (b) timestamp reached.
That is **O(n) per retrieval**, so 1M tasks × 1M retrievals = 10¹² operations.
It does not work, and no amount of micro-optimisation fixes an O(n²) total.

The design therefore has to make three things cheap simultaneously:

1. **Retrieval of the next executable task** — must be O(1), not O(n).
2. **Dynamic updates** (priority, timestamp, dependency changes) — must not
   force a rebuild of the queue.
3. **Cycle detection on dependency addition** — must not traverse the whole
   graph per edge, because a real workload has millions of edges.

The solution is a **two-queue gate** plus **incrementally maintained graph
state**, all stored as flat typed arrays (struct-of-arrays) rather than
objects.

---

## 2. Architecture

```
                 ┌──────────────────────────────────────────────┐
                 │              MillionTaskScheduler            │
                 │                                              │
  addTask ─────► │  time gate: due > clock  ─►  FUTURE heap     │
                 │  due <= clock            ─►  READY heap      │
                 │  blocked > 0             ─►  no queue        │
                 └──────────────┬───────────────────────────────┘
                                │
   peekNext/popNext ────────────┤   O(1) after promotion cascade
                                │
   complete(task) ──────────────┤   decrement blocked[dependents]
                                │   newly-unblocked tasks re-enter a queue
   addDependency ───────────────┤   depth check O(1); bidirectional
                                 │  search only for ambiguous edges
                                 ▼
      SoA store: prio, due, status, blocked, depth, adjacency lists
```

### 2.1 The two queues

Every task that is *dependency-free* sits in exactly one of two indexed heaps:

- **`future`** — dependency-free but its execution timestamp has not been
  reached. Ordered by `due` ascending. This is the *time gate*.
- **`ready`** — dependency-free **and** timestamp reached. Ordered by
  `(priority desc, due asc, id asc)` in `priority` mode, or
  `(due asc, priority desc, id asc)` in `deadline` mode. This is the
  *next-executable* structure.

A blocked task (unsatisfied prerequisites) is in **no** queue.

Consequences:

- `ready.peek()` is *always* genuinely executable. No filtering scan is needed
  at retrieval time, because nothing in `ready` can be blocked or time-gated.
- Advancing the clock promotes tasks from `future` into `ready`. Each task
  crosses that gate **at most once**, so the cascade is amortised O(1) per
  retrieved task.
- There are **no stale entries**. The heap supports true `remove(id)` and
  `update(id)`, so cancelling or re-prioritising a task never leaves dead
  entries that must be skipped on pop (the usual lazy-deletion heap).

### 2.2 Dependency bookkeeping

- `blocked[id]` = number of **unsatisfied** prerequisites. A task is
  executable iff `blocked[id] === 0`.
- `depHead/depTo/depNext` = forward adjacency (task → its prerequisites).
- `depentHead/depentTo/depentNext` = **reverse** adjacency (prerequisite → its
  dependents).

Reverse adjacency is the key scalability lever: when a task completes, we walk
only its *dependents* (O(degree)) and decrement their counters. Without it,
completion would require rescanning all tasks to find who depended on it — O(n)
per completion, which is the same O(n²) trap as the naive scan.

`blocked` counts *unsatisfied* prerequisites, not edge count. That distinction
is load-bearing: if a prerequisite is already DONE, removing the (redundant)
edge must **not** decrement the counter, otherwise the dependent becomes
under-blocked and executes too early. There is a dedicated test for this (§5).

### 2.3 Cycle detection: maintained `depth` plus exact search

`depth[v]` is the length of the longest prerequisite chain ending at `v`,
maintained so that

```
for every dependency edge u -> p  (u requires p):  depth[u] > depth[p]
```

A prerequisite path therefore has **strictly decreasing depth at every step**.
A cycle created by adding `id -> dep` would be a path `dep → … → id`, which
would require `depth[dep] > depth[id]`. Hence:

- **`depth[dep] <= depth[id]` proves no cycle exists** — accept in O(1), with no
  traversal.
- **`depth[dep] > depth[id]` is ambiguous** — the graph may still be a DAG, so
  an exact test runs. If a cycle is found, `CycleError` is thrown *before* any
  mutation (the graph is never left in a cyclic state). Otherwise `depth[id]`
  is lifted to `depth[dep] + 1` and the increase propagates to transitive
  dependents so the invariant — and thus the O(1) test — stays valid forever.

Note that depth is only ever used as a **proof of acyclicity**, never as a
proof of a cycle. Using it as a shortcut the other way round (a plain
longest-chain `level` check with no fallback) is unsound — a cycle can exist
where `depth[dep] < depth[id]` — which is exactly the early bug this design
avoids.

The exact test is a **bidirectional search**: expand from `dep` along
prerequisite edges and from `id` along dependent (reverse) edges, always from
the smaller frontier, and fail as soon as the frontiers meet. Meeting at node
`m` means `dep →* m` and `m →* id`, so `dep →* id`: a cycle. If either
frontier empties without a meeting, no such path exists. Cost is bounded by the
*smaller* closure, not by the whole graph, and it uses two flat scratch stacks
plus one stamp array — zero allocation per call.

**Measured evidence for why this matters:** the first implementation ran a DFS
from the prerequisite on every single `addDependency`. That is O(V·E) — 10M
edge additions took **210 seconds**, and the 2M-linear-chain case hung
indefinitely. The depth + bidirectional version does the same 10M-edge build in
**250 ms** (1M edges in ~94 ms) and the 2M chain in **708 ms**. This is not a
cosmetic optimisation; the naive version is not deployable at the target scale.

---

## 3. Data structures

For `n` tasks and `m` dependency edges:

| Structure | Type | Bytes/entry | Purpose |
|---|---|---|---|
| `prio` | `Int32Array(n)` | 4 | priority |
| `due` | `Float64Array(n)` | 8 | execution timestamp |
| `status` | `Uint8Array(n)` | 1 | PENDING/READY/FUTURE/RUNNING/DONE/CANCELLED |
| `blocked` | `Int32Array(n)` | 4 | unsatisfied prerequisite count |
| `depth` | `Int32Array(n)` | 4 | longest chain length (cycle detection) |
| `depHead`, `depentHead` | `Int32Array(n)` | 8 | adjacency list heads |
| `depTo`, `depNext`, `depentTo`, `depentNext` | `Int32Array(m)` each | 16 per edge | forward + reverse edges |
| `ready.heap`, `ready.pos` | `Int32Array(n)` each | 8 | indexed heap for ready queue |
| `future.heap`, `future.pos` | `Int32Array(n)` each | 8 | indexed heap for future queue |
| `stamp`, `stackDown`, `stackUp` | `Int32Array(n)` each | 12 | cycle-search scratch, reused |

Total ≈ **44 bytes per task + 16 bytes per edge**, plus one `Map` for
string-key → id resolution (only for tasks that are given a key).

Per-task breakdown (1M tasks): `prio` 4 + `due` 8 + `status` 1 + `blocked` 4 +
`depth` 4 + `depHead` 4 + `depentHead` 4 = 25 bytes, plus the two indexed
heaps at 8 bytes each (`heap` + `pos`) = 16, plus cycle scratch (`stamp`,
`stackDown`, `stackUp`) = 12. Total **44 bytes/task → ~44 MB**.

Per edge: `depTo` + `depNext` + `depentTo` + `depentNext` = 16 bytes.

**Measured footprint** (1M tasks, 10M edges): **229.8 MB of array data**,
**292.6 MB process RSS**. Note the edge arrays are *pre-allocated* to
`edgeCapacity`, so oversizing that argument wastes memory — 12M slots costs
48 MB even when only 10M edges exist. Pass an `edgeCapacity` close to the real
edge count (or let it grow geometrically from a smaller start) to keep the
footprint near 44 MB + 16 MB/edge.

**Why struct-of-arrays instead of task objects.** A per-task object with two
Set/Map dependency collections costs roughly 200–300 bytes per task and
allocates 1M objects. SoA keeps the hot data in contiguous typed arrays: no
pointer chasing, no per-entry GC pressure, and the comparator reads two array
slots instead of two object property lookups. The object-based version would be
several times the measured 230 MB and slower per operation.

**Why an indexed heap instead of a lazy-deletion heap.** A lazy heap pushes a
new entry per update and skips stale ones on pop. Under heavy dynamic mutation
(that's a stated requirement) it leaks entries: 1M tasks with 200k updates
would grow the heap beyond the task count and make `peek` ambiguous. The
indexed heap keeps exactly one entry per live task, with O(log n) true delete
and O(log n) re-heap, backed by the `pos` array that maps id → heap slot.

**Sentinel note.** The "no more entries" sentinel is `-1`, not `0xffffffff`.
`Int32Array` stores `0xffffffff` as `-1`, so `e !== 0xffffffff` would always be
true and every adjacency traversal would loop forever. That exact bug was
encountered and fixed during development; the comment in `heap.ts`/`scheduler.ts`
records it.

---

## 4. Complexity analysis

Let `n` = tasks, `m` = dependency edges, `d` = a node's degree.

| Operation | Complexity | Notes |
|---|---|---|
| `addTask` | O(log n) | one heap insert; O(1) if you ignore the sift |
| `addDependency` | **O(1) typical**, O(d) when lifting, worst case O(min closure) | O(1) when `depth[dep] <= depth[id]`; otherwise bidirectional search + depth propagation |
| `removeDependency` | O(d) | unlink from both adjacency lists |
| `setPriority` | O(log n) | one re-heap in `ready`; `future` is time-ordered so it needs none |
| `setDue` | O(log n) | re-heap in whichever queue holds the task |
| `cancel` | O(d) + O(d log n) | O(1) without cascade; with `cascadeCancel` it is O(subgraph) |
| `complete` | O(d) + O(d log n) | walk dependents; re-heap only newly unblocked tasks |
| `peekNext` / `popNext` | **O(1) amortised** | O(k log n) only when a clock jump promotes k tasks |
| `plan` (full drain) | O(n log n + m) | n pops + m counter decrements |
| `isAcyclic` | O(n + m) | Kahn over the live subgraph — audit tool, not per-add |
| `snapshot` | O(n + m) | serialisation |

Space: O(n + m), with the scratch arrays reused across cycle checks.

**The critical bounds:** retrieval is O(1) not O(n), so a full drain of 1M
tasks is O(n log n) ≈ 20M operations rather than O(n²) ≈ 10¹². Dependency
addition is O(1) in the common case rather than O(V), which is what makes
dense graphs affordable.

---

## 5. Edge cases handled (each is a test)

1. **Empty scheduler** — `peekNext` returns -1, `plan` returns `[]`.
2. **Negative and fractional timestamps** — `due` is `Float64`, comparisons are
   on real numbers; `plan(-1001)` works.
3. **Clock rewinding / non-monotone queries** — the internal clock is monotone;
   a `now` argument lower than the current clock is treated as the current
   clock, so a task promoted at t=800 can never be re-exposed to a t=0 query.
4. **Adding a dependency to an already-READY task** — it is removed from the
   queue and re-blocked (`updateTask` exercises the re-block path).
5. **Removing an edge whose prerequisite is DONE** — the counter must not go
   negative; the task stays correctly gated by its remaining prerequisites.
6. **Self-dependency** — throws `CycleError` immediately.
7. **Duplicate edge** — no-op, edge count stays exact.
8. **Cycle through a diamond, and a back-edge into a deep chain** — both
   detected (these are the cases that break naive depth-only heuristics).
9. **Dependency on a DONE prerequisite** — no-op, since it is already satisfied.
10. **Dependency on a CANCELLED prerequisite** — reported as an error, never
    silently treated as satisfied; `unsatisfiable()` lists tasks that can never
    run because a prerequisite was cancelled.
11. **Cross-queue moves** — a task blocked until t=200 with `due=100` goes to
    `ready` (not `future`) when unblocked at t=200; a task unblocked at t=100
    with `due=500` goes to `future`.
12. **Queue-stale due changes** — a task whose `due` changes while already in a
    queue is re-heaped. Skipping this is the classic stale-heap bug where the
    array still satisfies the heap shape but the root is no longer the best task.
13. **Capacity growth** — task and edge arrays grow geometrically past their
    initial capacity without invalidating ids or heap slots.
14. **Priority raised and lowered** — both directions re-heap correctly.
15. **Repeated `cancel` / `complete`** — idempotent no-ops.
16. **Unknown id / unknown key / duplicate key** — throw `RangeError`.
17. **Starvation vs completion** — after a drain, both queues are empty and
    every non-drained task is either cancelled or genuinely blocked by a
    non-finished prerequisite. Verified at 1M-task scale.
18. **Cancelling a RUNNING task** — throws `InvalidStateError`. The executor
    already owns the task, so cancelling it would orphan in-flight work.
19. **Completing a CANCELLED task** — throws `InvalidStateError`. Without this,
    a cancelled task can be resurrected as DONE and its dependents released
    behind a prerequisite that never actually succeeded — a silent
    correctness hole, since dependents of a cancelled task must stay blocked
    (or be removed with `cascadeCancel`).

---

## 5a. Cross-model probes

The same adversarial cases used in the `h2h-run2-quant` review of the
Qwen3.8-27B base model and its two fine-tunes are kept as a permanent suite in
`tests/crossmodel.test.ts`, so the comparison stays reproducible:

| Probe | This build | 27B base | VeriLoop-E2 | Coder390 |
|---|---|---|---|---|
| P1 dep on already-COMPLETED task | **✓** | ✓ | ✗ deadlocks | ✓ |
| P2 cancel an in-flight task | **✓ rejected** | ✗ allows, orphans | ✗ allows | ✓ rejected |
| P3 repeated peek idempotent | **✓** | ✗ rotates `a,b,a` | ✓ | ✓ |
| P4 update while RUNNING reschedules | **✓** | ✗ | ✓ | ✓ |
| P5 cycle via post-hoc edge edit | **✓ rejected** | ✗ creates a real cycle | ✓ rejected | ✓ rejected |
| P6 queue-membership invariant detectable | **✓** | ✗ `selfCheck()` misses it | ✓ | ✓ |
| P7 no silent starvation after cancels | **✓** | — | — | — |

7/7. P2 was a genuine gap found by running these probes: `cancel()` originally
cancelled a RUNNING task silently, and `complete()` would then resurrect it as
DONE and release its dependents — the state-machine hole now closed by the two
`InvalidStateError` guards above.

---

## 6. Measured results (this machine, Node 22)

All figures below are from actual runs in this project, verified with
`npm test` (exit 0, 57 tests, 0 failures) and `npm run bench`.

**Functional suite** (`tests/scheduler.test.ts`): 42 tests, all pass.
**Cross-model probe suite** (`tests/crossmodel.test.ts`): 8 tests, all pass.
**Scale suite** (`tests/scale.test.ts`): 7 tests, all pass.

**Standalone benchmark** (`npm run bench` — one scheduler, 1M tasks + 999,980
edges + full drain):

| Phase | Time | RSS after |
|---|---|---|
| construct (arrays for 1M ids, 12M edge slots) | 2 ms | 55.0 MB |
| `addTask` × 1,000,000 | 69 ms | 120.1 MB |
| `addDependency` × 999,980 | **39 ms** | 147.2 MB |
| full drain (1M `popNext` + `complete`) | 1051 ms | 152.7 MB |
| **total** | **1164 ms** | **152.7 MB** |

**Scale suite** (`npm test`, run after the functional group; ~6.9 s total):

| Case | Measured |
|---|---|
| 100k tasks + 1000-long chain | drain 59 ms, rss 70 MB |
| 1M tasks + 999,980 fan-out edges | build: tasks 58 ms, edges 94 ms; drain 910 ms; rss 507 MB; all 999,980 orderings verified |
| 1M tasks + **9,999,900** edges (10 prereqs per task) | edge adds **250 ms**, drain 162 ms, rss 647 MB |
| 2M tasks in one linear chain | addDep **708 ms**, drain 63 ms, rss 721 MB |
| 1M tasks + 200k dynamic mutations | mutations 26 ms, drain 915 ms, 20,197 cancelled, 977,864 drained, rss 750 MB |
| 20k graph, 59,996 candidate edges | 11,029 cycles rejected, **0 mismatches** with the independent Kahn oracle, 2587 ms |
| 1M chain, back-edge `0 -> 999999` closing the cycle | rejected in **7 ms** |

Two things worth reading carefully:

- **The 210 s → 250 ms change.** The naive per-edge DFS took 210 seconds for the
  dense build; the current design does it in a quarter of a second. That is the
  difference between a scheduler that can ingest a real production DAG and one
  that cannot.
- **The mutation test's drain is provably complete.** 977,864 drained + 20,197
  cancelled leaves 2,009 tasks undrained. The test asserts `readyCount === 0`
  and `futureCount === 0` (nothing executable was left sitting in a queue) and
  that every undrained task has at least one prerequisite that never finished.
  A probe confirmed those are genuinely unexecutable — blocked, directly or
  transitively, by a cancelled prerequisite — not a scheduling bug.

---

## 7. Scalability discussion

**Where it scales well.**
- Retrieval is O(1), so throughput is bounded by O(log n) heap sifts, not by
  graph size. 1M tasks drain in ~1 s.
- Dependency addition is O(1) in the common case, so bulk-ingesting a
  pre-existing DAG of millions of edges is near-linear, not quadratic:
  9,999,900 edge adds in 250 ms; 2M chain adds in 708 ms.
- Memory is ~44 B/task + 16 B/edge with no per-task object, so 1M tasks with
  10M edges is ~230 MB of array data (~293 MB RSS) — well inside a normal
  process, provided `edgeCapacity` is sized honestly rather than pre-allocated
  far above the real edge count.

**Known limits, stated honestly.**
- **Pathological cycle checks.** A workload that repeatedly adds edges where
  `depth[dep] > depth[id]` and *both* closures are large forces
  O(min closure) per add. Real dependency graphs (layered pipelines, module
  graphs, build DAGs) do not do this; adversarial ones can, and the worst case
  is O(E·V). `isAcyclic()` exists as a cheap O(V + E) audit for bulk loads,
  and a bulk-ingest path would prefer that over per-edge checking.
- **Clock jumps.** A single `peekNext(t)` call that jumps the clock by a large
  amount promotes every task whose due is passed, costing O(k log n) at once.
  That is unavoidable and correct, but a driver should advance time
  incrementally rather than in one giant jump if latency matters.
- **Cancelled prerequisites create permanent starvation.** A task blocked by a
  cancelled prerequisite can never run; `unsatisfiable()` reports those, and
  `cascadeCancel` cancels dependents automatically if you want them gone
  instead of stuck.
- **Single-threaded in-memory.** No persistence, no distributed sharding, no
  crash recovery. `snapshot()` gives a compact serialisable state as a starting
  point for those, but they are out of scope.
- **`blockedCount`, `unsatisfiable`, `isAcyclic` and `invariants` are O(n + E)**
  scans — fine for diagnostics and health checks, not for hot paths.

**If you needed to go beyond 1M.**
- Shard by priority band or by dependency cluster so each shard has its own
  two-queue structure; retrieval then needs a cross-shard pick.
- Replace the binary heap with a radix/priority bucket structure when the
  priority range is small and bounded — that makes pop O(1) rather than O(log n).
- Move `due`-gated tasks to a time-ordered external index (e.g. a B-tree or
  a time-wheel) once the future queue dominates the ready queue.
- Persist SoA arrays as binary blocks; the format is already array-shaped, so
  a snapshot is compact (~13 B/task + 8 B/edge) rather than an object graph.

**Design choices that were deliberately rejected.**
- *Lazy-deletion heap* — leaks entries under dynamic updates, which the
  requirements explicitly demand.
- *Single heap with a blocked filter* — would need an O(n) filter scan to find
  the first non-blocked entry, reintroducing the O(n²) problem.
- *Per-task object with `Set` dependencies* — 4–6× memory and slower property
  lookups; fails the 1M budget in practice.
- *Topological sort recomputed on demand* — O(n + m) per query, i.e. quadratic
  overall under continuous mutation.

---

## 8. Files

```
src/heap.ts            indexed binary heap (flat Int32Array, true delete/update)
src/scheduler.ts       MillionTaskScheduler
src/bench.ts           scale benchmark driver
tests/naive.ts         brute-force oracle scheduler (O(n) scan)
tests/scheduler.test.ts   functional + property-based oracle tests (42)
tests/crossmodel.test.ts  adversarial probes shared with the 27B quant review (8)
tests/scale.test.ts      100k / 1M / 2M scale + cycle-oracle tests (7)
```

Run: `npm test` (builds, then runs all three suites); `npm run bench` for the
benchmark only.
