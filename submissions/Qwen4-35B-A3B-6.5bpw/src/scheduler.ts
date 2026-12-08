/**
 * TaskScheduler — production-grade in-memory task scheduler.
 *
 * Design summary (full write-up in README.md):
 *
 *  - Two indexed binary heaps partition the *unblocked* tasks:
 *      timeHeap  — ordered by scheduledAt (earliest first). Holds tasks whose
 *                  execution time is still in the future.
 *      readyHeap — ordered by (priority DESC, scheduledAt ASC, seq ASC).
 *                  Holds tasks that are executable *right now*.
 *  - Blocked tasks (unmet dependencies) live in neither heap; they are tracked
 *    only by a per-task `remainingDependencies` counter and the reverse-edge
 *    list (`dependents`), so completion cascades are O(degree).
 *  - `drain(now)` moves every timeHeap task whose time has arrived into
 *    readyHeap. It runs lazily at the start of every time-sensitive read, so
 *    each task is moved exactly once: amortised O(log n) per task over the
 *    lifetime of the scheduler.
 *  - `nextExecutableTask()` is therefore O(log n) worst case (drain is
 *    amortised O(1) per task; peek is O(1)).
 *  - Cycle safety: the dependency graph is a DAG by construction. Every
 *    operation that can introduce an edge (`addDependencies`) runs a targeted
 *    iterative DFS first and rejects the mutation with a CycleError carrying
 *    the offending path. `findCycle()` / `validate()` offer whole-graph
 *    diagnostics.
 *
 * Concurrency model: JavaScript is single-threaded; every public method is
 * synchronous and therefore atomic with respect to other scheduler calls.
 * Event listeners run *after* all state mutations of the triggering operation
 * are committed (events are buffered and flushed at the end), so listeners
 * can re-enter the scheduler safely.
 */

import { EventEmitter } from 'node:events';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import { IndexedBinaryHeap } from './heap.ts';
import { findCycle as findCycleInGraph, nodesInOrDownstreamOfCycles } from './graph.ts';
import {
  CycleError,
  DependencyError,
  DuplicateTaskError,
  IllegalTransitionError,
  InvalidTaskError,
  TaskNotFoundError,
} from './errors.ts';
import {
  TaskState,
  isTerminalState,
  type CascadePolicy,
  type SchedulerEventMap,
  type SchedulerOptions,
  type SchedulerStats,
  type TaskInput,
  type TaskPatch,
  type TaskSnapshot,
  type TaskState as TaskStateType,
} from './types.ts';

/** Internal mutable record. Never exposed; readers get TaskSnapshots. */
interface TaskRecord {
  readonly id: string;
  priority: number;
  scheduledAt: number;
  /** Insertion sequence — final tie-breaker for deterministic FIFO ordering. */
  readonly seq: number;
  state: TaskStateType;
  /** Dependencies not yet completed. 0 <=> unblocked. */
  remainingDependencies: number;
  /** Declared dependency ids (includes completed ones, for history). */
  readonly dependencies: string[];
  /** Reverse edges: tasks that declare this task as a dependency. */
  readonly dependents: string[];
  readonly createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  readonly payload?: unknown;
  readonly metadata?: Readonly<Record<string, string>>;
}

type EventName = keyof SchedulerEventMap;

export class TaskScheduler {
  private readonly records = new Map<string, TaskRecord>();
  private readonly readyHeap: IndexedBinaryHeap<TaskRecord>;
  private readonly timeHeap: IndexedBinaryHeap<TaskRecord>;
  private readonly clock: Clock;
  private readonly defaultCascadePolicy: CascadePolicy;
  private readonly emitter = new EventEmitter();
  /** Buffered events, flushed after each public operation's mutations commit. */
  private readonly pendingEvents: { name: EventName; payload: unknown }[] = [];

  private seqCounter = 0;
  private readonly stateCounts: Record<TaskStateType, number> = {
    [TaskState.Pending]: 0,
    [TaskState.Scheduled]: 0,
    [TaskState.Ready]: 0,
    [TaskState.Running]: 0,
    [TaskState.Completed]: 0,
    [TaskState.Failed]: 0,
    [TaskState.Cancelled]: 0,
  };
  private totalAdded = 0;
  private totalStarted = 0;
  private totalCompleted = 0;
  private totalFailed = 0;
  private totalCancelled = 0;
  private drainCount = 0;
  private drainedTaskCount = 0;

