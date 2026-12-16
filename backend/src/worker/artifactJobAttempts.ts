import type { Job } from 'bullmq';

/**
 * BullMQ increments attemptsMade before the worker emits 'failed', including
 * on attempts that will retry. Respect the options on a previously queued job.
 */
export function artifactAttemptsExhausted(
    job: Pick<Job, 'attemptsMade' | 'opts'>,
    fallbackAttempts: number,
): boolean {
    const attempts = job.opts?.attempts ?? fallbackAttempts;
    return job.attemptsMade >= Math.max(1, attempts);
}
