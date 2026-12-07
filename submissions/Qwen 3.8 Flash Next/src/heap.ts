/**
 * Indexed binary heap over integer task ids.
 *
 * Why this shape:
 *  - `heap` is a flat Int32Array (packed heap slots), `pos` is a flat Int32Array
 *    mapping task id -> heap slot (-1 = not in heap). No object allocation per node,
 *    no per-entry boxing: ~8 bytes per task for the two structures, which matters at
 *    1M tasks (8 MB instead of ~40-60 MB for a heap of objects).
 *  - O(log n) `remove(id)` and O(log n) `update(id)` are the point: priority/timestamp
 *    changes must not force a rebuild, and cancelling a task must not leave stale entries.
 *  - A "lazy delete" heap (push a new entry, skip stale ones on pop) is simpler but
 *    leaks entries on every update and degrades memory/peek correctness under heavy
 *    dynamic mutation, so it is rejected here.
 *
 * Invariant: for every slot i with children j, less(heap[j], heap[i]) is false.
 */
export type Less = (a: number, b: number) => boolean;

export class IndexedHeap {
  private heap: Int32Array;
  private pos: Int32Array;
  private size = 0;
  private less: Less;

  constructor(capacity: number, less: Less) {
    this.heap = new Int32Array(capacity);
    this.pos = new Int32Array(capacity);
    this.pos.fill(-1);
    this.less = less;
  }

  /** Reallocate to a larger id space. O(n) copy, amortised O(1) per insert. */
  grow(capacity: number): void {
    const h = new Int32Array(capacity);
    h.set(this.heap.subarray(0, this.size));
    const p = new Int32Array(capacity);
    p.fill(-1);
    for (let i = 0; i < this.size; i++) p[h[i]] = i;
    this.heap = h;
    this.pos = p;
  }

  private swap(i: number, j: number): void {
    const a = this.heap[i];
    const b = this.heap[j];
    this.heap[i] = b;
    this.heap[j] = a;
    this.pos[a] = j;
    this.pos[b] = i;
  }

  private siftUp(i: number): number {
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.less(this.heap[i], this.heap[p])) break;
      this.swap(i, p);
      i = p;
    }
    return i;
  }

  private siftDown(i: number): number {
    const n = this.size;
    while (true) {
      const l = i * 2 + 1;
      const r = l + 1;
      let m = i;
      if (l < n && this.less(this.heap[l], this.heap[m])) m = l;
      if (r < n && this.less(this.heap[r], this.heap[m])) m = r;
      if (m === i) break;
      this.swap(i, m);
      i = m;
    }
    return i;
  }

  /** Restore heap order for a slot after its key changed (up then down). */
  private fixAt(i: number): void {
    i = this.siftUp(i);
    this.siftDown(i);
  }

  has(id: number): boolean {
    return this.pos[id] !== -1;
  }

  insert(id: number): boolean {
    if (id >= this.pos.length) this.grow(id + 1);
    if (this.pos[id] !== -1) return false;
    if (this.size === this.heap.length) this.grow(this.heap.length * 2);
    const i = this.size++;
    this.heap[i] = id;
    this.pos[id] = i;
    this.siftUp(i);
    return true;
  }

  remove(id: number): boolean {
    if (id >= this.pos.length) return false;
    const p = this.pos[id];
    if (p === -1) return false;
    const last = this.size - 1;
    if (p === last) {
      this.pos[id] = -1;
      this.size = last;
      return true;
    }
    const moved = this.heap[last];
    this.heap[p] = moved;
    this.pos[moved] = p;
    this.pos[id] = -1;
    this.size = last;
    this.fixAt(p);
    return true;
  }

  /** Key changed (priority or due). Cost: O(log n), no rebuild. */
  update(id: number): void {
    if (this.pos[id] === -1) {
      this.insert(id);
      return;
    }
    // Remove + reinsert is two sifts; still O(log n) and immune to comparator
    // drift from a key change that moves the node either direction.
    this.remove(id);
    this.insert(id);
  }

  peek(): number {
    return this.size > 0 ? this.heap[0] : -1;
  }

  pop(): number {
    const top = this.peek();
    if (top === -1) return -1;
    this.remove(top);
    return top;
  }

  get heapSize(): number {
    return this.size;
  }

  toArray(): number[] {
    return Array.from(this.heap.subarray(0, this.size));
  }

  /** Heap invariant check (used by tests; O(n)). */
  checkInvariant(): boolean {
    for (let i = 0; i < this.size; i++) {
      if (this.pos[this.heap[i]] !== i) return false;
      const l = i * 2 + 1;
      const r = l + 1;
      if (l < this.size && this.less(this.heap[l], this.heap[i])) return false;
      if (r < this.size && this.less(this.heap[r], this.heap[i])) return false;
    }
    return true;
  }
}
