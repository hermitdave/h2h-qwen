/**
 * Typed error hierarchy for the scheduler.
 *
 * Every error carries enough context (task id, offending dependency, cycle
 * path) for production log aggregation without stack-trace spelunking.
 */

export class SchedulerError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** Referenced a task id that does not exist in the scheduler. */
export class TaskNotFoundError extends SchedulerError {
  readonly taskId: string;
  constructor(taskId: string) {
    super(`Task not found: "${taskId}"`);
    this.taskId = taskId;
  }
}

/** Attempted to add a task whose id is already registered. */
export class DuplicateTaskError extends SchedulerError {
  readonly taskId: string;
  constructor(taskId: string) {
    super(`Task already exists: "${taskId}"`);
    this.taskId = taskId;
  }
}

/** Malformed input (bad id, non-finite priority/timestamp, empty dependency list, ...). */
export class InvalidTaskError extends SchedulerError {}

/** A dependency edge would close a cycle in the dependency graph. */
export class CycleError extends SchedulerError {
  /** The cycle, e.g. ["a", "b", "c", "a"] (first === last). */
  readonly cycle: readonly string[];
  constructor(cycle: readonly string[]) {
    super(
      `Dependency cycle detected: ${cycle
        .map((id) => `"${id}"`)
        .join(' -> ')}`,
    );
    this.cycle = cycle;
  }
}

/** Operation is not legal from the task's current state. */
export class IllegalTransitionError extends SchedulerError {
  readonly taskId: string;
  readonly fromState: string;
  constructor(taskId: string, fromState: string, operation: string) {
    super(`Cannot ${operation} task "${taskId}" while it is ${fromState}`);
    this.taskId = taskId;
    this.fromState = fromState;
  }
}

/** Dependency validation failure (self-dependency, terminal dependency, ...). */
export class DependencyError extends SchedulerError {
  readonly taskId: string;
  readonly dependencyId: string;
  constructor(taskId: string, dependencyId: string, reason: string) {
    super(
      `Invalid dependency "${dependencyId}" for task "${taskId}": ${reason}`,
    );
    this.taskId = taskId;
    this.dependencyId = dependencyId;
  }
}