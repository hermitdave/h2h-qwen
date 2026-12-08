/**
 * Scheduler-level fuzz test: random operation sequences against a naive
 * oracle model.
 *
 * The oracle re-derives every task's state from first principles after each
 * operation (O(n) per task) and compares:
 *   - the full state vector, and
 *   - the exact ready-heap ordering (priority desc, scheduledAt asc, seq asc).
 *
 * Dependencies are only ever added from a later task to an earlier one, so
 * the graph is a DAG by construction and no operation is expected to throw
 * CycleError — every other invariant must hold exactly.
 *
 * Deterministic PRNG (fixed seed) => failures are reproducible. Set
 * FUZZ_SEED env var to explore different sequences.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TaskScheduler,
  TaskState,
  createManualClock,
  isTerminalState,
  type TaskSnapshot,
} from '../src/index.ts';

const T0 = 1_000_000;
// Each op can add a task, so the population grows with OPS. Validation is
// O(OPS^2 * deps); 600 keeps the suite in the low seconds while still
// exercising deep operation mixes. Bump via FUZZ_OPS for longer runs.
const OPS = Number(process.env.FUZZ_OPS ?? 600);
const seed = Number(process.env.FUZZ_SEED ?? 0xc0ffee);

function mulberry32(s: number): () => number {
  let a = s | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface OracleTask {
  id: string;
  seq: number;
  priority: number;
  scheduledAt: number;
  /** Current dependency ids (removeDependency shrinks this). */
  deps: string[];
  /** Terminal state, or null while live. */
  terminal: TaskState | null;
  running: boolean;
}

function oracleState(t: OracleTask, now: number): TaskState {
  if (t.terminal) return t.terminal;
  if (t.running) return TaskState.Running;
  const remaining = t.deps.filter((d) => {
    const dep = oracleById.get(d);
    return dep === undefined || dep.terminal !== TaskState.Completed;
  }).length;
  if (remaining > 0) return TaskState.Pending;
  return t.scheduledAt <= now ? TaskState.Ready : TaskState.Scheduled;
}

const oracleById = new Map<string, OracleTask>();

function oracleReadyOrder(now: number): OracleTask[] {
  const ready: OracleTask[] = [];
  for (const t of oracleById.values()) {
    if (oracleState(t, now) === TaskState.Ready) ready.push(t);
  }
  ready.sort((a, b) => {
    if (a.priority !== b.priority) return b.priority - a.priority;
    if (a.scheduledAt !== b.scheduledAt) return a.scheduledAt - b.scheduledAt;
    return a.seq - b.seq;
  });
  return ready;
}

