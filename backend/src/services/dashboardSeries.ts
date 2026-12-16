import { isDashboardRefresh, readRefreshableCache, REFRESH_MIN_INTERVAL_SECONDS } from './dashboardRefreshCache.js';
import { randomUUID } from 'node:crypto';
import { getRedis } from '../db/redis.js';
import { logger } from '../logger.js';
import { createSingleFlight } from '../utils/asyncWork.js';

const once = createSingleFlight<string>();
const CACHE_SECONDS = 1800;
const FRESH_SECONDS = 300;

// All callers must authorize first and include the project, filters and response
// mode in the key. A refresh joins any identical calculation already in progress.
function fillDashboardRead(
    key: string,
    build: () => Promise<unknown>,
    ttlSeconds: number,
    cached: string | null,
    forceRefresh = false,
) {
    const redis = getRedis();
    return once(key, async () => {
        const lock = 'building:' + key;
        const token = randomUUID();
        let owned = false;
        try {
            const deadline = Date.now() + 420_000;
            for (;;) {
                if (Date.now() >= deadline) throw new Error('Dashboard calculation timed out');
                const claim = await redis.set(lock, token, 'EX', 420, 'NX').catch(() => undefined);
                if (claim === undefined) break; // Redis unavailable: keep local coalescing.
                if (claim) {
                    owned = true;
                    break;
                }
                if (cached) return cached;
                await new Promise(resolve => setTimeout(resolve, 1000));
                const result = await redis.get(key).catch(() => null);
                if (result) return result;
            }
            if (!cached && !forceRefresh) {
                const raced = await redis.get(key).catch(() => null);
                if (raced) return raced;
            }
            const result = JSON.stringify(await build());
            await redis.set(key, result, 'EX', ttlSeconds).catch(() => null);
            return result;
        } finally {
            if (owned) {
                await redis.eval("if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('expire',KEYS[1],1) end return 0",
                    1, lock, token).catch(() => null);
            }
        }
    });
}

export async function dashboardSeries(key: string, refresh: boolean, build: () => Promise<unknown>): Promise<string> {
    const redis = getRedis();
    const cached = await redis.get(key).catch(() => null);
    const fill = () => fillDashboardRead(key, build, CACHE_SECONDS, cached);
    if (!cached) return fill();
    const ttl = await redis.ttl(key).catch(() => -1);
    const age = CACHE_SECONDS - ttl;
    if (ttl >= 0 && age >= (refresh ? REFRESH_MIN_INTERVAL_SECONDS : FRESH_SECONDS)) {
        void fill().catch(err => logger.warn({ err }, 'Background dashboard series refresh failed'));
    }
    return cached;
}

export async function readSeries(req: import('express').Request, key: string, allTime: boolean, build: () => Promise<unknown>) {
    if (allTime) return dashboardSeries(key, isDashboardRefresh(req), build);
    const cached = await readRefreshableCache(req, key);
    if (cached) return cached;
    // A refresh-slot winner has to bypass the old value even after taking
    // the build lock. Normal misses recheck for a result written in the gap.
    return fillDashboardRead(key, build, FRESH_SECONDS, null, isDashboardRefresh(req));
}

export async function cachedDashboardValue<T>(key: string, ttlSeconds: number, build: () => Promise<T>): Promise<T> {
    const cached = await getRedis().get(key).catch(() => null);
    if (cached) {
        try { return JSON.parse(cached) as T; } catch { /* Rebuild a malformed cache entry. */ }
    }
    return JSON.parse(await fillDashboardRead(key, build, ttlSeconds, null, !!cached)) as T;
}
