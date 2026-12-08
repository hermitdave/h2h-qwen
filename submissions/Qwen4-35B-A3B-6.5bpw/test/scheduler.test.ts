import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TaskScheduler,
  TaskState,
  createManualClock,
  CycleError,
  DependencyError,
  DuplicateTaskError,
  IllegalTransitionError,
  InvalidTaskError,
  TaskNotFoundError,
} from '../src/index.ts';

const T0 = 1_000_000;

function makeScheduler(clock = createManualClock(T0)) {
  const scheduler = new TaskScheduler({ clock });
  return { scheduler, clock };
}

// ---------------------------------------------------------------------------
// Basics
// ---------------------------------------------------------------------------

test('addTask returns a snapshot; task is immediately ready', () => {
  const { scheduler } = makeScheduler();
  const snap = scheduler.addTask({
    id: 'a',
    priority: 7,
    payload: { job: 'demo' },
    metadata: { tenant: 't1' },
  });
  assert.equal(snap.id, 'a');
  assert.equal(snap.priority, 7);
  assert.equal(snap.state, TaskState.Ready);
  assert.equal(snap.remainingDependencies, 0);
  assert.deepEqual(snap.dependencies, []);
  assert.deepEqual(snap.payload, { job: 'demo' });
  assert.deepEqual(snap.metadata, { tenant: 't1' });
  assert.equal(snap.createdAt, T0);
  assert.equal(scheduler.size, 1);
  assert.equal(scheduler.readyCount, 1);
});

test('default priority is 0 and default scheduledAt is now', () => {
  const { scheduler, clock } = makeScheduler();
  const snap = scheduler.addTask({ id: 'a' });
  assert.equal(snap.priority, 0);
  assert.equal(snap.scheduledAt, T0);
  clock.advance(500);
  assert.equal(scheduler.nextExecutableTask()?.id, 'a');
});

test('nextExecutableTask peeks without consuming', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a' });
  assert.equal(scheduler.nextExecutableTask()?.id, 'a');
  assert.equal(scheduler.nextExecutableTask()?.id, 'a');
  assert.equal(scheduler.readyCount, 1);
});

test('claimNext pops in priority order and marks running', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'low', priority: 1 });
  scheduler.addTask({ id: 'high', priority: 10 });
  scheduler.addTask({ id: 'mid', priority: 5 });

  assert.equal(scheduler.claimNext()?.id, 'high');
  assert.equal(scheduler.getTask('high')?.state, TaskState.Running);
  assert.equal(scheduler.claimNext()?.id, 'mid');
  assert.equal(scheduler.claimNext()?.id, 'low');
  assert.equal(scheduler.claimNext(), undefined);
});

test('startTask transitions ready -> running', () => {
  const { scheduler, clock } = makeScheduler();
  scheduler.addTask({ id: 'a' });
  clock.advance(100);
  const snap = scheduler.startTask('a');
  assert.equal(snap.state, TaskState.Running);
  assert.equal(snap.startedAt, T0 + 100);
  assert.equal(scheduler.getTask('a')?.state, TaskState.Running);
});

test('completeTask from running releases dependents and records finishedAt', () => {
  const { scheduler, clock } = makeScheduler();
  scheduler.addTask({ id: 'a' });
  scheduler.addTask({ id: 'b', dependencies: ['a'] });
  scheduler.startTask('a');
  clock.advance(42);
  scheduler.completeTask('a');
  const a = scheduler.getTask('a');
  assert.equal(a?.state, TaskState.Completed);
  assert.equal(a?.finishedAt, T0 + 42);
  assert.equal(scheduler.getTask('b')?.state, TaskState.Ready);
});

// ---------------------------------------------------------------------------
// Ordering semantics
// ---------------------------------------------------------------------------

test('priority ties broken by scheduledAt then insertion order (FIFO)', () => {
  const { scheduler, clock } = makeScheduler();
  // Same priority, different times (all <= now after drain).
  scheduler.addTask({ id: 'late', priority: 5, scheduledAt: T0 - 10 });
  scheduler.addTask({ id: 'early', priority: 5, scheduledAt: T0 - 100 });
  // Same priority AND time: insertion order decides.
  scheduler.addTask({ id: 'first-added', priority: 5, scheduledAt: T0 - 10 });
  scheduler.addTask({ id: 'second-added', priority: 5, scheduledAt: T0 - 10 });
  clock.advance(200); // everything is due

  const order = scheduler
    .listExecutableTasks()
    .map((t) => t.id);
  assert.deepEqual(order, ['early', 'late', 'first-added', 'second-added']);
});

