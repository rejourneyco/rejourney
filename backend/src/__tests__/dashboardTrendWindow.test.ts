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
        const load = (view?: string) => new Promise<string>((resolve, reject) => {
            const req = { user: userA, query: { projectId: teamA.projectId, timeRange: 'all', platform: 'mobile', view }, get: () => undefined };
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
        const general = JSON.parse(await load('general'));
        expect(general.daily).toEqual(daily.map((day: Record<string, unknown>) => ({
            date: day.date, dau: day.dau, mau: day.mau, sessions: day.sessions,
            avgDurationSeconds: day.avgDurationSeconds, appVersionDauBreakdown: day.appVersionDauBreakdown,
            identityCountsComplete: day.identityCountsComplete,
        })));

        // With no pre-coverage sessions the general view must not build a
        // device history. The full view still needs raw version counts.
        await pg.client.query('UPDATE sessions SET started_at=$1 WHERE id=$2', ['2026-12-10', teamA.sessionIds[0]]);
        state.dates = ['2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13'];
        const execute = vi.spyOn(pg.db, 'execute');
        const covered = JSON.parse(await load('general'));
        expect(covered.daily).toHaveLength(4);
        expect(covered.daily[0]).toMatchObject({ sessions: 2, dau: 8, mau: 20 });
        expect(execute).not.toHaveBeenCalled();
        await load();
        expect(execute).toHaveBeenCalledOnce();
        execute.mockRestore();
        state.dates = ['2026-12-10', '2026-12-13'];

        const snapshots = router.stack.find(layer => layer.route?.path === '/activity-snapshots')!.route!.stack.at(-1)!.handle;
        const preview = (projectId: string, platform: string) => new Promise<unknown>((resolve, reject) => {
            Reflect.apply(snapshots, null, [{ user: userA, query: { projectId, platform } }, { json: resolve }, reject]);
        });
        await expect(preview(pg.seed.teamB.projectId, 'mobile')).rejects.toMatchObject({ statusCode: 403 });
        await expect(preview(teamA.projectId, 'any')).rejects.toMatchObject({ statusCode: 400 });
        await expect(preview(teamA.projectId, 'mobile')).resolves.toMatchObject({
            daily: [{ date: '2026-12-13', dau: 8, mau: 20, appVersionDauBreakdown: { v: 8 } }],
        });
        state.dates = ['2026-12-10'];
        await expect(preview(teamA.projectId, 'mobile')).resolves.toMatchObject({ daily: [] });
    } finally { await pg.close(); }
}, PGLITE_START_TIMEOUT_MS);
