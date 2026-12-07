import { describe, it, expect } from 'vitest';
import {
  TaskScheduler,
  SchedulerError,
  CycleError,
  SchedulerErrorCode,
  type TaskEvent,
} from '../src/index.js';
import { FakeClock } from './helpers.js';
import { auditSemanticInvariants } from './invariants.js';

describe('TaskScheduler — basics', () => {
  it('empty scheduler behaves predictably', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    expect(s.nextTask()).toBeNull();
    expect(s.peekTask()).toBeNull();
    expect(s.waitTimeMs()).toBe(0);
    expect(s.size).toBe(0);
    expect(s.getTask('nope')).toBeUndefined();
    expect(s.listTasks()).toEqual([]);
    const stats = s.stats();
    expect(stats).toMatchObject({
      liveTasks: 0,
      pending: 0,
      ready: 0,
      running: 0,
      blocked: 0,
      scheduledForFuture: 0,
      nextFutureRunAt: null,
      completedTotal: 0,
      failedTotal: 0,
      cancelledTotal: 0,
    });
    s.validate();
  });

  it('addTask → nextTask → complete happy path', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler<{ url: string }>({ clock });
    const view = s.addTask({ id: 'a', priority: 5, payload: { url: 'http://x' } });
    expect(view.state).toBe('ready');
    expect(view.priority).toBe(5);
    expect(view.payload).toEqual({ url: 'http://x' });
    expect(view.dependencies).toEqual([]);
    expect(view.createdAt).toBe(clock.now());

    const stats0 = s.stats();
    expect(stats0).toMatchObject({ liveTasks: 1, ready: 1, pending: 0 });

    const next = s.nextTask();
    expect(next?.id).toBe('a');
    expect(next?.state).toBe('running');
    expect(s.getTask('a')?.state).toBe('running');
    expect(s.stats()).toMatchObject({ ready: 0, running: 1 });

    s.complete('a');
    expect(s.getTask('a')).toBeUndefined(); // purged
    expect(s.size).toBe(0);
    expect(s.nextTask()).toBeNull();
    const stats1 = s.stats();
    expect(stats1).toMatchObject({ completedTotal: 1, running: 0, liveTasks: 0 });
    s.validate();
  });

  it('addTask with default priority and runAt is immediately ready', () => {
    const clock = new FakeClock(5000);
    const s = new TaskScheduler({ clock });
    const view = s.addTask({ id: 'x' });
    expect(view.priority).toBe(0);
    expect(view.runAt).toBe(5000);
    expect(view.state).toBe('ready');
  });

  it('getTask returns snapshots, not live references', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a', priority: 1 });
    const v1 = s.getTask('a');
    s.updatePriority('a', 9);
    const v2 = s.getTask('a');
    expect(v1?.priority).toBe(1); // snapshot unaffected
    expect(v2?.priority).toBe(9);
  });

  it('listTasks returns all live tasks', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a' });
    s.addTask({ id: 'b', runAt: clock.now() + 1000 });
    s.addTask({ id: 'c', dependsOn: ['b'] });
    const ids = s.listTasks().map((t) => t.id).sort();
    expect(ids).toEqual(['a', 'b', 'c']);
  });
});

