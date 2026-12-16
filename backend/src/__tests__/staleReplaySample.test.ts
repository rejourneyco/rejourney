import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

const mocks = vi.hoisted(() => ({
    get: vi.fn(),
    set: vi.fn(),
    execute: vi.fn(),
    transaction: vi.fn(),
    warn: vi.fn(),
    counts: vi.fn(),
}));
vi.mock('../db/redis.js', () => ({ getRedis: () => ({ get: mocks.get, set: mocks.set }) }));
vi.mock('../db/client.js', () => ({ db: { transaction: mocks.transaction } }));
vi.mock('../logger.js', () => ({ logger: { warn: mocks.warn, debug: vi.fn(), error: vi.fn() } }));
vi.mock('../services/ingestUploadRelay.js', () => ({ ABANDONED_ARTIFACT_TTL_MS: 600_000 }));
vi.mock('../services/artifactBullQueue.js', () => ({
    getIngestQueueCounts: mocks.counts,
    getReplayQueueCounts: mocks.counts,
    getFlushQueueCounts: mocks.counts,
    getSessionEffectsQueueCounts: mocks.counts,
    getSessionEventRollupQueueCounts: mocks.counts,
}));

import { readStaleReplaySample } from '../services/staleReplaySample.js';
import { buildQueueHealthWorkerMetrics, checkQueueHealth } from '../services/monitoring.js';

const key = 'monitoring:stale-replay:v1';
const client = { get: mocks.get, set: mocks.set } as unknown as Parameters<typeof readStaleReplaySample>[0];
const sample = { count: 31, oldestAge: 713, sampledAt: Date.parse('2026-12-15T19:02:00Z') };
const cached = new Map<string, string>();

beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(sample.sampledAt);
    cached.clear();
    mocks.get.mockImplementation(async k => cached.get(k) ?? null);
    mocks.set.mockImplementation(async (k, value, _ex, _seconds, nx) => {
        if (nx === 'NX' && cached.has(k)) return null;
        cached.set(k, value);
        return 'OK';
    });
    mocks.counts.mockResolvedValue({ waiting: 8, delayed: 1, active: 3, failed: 0 });
    mocks.transaction.mockImplementation(async callback => callback({ execute: mocks.execute }));
    mocks.execute.mockResolvedValueOnce({}).mockResolvedValue({ rows: [{ stale_count: 31, oldest_age_seconds: 713 }] });
});
afterEach(() => { vi.useRealTimers(); });

describe('worker heartbeat replay diagnostic', () => {
    it('only one cold worker counts pending replays and the query is bounded', async () => {
        const values = await Promise.all(Array.from({ length: 15 }, () => readStaleReplaySample(client, 600)));
        expect(values.every(value => value === null)).toBe(true);
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.transaction).toHaveBeenCalledTimes(1);
        expect(mocks.set).toHaveBeenCalledWith(key + ':sampling', '1', 'EX', 30, 'NX');
        const dialect = new PgDialect();
        const [timeout, count] = mocks.execute.mock.calls.map(([q]) => dialect.sqlToQuery(q));
        expect(timeout.sql).toContain("SET LOCAL statement_timeout = '5s'");
        expect(count.sql).toContain("kind IN ('screenshots', 'hierarchy', 'rrweb')");
        expect(count.params).toEqual([600]);
        expect(await readStaleReplaySample(client, 600)).toEqual(sample);
        expect(mocks.transaction).toHaveBeenCalledTimes(1);
    });

    it('reports live queue counts without waiting for a slow database', async () => {
        let finish!: () => void;
        mocks.transaction.mockImplementationOnce(() => new Promise(resolve => {
            finish = () => resolve({ rows: [{ stale_count: 31, oldest_age_seconds: 713 }] });
        }));
        const result = await checkQueueHealth();
        expect(result).toMatchObject({ pendingJobs: 18, status: 'degraded', stalePendingReplayArtifacts: null });
        const metrics = buildQueueHealthWorkerMetrics(result);
        expect(metrics.some(m => m.name.endsWith('stale_pending_replay_artifacts'))).toBe(false);
        expect(metrics.find(m => m.name.endsWith('sample_timestamp_seconds'))?.value).toBe(0);
        finish();
        await vi.advanceTimersByTimeAsync(0);
        expect(await readStaleReplaySample(client, 600)).toEqual(sample);
    });

    it('uses a recent sample during a timeout without refreshing it indefinitely', async () => {
        cached.set(key, JSON.stringify(sample));
        vi.advanceTimersByTime(31_000);
        mocks.transaction.mockRejectedValueOnce(new Error('timeout'));
        expect(await readStaleReplaySample(client, 600)).toEqual(sample);
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.warn).toHaveBeenCalledOnce();
        vi.advanceTimersByTime(150_000);
        expect(await readStaleReplaySample(client, 600)).toBeNull();
    });

    it('does not fan out SQL on Redis failure or mask real failed work', async () => {
        mocks.set.mockRejectedValue(new Error('Redis unavailable'));
        mocks.counts.mockResolvedValue({ waiting: 8, delayed: 1, active: 3, failed: 2 });
        expect(await checkQueueHealth()).toMatchObject({ status: 'critical', pendingJobs: 18 });
        expect(mocks.transaction).not.toHaveBeenCalled();
    });

    it('distinguishes zero unfinished uploads from an unknown count', async () => {
        cached.set(key, JSON.stringify({ ...sample, count: 0, oldestAge: null }));
        const result = await checkQueueHealth();
        expect(result).toMatchObject({ status: 'healthy', stalePendingReplayArtifacts: 0 });
        expect(buildQueueHealthWorkerMetrics(result).find(m => m.name.endsWith('stale_pending_replay_artifacts'))?.value).toBe(0);
        expect(mocks.transaction).not.toHaveBeenCalled();
    });
});
