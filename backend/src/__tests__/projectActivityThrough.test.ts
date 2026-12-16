import { expect, it, vi } from 'vitest';
import { createPgliteHarness, type PgliteHarness, PGLITE_START_TIMEOUT_MS } from './helpers/pgliteHarness.js';

const state = vi.hoisted(() => ({ pg: null as PgliteHarness | null }));
vi.mock('../db/client.js', async () => ({ ...await import('../db/schema.js'), db: state.pg!.db, pool: state.pg!.client }));
vi.mock('../db/redis.js', () => ({
    getRedis: () => ({
        get: async (key: string) => key.includes('last_rolled_up_date') ? '2026-12-13' : null,
        set: async () => 'OK', eval: async () => 1,
    }),
}));
vi.mock('../middleware/index.js', () => import('../middleware/errorHandler.js'));
vi.mock('../middleware/auth.js', () => ({ sessionAuth: vi.fn() }));
vi.mock('../db/s3.js', () => ({ downloadFromS3ForArtifact: vi.fn() }));

it('advances only the selected project and platform through contiguous completed UTC days', async () => {
    const pg = await createPgliteHarness({ tables: 'all' });
    state.pg = pg;
    try {
        const { default: router } = await import('../routes/dashboardInsights.js');
        const { userA, teamA } = pg.seed;
        const read = (path: string, view?: string, projectId = teamA.projectId) => new Promise<{
            dataCompleteThrough: string;
            daily: Array<{ date: string; dau: number; mau: number }>;
        }>((resolve, reject) => {
            const handler = router.stack.find(layer => layer.route?.path === path)!.route!.stack.at(-1)!.handle;
            const query = { projectId, platform: 'mobile', timeRange: 'all', view };
            const req = { user: userA, query, get: () => undefined };
            Reflect.apply(handler, null, [req, { setHeader: vi.fn(), json: resolve }, reject]);
        });
        await pg.client.query("UPDATE projects SET created_at='2026-12-10' WHERE id=$1", [teamA.projectId]);
        await pg.client.query("UPDATE sessions SET started_at='2026-12-13' WHERE project_id=$1", [teamA.projectId]);
        // Another project can still be holding up the shared date while both
        // platform-specific views have complete rows for this project.
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-12-16T03:12:00Z'));
        const { projectActivityThrough } = await import('../services/projectActivityThrough.js');
        const through = (shared = '2026-12-13') => projectActivityThrough(teamA.projectId, 'mobile', shared);
        const insert = (project: string, platform: string, day: number, dau: boolean, mau: boolean, updated: string) =>
            pg.client.query(`INSERT INTO activity_snapshots
                (project_id,platform,date,dau,mau,dau_complete,mau_complete,updated_at)
                VALUES ($1,$2,$3,8,20,$4,$5,$6)`, [project, platform, '2026-12-' + day, dau, mau, updated]);
        const completeAt = '2026-12-16 02:00:00';
        await insert(teamA.projectId, 'mobile', 13, true, true, completeAt);
        await insert(pg.seed.teamB.projectId, 'mobile', 14, true, true, completeAt);
        await insert(teamA.projectId, 'web', 14, true, true, completeAt);
        await insert(teamA.projectId, 'mobile', 15, true, true, completeAt);
        await insert(teamA.projectId, 'mobile', 16, true, true, '2026-12-17 02:00:00');
        expect(await through()).toBe('2026-12-13');
        await insert(teamA.projectId, 'mobile', 14, true, true, '2026-12-14 23:59:59');
        expect(await through()).toBe('2026-12-13');
        const mark = (dau: boolean, mau: boolean) => pg.client.query(`UPDATE activity_snapshots
            SET dau_complete=$2, mau_complete=$3, updated_at='2026-12-15 00:00:00'
            WHERE project_id=$1 AND platform='mobile' AND date='2026-12-14'`, [teamA.projectId, dau, mau]);
        await mark(false, true);
        expect(await through()).toBe('2026-12-13');
        await mark(true, false);
        expect(await through()).toBe('2026-12-13');
        expect((await read('/activity-snapshots')).dataCompleteThrough).toBe('2026-12-13');
        await mark(true, true);
        expect(await through()).toBe('2026-12-15');
        expect(await projectActivityThrough(teamA.projectId, 'all', '2026-12-13')).toBe('2026-12-13');
        expect(await projectActivityThrough(teamA.projectId, 'web', '2026-12-13')).toBe('2026-12-14');
        await expect(read('/trends', 'general', pg.seed.teamB.projectId)).rejects.toMatchObject({ statusCode: 403 });
        await expect(read('/activity-snapshots', undefined, pg.seed.teamB.projectId)).rejects.toMatchObject({ statusCode: 403 });
        const dates = ['2026-12-13', '2026-12-14', '2026-12-15'];
        await expect(read('/activity-snapshots')).resolves.toMatchObject({
            dataCompleteThrough: '2026-12-15',
            daily: dates.map(date => ({ date, dau: 8, mau: 20 })),
        });
        const lookups = vi.spyOn(pg.db, 'select');
        const fresh = await read('/trends', 'general');
        // Access with project creation date, completed days, and volume.
        // The snapshot payload itself is read through the PostgreSQL pool.
        expect(lookups).toHaveBeenCalledTimes(3);
        lookups.mockRestore();
        expect(fresh.dataCompleteThrough).toBe('2026-12-15');
        expect(fresh.daily.at(-1)).toMatchObject({ date: '2026-12-15', dau: 8, mau: 20 });
        expect((await read('/trends')).dataCompleteThrough).toBe('2026-12-13');
        const select = vi.spyOn(pg.db, 'select');
        expect(await through('2026-12-15')).toBe('2026-12-15');
        expect(select).not.toHaveBeenCalled();
        select.mockRestore();
    } finally {
        vi.useRealTimers();
        await pg.close();
    }
}, PGLITE_START_TIMEOUT_MS);
