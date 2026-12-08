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
export class TaskRunner {
    scheduler;
    handler;
    onHandlerError;
    onStateError;
    keepProcessAlive;
    concurrency;
    inFlight = 0;
    started = false;
    stopping = false;
    controllers = new Set();
    /** Resolvers waiting for in-flight count to reach zero (see stop()). */
    drainWaiters = [];
    timer;
    constructor(scheduler, options) {
        const concurrency = options.concurrency ?? 4;
        if (!Number.isInteger(concurrency) ||
            concurrency < 1 ||
            !Number.isSafeInteger(concurrency)) {
            throw new RangeError(`TaskRunner: concurrency must be a safe integer >= 1, got ${String(concurrency)}`);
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
    get activeCount() {
        return this.inFlight;
    }
    get isRunning() {
        return this.started && !this.stopping;
    }
    start() {
        if (this.started) {
            throw new Error('TaskRunner: already started');
        }
        this.started = true;
        this.stopping = false;
        for (const event of Object.keys(PUMP_EVENTS)) {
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
    async stop(options) {
        if (!this.started)
            return;
        this.stopping = true;
        this.clearTimer();
        if (options?.abortInFlight) {
            for (const controller of this.controllers)
                controller.abort();
        }
        for (const event of Object.keys(PUMP_EVENTS)) {
            this.scheduler.off(event, this.onSchedulerEvent);
        }
        // Wait for in-flight handlers to settle. No promise set is retained:
        // waiters are resolved when the in-flight counter hits zero, so memory
        // stays O(1) regardless of how many tasks the runner processes.
        while (this.inFlight > 0) {
            await new Promise((resolve) => this.drainWaiters.push(resolve));
        }
        this.started = false;
    }
    onSchedulerEvent = () => {
        this.pump();
    };
    /** Claim and dispatch work while below the concurrency cap. */
    pump() {
        if (!this.started || this.stopping)
            return;
        this.clearTimer();
        while (!this.stopping && this.inFlight < this.concurrency) {
            const task = this.scheduler.claimNext();
            if (!task)
                break;
            void this.run(task);
        }
        if (this.stopping || this.inFlight >= this.concurrency)
            return;
        // Idle with spare capacity: sleep until the next scheduled task is due.
        const wakeupAt = this.scheduler.nextWakeupAt();
        if (wakeupAt === undefined)
            return; // nothing scheduled; event-driven only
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
    trackTimer(t) {
        this.timer = t;
        if (!this.keepProcessAlive)
            t.unref?.();
    }
    clearTimer() {
        if (this.timer !== undefined) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
    }
    async run(task) {
        this.inFlight++;
        const controller = new AbortController();
        this.controllers.add(controller);
        try {
            try {
                await this.handler(task, { signal: controller.signal });
            }
            catch (error) {
                this.onHandlerError?.(error, task);
                this.reportSafe(() => this.scheduler.failTask(task.id), task);
                return;
            }
            this.reportSafe(() => this.scheduler.completeTask(task.id), task);
        }
        finally {
            this.controllers.delete(controller);
            this.inFlight--;
            if (this.inFlight === 0 && this.drainWaiters.length > 0) {
                const waiters = this.drainWaiters;
                this.drainWaiters = [];
                for (const resolve of waiters)
                    resolve();
            }
            this.pump();
        }
    }
    /** Report a result back to the scheduler without ever crashing the loop. */
    reportSafe(report, task) {
        try {
            report();
        }
        catch (error) {
            this.onStateError?.(error, task);
        }
    }
}
const PUMP_EVENTS = {
    'task:added': 0,
    'task:ready': 0,
    'task:completed': 0,
    'task:failed': 0,
    'task:cancelled': 0,
};
//# sourceMappingURL=runner.js.map