import { DelayedError, type Job } from 'bullmq';
import { setTimeout as pause } from 'node:timers/promises';

type LookupJob = Pick<Job, 'timestamp' | 'token' | 'attemptsStarted' | 'moveToDelayed'>;
type Source = { stored: true } | { stored: false; remainingMs: () => Promise<number> };

const RETRY_RESERVE_MS = 120_000;
const MAX_BUFFER_AGE_MS = 25 * 60_000;

// Only a connection failure before any side effects is eligible. This cap
// applies to work already on disk as well as uploads still in Redis.
export async function deferArtifactLookup(job: LookupJob, source: Source): Promise<void> {
    const started = Date.now();
    const age = started - job.timestamp;
    if (!job.token || !Number.isFinite(age) || age < 0
        || !Number.isSafeInteger(job.attemptsStarted) || job.attemptsStarted < 1 || job.attemptsStarted > 72) return;

    let deadline = Infinity;
    if (source.stored) {
        // Hold this worker slot briefly. Otherwise a fast connection refusal
        // can sweep a large backlog into the delayed set in seconds.
        await pause(1_000);
    } else {
        if (age >= MAX_BUFFER_AGE_MS) return;
        const ttl = await source.remainingMs();
        if (!Number.isFinite(ttl)) return;
        // Leave the last two minutes for normal retries. Never extend expiry.
        deadline = Math.min(started + ttl - RETRY_RESERVE_MS, job.timestamp + MAX_BUFFER_AGE_MS);
    }
    const cap = Math.min(30_000, 2_000 * 2 ** Math.min(4, job.attemptsStarted - 1));
    const retryAt = Date.now() + Math.floor(cap * (0.8 + Math.random() * 0.2));
    if (retryAt >= deadline) return;

    // This operation checks lock ownership. Only signal after it succeeds.
    await job.moveToDelayed(retryAt, job.token);
    throw new DelayedError();
}
