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
export class IndexedBinaryHeap {
    items = [];
    indexes = new Map();
    compare;
    constructor(compare) {
        this.compare = compare;
    }
    get size() {
        return this.items.length;
    }
    has(value) {
        return this.indexes.has(value);
    }
    /** Smallest element per `compare`, without removing it. O(1). */
    peek() {
        return this.items[0];
    }
    /** Insert. O(log n). Throws if the element is already present. */
    push(value) {
        if (this.indexes.has(value)) {
            throw new Error('IndexedBinaryHeap: duplicate element');
        }
        this.items.push(value);
        this.indexes.set(value, this.items.length - 1);
        this.siftUp(this.items.length - 1);
    }
    /** Remove and return the smallest element. O(log n). */
    pop() {
        const n = this.items.length;
        if (n === 0)
            return undefined;
        const top = this.items[0];
        const last = this.items.pop();
        this.indexes.delete(top);
        if (n > 1) {
            this.items[0] = last;
            this.indexes.set(last, 0);
            this.siftDown(0);
        }
        return top;
    }
    /** Remove an arbitrary element. O(log n). Returns false if absent. */
    remove(value) {
        const i = this.indexes.get(value);
        if (i === undefined)
            return false;
        const n = this.items.length;
        this.indexes.delete(value);
        if (i === n - 1) {
            this.items.pop();
            return true;
        }
        const last = this.items.pop();
        this.items[i] = last;
        this.indexes.set(last, i);
        // The replacement may violate the heap property in either direction.
        // NB: parent of i is (i - 1) >> 1, NOT i >> 1 (they differ for even i).
        if (i > 0 && this.compare(last, this.items[(i - 1) >> 1]) < 0) {
            this.siftUp(i);
        }
        else {
            this.siftDown(i);
        }
        return true;
    }
    /** Call after the element's sort key has changed externally. O(log n).
     *  No-op if the element is not in the heap. */
    update(value) {
        const i = this.indexes.get(value);
        if (i === undefined)
            return;
        if (i > 0 && this.compare(value, this.items[(i - 1) >> 1]) < 0) {
            this.siftUp(i);
        }
        else {
            this.siftDown(i);
        }
    }
    /** Snapshot of elements in heap order (for debugging/tests). O(n). */
    toArrayInHeapOrder() {
        return [...this.items];
    }
    siftUp(start) {
        const items = this.items;
        const value = items[start];
        let i = start;
        while (i > 0) {
            const parent = (i - 1) >> 1;
            const parentValue = items[parent];
            if (this.compare(value, parentValue) >= 0)
                break;
            items[i] = parentValue;
            this.indexes.set(parentValue, i);
            i = parent;
        }
        items[i] = value;
        this.indexes.set(value, i);
    }
    siftDown(start) {
        const items = this.items;
        const n = items.length;
        const value = items[start];
        let i = start;
        for (;;) {
            const left = (i << 1) + 1;
            if (left >= n)
                break;
            const right = left + 1;
            let child = left;
            if (right < n &&
                this.compare(items[right], items[left]) < 0) {
                child = right;
            }
            const childValue = items[child];
            if (this.compare(childValue, value) >= 0)
                break;
            items[i] = childValue;
            this.indexes.set(childValue, i);
            i = child;
        }
        items[i] = value;
        this.indexes.set(value, i);
    }
}
//# sourceMappingURL=heap.js.map