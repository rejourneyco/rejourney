/**
 * Stats Aggregator Job
 * 
 * Handles daily product analytics rollups at midnight UTC.
 */

import { pendingRollupDates } from '../utils/rollupCalendar.js';
import { snapshotActivityDay } from '../services/activitySnapshots.js';
import { sql } from 'drizzle-orm';
import { db, projects, sessions } from '../db/client.js';
import { getRedis } from '../db/redis.js';
import { logger } from '../logger.js';
import { pingWorker } from '../services/monitoring.js';
import { writeProductAnalyticsDailyRollupInputToClickHouse } from '../services/clickhouseProductRollupsSink.js';
import {
    queryProductDailyStatsFromClickHouse,
    queryProductDailyUniqueUserCountFromClickHouse,
} from '../services/productRollupsClickHouse.js';
import { gradeEngagementByDay, type EngagementSegmentCounts } from '../services/engagementSegments.js';
import { regradeEngagementRollups } from '../services/engagementRollupRegrade.js';
import { regradeActivityIdentity } from '../services/activityIdentityRegrade.js';
import { regradeIssueIdentity } from '../services/issueIdentityRegrade.js';
import { protectUniqueUserCountAfterIdentityScrub } from '../services/rollupIdentityProtection.js';
import { dailySessionStats } from '../services/dailySessionStats.js';
import { streamDailySessions } from '../services/dailySessions.js';
import {
    acquireRedisLease,
    releaseRedisLease,
    startRedisLeaseRenewal,
    type RedisLease,
    type RedisLeaseRenewal,
} from '../services/redisLease.js';

// Track last run time
let lastRunTime: Date | null = null;
let lastDailyRollupTime: Date | null = null;
let isRunning = false;

const redis = getRedis();
const STATS_AGGREGATION_LEASE_KEY = 'lock:stats-aggregation';
const WRITE_STATS_WATERMARK_SCRIPT = `
if redis.call('get', KEYS[1]) ~= ARGV[1] then
    return 0
end
redis.call('set', KEYS[2], ARGV[2])
redis.call('set', KEYS[3], ARGV[3])
return 1
`;

export type StatsAggregationLeaseResult = 'completed' | 'busy' | 'lease_lost';
export type StatsBackfillStartResult = 'started' | 'busy' | 'lease_lost';

type StatsAggregationLeaseGuard = {
    lease: RedisLease;
    renewal: RedisLeaseRenewal;
};

export function resolveStatsAggregationLeaseTtlMs(
    raw = process.env.RJ_STATS_AGGREGATION_LEASE_TTL_MS,
): number {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return 15 * 60_000;
    return Math.max(60_000, Math.min(6 * 60 * 60_000, Math.floor(parsed)));
}

async function acquireStatsAggregationLeaseGuard(): Promise<StatsAggregationLeaseGuard | null> {
    const lease = await acquireRedisLease(
        redis,
        STATS_AGGREGATION_LEASE_KEY,
        resolveStatsAggregationLeaseTtlMs(),
    );
    if (!lease) return null;

    const renewal = startRedisLeaseRenewal(redis, lease, {
        onError: (err) => {
            logger.error({ err }, 'Failed to renew stats aggregation lease');
        },
        onLeaseLost: () => {
            logger.error('Stats aggregation lease was lost while the job was running');
        },
    });

    return { lease, renewal };
}

async function releaseStatsAggregationLeaseGuard(guard: StatsAggregationLeaseGuard): Promise<void> {
    guard.renewal.stop();
    await releaseRedisLease(redis, guard.lease).catch((err) => {
        logger.warn({ err }, 'Failed to release stats aggregation lease');
    });
}

async function writeStatsSchedulerWatermark(
    lease: RedisLease,
    completedAt: Date,
    rolledUpDate: string,
): Promise<boolean> {
    const result = await redis.eval(
        WRITE_STATS_WATERMARK_SCRIPT,
        3,
        lease.key,
        'stats:daily_rollup:last_run',
        'stats:daily_rollup:last_rolled_up_date',
        lease.token,
        completedAt.toISOString(),
        rolledUpDate,
    );
    return Number(result) === 1;
}

