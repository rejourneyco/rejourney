import { sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import type { getRedis } from '../db/redis.js';
import { logger } from '../logger.js';

type Cache = Pick<ReturnType<typeof getRedis>, 'get' | 'set'>;
type Sample = { count: number; oldestAge: number | null; sampledAt: number };
const KEY = 'monitoring:stale-replay:v1';
const INTERVAL_SECONDS = 30;
const EXPIRE_SECONDS = 180;

async function measure(redis: Cache, cutoffSeconds: number) {
    // Keep the reservation for this interval even on a timeout. Concurrent
    // cold heartbeats must not all rescan the pending-artifact index.
    if (await redis.set(KEY + ':sampling', '1', 'EX', INTERVAL_SECONDS, 'NX') !== 'OK') return;
    const sampledAt = Date.now();
    const result = await db.transaction(async tx => {
        await tx.execute(sql`SET LOCAL statement_timeout = '5s'`);
        return tx.execute(sql`
            SELECT COUNT(*)::int AS stale_count,
                   EXTRACT(EPOCH FROM (NOW() - MIN(created_at)))::float AS oldest_age_seconds
            FROM recording_artifacts
            WHERE status = 'pending'
              AND upload_completed_at IS NULL
              AND kind IN ('screenshots', 'hierarchy', 'rrweb')
              AND created_at <= NOW() - (${cutoffSeconds} * interval '1 second')
        `);
    });
    const row = result.rows[0];
    if (!row || Date.now() - sampledAt >= INTERVAL_SECONDS * 1000) return;
    const next: Sample = {
        count: Number(row.stale_count),
        oldestAge: row.oldest_age_seconds == null ? null : Number(row.oldest_age_seconds),
        sampledAt,
    };
    await redis.set(KEY, JSON.stringify(next), 'EX', EXPIRE_SECONDS);
}

function readSample(raw: string | null): Sample | null {
    if (!raw) return null;
    try {
        const value: Sample = JSON.parse(raw);
        const age = Date.now() - value.sampledAt;
        return Number.isSafeInteger(value.count) && value.count >= 0
            && Number.isFinite(value.sampledAt) && age >= 0 && age < EXPIRE_SECONDS * 1000
            && (value.oldestAge == null || Number.isFinite(value.oldestAge))
            ? value : null;
    } catch {
        return null;
    }
}

// A historical replay diagnostic must never delay a worker tick or obscure
// live BullMQ counts. Unknown is distinct from zero unfinished uploads.
export async function readStaleReplaySample(redis: Cache, cutoffSeconds: number) {
    const sample = readSample(await redis.get(KEY).catch(() => null));
    if (!sample || Date.now() - sample.sampledAt >= INTERVAL_SECONDS * 1000) {
        void measure(redis, cutoffSeconds).catch(err => {
            logger.warn({ err }, 'queue_health.stale_replay_sample_failed');
        });
    }
    return sample;
}
