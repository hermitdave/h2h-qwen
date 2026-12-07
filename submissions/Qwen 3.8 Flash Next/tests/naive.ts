/**
 * Brute-force reference scheduler (O(n) per retrieval, no optimisations).
 * Used as an oracle: every generated scenario is executed by both the
 * production scheduler and this naive model, and the sequences must match.
 */
export interface NaiveTask {
  id: number;
  priority: number;
  due: number;
  deps: Set<number>;
  done: boolean;
}

export class NaiveScheduler {
  tasks: NaiveTask[] = [];

  add(priority: number, due: number): number {
    this.tasks.push({ id: this.tasks.length, priority, due, deps: new Set(), done: false });
    return this.tasks.length - 1;
  }

  addDep(id: number, dep: number): void {
    this.tasks[id].deps.add(dep);
  }

  removeDep(id: number, dep: number): void {
    this.tasks[id].deps.delete(dep);
  }

  blocked(id: number): boolean {
    for (const d of this.tasks[id].deps) {
      if (!this.tasks[d].done) return true;
    }
    return false;
  }

  /** Exact, exhaustive scan: unblocked + due-reached, best by (priority, due, id). */
  next(now: number): number {
    let best = -1;
    for (const t of this.tasks) {
      if (t.done) continue;
      if (t.due > now) continue;
      if (this.blocked(t.id)) continue;
      if (best === -1) {
        best = t.id;
        continue;
      }
      const b = this.tasks[best];
      if (t.priority > b.priority) best = t.id;
      else if (t.priority === b.priority && t.due < b.due) best = t.id;
      else if (t.priority === b.priority && t.due === b.due && t.id < b.id) best = t.id;
    }
    return best;
  }

  drain(now: number): number[] {
    const out: number[] = [];
    while (true) {
      const id = this.next(now);
      if (id === -1) break;
      out.push(id);
      this.tasks[id].done = true;
    }
    return out;
  }
}
