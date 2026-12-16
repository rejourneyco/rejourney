import { expect, it, vi } from 'vitest';
import { createPgliteHarness, type PgliteHarness, PGLITE_START_TIMEOUT_MS } from './helpers/pgliteHarness.js';

const state = vi.hoisted(() => ({ pg: null as PgliteHarness | null }));
vi.mock('../db/client.js', async () => ({ ...await import('../db/schema.js'), db: state.pg!.db }));
vi.mock('../db/redis.js', () => ({
    getRedis: () => ({
        get: async (key: string) => key.includes('last_rolled_up_date') ? '2020-04-18' : null,
        set: async () => 'OK', eval: async () => 1,
    }),
}));
vi.mock('../middleware/index.js', () => import('../middleware/errorHandler.js'));
vi.mock('../middleware/auth.js', () => ({ sessionAuth: vi.fn() }));
vi.mock('../routes/analyticsRollup.js', async () => ({ default: (await import('express')).Router() }));
vi.mock('../services/productRollupsClickHouse.js', () => ({
    queryProductDailyStatsFromClickHouse: async () => [
        { date: '2020-04-17', customEventBreakdown: { purchase_completed: 2 }, geoCountryBreakdown: { US: 4 } },
        { date: '2020-04-18', customEventBreakdown: { purchase_completed: 1, login: 6 }, geoCountryBreakdown: { GB: 2 } },
    ],
}));

it('keeps General event charts identical and adds only the authorized live tail to country rollups', async () => {
    const pg = await createPgliteHarness({ tables: 'all' });
    state.pg = pg;
    try {
        const { default: router } = await import('../routes/analytics.js');
        const { userA, teamA, teamB } = pg.seed;
        await pg.client.exec("UPDATE sessions SET geo_country='US', started_at='2020-04-19'");
        const load = (path: string, query: Record<string, string>) => new Promise<any>((resolve, reject) => {
            const handler = router.stack.find(layer => layer.route?.path === path)!.route!.stack.at(-1)!.handle;
            Reflect.apply(handler, null, [{ user: userA, query, get: () => undefined }, { json: resolve }, reject]);
        });
        const projectId = teamA.projectId;
        const full = await load('/growth-observability', { projectId, platform: 'mobile' });
        const summary = await load('/growth-observability', { projectId, platform: 'mobile', mode: 'summary' });
        expect(summary.customEvents).toEqual([{ name: 'login', count: 6 }, { name: 'purchase_completed', count: 3 }]);
        expect(summary.customEvents).toEqual(full.customEvents);
        expect(summary.dailyCustomEvents).toEqual(full.dailyCustomEvents);
        await expect(load('/geo-summary', { projectId: teamB.projectId })).rejects.toMatchObject({ statusCode: 403 });
        const geo = await load('/geo-summary', { projectId });
        expect(geo.totalWithGeo).toBe(6 + teamA.sessionIds.length);
        expect(geo.countries[0]).toMatchObject({ country: 'US', count: 4 + teamA.sessionIds.length });
    } finally { await pg.close(); }
}, PGLITE_START_TIMEOUT_MS);
