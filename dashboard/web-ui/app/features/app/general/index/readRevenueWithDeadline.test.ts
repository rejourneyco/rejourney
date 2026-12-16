import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRevenueOverview, getRevenueRefreshStatus } from '~/shared/api/client';
import { readRevenueWithDeadline } from './readRevenueWithDeadline';

describe('General revenue reads', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('ends a stalled read even if the response reader does not honor cancellation', async () => {
        const controller = new AbortController();
        const fetcher = vi.fn((_url: string, _options: RequestInit) => new Promise<Response>(() => {}));
        vi.stubGlobal('fetch', fetcher);
        const result = readRevenueWithDeadline(controller.signal,
            signal => getRevenueOverview('first', 'all', 'all', { signal }));
        const failed = expect(result).rejects.toMatchObject({ status: 504 });
        await vi.advanceTimersByTimeAsync(11_999);
        expect(fetcher.mock.calls[0][1].signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await failed;
        expect(fetcher.mock.calls[0][1].signal?.aborted).toBe(true);
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('shares a single deadline across retries and keeps the status-only request', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const fetcher = vi.fn()
            .mockResolvedValueOnce(new Response('Bad gateway', { status: 504 }))
            .mockResolvedValueOnce(new Response('{"configured":true}'));
        vi.stubGlobal('fetch', fetcher);
        const result = readRevenueWithDeadline(new AbortController().signal,
            signal => getRevenueOverview('first', 'all', 'usd', { signal, checkPendingOnly: true }));
        await vi.advanceTimersByTimeAsync(301);
        expect(await result).toMatchObject({ configured: true });
        expect(fetcher).toHaveBeenCalledTimes(2);
        expect(fetcher.mock.calls[1][0]).toContain('/first/revenue?timeRange=all&currency=usd&refresh=status');
        expect(fetcher.mock.calls[1][1].signal).toBe(fetcher.mock.calls[0][1].signal);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('cancels an outstanding poll and starts no requests for an abandoned view', async () => {
        const fetcher = vi.fn((_url: string, _options: RequestInit) => new Promise<Response>(() => {}));
        vi.stubGlobal('fetch', fetcher);
        const controller = new AbortController();
        const read = () => readRevenueWithDeadline(controller.signal,
            signal => getRevenueRefreshStatus('first', signal));
        const failed = expect(read()).rejects.toMatchObject({ name: 'AbortError' });
        controller.abort();
        await failed;
        await expect(read()).rejects.toMatchObject({ name: 'AbortError' });
        expect(fetcher.mock.calls[0][1].signal?.aborted).toBe(true);
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('leaves access errors intact and does not retry them', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const fetcher = vi.fn().mockResolvedValue(new Response('Forbidden', { status: 403 }));
        vi.stubGlobal('fetch', fetcher);
        await expect(readRevenueWithDeadline(new AbortController().signal,
            signal => getRevenueOverview('first', 'all', 'usd', { signal })))
            .rejects.toMatchObject({ status: 403 });
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });
});
