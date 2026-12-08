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

const GRAY = 1; // on the current DFS stack
const BLACK = 2; // fully explored

/**
 * Find one cycle via iterative white/gray/black DFS.
 * Returns the cycle as a path where first === last (e.g. ["a","b","c","a"]),
 * or undefined if the graph is acyclic. O(V + E).
 *
 * Colours: GRAY = on the current DFS stack, BLACK = fully explored,
 * undefined = unvisited. Nodes go straight from unvisited to GRAY when
 * pushed; there is no separate WHITE state.
 */
export function findCycle(graph: DependencyGraph): string[] | undefined {
  const color = new Map<string, number>();
  const path: string[] = [];

  for (const root of graph.nodeIds()) {
    if (color.get(root) !== undefined) continue; // visited in an earlier tree
    color.set(root, GRAY);
    path.push(root);

    // Each stack frame: the node plus how many of its successors we've seen.
    const stack: { id: string; next: number; succs: readonly string[] }[] = [
      { id: root, next: 0, succs: graph.successorsOf(root) },
    ];

    while (stack.length > 0) {
      const frame = stack[stack.length - 1] as {
        id: string;
        next: number;
        succs: readonly string[];
      };
      if (frame.next >= frame.succs.length) {
        color.set(frame.id, BLACK);
        path.pop();
        stack.pop();
        continue;
      }
      const succ = frame.succs[frame.next++] as string;
      const succColor = color.get(succ);
      if (succColor === GRAY) {
        // Back edge: succ is on the current stack => cycle.
        const start = path.indexOf(succ);
        return path.slice(start).concat(succ);
      }
      if (succColor === undefined) {
        color.set(succ, GRAY);
        path.push(succ);
        stack.push({ id: succ, next: 0, succs: graph.successorsOf(succ) });
      }
      // BLACK: cross/forward edge to a finished subtree — cannot be a cycle.
    }
  }
  return undefined;
}

/** True if the graph has no cycles. O(V + E). Short-circuits on first cycle. */
export function isAcyclic(graph: DependencyGraph): boolean {
  return findCycle(graph) === undefined;
}

/**
 * Kahn's algorithm: returns the ids of nodes that are part of, or
 * downstream of, a cycle (i.e. nodes Kahn's algorithm could not release).
 * Useful for diagnostics: "these tasks can never run". O(V + E).
 */
export function nodesInOrDownstreamOfCycles(
  graph: DependencyGraph,
): string[] {
  const inDegree = new Map<string, number>();
  const nodes: string[] = [];
  // Pass 1: collect nodes, initialise in-degrees.
  for (const id of graph.nodeIds()) {
    nodes.push(id);
    inDegree.set(id, 0);
  }
  // Pass 2: compute in-degrees from every edge.
  for (const id of nodes) {
    for (const succ of graph.successorsOf(id)) {
      inDegree.set(succ, (inDegree.get(succ) ?? 0) + 1);
    }
  }
  // Pass 3: seed the queue with true zero-in-degree nodes.
  const queue: string[] = [];
  for (const id of nodes) {
    if ((inDegree.get(id) ?? 0) === 0) queue.push(id);
  }
  let released = 0;
  let head = 0;
  while (head < queue.length) {
    const id = queue[head++] as string;
    released++;
    for (const succ of graph.successorsOf(id)) {
      const d = (inDegree.get(succ) ?? 0) - 1;
      inDegree.set(succ, d);
      if (d === 0) queue.push(succ);
    }
  }
  if (released === nodes.length) return [];
  const stuck = new Set(nodes.filter((id) => (inDegree.get(id) ?? 0) > 0));
  return nodes.filter((id) => stuck.has(id));
}