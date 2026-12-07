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
export { BinaryHeap, type Comparator } from './heap.js';
export { systemClock, type Clock } from './clock.js';
export { SchedulerError, CycleError, SchedulerErrorCode, type SchedulerErrorCode as SchedulerErrorCodeType, } from './errors.js';
export type { TaskInput, TaskView, TaskStatus, TaskEvent, TaskEventType, SchedulerOptions, SchedulerStats, } from './types.js';
//# sourceMappingURL=index.d.ts.map