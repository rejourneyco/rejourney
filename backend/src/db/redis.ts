/**
 * Redis Client
 * 
 * Used for rate limiting and caching
 */

import { createRequire } from 'module';
import { config } from '../config.js';
import { logger } from '../logger.js';

// Use createRequire for CJS modules that don't have proper ESM exports
const require = createRequire(import.meta.url);
const Redis = require('ioredis');

type RedisClient = InstanceType<typeof Redis>;

let redis: RedisClient | null = null;
let isConnected = false;
const ARTIFACT_BUF_TTL_SECONDS = 30 * 60;

/** For structured logs when debugging Redis vs app logic (ingest, rate limits, session cache). */
export function getRedisDiagnosticsForLog(): {
    redisReportedConnected: boolean;
    redisClientStatus: string;
} {
    try {
        const client = getRedis();
        return {
            redisReportedConnected: isConnected,
            redisClientStatus: typeof client.status === 'string' ? client.status : 'unknown',
        };
    } catch {
        return { redisReportedConnected: false, redisClientStatus: 'client_init_error' };
    }
}

function logRedisOperationFailed(operation: string, err: unknown, extra: Record<string, unknown> = {}): void {
    logger.warn(
        {
            event: 'redis.operation_failed',
            operation,
            err,
            ...getRedisDiagnosticsForLog(),
            ...extra,
        },
        'redis.operation_failed',
    );
}

// A reply that never arrives must fail the command, not the process. No code path
// issues blocking commands, so a bounded wait is safe everywhere.
const REDIS_COMMAND_TIMEOUT_MS = Math.max(1_000, Number(process.env.REDIS_COMMAND_TIMEOUT_MS ?? 30_000) || 30_000);

export function getRedis(): RedisClient {
    if (!redis) {
        if (config.REDIS_SENTINEL_HOST) {
            // Sentinel mode: ioredis discovers the current master via Sentinel
            redis = new Redis({
                sentinels: [{ host: config.REDIS_SENTINEL_HOST, port: config.REDIS_SENTINEL_PORT! }],
                name: config.REDIS_MASTER_NAME,
                password: config.REDIS_PASSWORD,
                sentinelPassword: config.REDIS_PASSWORD,
                role: 'master',
                maxRetriesPerRequest: 3,
                retryStrategy: (times: number) => Math.min(times * 50, 2000),
                lazyConnect: true,
                commandTimeout: REDIS_COMMAND_TIMEOUT_MS,
            });
        } else {
            // URL mode (current behaviour — used until Bitnami Sentinel is live)
            redis = new Redis(config.REDIS_URL, {
                maxRetriesPerRequest: 3,
                retryStrategy(times: number) {
                    const delay = Math.min(times * 50, 2000);
                    return delay;
                },
                lazyConnect: true,
                commandTimeout: REDIS_COMMAND_TIMEOUT_MS,
            });
        }

        redis.on('connect', () => {
            isConnected = true;
            logger.info('Redis connected');
        });

        redis.on('error', (err: Error) => {
            logger.error({ err }, 'Redis error');
            isConnected = false;
        });

        redis.on('close', () => {
            isConnected = false;
            logger.warn('Redis connection closed');
        });
    }

    return redis;
}

/**
 * Initialize Redis connection
 */
export async function initRedis(): Promise<void> {
    const client = getRedis();
    if (!isConnected) {
        try {
            await client.connect();
            logger.info('Redis connection initialized');
        } catch (err) {
            logRedisOperationFailed('init_connect', err);
            // Don't throw - allow app to start even if Redis is down
        }
    }
}

export function isRedisConnected(): boolean {
    return isConnected;
}

export async function setArtifactBuffer(artifactId: string, data: Buffer): Promise<void> {
    await getRedis().set(`artifact:buf:${artifactId}`, data, 'EX', ARTIFACT_BUF_TTL_SECONDS);
}

const MAX_CONCURRENT_RETRY_READ_BYTES = 32 * 1024 * 1024;
let retryReadBytes = 0;

// Only the first complete event body owns this artifact. A matching retry
// can repair the DB/queue handoff after an interrupted acknowledgement.
// Keep the existing expiry. GETRANGE has an inclusive end, so one extra
// byte distinguishes a longer body that starts with the same bytes.
export async function claimEventBuffer(
    artifactId: string,
    data: Buffer,
    client: Pick<RedisClient, 'set' | 'getrangeBuffer'> = getRedis(),
): Promise<boolean> {
    if (data.length === 0) return false;
    const key = `artifact:buf:${artifactId}`;
    if (await client.set(key, data, 'EX', ARTIFACT_BUF_TTL_SECONDS, 'NX') === 'OK') return true;
    const reserve = data.length + 1;
    if (retryReadBytes + reserve > MAX_CONCURRENT_RETRY_READ_BYTES) return false;
    retryReadBytes += reserve;
    try {
        const existing = await client.getrangeBuffer(key, 0, data.length);
        return existing.equals(data);
    } finally {
        retryReadBytes -= reserve;
    }
}

