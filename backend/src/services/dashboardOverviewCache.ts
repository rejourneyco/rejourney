import { getRedis } from '../db/redis.js';

export const OVERVIEW_CACHE_TTL_SECONDS = 300;

type RedisClient = ReturnType<typeof getRedis>;

export function buildOverviewCacheKey(
    scope: string,
    projectIds: string[],
    timeRange?: string,
    version: string = 'v1',
): string {
    return `overview:${scope}:${projectIds.slice().sort().join(',') || 'all'}:${timeRange || 'all'}:${version}`;
}

export async function persistOverviewCachePayload(
    liveCacheKey: string,
    serializedPayload: string,
    options?: {
        ttlSeconds?: number;
        redisClient?: RedisClient;
    },
): Promise<void> {
    const redisClient = options?.redisClient ?? getRedis();
    const ttlSeconds = options?.ttlSeconds ?? OVERVIEW_CACHE_TTL_SECONDS;
    // A rejected cache fill (including Redis OOM) must not discard a valid response.
    await redisClient.set(liveCacheKey, serializedPayload, 'EX', ttlSeconds).catch(() => undefined);
}