describe('TaskScheduler — priority & tie-breaks', () => {
  it('higher priority runs first regardless of insertion order', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'low', priority: 1 });
    s.addTask({ id: 'high', priority: 100 });
    s.addTask({ id: 'mid', priority: 50 });
    expect(s.nextTask()?.id).toBe('high');
    s.complete('high');
    expect(s.nextTask()?.id).toBe('mid');
    s.complete('mid');
    expect(s.nextTask()?.id).toBe('low');
  });

  it('negative and extreme finite priorities work (no comparator NaN)', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'neg', priority: -5 });
    s.addTask({ id: 'max', priority: Number.MAX_VALUE });
    s.addTask({ id: 'min', priority: -Number.MAX_VALUE });
    s.addTask({ id: 'zero', priority: 0 });
    const order: string[] = [];
    for (;;) {
      const t = s.nextTask();
      if (t === null) break;
      order.push(t.id);
      s.complete(t.id);
    }
    expect(order).toEqual(['max', 'zero', 'neg', 'min']);
  });

  it('equal priority: earlier runAt runs first', () => {
    const clock = new FakeClock(1000);
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'later', priority: 5, runAt: 500 });
    s.addTask({ id: 'earlier', priority: 5, runAt: 100 });
    expect(s.nextTask()?.id).toBe('earlier');
  });

  it('equal priority and runAt: FIFO by insertion order', () => {
    const clock = new FakeClock(1000);
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'first', priority: 3 });
    s.addTask({ id: 'second', priority: 3 });
    s.addTask({ id: 'third', priority: 3 });
    expect(s.nextTask()?.id).toBe('first');
    s.complete('first');
    expect(s.nextTask()?.id).toBe('second');
    s.complete('second');
    expect(s.nextTask()?.id).toBe('third');
  });

  it('FIFO survives slot recycling (seq is monotonic, not slot-based)', () => {
    const clock = new FakeClock(1000);
    const s = new TaskScheduler({ clock });
    // Burn through several tasks so slots get recycled.
    for (let i = 0; i < 5; i++) {
      s.addTask({ id: `burn-${i}`, priority: 100 });
      const t = s.nextTask();
      s.complete(t?.id as string);
    }
    // Now add two equal-priority tasks; they must come out in insertion order
    // even though their slots were recycled from burned tasks.
    s.addTask({ id: 'alpha', priority: 1 });
    s.addTask({ id: 'beta', priority: 1 });
    expect(s.nextTask()?.id).toBe('alpha');
    s.complete('alpha');
    expect(s.nextTask()?.id).toBe('beta');
  });

  it('updatePriority re-orders ready tasks in both directions', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a', priority: 1 });
    s.addTask({ id: 'b', priority: 2 });
    expect(s.peekTask()?.id).toBe('b');
    s.updatePriority('a', 10);
    expect(s.peekTask()?.id).toBe('a');
    s.updatePriority('a', -10);
    expect(s.peekTask()?.id).toBe('b');
    s.validate();
  });

  it('updatePriority on a future-scheduled task affects promotion tie-breaks', () => {
    const clock = new FakeClock(1000);
    const s = new TaskScheduler({ clock });
    // Same runAt; priority decides promotion order within the time heap.
    s.addTask({ id: 'low', priority: 1, runAt: 2000 });
    s.addTask({ id: 'high', priority: 2, runAt: 2000 });
    clock.set(2000);
    s.refresh();
    // Both are now ready; higher priority first.
    expect(s.nextTask()?.id).toBe('high');
    s.validate();
  });

  it('updatePriority on a blocked task takes effect when it unblocks', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'dep' }); // priority 0, ready
    s.addTask({ id: 'blocked', priority: 1, dependsOn: ['dep'] });
    s.addTask({ id: 'other', priority: -5 }); // ready, low priority
    s.updatePriority('blocked', 50);
    s.complete(s.nextTask()?.id as string); // dispatch+complete dep (0 beats -5)
    expect(s.nextTask()?.id).toBe('blocked'); // 50 now beats -5
    s.validate();
  });
});