export async function getArtifactBuffer(artifactId: string): Promise<Buffer | null> {
    return getRedis().getBuffer(`artifact:buf:${artifactId}`);
}

export async function getArtifactBufferTtlMs(artifactId: string): Promise<number> {
    return getRedis().pttl(`artifact:buf:${artifactId}`);
}

export async function deleteArtifactBuffer(artifactId: string): Promise<void> {
    await deleteRedisKeyWithoutBlocking(getRedis(), `artifact:buf:${artifactId}`);
}

export async function deleteRedisKeyWithoutBlocking(
    redisClient: Pick<RedisClient, 'del' | 'unlink'>,
    key: string,
): Promise<number> {
    try {
        // Large artifact buffers can be up to 25 MB. UNLINK removes the key
        // immediately while reclaiming its memory off Redis' main thread.
        return await redisClient.unlink(key);
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (/unknown command[^\n]*unlink/i.test(message)) {
            return redisClient.del(key);
        }
        throw err;
    }
}

/**
 * Rate limit helpers
 */
const SLIDING_WINDOW = `
local function record(key, start, now, member, window, admissions)
    redis.call('zremrangebyscore', key, 0, start)
    -- Denied admissions must not add members or extend the TTL.
    if admissions then
        local count = redis.call('zcard', key)
        if count >= admissions then return count + 1 end
    end
    redis.call('zadd', key, now, member)
    local count = redis.call('zcard', key)
    redis.call('pexpire', key, window)
    return count
end
`;

const CHECK_RATE_LIMIT_SCRIPT = `${SLIDING_WINDOW}
return record(KEYS[1], ARGV[1], ARGV[2], ARGV[3], ARGV[4], tonumber(ARGV[5]))
`;

// Run the same ordered checks as the project then device middleware. A
// rejected project never touches the device. A rejected device still uses
// the project's slot. A pipeline alone would charge both unconditionally.
const CHECK_PRESIGN_SCRIPT = `${SLIDING_WINDOW}
local max = tonumber(ARGV[5])
local admissions = ARGV[6] == 'admissions' and max or nil
local project = record(KEYS[1], ARGV[1], ARGV[2], ARGV[3], ARGV[4], admissions)
if project > max then return {project} end
local device = record(KEYS[2], ARGV[7], ARGV[2], ARGV[8], ARGV[9], nil)
return {project, device}
`;

type RedisRateLimitClient = Pick<RedisClient, 'eval'>;
type PresignBucket = { key: string; windowMs: number; max: number };

export async function checkPresignLimitsWithClient(
    client: RedisRateLimitClient,
    project: PresignBucket & { countAdmissionsOnly?: boolean },
    device: PresignBucket,
    now = Date.now(),
) {
    const counts = await client.eval(
        CHECK_PRESIGN_SCRIPT, 2, project.key, device.key,
        String(now - project.windowMs), String(now), `${now}-${Math.random()}`,
        String(project.windowMs), String(project.max), project.countAdmissionsOnly ? 'admissions' : 'attempts',
        String(now - device.windowMs), `${now}-${Math.random()}`, String(device.windowMs),
    );
    if (!Array.isArray(counts) || !counts.every(n => Number.isSafeInteger(n) && n > 0)
        || counts.length !== (counts[0] > project.max ? 1 : 2)) {
        throw new Error('Unexpected Redis presign rate limit result');
    }
    const projectDenied = counts.length === 1;
    const { max, windowMs } = projectDenied ? project : device;
    const count: number = projectDenied ? counts[0] : counts[1];
    return { projectDenied, allowed: count <= max, remaining: Math.max(0, max - count), resetAt: now + windowMs };
}

export async function checkRateLimitWithClient(
    redisClient: RedisRateLimitClient,
    key: string,
    windowMs: number,
    maxRequests: number,
    now: number = Date.now(),
    member: string = `${now}-${Math.random()}`,
    policy: 'attempts' | 'admissions' = 'attempts',
): Promise<{ allowed: boolean; remaining: number; resetAt: number }> {
    const windowStart = now - windowMs;
    const resetAt = now + windowMs;
    const rawCount = await redisClient.eval(
        CHECK_RATE_LIMIT_SCRIPT,
        1,
        key,
        String(windowStart),
        String(now),
        member,
        String(windowMs),
        ...(policy === 'admissions' ? [String(maxRequests)] : []),
    );
    const count = Number(rawCount);
    if (!Number.isFinite(count)) {
        throw new Error('Redis rate-limit script returned a non-numeric count');
    }

    return {
        allowed: count <= maxRequests,
        remaining: Math.max(0, maxRequests - count),
        resetAt,
    };
}

