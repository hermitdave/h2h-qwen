/**
 * TaskRunner — optional async execution engine on top of TaskScheduler.
 *
 * The scheduler is pure data-structure logic (decide *what* runs next); the
 * runner is the policy layer that actually *executes* handlers with a
 * bounded concurrency, reports success/failure back into the scheduler
 * (triggering dependency cascades), and sleeps efficiently until the next
 * scheduled task is due.
 *
 * Design notes:
 *  - Event-driven pump: claims work on start, on every completion/failure/
 *    cancellation, and whenever a task becomes ready or is added. No busy
 *    polling.
 *  - When idle with future work pending, it computes `nextWakeupAt()` and
 *    sets a single timer — O(1) idle cost regardless of heap size.
 *  - Timers are unref'd by default so the runner never artificially keeps a
 *    Node process alive (set `keepProcessAlive: true` to opt out).
 *  - Handler errors fail the task in the scheduler (cascade policy applies);
 *    state conflicts when reporting back (e.g. the task was cancelled
 *    mid-flight) are routed to `onStateError`, never crash the loop.
 *  - stop() is graceful by default: no new claims, in-flight handlers are
 *    awaited. Pass { abortInFlight: true } to signal handlers to abort.
 */

import type { TaskScheduler } from './scheduler.ts';
import type { TaskSnapshot } from './types.ts';

export interface RunContext {
  /** Aborted when the runner is stopped with { abortInFlight: true }. */
  readonly signal: AbortSignal;
}

export type TaskHandler = (
  task: TaskSnapshot,
  ctx: RunContext,
) => void | Promise<void>;

export interface RunnerOptions {
  /** Max concurrently executing handlers. Default 4. Must be >= 1. */
  concurrency?: number;
  /** Executes one claimed task. Throwing (or rejecting) fails the task. */
  handler: TaskHandler;
  /** Called when a handler throws/rejects. */
  onHandlerError?: (error: unknown, task: TaskSnapshot) => void;
  /** Called when reporting a result back hits an illegal state (e.g. the
   *  task was cancelled while its handler was in flight). */
  onStateError?: (error: unknown, task: TaskSnapshot) => void;
  /** Keep the Node event loop alive while running. Default false. */
  keepProcessAlive?: boolean;
}

interface RunnerEventName {
  'task:added': 0;
  'task:ready': 0;
  'task:completed': 0;
  'task:failed': 0;
  'task:cancelled': 0;
}

export class TaskRunner {
  private readonly scheduler: TaskScheduler;
  private readonly handler: TaskHandler;
  private readonly onHandlerError?: (error: unknown, task: TaskSnapshot) => void;
  private readonly onStateError?: (error: unknown, task: TaskSnapshot) => void;
  private readonly keepProcessAlive: boolean;
  private readonly concurrency: number;