describe('TaskScheduler — time eligibility', () => {
  it('future runAt is not returned; waitTimeMs reports the delta', () => {
    const clock = new FakeClock(1000);
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'future', runAt: 6000 });
    expect(s.nextTask()).toBeNull();
    expect(s.peekTask()).toBeNull();
    expect(s.waitTimeMs()).toBe(5000);
    expect(s.stats()).toMatchObject({
      pending: 1,
      ready: 0,
      scheduledForFuture: 1,
      nextFutureRunAt: 6000,
    });
    clock.set(5999);
    expect(s.waitTimeMs()).toBe(1);
    clock.set(6000); // boundary: runAt <= now is eligible
    expect(s.waitTimeMs()).toBe(0);
    expect(s.nextTask()?.id).toBe('future');
  });

  it('past and negative runAt are immediately eligible', () => {
    const clock = new FakeClock(1000);
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'past', runAt: -100 });
    s.addTask({ id: 'now', runAt: 1000 });
    expect(s.nextTask()?.id).toBe('past');
    s.complete('past');
    expect(s.nextTask()?.id).toBe('now');
  });

  it('refresh(now) promotes with an explicit clock value', () => {
    const clock = new FakeClock(1000);
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 't', runAt: 2000 });
    s.refresh(2000); // clock itself never moved
    expect(s.stats().ready).toBe(1);
    expect(s.nextTask()?.id).toBe('t');
  });

  it('reschedule: future → past makes ready; past → future re-schedules', () => {
    const clock = new FakeClock(1000);
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a', runAt: 5000 });
    expect(s.nextTask()).toBeNull();
    s.reschedule('a', 500);
    expect(s.nextTask()?.id).toBe('a');
    s.complete('a');
    s.addTask({ id: 'b' });
    s.reschedule('b', 9000);
    expect(s.nextTask()).toBeNull();
    expect(s.waitTimeMs()).toBe(8000);
    expect(s.stats()).toMatchObject({ scheduledForFuture: 1 });
  });

  it('reschedule to exactly now is eligible (boundary <=)', () => {
    const clock = new FakeClock(1000);
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a', runAt: 5000 });
    clock.set(5000);
    s.reschedule('a', 5000);
    expect(s.nextTask()?.id).toBe('a');
  });

  it('nextTask auto-refreshes when the clock has moved', () => {
    const clock = new FakeClock(1000);
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a', runAt: 3000 });
    expect(s.nextTask()).toBeNull();
    clock.set(3000);
    // No explicit refresh: nextTask must promote internally.
    expect(s.nextTask()?.id).toBe('a');
  });

  it('waitTimeMs is Infinity when only dependency-blocked tasks remain', () => {
    const clock = new FakeClock(1000);
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'dep', runAt: 500 }); // time-eligible but...
    s.addTask({ id: 'blocked', dependsOn: ['dep'] });
    // dep is ready; consume it without completing → blocked stays blocked.
    expect(s.nextTask()?.id).toBe('dep');
    expect(s.waitTimeMs()).toBe(Number.POSITIVE_INFINITY);
    s.complete('dep');
    expect(s.waitTimeMs()).toBe(0);
    expect(s.nextTask()?.id).toBe('blocked');
  });
});

