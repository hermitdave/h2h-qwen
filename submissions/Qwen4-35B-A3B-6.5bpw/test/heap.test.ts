import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IndexedBinaryHeap } from '../src/heap.ts';

/** Min-heap on numeric key. */
function numericHeap(): IndexedBinaryHeap<{ key: number; tag: string }> {
  return new IndexedBinaryHeap((a, b) => a.key - b.key);
}

test('push/peek/pop maintain heap order', () => {
  const heap = numericHeap();
  const items = [5, 3, 8, 1, 9, 2, 7, 4, 6, 0].map((key, i) => ({
    key,
    tag: `t${i}`,
  }));
  for (const item of items) heap.push(item);
  assert.equal(heap.size, items.length);
  assert.equal(heap.peek()?.key, 0);

  const popped: number[] = [];
  while (heap.size > 0) popped.push(heap.pop()!.key);
  assert.deepEqual(popped, [...items.map((i) => i.key)].sort((a, b) => a - b));
});

test('pop on empty heap returns undefined', () => {
  assert.equal(numericHeap().pop(), undefined);
  assert.equal(numericHeap().peek(), undefined);
});

test('push rejects duplicates', () => {
  const heap = numericHeap();
  const a = { key: 1, tag: 'a' };
  heap.push(a);
  assert.throws(() => heap.push(a), /duplicate element/);
  assert.equal(heap.size, 1);
});

test('remove arbitrary element keeps heap valid', () => {
  const heap = numericHeap();
  const items = Array.from({ length: 50 }, (_, i) => ({
    key: (i * 37) % 50,
    tag: `t${i}`,
  }));
  for (const item of items) heap.push(item);

  // Remove every third element, checking the min after each removal.
  const removedTags = new Set(
    items.filter((_, i) => i % 3 === 0).map((item) => item.tag),
  );
  const expected = items
    .filter((item) => !removedTags.has(item.tag))
    .sort((a, b) => a.key - b.key);
  let removedCount = 0;
  for (let i = 0; i < items.length; i += 3) {
    assert.equal(heap.remove(items[i]!), true);
    removedCount++;
  }
  assert.equal(heap.size, items.length - removedCount);
  assert.equal(heap.peek()?.key, expected[0]!.key);

  // Removing an absent element is a no-op.
  const ghost = { key: -999, tag: 'ghost' };
  assert.equal(heap.remove(ghost), false);
  assert.equal(heap.has(ghost), false);
});

test('remove last / remove root / remove middle', () => {
  const heap = numericHeap();
  const a = { key: 1, tag: 'a' };
  const b = { key: 2, tag: 'b' };
  const c = { key: 3, tag: 'c' };
  heap.push(a);
  heap.push(b);
  heap.push(c);
  // Remove root (a): b/c must reorganise, min becomes 2.
  assert.equal(heap.remove(a), true);
  assert.equal(heap.peek()?.key, 2);
  // Remove middle (b): min becomes 3.
  assert.equal(heap.remove(b), true);
  assert.equal(heap.peek()?.key, 3);
  // Remove last (c): heap empty.
  assert.equal(heap.remove(c), true);
  assert.equal(heap.size, 0);
  assert.equal(heap.peek(), undefined);
});

test('update re-sifts after key mutation (both directions)', () => {
  const heap = numericHeap();
  const a = { key: 5, tag: 'a' };
  const b = { key: 10, tag: 'b' };
  const c = { key: 15, tag: 'c' };
  for (const item of [a, b, c]) heap.push(item);
  assert.equal(heap.peek()?.key, 5);

  // Raise a's key: it should sink, b becomes min.
  a.key = 12;
  heap.update(a);
  assert.equal(heap.peek()?.key, 10);

  // Drop c's key far below everything: it should become min.
  c.key = -100;
  heap.update(c);
  assert.equal(heap.peek()?.key, -100);

  // Pop everything in order.
  const popped: number[] = [];
  while (heap.size > 0) popped.push(heap.pop()!.key);
  assert.deepEqual(popped, [-100, 10, 12]);
});

test('update on absent element is a no-op', () => {
  const heap = numericHeap();
  const ghost = { key: 1, tag: 'ghost' };
  heap.update(ghost); // must not throw
  assert.equal(heap.size, 0);
});

test('fuzz: random ops match a sorted-array oracle', () => {
  // Deterministic PRNG (mulberry32) so failures are reproducible.
  let seed = 0x9e3779b9;
  const rand = (): number => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const heap = numericHeap();
  const oracle: { key: number; tag: string }[] = [];

  for (let iter = 0; iter < 20_000; iter++) {
    const action = rand();
    if (action < 0.4 || oracle.length === 0) {
      const tag = `t${iter}`;
      const item = { key: Math.floor(rand() * 1000), tag };
      heap.push(item);
      oracle.push(item);
    } else if (action < 0.6) {
      // Remove a random element.
      const idx = Math.floor(rand() * oracle.length);
      const item = oracle[idx] as { key: number; tag: string };
      assert.equal(heap.remove(item), true);
      oracle.splice(idx, 1);
    } else if (action < 0.85) {
      // Mutate a random element's key and update.
      const idx = Math.floor(rand() * oracle.length);
      const item = oracle[idx] as { key: number; tag: string };
      item.key = Math.floor(rand() * 1000);
      heap.update(item);
    } else {
      // Pop the min and compare with the oracle. Keys may tie (0..999 over
      // 20k items), so compare keys, not identities: the popped element must
      // be *a* minimum.
      const poppedItem = heap.pop()!;
      const idx = oracle.indexOf(poppedItem);
      assert.ok(idx >= 0, 'popped element must still be in the oracle');
      oracle.splice(idx, 1);
      oracle.sort((a, b) => a.key - b.key);
      const nextMinKey = oracle.length > 0 ? oracle[0]!.key : Infinity;
      assert.ok(
        poppedItem.key <= nextMinKey,
        `popped key ${poppedItem.key} must be <= next min ${nextMinKey}`,
      );
    }

    // Full structural invariant check (heap property at every node + index
    // map consistency) every 50 iterations — this is what pins down
    // corruption to a specific operation.
    if (iter % 50 === 0) {
      assert.equal(heap.size, oracle.length);
      const h = heap as unknown as {
        items: { key: number; tag: string }[];
        indexes: Map<{ key: number; tag: string }, number>;
      };
      const arr = h.items;
      for (let i = 0; i < arr.length; i++) {
        const node = arr[i]!;
        assert.equal(h.indexes.get(node), i, `index map stale at ${i}`);
        const left = (i << 1) + 1;
        const right = left + 1;
        if (left < arr.length) {
          assert.ok(
            node.key <= arr[left]!.key,
            `heap property broken at ${i}: ${node.key} > ${arr[left]!.key}`,
          );
        }
        if (right < arr.length) {
          assert.ok(
            node.key <= arr[right]!.key,
            `heap property broken at ${i}: ${node.key} > ${arr[right]!.key}`,
          );
        }
      }
      if (heap.size > 0) {
        oracle.sort((a, b) => a.key - b.key);
        assert.equal(heap.peek()?.key, oracle[0]!.key);
      }
    }
  }
  assert.equal(heap.size, oracle.length);
});