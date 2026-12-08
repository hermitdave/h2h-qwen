/**
 * Public types for the task scheduler.
 */
/** Task lifecycle states. String-literal union (not a TS enum) so the code
 *  stays erasable-syntax-only and runs under native type stripping. */
export const TaskState = {
    /** Blocked: at least one dependency has not completed. Not in any heap. */
    Pending: 'pending',
    /** Unblocked but scheduledAt is in the future. Sits in the time heap. */
    Scheduled: 'scheduled',
    /** Unblocked and scheduledAt <= now. Sits in the priority heap; executable. */
    Ready: 'ready',
    /** Claimed for execution (startTask / claimNext). */
    Running: 'running',
    /** Terminal: completed successfully. */
    Completed: 'completed',
    /** Terminal: failed (failTask). */
    Failed: 'failed',
    /** Terminal: cancelled (cancelTask). */
    Cancelled: 'cancelled',
};
export const TERMINAL_STATES = [
    TaskState.Completed,
    TaskState.Failed,
    TaskState.Cancelled,
];
export function isTerminalState(state) {
    return (state === TaskState.Completed ||
        state === TaskState.Failed ||
        state === TaskState.Cancelled);
}
//# sourceMappingURL=types.js.map