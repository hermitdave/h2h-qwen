/**
 * Micro-benchmarks: per-operation throughput at 100k-task scale.
 *
 * Usage: node bench/bench.ts [N]
 *
 * Measures the operations that matter in a hot scheduling loop:
 *   - addTask
 *   - nextExecutableTask (peek; steady-state, no drain work)
 *   - claimNext + completeTask (full lifecycle)
 *   - updateTask priority re-sift
 *   - addDependencies (cycle-check DFS on a shallow fan-out)
 *
 * These are directional numbers on one machine, not perf guarantees.
 */
import { TaskScheduler, createManualClock } from '../src/index.ts';

const N = Number(process.argv[2] ?? 100_000);

function mulberry32(s: number): () => number {
  let a = s | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bench(
  name: string,
  iterations: number,
  fn: (i: number) => void,
  warmup = Math.min(iterations, 1000),
): number {
  // Warmup (skip for benches whose fn has side effects on unique ids).
  for (let i = 0; i < warmup; i++) fn(i);
  const start = performance.now();
  for (let i = 0; i < iterations; i++) fn(i);
  const elapsed = performance.now() - start;
  const opsPerSec = Math.round(iterations / (elapsed / 1000));
  console.log(
    `  ${name.padEnd(42)} ${opsPerSec.toLocaleString().padStart(12)} ops/s  (${elapsed.toFixed(0)}ms total)`,
  );
  return opsPerSec;
}

const T0 = Date.now();
const rand = mulberry32(0xbeef);
console.log(`=== micro-bench, N = ${N.toLocaleString()} ===`);

// --- Setup: a scheduler pre-loaded with N tasks, half with deps.
const setupClock = createManualClock(T0);
const setup = new TaskScheduler({ clock: setupClock });
const tSetup = performance.now();
for (let i = 0; i < N; i++) {
  const dependencies: string[] = [];
  if (i > 0 && rand() > 0.5) {
    dependencies.push(`m-${Math.floor(rand() * i)}`);
  }
  setup.addTask({
    id: `m-${i}`,
    priority: Math.floor(rand() * 100),
    scheduledAt: T0 - Math.floor(rand() * 1000),
    dependencies: dependencies.length ? dependencies : undefined,
  });
}
console.log(
  `  setup: ${N.toLocaleString()} tasks in ${(performance.now() - tSetup).toFixed(0)}ms`,
);

// --- 1. addTask throughput (fresh scheduler).
{
  const clock = createManualClock(T0);
  const scheduler = new TaskScheduler({ clock });
  bench('addTask (no deps)', N, (i) => {
    scheduler.addTask({ id: `a-${i}`, priority: i % 97 });
  }, 0);
}

// --- 2. peek throughput (steady state: everything already drained).
{
  const clock = createManualClock(T0);
  const scheduler = new TaskScheduler({ clock });
  for (let i = 0; i < N; i++) {
    scheduler.addTask({ id: `p-${i}`, priority: Math.floor(rand() * 100) });
  }
  scheduler.nextExecutableTask(); // trigger full drain once
  bench('nextExecutableTask (steady-state peek)', 200_000, () => {
    scheduler.nextExecutableTask();
  });
}

// --- 3. claim + complete lifecycle.
{
  const clock = createManualClock(T0);
  const scheduler = new TaskScheduler({ clock });
  for (let i = 0; i < N; i++) {
    scheduler.addTask({ id: `c-${i}`, priority: Math.floor(rand() * 100) });
  }
  let count = 0;
  bench('claimNext + completeTask', N, () => {
    const task = scheduler.claimNext();
    if (task) {
      scheduler.completeTask(task.id);
      count++;
    }
  }, 0);
  console.log(`    (claimed ${count.toLocaleString()} of ${N.toLocaleString()})`);
}

// --- 4. priority update re-sift on a large ready heap.
{
  const clock = createManualClock(T0);
  const scheduler = new TaskScheduler({ clock });
  for (let i = 0; i < N; i++) {
    scheduler.addTask({ id: `u-${i}` });
  }
  const ids = Array.from({ length: N }, (_, i) => `u-${i}`);
  let flip = 0;
  bench('updateTask (priority re-sift, 100k ready)', 100_000, (i) => {
    const id = ids[i % ids.length] as string;
    scheduler.updateTask(id, { priority: (flip++ % 2 === 0) ? 1000 : -1000 });
  });
}

// --- 5. addDependencies with cycle-check DFS (shallow fan-out).
{
  const clock = createManualClock(T0);
  const scheduler = new TaskScheduler({ clock });
  // Two interleaved chains of N/2: deps always point backwards => no cycles.
  const half = Math.floor(N / 2);
  scheduler.addTask({ id: 'x-0' });
  scheduler.addTask({ id: 'y-0' });
  for (let i = 1; i < half; i++) {
    scheduler.addTask({ id: `x-${i}`, dependencies: [`x-${i - 1}`] });
    scheduler.addTask({ id: `y-${i}`, dependencies: [`y-${i - 1}`] });
  }
  // Complete the chain heads so addDependencies targets are live.
  let ops = 0;
  const target = half - 1;
  bench('addDependencies (cycle DFS, blocked target)', Math.min(50_000, half), () => {
    const id = `x-${target}`;
    // Re-adding an existing dep is the cheap idempotent path; to exercise
    // the DFS we toggle: remove then re-add.
    try {
      scheduler.removeDependency(id, `x-${target - 1}`);
      scheduler.addDependencies(id, [`x-${target - 1}`]);
      ops += 2;
    } catch {
      // chain exhausted (dep already removed once) — stop churning
    }
  });
  console.log(`    (${ops.toLocaleString()} edge mutations)`);
}

console.log('=== micro-bench done ===');