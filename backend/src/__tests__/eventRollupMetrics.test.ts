import { sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { createPgliteHarness, type PgliteHarness, PGLITE_START_TIMEOUT_MS } from './helpers/pgliteHarness.js';

const state = vi.hoisted(() => ({ pg: null as PgliteHarness | null }));
vi.mock('../db/client.js', async () => ({ ...await import('../db/schema.js'), db: state.pg!.db }));

it('commits device and event metrics with a purchase exactly once, including on failed writes and redelivery', async () => {
    const pg = await createPgliteHarness();
    state.pg = pg;
    try {
        const { commitEventRollup } = await import('../services/commitEventRollup.js');
        const { processEventsArtifact } = await import('../services/ingestEventArtifactProcessor.js');
        const sessionId = pg.seed.teamA.sessionIds[0];
        const projectId = pg.seed.teamA.projectId;
        const session = { id: sessionId, projectId, platform: 'ios', startedAt: new Date(1_790_000_000_000) };
        const event = { type: 'custom', name: 'purchase_completed', timestamp: 1_790_000_001_000, properties: { amount: '2', currency: 'USD' } };
        const data = Buffer.from(JSON.stringify({ events: [event], deviceInfo: {
            networkType: 'wifi', batteryLevelPercent: 65, batteryState: 'Charging', isExpensive: false,
        } }));
        await pg.client.query("UPDATE sessions SET events='[]'::jsonb WHERE id=$1", [sessionId]);
        const add = async () => (await pg.client.query<{ id: string }>(
            `INSERT INTO recording_artifacts(session_id,kind,s3_object_key,status,event_rollup_requested_at)
                VALUES ($1,'events',gen_random_uuid()::text,'ready',now()) RETURNING id`, [sessionId])).rows[0].id;
        const artifactId = await add();
        const read = async () => (await pg.client.query(`SELECT s.events, a.event_rollup_processed_at IS NOT NULL AS done,
            m.battery_level_percent, m.network_type, m.custom_event_count, m.events_size_bytes::int AS bytes
            FROM sessions s JOIN recording_artifacts a ON s.id=a.session_id JOIN session_metrics m ON m.session_id=s.id
            WHERE a.id=$1`, [artifactId])).rows[0];
        const initial = await read();
        const prepare = (customEventCount: number) => processEventsArtifact(
            { sessionId, artifactId }, session, { customEventCount }, projectId, data,
            { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
            { recomputeMobileFrustrationCounts: false, deferRollupCommit: true },
        );
        const changes = await prepare(0);
        if (!changes) throw new Error('Missing deferred changes');
        expect(await read()).toEqual(initial);
        expect(changes.metricChanges).toMatchObject({
            customEventCount: 1, batteryLevelPercent: 65, batteryState: 'charging', networkType: 'wifi',
        });
        await commitEventRollup(artifactId, pg.seed.teamB.sessionIds[0], changes);
        expect(await read()).toEqual(initial);
        await expect(commitEventRollup(artifactId, sessionId, {
            ...changes, sessionChanges: { events: sql`'invalid'::jsonb` },
        })).rejects.toThrow();
        expect(await read()).toEqual(initial);
        await expect(commitEventRollup(artifactId, sessionId, {
            ...changes, metricChanges: { ...changes.metricChanges, networkType: 'a'.repeat(24) },
        })).rejects.toThrow();
        expect(await read()).toEqual(initial);
        await commitEventRollup(artifactId, sessionId, changes);
        const committed = { events: [event], done: true, battery_level_percent: 65, network_type: 'wifi',
            custom_event_count: 1, bytes: data.length };
        expect(await read()).toEqual(committed);

        const retry = await prepare(1);
        if (!retry) throw new Error('Missing retry changes');
        await commitEventRollup(artifactId, sessionId, retry);
        expect(await read()).toEqual(committed);

        const metricOnly = await add();
        const only = { sessionChanges: {}, timing: {}, metricChanges: { networkType: 'cellular' } };
        await commitEventRollup(metricOnly, sessionId, only);
        await commitEventRollup(metricOnly, sessionId, { ...only, metricChanges: { networkType: 'unknown' } });
        expect(await read()).toEqual({ ...committed, network_type: 'cellular' });

        // Simulate a new session whose metrics initializer has not run yet.
        const orphan = 'uninitialized-session';
        await pg.client.query(`INSERT INTO sessions (id,project_id,platform,app_version,status,started_at,events)
            VALUES ($1,$2,'ios','1.0','ready',now(),'[]')`, [orphan, projectId]);
        const unclaimed = (await pg.client.query<{ id: string }>(
            `INSERT INTO recording_artifacts(session_id,kind,s3_object_key,status,event_rollup_requested_at)
                VALUES ($1,'events',gen_random_uuid()::text,'ready',now()) RETURNING id`, [orphan])).rows[0].id;
        await expect(commitEventRollup(unclaimed, orphan, changes)).rejects.toThrow(/missing its session metrics/);
        expect((await pg.client.query(
            'SELECT event_rollup_processed_at FROM recording_artifacts WHERE id=$1', [unclaimed])).rows[0])
            .toEqual({ event_rollup_processed_at: null });
        await pg.client.query('INSERT INTO session_metrics(session_id) VALUES($1)', [orphan]);
        await commitEventRollup(unclaimed, orphan, changes);
        expect((await pg.client.query('SELECT events FROM sessions WHERE id=$1', [orphan])).rows[0])
            .toEqual({ events: [event] });

        // Direct callers still persist counters immediately.
        const direct = await add();
        await processEventsArtifact({ sessionId, artifactId: direct }, session, { customEventCount: 1 }, projectId,
            data, { debug: vi.fn(), info: vi.fn(), warn: vi.fn() }, { recomputeMobileFrustrationCounts: false });
        expect(await read()).toEqual({ ...committed, events: [event, event], custom_event_count: 2 });
    } finally {
        await pg.close();
    }
}, PGLITE_START_TIMEOUT_MS);
