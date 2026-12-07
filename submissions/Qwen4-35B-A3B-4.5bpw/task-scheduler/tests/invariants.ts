import type { FakeClock } from './helpers.js';

/**
 * Deep invariant audit used across test files. Complements the scheduler's
 * own `validate()` (structural) with semantic checks that require a settled
 * clock: every live task's structure membership matches its eligibility, and
 * the ready heap's top is a true member of the ready set.
 */
export function auditSemanticInvariants(
  scheduler: {
    refresh(now?: number): void;
    validate(): void;
    listTasks(): Array<{
      id: string;
      priority: number;
      runAt: number;
      dependencies: string[];
      state: string;
    }>;
    peekTask(): { id: string } | null;
    stats(): {
      liveTasks: number;
      pending: number;
      ready: number;
      running: number;
      blocked: number;
      scheduledForFuture: number;
    };
  },
  clock: FakeClock,
): void {
  scheduler.refresh(clock.now());
  scheduler.validate();
  const tasks = scheduler.listTasks();
  const stats = scheduler.stats();
  const live = tasks.filter((t) => t.state !== 'running');
  const ready = live.filter((t) => t.state === 'ready');
  const pending = live.filter((t) => t.state === 'pending');
  const running = tasks.filter((t) => t.state === 'running');

  if (stats.liveTasks !== tasks.length) throw new Error('stats.liveTasks mismatch');
  if (stats.ready !== ready.length) throw new Error('stats.ready mismatch');
  if (stats.pending !== pending.length) throw new Error('stats.pending mismatch');
  if (stats.running !== running.length) throw new Error('stats.running mismatch');
  if (stats.blocked + stats.scheduledForFuture !== stats.pending) {
    throw new Error('blocked + scheduledForFuture !== pending');
  }

  // Semantic eligibility: ready ⇔ deps resolved && runAt <= now.
  for (const t of ready) {
    if (t.dependencies.length !== 0) {
      throw new Error(`ready task ${t.id} still has unresolved dependencies`);
    }
    if (t.runAt > clock.now()) {
      throw new Error(`ready task ${t.id} has runAt in the future`);
    }
  }
  for (const t of pending) {
    const timeEligible = t.runAt <= clock.now();
    const depsResolved = t.dependencies.length === 0;
    if (timeEligible && depsResolved) {
      throw new Error(`pending task ${t.id} is eligible but not ready`);
    }
  }

  // peekTask must agree with the ready heap top.
  const peek = scheduler.peekTask();
  if (ready.length > 0) {
    if (peek === null) throw new Error('peekTask null despite ready tasks');
    // The peeked task must be a member of the ready set (best-first choice
    // among them — exact ordering is covered by dedicated tests).
    if (!ready.some((t) => t.id === peek.id)) {
      throw new Error(`peekTask returned ${peek.id}, not a ready task`);
    }
  } else if (peek !== null) {
    throw new Error('peekTask returned a task despite none ready');
  }
}