test('higher priority beats earlier scheduled time', () => {
  const { scheduler, clock } = makeScheduler();
  scheduler.addTask({ id: 'urgent-later', priority: 100, scheduledAt: T0 + 0 });
  scheduler.addTask({ id: 'chill-earlier', priority: 1, scheduledAt: T0 - 1000 });
  clock.advance(1);
  assert.equal(scheduler.nextExecutableTask()?.id, 'urgent-later');
});

test('negative and extreme priorities order correctly', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'neg', priority: -5 });
  scheduler.addTask({ id: 'zero', priority: 0 });
  scheduler.addTask({ id: 'huge', priority: Number.MAX_SAFE_INTEGER });
  scheduler.addTask({ id: 'very-neg', priority: Number.MIN_SAFE_INTEGER });
  const order = scheduler.listExecutableTasks().map((t) => t.id);
  assert.deepEqual(order, ['huge', 'zero', 'neg', 'very-neg']);
});

// ---------------------------------------------------------------------------
// Time semantics
// ---------------------------------------------------------------------------

test('future tasks are Scheduled, not executable; nextWakeupAt reports the time', () => {
  const { scheduler, clock } = makeScheduler();
  scheduler.addTask({ id: 'future', scheduledAt: T0 + 5000 });
  assert.equal(scheduler.getTask('future')?.state, TaskState.Scheduled);
  assert.equal(scheduler.nextExecutableTask(), undefined);
  assert.equal(scheduler.nextWakeupAt(), T0 + 5000);

  clock.advance(4999);
  assert.equal(scheduler.nextExecutableTask(), undefined);
  clock.advance(1); // exactly at scheduledAt -> ready (<= boundary)
  assert.equal(scheduler.nextExecutableTask()?.id, 'future');
  assert.equal(scheduler.getTask('future')?.state, TaskState.Ready);
});

test('drain moves only due tasks and fires scheduler:drained', () => {
  const { scheduler, clock } = makeScheduler();
  const drained: { moved: number }[] = [];
  scheduler.on('scheduler:drained', (e) => drained.push(e));
  scheduler.addTask({ id: 'now', scheduledAt: T0 });
  scheduler.addTask({ id: 'later', scheduledAt: T0 + 100 });
  scheduler.addTask({ id: 'later2', scheduledAt: T0 + 300 });
  clock.advance(150);

  assert.equal(scheduler.nextExecutableTask()?.id, 'now');
  assert.equal(drained.length, 1);
  assert.equal(drained[0]?.moved, 1);
  assert.equal(scheduler.getTask('later')?.state, TaskState.Ready);
  assert.equal(scheduler.getTask('later2')?.state, TaskState.Scheduled);

  clock.advance(200);
  scheduler.nextExecutableTask();
  assert.equal(drained.length, 2);
  assert.equal(drained[1]?.moved, 1);
});

test('past timestamps are immediately executable', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'old', scheduledAt: T0 - 999_999 });
  assert.equal(scheduler.getTask('old')?.state, TaskState.Ready);
});

test('nextWakeupAt: now when ready, undefined when only blocked work remains', () => {
  const { scheduler, clock } = makeScheduler();
  assert.equal(scheduler.nextWakeupAt(), undefined); // empty
  scheduler.addTask({ id: 'blocked', dependencies: [] });
  scheduler.addTask({ id: 'dep' });
  scheduler.addTask({ id: 'blocked2', dependencies: ['dep'] });
  scheduler.completeTask('dep');
  // 'blocked' (no deps) is ready; 'blocked2' unblocked by dep completion.
  assert.equal(scheduler.nextWakeupAt(), T0);

  scheduler.addTask({ id: 'future-only', scheduledAt: T0 + 777 });
  scheduler.completeTask('blocked');
  scheduler.completeTask('blocked2');
  assert.equal(scheduler.nextWakeupAt(), T0 + 777);
  clock.advance(777);
  assert.equal(scheduler.nextWakeupAt(), T0 + 777); // ready now => "now"
});

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

