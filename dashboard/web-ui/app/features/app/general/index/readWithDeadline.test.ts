import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    clearCache, getActivityPreview, getDashboardOverviewHeavy, getGeneralTrends,
    getGeoSummary, getGrowthObservability, getObservabilityDeepMetrics,
    getRetentionCohorts, getSessionsPaginated, getUserEngagementTrends,
} from '~/shared/api/client';
import { readWithDeadline } from './readWithDeadline';

function deferred() {
    let finish!: (response: Response) => void;
    const promise = new Promise<Response>(resolve => { finish = resolve; });
    return { promise, finish };
}
const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });

describe('General analytics requests', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => {
        clearCache();
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    const cases: Array<[string, (signal: AbortSignal) => Promise<unknown>]> = [
        ['mobile all-time history', signal => getGeneralTrends('test', 'all', 'mobile', signal)],
        ['standard trends', signal => getGeneralTrends('test', '7d', 'web', signal)],
        ['mobile preview', signal => getActivityPreview('test', 'mobile', signal)],
        ['custom events', signal => getGrowthObservability('test', undefined, 'summary', 'mobile', signal)],
        ['stability', signal => getObservabilityDeepMetrics('test', undefined, 'full', 'mobile', signal)],
        ['engagement', signal => getUserEngagementTrends('test', undefined, 'mobile', 'full', signal)],
        ['geography', signal => getGeoSummary('test', undefined, signal)],
        ['retention', signal => getRetentionCohorts('test', 'all', 'mobile', signal)],
        ['top users', signal => getDashboardOverviewHeavy('test', 'all', 'mobile', 'topUsers', signal)],
        ['session sample', signal => getDashboardOverviewHeavy('test', 'all', 'mobile', 'sessions', signal)],
        ['web referrals', signal => getSessionsPaginated({ projectId: 'test', platform: 'web', limit: 200 }, { signal })],
    ];

    it.each(cases)('releases an abandoned %s request even if the network never settles', async (_, read) => {
        const fetcher = vi.fn((_path: string, _options: RequestInit) => new Promise<Response>(() => {}));
        vi.stubGlobal('fetch', fetcher);
        const result = readWithDeadline(new AbortController().signal, read, 20_000);
        const failed = expect(result).rejects.toMatchObject({ status: 504 });
        await vi.advanceTimersByTimeAsync(19_999);
        expect(fetcher.mock.calls[0][1].signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await failed;
        expect(fetcher.mock.calls[0][1].signal?.aborted).toBe(true);
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('allows another viewer of the same data to finish after a widget times out', async () => {
        const first = deferred();
        const fetcher = vi.fn((_path: string, _options: RequestInit) => first.promise);
        vi.stubGlobal('fetch', fetcher);
        const read = (signal: AbortSignal) => getGeneralTrends('test', 'all', 'mobile', signal);
        const early = readWithDeadline(new AbortController().signal, read, 5_000);
        const late = readWithDeadline(new AbortController().signal, read, 45_000);
        const failed = expect(early).rejects.toMatchObject({ status: 504 });
        await vi.advanceTimersByTimeAsync(5_000);
        await failed;
        expect(fetcher.mock.calls[0][1].signal?.aborted).toBe(false);
        first.finish(json({ daily: [{ dau: 31 }] }));
        await expect(late).resolves.toEqual({ daily: [{ dau: 31 }] });
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('ignores a late response after retry, including its cache write', async () => {
        const old = deferred();
        const fetcher = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce(json({ daily: [{ dau: 15 }] }));
        vi.stubGlobal('fetch', fetcher);
        const read = () => readWithDeadline(new AbortController().signal,
            signal => getGeneralTrends('test', 'all', 'mobile', signal), 45_000);
        const failed = expect(read()).rejects.toMatchObject({ status: 504 });
        await vi.advanceTimersByTimeAsync(45_000);
        await failed;
        await expect(read()).resolves.toEqual({ daily: [{ dau: 15 }] });
        old.finish(json({ daily: [{ dau: 3 }] }));
        await vi.advanceTimersByTimeAsync(1);
        await expect(read()).resolves.toEqual({ daily: [{ dau: 15 }] });
        expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it('allows an immediate retry of a partial 200 ranking without flushing successful responses', async () => {
        const fetcher = vi.fn()
            .mockResolvedValueOnce(json({ countries: [] }))
            .mockResolvedValueOnce(json({ topUsers: [], sessions: [], failedSections: ['top users'] }))
            .mockResolvedValueOnce(json({ topUsers: [{ rank: 1 }], sessions: [], failedSections: [] }));
        vi.stubGlobal('fetch', fetcher);
        const read = () => getDashboardOverviewHeavy('test', 'all', 'mobile', 'topUsers', new AbortController().signal);
        await getGeoSummary('test');
        expect((await read()).failedSections).toEqual(['top users']);
        expect((await read()).topUsers).toHaveLength(1);
        await getGeoSummary('test');
        expect((await read()).topUsers).toHaveLength(1);
        expect(fetcher).toHaveBeenCalledTimes(3);
    });
});
