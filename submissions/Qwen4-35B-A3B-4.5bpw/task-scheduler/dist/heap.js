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
export class BinaryHeap {
    #items = [];
    #positions = new Map();
    #compare;
    constructor(compare) {
        this.#compare = compare;
    }
    /** Number of items currently in the heap. O(1). */
    get size() {
        return this.#items.length;
    }
    /** Whether `item` is currently in the heap. O(1). */
    has(item) {
        return this.#positions.has(item);
    }
    /** The top ("best") item without removing it. O(1). Undefined if empty. */
    peek() {
        return this.#items[0];
    }
    /** Add an item. O(log n). The item must not already be present. */
    push(item) {
        const index = this.#items.length;
        this.#items.push(item);
        this.#positions.set(item, index);
        this.#siftUp(index);
    }
    /** Remove and return the top item. O(log n). Undefined if empty. */
    pop() {
        const n = this.#items.length;
        if (n === 0)
            return undefined;
        const top = this.#items[0];
        const last = this.#items.pop();
        this.#positions.delete(top);
        if (n > 1) {
            this.#items[0] = last;
            this.#positions.set(last, 0);
            this.#siftDown(0);
        }
        return top;
    }
    /**
     * Remove an arbitrary item. O(log n). Returns false if the item is not in
     * the heap (idempotent no-op otherwise).
     */
    remove(item) {
        const index = this.#positions.get(item);
        if (index === undefined)
            return false;
        const n = this.#items.length;
        const last = this.#items.pop();
        this.#positions.delete(item);
        if (index !== n - 1) {
            // Move the last element into the hole and re-establish heap order with
            // a single sift in the only direction it can violate.
            this.#items[index] = last;
            this.#positions.set(last, index);
            this.#fix(index);
        }
        return true;
    }
    /**
     * Re-establish heap order after the item's *external* key changed (the item
     * itself stays in the heap; e.g. its priority was updated). O(log n).
     * Returns false if the item is not in the heap.
     */
    update(item) {
        const index = this.#positions.get(item);
        if (index === undefined)
            return false;
        this.#fix(index);
        return true;
    }
    /** Snapshot of the backing array (heap order, not sorted). O(n).
     *  Exposed for tests and `validate()` auditing. */
    toArray() {
        return this.#items.slice();
    }
    /** Drop all items. O(n). */
    clear() {
        this.#items = [];
        this.#positions.clear();
    }
    // --- internals -----------------------------------------------------------
    /** Single-direction repair of one displaced element. See class docstring. */
    #fix(index) {
        const parentIndex = (index - 1) >> 1;
        if (index > 0 &&
            this.#compare(this.#items[index], this.#items[parentIndex]) < 0) {
            this.#siftUp(index);
        }
        else {
            this.#siftDown(index);
        }
    }
    #siftUp(from) {
        const items = this.#items;
        let child = from;
        while (child > 0) {
            const parent = (child - 1) >> 1;
            if (this.#compare(items[child], items[parent]) >= 0)
                break;
            this.#swap(child, parent);
            child = parent;
        }
    }
    #siftDown(from) {
        const items = this.#items;
        const n = items.length;
        let parent = from;
        for (;;) {
            const left = 2 * parent + 1;
            if (left >= n)
                break;
            let smallest = left;
            const right = left + 1;
            if (right < n && this.#compare(items[right], items[left]) < 0) {
                smallest = right;
            }
            if (this.#compare(items[smallest], items[parent]) >= 0)
                break;
            this.#swap(parent, smallest);
            parent = smallest;
        }
    }
    #swap(i, j) {
        const items = this.#items;
        const a = items[i];
        const b = items[j];
        items[i] = b;
        items[j] = a;
        this.#positions.set(b, i);
        this.#positions.set(a, j);
    }
}
//# sourceMappingURL=heap.js.map