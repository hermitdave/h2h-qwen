import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  findCycle,
  isAcyclic,
  nodesInOrDownstreamOfCycles,
  type DependencyGraph,
} from '../src/graph.ts';

function graphFromEdges(
  edges: readonly (readonly [string, string])[],
): DependencyGraph {
  // edges [u, v] mean u -> v (u before v).
  const successors = new Map<string, string[]>();
  const nodes = new Set<string>();
  for (const [u, v] of edges) {
    nodes.add(u);
    nodes.add(v);
    if (!successors.has(u)) successors.set(u, []);
    successors.get(u)!.push(v);
  }
  return {
    nodeIds: () => nodes,
    successorsOf: (id) => successors.get(id) ?? [],
  };
}

test('acyclic graphs return no cycle', () => {
  assert.equal(
    findCycle(graphFromEdges([['a', 'b'], ['b', 'c'], ['a', 'c']])),
    undefined,
  );
  assert.equal(isAcyclic(graphFromEdges([])), true);
  // Diamond.
  assert.equal(
    isAcyclic(graphFromEdges([['a', 'b'], ['a', 'c'], ['b', 'd'], ['c', 'd']])),
    true,
  );
});

test('finds a simple 2-cycle', () => {
  const cycle = findCycle(graphFromEdges([['a', 'b'], ['b', 'a']]));
  assert.ok(cycle);
  assert.equal(cycle[0], cycle[cycle.length - 1]); // first === last
  assert.ok(cycle.length >= 3);
});

test('finds a self-loop', () => {
  const cycle = findCycle(graphFromEdges([['a', 'a']]));
  assert.ok(cycle);
  assert.deepEqual(cycle, ['a', 'a']);
});

test('finds a long transitive cycle', () => {
  const n = 50;
  const edges: [string, string][] = [];
  for (let i = 0; i < n - 1; i++) edges.push([`t${i}`, `t${i + 1}`]);
  edges.push([`t${n - 1}`, 't0']); // close the loop
  const cycle = findCycle(graphFromEdges(edges));
  assert.ok(cycle);
  assert.equal(cycle[0], cycle[cycle.length - 1]);
  assert.ok(cycle.length >= n); // must contain the whole loop
});

test('cycle not touching the first DFS root is still found', () => {
  // Root 'r' explores a clean subtree first; the cycle lives in a later tree.
  const graph = graphFromEdges([
    ['r', 'r1'],
    ['r1', 'r2'],
    ['x', 'y'],
    ['y', 'z'],
    ['z', 'x'],
  ]);
  const cycle = findCycle(graph);
  assert.ok(cycle);
  assert.ok(!cycle.includes('r'));
  assert.equal(cycle[0], cycle[cycle.length - 1]);
});

test('cross edges to finished subtrees are not false positives', () => {
  // a -> b -> c, plus a -> c (cross edge). No cycle.
  assert.equal(isAcyclic(graphFromEdges([['a', 'b'], ['b', 'c'], ['a', 'c']])), true);
  // Two parents of a shared child, reached in either order.
  assert.equal(
    isAcyclic(graphFromEdges([['x', 'm'], ['y', 'm'], ['m', 'z']])),
    true,
  );
});

test('nodesInOrDownstreamOfCycles: clean graph -> empty', () => {
  assert.deepEqual(
    nodesInOrDownstreamOfCycles(
      graphFromEdges([['a', 'b'], ['b', 'c']]),
    ),
    [],
  );
});

test('nodesInOrDownstreamOfCycles: identifies stuck tasks', () => {
  // Cycle a->b->a; c->a (downstream... actually upstream); d depends on b.
  // Stuck: a, b, d (d can never run). c is fine on its own but its edge
  // target is stuck — c itself can run (it has no deps), so c is NOT stuck.
  const stuck = nodesInOrDownstreamOfCycles(
    graphFromEdges([['a', 'b'], ['b', 'a'], ['c', 'a'], ['b', 'd']]),
  ).sort();
  assert.deepEqual(stuck, ['a', 'b', 'd']);
});

test('deep chain (100k nodes) does not blow the stack', () => {
  // A recursive DFS would overflow here; the iterative one must not.
  const n = 100_000;
  const edges: [string, string][] = [];
  for (let i = 0; i < n - 1; i++) edges.push([`t${i}`, `t${i + 1}`]);
  const graph = graphFromEdges(edges);
  assert.equal(isAcyclic(graph), true);
  // Now close the loop at the far end and confirm detection.
  edges.push([`t${n - 1}`, 't0']);
  const cycle = findCycle(graphFromEdges(edges));
  assert.ok(cycle);
  assert.equal(cycle[0], cycle[cycle.length - 1]);
});

test('disconnected components are all scanned', () => {
  const graph = graphFromEdges([
    ['a', 'b'], // component 1: clean
    ['p', 'q'], // component 2: clean
    ['m', 'n'], // component 3: cycle
    ['n', 'm'],
  ]);
  const cycle = findCycle(graph);
  assert.ok(cycle);
  assert.ok(cycle.includes('m') && cycle.includes('n'));
});