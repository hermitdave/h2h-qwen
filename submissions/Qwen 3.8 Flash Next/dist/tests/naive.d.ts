/**
 * Brute-force reference scheduler (O(n) per retrieval, no optimisations).
 * Used as an oracle: every generated scenario is executed by both the
 * production scheduler and this naive model, and the sequences must match.
 */
export interface NaiveTask {
    id: number;
    priority: number;
    due: number;
    deps: Set<number>;
    done: boolean;
}
export declare class NaiveScheduler {
    tasks: NaiveTask[];
    add(priority: number, due: number): number;
    addDep(id: number, dep: number): void;
    removeDep(id: number, dep: number): void;
    blocked(id: number): boolean;
    /** Exact, exhaustive scan: unblocked + due-reached, best by (priority, due, id). */
    next(now: number): number;
    drain(now: number): number[];
}