  constructor(options: SchedulerOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.defaultCascadePolicy = options.defaultCascadePolicy ?? 'block';
    if (options.maxListeners !== undefined) {
      this.emitter.setMaxListeners(options.maxListeners);
    }
    // Ready order: highest priority first; ties broken by earliest scheduled
    // time, then insertion order (FIFO fairness — prevents starvation).
    this.readyHeap = new IndexedBinaryHeap<TaskRecord>((a, b) => {
      if (a.priority !== b.priority) return b.priority - a.priority;
      if (a.scheduledAt !== b.scheduledAt) return a.scheduledAt - b.scheduledAt;
      return a.seq - b.seq;
    });
    // Time order: earliest scheduled time first (drain order is irrelevant
    // beyond correctness; this order makes nextWakeupAt() a single peek).
    this.timeHeap = new IndexedBinaryHeap<TaskRecord>((a, b) => {
      if (a.scheduledAt !== b.scheduledAt) return a.scheduledAt - b.scheduledAt;
      if (a.priority !== b.priority) return b.priority - a.priority;
      return a.seq - b.seq;
    });
  }

  // ---------------------------------------------------------------------------
  // Public API: ingestion
  // ---------------------------------------------------------------------------

  /**
   * Register a task. Dependencies must already exist (strict referential
   * integrity — a dangling dependency is almost always a bug).
   *
   * O(k log n) for k dependencies + O(log n) heap insert.
   * Cycles are impossible here: a brand-new task has no outgoing edges, so
   * new edges into it cannot close a loop (the graph stays a DAG).
   */
  addTask(input: TaskInput): TaskSnapshot {
    const now = this.clock.now();
    const id = this.validateId(input.id);
    if (this.records.has(id)) {
      throw new DuplicateTaskError(id);
    }
    const priority = input.priority ?? 0;
    if (!Number.isFinite(priority)) {
      throw new InvalidTaskError(
        `Task "${id}": priority must be a finite number, got ${String(input.priority)}`,
      );
    }
    const scheduledAt = input.scheduledAt ?? now;
    if (!Number.isFinite(scheduledAt)) {
      throw new InvalidTaskError(
        `Task "${id}": scheduledAt must be a finite number, got ${String(input.scheduledAt)}`,
      );
    }

    // Validate + dedupe dependencies up front; nothing is mutated until the
    // whole input passes validation, so a rejected addTask leaves no trace.
    const dependencies: string[] = [];
    const seen = new Set<string>();
    for (const depId of input.dependencies ?? []) {
      if (typeof depId !== 'string' || depId.length === 0) {
        throw new InvalidTaskError(
          `Task "${id}": dependency ids must be non-empty strings`,
        );
      }
      if (depId === id) {
        throw new DependencyError(id, depId, 'a task cannot depend on itself');
      }
      if (seen.has(depId)) continue; // idempotent: duplicates are ignored
      seen.add(depId);
      const dep = this.records.get(depId);
      if (!dep) {
        throw new TaskNotFoundError(
          `Task "${id}" depends on unknown task "${depId}"`,
        );
      }
      if (isTerminalState(dep.state)) {
        throw new DependencyError(
          id,
          depId,
          `dependency is already ${dep.state}`,
        );
      }
      dependencies.push(depId);
    }

    const record: TaskRecord = {
      id,
      priority,
      scheduledAt,
      seq: this.seqCounter++,
      state: TaskState.Pending,
      remainingDependencies: dependencies.length,
      dependencies,
      dependents: [],
      createdAt: now,
      ...(input.payload !== undefined ? { payload: input.payload } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    };
    this.records.set(id, record);
    this.totalAdded++;
    for (const depId of dependencies) {
      const dep = this.records.get(depId) as TaskRecord;
      dep.dependents.push(id);
    }

    // Count the new record directly: setState() would decrement a counter
    // that was never incremented for this task.
    this.stateCounts[TaskState.Pending]++;
    this.enqueueEvent('task:added', this.snapshot(record));
    if (record.remainingDependencies === 0) {
      this.routeUnblocked(record, now);
    }
    this.flushEvents();
    return this.snapshot(record);
  }

  // ---------------------------------------------------------------------------
  // Public API: reads
  // ---------------------------------------------------------------------------

  getTask(id: string): TaskSnapshot | undefined {
    const record = this.records.get(id);
    return record ? this.snapshot(record) : undefined;
  }

  hasTask(id: string): boolean {
    return this.records.has(id);
  }

  /**
   * The task that would run next, without claiming it. O(log n) worst case
   * (the drain it may trigger is amortised O(1) per task across the
   * scheduler's lifetime); O(1) in the steady state.
   *
   * Returns undefined when nothing is executable *right now* — either the
   * ready heap is empty and all remaining work is scheduled for the future
   * (see nextWakeupAt()) or everything left is blocked on dependencies.
   */
  nextExecutableTask(): TaskSnapshot | undefined {
    this.drain(this.clock.now());
    this.flushEvents();
    const top = this.readyHeap.peek();
    return top ? this.snapshot(top) : undefined;
  }

  /**
   * When the scheduler will next have something executable:
   *  - now, if something is ready this instant;
   *  - the earliest future scheduledAt otherwise;
   *  - undefined if nothing is scheduled at all (remaining tasks, if any,
   *    are blocked on dependencies — completing those unblocks them).
   */
  nextWakeupAt(): number | undefined {
    const now = this.clock.now();
    this.drain(now);
    this.flushEvents();
    if (this.readyHeap.size > 0) return now;
    const next = this.timeHeap.peek();
    return next ? next.scheduledAt : undefined;
  }

  /** All currently executable tasks, in execution order. O(r log r). */
  listExecutableTasks(): TaskSnapshot[] {
    this.drain(this.clock.now());
    this.flushEvents();
    // Pop into a scratch array (yields execution order), then re-push in
    // reverse so the heap invariant is restored. For huge ready sets prefer
    // the O(log n) claimNext() loop.
    const scratch: TaskRecord[] = [];
    while (this.readyHeap.size > 0) {
      const record = this.readyHeap.pop() as TaskRecord;
      scratch.push(record);
    }
    for (let i = scratch.length - 1; i >= 0; i--) {
      this.readyHeap.push(scratch[i] as TaskRecord);
    }
    return scratch.map((record) => this.snapshot(record));
  }

  // ---------------------------------------------------------------------------
  // Public API: dynamic updates
  // ---------------------------------------------------------------------------

  /**
   * Change priority and/or scheduled time of a live task.
   * O(log n) per heap re-sift. Allowed on Pending/Scheduled/Ready/Running
   * tasks (a Running task's new time applies if it is ever re-queued);
   * rejected on terminal tasks.
   */
  updateTask(id: string, patch: TaskPatch): TaskSnapshot {
    const record = this.mustGet(id);
    if (isTerminalState(record.state)) {
      throw new IllegalTransitionError(id, record.state, 'update');
    }
    const now = this.clock.now();

    if (patch.priority !== undefined) {
      if (!Number.isFinite(patch.priority)) {
        throw new InvalidTaskError(
          `Task "${id}": priority must be a finite number`,
        );
      }
      record.priority = patch.priority;
      this.reheapIfQueued(record);
    }

    if (patch.scheduledAt !== undefined) {
      if (!Number.isFinite(patch.scheduledAt)) {
        throw new InvalidTaskError(
          `Task "${id}": scheduledAt must be a finite number`,
        );
      }
      const newTime = patch.scheduledAt;
      const wasReady = record.state === TaskState.Ready;
      record.scheduledAt = newTime;
      if (wasReady && newTime > now) {
        // Pushed into the future: leave the ready heap, join the time heap.
        this.readyHeap.remove(record);
        this.setState(record, TaskState.Scheduled);
        this.timeHeap.push(record);
      } else {
        this.reheapIfQueued(record);
      }
    }

    this.flushEvents();
    return this.snapshot(record);
  }

  /**
   * Add dependencies to an existing task (re-blocks it if needed).
   *
   * This is the only public operation that can introduce a cycle, so it runs
   * a targeted iterative DFS from the task's dependents: if any new
   * dependency is reachable, the mutation is rejected with a CycleError
   * carrying the cycle path. O(V + E) worst case over the reachable
   * subgraph, typically O(fan-out) in practice.
   */
  addDependencies(id: string, dependencyIds: readonly string[]): TaskSnapshot {
    const record = this.mustGet(id);
    if (
      record.state === TaskState.Running ||
      isTerminalState(record.state)
    ) {
      throw new IllegalTransitionError(id, record.state, 'add dependencies to');
    }
    if (dependencyIds.length === 0) {
      throw new InvalidTaskError(`Task "${id}": dependencyIds must not be empty`);
    }

    // Phase 1 — validate everything; mutate nothing.
    const fresh: string[] = [];
    for (const depId of dependencyIds) {
      if (typeof depId !== 'string' || depId.length === 0) {
        throw new InvalidTaskError(
          `Task "${id}": dependency ids must be non-empty strings`,
        );
      }
      if (depId === id) {
        throw new DependencyError(id, depId, 'a task cannot depend on itself');
      }
      if (record.dependencies.includes(depId)) continue; // idempotent
      const dep = this.records.get(depId);
      if (!dep) {
        throw new TaskNotFoundError(
          `Task "${id}" would depend on unknown task "${depId}"`,
        );
      }
      if (isTerminalState(dep.state)) {
        throw new DependencyError(
          id,
          depId,
          `dependency is already ${dep.state}`,
        );
      }
      fresh.push(depId);
    }
    if (fresh.length === 0) {
      this.flushEvents();
      return this.snapshot(record);
    }

    // Phase 2 — cycle check: does the task already (transitively) depend on
    // any of the new deps? Equivalently: is any new dep reachable from this
    // task by following `dependents` edges?
    const targets = new Set(fresh);
    const cycle = this.findPathToTargets(record, targets);
    if (cycle) {
      throw new CycleError(cycle);
    }

    // Phase 3 — commit.
    const wasQueued =
      record.state === TaskState.Ready || record.state === TaskState.Scheduled;
    for (const depId of fresh) {
      record.dependencies.push(depId);
      (this.records.get(depId) as TaskRecord).dependents.push(id);
      record.remainingDependencies++;
    }
    if (wasQueued) {
      if (record.state === TaskState.Ready) this.readyHeap.remove(record);
      else this.timeHeap.remove(record);
      this.setState(record, TaskState.Pending);
    }
    this.flushEvents();
    return this.snapshot(record);
  }

  /**
   * Remove one dependency from a blocked task. When the last outstanding
   * dependency is removed the task is routed normally (ready or scheduled).
   * O(k) for the edge removal + O(log n) routing.
   */
  removeDependency(id: string, dependencyId: string): TaskSnapshot {
    const record = this.mustGet(id);
    if (isTerminalState(record.state)) {
      throw new IllegalTransitionError(id, record.state, 'remove dependency from');
    }
    if (record.state !== TaskState.Pending) {
      throw new IllegalTransitionError(
        id,
        record.state,
        'remove dependency from (task is not blocked)',
      );
    }
    const idx = record.dependencies.indexOf(dependencyId);
    if (idx === -1) {
      throw new DependencyError(
        id,
        dependencyId,
        'task does not currently depend on it',
      );
    }
    record.dependencies.splice(idx, 1);
    const dep = this.records.get(dependencyId);
    if (dep) {
      const dIdx = dep.dependents.indexOf(id);
      if (dIdx !== -1) dep.dependents.splice(dIdx, 1);
    }
    record.remainingDependencies--;
    if (record.remainingDependencies === 0) {
      this.routeUnblocked(record, this.clock.now());
    }
    this.flushEvents();
    return this.snapshot(record);
  }

  // ---------------------------------------------------------------------------
  // Public API: lifecycle
  // ---------------------------------------------------------------------------

  /** Claim a specific ready task for execution. O(log n). */
  startTask(id: string): TaskSnapshot {
    const record = this.mustGet(id);
    if (record.state !== TaskState.Ready) {
      throw new IllegalTransitionError(id, record.state, 'start');
    }
    this.readyHeap.remove(record);
    this.markRunning(record);
    this.flushEvents();
    return this.snapshot(record);
  }

  /**
   * Claim the next executable task (highest priority among those due).
   * O(log n). Returns undefined when nothing is executable right now.
   */
  claimNext(): TaskSnapshot | undefined {
    const now = this.clock.now();
    this.drain(now);
    const record = this.readyHeap.pop();
    if (!record) {
      this.flushEvents();
      return undefined;
    }
    this.markRunning(record);
    this.flushEvents();
    return this.snapshot(record);
  }

  /**
   * Complete a task. Legal from Ready, Scheduled or Running (completing a
   * not-yet-started task is an explicit "resolve without executing" — useful
   * for manual interventions and idempotent producers). Pending tasks must
   * have their dependencies satisfied first; terminal tasks are rejected.
   *
   * Completing a task decrements the remaining-dependency counter of every
   * dependent and routes those that hit zero. O(d log n) for d dependents.
   */
  completeTask(id: string): void {
    const record = this.mustGet(id);
    if (isTerminalState(record.state)) {
      throw new IllegalTransitionError(id, record.state, 'complete');
    }
    if (record.state === TaskState.Pending) {
      throw new IllegalTransitionError(
        id,
        record.state,
        'complete (dependencies are unmet)',
      );
    }
    const now = this.clock.now();
    this.dequeIfQueued(record);
    this.setState(record, TaskState.Completed);
    record.finishedAt = now;
    this.totalCompleted++;
    this.enqueueEvent('task:completed', this.snapshot(record));
    this.releaseDependents(record, now);
    this.flushEvents();
  }

  /**
   * Fail a task. Depends on `cascade` (parameter or instance default):
   *  - 'block':   dependents stay Pending forever (their prerequisite will
   *               never complete — this is the honest state).
   *  - 'cascade': every transitive dependent is also marked Failed
   *               (iterative BFS — no recursion, safe at 1M scale).
   */
  failTask(id: string, options?: { cascade?: CascadePolicy }): void {
    this.terminate(id, TaskState.Failed, options);
  }

  /** Cancel a task; cascade semantics mirror failTask(). */
  cancelTask(id: string, options?: { cascade?: CascadePolicy }): void {
    this.terminate(id, TaskState.Cancelled, options);
  }

  // ---------------------------------------------------------------------------
  // Public API: diagnostics
  // ---------------------------------------------------------------------------

  /**
   * Whole-graph cycle scan (iterative DFS). Returns one cycle as a path with
   * first === last, or undefined when the graph is a DAG. O(V + E).
   *
   * The scheduler maintains the DAG invariant internally, so this is for
   * operational diagnostics (e.g. after loading state from an external
   * source) rather than routine use.
   */
  findCycle(): string[] | undefined {
    return findCycleInGraph({
      nodeIds: () => this.records.keys(),
      successorsOf: (id) => this.records.get(id)?.dependents ?? [],
    });
  }

  /**
   * Full validation pass: cycle check plus Kahn's algorithm to identify
   * tasks that can never run because they sit in/downstream of a cycle.
   * O(V + E). Use for startup checks or after bulk imports.
   */
  validate(): {
    valid: boolean;
    cycle?: readonly string[];
    unreachableTasks?: readonly string[];
  } {
    const cycle = this.findCycle();
    if (cycle) {
      return { valid: false, cycle, unreachableTasks: this.stuckTasks() };
    }
    return { valid: true };
  }

  /** Tasks that can never become executable (in/downstream of a cycle). */
  stuckTasks(): readonly string[] {
    return nodesInOrDownstreamOfCycles({
      nodeIds: () => this.records.keys(),
      successorsOf: (id) => this.records.get(id)?.dependents ?? [],
    });
  }

  getStats(): SchedulerStats {
    return {
      total: this.records.size,
      byState: { ...this.stateCounts },
      readyHeapSize: this.readyHeap.size,
      timeHeapSize: this.timeHeap.size,
      totalAdded: this.totalAdded,
      totalStarted: this.totalStarted,
      totalCompleted: this.totalCompleted,
      totalFailed: this.totalFailed,
      totalCancelled: this.totalCancelled,
      drainCount: this.drainCount,
      drainedTaskCount: this.drainedTaskCount,
    };
  }

  /** Total registered tasks (including terminal ones). O(1). */
  get size(): number {
    return this.records.size;
  }

  /** The scheduler's current view of time (from the injected clock). O(1).
   *  Useful for computing sleep/until-next-wakeup deltas externally. */
  get now(): number {
    return this.clock.now();
  }

  get readyCount(): number {
    return this.stateCounts[TaskState.Ready];
  }

  get pendingCount(): number {
    return this.stateCounts[TaskState.Pending];
  }

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------

  on<K extends EventName>(
    event: K,
    listener: (payload: SchedulerEventMap[K]) => void,
  ): this {
    this.emitter.on(event, listener);
    return this;
  }

  off<K extends EventName>(
    event: K,
    listener: (payload: SchedulerEventMap[K]) => void,
  ): this {
    this.emitter.off(event, listener);
    return this;
  }

  once<K extends EventName>(
    event: K,
    listener: (payload: SchedulerEventMap[K]) => void,
  ): this {
    this.emitter.once(event, listener);
    return this;
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private mustGet(id: string): TaskRecord {
    const record = this.records.get(id);
    if (!record) throw new TaskNotFoundError(id);
    return record;
  }

  private validateId(id: string): string {
    if (typeof id !== 'string' || id.length === 0) {
      throw new InvalidTaskError('Task id must be a non-empty string');
    }
    return id;
  }

  private setState(record: TaskRecord, next: TaskStateType): void {
    this.stateCounts[record.state]--;
    record.state = next;
    this.stateCounts[next]++;
  }

  private markRunning(record: TaskRecord): void {
    this.setState(record, TaskState.Running);
    record.startedAt = this.clock.now();
    this.totalStarted++;
    this.enqueueEvent('task:started', this.snapshot(record));
  }

  /** Remove from whichever heap the task currently occupies, if any. */
  private dequeIfQueued(record: TaskRecord): void {
    if (record.state === TaskState.Ready) this.readyHeap.remove(record);
    else if (record.state === TaskState.Scheduled) this.timeHeap.remove(record);
  }

  /** Re-sift a task in whatever heap contains it (after a key mutation). */
  private reheapIfQueued(record: TaskRecord): void {
    if (record.state === TaskState.Ready) this.readyHeap.update(record);
    else if (record.state === TaskState.Scheduled) this.timeHeap.update(record);
  }

  /**
   * Move a just-unblocked task into the right heap based on its time.
   * Called on add (no deps), on dependency completion, and on
   * removeDependency hitting zero.
   */
  private routeUnblocked(record: TaskRecord, now: number): void {
    if (record.scheduledAt <= now) {
      this.setState(record, TaskState.Ready);
      this.readyHeap.push(record);
      this.enqueueEvent('task:ready', this.snapshot(record));
    } else {
      this.setState(record, TaskState.Scheduled);
      this.timeHeap.push(record);
    }
  }

  /**
   * Drain pass: move every timeHeap task whose scheduledAt <= `now` into
   * readyHeap. Each task is moved at most once in its lifetime, so the total
   * cost across all drains is O(n log n); any individual call is amortised
   * O(log n) per task it moves.
   */
  private drain(now: number): void {
    let moved = 0;
    for (;;) {
      const next = this.timeHeap.peek();
      if (!next || next.scheduledAt > now) break;
      this.timeHeap.pop();
      this.setState(next, TaskState.Ready);
      this.readyHeap.push(next);
      this.enqueueEvent('task:ready', this.snapshot(next));
      moved++;
    }
    if (moved > 0) {
      this.drainCount++;
      this.drainedTaskCount += moved;
      this.enqueueEvent('scheduler:drained', { moved, at: now });
    }
  }

  /** After a task completes, release its dependents. O(d log n), d = dependents. */
  private releaseDependents(record: TaskRecord, now: number): void {
    for (const depId of record.dependents) {
      const dependent = this.records.get(depId);
      if (!dependent || isTerminalState(dependent.state)) continue;
      dependent.remainingDependencies--;
      if (dependent.remainingDependencies === 0) {
        this.routeUnblocked(dependent, now);
      }
    }
  }

  /** Shared implementation of failTask/cancelTask, including cascade BFS. */
  private terminate(
    id: string,
    terminal: typeof TaskState.Failed | typeof TaskState.Cancelled,
    options?: { cascade?: CascadePolicy },
  ): void {
    const record = this.mustGet(id);
    if (isTerminalState(record.state)) {
      throw new IllegalTransitionError(id, record.state, terminal);
    }
    const now = this.clock.now();
    this.dequeIfQueued(record);
    this.setState(record, terminal);
    record.finishedAt = now;
    if (terminal === TaskState.Failed) this.totalFailed++;
    else this.totalCancelled++;
    this.enqueueEvent(
      terminal === TaskState.Failed ? 'task:failed' : 'task:cancelled',
      this.snapshot(record),
    );

    const policy = options?.cascade ?? this.defaultCascadePolicy;
    if (policy === 'cascade') {
      // Iterative BFS over transitive dependents. Explicit queue — a
      // recursive walk would overflow the stack on deep pipeline chains.
      // NB: no array spread here; a hub task can have 100k+ dependents and
      // push(...arr) would blow the argument-count limit.
      const queue: string[] = [];
      for (const depId of record.dependents) queue.push(depId);
      let head = 0;
      while (head < queue.length) {
        const depId = queue[head++] as string;
        const dependent = this.records.get(depId);
        if (!dependent || isTerminalState(dependent.state)) continue;
        this.dequeIfQueued(dependent);
        this.setState(dependent, terminal);
        dependent.finishedAt = now;
        if (terminal === TaskState.Failed) this.totalFailed++;
        else this.totalCancelled++;
        this.enqueueEvent(
          terminal === TaskState.Failed ? 'task:failed' : 'task:cancelled',
          this.snapshot(dependent),
        );
        for (const nextDepId of dependent.dependents) queue.push(nextDepId);
      }
    }
    this.flushEvents();
  }

  /**
   * Targeted cycle probe for addDependencies: iterative DFS from `start`
   * over `dependents` edges, stopping at the first reachable member of
   * `targets`. Returns the cycle path [start, ..., target, start] or
   * undefined. O(V + E) over the reachable subgraph.
   */
  private findPathToTargets(
    start: TaskRecord,
    targets: ReadonlySet<string>,
  ): string[] | undefined {
    if (targets.has(start.id)) return [start.id, start.id];
    // 3-colour iterative DFS. GRAY = on the current stack, BLACK = done,
    // undefined = unvisited. (A separate WHITE state is unnecessary here:
    // nodes go straight from unvisited to on-stack.)
    const GRAY = 1;
    const BLACK = 2;
    const color = new Map<string, number>();
    const path: string[] = [start.id];
    color.set(start.id, GRAY);
    const stack: { id: string; next: number; succs: readonly string[] }[] = [
      { id: start.id, next: 0, succs: start.dependents },
    ];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1] as {
        id: string;
        next: number;
        succs: readonly string[];
      };
      if (frame.next >= frame.succs.length) {
        color.set(frame.id, BLACK);
        path.pop();
        stack.pop();
        continue;
      }
      const succ = frame.succs[frame.next++] as string;
      if (targets.has(succ)) {
        // start ⇝ succ exists; the proposed edge succ -> start closes a loop.
        return [...path, succ, start.id];
      }
      const succColor = color.get(succ);
      if (succColor === undefined) {
        color.set(succ, GRAY);
        path.push(succ);
        stack.push({
          id: succ,
          next: 0,
          succs: this.records.get(succ)?.dependents ?? [],
        });
      } else if (succColor === GRAY) {
        // Should be unreachable (graph is a DAG invariant) — defensive.
        const cycleStart = path.indexOf(succ);
        return path.slice(cycleStart >= 0 ? cycleStart : 0).concat(succ);
      }
      // BLACK: already-explored branch, cannot contain a target twice.
    }
    return undefined;
  }

  private snapshot(record: TaskRecord): TaskSnapshot {
    return {
      id: record.id,
      priority: record.priority,
      scheduledAt: record.scheduledAt,
      state: record.state,
      dependencies: [...record.dependencies],
      remainingDependencies: record.remainingDependencies,
      createdAt: record.createdAt,
      ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
      ...(record.finishedAt !== undefined ? { finishedAt: record.finishedAt } : {}),
      ...(record.payload !== undefined ? { payload: record.payload } : {}),
      ...(record.metadata !== undefined ? { metadata: record.metadata } : {}),
    };
  }

  private enqueueEvent(name: EventName, payload: unknown): void {
    this.pendingEvents.push({ name, payload });
  }

  /**
   * Flush buffered events. Called only after all mutations of the current
   * public operation have committed, so listeners always observe a
   * consistent state and may safely re-enter the scheduler.
   */
  private flushEvents(): void {
    while (this.pendingEvents.length > 0) {
      const { name, payload } = this.pendingEvents.shift() as {
        name: EventName;
        payload: unknown;
      };
      this.emitter.emit(name, payload);
    }
  }
}