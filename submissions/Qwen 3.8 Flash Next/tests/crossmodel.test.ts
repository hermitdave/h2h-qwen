/**
 * Cross-model reviewer probes.
 *
 * These are the same adversarial cases the h2h-run2-quant harness used against
 * the Qwen3.8-27B base model and its two fine-tunes, applied to this scheduler.
 * Keeping them as a permanent suite means the exact comparison stays
 * reproducible instead of living in a throwaway script.
 *
 * Cases (with what the field does):
 *   P1 dep on already-COMPLETED task   — VeriLoop-E2 silently deadlocks
 *   P2 cancel an in-flight task        — base + VeriLoop allow it (orphans work)
 *   P3 repeated peek idempotent        — base rotates a,b,a
 *   P4 update while RUNNING reschedules — base does not
 *   P5 cycle via post-hoc edge edit     — base creates a real cycle
 *   P6 queue-membership invariant       — base's selfCheck() cannot detect it
 *   P7 no silent starvation after cancels
 */
import assert from 'node:assert';
import { test } from 'node:test';
import { MillionTaskScheduler, CycleError, InvalidStateError, Status } from '../src/scheduler';

test('probe P1: dependency on an already-COMPLETED task is a no-op, not a deadlock', () => {
  const s = new MillionTaskScheduler();
  const a = s.addTask({ key: 'a' });
  const b = s.addTask({ key: 'b' });
  s.complete(a, 0); // a is already DONE
  s.addDependency(b, a); // b requires a finished task
  assert.strictEqual(s.getTask(b).blocked, 0, 'finished prerequisite must not block b');
  assert.strictEqual(s.peekNext(0), b, 'b must be executable immediately');
  assert.deepStrictEqual(s.plan(0), [b]);
});

test('probe P2: cancelling an in-flight (RUNNING) task is rejected', () => {
  const s = new MillionTaskScheduler();
  const a = s.addTask({ key: 'a' });
  assert.strictEqual(s.popNext(0), a, 'a should be claimed and become RUNNING');
  assert.strictEqual(s.getTask(a).status, Status.RUNNING);
  assert.throws(() => s.cancel(a), InvalidStateError, 'cancelling a RUNNING task must be rejected');
  // The task is untouched and can still be completed normally.
  assert.strictEqual(s.getTask(a).status, Status.RUNNING);
  s.complete(a, 0);
  assert.strictEqual(s.getTask(a).status, Status.DONE);
});

test('probe P2b: a cancelled task cannot be completed into existence', () => {
  const s = new MillionTaskScheduler();
  const a = s.addTask({ key: 'a' });
  const b = s.addTask({ key: 'b' });
  s.addDependency(b, a); // b requires a
  s.cancel(a); // a cancelled before it runs
  assert.strictEqual(s.getTask(a).status, Status.CANCELLED);
  assert.throws(() => s.complete(a, 0), InvalidStateError, 'completing a CANCELLED task must be rejected');
  // Crucially, b must NOT be released behind a prerequisite that never succeeded.
  assert.strictEqual(s.getTask(b).blocked, 1, 'b must stay blocked by the cancelled prerequisite');
  assert.strictEqual(s.peekNext(0), -1);
  assert.deepStrictEqual(s.plan(0), []);
});

test('probe P3: repeated peek is idempotent', () => {
  const s = new MillionTaskScheduler();
  s.addTask({ key: 'a' }); // lower priority
  const b = s.addTask({ key: 'b', priority: 2 });
  assert.strictEqual(s.peekNext(0), b);
  assert.strictEqual(s.peekNext(0), b);
  assert.strictEqual(s.peekNext(0), b);
});

test('probe P4: updating a RUNNING task re-schedules it rather than losing it', () => {
  const s = new MillionTaskScheduler();
  const a = s.addTask({ key: 'a', due: 0 });
  assert.strictEqual(s.popNext(0), a); // a -> RUNNING at t=0
  s.setDue(a, 5000, 0); // push it into the future while RUNNING
  assert.strictEqual(s.peekNext(0), -1, 'nothing executable at t=0');
  assert.strictEqual(s.peekNext(5000), a, 'a must be back at t=5000');
});

test('probe P5: a cycle created by a post-hoc dependency edit is rejected', () => {
  const s = new MillionTaskScheduler();
  const a = s.addTask({ key: 'a' });
  const b = s.addTask({ key: 'b' });
  s.addDependency(b, a); // b requires a
  assert.strictEqual(s.popNext(0), a); // a -> RUNNING
  let caught: unknown;
  try {
    s.addDependency(a, b); // close the cycle through a RUNNING task
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof CycleError, `expected CycleError, got ${String(caught)}`);
  assert.ok((caught as CycleError).path.length >= 2, 'cycle path must be reported');
  assert.ok(s.isAcyclic(), 'graph must remain acyclic after rejection');
  assert.ok(s.invariants().queueConsistency, 'queue state must be intact after rejection');
});

test('probe P6: queue-membership invariant is actually detectable', () => {
  const s = new MillionTaskScheduler();
  for (let i = 0; i < 200; i++) s.addTask({ key: `t${i}`, priority: i % 7, due: i % 3 === 0 ? 0 : 1000 });
  for (let i = 1; i < 200; i += 2) s.addDependency(i, i - 1);
  const inv = s.invariants();
  assert.ok(inv.heap, 'heap invariant');
  assert.ok(inv.queueConsistency, 'queue membership invariant');
  assert.ok(inv.acyclic, 'acyclicity invariant');
});

test('probe P7: no silent starvation after cancels at scale', () => {
  const n = 50_000;
  const s = new MillionTaskScheduler({ capacity: n + 8, edgeCapacity: 200_000 });
  let a = 1;
  const rnd = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 6);
    return ((t ^ (t >>> 22)) >>> 0) / 4294967296;
  };
  for (let i = 0; i < n; i++) s.addTask({ priority: Math.floor(rnd() * 10), due: Math.floor(rnd() * 1000) });
  for (let i = 1; i < n; i++) if (rnd() < 0.2) s.addDependency(i, Math.floor(rnd() * i));
  for (let m = 0; m < 2000; m++) s.cancel(Math.floor(rnd() * n));

  const drained = s.plan(1000);
  assert.strictEqual(new Set(drained).size, drained.length, 'no task may drain twice');
  assert.strictEqual(s.readyCount, 0, 'nothing executable left in ready');
  assert.strictEqual(s.futureCount, 0, 'nothing time-reached left in future');

  // Everything undrained must be cancelled or blocked by a prerequisite that
  // never finished — i.e. genuinely unexecutable, not silently skipped.
  let starvation = 0;
  for (let i = 0; i < n; i++) {
    const v = s.getTask(i);
    if (v.status === Status.DONE || v.status === Status.CANCELLED) continue;
    let unfinished = false;
    for (const d of v.deps) {
      if (s.getTask(d).status !== Status.DONE) {
        unfinished = true;
        break;
      }
    }
    if (!unfinished) starvation++;
  }
  assert.strictEqual(starvation, 0, `${starvation} executable tasks were never drained`);

  // Topological validity of the drain.
  const pos = new Map<number, number>();
  drained.forEach((id, i) => pos.set(id, i));
  for (const [i, id] of drained.entries()) {
    for (const dep of s.getTask(id).deps) {
      const p = pos.get(dep);
      if (p !== undefined) assert.ok(p < i, `dependency ${dep} ran after dependent ${id}`);
    }
  }
});
