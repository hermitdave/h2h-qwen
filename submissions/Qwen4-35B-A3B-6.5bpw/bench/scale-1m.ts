/**
 * 1,000,000-task scale harness.
 *
 * Usage:
 *   node bench/scale-1m.ts            # 1M tasks
 *   node bench/scale-1m.ts 2000000    # custom N
 *
 * Phases:
 *   1. INGEST   — add N tasks (55% dependency-free, 45% with 1-3 deps on
 *                 earlier tasks => DAG by construction; 70% past-dated,
 *                 30% future-dated across the next hour; random priorities).
 *   2. VALIDATE — whole-graph cycle scan + Kahn stuck-task analysis.
 *   3. DRAIN    — advance the clock past the latest scheduledAt so every
 *                 task becomes due.
 *   4. EXECUTE  — claim + complete every task in scheduler order (full
 *                 lifecycle incl. dependency release cascades).
 *
 * Time is a manual clock (deterministic); phase timings are wall-clock via
 * performance.now(). Memory is sampled from process.memoryUsage() — for a
 * true retained-set measurement run with --expose-gc and force-gc between
 * phases (the harness does this automatically when available).
 *
 * Exit code 1 if any loose sanity bound is exceeded (these are regression
 * guards, not perf targets — see README for measured numbers).
 */
import { TaskScheduler, TaskState, createManualClock } from '../src/index.ts';

const N = Number(process.argv[2] ?? 1_000_000);
if (!Number.isInteger(N) || N < 1) {
  console.error('N must be a positive integer');
  process.exit(1);
}