async function resolveUniqueUserCountForRollup(params: {
    projectId: string;
    date: string;
    computedUniqueUserCount: number;
    identityScrubbedSessionCount: number;
}): Promise<{ uniqueUserCount: number; source: string }> {
    if (params.identityScrubbedSessionCount <= 0) {
        return { uniqueUserCount: params.computedUniqueUserCount, source: 'stats_aggregator' };
    }

    let existingUniqueUserCount: number | null = null;
    try {
        existingUniqueUserCount = await queryProductDailyUniqueUserCountFromClickHouse({
            projectId: params.projectId,
            date: params.date,
        });
    } catch (err) {
        logger.warn({
            err,
            projectId: params.projectId,
            date: params.date,
        }, 'Failed to read existing unique-user rollup before identity-scrub protection');
    }

    const protectedCount = protectUniqueUserCountAfterIdentityScrub({
        computedUniqueUserCount: params.computedUniqueUserCount,
        existingUniqueUserCount,
        identityScrubbedSessionCount: params.identityScrubbedSessionCount,
    });

    if (protectedCount.preservedExisting) {
        logger.info({
            projectId: params.projectId,
            date: params.date,
            computedUniqueUserCount: params.computedUniqueUserCount,
            existingUniqueUserCount,
            identityScrubbedSessionCount: params.identityScrubbedSessionCount,
        }, 'Preserved existing daily unique-user rollup after session identity scrub');
    }

    return {
        uniqueUserCount: protectedCount.uniqueUserCount,
        source: protectedCount.preservedExisting ? 'stats_aggregator_identity_preserved' : 'stats_aggregator',
    };
}

/**
 * Retention-graded user counts for the day (see services/engagementSegments). Once
 * sessions lose their identity to the scrub they can no longer be graded, so a
 * recompute after the scrub keeps the counts stored while identities were intact.
 */
async function resolveEngagementSegmentsForRollup(params: {
    projectId: string;
    date: string;
    identityScrubbedSessionCount: number;
}): Promise<EngagementSegmentCounts> {
    if (params.identityScrubbedSessionCount > 0) {
        try {
            const [existing] = await queryProductDailyStatsFromClickHouse({
                projectIds: [params.projectId],
                startDate: params.date,
                endDate: params.date,
                includeDimensions: false,
            });
            if (existing) {
                return {
                    bouncers: existing.totalBouncers,
                    casuals: existing.totalCasuals,
                    explorers: existing.totalExplorers,
                    loyalists: existing.totalLoyalists,
                };
            }
        } catch (err) {
            logger.warn({ err, projectId: params.projectId, date: params.date }, 'Failed to read existing engagement rollup before identity-scrub protection');
        }
    }
    const [graded] = await gradeEngagementByDay({ projectIds: [params.projectId], fromDate: params.date, toDate: params.date });
    return graded ?? { bouncers: 0, casuals: 0, explorers: 0, loyalists: 0 };
}

/**
 * Compute daily stats rollup for a specific project and date
 */