export async function checkRateLimit(
    key: string,
    windowMs: number,
    maxRequests: number
): Promise<{ allowed: boolean; remaining: number; resetAt: number }> {
    const redisClient = getRedis();
    const now = Date.now();

    try {
        return await checkRateLimitWithClient(redisClient, key, windowMs, maxRequests, now);
    } catch (err) {
        logRedisOperationFailed('check_rate_limit', err, { rateLimitKeyPrefix: key.split(':').slice(0, 3).join(':') });
        // Direct abuse-detection callers historically fail open when Redis is
        // unavailable. Keep that contract separate from middleware policy.
        return { allowed: true, remaining: maxRequests, resetAt: now + windowMs };
    }
}

export async function checkRateLimitStrict(
    key: string,
    windowMs: number,
    maxRequests: number,
    policy: 'attempts' | 'admissions' = 'attempts',
): Promise<{ allowed: boolean; remaining: number; resetAt: number }> {
    const redisClient = getRedis();
    const now = Date.now();

    try {
        return await checkRateLimitWithClient(redisClient, key, windowMs, maxRequests, now, undefined, policy);
    } catch (err) {
        logRedisOperationFailed('check_rate_limit_strict', err, { rateLimitKeyPrefix: key.split(':').slice(0, 3).join(':') });
        throw err;
    }
}

/**
 * Idempotency helpers for ingest
 */
export async function getIdempotencyStatus(
    projectId: string,
    idempotencyKey: string
): Promise<{ status: string; checksum?: string } | null> {
    const redisClient = getRedis();
    const key = `ingest:idempotency:${projectId}:${idempotencyKey}`;

    try {
        const data = await redisClient.hgetall(key);
        if (!data || !data.status) return null;
        return { status: data.status, checksum: data.checksum };
    } catch (err) {
        logRedisOperationFailed('get_idempotency_status', err, { projectId });
        return null;
    }
}

export async function setIdempotencyStatus(
    projectId: string,
    idempotencyKey: string,
    status: string,
    checksum?: string
): Promise<void> {
    const redisClient = getRedis();
    const key = `ingest:idempotency:${projectId}:${idempotencyKey}`;

    try {
        const pipeline = redisClient.pipeline();
        pipeline.hset(key, 'status', status);
        if (checksum) pipeline.hset(key, 'checksum', checksum);
        pipeline.expire(key, 7 * 24 * 3600);
        await pipeline.exec();
    } catch (err) {
        logRedisOperationFailed('set_idempotency_status', err, { projectId });
    }
}

/**
 * Team replay quota caching for ingest
 * Caches team replay limit and current replay usage to avoid DB hits on every session start
 * 
 * SECURITY: Uses distributed locking to prevent cache stampede race conditions
 * that could allow replay limit bypass when multiple requests hit cache miss simultaneously
 */

// Default TTL of 5 minutes for better performance
// Session cache is invalidated on billing updates via invalidateSessionLimitCache()
const DEFAULT_SESSION_CACHE_TTL_SECONDS = 300;

export interface TeamSessionData {
    teamId: string;
    /** Backward-compatible alias for sessionReplaysUsed. */
    sessionsUsed: number;
    sessionsCaptured: number;
    sessionReplaysUsed: number;
    /** Backward-compatible alias for sessionReplayLimit. */
    sessionLimit: number;
    sessionReplayLimit: number;
    planName: string;
    /** Base plan cap (Stripe / free tier), without bonus */
    planSessionLimit: number;
    sessionReplayPlanLimit: number;
    /** Extra sessions for this billing period only (0 after period changes) */
    bonusSessionsActive: number;
}

