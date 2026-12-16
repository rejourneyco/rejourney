import { EventEmitter } from 'node:events';
import pg from 'pg';
import { expect, it, vi } from 'vitest';

const connect = vi.hoisted(() => vi.fn());
vi.mock('../db/client.js', () => ({ pool: { connect } }));
import { streamDailySessions, type DaySession } from '../services/dailySessions.js';

const project = '00000000-0000-0000-0000-000000000001';
const start = new Date('2026-01-01T00:00:00.000Z');
const end = new Date('2026-01-01T23:59:59.999Z');

type SessionQuery = InstanceType<typeof pg.Query<DaySession>>;

function clientFor(run: (query: SessionQuery) => void) {
    const client = Object.assign(new EventEmitter(), { release: vi.fn(), query: run });
    connect.mockResolvedValueOnce(client);
    return client;
}

it('drains the query on a reducer failure and never emits a partial success', async () => {
    const consume = vi.fn(() => { throw new Error('invalid metric'); });
    const db = clientFor(query => {
        expect(query).toBeInstanceOf(pg.Query);
        query.emit('row', {});
        query.emit('row', {});
        expect(db.release).not.toHaveBeenCalled();
        query.emit('end');
    });
    await expect(streamDailySessions(project, start, end, consume)).rejects.toThrow('invalid metric');
    expect(consume).toHaveBeenCalledTimes(1);
    expect(db.release).toHaveBeenCalledExactlyOnceWith(true);
});

it.each(['error', 'disconnect'])('rejects a database %s after the first row and retires the client', async reason => {
    const db = clientFor(query => {
        query.emit('row', {});
        const emitter = reason === 'error' ? query : db;
        emitter.emit('error', new Error('connection lost'));
    });
    await expect(streamDailySessions(project, start, end, vi.fn())).rejects.toThrow('connection lost');
    expect(db.listenerCount('error')).toBe(0);
    expect(db.release).toHaveBeenCalledExactlyOnceWith(true);
});

const url = process.env.ACTIVITY_TEST_DATABASE_URL;
it.skipIf(!url)('streams the exact UTC day with custom names only and no buffered result rows', async () => {
    const db = new pg.Pool({ connectionString: url, max: 1 });
    try {
        const client = await db.connect();
        try {
            await client.query(`
                CREATE TEMP TABLE sessions (
                    id text PRIMARY KEY, project_id uuid, status text, started_at timestamp, duration_seconds int,
                    device_model text, os_version text, platform text, app_version text, geo_country text,
                    device_id text, user_display_id text, anonymous_hash text, anonymous_display_id text,
                    identity_scrubbed_at timestamp, events jsonb
                );
                CREATE TEMP TABLE session_metrics (
                    session_id text PRIMARY KEY, interaction_score float8, ux_score float8, api_total_count int,
                    api_error_count int, api_avg_response_ms float8, error_count int, crash_count int, anr_count int,
                    rage_tap_count int, dead_tap_count int, touch_count int, scroll_count int, gesture_count int,
                    input_count int, screens_visited text[]
                );
                INSERT INTO sessions (id,project_id,started_at,events) VALUES
                    ('before','${project}','2025-12-31 23:59:59.999','[]'),
                    ('first','${project}','2026-01-01 00:00:00',
                     '[{"type":"custom","name":"play","internal":"ignored"},{"type":"custom","name":5},{"type":"touch","name":"tap"},{"type":"custom","name":"play"}]'),
                    ('last','${project}','2026-01-01 23:59:59.999','{}'),
                    ('next','${project}','2026-01-02 00:00:00','[]'),
                    ('other','00000000-0000-0000-0000-000000000002','2026-01-01','[]');
                INSERT INTO session_metrics VALUES ('first',1.5,2.3,10,1,11.6,2,3,4,5,6,7,8,9,10,ARRAY['one','two']);
            `);
        } finally {
            client.release();
        }

        let buffered = -1;
        connect.mockImplementationOnce(async () => {
            const connection = await db.connect();
            return {
                on: connection.on.bind(connection),
                removeListener: connection.removeListener.bind(connection),
                release: connection.release.bind(connection),
                query(query: SessionQuery) {
                    query.on('end', result => { buffered = result.rows.length; });
                    connection.query(query);
                },
            };
        });
        const rows: DaySession[] = [];
        await streamDailySessions(project, start, end, row => { rows.push(row); });
        expect(buffered).toBe(0);
        expect(rows).toHaveLength(2);
        for (const row of rows) expect(row).not.toHaveProperty('events');
        expect(rows.find(r => r.id === 'first')).toMatchObject({
            customEventNames: ['play', 'play'], screensVisited: ['one', 'two'],
            interactionScore: 1.5, uxScore: 2.3, apiTotalCount: 10, apiErrorCount: 1, apiAvgResponseMs: 11.6,
            errorCount: 2, crashCount: 3, anrCount: 4, rageTapCount: 5, deadTapCount: 6, touchCount: 7,
            scrollCount: 8, gestureCount: 9, inputCount: 10,
        });
        expect(rows.find(r => r.id === 'last')).toMatchObject({ customEventNames: null, screensVisited: null });
        expect(db.idleCount).toBe(1);
    } finally {
        await db.end();
    }
});
