import { deferArtifactLookup } from './artifactLookupRetry.js';
import { deleteArtifactBuffer, getArtifactBuffer, getArtifactBufferTtlMs } from '../db/redis.js';
import { uploadBytesToS3ForArtifact } from '../db/s3.js';
import { logger } from '../logger.js';
import {
    markArtifactBufferLost,
    markArtifactUploadStored,
} from './ingestArtifactLifecycle.js';
import type { ArtifactFlushJobData, Job } from './artifactBullQueue.js';

type FlushJob = Pick<Job<ArtifactFlushJobData>, 'data' | 'timestamp' | 'token' | 'attemptsStarted' | 'moveToDelayed'>;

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
        if (uploadResult.lookupUnavailable) {
            await deferArtifactLookup(job, {
                stored: false, remainingMs: () => getArtifactBufferTtlMs(artifactId),
            });
        }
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
