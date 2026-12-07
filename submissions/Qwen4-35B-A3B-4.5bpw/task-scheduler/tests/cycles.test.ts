import { describe, it, expect } from 'vitest';
import {
  TaskScheduler,
  CycleError,
  SchedulerError,
  SchedulerErrorCode,
} from '../src/index.js';
import { FakeClock, mulberry32 } from './helpers.js';
import { auditSemanticInvariants } from './invariants.js';

describe('cycle detection', () => {
  it('rejects a direct 2-cycle with the cycle path', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a' });
    s.addTask({ id: 'b' });
    s.addDependency('b', 'a'); // b waits on a
    try {
      s.addDependency('a', 'b'); // a waits on b → cycle
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(CycleError);
      const cycle = (e as CycleError).cycle;
      expect(cycle.length).toBeGreaterThanOrEqual(2);
      // Loop body starts at the modified task ('a') and ends at 'b'.
      expect(cycle[0]).toBe('a');
      expect(cycle[cycle.length - 1]).toBe('b');
      expect(new Set(cycle)).toEqual(new Set(['a', 'b']));
    }
    // Rejection is atomic: graph unchanged, both tasks still functional.
    s.validate();
    expect(s.getTask('a')?.state).toBe('ready');
    expect(s.getTask('b')?.dependencies).toEqual(['a']);
    expect(s.nextTask()?.id).toBe('a');
  });

  it('rejects a 3-cycle through a chain', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a' });
    s.addTask({ id: 'b' });
    s.addTask({ id: 'c' });
    s.addDependency('b', 'a'); // b waits on a
    s.addDependency('c', 'b'); // c waits on b
    try {
      s.addDependency('a', 'c'); // a waits on c → loop a←b←c closed
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(CycleError);
      const cycle = (e as CycleError).cycle;
      expect(cycle[0]).toBe('a');
      expect(cycle[cycle.length - 1]).toBe('c');
      expect([...cycle].sort()).toEqual(['a', 'b', 'c']);
    }
    s.validate();
    expect(s.detectCycles()).toEqual([]);
  });

  it('rejects self-dependency on existing tasks', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a' });
    try {
      s.addDependency('a', 'a');
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(CycleError);
      expect((e as CycleError).cycle).toEqual(['a', 'a']);
    }
    s.validate();
  });

  it('does not false-positive on diamonds or shortcuts', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'root' });
    s.addTask({ id: 'left', dependsOn: ['root'] });
    s.addTask({ id: 'right', dependsOn: ['root'] });
    s.addTask({ id: 'join', dependsOn: ['left', 'right'] });
    // Shortcut: join already waits on left+right; adding a direct edge to
    // root is legal (no cycle). But making 'right' wait on 'join' WOULD close
    // a loop (join waits on right), so it must throw.
    s.addDependency('join', 'root'); // join also waits on root directly (fine)
    s.addDependency('left', 'root'); // duplicate → no-op
    expect(() => s.addDependency('right', 'join')).toThrow(CycleError);
    s.validate();
    expect(s.detectCycles()).toEqual([]);
    // Drain everything to prove the graph is still fully functional.
    const order: string[] = [];
    for (;;) {
      const t = s.nextTask();
      if (t === null) break;
      order.push(t.id);
      s.complete(t.id);
    }
    expect(order).toContain('root');
    expect(order.indexOf('join')).toBeGreaterThan(order.indexOf('left'));
    expect(order.indexOf('join')).toBeGreaterThan(order.indexOf('right'));
    expect(s.size).toBe(0);
  });

  it('a non-cyclic shortcut edge is accepted and the chain still drains', () => {
    const clock = new FakeClock(1000);
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'gate', runAt: 5000 }); // future
    s.addTask({ id: 'mid' });
    s.addTask({ id: 'leaf', dependsOn: ['mid'] }); // blocked
    // gate waits on leaf; leaf waits on mid; nothing flows back to gate →
    // the edge is a legal shortcut, not a cycle.
    s.addDependency('gate', 'leaf');
    expect(s.getTask('gate')?.dependencies).toContain('leaf');
    s.validate();

    // Complete mid → leaf unblocks (its time already passed) → gate becomes
    // time-blocked only (runAt 5000 still future).
    const mid = s.nextTask();
    expect(mid?.id).toBe('mid');
    s.complete('mid');
    expect(s.getTask('leaf')?.state).toBe('ready');
    expect(s.getTask('gate')?.state).toBe('pending');
    // leaf runs and completes → gate still waits on the clock.
    s.complete(s.nextTask()?.id as string); // leaf
    expect(s.nextTask()).toBeNull(); // gate is future-scheduled
    clock.set(5000);
    expect(s.nextTask()?.id).toBe('gate');
    auditSemanticInvariants(s, clock);
  });

  it('detects a long ring introduced at the 10k-node scale (no stack overflow)', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    const n = 10_000;
    // Chain: t[i+1] waits on t[i].
    s.addTask({ id: 't0' });
    const batch = [];
    for (let i = 1; i < n; i++) {
      batch.push({ id: `t${i}`, dependsOn: [`t${i - 1}`] });
    }
    s.addTasks(batch);
    // Closing the ring: t0 waits on t[n-1] → DFS traverses ~10k deep.
    try {
      s.addDependency('t0', `t${n - 1}`);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(CycleError);
      const cycle = (e as CycleError).cycle;
      expect(cycle).toHaveLength(n); // t0 … t9999
      expect(cycle[0]).toBe('t0');
      expect(cycle[n - 1]).toBe(`t${n - 1}`);
    }
    s.validate();
    expect(s.detectCycles()).toEqual([]);
  });

  it('detectCycles returns [] for complex acyclic workloads', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    const rnd = mulberry32(99);
    // Random DAG: each task may depend on any earlier task (forward-only →
    // acyclic by construction).
    const n = 2000;
    for (let i = 0; i < n; i++) {
      const deps: string[] = [];
      const k = Math.floor(rnd() * 3);
      for (let j = 0; j < k; j++) {
        if (i > 0) deps.push(`d${Math.floor(rnd() * i)}`);
      }
      s.addTask({ id: `d${i}`, dependsOn: deps.length > 0 ? deps : undefined });
    }
    expect(s.detectCycles()).toEqual([]);
    s.validate();
  });

  it('cycle errors carry the code CYCLE_DETECTED', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a' });
    s.addTask({ id: 'b' });
    s.addDependency('b', 'a');
    try {
      s.addDependency('a', 'b');
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(SchedulerError);
      expect((e as SchedulerError).code).toBe(SchedulerErrorCode.CycleDetected);
    }
  });

  it('adding a dependency to a completed-task id throws TASK_NOT_FOUND (purged)', () => {
    const clock = new FakeClock();
    const s = new TaskScheduler({ clock });
    s.addTask({ id: 'a' });
    s.addTask({ id: 'b' });
    s.complete(s.nextTask()?.id as string); // a purged
    try {
      s.addDependency('b', 'a');
      expect.unreachable();
    } catch (e) {
      expect((e as SchedulerError).code).toBe(SchedulerErrorCode.TaskNotFound);
    }
  });
});