test('dependency blocks until completed; remaining count decrements', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a' });
  scheduler.addTask({ id: 'b', dependencies: ['a', 'a'] }); // duplicate deduped
  const b = scheduler.getTask('b');
  assert.equal(b?.state, TaskState.Pending);
  assert.equal(b?.remainingDependencies, 1); // deduped
  assert.deepEqual(b?.dependencies, ['a']);

  scheduler.completeTask('a');
  assert.equal(scheduler.getTask('b')?.remainingDependencies, 0);
  assert.equal(scheduler.getTask('b')?.state, TaskState.Ready);
});

test('diamond dependency graph', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'root' });
  scheduler.addTask({ id: 'left', dependencies: ['root'] });
  scheduler.addTask({ id: 'right', dependencies: ['root'] });
  scheduler.addTask({ id: 'join', dependencies: ['left', 'right'] });

  scheduler.completeTask('root');
  assert.equal(scheduler.getTask('left')?.state, TaskState.Ready);
  assert.equal(scheduler.getTask('right')?.state, TaskState.Ready);
  assert.equal(scheduler.getTask('join')?.state, TaskState.Pending);
  assert.equal(scheduler.getTask('join')?.remainingDependencies, 2);

  scheduler.completeTask('left');
  assert.equal(scheduler.getTask('join')?.remainingDependencies, 1);
  assert.equal(scheduler.getTask('join')?.state, TaskState.Pending);

  scheduler.completeTask('right');
  assert.equal(scheduler.getTask('join')?.state, TaskState.Ready);
});

test('deep chain unblocks strictly in order', () => {
  const { scheduler } = makeScheduler();
  const n = 200;
  scheduler.addTask({ id: 't0' });
  for (let i = 1; i < n; i++) {
    scheduler.addTask({ id: `t${i}`, dependencies: [`t${i - 1}`] });
  }
  for (let i = 0; i < n; i++) {
    assert.equal(scheduler.nextExecutableTask()?.id, `t${i}`);
    scheduler.claimNext();
    scheduler.completeTask(`t${i}`);
  }
  assert.equal(scheduler.nextExecutableTask(), undefined);
  assert.equal(scheduler.getStats().byState[TaskState.Completed], n);
});

test('dependency validation at addTask time', () => {
  const { scheduler } = makeScheduler();
  assert.throws(
    () => scheduler.addTask({ id: 'a', dependencies: ['ghost'] }),
    TaskNotFoundError,
  );
  assert.throws(
    () => scheduler.addTask({ id: 'self', dependencies: ['self'] }),
    DependencyError,
  );
  scheduler.addTask({ id: 'done' });
  scheduler.completeTask('done');
  assert.throws(
    () => scheduler.addTask({ id: 'x', dependencies: ['done'] }),
    DependencyError,
  );
  // Nothing was mutated by the rejected adds.
  assert.equal(scheduler.hasTask('x'), false);
  assert.equal(scheduler.hasTask('self'), false);
  assert.equal(scheduler.size, 1);
});

// ---------------------------------------------------------------------------
// addDependencies / removeDependency
// ---------------------------------------------------------------------------

test('addDependencies re-blocks a ready task and removeDependency unblocks it', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a' });
  scheduler.addTask({ id: 'b' });
  scheduler.addTask({ id: 'c' });
  scheduler.addTask({ id: 'main', priority: 10 }); // ready, top of heap
  assert.equal(scheduler.nextExecutableTask()?.id, 'main');

  // Re-block with one dependency: main leaves the ready heap.
  scheduler.addDependencies('main', ['a']);
  assert.equal(scheduler.getTask('main')?.state, TaskState.Pending);
  assert.equal(scheduler.getTask('main')?.remainingDependencies, 1);
  assert.equal(scheduler.nextExecutableTask()?.id, 'a');

  // Unblock via completion.
  scheduler.completeTask('a');
  assert.equal(scheduler.getTask('main')?.state, TaskState.Ready);
  assert.equal(scheduler.nextExecutableTask()?.id, 'main');

  // Re-block with two deps; unblock incrementally via removeDependency.
  scheduler.addDependencies('main', ['b', 'c']);
  assert.equal(scheduler.getTask('main')?.state, TaskState.Pending);
  assert.equal(scheduler.getTask('main')?.remainingDependencies, 2);
  scheduler.removeDependency('main', 'b');
  assert.equal(scheduler.getTask('main')?.state, TaskState.Pending);
  assert.equal(scheduler.getTask('main')?.remainingDependencies, 1);
  scheduler.removeDependency('main', 'c');
  assert.equal(scheduler.getTask('main')?.state, TaskState.Ready);
});