describe('TaskScheduler — dependencies', () => {
  it('chain: tasks release in dependency order only', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a' });
    s.addTask({ id: 'b', dependsOn: ['a'] });
    s.addTask({ id: 'c', dependsOn: ['b'] });
    expect(s.nextTask()?.id).toBe('a');
    // b is blocked while a runs.
    expect(s.nextTask()).toBeNull();
    expect(s.getTask('b')?.dependencies).toEqual(['a']);
    s.complete('a');
    expect(s.getTask('b')?.dependencies).toEqual([]); // resolved deps drop out
    expect(s.nextTask()?.id).toBe('b');
    s.complete('b');
    expect(s.nextTask()?.id).toBe('c');
    s.validate();
  });

  it('multiple dependencies: all must resolve', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a' });
    s.addTask({ id: 'b' });
    s.addTask({ id: 'c', dependsOn: ['a', 'b'] });
    expect(s.nextTask()?.id).toBe('a');
    s.complete('a');
    expect(s.nextTask()?.id).toBe('b'); // b is ready independently of c
    expect(s.getTask('c')?.dependencies).toEqual(['b']); // c still waits
    s.complete('b');
    expect(s.nextTask()?.id).toBe('c');
  });

  it('diamond dependencies unblock the join once both arms complete', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'root' });
    s.addTask({ id: 'left', dependsOn: ['root'] });
    s.addTask({ id: 'right', dependsOn: ['root'] });
    s.addTask({ id: 'join', dependsOn: ['left', 'right'] });
    expect(s.nextTask()?.id).toBe('root');
    s.complete('root');
    expect(s.nextTask()?.id).toBe('left');
    s.complete('left');
    expect(s.nextTask()?.id).toBe('right'); // right ready; join still blocked
    expect(s.getTask('join')?.dependencies).toEqual(['right']);
    s.complete('right');
    expect(s.nextTask()?.id).toBe('join');
    s.validate();
  });

  it('fail() releases dependents exactly like complete()', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a' });
    s.addTask({ id: 'b', dependsOn: ['a'] });
    const t = s.nextTask();
    expect(t?.id).toBe('a');
    s.fail('a');
    expect(s.stats().failedTotal).toBe(1);
    expect(s.nextTask()?.id).toBe('b');
  });

  it('cancel() releases dependents (documented policy: cancelled = resolved)', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a' });
    s.addTask({ id: 'b', dependsOn: ['a'] });
    s.cancel('a');
    expect(s.stats().cancelledTotal).toBe(1);
    expect(s.nextTask()?.id).toBe('b');
  });

  it('cancel() works on pending, ready, and running tasks', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'pending', runAt: clock.now() + 1000 });
    s.addTask({ id: 'ready' });
    s.cancel('pending');
    s.cancel('ready');
    expect(s.size).toBe(0);
    s.addTask({ id: 'running' });
    expect(s.nextTask()?.id).toBe('running');
    s.cancel('running'); // does not preempt; marks resolved
    expect(s.getTask('running')).toBeUndefined();
    expect(() => s.complete('running')).toThrow(SchedulerError);
    s.validate();
  });

  it('addDependency re-blocks a ready task until the new dep completes', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a' });
    s.addTask({ id: 'b' });
    expect(s.nextTask()?.id).toBe('a'); // a first (FIFO tie-break)
    s.complete('a');
    // b is ready; now make it wait on a *new* task c.
    s.addTask({ id: 'c' });
    s.addDependency('b', 'c');
    expect(s.getTask('b')?.state).toBe('pending');
    expect(s.getTask('b')?.dependencies).toEqual(['c']);
    // b is blocked, but c is ready and must still be dispatchable.
    expect(s.nextTask()?.id).toBe('c');
    s.complete('c');
    expect(s.nextTask()?.id).toBe('b');
    s.validate();
  });

  it('addDependency is an idempotent no-op when the edge exists', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a' });
    s.addTask({ id: 'b', dependsOn: ['a'] });
    s.addDependency('b', 'a'); // duplicate
    s.addDependency('b', 'a'); // duplicate again
    expect(s.getTask('b')?.dependencies).toEqual(['a']);
    s.validate();
  });

  it('addDependency respects priority order after unblocking', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'gate', priority: 100 });
    s.addTask({ id: 'x', priority: 1 });
    s.addTask({ id: 'y', priority: 50, dependsOn: ['gate'] });
    s.complete(s.nextTask()?.id as string); // gate (priority 100) runs first
    // y (50) now beats x (1).
    expect(s.nextTask()?.id).toBe('y');
    s.complete('y');
    expect(s.nextTask()?.id).toBe('x');
  });

  it('dependency on a running task is allowed and unblocks on completion', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'worker' });
    s.addTask({ id: 'observer' });
    expect(s.nextTask()?.id).toBe('worker'); // worker is now running
    // Depending on a running task is legal: it simply waits for completion.
    s.addDependency('observer', 'worker');
    expect(s.getTask('observer')?.state).toBe('pending');
    expect(s.getTask('observer')?.dependencies).toEqual(['worker']);
    s.complete('worker');
    expect(s.nextTask()?.id).toBe('observer');
    s.validate();
  });

  it('dependency on a future task: blocked until dep completes AND time passes', () => {
    const clock = new FakeClock(1000);
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'slow', runAt: 5000 });
    s.addTask({ id: 'after', dependsOn: ['slow'] });
    clock.set(6000); // slow's time passed, but it hasn't run
    s.refresh();
    expect(s.nextTask()?.id).toBe('slow'); // now eligible
    s.complete('slow');
    expect(s.nextTask()?.id).toBe('after');
  });
});

