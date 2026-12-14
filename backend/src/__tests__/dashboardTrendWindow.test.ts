import { expect, it, vi } from 'vitest';
import { createPgliteHarness, type PgliteHarness, PGLITE_START_TIMEOUT_MS } from './helpers/pgliteHarness.js';

const state = vi.hoisted(() => ({ pg: null as PgliteHarness | null, dates: [] as string[] }));
vi.mock('../db/client.js', async () => ({ ...await import('../db/schema.js'), db: state.pg!.db }));
vi.mock('../db/redis.js', () => ({
    getRedis: () => ({
        get: async (key: string) => key.includes('last_rolled_up_date') ? '2026-12-13' : null,
        set: async () => 'OK', eval: async () => 1,
    }),
}));
vi.mock('../middleware/index.js', () => import('../middleware/errorHandler.js'));
vi.mock('../middleware/auth.js', () => ({ sessionAuth: vi.fn() }));
vi.mock('../db/s3.js', () => ({ downloadFromS3ForArtifact: vi.fn() }));
vi.mock('../services/activitySnapshots.js', () => ({
    readActivitySnapshots: async () => new Map(state.dates.map(day => [day, {
        dau: 8, mau: 20, dauComplete: true, mauComplete: true,
        appVersionDauBreakdown: { v: 8 }, countryDauBreakdown: { US: 8 },
    }])),
}));

it('keeps genuine pre-project dates and fallback MAU while using the snapshot suffix', async () => {
    const pg = await createPgliteHarness({ tables: 'all' });
    state.pg = pg;
    try {
        const { default: router } = await import('../routes/dashboardInsights.js');
        const { userA, teamA } = pg.seed;
        await pg.client.exec("UPDATE projects SET created_at='2026-12-10'");
        for (const [i, date] of ['1970-01-01', '2026-12-10', '2026-12-13'].entries()) {
            await pg.client.query('UPDATE sessions SET started_at=$1 WHERE id=$2', [date, teamA.sessionIds[i]]);
        }
        const handler = router.stack.find(layer => layer.route?.path === '/trends')!.route!.stack.at(-1)!.handle;
        const load = () => new Promise<string>((resolve, reject) => {
            const req = { user: userA, query: { projectId: teamA.projectId, timeRange: 'all', platform: 'mobile' }, get: () => undefined };
            const res = { setHeader: vi.fn(), json: (data: unknown) => resolve(JSON.stringify(data)) };
            Reflect.apply(handler, null, [req, res, reject]);
        });
        const raw = JSON.parse(await load());
        expect(raw.daily.map((day: { date: string }) => day.date)).toEqual([
            '1970-01-01', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13',
        ]);
        state.dates = ['2026-12-10', '2026-12-13'];
        const { daily } = JSON.parse(await load());
        expect(daily[0]).toEqual(raw.daily[0]);
        expect(daily[2].mau).toBe(1);
        expect(daily[3]).toEqual(raw.daily[3]);
        expect(daily[4]).toMatchObject({ sessions: 1, dau: 8, mau: 20,
            appVersionBreakdown: { '1.0.0': 1 }, appVersionDauBreakdown: { v: 8 }, countryDauBreakdown: { US: 8 } });
    } finally { await pg.close(); }
}, PGLITE_START_TIMEOUT_MS);