async function computeDailyRollup(projectId: string, date: Date): Promise<void> {
    const startOfDay = new Date(date);
    startOfDay.setUTCHours(0, 0, 0, 0);
    const endOfDay = new Date(date);
    endOfDay.setUTCHours(23, 59, 59, 999);

    const dateStr = startOfDay.toISOString().split('T')[0]; // YYYY-MM-DD

    try {
        await snapshotActivityDay(projectId, dateStr);
        const stats = dailySessionStats();
        await streamDailySessions(projectId, startOfDay, endOfDay, stats.add);
        const { computedUniqueUserCount, identityScrubbedSessionCount, metrics } = stats.finish();
        const { totalSessions } = metrics;
        if (totalSessions === 0) {
            logger.debug({ projectId, date: dateStr }, 'No sessions for daily rollup');
            return;
        }

        const uniqueUserRollup = await resolveUniqueUserCountForRollup({
            projectId,
            date: dateStr,
            computedUniqueUserCount,
            identityScrubbedSessionCount,
        });
        const engagementSegments = await resolveEngagementSegmentsForRollup({
            projectId,
            date: dateStr,
            identityScrubbedSessionCount,
        });

        await writeProductAnalyticsDailyRollupInputToClickHouse({
            projectId,
            date: dateStr,
            ...metrics,
            totalBouncers: engagementSegments.bouncers,
            totalCasuals: engagementSegments.casuals,
            totalExplorers: engagementSegments.explorers,
            totalLoyalists: engagementSegments.loyalists,
            uniqueUserCount: uniqueUserRollup.uniqueUserCount,
            source: uniqueUserRollup.source,
        });

        logger.debug({ projectId, date: dateStr, totalSessions }, 'Daily rollup completed');
    } catch (err) {
        logger.error({ err, projectId, date: dateStr }, 'Failed to compute daily rollup');
        throw err;
    }
}

/**
 * Run daily rollup for all projects for a specific date
 */
async function runDailyRollupWhileLeaseHeld(
    date: Date | undefined,
    leaseSignal: AbortSignal,
    writeSchedulerWatermark: boolean,
    lease?: RedisLease,
): Promise<boolean> {
    const targetDate = date || new Date(Date.now() - 24 * 60 * 60 * 1000); // Yesterday by default

    logger.info({ date: targetDate.toISOString() }, 'Starting daily rollup');

    try {
        if (leaseSignal.aborted) return false;

        // Include recently active projects so idle days still get activity snapshots.
        const startOfDay = new Date(targetDate);
        startOfDay.setUTCHours(0, 0, 0, 0);
        const endOfDay = new Date(targetDate);
        endOfDay.setUTCHours(23, 59, 59, 999);

        // Probe the project/time index once per project. Grouping the entire
        // month of session rows could time out before processing a single day.
        const firstDay = new Date(startOfDay.getTime() - 29 * 86_400_000);
        const projectsWithSessions = await db
            .select({ projectId: projects.id })
            .from(projects)
            .where(sql`EXISTS (
                SELECT 1 FROM ${sessions}
                WHERE ${sessions.projectId} = ${projects.id}
                  AND ${sessions.startedAt} >= ${firstDay}
                  AND ${sessions.startedAt} <= ${endOfDay}
            )`)
            .orderBy(projects.id);

        const projectIds = projectsWithSessions.map(p => p.projectId);
        logger.info({ projectCount: projectIds.length, date: targetDate.toISOString() }, 'Projects for daily rollup');

        if (leaseSignal.aborted) return false;

        // Bound simultaneous queries and the retained identity and percentile
        // data for active projects on each API pod.
        const batchSize = 3;
        for (let i = 0; i < projectIds.length; i += batchSize) {
            if (leaseSignal.aborted) return false;
            const batch = projectIds.slice(i, i + batchSize);
            const results = await Promise.allSettled(batch.map(pid => computeDailyRollup(pid, targetDate)));
            const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
            if (failures.length > 0) {
                throw new AggregateError(
                    failures.map((failure) => failure.reason),
                    `Daily rollup failed for ${failures.length} project(s) in batch`,
                );
            }
            if (leaseSignal.aborted) return false;
        }

        if (leaseSignal.aborted) return false;

        // Historic one-off and backfill runs must not move the scheduler's
        // watermark backwards (or to an arbitrary requested date).
        if (writeSchedulerWatermark) {
            if (!lease) {
                throw new Error('Stats scheduler watermark requires an active lease');
            }
            const completedAt = new Date();
            const rolledUpDateStr = targetDate.toISOString().split('T')[0];

            // Check ownership and write both markers in one Redis turn. A late
            // reconnect from an expired owner therefore cannot overwrite the
            // current scheduler's watermark.
            const wroteWatermark = await writeStatsSchedulerWatermark(
                lease,
                completedAt,
                rolledUpDateStr,
            );
            if (!wroteWatermark) return false;
            if (leaseSignal.aborted) return false;
            lastDailyRollupTime = completedAt;
        }

        logger.info({ projectCount: projectIds.length }, 'Daily rollup completed');
        return true;
    } catch (err) {
        logger.error({ err }, 'Daily rollup failed');
        throw err;
    }
}

