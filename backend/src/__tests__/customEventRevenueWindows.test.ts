import { describe, expect, it, vi } from 'vitest';
import { reconcileCustomEventWindows } from '../services/customEventRevenueWindows.js';

const hour = 3600_000;
describe('incremental custom revenue', () => {
    it('covers the entire overlap without gaps, with a recent check ahead of the oldest hour', async () => {
        const calls: string[] = [];
        const count = await reconcileCustomEventWindows({
            since: new Date(hour),
            now: () => 3.5 * hour,
            refresh: async () => { calls.push('fresh'); return 3; },
            scan: async (from, until) => { calls.push([from.getTime(), until?.getTime()].join('-')); return 1; },
        });
        expect(calls).toEqual(['fresh', hour + '-' + 2 * hour, 2 * hour + '-' + 3 * hour, 3 * hour + '-']);
        expect(count).toBe(6);
    });

    it('checks for arrivals between slow pages and after the last one, without concurrent writes', async () => {
        let now = 2 * hour;
        const calls: string[] = [];
        await reconcileCustomEventWindows({
            since: new Date(0), now: () => now,
            refresh: async () => { calls.push('fresh'); return 0; },
            scan: async () => { calls.push('full'); now += 150_000; return 0; },
        });
        expect(calls).toEqual(['fresh', 'full', 'fresh', 'full', 'fresh']);
    });

    it('bounds the number of windows and keeps future-dated offsets open', async () => {
        const scan = vi.fn(async (_from: Date, _before?: Date) => 0);
        const options = { scan, now: () => 10000 * hour, refresh: async () => 0 };
        await reconcileCustomEventWindows({ ...options, since: new Date(0) });
        expect(scan).toHaveBeenCalledTimes(64);
        expect(scan.mock.calls.at(-1)?.[1]).toBeUndefined();
        scan.mockClear();
        await reconcileCustomEventWindows({ ...options, since: new Date(10001 * hour) });
        expect(scan).toHaveBeenCalledExactlyOnceWith(new Date(10001 * hour), undefined);
    });

    it('starts no more work after losing the import lease or a failed page', async () => {
        const c = new AbortController();
        const refresh = vi.fn(async () => { c.abort(); return 0; });
        const scan = vi.fn(async () => { throw new Error('provider failure'); });
        const params = { since: new Date(0), scan, refresh, now: () => 10 * hour };
        await expect(reconcileCustomEventWindows({ ...params, signal: c.signal })).rejects.toThrow();
        expect(scan).not.toHaveBeenCalled();
        await expect(reconcileCustomEventWindows({ ...params, refresh: async () => 0 })).rejects.toThrow('provider failure');
        expect(scan).toHaveBeenCalledTimes(1);
    });
});