test('fuzz: random ops match the oracle model', () => {
  const rand = mulberry32(seed);
  const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)] as T;
  const randInt = (lo: number, hi: number): number =>
    lo + Math.floor(rand() * (hi - lo + 1));

  const clock = createManualClock(T0);
  const scheduler = new TaskScheduler({ clock });
  oracleById.clear();
  let seq = 0;
  let now = T0;

  const allLive = (): OracleTask[] =>
    [...oracleById.values()].filter((t) => t.terminal === null);

  for (let op = 0; op < OPS; op++) {
    const action = rand();
    const ids = [...oracleById.keys()];

    if (action < 0.3 || ids.length === 0) {
      // --- addTask (deps only on earlier indices => DAG by construction)
      const id = `t${op}`;
      const priority = randInt(0, 9);
      const scheduledAt = now + randInt(-100, 500);
      const candidates = ids.filter((other) => {
        const o = oracleById.get(other)!;
        return o.terminal === null; // dependencies must not be terminal
      });
      const deps: string[] = [];
      const nDeps = randInt(0, Math.min(2, candidates.length));
      const pool = [...candidates];
      for (let i = 0; i < nDeps && pool.length > 0; i++) {
        const idx = Math.floor(rand() * pool.length);
        deps.push(pool.splice(idx, 1)[0] as string);
      }
      scheduler.addTask({ id, priority, scheduledAt, dependencies: deps });
      oracleById.set(id, {
        id,
        seq: seq++,
        priority,
        scheduledAt,
        deps,
        terminal: null,
        running: false,
      });
    } else if (action < 0.42) {
      // --- updatePriority
      const live = allLive();
      if (live.length > 0) {
        const target = pick(live);
        const priority = randInt(0, 9);
        scheduler.updateTask(target.id, { priority });
        target.priority = priority;
      }
    } else if (action < 0.54) {
      // --- updateScheduledAt
      const live = allLive();
      if (live.length > 0) {
        const target = pick(live);
        const scheduledAt = now + randInt(-100, 500);
        scheduler.updateTask(target.id, { scheduledAt });
        target.scheduledAt = scheduledAt;
      }
    } else if (action < 0.62) {
      // --- addDependencies (earlier-index only => acyclic)
      const live = allLive();
      const target = pick(live.filter((t) => !t.running));
      if (target) {
        const candidates = live.filter(
          (o) =>
            o.id !== target.id &&
            o.terminal === null &&
            !target.deps.includes(o.id) &&
            [...oracleById.keys()].indexOf(o.id) <
              [...oracleById.keys()].indexOf(target.id),
        );
        if (candidates.length > 0) {
          const dep = pick(candidates);
          scheduler.addDependencies(target.id, [dep.id]);
          target.deps.push(dep.id);
        }
      }
    } else if (action < 0.7) {
      // --- removeDependency
      const pending = allLive().filter(
        (t) =>
          t.terminal === null &&
          !t.running &&
          t.deps.some((d) => {
            const dep = oracleById.get(d)!;
            return dep.terminal !== TaskState.Completed;
          }),
      );
      if (pending.length > 0) {
        const target = pick(pending);
        const outstanding = target.deps.filter(
          (d) => oracleById.get(d)!.terminal !== TaskState.Completed,
        );
        const depId = pick(outstanding);
        scheduler.removeDependency(target.id, depId);
        target.deps = target.deps.filter((d) => d !== depId);
      }
    } else if (action < 0.8) {
      // --- completeTask (only legal from ready/scheduled/running)
      const completable = [...oracleById.values()].filter((t) => {
        if (t.terminal !== null) return false;
        const st = oracleState(t, now);
        return (
          st === TaskState.Ready ||
          st === TaskState.Scheduled ||
          st === TaskState.Running
        );
      });
      if (completable.length > 0) {
        const target = pick(completable);
        scheduler.completeTask(target.id);
        target.terminal = TaskState.Completed;
        target.running = false;
      }
    } else if (action < 0.86) {
      // --- failTask (default block policy)
      const live = allLive();
      if (live.length > 0) {
        const target = pick(live);
        scheduler.failTask(target.id);
        target.terminal = TaskState.Failed;
        target.running = false;
      }
    } else if (action < 0.92) {
      // --- cancelTask (default block policy)
      const live = allLive();
      if (live.length > 0) {
        const target = pick(live);
        scheduler.cancelTask(target.id);
        target.terminal = TaskState.Cancelled;
        target.running = false;
      }
    } else {
      // --- claimNext: compare against the oracle's expected top
      const expected = oracleReadyOrder(now);
      const actual: TaskSnapshot | undefined = scheduler.claimNext();
      if (expected.length === 0) {
        assert.equal(actual, undefined, `op ${op}: expected no executable task`);
      } else {
        assert.equal(
          actual?.id,
          expected[0]!.id,
          `op ${op}: claimed ${actual?.id}, expected ${expected[0]!.id}`,
        );
        const o = oracleById.get(expected[0]!.id)!;
        o.running = true;
      }
    }

    // Clock drift: sometimes move time forward.
    if (rand() < 0.15) {
      now += randInt(0, 300);
      clock.set(now);
    }

    // --- Full verification after every operation.
    // NB: listExecutableTasks() runs first because it drains the time heap;
    // the scheduler's `state` is heap-residency-based (a due-but-undrained
    // task still reports 'scheduled'), so physical state only matches the
    // oracle's logical derivation after a drain. All execution-decision APIs
    // drain first, so this mirrors what callers actually observe.
    const actualOrder = scheduler
      .listExecutableTasks()
      .map((t) => t.id)
      .join(',');
    // 1. State vector.
    for (const t of oracleById.values()) {
      const snap = scheduler.getTask(t.id);
      assert.ok(snap, `op ${op}: task ${t.id} missing`);
      assert.equal(
        snap.state,
        oracleState(t, now),
        `op ${op}: state mismatch for ${t.id} (scheduler=${snap.state}, oracle=${oracleState(t, now)})`,
      );
      assert.equal(snap.priority, t.priority, `op ${op}: priority mismatch ${t.id}`);
      assert.equal(
        snap.scheduledAt,
        t.scheduledAt,
        `op ${op}: scheduledAt mismatch ${t.id}`,
      );
    }
    // 2. Ready ordering (exact sequence).
    const expectedOrder = oracleReadyOrder(now)
      .map((t) => t.id)
      .join(',');
    assert.equal(
      actualOrder,
      expectedOrder,
      `op ${op}: ready order mismatch\n  actual:   ${actualOrder}\n  expected: ${expectedOrder}`,
    );
    // 3. Terminal tasks are never executable and stay terminal.
    for (const t of oracleById.values()) {
      if (t.terminal !== null) {
        assert.ok(isTerminalState(scheduler.getTask(t.id)!.state));
      }
    }
  }

  // Final drain: consume everything still executable, in oracle order.
  let guard = 0;
  for (;;) {
    const expected = oracleReadyOrder(now);
    if (expected.length === 0) break;
    const actual = scheduler.claimNext();
    assert.equal(actual?.id, expected[0]!.id);
    oracleById.get(expected[0]!.id)!.running = true;
    if (++guard > OPS * 2 + 10) break;
  }
  assert.equal(scheduler.nextExecutableTask(), undefined);
});