test('addDependencies rejects direct cycles with the cycle path', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a' });
  scheduler.addTask({ id: 'b', dependencies: ['a'] }); // a -> b
  try {
    scheduler.addDependencies('a', ['b']); // would add b -> a
    assert.fail('expected CycleError');
  } catch (err) {
    assert.ok(err instanceof CycleError);
    assert.deepEqual(err.cycle, ['a', 'b', 'a']);
  }
  // Graph unchanged after rejection.
  assert.equal(scheduler.getTask('a')?.state, TaskState.Ready);
  assert.equal(scheduler.getTask('a')?.remainingDependencies, 0);
});

test('addDependencies rejects transitive cycles', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a' });
  scheduler.addTask({ id: 'b', dependencies: ['a'] });
  scheduler.addTask({ id: 'c', dependencies: ['b'] });
  try {
    scheduler.addDependencies('a', ['c']);
    assert.fail('expected CycleError');
  } catch (err) {
    assert.ok(err instanceof CycleError);
    assert.deepEqual(err.cycle, ['a', 'b', 'c', 'a']);
  }
});

test('addDependencies idempotency and state guards', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a' });
  scheduler.addTask({ id: 'b' });
  scheduler.addDependencies('a', ['b']);
  assert.equal(scheduler.getTask('a')?.remainingDependencies, 1);
  scheduler.addDependencies('a', ['b']); // no-op
  assert.equal(scheduler.getTask('a')?.remainingDependencies, 1);

  // Guards on running / terminal tasks.
  scheduler.addTask({ id: 'runner' });
  scheduler.startTask('runner');
  assert.throws(() => scheduler.addDependencies('runner', ['b']), IllegalTransitionError);
  scheduler.completeTask('runner');
  assert.throws(() => scheduler.addDependencies('runner', ['b']), IllegalTransitionError);
});

test('removeDependency validation', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a' });
  scheduler.addTask({ id: 'b', dependencies: ['a'] });
  scheduler.addTask({ id: 'ready-task' });

  assert.throws(
    () => scheduler.removeDependency('b', 'nonexistent'),
    DependencyError,
  );
  assert.throws(
    () => scheduler.removeDependency('ready-task', 'a'),
    IllegalTransitionError,
  );
  scheduler.removeDependency('b', 'a');
  assert.equal(scheduler.getTask('b')?.state, TaskState.Ready);
});

// ---------------------------------------------------------------------------
// updateTask
// ---------------------------------------------------------------------------

test('updateTask priority re-orders the ready heap', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a', priority: 1 });
  scheduler.addTask({ id: 'b', priority: 2 });
  assert.equal(scheduler.nextExecutableTask()?.id, 'b');
  scheduler.updateTask('a', { priority: 100 });
  assert.equal(scheduler.nextExecutableTask()?.id, 'a');
});

test('updateTask scheduledAt pushes ready -> scheduled and back', () => {
  const { scheduler, clock } = makeScheduler();
  scheduler.addTask({ id: 'a' });
  assert.equal(scheduler.getTask('a')?.state, TaskState.Ready);

  scheduler.updateTask('a', { scheduledAt: T0 + 1000 });
  assert.equal(scheduler.getTask('a')?.state, TaskState.Scheduled);
  assert.equal(scheduler.nextExecutableTask(), undefined);
  assert.equal(scheduler.nextWakeupAt(), T0 + 1000);

  clock.advance(1000);
  assert.equal(scheduler.nextExecutableTask()?.id, 'a');
});

