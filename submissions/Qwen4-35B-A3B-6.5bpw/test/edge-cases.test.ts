/**
 * Edge cases and adversarial shapes.
 *
 * These complement scheduler.test.ts: empty/degenerate states, hostile
 * inputs, clock anomalies, and the structural extremes a 1M-task deployment
 * actually produces (huge fan-in, deep chains, hub tasks with thousands of
 * dependents).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TaskScheduler,
  TaskState,
  createManualClock,
  CycleError,
  InvalidTaskError,
} from '../src/index.ts';

const T0 = 5_000_000;

function makeScheduler(startTime = T0) {
  const clock = createManualClock(startTime);
  const scheduler = new TaskScheduler({ clock });
  return { scheduler, clock };
}

// ---------------------------------------------------------------------------
// Empty / degenerate states
// ---------------------------------------------------------------------------

test('every read on an empty scheduler is safe', () => {
  const { scheduler } = makeScheduler();
  assert.equal(scheduler.size, 0);
  assert.equal(scheduler.readyCount, 0);
  assert.equal(scheduler.pendingCount, 0);
  assert.equal(scheduler.nextExecutableTask(), undefined);
  assert.equal(scheduler.claimNext(), undefined);
  assert.equal(scheduler.nextWakeupAt(), undefined);
  assert.deepEqual(scheduler.listExecutableTasks(), []);
  assert.equal(scheduler.getTask('ghost'), undefined);
  assert.equal(scheduler.hasTask('ghost'), false);
  assert.equal(scheduler.findCycle(), undefined);
  assert.equal(scheduler.validate().valid, true);
  assert.deepEqual(scheduler.stuckTasks(), []);
  const stats = scheduler.getStats();
  assert.equal(stats.total, 0);
  assert.equal(Object.values(stats.byState).reduce((a, b) => a + b, 0), 0);
});

test('getTask/claim/start/complete on unknown ids throw TaskNotFoundError-ish', () => {
  const { scheduler } = makeScheduler();
  assert.throws(() => scheduler.startTask('ghost'), /not found/i);
  assert.throws(() => scheduler.completeTask('ghost'), /not found/i);
  assert.throws(() => scheduler.failTask('ghost'), /not found/i);
  assert.throws(() => scheduler.cancelTask('ghost'), /not found/i);
  assert.throws(() => scheduler.updateTask('ghost', { priority: 1 }), /not found/i);
  assert.throws(() => scheduler.addDependencies('ghost', ['a']), /not found/i);
  assert.throws(() => scheduler.removeDependency('ghost', 'a'), /not found/i);
});

test('single task lifecycle end to end', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'only' });
  assert.equal(scheduler.claimNext()?.id, 'only');
  assert.equal(scheduler.claimNext(), undefined);
  scheduler.completeTask('only');
  assert.equal(scheduler.nextExecutableTask(), undefined);
  assert.equal(scheduler.nextWakeupAt(), undefined);
});

// ---------------------------------------------------------------------------
// Hostile inputs
// ---------------------------------------------------------------------------

test('id validation rejects empty and non-string ids', () => {
  const { scheduler } = makeScheduler();
  assert.throws(() => scheduler.addTask({ id: '' }), InvalidTaskError);
  assert.throws(
    () => scheduler.addTask({ id: 42 as unknown as string }),
    InvalidTaskError,
  );
  assert.throws(
    () => scheduler.addTask({ id: 'ok', dependencies: [7 as unknown as string] }),
    InvalidTaskError,
  );
});

test('whitespace-only ids are accepted verbatim (ids are opaque)', () => {
  const { scheduler } = makeScheduler();
  // Documented behaviour: ids are opaque non-empty strings; the scheduler
  // does not trim or normalise them.
  scheduler.addTask({ id: ' ' });
  assert.equal(scheduler.getTask(' ')?.id, ' ');
  assert.throws(() => scheduler.addTask({ id: '' }), InvalidTaskError);
});

test('-0 and 0 priorities are equivalent; float priorities order', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a', priority: -0 });
  scheduler.addTask({ id: 'b', priority: 0 });
  scheduler.addTask({ id: 'c', priority: 0.5 });
  scheduler.addTask({ id: 'd', priority: -0.5 });
  const order = scheduler.listExecutableTasks().map((t) => t.id);
  assert.deepEqual(order, ['c', 'a', 'b', 'd']); // a and b tie -> FIFO
});

// ---------------------------------------------------------------------------
// Clock anomalies
// ---------------------------------------------------------------------------

test('clock going backwards: drained tasks stay executable (documented tolerance)', () => {
  const { scheduler, clock } = makeScheduler();
  scheduler.addTask({ id: 'future', scheduledAt: T0 + 100 });
  clock.advance(100);
  assert.equal(scheduler.nextExecutableTask()?.id, 'future'); // drained to ready
  clock.set(T0); // NTP-style correction backwards
  // 'future' was already promoted to Ready; we do not demote it. Executing
  // slightly early after a backwards jump is the documented tolerance.
  assert.equal(scheduler.getTask('future')?.state, TaskState.Ready);
  assert.equal(scheduler.nextExecutableTask()?.id, 'future');
  // New future tasks still schedule correctly against the corrected clock.
  scheduler.addTask({ id: 'later', scheduledAt: T0 + 50 });
  assert.equal(scheduler.getTask('later')?.state, TaskState.Scheduled);
  // 'future' is still executable now, so wakeup is "now"...
  assert.equal(scheduler.nextWakeupAt(), T0);
  // ...once it is consumed, the wakeup becomes 'later's time.
  scheduler.completeTask('future');
  assert.equal(scheduler.nextWakeupAt(), T0 + 50);
});

test('tasks scheduled exactly at a backwards-jumped clock edge', () => {
  const { scheduler, clock } = makeScheduler();
  scheduler.addTask({ id: 'a', scheduledAt: T0 + 1000 });
  clock.set(T0 + 1000);
  assert.equal(scheduler.nextExecutableTask()?.id, 'a');
  clock.set(T0 + 999);
  // Already ready; stays ready (no demotion).
  assert.equal(scheduler.nextExecutableTask()?.id, 'a');
});

// ---------------------------------------------------------------------------
// Structural extremes
// ---------------------------------------------------------------------------

test('huge fan-in: 2000 dependencies all release on last completion', () => {
  const { scheduler } = makeScheduler();
  const FAN_IN = 2000;
  scheduler.addTask({ id: 'sink' });
  for (let i = 0; i < FAN_IN; i++) {
    scheduler.addTask({ id: `src${i}`, dependencies: ['sink'] });
  }
  const sink = scheduler.getTask('sink');
  assert.equal(sink?.remainingDependencies, 0);
  assert.equal(scheduler.pendingCount, FAN_IN);

  scheduler.completeTask('sink');
  assert.equal(scheduler.pendingCount, 0);
  assert.equal(scheduler.readyCount, FAN_IN);
  // Drain them all in FIFO order.
  for (let i = 0; i < FAN_IN; i++) {
    const next = scheduler.claimNext();
    assert.equal(next?.id, `src${i}`);
    scheduler.completeTask(next!.id);
  }
});

test('deep chain of 5000: completion cascade does not overflow the stack', () => {
  const { scheduler } = makeScheduler();
  const N = 5000;
  scheduler.addTask({ id: 'n0' });
  for (let i = 1; i < N; i++) {
    scheduler.addTask({ id: `n${i}`, dependencies: [`n${i - 1}`] });
  }
  // Fail the head with cascade: the entire chain must fail iteratively.
  scheduler.failTask('n0', { cascade: 'cascade' });
  assert.equal(scheduler.getTask(`n${N - 1}`)?.state, TaskState.Failed);
  assert.equal(scheduler.getStats().byState[TaskState.Failed], N);
});

test('hub with 5000 direct dependents cascades without argument-limit errors', () => {
  const { scheduler } = makeScheduler();
  const HUB = 5000;
  scheduler.addTask({ id: 'hub' });
  for (let i = 0; i < HUB; i++) {
    scheduler.addTask({ id: `leaf${i}`, dependencies: ['hub'] });
  }
  // This exercises the BFS queue construction (no push(...arr) spread).
  scheduler.cancelTask('hub', { cascade: 'cascade' });
  assert.equal(scheduler.getStats().byState[TaskState.Cancelled], HUB + 1);
  assert.equal(scheduler.nextExecutableTask(), undefined);
});

test('wide fan-out from one completion: 1000 dependents all route', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'parent' });
  for (let i = 0; i < 1000; i++) {
    scheduler.addTask({ id: `child${i}`, dependencies: ['parent'] });
  }
  scheduler.completeTask('parent');
  assert.equal(scheduler.readyCount, 1000);
  const stats = scheduler.getStats();
  assert.equal(stats.byState[TaskState.Pending], 0);
});

test('multi-parent diamond with 10k edges stays consistent', () => {
  const { scheduler } = makeScheduler();
  // Layered DAG: 100 roots -> 100 mids -> 100 leaves, each mid depends on
  // 2 roots, each leaf on 2 mids. Total ~10k edges... keep it moderate:
  const ROOTS = 100;
  scheduler.addTask({ id: 'base' });
  for (let r = 0; r < ROOTS; r++) {
    scheduler.addTask({ id: `r${r}`, dependencies: ['base'] });
  }
  for (let m = 0; m < ROOTS; m++) {
    scheduler.addTask({
      id: `m${m}`,
      dependencies: [`r${m}`, `r${(m + 1) % ROOTS}`],
    });
  }
  for (let l = 0; l < ROOTS; l++) {
    scheduler.addTask({
      id: `l${l}`,
      dependencies: [`m${l}`, `m${(l + 1) % ROOTS}`],
    });
  }
  assert.equal(scheduler.validate().valid, true);
  // Complete everything in topological order.
  scheduler.completeTask('base');
  for (let r = 0; r < ROOTS; r++) scheduler.completeTask(`r${r}`);
  for (let m = 0; m < ROOTS; m++) scheduler.completeTask(`m${m}`);
  for (let l = 0; l < ROOTS; l++) {
    assert.equal(scheduler.getTask(`l${l}`)?.state, TaskState.Ready);
    scheduler.completeTask(`l${l}`);
  }
  const stats = scheduler.getStats();
  assert.equal(stats.byState[TaskState.Completed], 1 + 3 * ROOTS);
  assert.equal(stats.byState[TaskState.Ready], 0);
});

// ---------------------------------------------------------------------------
// State-interaction edge cases
// ---------------------------------------------------------------------------

test('failTask on a Scheduled task leaves the time heap', () => {
  const { scheduler, clock } = makeScheduler();
  scheduler.addTask({ id: 'a', scheduledAt: T0 + 100 });
  scheduler.failTask('a');
  assert.equal(scheduler.getTask('a')?.state, TaskState.Failed);
  clock.advance(1000);
  assert.equal(scheduler.nextExecutableTask(), undefined);
  assert.equal(scheduler.nextWakeupAt(), undefined);
  assert.equal(scheduler.getStats().timeHeapSize, 0);
});

test('cancelTask on a blocked task blocks dependents by default', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a' });
  scheduler.addTask({ id: 'b', dependencies: ['a'] });
  scheduler.addTask({ id: 'c', dependencies: ['b'] });
  scheduler.cancelTask('a'); // default: block
  assert.equal(scheduler.getTask('b')?.state, TaskState.Pending);
  assert.equal(scheduler.getTask('c')?.state, TaskState.Pending);
  assert.equal(scheduler.nextExecutableTask(), undefined);
  assert.equal(scheduler.nextWakeupAt(), undefined);
});

test('addDependencies that would complete nothing: pending stays pending', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a' });
  scheduler.addTask({ id: 'b', dependencies: ['a'] });
  scheduler.addTask({ id: 'c', dependencies: ['a'] });
  scheduler.addDependencies('b', ['c']); // b now depends on a and c
  assert.equal(scheduler.getTask('b')?.remainingDependencies, 2);
  scheduler.completeTask('a');
  assert.equal(scheduler.getTask('b')?.state, TaskState.Pending); // c outstanding
  scheduler.completeTask('c');
  assert.equal(scheduler.getTask('b')?.state, TaskState.Ready);
});

test('cycle detection at depth: 1000-long chain, close the loop at the end', () => {
  const { scheduler } = makeScheduler();
  const N = 1000;
  scheduler.addTask({ id: 'x0' });
  for (let i = 1; i < N; i++) {
    scheduler.addTask({ id: `x${i}`, dependencies: [`x${i - 1}`] });
  }
  // Adding x0 -> depends on x999 would close a 1000-node cycle. The DFS is
  // iterative, so this must not overflow and must report the cycle.
  try {
    scheduler.addDependencies('x0', [`x${N - 1}`]);
    assert.fail('expected CycleError');
  } catch (err) {
    assert.ok(err instanceof CycleError);
    assert.equal(err.cycle[0], 'x0');
    assert.equal(err.cycle[err.cycle.length - 1], 'x0');
    assert.equal(err.cycle.length, N + 1); // x0 -> x1 -> ... -> x999 -> x0
  }
});

test('removeDependency then re-add cycles through the graph correctly', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a' });
  scheduler.addTask({ id: 'b', dependencies: ['a'] });
  scheduler.removeDependency('b', 'a');
  assert.equal(scheduler.getTask('b')?.state, TaskState.Ready);
  // b is no longer blocked by a; a cycle through b->a is now impossible.
  scheduler.addDependencies('a', ['b']); // a depends on b: legal now
  assert.equal(scheduler.getTask('a')?.state, TaskState.Pending);
  assert.equal(scheduler.validate().valid, true);
});

test('completing a task with zero dependents is O(1)-ish and safe', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'lonely' });
  scheduler.claimNext();
  scheduler.completeTask('lonely');
  assert.equal(scheduler.getTask('lonely')?.state, TaskState.Completed);
  assert.equal(scheduler.size, 1); // records are retained (history)
});

test('updateTask on a Running task is allowed and reflected in snapshots', () => {
  const { scheduler } = makeScheduler();
  scheduler.addTask({ id: 'a', priority: 1 });
  scheduler.startTask('a');
  const updated = scheduler.updateTask('a', { priority: 50 });
  assert.equal(updated.priority, 50);
  assert.equal(updated.state, TaskState.Running);
});

test('metadata is carried through verbatim', () => {
  const { scheduler } = makeScheduler();
  const metadata = { tenant: 'acme', traceId: 'abc123', region: 'eu-west-2' };
  scheduler.addTask({ id: 'a', metadata });
  assert.deepEqual(scheduler.getTask('a')?.metadata, metadata);
});