import { expect, it, vi } from 'vitest';
import { createPgliteHarness, type PgliteHarness, PGLITE_START_TIMEOUT_MS } from './helpers/pgliteHarness.js';

const state = vi.hoisted(() => ({ pg: null as PgliteHarness | null, invalidate: vi.fn() }));
vi.mock('../db/client.js', async () => ({ ...await import('../db/schema.js'), db: state.pg!.db }));
vi.mock('../db/redis.js', () => ({ invalidateSessionLimitCache: state.invalidate }));
vi.mock('../services/stripeProducts.js', () => ({ getTeamSubscription: vi.fn() }));
vi.mock('../services/email.js', () => ({ sendBillingWarningEmail: vi.fn() }));
vi.mock('../middleware/index.js', () => ({ ApiError: Error }));
vi.mock('../logger.js', () => ({ logger: { debug: vi.fn() } }));

it('increments only analytics sessions in project usage and drains cache invalidation before shutdown', async () => {
    const pg = await createPgliteHarness({ tables: 'all' });
    state.pg = pg;
    try {
        const { incrementProjectSessionCount: count, drainCapturedSessionCounts: drain } = await import('../services/quotaCheck.js');
        const { teamA: a, teamB: b } = pg.seed;
        await count(a.projectId, a.id, 7);
        await pg.client.query('UPDATE project_usage SET session_replays = 13, requests = 8, storage_bytes = 90 WHERE project_id = $1', [a.projectId]);
        const results = [
            ...Array.from({ length: 80 }, () => count(a.projectId, a.id)),
            ...Array.from({ length: 18 }, () => count(b.projectId, b.id)),
        ];
        await drain();
        await Promise.all(results);
        const rows = await pg.client.query('SELECT project_id, sessions, session_replays, storage_bytes::int, requests FROM project_usage');
        expect(rows.rows).toHaveLength(2);
        expect(rows.rows).toEqual(expect.arrayContaining([
            { project_id: a.projectId, sessions: 87, session_replays: 13, storage_bytes: 90, requests: 8 },
            { project_id: b.projectId, sessions: 18, session_replays: 0, storage_bytes: 0, requests: 0 },
        ]));
        expect(state.invalidate).toHaveBeenCalledWith(a.id);
        expect(state.invalidate).toHaveBeenCalledWith(b.id);
    } finally {
        await pg.close();
    }
}, PGLITE_START_TIMEOUT_MS);
