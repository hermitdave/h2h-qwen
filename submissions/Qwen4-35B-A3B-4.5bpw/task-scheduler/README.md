# task-scheduler

Production-ready, in-memory task scheduler for TypeScript/Node. Priorities,
execution timestamps, dependency tracking with cycle detection, dynamic
updates, and O(log n) next-task retrieval — verified at **1,000,000 tasks**
(~167k tasks/s end-to-end on an M3 Max; see below).

Design record: **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** — architecture,
data structures, complexity analysis, edge-case catalog, scalability.

## Quick start

```bash
npm install        # dev deps only (vitest, typescript)
npm run build      # tsc → dist/ (ESM + .d.ts + source maps)
npm test           # 92 tests: unit, semantic, edge, cycles, differential, 1M stress
npm run typecheck  # strict tsc over src + tests
npm run bench      # just the 1M/100k stress gate
```

## Usage

```ts
import { TaskScheduler } from 'task-scheduler';

const scheduler = new TaskScheduler<{ url: string }>();

scheduler.addTask({ id: 'fetch', priority: 10, payload: { url: 'https://…' } });
scheduler.addTask({ id: 'render', priority: 5, dependsOn: ['fetch'] });
scheduler.addTask({ id: 'nightly-report', runAt: Date.now() + 3_600_000 });

// Worker loop:
for (;;) {
  const task = scheduler.nextTask();       // null when nothing is eligible
  if (!task) {
    const wait = scheduler.waitTimeMs();   // 0 | ms-to-next | Infinity (deps only)
    if (wait === Number.POSITIVE_INFINITY) break;
    await sleep(wait);
    continue;
  }
  try {
    await doWork(task.payload);
    scheduler.complete(task.id);           // unblocks dependents
  } catch {
    scheduler.fail(task.id);               // failure also resolves deps
  }
}
```

### Semantics in one paragraph

`nextTask()` returns the highest-**priority** task among those whose
dependencies have all reached a terminal state and whose `runAt` has passed
(`runAt <= now`); ties break by earliest `runAt`, then FIFO insertion order.
Priorities are any finite number (higher = more urgent). Terminal tasks
(`completed`/`failed`/`cancelled`) are **purged immediately** — memory scales
with live tasks, history lives in `stats()` totals and the `onTaskEvent`
hook. Cancelling a task counts as dependency-resolved (it unblocks its
dependents) and does not preempt a running worker. `complete()`/`fail()`
require the task to be running (dispatched via `nextTask()` first).

## API

| Method | Complexity | Description |
|---|---|---|
| `addTask(input)` | O(1) + O(k) | Add one task; returns a snapshot view. Atomic on error |
| `addTasks(inputs)` | O(m log n + Σk) | Atomic bulk add; deps may reference any batch entry |
| `nextTask()` | O(log n) | Pop best eligible task → `running`; `null` if none |
| `peekTask()` | O(log n) | Best eligible task without consuming |
| `waitTimeMs()` | O(log n) | 0 if ready/empty; ms to next future task; `Infinity` if only dep-blocked remain |
| `refresh(now?)` | amortised | Promote due tasks from the time heap (auto-called by the above) |
| `getTask(id)` / `listTasks()` | O(1) / O(n) | Snapshots (`undefined` for purged ids) |
| `complete(id)` / `fail(id)` | O(d log n) | Terminalise a **running** task; unblock dependents |
| `cancel(id)` | O((d+k) log n) | Terminalise from any state; resolves dependencies |
| `updatePriority(id, p)` | O(log n) | Re-orders in place (ready/time heaps) |
| `reschedule(id, runAt)` | O(log n) | Move between ready/time/blocked structures |
| `addDependency(taskId, depId)` | O(V+E) worst | Cycle-checked edge; rejection is atomic |
| `detectCycles()` | O(V+E) | Full-graph audit; `[]` expected |
| `validate()` | O(n+E) | Structural invariant audit; throws `INTERNAL` on violation |
| `stats()` / `size` | O(1) | Counters + totals |
| `dispose()` | O(slots) | Release all state; later calls throw `DISPOSED` |

Constructor options: `{ clock?, capacity?, onTaskEvent? }` — injectable time
source (default `Date.now`), live-task admission cap (default `Infinity`),
and a synchronous lifecycle-event hook (`added`, `started`, `completed`,
`failed`, `cancelled`, `unblocked`; throwing callbacks are swallowed).

### Errors

All failures are `SchedulerError` with a machine-readable `code`:
`VALIDATION`, `TASK_NOT_FOUND`, `DUPLICATE_ID`, `INVALID_STATE`,
`CYCLE_DETECTED` (`CycleError` subclass carries the cycle `path`),
`CAPACITY_EXCEEDED`, `DISPOSED`, `INTERNAL`.

## Performance (measured)

M3 Max, Node 24, single thread — `npm run bench`:

```
[stress 1M] add=1.6s validate=0.7s drain=3.7s total=6.0s (166970 tasks/s end-to-end) rss=0.99GB heap=0.35GB
[stress 100k] total=0.31s
```

Workload: 1M tasks, random priorities, ~50% future-scheduled (up to +1h),
~30% carrying 1–2 dependencies on random earlier tasks (random DAG). Full
analysis, memory breakdown, and the optimisation path to 10M+ tasks:
[docs/ARCHITECTURE.md §7](docs/ARCHITECTURE.md).

## Tests

92 tests across six suites (vitest, deterministic seeds):

| Suite | Focus |
|---|---|
| `heap.test.ts` | Indexed heap: order, arbitrary remove, key updates, 100k drain |
| `scheduler.test.ts` | Every API contract, error codes, events, 2000-op mixed workload |
| `edge-cases.test.ts` | Slot recycling, stale time-heap, fan-out, extremes, churn |
| `cycles.test.ts` | 2-/3-node cycles, 10k-deep ring, atomicity, no false positives |
| `differential.test.ts` | vs a naive reference implementation, fingerprint equality after every op |
| `stress.test.ts` | 1M-task add/validate/drain gate + 100k CI smoke |

## Layout

```
src/
  index.ts        public exports
  scheduler.ts    TaskScheduler — the core
  heap.ts         BinaryHeap<T> (indexed, O(log n) remove/update)
  clock.ts        Clock interface + systemClock
  errors.ts       SchedulerError / CycleError + code taxonomy
  types.ts        TaskInput / TaskView / options / stats / events
tests/            six suites (see above)
docs/
  ARCHITECTURE.md design record (required deliverables)
```
