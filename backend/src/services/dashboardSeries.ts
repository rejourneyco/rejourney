import { isDashboardRefresh, readRefreshableCache, REFRESH_MIN_INTERVAL_SECONDS } from './dashboardRefreshCache.js';
import { randomUUID } from 'node:crypto';
import { getRedis } from '../db/redis.js';
import { logger } from '../logger.js';
import { createSingleFlight } from '../utils/asyncWork.js';

const once = createSingleFlight<string>();
const CACHE_SECONDS = 1800;
const FRESH_SECONDS = 300;

// Call only after project authorization. The key includes the exact project set,
// platform, response mode, window and rollup date. Never fall back across scopes.
export async function dashboardSeries(key: string, refresh: boolean, build: () => Promise<unknown>): Promise<string> {
    const redis = getRedis();
    const cached = await redis.get(key).catch(() => null);
    const fill = () => once(key, async () => {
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
            if (!cached) {
                const raced = await redis.get(key).catch(() => null);
                if (raced) return raced;
            }
            const result = JSON.stringify(await build());
            await redis.set(key, result, 'EX', CACHE_SECONDS).catch(() => null);
            return result;
        } finally {
            if (owned) {
                await redis.eval("if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('expire',KEYS[1],1) end return 0",
                    1, lock, token).catch(() => null);
            }
        }
    });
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
    const result = JSON.stringify(await build());
    await getRedis().set(key, result, 'EX', FRESH_SECONDS).catch(() => null);
    return result;
}
