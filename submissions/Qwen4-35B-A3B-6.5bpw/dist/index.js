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
export { TaskScheduler } from "./scheduler.js";
export { TaskRunner } from "./runner.js";
export { TaskState, isTerminalState, TERMINAL_STATES } from "./types.js";
export { systemClock, createManualClock } from "./clock.js";
export { IndexedBinaryHeap } from "./heap.js";
export { findCycle, isAcyclic, nodesInOrDownstreamOfCycles, } from "./graph.js";
export { SchedulerError, TaskNotFoundError, DuplicateTaskError, InvalidTaskError, CycleError, IllegalTransitionError, DependencyError, } from "./errors.js";
//# sourceMappingURL=index.js.map