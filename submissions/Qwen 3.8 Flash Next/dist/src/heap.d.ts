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
export declare class IndexedHeap {
    private heap;
    private pos;
    private size;
    private less;
    constructor(capacity: number, less: Less);
    /** Reallocate to a larger id space. O(n) copy, amortised O(1) per insert. */
    grow(capacity: number): void;
    private swap;
    private siftUp;
    private siftDown;
    /** Restore heap order for a slot after its key changed (up then down). */
    private fixAt;
    has(id: number): boolean;
    insert(id: number): boolean;
    remove(id: number): boolean;
    /** Key changed (priority or due). Cost: O(log n), no rebuild. */
    update(id: number): void;
    peek(): number;
    pop(): number;
    get heapSize(): number;
    toArray(): number[];
    /** Heap invariant check (used by tests; O(n)). */
    checkInvariant(): boolean;
}
