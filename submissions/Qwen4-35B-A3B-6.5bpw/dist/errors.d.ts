/**
 * Typed error hierarchy for the scheduler.
 *
 * Every error carries enough context (task id, offending dependency, cycle
 * path) for production log aggregation without stack-trace spelunking.
 */
export declare class SchedulerError extends Error {
    constructor(message: string, options?: ErrorOptions);
}
/** Referenced a task id that does not exist in the scheduler. */
export declare class TaskNotFoundError extends SchedulerError {
    readonly taskId: string;
    constructor(taskId: string);
}
/** Attempted to add a task whose id is already registered. */
export declare class DuplicateTaskError extends SchedulerError {
    readonly taskId: string;
    constructor(taskId: string);
}
/** Malformed input (bad id, non-finite priority/timestamp, empty dependency list, ...). */
export declare class InvalidTaskError extends SchedulerError {
}
/** A dependency edge would close a cycle in the dependency graph. */
export declare class CycleError extends SchedulerError {
    /** The cycle, e.g. ["a", "b", "c", "a"] (first === last). */
    readonly cycle: readonly string[];
    constructor(cycle: readonly string[]);
}
/** Operation is not legal from the task's current state. */
export declare class IllegalTransitionError extends SchedulerError {
    readonly taskId: string;
    readonly fromState: string;
    constructor(taskId: string, fromState: string, operation: string);
}
/** Dependency validation failure (self-dependency, terminal dependency, ...). */
export declare class DependencyError extends SchedulerError {
    readonly taskId: string;
    readonly dependencyId: string;
    constructor(taskId: string, dependencyId: string, reason: string);
}
//# sourceMappingURL=errors.d.ts.map