  private inFlight = 0;
  private started = false;
  private stopping = false;
  private readonly controllers = new Set<AbortController>();
  /** Resolvers waiting for in-flight count to reach zero (see stop()). */
  private drainWaiters: (() => void)[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(scheduler: TaskScheduler, options: RunnerOptions) {
    const concurrency = options.concurrency ?? 4;
    if (
      !Number.isInteger(concurrency) ||
      concurrency < 1 ||
      !Number.isSafeInteger(concurrency)
    ) {
      throw new RangeError(
        `TaskRunner: concurrency must be a safe integer >= 1, got ${String(concurrency)}`,
      );
    }
    if (typeof options.handler !== 'function') {
      throw new TypeError('TaskRunner: handler must be a function');
    }
    this.scheduler = scheduler;
    this.handler = options.handler;
    this.onHandlerError = options.onHandlerError;
    this.onStateError = options.onStateError;
    this.keepProcessAlive = options.keepProcessAlive ?? false;
    this.concurrency = concurrency;
  }

  /** Number of handlers currently executing. */
  get activeCount(): number {
    return this.inFlight;
  }

  get isRunning(): boolean {
    return this.started && !this.stopping;
  }

  start(): void {
    if (this.started) {
      throw new Error('TaskRunner: already started');
    }
    this.started = true;
    this.stopping = false;
    for (const event of Object.keys(PUMP_EVENTS) as (keyof RunnerEventName)[]) {
      this.scheduler.on(event, this.onSchedulerEvent);
    }
    this.pump();
  }

  /**
   * Stop the runner. Graceful by default: stops claiming new work and
   * resolves once in-flight handlers settle. With { abortInFlight: true },
   * in-flight handlers receive an aborted signal (cooperative cancellation —
   * handlers must check `ctx.signal`).
   */
  async stop(options?: { abortInFlight?: boolean }): Promise<void> {
    if (!this.started) return;
    this.stopping = true;
    this.clearTimer();
    if (options?.abortInFlight) {
      for (const controller of this.controllers) controller.abort();
    }
    for (const event of Object.keys(PUMP_EVENTS) as (keyof RunnerEventName)[]) {
      this.scheduler.off(event, this.onSchedulerEvent);
    }
    // Wait for in-flight handlers to settle. No promise set is retained:
    // waiters are resolved when the in-flight counter hits zero, so memory
    // stays O(1) regardless of how many tasks the runner processes.
    while (this.inFlight > 0) {
      await new Promise<void>((resolve) => this.drainWaiters.push(resolve));
    }
    this.started = false;
  }

  private readonly onSchedulerEvent = (): void => {
    this.pump();
  };

  /** Claim and dispatch work while below the concurrency cap. */
  private pump(): void {
    if (!this.started || this.stopping) return;
    this.clearTimer();
    while (!this.stopping && this.inFlight < this.concurrency) {
      const task = this.scheduler.claimNext();
      if (!task) break;
      void this.run(task);
    }
    if (this.stopping || this.inFlight >= this.concurrency) return;
    // Idle with spare capacity: sleep until the next scheduled task is due.
    const wakeupAt = this.scheduler.nextWakeupAt();
    if (wakeupAt === undefined) return; // nothing scheduled; event-driven only
    const delay = Math.max(0, wakeupAt - this.scheduler.now);
    if (delay === 0) {
      // Clock skew or a task due exactly now: yield, then re-pump.
      const t = setTimeout(this.onSchedulerEvent, 0);
      this.trackTimer(t);
      return;
    }
    const t = setTimeout(this.onSchedulerEvent, delay);
    this.trackTimer(t);
  }

  private trackTimer(t: ReturnType<typeof setTimeout>): void {
    this.timer = t;
    if (!this.keepProcessAlive) t.unref?.();
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private async run(task: TaskSnapshot): Promise<void> {
    this.inFlight++;
    const controller = new AbortController();
    this.controllers.add(controller);
    try {
      try {
        await this.handler(task, { signal: controller.signal });
      } catch (error) {
        this.onHandlerError?.(error, task);
        this.reportSafe(() => this.scheduler.failTask(task.id), task);
        return;
      }
      this.reportSafe(() => this.scheduler.completeTask(task.id), task);
    } finally {
      this.controllers.delete(controller);
      this.inFlight--;
      if (this.inFlight === 0 && this.drainWaiters.length > 0) {
        const waiters = this.drainWaiters;
        this.drainWaiters = [];
        for (const resolve of waiters) resolve();
      }
      this.pump();
    }
  }

  /** Report a result back to the scheduler without ever crashing the loop. */
  private reportSafe(report: () => void, task: TaskSnapshot): void {
    try {
      report();
    } catch (error) {
      this.onStateError?.(error, task);
    }
  }
}

const PUMP_EVENTS: RunnerEventName = {
  'task:added': 0,
  'task:ready': 0,
  'task:completed': 0,
  'task:failed': 0,
  'task:cancelled': 0,
};