/**
 * Run one rollup while contending with scheduled and backfill work on the
 * shared distributed lease. An explicit date is historical and does not move
 * the scheduler watermark; the default-yesterday run does.
 */
export async function runDailyRollup(date?: Date): Promise<StatsAggregationLeaseResult> {
    const guard = await acquireStatsAggregationLeaseGuard();
    if (!guard) return 'busy';

    try {
        if (guard.renewal.signal.aborted) return 'lease_lost';
        const completed = await runDailyRollupWhileLeaseHeld(
            date,
            guard.renewal.signal,
            date === undefined,
            guard.lease,
        );
        return completed && !guard.renewal.signal.aborted ? 'completed' : 'lease_lost';
    } finally {
        await releaseStatsAggregationLeaseGuard(guard);
    }
}

/**
 * Backfill daily stats for the last N days
 */
export async function backfillDailyStats(days: number, leaseSignal: AbortSignal): Promise<boolean> {
    logger.info({ days }, 'Starting daily stats backfill');

    const baseDate = new Date();
    for (let i = 1; i <= days; i++) {
        if (leaseSignal.aborted) return false;
        const date = new Date(baseDate);
        date.setUTCDate(date.getUTCDate() - i);
        const completed = await runDailyRollupWhileLeaseHeld(date, leaseSignal, false);
        if (!completed || leaseSignal.aborted) return false;
    }

    logger.info({ days }, 'Daily stats backfill completed');
    return true;
}

/**
 * Acquire the shared lease before acknowledging an asynchronous backfill.
 * The background task owns and releases that guard in all outcomes.
 */
export async function startBackfillDailyStats(days: number): Promise<StatsBackfillStartResult> {
    const guard = await acquireStatsAggregationLeaseGuard();
    if (!guard) return 'busy';
    if (guard.renewal.signal.aborted) {
        await releaseStatsAggregationLeaseGuard(guard);
        return 'lease_lost';
    }

    void (async () => {
        try {
            const completed = await backfillDailyStats(days, guard.renewal.signal);
            if (!completed) {
                logger.warn('Stopped daily stats backfill after losing its distributed lease');
            }
        } catch (err) {
            logger.error({ err }, 'Backfill failed');
        } finally {
            await releaseStatsAggregationLeaseGuard(guard);
        }
    })();

    return 'started';
}




/**
 * Check if daily rollup should run (once per day at midnight UTC)
 */
async function shouldRunDailyRollup(): Promise<boolean> {
    const now = new Date();
    const todayDate = now.toISOString().split('T')[0];

    try {
        const lastComplete = await redis.get('stats:daily_rollup:last_rolled_up_date');
        if (lastComplete) return pendingRollupDates(lastComplete, now).length > 0;
        const lastRunStr = await redis.get('stats:daily_rollup:last_run');
        if (lastRunStr) {
            const lastRunDate = new Date(lastRunStr).toISOString().split('T')[0];
            if (lastRunDate === todayDate) {
                return false; // Already ran today
            }
        }
    } catch (err) {
        logger.error({ err }, 'Failed to check last rollup time from Redis');
        // Fallback to memory
        if (lastDailyRollupTime) {
            const lastRunDate = lastDailyRollupTime.toISOString().split('T')[0];
            if (lastRunDate === todayDate) {
                return false;
            }
        }
    }

    return true;
}