describe('TaskScheduler — state & error handling', () => {
  it('complete() on a non-running task throws INVALID_STATE', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a' });
    try {
      s.complete('a');
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(SchedulerError);
      expect((e as SchedulerError).code).toBe(SchedulerErrorCode.InvalidState);
    }
    // State untouched.
    expect(s.nextTask()?.id).toBe('a');
  });

  it('completing twice: second throws TASK_NOT_FOUND (purge policy)', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a' });
    s.complete(s.nextTask()?.id as string);
    expect(() => s.complete('a')).toThrow(SchedulerError);
    try {
      s.complete('a');
    } catch (e) {
      expect((e as SchedulerError).code).toBe(SchedulerErrorCode.TaskNotFound);
    }
  });

  it('unknown ids throw TASK_NOT_FOUND on mutating APIs', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    for (const fn of [
      () => s.complete('ghost'),
      () => s.fail('ghost'),
      () => s.cancel('ghost'),
      () => s.updatePriority('ghost', 1),
      () => s.reschedule('ghost', 1),
      () => s.addDependency('ghost', 'ghost'),
    ]) {
      expect(fn).toThrow(SchedulerError);
    }
  });

  it('duplicate ids throw DUPLICATE_ID', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a' });
    try {
      s.addTask({ id: 'a' });
      expect.unreachable();
    } catch (e) {
      expect((e as SchedulerError).code).toBe(SchedulerErrorCode.DuplicateId);
    }
  });

  it('unknown dependency throws TASK_NOT_FOUND and inserts nothing', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    try {
      s.addTask({ id: 'a', dependsOn: ['missing'] });
      expect.unreachable();
    } catch (e) {
      expect((e as SchedulerError).code).toBe(SchedulerErrorCode.TaskNotFound);
    }
    expect(s.size).toBe(0);
  });

  it('self-dependency throws CYCLE_DETECTED', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    try {
      s.addTask({ id: 'a', dependsOn: ['a'] });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(CycleError);
      expect((e as CycleError).cycle).toEqual(['a', 'a']);
    }
    expect(s.size).toBe(0);
  });

  it('validation rejects malformed inputs', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    const bad: unknown[] = [
      { id: '' },
      { id: 123 },
      null,
      { id: 'a', priority: NaN },
      { id: 'a', priority: Infinity },
      { id: 'a', runAt: NaN },
      { id: 'a', runAt: Infinity },
      { id: 'a', runAt: -Infinity },
      { id: 'a', dependsOn: 'not-an-array' },
      { id: 'a', dependsOn: [1, 2] },
      { id: 'a', dependsOn: [''] },
    ];
    for (const input of bad) {
      try {
        s.addTask(input as { id: string });
        expect.unreachable();
      } catch (e) {
        expect(e).toBeInstanceOf(SchedulerError);
        expect((e as SchedulerError).code).toBe(SchedulerErrorCode.Validation);
      }
    }
    expect(s.size).toBe(0);
  });

  it('running tasks reject priority/reschedule/dependency updates', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a' });
    s.addTask({ id: 'b' });
    s.nextTask(); // a is running
    expect(() => s.updatePriority('a', 5)).toThrow(SchedulerError);
    expect(() => s.reschedule('a', 9999)).toThrow(SchedulerError);
    expect(() => s.addDependency('a', 'b')).toThrow(SchedulerError);
    // But b (pending/ready) is still updatable.
    s.updatePriority('b', 5);
    s.reschedule('b', clock.now());
  });

  it('capacity limit is enforced and reported', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock, capacity: 2 });
    s.addTask({ id: 'a' });
    s.addTask({ id: 'b' });
    try {
      s.addTask({ id: 'c' });
      expect.unreachable();
    } catch (e) {
      expect((e as SchedulerError).code).toBe(SchedulerErrorCode.CapacityExceeded);
    }
    // Batch adds are also gated atomically.
    try {
      s.addTasks([{ id: 'd' }, { id: 'e' }]);
      expect.unreachable();
    } catch (e) {
      expect((e as SchedulerError).code).toBe(SchedulerErrorCode.CapacityExceeded);
    }
    expect(s.size).toBe(2);
    // Completing frees capacity.
    s.complete(s.nextTask()?.id as string);
    s.addTask({ id: 'c' });
    expect(s.size).toBe(2);
    expect(s.stats().capacity).toBe(2);
  });

  it('disposed scheduler rejects all operations', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a' });
    s.dispose();
    expect(s.size).toBe(0);
    for (const fn of [
      () => s.addTask({ id: 'z' }),
      () => s.nextTask(),
      () => s.complete('a'),
      () => s.stats(),
      () => s.validate(),
    ]) {
      try {
        fn();
        expect.unreachable();
      } catch (e) {
        expect((e as SchedulerError).code).toBe(SchedulerErrorCode.Disposed);
      }
    }
  });
});

