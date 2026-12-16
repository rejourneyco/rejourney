import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { add, getJob, exists } = vi.hoisted(() => ({
    exists: vi.fn(),
    add: vi.fn(),
    getJob: vi.fn(),
}));

vi.mock('bullmq', () => ({
    Queue: class {
        add = add;
        getJob = getJob;
        client = Promise.resolve({ exists });
        on() {}
    },
}));
vi.mock('../services/artifactBullQueue.js', () => ({
    createBullMQRedisConnection: vi.fn(),
}));

import { getRecentRevenueRefreshPending } from '../services/revenueRefreshQueue.js';

const jobInState = (state: string) => ({ getState: async () => state });

describe('recent revenue refresh queue', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(180_000);
        exists.mockReset().mockResolvedValue(0);
        add.mockReset();
        getJob.mockReset();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('tracks a long import beyond the minute buckets without queueing another job', async () => {
        exists.mockResolvedValueOnce(1).mockResolvedValueOnce(1);
        expect(await getRecentRevenueRefreshPending('project-1', true)).toBe(true);
        vi.setSystemTime(Date.now() + 5 * 60_000);
        expect(await getRecentRevenueRefreshPending('project-1', false)).toBe(true);
        expect(exists).toHaveBeenCalledWith('lock:revenue-custom-events:project-1');
        expect(getJob).not.toHaveBeenCalled();
        expect(add).not.toHaveBeenCalled();
        expect(await getRecentRevenueRefreshPending('project-1', false)).toBe(false);
    });

    it('does not block the overview if a lease check fails', async () => {
        exists.mockRejectedValueOnce(new Error('Redis timeout'));
        expect(await getRecentRevenueRefreshPending('project-1', false)).toBe(false);
        expect(add).not.toHaveBeenCalled();
    });

    it('uses one stable job ID per project per minute', async () => {
        add.mockResolvedValue(jobInState('waiting'));
        expect(await getRecentRevenueRefreshPending('project-1', true)).toBe(true);
        expect(await getRecentRevenueRefreshPending('project-1', true)).toBe(true);
        expect(add.mock.calls).toEqual([
            ['recent-custom-revenue', { projectId: 'project-1' }, { jobId: 'recent-revenue-project-1-3' }],
            ['recent-custom-revenue', { projectId: 'project-1' }, { jobId: 'recent-revenue-project-1-3' }],
        ]);
    });

    it('keeps tracking an active refresh across minute boundaries', async () => {
        getJob.mockResolvedValueOnce(jobInState('active'));
        expect(await getRecentRevenueRefreshPending('project-1', true)).toBe(true);
        expect(getJob).toHaveBeenCalledWith('recent-revenue-project-1-2');
        expect(add).not.toHaveBeenCalled();
    });

    it('checks status without scheduling a second import and tolerates an unavailable queue', async () => {
        getJob.mockResolvedValueOnce(undefined).mockResolvedValueOnce(jobInState('completed'));
        expect(await getRecentRevenueRefreshPending('project-1', false)).toBe(false);
        getJob.mockRejectedValueOnce(new Error('Redis unavailable'));
        expect(await getRecentRevenueRefreshPending('project-1', false)).toBe(false);
        expect(add).not.toHaveBeenCalled();
    });
});
