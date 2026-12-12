import { beforeEach, describe, expect, it, vi } from 'vitest';

const { store, slots } = vi.hoisted(() => ({ store: new Map<string, string>(), slots: new Set<string>() }));

vi.mock('../db/redis.js', () => ({
    getRedis: () => ({
        get: async (key: string) => {
            if (key === 'offline') throw new Error('disconnected');
            return store.get(key) ?? null;
        },
        set: async (key: string, _value: string, _ex: string, _ttl: number, nx: string) => {
            if (key.endsWith('full')) throw new Error('OOM command not allowed');
            if (nx === 'NX' && slots.has(key)) return null;
            slots.add(key);
            return 'OK';
        },
    }),
}));

import { persistOverviewCachePayload } from '../services/dashboardOverviewCache.js';
import { readRefreshableCache, REFRESH_MIN_INTERVAL_SECONDS } from '../services/dashboardRefreshCache.js';

const request = (refresh: boolean) => ({ get: (name: string) => (refresh && name.toLowerCase() === 'x-dashboard-refresh' ? '1' : undefined) }) as any;

describe('dashboard refresh cache', () => {
    beforeEach(() => {
        store.clear();
        slots.clear();
        store.set('analytics:k', '{"cached":true}');
    });

    it('treats failed reads as misses and keeps valid responses when Redis rejects writes', async () => {
        store.set('full', 'cached');
        await expect(readRefreshableCache(undefined, 'offline')).resolves.toBeNull();
        await expect(readRefreshableCache(request(true), 'full')).resolves.toBe('cached');
        await expect(persistOverviewCachePayload('full', 'fresh')).resolves.toBeUndefined();
    });

    it('serves the cache to ordinary loads', async () => {
        await expect(readRefreshableCache(request(false), 'analytics:k')).resolves.toBe('{"cached":true}');
        expect(slots.size).toBe(0);
    });

    it('lets one refresh per key recompute, then serves the cache until the slot expires', async () => {
        await expect(readRefreshableCache(request(true), 'analytics:k')).resolves.toBeNull();
        expect(slots.has('refresh-slot:analytics:k')).toBe(true);
        await expect(readRefreshableCache(request(true), 'analytics:k')).resolves.toBe('{"cached":true}');
        // Other keys have their own slot.
        await expect(readRefreshableCache(request(true), 'analytics:other')).resolves.toBeNull();
        expect(REFRESH_MIN_INTERVAL_SECONDS).toBe(30);
    });
});
