/**
 * in-memory-task-scheduler — public API surface.
 *
 * @example
 * ```ts
 * import { TaskScheduler, TaskState } from 'in-memory-task-scheduler';
 *
 * const scheduler = new TaskScheduler();
 * scheduler.addTask({ id: 'fetch', priority: 10 });
 * scheduler.addTask({ id: 'render', dependencies: ['fetch'], priority: 5 });
 *
 * const next = scheduler.claimNext();      // -> { id: 'fetch', ... }
 * // ... do work ...
 * scheduler.completeTask('fetch');         // 'render' becomes ready
 * ```
 */

export { TaskScheduler } from './scheduler.ts';
export { TaskRunner } from './runner.ts';
export type {
  RunnerOptions,
  RunContext,
  TaskHandler,
} from './runner.ts';

export { TaskState, isTerminalState, TERMINAL_STATES } from './types.ts';
export type {
  CascadePolicy,
  SchedulerEventMap,
  SchedulerOptions,
  SchedulerStats,
  TaskInput,
  TaskPatch,
  TaskSnapshot,
} from './types.ts';

export { systemClock, createManualClock } from './clock.ts';
export type { Clock, ManualClock } from './clock.ts';

export { IndexedBinaryHeap } from './heap.ts';

export {
  findCycle,
  isAcyclic,
  nodesInOrDownstreamOfCycles,
} from './graph.ts';
export type { DependencyGraph } from './graph.ts';

export {
  SchedulerError,
  TaskNotFoundError,
  DuplicateTaskError,
  InvalidTaskError,
  CycleError,
  IllegalTransitionError,
  DependencyError,
} from './errors.ts';