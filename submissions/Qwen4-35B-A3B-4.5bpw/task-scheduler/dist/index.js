/**
 * Public entry point.
 *
 * ```ts
 * import { TaskScheduler } from 'task-scheduler';
 *
 * const scheduler = new TaskScheduler<{ url: string }>();
 * scheduler.addTask({ id: 'fetch', priority: 10, payload: { url: '…' } });
 * scheduler.addTask({ id: 'render', dependsOn: ['fetch'] });
 *
 * const task = scheduler.nextTask();
 * if (task) {
 *   await doWork(task);
 *   scheduler.complete(task.id);
 * }
 * ```
 */
export { TaskScheduler } from './scheduler.js';
export { BinaryHeap } from './heap.js';
export { systemClock } from './clock.js';
export { SchedulerError, CycleError, SchedulerErrorCode, } from './errors.js';
//# sourceMappingURL=index.js.map