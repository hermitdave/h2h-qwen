"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.NaiveScheduler = void 0;
class NaiveScheduler {
    tasks = [];
    add(priority, due) {
        this.tasks.push({ id: this.tasks.length, priority, due, deps: new Set(), done: false });
        return this.tasks.length - 1;
    }
    addDep(id, dep) {
        this.tasks[id].deps.add(dep);
    }
    removeDep(id, dep) {
        this.tasks[id].deps.delete(dep);
    }
    blocked(id) {
        for (const d of this.tasks[id].deps) {
            if (!this.tasks[d].done)
                return true;
        }
        return false;
    }
    /** Exact, exhaustive scan: unblocked + due-reached, best by (priority, due, id). */
    next(now) {
        let best = -1;
        for (const t of this.tasks) {
            if (t.done)
                continue;
            if (t.due > now)
                continue;
            if (this.blocked(t.id))
                continue;
            if (best === -1) {
                best = t.id;
                continue;
            }
            const b = this.tasks[best];
            if (t.priority > b.priority)
                best = t.id;
            else if (t.priority === b.priority && t.due < b.due)
                best = t.id;
            else if (t.priority === b.priority && t.due === b.due && t.id < b.id)
                best = t.id;
        }
        return best;
    }
    drain(now) {
        const out = [];
        while (true) {
            const id = this.next(now);
            if (id === -1)
                break;
            out.push(id);
            this.tasks[id].done = true;
        }
        return out;
    }
}
exports.NaiveScheduler = NaiveScheduler;
//# sourceMappingURL=naive.js.map