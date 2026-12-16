import { DelayedError } from 'bullmq';
import { deleteArtifactBuffer, getArtifactBuffer, getArtifactBufferTtlMs } from '../db/redis.js';
import { uploadBytesToS3ForArtifact } from '../db/s3.js';
import { logger } from '../logger.js';
import {
    markArtifactBufferLost,
    markArtifactUploadStored,
} from './ingestArtifactLifecycle.js';
import type { ArtifactFlushJobData, Job } from './artifactBullQueue.js';

type FlushJob = Pick<Job<ArtifactFlushJobData>, 'data' | 'timestamp' | 'token' | 'attemptsStarted' | 'moveToDelayed'>;

// A database outage can exhaust eight retries in about a minute. Only
// defer an attempt that stopped before the PUT. Leave the last two minutes
// for the queue's ordinary retries and never extend the upload's expiry.
const RETRY_RESERVE_MS = 120_000;
const MAX_DEFER_AGE_MS = 25 * 60_000;

async function deferLookup(job: FlushJob): Promise<void> {
    const started = Date.now();
    const age = started - job.timestamp;
    if (!job.token || !Number.isFinite(age) || age < 0 || age >= MAX_DEFER_AGE_MS
        || !Number.isSafeInteger(job.attemptsStarted) || job.attemptsStarted < 1 || job.attemptsStarted > 72) return;

    const ttl = await getArtifactBufferTtlMs(job.data.artifactId);
    const now = Date.now();
    const cap = Math.min(30_000, 2_000 * 2 ** Math.min(4, job.attemptsStarted - 1));
    const retryAt = now + Math.floor(cap * (0.8 + Math.random() * 0.2));
    if (!Number.isFinite(ttl) || retryAt + RETRY_RESERVE_MS >= started + ttl
        || retryAt > job.timestamp + MAX_DEFER_AGE_MS) return;

    // BullMQ checks lock ownership and moves this same job atomically.
    // Only signal a delay after that succeeds. A lock error must propagate.
    await job.moveToDelayed(retryAt, job.token);
    throw new DelayedError();
}

export async function processArtifactFlushJobFromBullMQ(
    job: FlushJob,
): Promise<void> {
    const { artifactId } = job.data;
    if (!artifactId) {
        throw new Error('Artifact flush job missing artifactId');
    }

    const buf = await getArtifactBuffer(artifactId);
    if (!buf) {
        await markArtifactBufferLost({
            artifactId,
            reason: 'redis_buffer_missing',
            errorMsg: 'Buffered artifact payload missing or expired before S3 flush',
        });
        return;
    }

    const uploadResult = await uploadBytesToS3ForArtifact(artifactId, buf);
    if (uploadResult.stale) return;
    if (!uploadResult.success) {
        if (uploadResult.lookupUnavailable) await deferLookup(job);
        throw new Error(uploadResult.error ?? 'Failed to flush buffered artifact to S3');
    }

    const stored = await markArtifactUploadStored({
        artifactId,
        sizeBytes: buf.byteLength,
        contentType: 'application/octet-stream',
        endpointId: uploadResult.endpointId,
        storedEvent: uploadResult.eventSource ? { ...uploadResult.eventSource, body: buf } : undefined,
    });
    // A stale PUT must never discard the bytes of a newer upload.
    if (stored.ignored) return;
    await deleteArtifactBuffer(artifactId);

    logger.info({
        event: 'artifact.flush_stored',
        artifactId,
        endpointId: uploadResult.endpointId,
        sizeBytes: buf.byteLength,
    }, 'artifact.flush_stored');
}