function mulberry32(s: number): () => number {
  let a = s | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function memMB(): { rss: number; heap: number } {
  const m = process.memoryUsage();
  return {
    rss: Math.round(m.rss / 1e6),
    heap: Math.round(m.heapUsed / 1e6),
  };
}

function maybeGc(): void {
  const g = (globalThis as { gc?: () => void }).gc;
  if (typeof g === 'function') g();
}

const T0 = Date.now();
const clock = createManualClock(T0);
const scheduler = new TaskScheduler({ clock });
const rand = mulberry32(0x5ca1eb);

const fmt = (ms: number): string =>
  ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms.toFixed(0)}ms`;
const rate = (count: number, ms: number): string =>
  `${Math.round(count / (ms / 1000)).toLocaleString()} ops/s`;

console.log(`=== in-memory-task-scheduler scale harness ===`);
console.log(`N = ${N.toLocaleString()} tasks`);
console.log(`node ${process.version}, memory baseline:`, memMB());
console.log();

// ---------------------------------------------------------------------------
// Phase 1: INGEST
// ---------------------------------------------------------------------------
const tAddStart = performance.now();
let maxScheduledAt = T0;
let edgeCount = 0;

for (let i = 0; i < N; i++) {
  const dependencies: string[] = [];
  if (i > 0 && rand() > 0.45) {
    // 1-3 unique deps on strictly earlier tasks => DAG by construction.
    const k = 1 + Math.floor(rand() * 3);
    for (let d = 0; d < k; d++) {
      const depId = `task-${Math.floor(rand() * i)}`;
      if (!dependencies.includes(depId)) {
        dependencies.push(depId);
        edgeCount++;
      }
    }
  }
  const future = rand() < 0.3;
  const scheduledAt = future
    ? T0 + 1 + Math.floor(rand() * 3_600_000)
    : T0 - Math.floor(rand() * 60_000);
  if (scheduledAt > maxScheduledAt) maxScheduledAt = scheduledAt;

  scheduler.addTask({
    id: `task-${i}`,
    priority: Math.floor(rand() * 201) - 100,
    scheduledAt,
    dependencies: dependencies.length > 0 ? dependencies : undefined,
    payload: i, // scalar payload models "tasks carry data" cheaply
  });

  if (i > 0 && i % 250_000 === 0) {
    const elapsed = performance.now() - tAddStart;
    process.stdout.write(
      `  ingest ${i.toLocaleString()}/${N.toLocaleString()} — ${fmt(elapsed)} (${rate(i, elapsed)})\n`,
    );
  }
}
const tAdd = performance.now() - tAddStart;
maybeGc();
const memAfterIngest = memMB();
console.log(
  `INGEST  ${N.toLocaleString()} tasks + ${edgeCount.toLocaleString()} edges in ${fmt(tAdd)} (${rate(N, tAdd)})`,
);
console.log(`  memory after ingest: ${memAfterIngest.rss} MB rss / ${memAfterIngest.heap} MB heap`);
console.log();

// ---------------------------------------------------------------------------
// Phase 2: VALIDATE (whole-graph cycle scan + Kahn)
// ---------------------------------------------------------------------------
const tValidateStart = performance.now();
const validation = scheduler.validate();
const tValidate = performance.now() - tValidateStart;
console.log(
  `VALIDATE acyclic=${validation.valid} in ${fmt(tValidate)} (${rate(N, tValidate)})`,
);
console.log();

// ---------------------------------------------------------------------------
// Phase 3: DRAIN (advance clock past the latest scheduledAt)
// ---------------------------------------------------------------------------
const tDrainStart = performance.now();
clock.set(maxScheduledAt + 1);
// One peek triggers the full drain of the time heap.
const firstDue = scheduler.nextExecutableTask();
const tDrain = performance.now() - tDrainStart;
console.log(
  `DRAIN   clock -> ${new Date(maxScheduledAt + 1).toISOString()} in ${fmt(tDrain)}; first due task: ${firstDue?.id ?? 'none'}`,
);
console.log();

// ---------------------------------------------------------------------------
// Phase 4: EXECUTE (claim + complete everything, in scheduler order)
// ---------------------------------------------------------------------------
maybeGc();
const tExecStart = performance.now();
let claimed = 0;
let lastReport = 0;
for (;;) {
  const task = scheduler.claimNext();
  if (!task) break;
  scheduler.completeTask(task.id);
  claimed++;
  if (claimed - lastReport >= 250_000) {
    lastReport = claimed;
    const elapsed = performance.now() - tExecStart;
    process.stdout.write(
      `  execute ${claimed.toLocaleString()}/${N.toLocaleString()} — ${fmt(elapsed)} (${rate(claimed, elapsed)})\n`,
    );
  }
}
const tExec = performance.now() - tExecStart;
maybeGc();
const memAfterExec = memMB();
console.log(
  `EXECUTE ${claimed.toLocaleString()} claim+complete cycles in ${fmt(tExec)} (${rate(claimed, tExec)})`,
);
console.log(`  memory after execute: ${memAfterExec.rss} MB rss / ${memAfterExec.heap} MB heap`);
console.log();

// ---------------------------------------------------------------------------
// Final checks
// ---------------------------------------------------------------------------
const stats = scheduler.getStats();
const checks: { name: string; ok: boolean; detail: string }[] = [
  {
    name: 'all tasks completed',
    ok: stats.byState[TaskState.Completed] === N && claimed === N,
    detail: `completed=${stats.byState[TaskState.Completed]}, claimed=${claimed}`,
  },
  {
    name: 'graph acyclic',
    ok: validation.valid === true,
    detail: `valid=${validation.valid}`,
  },
  {
    name: 'nothing left executable',
    ok:
      scheduler.nextExecutableTask() === undefined &&
      stats.readyHeapSize === 0 &&
      stats.timeHeapSize === 0,
    detail: `readyHeap=${stats.readyHeapSize}, timeHeap=${stats.timeHeapSize}`,
  },
  {
    name: 'ingest under 120s',
    ok: tAdd < 120_000,
    detail: fmt(tAdd),
  },
  {
    name: 'execute under 300s',
    ok: tExec < 300_000,
    detail: fmt(tExec),
  },
  {
    name: 'heap under 4096 MB',
    ok: memAfterExec.heap < 4096,
    detail: `${memAfterExec.heap} MB`,
  },
];

console.log('=== checks ===');
let allOk = true;
for (const check of checks) {
  console.log(`  [${check.ok ? 'PASS' : 'FAIL'}] ${check.name} (${check.detail})`);
  if (!check.ok) allOk = false;
}
console.log();
console.log(allOk ? 'SCALE BENCH PASSED' : 'SCALE BENCH FAILED');
process.exit(allOk ? 0 : 1);