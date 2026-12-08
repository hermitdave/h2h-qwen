/**
 * Dependency-graph utilities: cycle detection over the "must-finish-before"
 * relation, used both for incremental validation on every edge insertion and
 * for whole-graph diagnostics (`scheduler.findCycle()`).
 *
 * Edge semantics: an edge u -> v means "u must complete before v" (u is a
 * dependency of v). `successorsOf(x)` returns the dependents of x, i.e. the
 * outgoing edges.
 *
 * The DFS is ITERATIVE (explicit stack). A recursive DFS would blow the
 * call stack on the deep chains that appear at 1M-task scale (a 100k-long
 * pipeline chain is a realistic production shape), so this is a hard
 * requirement, not a micro-optimisation.
 */
export interface DependencyGraph {
    /** All node ids in the graph. */
    nodeIds(): Iterable<string>;
    /** Outgoing edges of `id` (its dependents). Must be stable during a scan. */
    successorsOf(id: string): readonly string[];
}
/**
 * Find one cycle via iterative white/gray/black DFS.
 * Returns the cycle as a path where first === last (e.g. ["a","b","c","a"]),
 * or undefined if the graph is acyclic. O(V + E).
 *
 * Colours: GRAY = on the current DFS stack, BLACK = fully explored,
 * undefined = unvisited. Nodes go straight from unvisited to GRAY when
 * pushed; there is no separate WHITE state.
 */
export declare function findCycle(graph: DependencyGraph): string[] | undefined;
/** True if the graph has no cycles. O(V + E). Short-circuits on first cycle. */
export declare function isAcyclic(graph: DependencyGraph): boolean;
/**
 * Kahn's algorithm: returns the ids of nodes that are part of, or
 * downstream of, a cycle (i.e. nodes Kahn's algorithm could not release).
 * Useful for diagnostics: "these tasks can never run". O(V + E).
 */
export declare function nodesInOrDownstreamOfCycles(graph: DependencyGraph): string[];
//# sourceMappingURL=graph.d.ts.map