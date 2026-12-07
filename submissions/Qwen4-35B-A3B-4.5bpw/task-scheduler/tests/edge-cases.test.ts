import { describe, it, expect } from 'vitest';
import { TaskScheduler, SchedulerError, SchedulerErrorCode } from '../src/index.js';
import { FakeClock, mulberry32 } from './helpers.js';
import { auditSemanticInvariants } from './invariants.js';

describe('edge cases', () => {
  it('slot recycling: a purged task’s slot never masquerades as a dependency', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'A' });
    s.addTask({ id: 'B', dependsOn: ['A'] });
    s.complete(s.nextTask()?.id as string); // A purged, its slot freed
    // B's dependency on A is resolved and dropped from its view.
    expect(s.getTask('B')?.dependencies).toEqual([]);
    expect(s.getTask('B')?.state).toBe('ready');
    // Recycle A's slot for a brand-new task C.
    s.addTask({ id: 'C', priority: 7 });
    // B must NOT see C as a dependency, and C must not disturb B.
    expect(s.getTask('B')?.dependencies).toEqual([]);
    expect(s.nextTask()?.id).toBe('C'); // C (priority 7) before B (priority 0)
    s.complete('C');
    expect(s.nextTask()?.id).toBe('B');
    s.validate();
    auditSemanticInvariants(s, clock);
  });

  it('stale time-heap entries cannot double-enqueue when a dep resolves', () => {
    // Y sits in the TIME heap with runAt already passed (clock advanced
    // without a refresh) while blocked on X. When X completes, #reevaluate
    // must detach Y from the time heap exactly once — otherwise Y would be
    // in two structures and could be handed out twice.
    const clock = new FakeClock(1000);
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'X' });
    s.addTask({ id: 'Y', runAt: 5000, dependsOn: ['X'] }); // future + blocked → time heap
    const x = s.nextTask();
    expect(x?.id).toBe('X');
    clock.set(6000); // Y's runAt passed; no refresh called yet → Y is stale in time heap
    s.complete('X'); // reevaluate(Y): detach from time heap → ready
    s.validate(); // would catch double membership
    expect(s.nextTask()?.id).toBe('Y');
    expect(s.nextTask()).toBeNull(); // Y must not be dispensed twice
    s.validate();
  });

  it('fan-out: one completion unblocks thousands of dependents', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'root' });
    const n = 5000;
    const batch = Array.from({ length: n }, (_, i) => ({
      id: `leaf${i}`,
      dependsOn: ['root'],
    }));
    s.addTasks(batch);
    s.complete(s.nextTask()?.id as string); // root
    let drained = 0;
    for (;;) {
      const t = s.nextTask();
      if (t === null) break;
      s.complete(t.id);
      drained++;
    }
    expect(drained).toBe(n);
    expect(s.size).toBe(0);
    s.validate();
  });

  it('cancel of a future-scheduled task removes it from the time heap', () => {
    const clock = new FakeClock(1000);
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'far', runAt: 9000 });
    s.addTask({ id: 'near', runAt: 3000 });
    expect(s.waitTimeMs()).toBe(2000);
    s.cancel('far');
    expect(s.waitTimeMs()).toBe(2000); // unchanged: near is still earliest
    clock.set(3000);
    expect(s.nextTask()?.id).toBe('near');
    expect(s.nextTask()).toBeNull();
    s.validate();
  });

  it('cancel of a blocked task unblocks its own dependents', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'mid' });
    s.addTask({ id: 'leaf', dependsOn: ['mid'] });
    s.addTask({ id: 'tail', dependsOn: ['leaf'] });
    s.cancel('mid'); // mid never runs; leaf and tail must still flow
    expect(s.nextTask()?.id).toBe('leaf');
    s.complete('leaf');
    expect(s.nextTask()?.id).toBe('tail');
    s.validate();
  });

  it('rescheduling a blocked task into the future parks it on the time heap', () => {
    const clock = new FakeClock(1000);
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'dep' });
    s.addTask({ id: 'blocked', dependsOn: ['dep'] }); // blocked (runAt passed)
    s.reschedule('blocked', 8000); // now future-scheduled
    expect(s.stats()).toMatchObject({ blocked: 0, scheduledForFuture: 1 });
    s.complete(s.nextTask()?.id as string); // dep completes → blocked's dep resolves
    // blocked is still future: must stay on the time heap, not become ready.
    expect(s.getTask('blocked')?.state).toBe('pending');
    expect(s.nextTask()).toBeNull();
    clock.set(8000);
    expect(s.nextTask()?.id).toBe('blocked');
    s.validate();
  });

  it('extreme finite runAt values do not corrupt ordering', () => {
    const clock = new FakeClock(0);
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'max', runAt: Number.MAX_VALUE });
    s.addTask({ id: 'min', runAt: -Number.MAX_VALUE });
    s.addTask({ id: 'zero', runAt: 0 });
    // Drain order: min, zero, then… max is still ~1.8e308 ms in the future.
    expect(s.nextTask()?.id).toBe('min');
    s.complete('min');
    expect(s.nextTask()?.id).toBe('zero');
    s.complete('zero');
    expect(s.nextTask()).toBeNull();
    expect(s.waitTimeMs()).toBe(Number.MAX_VALUE);
    s.validate();
  });

  it('priority -0 and 0 are treated as equal (FIFO tie-break)', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'neg-zero', priority: -0 });
    s.addTask({ id: 'zero', priority: 0 });
    expect(s.nextTask()?.id).toBe('neg-zero'); // insertion order breaks the tie
    s.complete('neg-zero');
    expect(s.nextTask()?.id).toBe('zero');
  });

  it('capacity 0 rejects every add', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock, capacity: 0 });
    expect(() => s.addTask({ id: 'a' })).toThrow(SchedulerError);
    expect(s.size).toBe(0);
  });

  it('batch that exactly fills capacity succeeds', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock, capacity: 3 });
    s.addTasks([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
    expect(s.size).toBe(3);
    s.validate();
  });

  it('scheduler empties completely after draining', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    for (let i = 0; i < 100; i++) s.addTask({ id: `t${i}` });
    while (s.size > 0) {
      const t = s.nextTask();
      expect(t).not.toBeNull();
      s.complete(t?.id as string);
    }
    const stats = s.stats();
    expect(stats.liveTasks).toBe(0);
    expect(stats.completedTotal).toBe(100);
    expect(s.nextTask()).toBeNull();
    s.validate();
  });

  it('churn: repeated add/complete cycles keep records array bounded', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    // 20k add/complete cycles with deps; slot recycling must keep the backing
    // array from growing with cumulative throughput.
    for (let round = 0; round < 200; round++) {
      const batch = Array.from({ length: 100 }, (_, i) => ({
        id: `r${round}-t${i}`,
        dependsOn: i > 0 ? [`r${round}-t${i - 1}`] : undefined,
      }));
      s.addTasks(batch);
      for (;;) {
        const t = s.nextTask();
        if (t === null) break;
        s.complete(t.id);
      }
      expect(s.size).toBe(0);
    }
    s.validate();
    // Indirect boundedness check: after churn, a fresh batch still behaves.
    s.addTask({ id: 'final' });
    expect(s.nextTask()?.id).toBe('final');
  });

  it('two schedulers are fully independent', () => {
    const clock = new FakeClock();
    const a = new TaskScheduler({ clock });
    const b = new TaskScheduler({ clock });
    a.addTask({ id: 'shared-id', priority: 1 });
    b.addTask({ id: 'shared-id', priority: 100 }); // same id, different instance
    expect(a.nextTask()?.id).toBe('shared-id');
    expect(b.nextTask()?.id).toBe('shared-id');
    a.complete('shared-id');
    expect(b.size).toBe(1);
    expect(a.size).toBe(0);
  });

  it('repeated refresh is idempotent and cheap', () => {
    const clock = new FakeClock(1000);
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a', runAt: 2000 });
    s.refresh(2000);
    const readyAfterFirst = s.stats().ready;
    s.refresh(2000);
    s.refresh(2000);
    expect(s.stats().ready).toBe(readyAfterFirst);
    expect(s.nextTask()?.id).toBe('a');
    s.validate();
  });

  it('addDependency onto a task with existing dependents does not disturb them', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'up' });
    s.addTask({ id: 'down', dependsOn: ['up'] });
    s.addTask({ id: 'downstream', dependsOn: ['down'] });
    // Make 'up' also wait on a third task; down/downstream must be unaffected
    // until 'up' itself is blocked.
    s.addTask({ id: 'other' });
    s.addDependency('up', 'other');
    expect(s.getTask('up')?.state).toBe('pending');
    expect(s.getTask('down')?.dependencies).toEqual(['up']);
    expect(s.getTask('downstream')?.dependencies).toEqual(['down']);
    // Drain in dependency order.
    expect(s.nextTask()?.id).toBe('other');
    s.complete('other');
    expect(s.nextTask()?.id).toBe('up');
    s.complete('up');
    expect(s.nextTask()?.id).toBe('down');
    s.complete('down');
    expect(s.nextTask()?.id).toBe('downstream');
    s.validate();
  });

  it('randomized churn with audit after every operation (small scale)', () => {
    const clock = new FakeClock(1000);
    const s = new TaskScheduler({ clock });
    const rnd = mulberry32(2024);
    let counter = 0;
    for (let op = 0; op < 600; op++) {
      const roll = rnd();
      if (roll < 0.35) {
        const id = `x${counter++}`;
        s.addTask({
          id,
          priority: Math.floor(rnd() * 10),
          runAt: clock.now() + Math.floor(rnd() * 200) - 50,
        });
      } else if (roll < 0.55) {
        const t = s.nextTask();
        if (t !== null) {
          if (rnd() < 0.5) s.complete(t.id);
          // else: leave running (exercises the running-state paths)
        }
      } else if (roll < 0.65) {
        clock.advance(Math.floor(rnd() * 100));
      } else if (roll < 0.75) {
        const tasks = s.listTasks();
        if (tasks.length > 0) {
          const victim = tasks[Math.floor(rnd() * tasks.length)] as { id: string; state: string };
          if (victim.state !== 'running') {
            if (rnd() < 0.5) s.cancel(victim.id);
            else s.reschedule(victim.id, clock.now() + Math.floor(rnd() * 300));
          }
        }
      }
      // Audit after every op — expensive but this is the correctness net.
      auditSemanticInvariants(s, clock);
    }
    // Drain everything and audit again.
    for (;;) {
      const t = s.nextTask();
      if (t === null) {
        // If only blocked/future remain, advance the clock; bounded loop.
        const stats = s.stats();
        if (stats.liveTasks === 0) break;
        if (stats.nextFutureRunAt !== null) {
          clock.set(stats.nextFutureRunAt);
          continue;
        }
        // Only dep-blocked tasks remain: their deps are running or blocked;
        // complete whatever is running, else cancel to make progress.
        const running = s.listTasks().filter((t2) => t2.state === 'running');
        if (running.length > 0) {
          s.complete((running[0] as { id: string }).id);
          continue;
        }
        const blocked = s.listTasks().filter((t2) => t2.state === 'pending');
        if (blocked.length > 0) {
          s.cancel((blocked[0] as { id: string }).id);
          continue;
        }
        break;
      }
      s.complete(t.id);
    }
    auditSemanticInvariants(s, clock);
    expect(s.size).toBe(0);
  });

  it('dispose mid-flight then re-use is not supported (documented)', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a' });
    s.dispose();
    expect(() => s.addTask({ id: 'b' })).toThrow(SchedulerError);
    try {
      s.addTask({ id: 'b' });
    } catch (e) {
      expect((e as SchedulerError).code).toBe(SchedulerErrorCode.Disposed);
    }
  });
});
