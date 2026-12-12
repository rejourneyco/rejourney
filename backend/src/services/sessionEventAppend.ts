import { sql, type SQLWrapper } from 'drizzle-orm';

const SESSION_CUSTOM_EVENT_CAP = 2000;
const SESSION_GAMEPLAY_MARKER_CAP = 2500;

/** Apply both admission tests to the array before this batch, under the row lock. */
export function sessionEventAppend(events: SQLWrapper, custom: readonly unknown[], markers: readonly unknown[]) {
    if (!custom.length && !markers.length) return sql`${events}`;
    if (!custom.length || !markers.length) {
        // Most batches have no gameplay markers. Avoid a second length check
        // on a large toasted value and leave capped arrays untouched.
        const cap = custom.length ? SESSION_CUSTOM_EVENT_CAP : SESSION_GAMEPLAY_MARKER_CAP;
        const batch = custom.length ? custom : markers;
        return sql`CASE
            WHEN jsonb_typeof(${events}) = 'array' THEN
                CASE WHEN jsonb_array_length(${events}) < ${cap}
                    THEN ${events} || ${JSON.stringify(batch)}::jsonb
                    ELSE ${events}
                END
            ELSE ${events}
        END`;
    }

    // Join the two small batches first so the existing array is copied only once.
    const markerJson = JSON.stringify(markers);
    return sql`CASE
        WHEN jsonb_typeof(${events}) = 'array' THEN
            CASE WHEN jsonb_array_length(${events}) < ${SESSION_CUSTOM_EVENT_CAP}
                THEN ${events} || (${JSON.stringify(custom)}::jsonb || ${markerJson}::jsonb)
                WHEN jsonb_array_length(${events}) < ${SESSION_GAMEPLAY_MARKER_CAP}
                THEN ${events} || ${markerJson}::jsonb
                ELSE ${events}
            END
        ELSE ${events}
    END`;
}