test('updateTask scheduledAt on a scheduled task re-times it', () => {
  const { scheduler, clock } = makeScheduler();
  scheduler.addTask({ id: 'a', scheduledAt: T0 + 100 });
  scheduler.updateTask('a', { scheduledAt: T0 + 900 });
  assert.equal(scheduler.nextWakeupAt(), T0 + 900);
  clock.advance(500);
  assert.equal(scheduler.nextExecutableTask(), undefined);
  clock.advance(400);
  assert.equal(scheduler.nextExecutableTask()?.id, 'a');
});

test('updateTask on pending tasks applies when unblocked', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a' });
  scheduler.addTask({ id: 'b', dependencies: ['a'], priority: 1 });
  scheduler.updateTask('b', { priority: 50, scheduledAt: T0 + 5000 });
  assert.equal(scheduler.getTask('b')?.state, TaskState.Pending);
  scheduler.completeTask('a');
  const b = scheduler.getTask('b');
  assert.equal(b?.priority, 50);
  assert.equal(b?.scheduledAt, T0 + 5000);
  assert.equal(b?.state, TaskState.Scheduled);
});

test('updateTask rejects terminal tasks and bad values', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a' });
  scheduler.completeTask('a');
  assert.throws(() => scheduler.updateTask('a', { priority: 1 }), IllegalTransitionError);
  scheduler.addTask({ id: 'b' });
  assert.throws(() => scheduler.updateTask('b', { priority: NaN }), InvalidTaskError);
  assert.throws(() => scheduler.updateTask('b', { scheduledAt: Infinity }), InvalidTaskError);
  assert.throws(() => scheduler.updateTask('ghost', { priority: 1 }), TaskNotFoundError);
});

// ---------------------------------------------------------------------------
// Lifecycle guards
// ---------------------------------------------------------------------------

test('lifecycle state guards', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a' });
  scheduler.addTask({ id: 'b', dependencies: ['a'] });
  scheduler.addTask({ id: 'future', scheduledAt: T0 + 1000 });

  assert.throws(() => scheduler.startTask('b'), IllegalTransitionError); // pending
  assert.throws(() => scheduler.startTask('future'), IllegalTransitionError); // scheduled
  assert.throws(() => scheduler.startTask('ghost'), TaskNotFoundError);

  scheduler.completeTask('a');
  scheduler.completeTask('b');
  assert.throws(() => scheduler.completeTask('b'), IllegalTransitionError); // twice
  scheduler.completeTask('future'); // resolve-without-executing is legal
  assert.equal(scheduler.getTask('future')?.state, TaskState.Completed);
});

test('completeTask on pending is rejected (deps unmet)', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a' });
  scheduler.addTask({ id: 'b', dependencies: ['a'] });
  assert.throws(() => scheduler.completeTask('b'), IllegalTransitionError);
});

// ---------------------------------------------------------------------------
// Failure & cancellation
// ---------------------------------------------------------------------------

test('failTask default policy blocks dependents', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a' });
  scheduler.addTask({ id: 'b', dependencies: ['a'] });
  scheduler.failTask('a');
  assert.equal(scheduler.getTask('a')?.state, TaskState.Failed);
  assert.equal(scheduler.getTask('b')?.state, TaskState.Pending);
  assert.equal(scheduler.getTask('b')?.remainingDependencies, 1);
});

test('failTask cascade marks all transitive dependents failed', () => {
  const { scheduler } = makeScheduler();
  const failedEvents: string[] = [];
  scheduler.on('task:failed', (s) => failedEvents.push(s.id));

  scheduler.addTask({ id: 'root' });
  scheduler.addTask({ id: 'l1', dependencies: ['root'] });
  scheduler.addTask({ id: 'l2', dependencies: ['root'] });
  scheduler.addTask({ id: 'l3', dependencies: ['l1'] });
  scheduler.addTask({ id: 'l4', dependencies: ['l2', 'l3'] });
  // l1 and l3 are ready; fail root with cascade.
  scheduler.failTask('root', { cascade: 'cascade' });

  for (const id of ['root', 'l1', 'l2', 'l3', 'l4']) {
    assert.equal(scheduler.getTask(id)?.state, TaskState.Failed, id);
  }
  assert.equal(failedEvents.length, 5);
  assert.equal(scheduler.nextExecutableTask(), undefined);
});

