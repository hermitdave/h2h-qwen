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
export type TaskHandler = (task: TaskSnapshot, ctx: RunContext) => void | Promise<void>;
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
export declare class TaskRunner {
    private readonly scheduler;
    private readonly handler;
    private readonly onHandlerError?;
    private readonly onStateError?;
    private readonly keepProcessAlive;
    private readonly concurrency;
    private inFlight;
    private started;
    private stopping;
    private readonly controllers;
    /** Resolvers waiting for in-flight count to reach zero (see stop()). */
    private drainWaiters;
    private timer;
    constructor(scheduler: TaskScheduler, options: RunnerOptions);
    /** Number of handlers currently executing. */
    get activeCount(): number;
    get isRunning(): boolean;
    start(): void;
    /**
     * Stop the runner. Graceful by default: stops claiming new work and
     * resolves once in-flight handlers settle. With { abortInFlight: true },
     * in-flight handlers receive an aborted signal (cooperative cancellation —
     * handlers must check `ctx.signal`).
     */
    stop(options?: {
        abortInFlight?: boolean;
    }): Promise<void>;
    private readonly onSchedulerEvent;
    /** Claim and dispatch work while below the concurrency cap. */
    private pump;
    private trackTimer;
    private clearTimer;
    private run;
    /** Report a result back to the scheduler without ever crashing the loop. */
    private reportSafe;
}
//# sourceMappingURL=runner.d.ts.map