import { describe, it, expect } from 'vitest';
import { TaskScheduler, CycleError, type TaskInput } from '../src/index.js';
import { FakeClock, mulberry32 } from './helpers.js';

/**
 * Differential testing: a deliberately naive reference implementation
 * (linear scans, no heaps, no incremental structures) is run side-by-side
 * with the production scheduler over identical randomized operation
 * sequences. After every operation the two must agree on:
 *   - the full live-task fingerprint (id, state, priority, runAt, deps),
 *   - the task selected by nextTask(),
 *   - lifecycle counters.
 *
 * The naive implementation re-derives everything from first principles, so
 * any incremental-structure bug (stale heap positions, missed unblock,
 * double-enqueue, wrong tie-break, bad cycle rejection) shows up as a
 * fingerprint divergence with a reproducible seed.
 */

interface NaiveTask {
  id: string;
  priority: number;
  runAt: number;
  seq: number;
  deps: Set<string>;
  running: boolean;
}

class NaiveScheduler {
  readonly tasks = new Map<string, NaiveTask>();
  #seq = 0;
  completedTotal = 0;
  failedTotal = 0;
  cancelledTotal = 0;

  add(input: TaskInput): void {
    const id = input.id;
    if (this.tasks.has(id)) throw new Error(`naive: duplicate ${id}`);
    const depIds = [...new Set(input.dependsOn ?? [])];
    for (const d of depIds) {
      if (d === id) throw new Error(`naive: self-cycle ${id}`);
      if (!this.tasks.has(d)) throw new Error(`naive: unknown dep ${d}`);
    }
    this.tasks.set(id, {
      id,
      priority: input.priority ?? 0,
      runAt: input.runAt ?? 0, // caller passes resolved value
      seq: this.#seq++,
      deps: new Set(depIds),
      running: false,
    });
  }

  /** Eligible = not running, deps resolved, runAt passed. */
  private eligible(t: NaiveTask, now: number): boolean {
    return !t.running && t.deps.size === 0 && t.runAt <= now;
  }

  /** Best-first scan: priority desc, runAt asc, seq asc. */
  best(now: number): NaiveTask | null {
    let bestTask: NaiveTask | null = null;
    for (const t of this.tasks.values()) {
      if (!this.eligible(t, now)) continue;
      if (bestTask === null) {
        bestTask = t;
        continue;
      }
      if (
        t.priority > bestTask.priority ||
        (t.priority === bestTask.priority &&
          (t.runAt < bestTask.runAt ||
            (t.runAt === bestTask.runAt && t.seq < bestTask.seq)))
      ) {
        bestTask = t;
      }
    }
    return bestTask;
  }

  next(now: number): NaiveTask | null {
    const t = this.best(now);
    if (t === null) return null;
    t.running = true;
    return t;
  }

  private requireLive(id: string): NaiveTask {
    const t = this.tasks.get(id);
    if (t === undefined) throw new Error(`naive: not found ${id}`);
    return t;
  }

  private finalize(t: NaiveTask, kind: 'completed' | 'failed' | 'cancelled'): void {
    // Mirror the purge policy: terminal tasks are forgotten and removed from
    // every dependent's dependency set.
    this.tasks.delete(t.id);
    for (const other of this.tasks.values()) {
      other.deps.delete(t.id);
    }
    if (kind === 'completed') this.completedTotal++;
    else if (kind === 'failed') this.failedTotal++;
    else this.cancelledTotal++;
  }

  complete(id: string): void {
    const t = this.requireLive(id);
    if (!t.running) throw new Error(`naive: complete non-running ${id}`);
    this.finalize(t, 'completed');
  }

  fail(id: string): void {
    const t = this.requireLive(id);
    if (!t.running) throw new Error(`naive: fail non-running ${id}`);
    this.finalize(t, 'failed');
  }

  cancel(id: string): void {
    this.finalize(this.requireLive(id), 'cancelled');
  }

