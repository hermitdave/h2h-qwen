/**
 * TaskRunner tests: concurrency cap, failure handling, graceful stop,
 * abort signalling, state-conflict routing, and the timer wakeup path.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TaskScheduler,
  TaskRunner,
  TaskState,
  createManualClock,
} from '../src/index.ts';

/** Yield to the event loop until `pred` holds or we time out. */
async function waitFor(
  pred: () => boolean,
  timeoutMs = 3000,
  what = 'condition',
): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timed out waiting for ${what}`);
    }
    await new Promise((r) => setImmediate(r));
  }
}

test('runner executes every task to completion', async () => {
  const scheduler = new TaskScheduler({ clock: createManualClock(0) });
  const executed: string[] = [];
  const runner = new TaskRunner(scheduler, {
    concurrency: 2,
    handler: async (task) => {
      executed.push(task.id);
    },
  });
  for (let i = 0; i < 5; i++) scheduler.addTask({ id: `t${i}` });
  runner.start();
  await waitFor(
    () => scheduler.getStats().byState[TaskState.Completed] === 5,
    3000,
    'all 5 tasks completed',
  );
  await runner.stop();
  assert.equal(executed.length, 5);
  assert.equal(new Set(executed).size, 5);
  assert.equal(runner.isRunning, false);
});

test('runner respects the concurrency cap', async () => {
  const scheduler = new TaskScheduler({ clock: createManualClock(0) });
  let active = 0;
  let maxActive = 0;
  const gates: (() => void)[] = [];
  const runner = new TaskRunner(scheduler, {
    concurrency: 2,
    handler: () =>
      new Promise<void>((resolve) => {
        active++;
        maxActive = Math.max(maxActive, active);
        gates.push(() => {
          active--;
          resolve();
        });
      }),
  });
  for (let i = 0; i < 5; i++) scheduler.addTask({ id: `t${i}` });
  runner.start();

  await waitFor(() => active === 2, 3000, 'two handlers in flight');
  assert.equal(maxActive, 2);
  assert.equal(scheduler.getStats().byState[TaskState.Running], 2);
  assert.equal(scheduler.readyCount, 3);

  // Release gates one at a time; the cap must hold throughout.
  for (let i = 0; i < 5; i++) {
    const gate = gates.shift();
    assert.ok(gate, `gate ${i} should exist`);
    gate();
    await waitFor(() => active <= 2, 3000, 'cap respected');
    assert.ok(maxActive <= 2, `maxActive exceeded cap: ${maxActive}`);
  }
  await waitFor(
    () => scheduler.getStats().byState[TaskState.Completed] === 5,
    3000,
    'all completed',
  );
  await runner.stop();
});

test('handler failure fails the task; runner keeps going', async () => {
  const scheduler = new TaskScheduler({ clock: createManualClock(0) });
  const errors: unknown[] = [];
  const runner = new TaskRunner(scheduler, {
    concurrency: 1,
    handler: async (task) => {
      if (task.id === 'bad') throw new Error('boom');
    },
    onHandlerError: (err) => errors.push(err),
  });
  scheduler.addTask({ id: 'bad', priority: 10 });
  scheduler.addTask({ id: 'good1' });
  scheduler.addTask({ id: 'good2' });
  runner.start();
  await waitFor(
    () => scheduler.getStats().byState[TaskState.Completed] === 2,
    3000,
    'goods completed',
  );
  await runner.stop();
  assert.equal(scheduler.getTask('bad')?.state, TaskState.Failed);
  assert.equal(errors.length, 1);
  assert.ok(errors[0] instanceof Error);
  assert.equal((errors[0] as Error).message, 'boom');
});

test('handler failure cascades per scheduler policy', async () => {
  const scheduler = new TaskScheduler({
    clock: createManualClock(0),
    defaultCascadePolicy: 'cascade',
  });
  const runner = new TaskRunner(scheduler, {
    concurrency: 1,
    handler: async (task) => {
      if (task.id === 'root') throw new Error('root failed');
    },
  });
  scheduler.addTask({ id: 'root', priority: 10 });
  scheduler.addTask({ id: 'downstream', dependencies: ['root'] });
  runner.start();
  await waitFor(
    () => scheduler.getTask('downstream')?.state === TaskState.Failed,
    3000,
    'cascade failure',
  );
  await runner.stop();
});

test('stop() is graceful: in-flight handlers finish first', async () => {
  const scheduler = new TaskScheduler({ clock: createManualClock(0) });
  let handlerFinished = false;
  const runner = new TaskRunner(scheduler, {
    concurrency: 1,
    handler: async () => {
      await new Promise((r) => setTimeout(r, 25));
      handlerFinished = true;
    },
  });
  scheduler.addTask({ id: 'slow' });
  runner.start();
  await waitFor(() => runner.activeCount === 1, 3000, 'handler started');
  const stopPromise = runner.stop();
  let stopResolved = false;
  void stopPromise.then(() => {
    stopResolved = true;
  });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(stopResolved, false, 'stop() must wait for in-flight work');
  await stopPromise;
  assert.equal(handlerFinished, true);
  assert.equal(scheduler.getTask('slow')?.state, TaskState.Completed);
});

test('stop({ abortInFlight: true }) signals handlers to abort', async () => {
  const scheduler = new TaskScheduler({ clock: createManualClock(0) });
  const errors: unknown[] = [];
  const runner = new TaskRunner(scheduler, {
    concurrency: 1,
    handler: (_task, { signal }) =>
      new Promise<void>((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => reject(new Error('aborted')),
          { once: true },
        );
      }),
    onHandlerError: (err) => errors.push(err),
  });
  scheduler.addTask({ id: 'waiting' });
  runner.start();
  await waitFor(() => runner.activeCount === 1, 3000, 'handler started');
  await runner.stop({ abortInFlight: true });
  assert.equal(errors.length, 1);
  assert.equal((errors[0] as Error).message, 'aborted');
  // The failed handler's task is marked Failed by the runner.
  assert.equal(scheduler.getTask('waiting')?.state, TaskState.Failed);
});

test('cancelling a running task mid-flight routes to onStateError', async () => {
  const scheduler = new TaskScheduler({ clock: createManualClock(0) });
  const stateErrors: unknown[] = [];
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runner = new TaskRunner(scheduler, {
    concurrency: 1,
    handler: async () => {
      await gate;
    },
    onStateError: (err) => stateErrors.push(err),
  });
  scheduler.addTask({ id: 'risky' });
  runner.start();
  await waitFor(() => runner.activeCount === 1, 3000, 'handler started');
  // Someone cancels the task while its handler is in flight.
  scheduler.cancelTask('risky');
  release?.();
  await waitFor(() => stateErrors.length === 1, 3000, 'state error reported');
  await runner.stop();
  assert.equal(scheduler.getTask('risky')?.state, TaskState.Cancelled);
  assert.ok(stateErrors[0] instanceof Error);
});

test('runner wakes up for future-scheduled tasks (timer path)', async () => {
  const scheduler = new TaskScheduler(); // real wall clock
  const executed: string[] = [];
  const runner = new TaskRunner(scheduler, {
    concurrency: 1,
    handler: async (task) => {
      executed.push(task.id);
    },
  });
  scheduler.addTask({ id: 'soon', scheduledAt: Date.now() + 30 });
  runner.start();
  assert.equal(executed.length, 0, 'must not run before its time');
  await waitFor(() => executed.length === 1, 3000, 'timer wakeup');
  await runner.stop();
});

test('runner picks up tasks added after start', async () => {
  const scheduler = new TaskScheduler({ clock: createManualClock(0) });
  const executed: string[] = [];
  const runner = new TaskRunner(scheduler, {
    concurrency: 4,
    handler: async (task) => {
      executed.push(task.id);
    },
  });
  runner.start();
  await waitFor(() => true); // let the pump settle on an empty scheduler
  scheduler.addTask({ id: 'late' });
  await waitFor(() => executed.length === 1, 3000, 'late task executed');
  await runner.stop();
});

test('constructor validation', () => {
  const scheduler = new TaskScheduler({ clock: createManualClock(0) });
  assert.throws(
    () => new TaskRunner(scheduler, { concurrency: 0, handler: () => {} }),
    RangeError,
  );
  assert.throws(
    () => new TaskRunner(scheduler, { concurrency: 1.5, handler: () => {} }),
    RangeError,
  );
  assert.throws(
    () => new TaskRunner(scheduler, { concurrency: 2 } as never),
    TypeError,
  );
  const runner = new TaskRunner(scheduler, {
    concurrency: 1,
    handler: () => {},
  });
  runner.start();
  assert.throws(() => runner.start(), /already started/);
  void runner.stop();
});

test('runner processes a dependency pipeline in order', async () => {
  const scheduler = new TaskScheduler({ clock: createManualClock(0) });
  const order: string[] = [];
  const runner = new TaskRunner(scheduler, {
    concurrency: 4,
    handler: async (task) => {
      // Small artificial work so the event loop interleaves.
      await new Promise((r) => setImmediate(r));
      order.push(task.id);
    },
  });
  // extract -> transform -> load, plus an independent branch.
  scheduler.addTask({ id: 'extract', priority: 10 });
  scheduler.addTask({ id: 'transform', dependencies: ['extract'] });
  scheduler.addTask({ id: 'load', dependencies: ['transform'] });
  scheduler.addTask({ id: 'notify', dependencies: ['load', 'transform'] });
  runner.start();
  await waitFor(
    () => scheduler.getStats().byState[TaskState.Completed] === 4,
    3000,
    'pipeline completed',
  );
  await runner.stop();
  assert.equal(order[0], 'extract');
  assert.equal(order[1], 'transform');
  assert.equal(order[2], 'load');
  assert.equal(order[3], 'notify');
});