export async function getSessionLimitCache(
    teamId: string,
    period: string
): Promise<TeamSessionData | null> {
    const redisClient = getRedis();
    const key = `sessions:${teamId}:${period}`;

    try {
        const data = await redisClient.hgetall(key);
        if (!data || !data.cached) return null;
        const sessionLimit = parseInt(data.sessionLimit || data.sessionReplayLimit || '0', 10);
        const sessionReplayLimit = parseInt(data.sessionReplayLimit || String(sessionLimit), 10);
        const sessionReplaysUsed = parseInt(data.sessionReplaysUsed || data.sessionsUsed || '0', 10);
        const planSessionLimit = parseInt(data.planSessionLimit || String(sessionLimit), 10);
        const sessionReplayPlanLimit = parseInt(data.sessionReplayPlanLimit || String(planSessionLimit), 10);
        const bonusSessionsActive = parseInt(data.bonusSessionsActive || '0', 10);
        return {
            teamId,
            sessionsUsed: sessionReplaysUsed,
            sessionsCaptured: parseInt(data.sessionsCaptured || data.sessionsUsed || '0', 10),
            sessionReplaysUsed,
            sessionLimit,
            sessionReplayLimit,
            planName: data.planName || 'unknown',
            planSessionLimit,
            sessionReplayPlanLimit,
            bonusSessionsActive: Number.isFinite(bonusSessionsActive) ? bonusSessionsActive : 0,
        };
    } catch (err) {
        logRedisOperationFailed('get_session_limit_cache', err, { teamId });
        return null;
    }
}

/**
 * Acquire a distributed lock for replay limit cache refresh
 * Returns true if lock acquired, false if another process holds it
 */
export async function acquireSessionLimitLock(
    teamId: string,
    period: string,
    lockTtlSeconds: number = 10
): Promise<boolean> {
    const redisClient = getRedis();
    const lockKey = `session_lock:${teamId}:${period}`;

    try {
        // NX = set if not exists, EX = expire in lockTtlSeconds
        const result = await redisClient.set(lockKey, '1', 'EX', lockTtlSeconds, 'NX');
        return result === 'OK';
    } catch (err) {
        logRedisOperationFailed('acquire_session_limit_lock', err, { teamId });
        return false;
    }
}

/**
 * Release the distributed lock for replay limit cache refresh
 */
export async function releaseSessionLimitLock(
    teamId: string,
    period: string
): Promise<void> {
    const redisClient = getRedis();
    const lockKey = `session_lock:${teamId}:${period}`;

    try {
        await redisClient.del(lockKey);
    } catch (err) {
        logRedisOperationFailed('release_session_limit_lock', err, { teamId });
    }
}

/**
 * Get replay limit cache with distributed locking to prevent race conditions
 * If cache miss and another process is refreshing, waits and retries
 * 
 * @param teamId - Team ID
 * @param period - Billing period (YYYY-MM)
 * @param fetchFromDb - Callback to fetch session data from database if cache miss and lock acquired
 * @param maxRetries - Maximum number of retries if lock is held by another process
 */
export async function getSessionLimitCacheWithLock(
    teamId: string,
    period: string,
    fetchFromDb: () => Promise<TeamSessionData>,
    maxRetries: number = 3
): Promise<TeamSessionData> {
    // Try cache first
    const cached = await getSessionLimitCache(teamId, period);
    if (cached) {
        return cached;
    }

    // Cache miss - try to acquire lock
    const lockAcquired = await acquireSessionLimitLock(teamId, period);

    if (!lockAcquired) {
        // Another process is refreshing, wait and retry
        if (maxRetries > 0) {
            await new Promise(r => setTimeout(r, 100));
            return getSessionLimitCacheWithLock(teamId, period, fetchFromDb, maxRetries - 1);
        }
        // Max retries exceeded, fall through to fetch from DB without caching
        logger.warn({ teamId, period }, 'Replay limit cache lock contention, fetching without cache');
        return fetchFromDb();
    }

    try {
        // Double-check cache after acquiring lock (another process may have populated it)
        const rechecked = await getSessionLimitCache(teamId, period);
        if (rechecked) {
            return rechecked;
        }

        // We hold the lock, fetch from DB and cache
        const sessionData = await fetchFromDb();
        await setSessionLimitCache(teamId, period, sessionData);
        return sessionData;
    } finally {
        await releaseSessionLimitLock(teamId, period);
    }
}

export async function setSessionLimitCache(
    teamId: string,
    period: string,
    sessionData: TeamSessionData,
    ttlSeconds: number = DEFAULT_SESSION_CACHE_TTL_SECONDS
): Promise<void> {
    const redisClient = getRedis();
    const key = `sessions:${teamId}:${period}`;

    try {
        const pipeline = redisClient.pipeline();
        pipeline.hset(key, 'cached', '1');
        pipeline.hset(key, 'sessionsUsed', sessionData.sessionsUsed.toString());
        pipeline.hset(key, 'sessionsCaptured', sessionData.sessionsCaptured.toString());
        pipeline.hset(key, 'sessionReplaysUsed', sessionData.sessionReplaysUsed.toString());
        pipeline.hset(key, 'sessionLimit', sessionData.sessionLimit.toString());
        pipeline.hset(key, 'sessionReplayLimit', sessionData.sessionReplayLimit.toString());
        pipeline.hset(key, 'planName', sessionData.planName);
        pipeline.hset(key, 'planSessionLimit', sessionData.planSessionLimit.toString());
        pipeline.hset(key, 'sessionReplayPlanLimit', sessionData.sessionReplayPlanLimit.toString());
        pipeline.hset(key, 'bonusSessionsActive', sessionData.bonusSessionsActive.toString());
        pipeline.expire(key, ttlSeconds);
        await pipeline.exec();
    } catch (err) {
        logRedisOperationFailed('set_session_limit_cache', err, { teamId });
    }
}

