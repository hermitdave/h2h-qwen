/**
 * Indexed binary heap.
 *
 * A classic binary min/max heap (driven by an injected comparator) plus a
 * Map from element -> current array index. The index map is what makes this
 * "indexed": it supports O(log n) `remove` and `update` (re-sift after an
 * element's sort key changed) instead of the O(n) linear scan a bare array
 * heap would need.
 *
 * Invariants:
 *  - `items[i]` is ordered by `compare` w.r.t. its children (heap property).
 *  - `indexes.get(v)` === position of `v` in `items`, for every contained v.
 *  - No duplicates (push throws on re-insert).
 *
 * All operations are O(log n). With 1M tasks and fan-out ~3, a sift touches
 * ~20 array slots and ~20 comparator calls.
 */
export declare class IndexedBinaryHeap<T> {
    private readonly items;
    private readonly indexes;
    private readonly compare;
    constructor(compare: (a: T, b: T) => number);
    get size(): number;
    has(value: T): boolean;
    /** Smallest element per `compare`, without removing it. O(1). */
    peek(): T | undefined;
    /** Insert. O(log n). Throws if the element is already present. */
    push(value: T): void;
    /** Remove and return the smallest element. O(log n). */
    pop(): T | undefined;
    /** Remove an arbitrary element. O(log n). Returns false if absent. */
    remove(value: T): boolean;
    /** Call after the element's sort key has changed externally. O(log n).
     *  No-op if the element is not in the heap. */
    update(value: T): void;
    /** Snapshot of elements in heap order (for debugging/tests). O(n). */
    toArrayInHeapOrder(): T[];
    private siftUp;
    private siftDown;
}
//# sourceMappingURL=heap.d.ts.map