/**
 * Indexed binary heap with O(log n) delete-arbitrary and O(log n) key-update.
 *
 * This is the core scheduling primitive. A plain binary heap supports
 * push/pop in O(log n) but cannot efficiently remove or re-prioritise an
 * *arbitrary* element — which this scheduler must do constantly (cancel a
 * ready task, reschedule it, change its priority). The classic solution is an
 * *indexed* (a.k.a. "decrease-key capable") binary heap: alongside the array
 * of items we keep a position index mapping each item to its slot in the
 * array, which turns arbitrary removal and key updates into O(log n)
 * sift operations instead of O(n) linear scans.
 *
 * Items must be unique (the position index is a Map keyed by item). The
 * scheduler uses dense integer task slots as items, which are unique by
 * construction.
 *
 * Comparator contract: `compare(a, b) < 0` means "a sorts before (above) b",
 * i.e. the heap is a MIN-heap with respect to the comparator. The scheduler
 * supplies comparators that encode "best task first" (priority desc, runAt
 * asc, seq asc), so `peek()` is the next task to run.
 *
 * Correctness note on `#fix`: when a single element is displaced (after a
 * removal swap, or after its external key changed), it can violate the heap
 * order in at most one direction. Proof sketch for a min-heap: let `x` be the
 * displaced element at index `i`, `p` its parent, `c` its children, and `x_old`
 * the element previously at `i` (or x's own old key for an in-place update).
 * The untouched rest of the tree is a valid heap, so `p <= x_old <= c`.
 *   - If `x < p`: then `x < p <= x_old <= c`, so x cannot violate anything
 *     below it — a single `siftUp` suffices.
 *   - If `x >= p`: x may be too large for its children — a single `siftDown`
 *     suffices (sifting down never makes the parent relation worse, since p
 *     is unchanged and x only moves away from it).
 * Hence `compare(x, parent) < 0 ? siftUp : siftDown` is exact and minimal.
 */
export type Comparator<T> = (a: T, b: T) => number;
export declare class BinaryHeap<T> {
    #private;
    constructor(compare: Comparator<T>);
    /** Number of items currently in the heap. O(1). */
    get size(): number;
    /** Whether `item` is currently in the heap. O(1). */
    has(item: T): boolean;
    /** The top ("best") item without removing it. O(1). Undefined if empty. */
    peek(): T | undefined;
    /** Add an item. O(log n). The item must not already be present. */
    push(item: T): void;
    /** Remove and return the top item. O(log n). Undefined if empty. */
    pop(): T | undefined;
    /**
     * Remove an arbitrary item. O(log n). Returns false if the item is not in
     * the heap (idempotent no-op otherwise).
     */
    remove(item: T): boolean;
    /**
     * Re-establish heap order after the item's *external* key changed (the item
     * itself stays in the heap; e.g. its priority was updated). O(log n).
     * Returns false if the item is not in the heap.
     */
    update(item: T): boolean;
    /** Snapshot of the backing array (heap order, not sorted). O(n).
     *  Exposed for tests and `validate()` auditing. */
    toArray(): T[];
    /** Drop all items. O(n). */
    clear(): void;
}
//# sourceMappingURL=heap.d.ts.map