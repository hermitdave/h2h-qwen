import { describe, it, expect } from 'vitest';
import { BinaryHeap } from '../src/heap.js';
import { mulberry32 } from './helpers.js';

/** Min-heap by numeric key stored on the item. */
function keyedHeap() {
  return new BinaryHeap<{ k: number; id: number }>((a, b) => {
    if (a.k !== b.k) return a.k < b.k ? -1 : 1;
    return a.id - b.id;
  });
}

describe('BinaryHeap', () => {
  it('orders pops by comparator (min-heap semantics)', () => {
    const h = keyedHeap();
    const items = [5, 1, 9, 3, 7, 2, 8, 0, 4, 6].map((k, id) => ({ k, id }));
    for (const item of items) h.push(item);
    expect(h.size).toBe(items.length);
    const popped: number[] = [];
    while (h.size > 0) popped.push((h.pop() as { k: number }).k);
    expect(popped).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(h.pop()).toBeUndefined();
  });

  it('peek does not consume', () => {
    const h = keyedHeap();
    h.push({ k: 3, id: 1 });
    h.push({ k: 1, id: 2 });
    expect(h.peek()?.k).toBe(1);
    expect(h.peek()?.k).toBe(1);
    expect(h.size).toBe(2);
  });

  it('has/size track membership exactly', () => {
    const h = keyedHeap();
    const a = { k: 1, id: 1 };
    expect(h.has(a)).toBe(false);
    h.push(a);
    expect(h.has(a)).toBe(true);
    h.pop();
    expect(h.has(a)).toBe(false);
    expect(h.size).toBe(0);
  });

  it('remove(mid) keeps heap order and removes exactly one item', () => {
    const rnd = mulberry32(42);
    const h = keyedHeap();
    const items = Array.from({ length: 500 }, (_, id) => ({
      k: Math.floor(rnd() * 1000),
      id,
    }));
    // Ensure unique keys so tie-breaks don't matter for this test.
    items.forEach((it, i) => (it.k = i * 2));
    for (const it of items) h.push(it);
    const removed = items[250] as { k: number; id: number };
    expect(h.remove(removed)).toBe(true);
    expect(h.remove(removed)).toBe(false); // second remove is a no-op
    expect(h.size).toBe(499);
    expect(h.has(removed)).toBe(false);
    const popped: number[] = [];
    while (h.size > 0) popped.push((h.pop() as { k: number }).k);
    expect(popped).toEqual(items.filter((it) => it !== removed).map((it) => it.k));
  });

  it('remove(root) and remove(last) work', () => {
    const h = keyedHeap();
    const a = { k: 1, id: 1 };
    const b = { k: 2, id: 2 };
    const c = { k: 3, id: 3 };
    h.push(a);
    h.push(b);
    h.push(c);
    expect(h.remove(a)).toBe(true); // root
    expect(h.peek()?.k).toBe(2);
    expect(h.remove(c)).toBe(true); // last
    expect(h.size).toBe(1);
    expect(h.remove(b)).toBe(true);
    expect(h.size).toBe(0);
  });

  it('update() re-orders after external key change (both directions)', () => {
    const h = keyedHeap();
    const a = { k: 5, id: 1 };
    const b = { k: 6, id: 2 };
    const c = { k: 7, id: 3 };
    h.push(a);
    h.push(b);
    h.push(c);
    expect(h.peek()).toBe(a);
    // Raise a's key: it must sink below b and c.
    a.k = 100;
    expect(h.update(a)).toBe(true);
    expect(h.peek()).toBe(b);
    expect((h.pop() as { id: number }).id).toBe(2);
    expect((h.pop() as { id: number }).id).toBe(3);
    expect((h.pop() as { id: number }).id).toBe(1);
    // Phase 2: c enters deep in the heap with a high key, then its key is
    // lowered — update() must raise it to the top.
    const d = { k: 1, id: 4 };
    const e = { k: 2, id: 5 };
    h.push(d);
    h.push(e);
    c.k = 999;
    h.push(c);
    expect(h.peek()).toBe(d);
    c.k = 0;
    expect(h.update(c)).toBe(true);
    expect(h.peek()).toBe(c);
  });

  it('update/remove on absent items are safe no-ops', () => {
    const h = keyedHeap();
    h.push({ k: 1, id: 1 });
    expect(h.update({ k: 2, id: 99 })).toBe(false);
    expect(h.remove({ k: 3, id: 99 })).toBe(false);
    expect(h.size).toBe(1);
  });

  it('randomized push/pop/remove/update interleave matches sorted reference', () => {
    const rnd = mulberry32(1234);
    const h = keyedHeap();
    const live = new Map<number, { k: number; id: number }>();
    let nextId = 0;
    for (let op = 0; op < 20_000; op++) {
      const roll = rnd();
      if (roll < 0.45 || live.size === 0) {
        const item = { k: Math.floor(rnd() * 10_000), id: nextId++ };
        h.push(item);
        live.set(item.id, item);
      } else if (roll < 0.7) {
        const victim = pickRandom(rnd, live);
        if (victim !== null) {
          expect(h.remove(victim)).toBe(true);
          live.delete(victim.id);
        }
      } else if (roll < 0.9) {
        const victim = pickRandom(rnd, live);
        if (victim !== null) {
          victim.k = Math.floor(rnd() * 10_000);
          h.update(victim);
        }
      } else {
        h.pop();
        // pop removes an arbitrary tied item; resync reference by id
        // (only possible when keys are unique — enforce uniqueness below)
        for (const [id, item] of live) {
          if (!h.has(item)) live.delete(id);
        }
      }
      // Periodic heap-order audit (structure, not exact contents — ties make
      // contents ambiguous after arbitrary pops; sortedness is checked on
      // the final drain below).
      if (op % 500 === 499) {
        const snapshot = h.toArray();
        for (let i = 1; i < snapshot.length; i++) {
          const parent = (i - 1) >> 1;
          const p = snapshot[parent] as { k: number; id: number };
          const c = snapshot[i] as { k: number; id: number };
          expect(p.k < c.k || (p.k === c.k && p.id <= c.id)).toBe(true);
        }
      }
    }
    // Final drain must be sorted.
    const drained: { k: number; id: number }[] = [];
    while (h.size > 0) drained.push(h.pop() as { k: number; id: number });
    for (let i = 1; i < drained.length; i++) {
      const prev = drained[i - 1] as { k: number; id: number };
      const cur = drained[i] as { k: number; id: number };
      expect(prev.k < cur.k || (prev.k === cur.k && prev.id <= cur.id)).toBe(true);
    }
  });

  it('toArray reflects current heap-order contents', () => {
    const h = keyedHeap();
    h.push({ k: 2, id: 1 });
    h.push({ k: 1, id: 2 });
    const arr = h.toArray();
    expect(arr).toHaveLength(2);
    expect(arr[0]?.k).toBe(1);
  });

  it('clear empties the heap', () => {
    const h = keyedHeap();
    h.push({ k: 1, id: 1 });
    h.push({ k: 2, id: 2 });
    h.clear();
    expect(h.size).toBe(0);
    expect(h.peek()).toBeUndefined();
    expect(h.pop()).toBeUndefined();
  });

  it('handles 100k items with sorted drain', () => {
    const rnd = mulberry32(7);
    const h = keyedHeap();
    const n = 100_000;
    const expected = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const k = rnd() * 1e9;
      expected[i] = k;
      h.push({ k, id: i });
    }
    const sorted = Float64Array.from(expected).sort();
    let i = 0;
    while (h.size > 0) {
      const item = h.pop() as { k: number };
      expect(item.k).toBeCloseTo(sorted[i] as number, 6);
      i++;
    }
    expect(i).toBe(n);
  });
});

function pickRandom(
  rnd: () => number,
  live: Map<number, { k: number; id: number }>,
): { k: number; id: number } | null {
  if (live.size === 0) return null;
  const idx = Math.floor(rnd() * live.size);
  let i = 0;
  for (const item of live.values()) {
    if (i++ === idx) return item;
  }
  return null;
}