describe('TaskScheduler — batch adds', () => {
  it('addTasks resolves dependencies in any order within the batch', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTasks([
      { id: 'c', dependsOn: ['b'] }, // forward reference
      { id: 'a' },
      { id: 'b', dependsOn: ['a'] },
    ]);
    expect(s.size).toBe(3);
    expect(s.nextTask()?.id).toBe('a');
    s.complete('a');
    expect(s.nextTask()?.id).toBe('b');
    s.complete('b');
    expect(s.nextTask()?.id).toBe('c');
    s.validate();
  });

  it('addTasks is atomic: a bad entry inserts nothing', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'existing' });
    expect(() =>
      s.addTasks([
        { id: 'n1' },
        { id: 'n2', dependsOn: ['n1'] },
        { id: 'existing' }, // duplicate → abort whole batch
      ]),
    ).toThrow(SchedulerError);
    expect(s.size).toBe(1); // only the pre-existing task
    expect(s.getTask('n1')).toBeUndefined();
    expect(s.getTask('n2')).toBeUndefined();
  });

  it('addTasks rejects unknown deps and cycles atomically', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    expect(() => s.addTasks([{ id: 'a' }, { id: 'b', dependsOn: ['nope'] }])).toThrow(
      SchedulerError,
    );
    expect(s.size).toBe(0);
    // Self-dependency inside a batch:
    expect(() => s.addTasks([{ id: 'a', dependsOn: ['a'] }])).toThrow(CycleError);
    expect(s.size).toBe(0);
  });

  it('addTasks on empty iterable is a no-op', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTasks([]);
    expect(s.size).toBe(0);
  });

  it('duplicate dependsOn entries are deduplicated', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a' });
    s.addTask({ id: 'b', dependsOn: ['a', 'a', 'a'] });
    expect(s.getTask('b')?.dependencies).toEqual(['a']);
    s.complete(s.nextTask()?.id as string); // a
    expect(s.nextTask()?.id).toBe('b');
  });
});

describe('TaskScheduler — events & observability', () => {
  it('emits the documented lifecycle sequence', () => {
    const clock = new FakeClock();
    const events: TaskEvent[] = [];
    const s = new TaskScheduler({
      clock,
      onTaskEvent: (e) => events.push(e),
    });
    s.addTask({ id: 'dep' });
    s.addTask({ id: 'blocked', dependsOn: ['dep'] });
    const t = s.nextTask();
    s.complete(t?.id as string);
    expect(events.map((e) => `${e.type}:${e.taskId}`)).toEqual([
      'added:dep',
      'added:blocked',
      'started:dep',
      'completed:dep',
      'unblocked:blocked',
    ]);
    expect(events.every((e) => e.at === clock.now())).toBe(true);
  });

  it('a throwing event callback never breaks the scheduler', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({
      clock,
      onTaskEvent: () => {
        throw new Error('observer bug');
      },
    });
    s.addTask({ id: 'a' });
    expect(s.nextTask()?.id).toBe('a');
    s.complete('a');
    expect(s.stats().completedTotal).toBe(1);
    s.validate();
  });

  it('stats track totals across mixed outcomes', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a' });
    s.addTask({ id: 'b' });
    s.addTask({ id: 'c' });
    s.complete(s.nextTask()?.id as string); // a completed
    s.nextTask(); // b running
    s.fail('b');
    s.cancel('c');
    const stats = s.stats();
    expect(stats).toMatchObject({
      liveTasks: 0,
      completedTotal: 1,
      failedTotal: 1,
      cancelledTotal: 1,
    });
  });
});