/**
 * Workspace cache - speeds up tab switching by avoiding DB hit on every workspace load
 * Key: workspace:{userId}:{teamId}:{projectId}:{workspaceKey}
 * TTL: 2 minutes; invalidated on save
 */
const WORKSPACE_CACHE_TTL_SECONDS = 120;

function workspaceCacheKey(userId: string, teamId: string, projectId: string, workspaceKey: string): string {
    return `workspace:${userId}:${teamId}:${projectId}:${workspaceKey}`;
}

export async function getWorkspaceCache(
    userId: string,
    teamId: string,
    projectId: string,
    workspaceKey: string
): Promise<string | null> {
    const redisClient = getRedis();
    const key = workspaceCacheKey(userId, teamId, projectId, workspaceKey);
    try {
        return await redisClient.get(key);
    } catch (err) {
        logRedisOperationFailed('get_workspace_cache', err, { userId, teamId });
        return null;
    }
}

export async function setWorkspaceCache(
    userId: string,
    teamId: string,
    projectId: string,
    workspaceKey: string,
    payload: string
): Promise<void> {
    const redisClient = getRedis();
    const key = workspaceCacheKey(userId, teamId, projectId, workspaceKey);
    try {
        await redisClient.setex(key, WORKSPACE_CACHE_TTL_SECONDS, payload);
    } catch (err) {
        logRedisOperationFailed('set_workspace_cache', err, { userId, teamId });
    }
}

export async function invalidateWorkspaceCache(
    userId: string,
    teamId: string,
    projectId: string,
    workspaceKey: string = 'default'
): Promise<void> {
    const redisClient = getRedis();
    const key = workspaceCacheKey(userId, teamId, projectId, workspaceKey);
    try {
        await redisClient.del(key);
    } catch (err) {
        logRedisOperationFailed('invalidate_workspace_cache', err, { userId, teamId });
    }
}

// =============================================================================
// Billing status cache
//
// checkBillingStatus() runs on every presign call for new sessions — one bare
// SELECT paymentFailedAt per request. Cache it for 60 s; Stripe webhooks fire
// syncTeamFromStripe which calls invalidateBillingStatusCache() so paid-failure
// events propagate within seconds.
// =============================================================================

const BILLING_STATUS_CACHE_TTL_SECONDS = 60;

export async function getBillingStatusCache(
    teamId: string
): Promise<{ canRecord: boolean; reason?: string } | null> {
    const redisClient = getRedis();
    const key = `billing:status:${teamId}`;
    try {
        const data = await redisClient.hgetall(key);
        if (!data || data.canRecord === undefined) return null;
        return {
            canRecord: data.canRecord === '1',
            reason: data.reason || undefined,
        };
    } catch (err) {
        logRedisOperationFailed('get_billing_status_cache', err, { teamId });
        return null;
    }
}

export async function setBillingStatusCache(
    teamId: string,
    status: { canRecord: boolean; reason?: string }
): Promise<void> {
    const redisClient = getRedis();
    const key = `billing:status:${teamId}`;
    try {
        const pipeline = redisClient.pipeline();
        pipeline.hset(key, 'canRecord', status.canRecord ? '1' : '0');
        if (status.reason) pipeline.hset(key, 'reason', status.reason);
        pipeline.expire(key, BILLING_STATUS_CACHE_TTL_SECONDS);
        await pipeline.exec();
    } catch (err) {
        logRedisOperationFailed('set_billing_status_cache', err, { teamId });
    }
}

export async function invalidateBillingStatusCache(teamId: string): Promise<void> {
    const redisClient = getRedis();
    const key = `billing:status:${teamId}`;
    try {
        await redisClient.del(key);
    } catch (err) {
        logRedisOperationFailed('invalidate_billing_status_cache', err, { teamId });
    }
}

/**
 * Invalidate team replay limit cache (call after billing updates or replay usage changes)
 */