/**
 * Run the aggregation job (primarily handles daily rollup)
 */
export async function runStatsAggregation(): Promise<void> {
    if (isRunning) {
        logger.warn('Stats aggregation already running, skipping');
        return;
    }

    isRunning = true;
    const startTime = Date.now();
    let leaseGuard: StatsAggregationLeaseGuard | null = null;

    try {
        leaseGuard = await acquireStatsAggregationLeaseGuard();
        if (!leaseGuard) {
            logger.debug('Stats aggregation lease is held by another replica, skipping');
            return;
        }

        if (leaseGuard.renewal.signal.aborted) return;

        // Check if daily rollup should run
        if (await shouldRunDailyRollup()) {
            if (leaseGuard.renewal.signal.aborted) return;
            logger.info('Triggering daily rollup');
            const pending = pendingRollupDates(await redis.get('stats:daily_rollup:last_rolled_up_date'));
            for (const date of pending) {
                const completed = await runDailyRollupWhileLeaseHeld(
                    date, leaseGuard.renewal.signal, true, leaseGuard.lease,
                );
                if (!completed) return;
            }
        }

        if (leaseGuard.renewal.signal.aborted) {
            logger.warn('Stopped stats aggregation after losing its distributed lease');
            return;
        }

        const rolledUpThrough = await redis.get('stats:daily_rollup:last_rolled_up_date');
        if (rolledUpThrough) {
            await regradeEngagementRollups({ signal: leaseGuard.renewal.signal, throughDate: rolledUpThrough });
            await regradeActivityIdentity({ signal: leaseGuard.renewal.signal, throughDate: rolledUpThrough });
            await regradeIssueIdentity({ signal: leaseGuard.renewal.signal });
        }

        const duration = Date.now() - startTime;
        lastRunTime = new Date();
        logger.debug({ duration }, 'Stats aggregation completed');

        // Send heartbeat on successful run
        await pingWorker('statsAggregator', 'up', `duration=${duration}ms`);
    } catch (err) {
        logger.error({ err }, 'Stats aggregation failed');
        await pingWorker('statsAggregator', 'down', String(err)).catch(() => { });
    } finally {
        if (leaseGuard) {
            await releaseStatsAggregationLeaseGuard(leaseGuard);
        }
        isRunning = false;
    }
}


/**
 * Start the cron job (runs every 5 minutes)
 */
let intervalHandle: ReturnType<typeof setInterval> | null = null;
let initialTimeoutHandle: ReturnType<typeof setTimeout> | null = null;

export function startStatsAggregationJob(): void {
    if (intervalHandle || initialTimeoutHandle) {
        logger.warn('Stats aggregation job already started');
        return;
    }

    const INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

    // Run immediately on startup
    initialTimeoutHandle = setTimeout(() => {
        initialTimeoutHandle = null;
        runStatsAggregation().catch((err) => {
            logger.error({ err }, 'Initial stats aggregation failed');
        });
    }, 10000); // Wait 10 seconds after startup

    // Then run every 5 minutes
    intervalHandle = setInterval(() => {
        runStatsAggregation().catch((err) => {
            logger.error({ err }, 'Scheduled stats aggregation failed');
        });
    }, INTERVAL_MS);

    logger.info({ intervalMs: INTERVAL_MS }, 'Stats aggregation job started');
}

export function stopStatsAggregationJob(): void {
    if (initialTimeoutHandle) {
        clearTimeout(initialTimeoutHandle);
        initialTimeoutHandle = null;
    }
    if (intervalHandle) {
        clearInterval(intervalHandle);
        intervalHandle = null;
    }
    logger.info('Stats aggregation job stopped');
}

export function getStatsJobStatus(): { lastRunTime: Date | null; lastDailyRollupTime: Date | null; isRunning: boolean } {
    return { lastRunTime, lastDailyRollupTime, isRunning };
}