  updatePriority(id: string, priority: number): void {
    const t = this.requireLive(id);
    if (t.running) throw new Error(`naive: update running ${id}`);
    t.priority = priority;
  }

  reschedule(id: string, runAt: number): void {
    const t = this.requireLive(id);
    if (t.running) throw new Error(`naive: reschedule running ${id}`);
    t.runAt = runAt;
  }

  /** Cycle check mirroring the production semantics. Adding "x waits on y"
   *  closes a loop iff y already transitively waits on x — i.e. iff x is in
   *  y's transitive dependency closure (follow `deps` sets from y looking
   *  for x). Equivalent to the production scheduler's search from x over
   *  reverse (dependents) edges looking for y. */
  addDependency(xId: string, yId: string): void {
    if (xId === yId) throw new CycleError([xId, xId]);
    const x = this.requireLive(xId);
    const y = this.requireLive(yId);
    if (x.running) throw new Error(`naive: dep on running ${xId}`);
    if (x.deps.has(yId)) return; // idempotent
    const queue = [yId];
    const seen = new Set<string>([yId]);
    while (queue.length > 0) {
      const cur = queue.shift() as string;
      if (cur === xId) throw new CycleError([xId, '…', yId]);
      const curTask = this.tasks.get(cur);
      for (const d of curTask?.deps ?? []) {
        if (!seen.has(d)) {
          seen.add(d);
          queue.push(d);
        }
      }
    }
    x.deps.add(yId);
  }

  /** Comparable fingerprint of all live tasks. */
  fingerprint(now: number): string {
    const rows: string[] = [];
    for (const t of this.tasks.values()) {
      const state = t.running ? 'running' : this.eligible(t, now) ? 'ready' : 'pending';
      rows.push(
        `${t.id}|${state}|${t.priority}|${t.runAt}|${[...t.deps].sort().join(',')}`,
      );
    }
    return rows.sort().join('\n');
  }
}

interface FpRow {
  id: string;
  state: string;
  priority: number;
  runAt: number;
  deps: string;
}

function realFingerprint(s: TaskScheduler, now: number): string {
  s.refresh(now);
  const rows = s
    .listTasks()
    .map(
      (t): FpRow => ({
        id: t.id,
        state: t.state,
        priority: t.priority,
        runAt: t.runAt,
        deps: t.dependencies.slice().sort().join(','),
      }),
    );
  return rows
    .map((r) => `${r.id}|${r.state}|${r.priority}|${r.runAt}|${r.deps}`)
    .sort()
    .join('\n');
}