describe('TaskScheduler — invariants under mixed workload', () => {
  it('maintains all invariants through a randomized mixed workload', () => {
    // Deterministic small-scale version of the differential workload; the
    // heavy differential testing lives in differential.test.ts.
    const clock = new FakeClock(1000);
    const s = new TaskScheduler({ clock });
    const ids = Array.from({ length: 40 }, (_, i) => `t${i}`);
    let seed = 12345;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const live = new Set<string>();
    for (let op = 0; op < 2000; op++) {
      const roll = rnd();
      try {
        if (roll < 0.3) {
          const id = `n${op}`;
          const deps: string[] = [];
          const liveArr = [...live];
          if (liveArr.length > 0 && rnd() < 0.5) {
            deps.push(liveArr[Math.floor(rnd() * liveArr.length)] as string);
          }
          s.addTask({
            id,
            priority: Math.floor(rnd() * 20) - 10,
            runAt: clock.now() + (rnd() < 0.5 ? 0 : Math.floor(rnd() * 500)),
            dependsOn: deps.length > 0 ? deps : undefined,
          });
          live.add(id);
        } else if (roll < 0.5) {
          const t = s.nextTask();
          if (t !== null) {
            live.delete(t.id);
            if (rnd() < 0.8) s.complete(t.id);
            else live.add(t.id); // leave running
          }
        } else if (roll < 0.6) {
          clock.advance(Math.floor(rnd() * 300));
        } else if (roll < 0.7 && live.size > 0) {
          const arr = [...live];
          const id = arr[Math.floor(rnd() * arr.length)] as string;
          const v = s.getTask(id);
          if (v !== undefined && v.state !== 'running') {
            s.updatePriority(id, Math.floor(rnd() * 20) - 10);
          }
        } else if (roll < 0.8 && live.size > 0) {
          const arr = [...live];
          const id = arr[Math.floor(rnd() * arr.length)] as string;
          const v = s.getTask(id);
          if (v !== undefined && v.state !== 'running') {
            s.reschedule(id, clock.now() + Math.floor(rnd() * 500));
          }
        } else if (roll < 0.9 && live.size > 1) {
          const arr = [...live];
          const a = arr[Math.floor(rnd() * arr.length)] as string;
          const b = arr[Math.floor(rnd() * arr.length)] as string;
          const va = s.getTask(a);
          const vb = s.getTask(b);
          if (
            a !== b &&
            va !== undefined &&
            vb !== undefined &&
            va.state !== 'running' &&
            vb.state !== 'running'
          ) {
            try {
              s.addDependency(a, b);
            } catch (e) {
              if (!(e instanceof CycleError)) throw e;
              // Rejected cycle: scheduler must be unchanged and still valid.
              s.validate();
            }
          }
        } else if (live.size > 0) {
          const arr = [...live];
          const id = arr[Math.floor(rnd() * arr.length)] as string;
          if (s.getTask(id) !== undefined) {
            s.cancel(id);
            live.delete(id);
          }
        }
      } catch (e) {
        if (e instanceof CycleError) continue;
        throw e;
      }
      if (op % 100 === 0) auditSemanticInvariants(s, clock);
    }
    auditSemanticInvariants(s, clock);
    expect(s.detectCycles()).toEqual([]);
  });
});
