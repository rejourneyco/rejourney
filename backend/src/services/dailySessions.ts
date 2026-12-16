import pg from 'pg';
import { pool } from '../db/client.js';
import type { sessions, sessionMetrics } from '../db/schema.js';

type Metrics = Pick<typeof sessionMetrics.$inferSelect,
    'interactionScore' | 'uxScore' | 'apiErrorCount' | 'apiTotalCount' | 'apiAvgResponseMs' |
    'errorCount' | 'crashCount' | 'anrCount' | 'rageTapCount' | 'deadTapCount' |
    'touchCount' | 'scrollCount' | 'gestureCount' | 'inputCount' | 'screensVisited'>;

export type DaySession = Pick<typeof sessions.$inferSelect,
    'id' | 'status' | 'durationSeconds' | 'deviceModel' | 'osVersion' | 'platform' | 'appVersion' |
    'geoCountry' | 'deviceId' | 'userDisplayId' | 'anonymousHash' | 'anonymousDisplayId' | 'identityScrubbedAt'>
    & { [K in keyof Metrics]: Metrics[K] | null }
    & { customEventNames: string[] | null };

// A single SELECT gives every row the same snapshot, including late changes.
// Project only custom event names. The rest of the event payload stays in PostgreSQL.
const DAY_SQL = `
    SELECT s.id, s.status, s.duration_seconds AS "durationSeconds",
        s.device_model AS "deviceModel", s.os_version AS "osVersion", s.platform,
        s.app_version AS "appVersion", s.geo_country AS "geoCountry",
        s.device_id AS "deviceId", s.user_display_id AS "userDisplayId",
        s.anonymous_hash AS "anonymousHash", s.anonymous_display_id AS "anonymousDisplayId",
        s.identity_scrubbed_at AS "identityScrubbedAt",
        m.interaction_score AS "interactionScore", m.ux_score AS "uxScore",
        m.api_total_count AS "apiTotalCount", m.api_error_count AS "apiErrorCount",
        m.api_avg_response_ms AS "apiAvgResponseMs", m.error_count AS "errorCount",
        m.crash_count AS "crashCount", m.anr_count AS "anrCount", m.rage_tap_count AS "rageTapCount",
        m.dead_tap_count AS "deadTapCount", m.touch_count AS "touchCount", m.scroll_count AS "scrollCount",
        m.gesture_count AS "gestureCount", m.input_count AS "inputCount", m.screens_visited AS "screensVisited",
        CASE WHEN jsonb_typeof(s.events) = 'array' THEN (
            SELECT jsonb_agg(event -> 'name') FROM jsonb_array_elements(s.events) AS events(event)
            WHERE event ->> 'type' = 'custom' AND jsonb_typeof(event -> 'name') = 'string'
        ) END AS "customEventNames"
    FROM sessions s LEFT JOIN session_metrics m ON s.id = m.session_id
    WHERE s.project_id = $1 AND s.started_at >= $2 AND s.started_at <= $3
`;

/** Row listeners must consume synchronously. Returning a result callback to
 * node-postgres would cause it to retain all rows in memory again. */
export async function streamDailySessions(
    projectId: string, start: Date, end: Date, consume: (row: DaySession) => void,
): Promise<void> {
    const query = new pg.Query<DaySession>({
        text: DAY_SQL, values: [projectId, start.toISOString(), end.toISOString()],
    });
    const client = await pool.connect();
    const onDisconnect = (err: Error) => query.emit('error', err);
    client.on('error', onDisconnect);
    let failed = false;
    try {
        await new Promise<void>((resolve, reject) => {
            let error: unknown;
            query.on('row', row => {
                if (failed) return;
                try {
                    consume(row);
                } catch (err) {
                    // Never throw out of the socket handler or publish a partial
                    // result. Drain the single query before releasing this client.
                    failed = true;
                    error = err;
                }
            });
            query.on('error', reject);
            query.on('end', () => failed ? reject(error) : resolve());
            client.query(query);
        });
    } catch (err) {
        failed = true;
        throw err;
    } finally {
        client.removeListener('error', onDisconnect);
        client.release(failed);
    }
}