export async function invalidateSessionLimitCache(
    teamId: string,
    period?: string
): Promise<void> {
    const redisClient = getRedis();
    const currentPeriod = period || `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;
    const key = `sessions:${teamId}:${currentPeriod}`;

    try {
        await redisClient.del(key);
        logger.debug({ teamId, period: currentPeriod }, 'Invalidated team replay limit cache');
    } catch (err) {
        logRedisOperationFailed('invalidate_session_limit_cache', err, { teamId });
    }
}

// =============================================================================
// Session hot-path caches
//
// findExistingProjectSession() queries the same sessions row on every presign
// call. A typical session uploads 50-200 chunks, each requiring a presign —
// that's 50-200 identical PK lookups. Keep a short-lived hydrated row for the
// presign hot path. A miss always requires a scoped database lookup.
// =============================================================================

const INGEST_SESSION_CACHE_TTL_SECONDS = 300; // 5 minutes
const INGEST_PROJECT_CACHE_TTL_SECONDS = 30; // 30 seconds

const CACHED_DATE_FIELDS = new Set([
    'acceptedAt',
    'billingCycleAnchor',
    'createdAt',
    'deletedAt',
    'endedAt',
    'explicitEndedAt',
    'expiresAt',
    'finalizedAt',
    'lastIngestActivityAt',
    'lastUsedAt',
    'paymentFailedAt',
    'recordingDeletedAt',
    'replayQuotaCountedAt',
    'startedAt',
    'stripeCurrentPeriodEnd',
    'stripeCurrentPeriodStart',
    'updatedAt',
]);

function reviveCachedRecord(raw: string): Record<string, unknown> | null {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    for (const [key, value] of Object.entries(parsed)) {
        if (!CACHED_DATE_FIELDS.has(key) || typeof value !== 'string') {
            continue;
        }

        const date = new Date(value);
        if (Number.isFinite(date.getTime())) {
            parsed[key] = date;
        }
    }
    return parsed;
}

function sessionExistsCacheKey(projectId: string, sessionId: string): string {
    return `ingest:session:${projectId}:${sessionId}`;
}

function ingestSessionCacheKey(projectId: string, sessionId: string): string {
    return `ingest:session:row:${projectId}:${sessionId}`;
}

function ingestProjectCacheKey(projectId: string): string {
    return `ingest:project:${projectId}`;
}

// Older pods may still have populated this flag during a rolling update.
export async function invalidateSessionExistsCache(projectId: string, sessionId: string): Promise<void> {
    const redisClient = getRedis();
    try {
        await redisClient.del(sessionExistsCacheKey(projectId, sessionId));
    } catch (err) {
        logRedisOperationFailed('invalidate_session_exists_cache', err, { projectId });
    }
}

export async function getIngestSessionCache(projectId: string, sessionId: string): Promise<Record<string, unknown> | null> {
    const redisClient = getRedis();
    try {
        const raw = await redisClient.get(ingestSessionCacheKey(projectId, sessionId));
        return raw ? reviveCachedRecord(raw) : null;
    } catch (err) {
        logRedisOperationFailed('get_ingest_session_cache', err, { projectId });
        return null;
    }
}

export async function setIngestSessionCache(projectId: string, session: Record<string, unknown>): Promise<void> {
    const sessionId = typeof session.id === 'string' ? session.id : null;
    if (!sessionId) return;

    const redisClient = getRedis();
    try {
        await redisClient.setex(ingestSessionCacheKey(projectId, sessionId), INGEST_SESSION_CACHE_TTL_SECONDS, JSON.stringify(session));
    } catch (err) {
        logRedisOperationFailed('set_ingest_session_cache', err, { projectId });
    }
}

export async function getIngestProjectCache(projectId: string): Promise<Record<string, unknown> | null> {
    const redisClient = getRedis();
    try {
        const raw = await redisClient.get(ingestProjectCacheKey(projectId));
        return raw ? reviveCachedRecord(raw) : null;
    } catch (err) {
        logRedisOperationFailed('get_ingest_project_cache', err, { projectId });
        return null;
    }
}

export async function setIngestProjectCache(projectId: string, project: Record<string, unknown>): Promise<void> {
    const redisClient = getRedis();
    try {
        await redisClient.setex(ingestProjectCacheKey(projectId), INGEST_PROJECT_CACHE_TTL_SECONDS, JSON.stringify(project));
    } catch (err) {
        logRedisOperationFailed('set_ingest_project_cache', err, { projectId });
    }
}

// =============================================================================
// Per-session artifact counter
//
// Backs the presign cap in services/ingestSessionArtifactCap.ts. Redis runs with
// `noeviction`, so both keys are always written together with a TTL.
// =============================================================================

function sessionArtifactCountKey(projectId: string, sessionId: string): string {
    return `ingest:session:artifacts:${projectId}:${sessionId}`;
}

function sessionArtifactCapLoggedKey(projectId: string, sessionId: string): string {
    return `ingest:session:artifact_cap_logged:${projectId}:${sessionId}`;
}

/**
 * Count one more accepted presign for a session and return the new total.
 *
 * INCR and EXPIRE run in one MULTI/EXEC, so the counter can never be left
 * without a TTL. The TTL slides: it restarts on every presign. Returns null when
 * Redis is unavailable or answers unexpectedly; callers must then fail open.
 */
export async function incrementSessionArtifactCount(
    projectId: string,
    sessionId: string,
    ttlSeconds: number,
): Promise<number | null> {
    const redisClient = getRedis();
    const key = sessionArtifactCountKey(projectId, sessionId);

    try {
        const results = await redisClient.multi().incr(key).expire(key, ttlSeconds).exec();
        const incrResult = results?.[0];
        const expireResult = results?.[1];
        if (!incrResult || incrResult[0] || !expireResult || expireResult[0]) {
            throw incrResult?.[0] ?? expireResult?.[0] ?? new Error('Redis MULTI returned no results');
        }
        const count = Number(incrResult[1]);
        return Number.isFinite(count) ? count : null;
    } catch (err) {
        logRedisOperationFailed('increment_session_artifact_count', err, { projectId });
        return null;
    }
}

/**
 * Claim the one "cap tripped" log line for a session (SET NX with a TTL).
 * Returns true for the single caller that should log; false otherwise,
 * including when Redis is unavailable (better silent than a log per request).
 */
export async function claimSessionArtifactCapLog(
    projectId: string,
    sessionId: string,
    ttlSeconds: number,
): Promise<boolean> {
    const redisClient = getRedis();
    try {
        const result = await redisClient.set(sessionArtifactCapLoggedKey(projectId, sessionId), '1', 'EX', ttlSeconds, 'NX');
        return result === 'OK';
    } catch (err) {
        logRedisOperationFailed('claim_session_artifact_cap_log', err, { projectId });
        return false;
    }
}

// =============================================================================
// S3 endpoint cache
//
// getEndpointForProject() runs a SELECT on storage_endpoints on every presign.
// Endpoints rarely change (only when storage configuration is updated). Cache
// per projectId for 10 minutes. No explicit invalidation needed — stale for
// 10 min is completely safe for storage routing.
// =============================================================================

const ENDPOINT_CACHE_TTL_SECONDS = 600; // 10 minutes

function endpointCacheKey(projectId: string): string {
    return `endpoint:project:${projectId}`;
}

export async function getEndpointCache(projectId: string): Promise<Record<string, unknown> | null> {
    const redisClient = getRedis();
    try {
        const raw = await redisClient.get(endpointCacheKey(projectId));
        if (!raw) return null;
        return JSON.parse(raw) as Record<string, unknown>;
    } catch (err) {
        logRedisOperationFailed('get_endpoint_cache', err, { projectId });
        return null;
    }
}

export async function setEndpointCache(projectId: string, endpoint: Record<string, unknown>): Promise<void> {
    const redisClient = getRedis();
    try {
        await redisClient.setex(endpointCacheKey(projectId), ENDPOINT_CACHE_TTL_SECONDS, JSON.stringify(endpoint));
    } catch (err) {
        logRedisOperationFailed('set_endpoint_cache', err, { projectId });
    }
}

function sessionEndpointCacheKey(projectId: string, sessionId: string): string {
    return `endpoint:session:${projectId}:${sessionId}`;
}

function endpointByIdCacheKey(endpointId: string): string {
    return `endpoint:id:${endpointId}`;
}

export async function getSessionEndpointCache(projectId: string, sessionId: string): Promise<Record<string, unknown> | null> {
    const redisClient = getRedis();
    try {
        const raw = await redisClient.get(sessionEndpointCacheKey(projectId, sessionId));
        if (!raw) return null;
        return JSON.parse(raw) as Record<string, unknown>;
    } catch (err) {
        logRedisOperationFailed('get_session_endpoint_cache', err, { projectId });
        return null;
    }
}

export async function setSessionEndpointCache(projectId: string, sessionId: string, endpoint: Record<string, unknown>): Promise<void> {
    const redisClient = getRedis();
    try {
        await redisClient.setex(sessionEndpointCacheKey(projectId, sessionId), ENDPOINT_CACHE_TTL_SECONDS, JSON.stringify(endpoint));
    } catch (err) {
        logRedisOperationFailed('set_session_endpoint_cache', err, { projectId });
    }
}

export async function invalidateSessionEndpointCache(projectId: string, sessionId: string): Promise<void> {
    const redisClient = getRedis();
    try {
        await redisClient.del(sessionEndpointCacheKey(projectId, sessionId));
    } catch (err) {
        logRedisOperationFailed('invalidate_session_endpoint_cache', err, { projectId });
    }
}

export async function getEndpointByIdCache(endpointId: string): Promise<Record<string, unknown> | null> {
    const redisClient = getRedis();
    try {
        const raw = await redisClient.get(endpointByIdCacheKey(endpointId));
        if (!raw) return null;
        return JSON.parse(raw) as Record<string, unknown>;
    } catch (err) {
        logRedisOperationFailed('get_endpoint_by_id_cache', err, { endpointId });
        return null;
    }
}

export async function setEndpointByIdCache(endpointId: string, endpoint: Record<string, unknown>): Promise<void> {
    const redisClient = getRedis();
    try {
        await redisClient.setex(endpointByIdCacheKey(endpointId), ENDPOINT_CACHE_TTL_SECONDS, JSON.stringify(endpoint));
    } catch (err) {
        logRedisOperationFailed('set_endpoint_by_id_cache', err, { endpointId });
    }
}

// =============================================================================
// Stripe subscription cache
//
// getTeamSubscription() makes a live Stripe API call (100-300ms) on every
// replay-limit cache miss (~every 5 min per active team). Cache the resolved
// plan info for 5 minutes. Invalidated by syncTeamFromStripe when subscription
// status changes (payment events, upgrades, cancellations).
// =============================================================================

const STRIPE_SUB_CACHE_TTL_SECONDS = 300; // 5 minutes

function stripeSubCacheKey(teamId: string): string {
    return `stripe:sub:${teamId}`;
}

export async function getStripeSubscriptionCache(teamId: string): Promise<Record<string, unknown> | null> {
    const redisClient = getRedis();
    try {
        const raw = await redisClient.get(stripeSubCacheKey(teamId));
        if (!raw) return null;
        return JSON.parse(raw) as Record<string, unknown>;
    } catch (err) {
        logRedisOperationFailed('get_stripe_sub_cache', err, { teamId });
        return null;
    }
}

export async function setStripeSubscriptionCache(teamId: string, plan: Record<string, unknown>): Promise<void> {
    const redisClient = getRedis();
    try {
        await redisClient.setex(stripeSubCacheKey(teamId), STRIPE_SUB_CACHE_TTL_SECONDS, JSON.stringify(plan));
    } catch (err) {
        logRedisOperationFailed('set_stripe_sub_cache', err, { teamId });
    }
}

export async function invalidateStripeSubscriptionCache(teamId: string): Promise<void> {
    const redisClient = getRedis();
    try {
        await redisClient.del(stripeSubCacheKey(teamId));
    } catch (err) {
        logRedisOperationFailed('invalidate_stripe_sub_cache', err, { teamId });
    }
}

// =============================================================================
// Billing period cache
//
// checkAndEnforceSessionLimit() SELECTs teams just to get billingCycleAnchor
// + stripeCurrentPeriodStart/End so it can compute the billing period string
// used as the replay-limit cache key. The period only changes once a month
// at billing renewal. Cache it for 1 hour. Invalidated by syncTeamFromStripe
// when billing period dates change.
// =============================================================================

const BILLING_PERIOD_CACHE_TTL_SECONDS = 3600; // 1 hour

function billingPeriodCacheKey(teamId: string): string {
    return `billing:period:${teamId}`;
}

export async function getBillingPeriodCache(teamId: string): Promise<string | null> {
    const redisClient = getRedis();
    try {
        return await redisClient.get(billingPeriodCacheKey(teamId));
    } catch (err) {
        logRedisOperationFailed('get_billing_period_cache', err, { teamId });
        return null;
    }
}

export async function setBillingPeriodCache(teamId: string, period: string): Promise<void> {
    const redisClient = getRedis();
    try {
        await redisClient.setex(billingPeriodCacheKey(teamId), BILLING_PERIOD_CACHE_TTL_SECONDS, period);
    } catch (err) {
        logRedisOperationFailed('set_billing_period_cache', err, { teamId });
    }
}

export async function invalidateBillingPeriodCache(teamId: string): Promise<void> {
    const redisClient = getRedis();
    try {
        await redisClient.del(billingPeriodCacheKey(teamId));
    } catch (err) {
        logRedisOperationFailed('invalidate_billing_period_cache', err, { teamId });
    }
}

export async function closeRedis(): Promise<void> {
    if (redis) {
        await redis.quit();
        redis = null;
        isConnected = false;
    }
}

process.on('beforeExit', closeRedis);