describe('differential vs naive reference', () => {
  for (const seed of [1, 7, 20261207]) {
    it(`matches the naive implementation for seed ${seed}`, () => {
      const clock = new FakeClock(1_000_000);
      const real = new TaskScheduler({ clock });
      const naive = new NaiveScheduler();
      const rnd = mulberry32(seed);
      let counter = 0;

      const liveIds = (): string[] => real.listTasks().map((t) => t.id);
      const stateOf = (id: string): string | undefined => real.getTask(id)?.state;

      for (let op = 0; op < 1500; op++) {
        const roll = rnd();
        const now = clock.now();

        if (roll < 0.22) {
          // --- add -------------------------------------------------------
          const id = `d${counter++}`;
          const ids = liveIds();
          const deps: string[] = [];
          const depCount = Math.floor(rnd() * 3);
          for (let i = 0; i < depCount && ids.length > 0; i++) {
            const cand = ids[Math.floor(rnd() * ids.length)] as string;
            if (cand !== id && !deps.includes(cand)) deps.push(cand);
          }
          const input: TaskInput = {
            id,
            priority: Math.floor(rnd() * 15) - 5,
            runAt: now + Math.floor(rnd() * 400) - 100, // sometimes past
            ...(deps.length > 0 ? { dependsOn: deps } : {}),
          };
          real.addTask(input);
          // Naive needs the resolved runAt (real defaulted it to `now`).
          naive.add({ ...input, runAt: input.runAt ?? now });
        } else if (roll < 0.42) {
          // --- next + terminalize ----------------------------------------
          const realTask = real.nextTask();
          const naiveTask = naive.next(now);
          expect(
            realTask === null ? null : realTask.id,
            `op ${op}: nextTask divergence (seed ${seed})`,
          ).toBe(naiveTask === null ? null : naiveTask.id);
          if (realTask !== null) {
            const action = rnd();
            if (action < 0.7) {
              real.complete(realTask.id);
              naive.complete(naiveTask?.id as string);
            } else if (action < 0.85) {
              real.fail(realTask.id);
              naive.fail(naiveTask?.id as string);
            }
            // else: leave running (both sides keep it running)
          }
        } else if (roll < 0.52) {
          // --- advance clock ---------------------------------------------
          const delta = Math.floor(rnd() * 250);
          clock.advance(delta);
        } else if (roll < 0.64) {
          // --- updatePriority --------------------------------------------
          const ids = liveIds().filter((id) => stateOf(id) !== 'running');
          if (ids.length > 0) {
            const id = ids[Math.floor(rnd() * ids.length)] as string;
            const p = Math.floor(rnd() * 15) - 5;
            real.updatePriority(id, p);
            naive.updatePriority(id, p);
          }
        } else if (roll < 0.74) {
          // --- reschedule ---------------------------------------------------
          const ids = liveIds().filter((id) => stateOf(id) !== 'running');
          if (ids.length > 0) {
            const id = ids[Math.floor(rnd() * ids.length)] as string;
            const r = clock.now() + Math.floor(rnd() * 400) - 50;
            real.reschedule(id, r);
            naive.reschedule(id, r);
          }
        } else if (roll < 0.86) {
          // --- addDependency ------------------------------------------------
          const ids = liveIds().filter((id) => stateOf(id) !== 'running');
          if (ids.length > 1) {
            const x = ids[Math.floor(rnd() * ids.length)] as string;
            let y = ids[Math.floor(rnd() * ids.length)] as string;
            if (x !== y) {
              let realThrew: string | null = null;
              let naiveThrew: string | null = null;
              try {
                real.addDependency(x, y);
              } catch (e) {
                realThrew = e instanceof CycleError ? 'cycle' : 'other';
              }
              try {
                naive.addDependency(x, y);
              } catch (e) {
                naiveThrew = e instanceof CycleError ? 'cycle' : 'other';
              }
              expect(
                realThrew,
                `op ${op}: addDependency(${x},${y}) threw differently (seed ${seed})`,
              ).toBe(naiveThrew);
            }
          }
        } else {
          // --- cancel -------------------------------------------------------
          const ids = liveIds();
          if (ids.length > 0) {
            const id = ids[Math.floor(rnd() * ids.length)] as string;
            real.cancel(id);
            naive.cancel(id);
          }
        }

        // --- agreement checks ------------------------------------------------
        const fpReal = realFingerprint(real, clock.now());
        const fpNaive = naive.fingerprint(clock.now());
        expect(fpReal, `op ${op}: fingerprint divergence (seed ${seed})`).toBe(fpNaive);

        const rs = real.stats();
        expect(rs.liveTasks, `op ${op}: live count`).toBe(naive.tasks.size);
        expect(rs.completedTotal, `op ${op}: completedTotal`).toBe(naive.completedTotal);
        expect(rs.failedTotal, `op ${op}: failedTotal`).toBe(naive.failedTotal);
        expect(rs.cancelledTotal, `op ${op}: cancelledTotal`).toBe(naive.cancelledTotal);
        expect(rs.running, `op ${op}: running count`).toBe(
          [...naive.tasks.values()].filter((t) => t.running).length,
        );
      }

      expect(real.detectCycles()).toEqual([]);
      real.validate();
    });
  }
});
