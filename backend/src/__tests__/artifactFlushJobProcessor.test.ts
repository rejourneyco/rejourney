import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    ttl: vi.fn(), read: vi.fn(), release: vi.fn(), store: vi.fn(), lost: vi.fn(), upload: vi.fn(),
}));

vi.mock('../db/redis.js', () => ({
    getArtifactBuffer: mocks.read, getArtifactBufferTtlMs: mocks.ttl, deleteArtifactBuffer: mocks.release,
}));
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

    function outage(overrides = {}) {
        mocks.upload.mockResolvedValue({ success: false, lookupUnavailable: true, error: 'Unavailable' });
        mocks.ttl.mockResolvedValue(1_800_000);
        return {
            ...job, timestamp: Date.now() - 1_000, token: 'owner', attemptsStarted: 1,
            moveToDelayed: vi.fn().mockResolvedValue(undefined), ...overrides,
        };
    }

    it.each([[1, 1600, 2000], [4, 12800, 16000], [15, 24000, 30000]])(
        'delays lookup outage on start %i without marking the upload or changing its expiry',
        async (attemptsStarted, min, max) => {
            const current = outage({ attemptsStarted });
            const now = Date.now();
            await expect(processArtifactFlushJobFromBullMQ(current)).rejects.toMatchObject({ name: 'DelayedError' });
            expect(mocks.ttl).toHaveBeenCalledWith('artifact');
            expect(current.moveToDelayed).toHaveBeenCalledOnce();
            const [[at, token]] = current.moveToDelayed.mock.calls;
            expect(token).toBe('owner');
            expect(at).toBeGreaterThanOrEqual(now + min);
            expect(at).toBeLessThanOrEqual(Date.now() + max);
            expect(mocks.release).not.toHaveBeenCalled();
            expect(mocks.store).not.toHaveBeenCalled();
            expect(mocks.lost).not.toHaveBeenCalled();
        },
    );

    it.each([-2, -1, 0, 120_000, 121_500, Number.NaN])('uses normal retries at TTL %s', async ttl => {
        const current = outage();
        mocks.ttl.mockResolvedValue(ttl);
        await expect(processArtifactFlushJobFromBullMQ(current)).rejects.toThrow('Unavailable');
        expect(current.moveToDelayed).not.toHaveBeenCalled();
    });

    it.each([{ token: undefined }, { timestamp: 0 }, { timestamp: Infinity }, { attemptsStarted: 73 }])(
        'bounds deferrals for %o', async fields => {
            const current = outage(fields);
            await expect(processArtifactFlushJobFromBullMQ(current)).rejects.toThrow('Unavailable');
            expect(mocks.ttl).not.toHaveBeenCalled();
            expect(current.moveToDelayed).not.toHaveBeenCalled();
        },
    );

    it('does not turn a lock failure into a successful deferral', async () => {
        const current = outage();
        current.moveToDelayed.mockRejectedValueOnce(new Error('Missing lock'));
        await expect(processArtifactFlushJobFromBullMQ(current)).rejects.toThrow('Missing lock');
        expect(mocks.release).not.toHaveBeenCalled();
    });

    it('re-reads the original body and stores once on recovery', async () => {
        const current = outage();
        await expect(processArtifactFlushJobFromBullMQ(current)).rejects.toMatchObject({ name: 'DelayedError' });
        mocks.upload.mockResolvedValueOnce({ success: true, endpointId: 'primary' });
        await processArtifactFlushJobFromBullMQ(current);
        expect(mocks.read).toHaveBeenCalledTimes(2);
        expect(mocks.ttl).toHaveBeenCalledOnce();
        expect(mocks.store).toHaveBeenCalledOnce();
        expect(mocks.release).toHaveBeenCalledOnce();
    });

    it('does not defer when a write may have reached storage', async () => {
        const current = outage();
        mocks.upload.mockResolvedValueOnce({ success: true, endpointId: 'primary' });
        mocks.store.mockRejectedValueOnce(Object.assign(new Error('database reset'), { code: 'ECONNRESET' }));
        await expect(processArtifactFlushJobFromBullMQ(current)).rejects.toThrow('database reset');
        expect(current.moveToDelayed).not.toHaveBeenCalled();
        expect(mocks.ttl).not.toHaveBeenCalled();
        expect(mocks.release).not.toHaveBeenCalled();
    });

    it.runIf(process.env.RUN_FLUSH_REDIS_TEST === '1')(
        'keeps the original BullMQ job through two outages without spending a retry',
        async () => {
            const { Queue, Worker } = await import('bullmq');
            const { spawn } = await import('node:child_process');
            const { existsSync, mkdtempSync, rmdirSync } = await import('node:fs');
            const { tmpdir } = await import('node:os');
            const { join } = await import('node:path');
            const dir = mkdtempSync(join(tmpdir(), 'rj-flush-'));
            const path = join(dir, 'r.sock');
            const server = spawn('redis-server', [
                '--port', '0', '--unixsocket', path, '--unixsocketperm', '700',
                '--save', '', '--appendonly', 'no',
            ], { cwd: dir, stdio: 'ignore' });
            const exit = new Promise<void>(resolve => server.once('close', () => resolve()));
            try {
                await new Promise<void>((resolve, reject) => {
                    server.once('spawn', resolve);
                    server.once('error', reject);
                });
                await vi.waitFor(() => expect(existsSync(path)).toBe(true));
                const connection = { path, maxRetriesPerRequest: null };
                const queue = new Queue('flush-tests', { connection });
                const calls: number[][] = [];
                const worker = new Worker(queue.name, async current => {
                    calls.push([current.attemptsStarted, current.attemptsMade]);
                    await processArtifactFlushJobFromBullMQ(current);
                }, { connection });
                try {
                    const error = { success: false, lookupUnavailable: true, error: 'Unavailable' };
                    mocks.upload.mockResolvedValueOnce(error).mockResolvedValueOnce(error);
                    mocks.ttl.mockResolvedValue(1_200_000);
                    const active = await queue.add('flush', job.data, { jobId: 'flush-artifact', attempts: 2 });
                    await vi.waitFor(async () => {
                        expect(await active.getState()).toBe('completed');
                    }, { timeout: 12_000, interval: 150 });
                    expect(calls).toEqual([[1, 0], [2, 0], [3, 0]]);
                    expect(await queue.getCompletedCount()).toBe(1);
                    expect(await queue.getFailedCount()).toBe(0);
                    expect(mocks.store).toHaveBeenCalledOnce();
                    expect(mocks.release).toHaveBeenCalledOnce();
                } finally {
                    await worker.close();
                    await queue.close();
                }
            } finally {
                server.kill('SIGTERM');
                await exit;
                rmdirSync(dir);
            }
        },
        18_000,
    );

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