test('cascade skips already-terminal tasks and handles diamonds', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'root' });
  scheduler.addTask({ id: 'mid', dependencies: ['root'] });
  scheduler.addTask({ id: 'leaf', dependencies: ['mid', 'root'] });
  // Complete leaf's other path first? leaf depends on mid+root; cancel root.
  scheduler.cancelTask('root', { cascade: 'cascade' });
  assert.equal(scheduler.getTask('root')?.state, TaskState.Cancelled);
  assert.equal(scheduler.getTask('mid')?.state, TaskState.Cancelled);
  assert.equal(scheduler.getTask('leaf')?.state, TaskState.Cancelled);
});

test('instance-wide cascade policy option', () => {
  const { scheduler } = makeScheduler();
  const s2 = new TaskScheduler({
    clock: createManualClock(T0),
    defaultCascadePolicy: 'cascade',
  });
  s2.addTask({ id: 'a' });
  s2.addTask({ id: 'b', dependencies: ['a'] });
  s2.failTask('a'); // no per-call option
  assert.equal(s2.getTask('b')?.state, TaskState.Failed);
  // Default scheduler still blocks.
  scheduler.addTask({ id: 'a' });
  scheduler.addTask({ id: 'b', dependencies: ['a'] });
  scheduler.failTask('a');
  assert.equal(scheduler.getTask('b')?.state, TaskState.Pending);
});

test('fail/cancel remove tasks from heaps', () => {
  const { scheduler, clock } = makeScheduler();
  scheduler.addTask({ id: 'ready' });
  scheduler.addTask({ id: 'future', scheduledAt: T0 + 500 });
  const before = scheduler.getStats();
  scheduler.failTask('ready');
  scheduler.cancelTask('future');
  const after = scheduler.getStats();
  assert.equal(after.readyHeapSize, before.readyHeapSize - 1);
  assert.equal(after.timeHeapSize, before.timeHeapSize - 1);
  assert.equal(scheduler.nextExecutableTask(), undefined);
  clock.advance(1000);
  assert.equal(scheduler.nextExecutableTask(), undefined);
});

test('failTask on terminal task is rejected', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a' });
  scheduler.failTask('a');
  assert.throws(() => scheduler.failTask('a'), IllegalTransitionError);
  assert.throws(() => scheduler.cancelTask('a'), IllegalTransitionError);
});

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

test('event lifecycle coverage', () => {
  const { scheduler, clock } = makeScheduler();
  const seen: string[] = [];
  scheduler.on('task:added', (s) => seen.push(`added:${s.id}`));
  scheduler.on('task:ready', (s) => seen.push(`ready:${s.id}`));
  scheduler.on('task:started', (s) => seen.push(`started:${s.id}`));
  scheduler.on('task:completed', (s) => seen.push(`completed:${s.id}`));

  scheduler.addTask({ id: 'a' });
  scheduler.addTask({ id: 'b', dependencies: ['a'] });
  assert.deepEqual(seen, ['added:a', 'ready:a', 'added:b']);

  scheduler.claimNext();
  assert.equal(seen.indexOf('started:a'), 3);
  scheduler.completeTask('a');
  assert.equal(seen.indexOf('completed:a'), 4);
  assert.ok(seen.includes('ready:b')); // b unblocked -> ready event

  clock.advance(10);
  const listener = (): void => undefined;
  const onceFn = (): void => {
    seen.push('once');
  };
  scheduler.once('task:completed', onceFn);
  scheduler.completeTask('b');
  scheduler.on('task:completed', listener);
  scheduler.off('task:completed', listener);
  assert.equal(seen.filter((s) => s === 'once').length, 1);
});

test('event listeners can safely re-enter the scheduler', () => {
  const { scheduler } = makeScheduler();
  const claimed: string[] = [];
  scheduler.on('task:ready', (s) => {
    // Re-entrant claim inside the ready event.
    if (s.id === 'a') {
      const next = scheduler.claimNext();
      if (next) claimed.push(next.id);
    }
  });
  scheduler.addTask({ id: 'a' });
  scheduler.addTask({ id: 'b' });
  // The listener claimed 'a' from inside the task:ready event.
  assert.deepEqual(claimed, ['a']);
  assert.equal(scheduler.getTask('a')?.state, TaskState.Running);
});

