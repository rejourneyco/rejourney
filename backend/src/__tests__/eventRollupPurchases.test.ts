import { expect, it, vi } from 'vitest';
import { createPgliteHarness, PGLITE_START_TIMEOUT_MS, type PgliteHarness } from './helpers/pgliteHarness.js';
import { sessions } from '../db/schema.js';

const state = vi.hoisted(() => ({ pg: null as PgliteHarness | null, downloads: vi.fn() }));
vi.mock('../db/client.js', async () => ({ ...await import('../db/schema.js'), db: state.pg!.db }));
vi.mock('../db/s3.js', () => ({ downloadFromS3ForArtifact: state.downloads }));
vi.mock('../db/redis.js', () => ({ getRedis: vi.fn() }));
vi.mock('../services/sessionEffectsQueue.js', () => ({ enqueueSessionEffectsJob: vi.fn() }));
vi.mock('../services/artifactBullQueue.js', () => ({
    SESSION_EVENT_ROLLUP_QUEUE_NAME: 'event-rollup-test',
    getSessionEventRollupQueue: vi.fn(),
    createArtifactBullWorker: vi.fn(),
}));

it('merges purchases and counters once across first insert, later files and redelivery', async () => {
    const pg = await createPgliteHarness();
    state.pg = pg;
    try {
        const { processSessionEventRollupBatch } = await import('../services/sessionEventRollupQueue.js');
        const id = 'new-session';
        await pg.db.insert(sessions).values({
            id, projectId: pg.seed.teamA.projectId, platform: 'ios', status: 'processing',
            startedAt: new Date('2026-01-01T00:00:00Z'), events: [],
        });
        const event = (i: number) => ({
            type: 'custom', name: 'purchase_completed', timestamp: Date.UTC(2026, 0, 1, 0, i),
            properties: { transaction_id: 'purchase-' + i, amount: i, currency: 'USD' },
        });
        const bodies = [1, 2].map(i => Buffer.from(JSON.stringify({ events: [event(i)] })));
        state.downloads.mockResolvedValueOnce(bodies[0]).mockResolvedValueOnce(bodies[1]);
        await pg.client.query(`INSERT INTO recording_artifacts
            (session_id,kind,s3_object_key,status,event_rollup_requested_at,created_at)
            VALUES ($1,'events','first.json','ready',now(),now()-interval '2 seconds'),
                   ($1,'events','next.json','ready',now(),now()-interval '1 second')`, [id]);
        expect(await processSessionEventRollupBatch(id)).toEqual({ hasMore: false, processed: 2 });
        expect(await processSessionEventRollupBatch(id)).toEqual({ hasMore: false, processed: 0 });
        expect(state.downloads).toHaveBeenCalledTimes(2);
        const rows = (await pg.client.query(`SELECT s.events, m.custom_event_count, m.events_size_bytes::int AS bytes,
            (SELECT count(*)::int FROM recording_artifacts a
             WHERE a.session_id=s.id AND a.event_rollup_processed_at IS NOT NULL) AS processed
            FROM sessions s JOIN session_metrics m ON m.session_id=s.id WHERE s.id=$1`, [id])).rows;
        expect(rows).toEqual([{
            events: [event(1), event(2)], custom_event_count: 2,
            bytes: bodies[0].length + bodies[1].length, processed: 2,
        }]);
    } finally {
        await pg.close();
    }
}, PGLITE_START_TIMEOUT_MS);
