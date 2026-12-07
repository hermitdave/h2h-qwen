import { describe, it, expect } from 'vitest';
import { TaskScheduler, type TaskInput } from '../src/index.js';
import { FakeClock, mulberry32 } from './helpers.js';

/**
 * Performance gates at the scale the spec demands: 1,000,000 tasks with
 * priorities, mixed past/future execution timestamps, and a random DAG of
 * dependencies. The gates are intentionally generous (they catch asymptotic
 * regressions — e.g. an accidental O(n) nextTask — not micro-optimisations),
 * and phase timings are logged so the numbers land in the repo's history.
 */

const N = 1_000_000;
const CHUNK = 100_000;

function buildWorkload(
  n: number,
  seed: number,
  clock: FakeClock,
  idOffset = 0,
): TaskInput[] {
  const rnd = mulberry32(seed);
  const now = clock.now();
  const out: TaskInput[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const id = `task-${idOffset + i}`;
    const deps: string[] = [];
    if (i > 0 && rnd() < 0.3) {
      // 1–2 dependencies on random earlier tasks → random DAG, acyclic by
      // construction (forward references only).
      const k = rnd() < 0.3 ? 2 : 1;
      for (let j = 0; j < k; j++) {
        deps.push(`task-${idOffset + Math.floor(rnd() * i)}`);
      }
      if (deps.length === 2 && deps[0] === deps[1]) deps.pop();
    }
    out[i] = {
      id,
      priority: Math.floor(rnd() * 100),
      // ~50% scheduled up to an hour into the future, 50% already due.
      runAt: rnd() < 0.5 ? now - Math.floor(rnd() * 60_000) : now + Math.floor(rnd() * 3_600_000),
      ...(deps.length > 0 ? { dependsOn: [...new Set(deps)] } : {}),
    };
  }
  return out;
}

describe('stress — 1M tasks', () => {
  it(
    'adds, validates, and drains 1,000,000 dependent tasks within gate',
    { timeout: 280_000 },
    () => {
      const clock = new FakeClock(Date.now());
      const s = new TaskScheduler({ clock });
      const mem = (): string => {
        const m = process.memoryUsage();
        return `rss=${(m.rss / 1e9).toFixed(2)}GB heap=${(m.heapUsed / 1e9).toFixed(2)}GB`;
      };
      const t0 = performance.now();

      // --- Phase A: bulk admission ---------------------------------------
      let added = 0;
      for (let offset = 0; offset < N; offset += CHUNK) {
        const size = Math.min(CHUNK, N - offset);
        const batch = buildWorkload(size, 42 + offset, clock, offset);
        s.addTasks(batch);
        added += batch.length;
      }
      expect(added).toBe(N);
      const tAdd = performance.now();

      // Sanity: the full workload is live and structurally sound.
      expect(s.size).toBe(N);
      const statsMid = s.stats();
      expect(statsMid.liveTasks).toBe(N);
      s.validate(); // O(n + E) structural audit at full scale
      const tValidate = performance.now();

      // --- Phase B: full drain --------------------------------------------
      let completed = 0;
      let guard = 0;
      const maxGuard = N * 4;
      for (;;) {
        const t = s.nextTask();
        if (t === null) {
          const st = s.stats();
          if (st.liveTasks === 0) break;
          if (st.nextFutureRunAt !== null) {
            clock.set(Math.max(clock.now(), st.nextFutureRunAt));
            continue;
          }
          // Only dependency-blocked tasks remain. Their dependencies are live
          // (ready/future/running); cancel the blocked task to force progress
          // (cancellation resolves dependencies by policy). This branch
          // should be unreachable for a forward-referencing DAG.
          const blocked = s
            .listTasks()
            .filter((x) => x.state === 'pending' && x.dependencies.length > 0);
          if (blocked.length === 0) break;
          s.cancel((blocked[0] as { id: string }).id);
          continue;
        }
        s.complete(t.id);
        completed++;
        if (++guard > maxGuard) throw new Error('drain guard exceeded');
      }
      const tDrain = performance.now();

      expect(completed).toBe(N);
      expect(s.size).toBe(0);
      expect(s.stats().completedTotal).toBe(N);
      expect(s.detectCycles()).toEqual([]);
      s.validate();
      const tEnd = performance.now();

      // --- Gate -------------------------------------------------------------
      const totalMs = tEnd - t0;
      // eslint-disable-next-line no-console
      console.log(
        `[stress 1M] add=${((tAdd - t0) / 1000).toFixed(1)}s ` +
          `validate=${((tValidate - tAdd) / 1000).toFixed(1)}s ` +
          `drain=${((tDrain - tValidate) / 1000).toFixed(1)}s ` +
          `total=${(totalMs / 1000).toFixed(1)}s ` +
          `(${Math.round(N / (totalMs / 1000))} tasks/s end-to-end) ${mem()}`,
      );
      // Generous regression gate: catches asymptotic blowups, not jitter.
      expect(totalMs).toBeLessThan(240_000);
    },
  );

  it(
    '100k-task fast smoke (runs in every CI pass)',
    { timeout: 60_000 },
    () => {
      const clock = new FakeClock(Date.now());
      const s = new TaskScheduler({ clock });
      const t0 = performance.now();
      const workload = buildWorkload(100_000, 7, clock);
      s.addTasks(workload);
      expect(s.size).toBe(100_000);
      s.validate();
      let completed = 0;
      for (;;) {
        const t = s.nextTask();
        if (t === null) {
          const st = s.stats();
          if (st.liveTasks === 0) break;
          if (st.nextFutureRunAt !== null) {
            clock.set(Math.max(clock.now(), st.nextFutureRunAt));
            continue;
          }
          break;
        }
        s.complete(t.id);
        completed++;
      }
      expect(completed).toBe(100_000);
      const ms = performance.now() - t0;
      console.log(`[stress 100k] total=${(ms / 1000).toFixed(2)}s`);
      expect(ms).toBeLessThan(30_000);
    },
  );
});