// ---------------------------------------------------------------------------
// Stats & diagnostics
// ---------------------------------------------------------------------------

test('stats stay consistent through a workload', () => {
  const { scheduler, clock } = makeScheduler();
  scheduler.addTask({ id: 'a' });
  scheduler.addTask({ id: 'b', dependencies: ['a'] });
  scheduler.addTask({ id: 'c', scheduledAt: T0 + 100 });
  clock.advance(200); // c drains to ready
  scheduler.claimNext(); // highest priority ready: a or c (both prio 0; a first by seq)
  scheduler.completeTask('a');
  scheduler.failTask('c');

  const stats = scheduler.getStats();
  assert.equal(stats.total, 3);
  const stateSum = Object.values(stats.byState).reduce((x, y) => x + y, 0);
  assert.equal(stateSum, 3);
  assert.equal(stats.byState[TaskState.Completed], 1);
  assert.equal(stats.byState[TaskState.Failed], 1);
  assert.equal(stats.byState[TaskState.Ready], 1); // b
  assert.equal(stats.byState[TaskState.Pending], 0);
  assert.equal(stats.totalAdded, 3);
  assert.equal(stats.totalStarted, 1);
  assert.equal(stats.totalCompleted, 1);
  assert.equal(stats.totalFailed, 1);
  assert.ok(stats.drainCount >= 1);
  assert.ok(stats.drainedTaskCount >= 1);
});

test('validate/findCycle report a clean DAG', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a' });
  scheduler.addTask({ id: 'b', dependencies: ['a'] });
  scheduler.addTask({ id: 'c', dependencies: ['a', 'b'] });
  assert.equal(scheduler.findCycle(), undefined);
  const result = scheduler.validate();
  assert.equal(result.valid, true);
  assert.deepEqual(scheduler.stuckTasks(), []);
});

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

test('snapshots are detached copies', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a', payload: { n: 1 } });
  const snap = scheduler.getTask('a')!;
  // Mutating the snapshot must not affect the scheduler. The readonly types
  // are compile-time only; a JS caller can still mutate, and the scheduler
  // must be immune (snapshots are copies).
  (snap as { priority: number }).priority = 999;
  (snap.dependencies as string[]).push('hack');
  assert.equal(scheduler.getTask('a')?.priority, 0);
  assert.deepEqual(scheduler.getTask('a')?.dependencies, []);
});

test('null payload is preserved (only undefined is omitted)', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a', payload: null });
  assert.equal(scheduler.getTask('a')?.payload, null);
  assert.ok('payload' in scheduler.getTask('a')!);
});

test('listExecutableTasks restores heap invariants', () => {
  const { scheduler } = makeScheduler();
  for (const [id, p] of [['a', 1], ['b', 9], ['c', 5]] as const) {
    scheduler.addTask({ id, priority: p });
  }
  const listed = scheduler.listExecutableTasks().map((t) => t.id);
  assert.deepEqual(listed, ['b', 'c', 'a']);
  // Heap must still be intact afterwards.
  assert.equal(scheduler.claimNext()?.id, 'b');
  assert.equal(scheduler.claimNext()?.id, 'c');
  assert.equal(scheduler.claimNext()?.id, 'a');
});

test('duplicate task ids are rejected', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a' });
  assert.throws(() => scheduler.addTask({ id: 'a' }), DuplicateTaskError);
});

test('input validation', () => {
  const { scheduler } = makeScheduler();
  assert.throws(() => scheduler.addTask({ id: '' }), InvalidTaskError);
  assert.throws(
    () => scheduler.addTask({ id: 'x', priority: Number.NaN }),
    InvalidTaskError,
  );
  assert.throws(
    () => scheduler.addTask({ id: 'x', scheduledAt: Number.POSITIVE_INFINITY }),
    InvalidTaskError,
  );
  assert.throws(
    () => scheduler.addTask({ id: 'x', dependencies: [''] }),
    InvalidTaskError,
  );
});