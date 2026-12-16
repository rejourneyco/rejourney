import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    read: vi.fn(), release: vi.fn(), store: vi.fn(), lost: vi.fn(), upload: vi.fn(),
}));

vi.mock('../db/redis.js', () => ({ getArtifactBuffer: mocks.read, deleteArtifactBuffer: mocks.release }));
vi.mock('../db/s3.js', () => ({ uploadBytesToS3ForArtifact: mocks.upload }));
vi.mock('../services/ingestArtifactLifecycle.js', () => ({
    markArtifactBufferLost: mocks.lost, markArtifactUploadStored: mocks.store,
}));
vi.mock('../logger.js', () => ({ logger: { info: vi.fn() } }));

import { processArtifactFlushJobFromBullMQ } from '../services/artifactFlushJobProcessor.js';

const job = { data: { artifactId: 'artifact' } } as Parameters<typeof processArtifactFlushJobFromBullMQ>[0];
const source = { projectId: 'p', sessionId: 's', objectKey: 'events.gz', endpointId: 'primary' };
const body = Buffer.from('event bytes');

describe('artifact flush', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        mocks.read.mockResolvedValue(body);
        mocks.upload.mockResolvedValue({ success: true, endpointId: 'fallback', eventSource: source });
        mocks.store.mockResolvedValue({ ignored: false });
    });

    it('forwards only the bytes of the successful PUT and releases the buffer after commit', async () => {
        await processArtifactFlushJobFromBullMQ(job);
        expect(mocks.upload).toHaveBeenCalledWith('artifact', body);
        expect(mocks.store).toHaveBeenCalledWith(expect.objectContaining({
            artifactId: 'artifact', sizeBytes: body.length, endpointId: 'fallback', storedEvent: { ...source, body },
        }));
        expect(mocks.store.mock.calls[0][0].storedEvent.body).toBe(body);
        expect(mocks.release).toHaveBeenCalledWith('artifact');
        expect(mocks.store.mock.invocationCallOrder[0]).toBeLessThan(mocks.release.mock.invocationCallOrder[0]);
    });

    it('uses ordinary processing without a storage receipt for an event', async () => {
        mocks.upload.mockResolvedValue({ success: true, endpointId: 'primary' });
        await processArtifactFlushJobFromBullMQ(job);
        expect(mocks.store.mock.calls[0][0].storedEvent).toBeUndefined();
        expect(mocks.release).toHaveBeenCalledWith('artifact');
    });

    it('ignores redelivery after the event was already stored', async () => {
        mocks.upload.mockResolvedValue({ success: false, stale: true });
        await processArtifactFlushJobFromBullMQ(job);
        expect(mocks.store).not.toHaveBeenCalled();
        expect(mocks.release).not.toHaveBeenCalled();
    });

    it('keeps the buffer when upload fails', async () => {
        mocks.upload.mockResolvedValue({ success: false, error: 'not stored' });
        await expect(processArtifactFlushJobFromBullMQ(job)).rejects.toThrow('not stored');
        expect(mocks.store).not.toHaveBeenCalled();
        expect(mocks.release).not.toHaveBeenCalled();
    });

    it('keeps the buffer on an uncommitted or stale PUT', async () => {
        mocks.store.mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce({ ignored: true });
        await expect(processArtifactFlushJobFromBullMQ(job)).rejects.toThrow('connection lost');
        await processArtifactFlushJobFromBullMQ(job);
        expect(mocks.release).not.toHaveBeenCalled();
    });
});
