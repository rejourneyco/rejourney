import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';
import { sessionEventAppend } from '../services/sessionEventAppend.js';

it('matches the previous PostgreSQL append at both caps, including mixed batches and non-arrays', async () => {
    const db = new PGlite();
    const dialect = new PgDialect();
    try {
        for (const custom of [[], [{ name: 'one' }, { name: 'two' }]]) {
            for (const markers of [[], [{ phase: 'start' }, { phase: 'end' }]]) {
                const append = sessionEventAppend(sql`events`, custom, markers);
                const query = dialect.sqlToQuery(sql`
                    WITH examples(events) AS (
                        SELECT (SELECT jsonb_agg(i) FROM generate_series(1,n) i)
                        FROM unnest(ARRAY[1,1999,2000,2001,2499,2500,2501]) n
                        UNION ALL VALUES ('[]'::jsonb), ('{}'::jsonb), ('null'::jsonb), (NULL::jsonb)
                    )
                    SELECT count(*)::int AS mismatches FROM examples
                    WHERE (${append}) IS DISTINCT FROM
                        CASE WHEN jsonb_typeof(events) = 'array' THEN
                            (CASE WHEN jsonb_array_length(events) < 2000
                                THEN events || ${JSON.stringify(custom)}::jsonb ELSE events END)
                            || (CASE WHEN jsonb_array_length(events) < 2500
                                THEN ${JSON.stringify(markers)}::jsonb ELSE '[]'::jsonb END)
                        ELSE events END
                `);
                expect((await db.query(query.sql, query.params)).rows).toEqual([{ mismatches: 0 }]);
            }
        }
    } finally {
        await db.close();
    }
}, 120_000);
