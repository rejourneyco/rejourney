import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createPgliteHarness, type PgliteHarness, PGLITE_START_TIMEOUT_MS } from './helpers/pgliteHarness.js';
import { alertSettings, sessionMetrics, sessions } from '../db/schema.js';
import type { StabilityTrend } from '../services/stabilityTrends.js';

const state = vi.hoisted(() => ({ pg: null as PgliteHarness | null, query: vi.fn() }));
vi.mock('../db/client.js', async () => ({ ...await import('../db/schema.js'), db: state.pg!.db }));
vi.mock('../db/clickhouse.js', () => ({
    getClickHouseClient: () => ({ query: state.query }),
    isClickHouseReadsEnabled: () => true,
}));
vi.mock('../db/redis.js', () => ({}));
vi.mock('../services/alertService.js', () => ({}));
vi.mock('../services/monitoring.js', () => ({}));
vi.mock('../logger.js', () => ({ logger: { warn: vi.fn() } }));

const end = new Date('2026-11-15T12:00:00Z');
const hoursAgo = (hours: number) => new Date(end.getTime() - 3_600_000 * hours);
let pg: PgliteHarness;
let first: string;
let second: string;
let collect: typeof import('../worker/alertWorker.js').collectApiTrends;

beforeAll(async () => {
    pg = await createPgliteHarness({ tables: 'all' });
    state.pg = pg;
    first = pg.seed.teamA.projectId;
    second = pg.seed.teamB.projectId;
    collect = (await import('../worker/alertWorker.js')).collectApiTrends;
}, PGLITE_START_TIMEOUT_MS);

beforeEach(async () => {
    await pg.reset();
    state.query.mockReset();
});
afterAll(async () => { await pg?.close(); });

async function samples(projectId: string, hours: number, count: number, latency: number, errors: number) {
    const ids = Array.from({ length: count }, (_, i) => projectId + '-' + hours + '-' + i);
    await pg.db.insert(sessions).values(ids.map(id => ({
        id, projectId, startedAt: hoursAgo(hours), platform: 'ios', status: 'ready',
    })));
    await pg.db.insert(sessionMetrics).values(ids.map((sessionId, i) => ({
        sessionId, apiTotalCount: 5, apiErrorCount: i < errors ? 1 : 0, apiAvgResponseMs: latency,
    })));
}

async function observed() {
    const trends = new Map<string, StabilityTrend[]>();
    const queries = vi.spyOn(pg.client, 'query');
    try {
        await collect(trends, end);
        const windows = queries.mock.calls.filter(([sql]) => sql.includes('left join "session_metrics"'));
        return { trends, windows };
    } finally {
        queries.mockRestore();
    }
}

it('does not read 42 hours of metrics if neither volume nor error/latency thresholds can pass', async () => {
    await samples(first, 1, 20, 999, 4);
    await samples(second, 1, 19, 3500, 10);
    const { windows, trends } = await observed();
    expect(windows).toHaveLength(1);
    expect(trends.size).toBe(0);
    expect(state.query).not.toHaveBeenCalled();
});

it('uses the same cutoffs for both windows and restricts the baseline to possible alerts', async () => {
    await samples(first, 0, 20, 1000, 5);
    await samples(first, 48, 5, 500, 0);
    await samples(second, 1, 21, 10, 0);
    await samples(second, 47, 15, 20, 1);
    const { windows, trends } = await observed();
    expect(windows).toHaveLength(2);
    expect(windows[1][0]).toContain('"sessions"."project_id" in');
    expect(windows[1][1]).toContain(first);
    expect(windows[1][1]).not.toContain(second);
    expect(windows[1][1]?.[1]).toEqual(windows[0][1]?.[0]);
    expect(trends.size).toBe(1);
    expect(trends.get(first)).toMatchObject([
        { kind: 'api_error_rate', currentValue: 5, baselineValue: 0, occurrences: 5 },
        { kind: 'api_latency', currentValue: 1000, baselineValue: 500, affectedSessions: 20 },
    ]);
});

it('still requires a baseline and checks actual growth', async () => {
    await samples(first, 1, 20, 1700, 10);
    await samples(second, 1, 20, 1200, 10);
    await samples(second, 7, 20, 650, 6);
    expect((await observed()).trends.size).toBe(0);
});

it('keeps ignored-endpoint projects whose unfiltered error rate is low', async () => {
    await samples(first, 2, 100, 20, 5);
    await samples(first, 8, 1, 40, 0);
    await pg.db.insert(alertSettings).values({ projectId: first, ignoredApiEndpoints: ['/noisy'] });
    for (const count of [5, 1]) state.query.mockResolvedValueOnce({
        json: async () => [{ error_rate: String(count), error_count: String(count), request_count: '100' }],
    });
    expect((await observed()).trends.get(first)).toMatchObject([
        { kind: 'api_error_rate', currentValue: 5, baselineValue: 1, affectedSessions: 100 },
    ]);
    expect(state.query).toHaveBeenCalledTimes(2);
});

it('retains valid latency alerts when ignored-endpoint filtering fails', async () => {
    await samples(first, 1, 20, 1900, 6);
    await samples(first, 7, 2, 800, 0);
    await pg.db.insert(alertSettings).values({ projectId: first, ignoredApiEndpoints: ['/noisy'] });
    state.query.mockRejectedValue(new Error('unavailable'));
    expect((await observed()).trends.get(first)).toMatchObject([{ kind: 'api_latency' }]);
});
