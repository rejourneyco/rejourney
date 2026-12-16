import { sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { createPgliteHarness, type PgliteHarness, PGLITE_START_TIMEOUT_MS } from './helpers/pgliteHarness.js';
import { sessionEventAppend } from '../services/sessionEventAppend.js';
import { sessions } from '../db/schema.js';

const state = vi.hoisted(() => ({ pg: null as PgliteHarness | null }));
vi.mock('../db/client.js', async () => ({ ...await import('../db/schema.js'), db: state.pg!.db }));

it('atomically appends an event and acknowledges its artifact once even on retry', async () => {
    const pg = await createPgliteHarness();
    state.pg = pg;
    try {
        const { commitEventRollup } = await import('../services/commitEventRollup.js');
        const session = pg.seed.teamA.sessionIds[0];
        const other = pg.seed.teamB.sessionIds[0];
        const batch = [{ name: 'purchase_completed', timestamp: 1234, properties: { amount: '2' } }];
        const changes = { sessionChanges: { events: sessionEventAppend(sessions.events, batch, []) },
            timing: { startTime: 1234, endTime: 1240 } };
        await pg.client.query("UPDATE sessions SET events='[]'::jsonb WHERE id=$1", [session]);
        const [{ id }] = (await pg.client.query<{ id: string }>(
            `INSERT INTO recording_artifacts(session_id,kind,s3_object_key,status,event_rollup_requested_at)
               VALUES ($1,'events','test.json','ready',now()) RETURNING id`, [session])).rows;
        const read = async () => (await pg.client.query(`SELECT s.events,a.event_rollup_processed_at IS NOT NULL AS processed
            FROM sessions s JOIN recording_artifacts a ON s.id=a.session_id WHERE a.id=$1`, [id])).rows[0];
        await commitEventRollup(id, other, changes);
        expect(await read()).toEqual({ events: [], processed: false });
        await expect(commitEventRollup(id, session, {
            ...changes, sessionChanges: { events: sql`'invalid'::jsonb` },
        })).rejects.toThrow();
        expect(await read()).toEqual({ events: [], processed: false });
        await commitEventRollup(id, session, changes);
        await commitEventRollup(id, session, changes);
        expect(await read()).toEqual({ events: batch, processed: true });
    } finally {
        await pg.close();
    }
}, PGLITE_START_TIMEOUT_MS);
