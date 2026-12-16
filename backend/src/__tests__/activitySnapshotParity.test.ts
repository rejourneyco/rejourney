import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it, vi } from 'vitest';
import { snapshotActivityDay } from '../services/activitySnapshots.js';

vi.mock('../db/client.js', () => ({ pool: {} }));
vi.mock('../services/visitorLedger.js', () => ({
    computeVisitorKey: (_project: string, identity: string) => identity.padEnd(40, '_'),
}));

it('keeps the 30-day device mapping for daily membership, historical coverage and mobile breakdowns', async () => {
    const pg = new PGlite();
    try {
        await pg.exec(`
            CREATE TABLE projects (id uuid PRIMARY KEY);
            CREATE TABLE project_visitors (
                id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_id uuid REFERENCES projects(id),
                visitor_key text, expires_at timestamp
            );
            CREATE TABLE sessions (
                id text PRIMARY KEY, project_id uuid, started_at timestamp, platform text,
                visitor_key text, device_id text, user_display_id text, anonymous_hash text,
                anonymous_display_id text, identity_scrubbed_at timestamp, app_version text, geo_country text
            );
            INSERT INTO projects VALUES ('00000000-0000-0000-0000-000000000001');
            INSERT INTO project_visitors (project_id, visitor_key, expires_at)
            SELECT id, key, now()+interval '1 day' FROM projects, unnest(ARRAY['phone','tablet','web']) AS key;
            INSERT INTO sessions (project_id,id,started_at,platform,visitor_key,device_id,user_display_id,app_version,geo_country)
            SELECT p.id,x.id,current_date+x.days,x.platform,x.device,trim(x.device),x.user_id,x.version,x.country
            FROM projects p CROSS JOIN (VALUES
                ('outside', -31,'ios','phone','old', '0','GB'),
                ('signed', -30,'ios','phone',' alice ', '1','GB'),
                ('same', -2,'ios','phone',NULL, '1','GB'),
                ('other', -2,'web','browser','bob', '4','GB'),
                ('anon', -1,'ios','phone',NULL, '2','US'),
                ('again', -1,'ios','phone',NULL, '2','US'),
                ('cross', -1,'android','tablet','alice', '3','CA'),
                ('guest', -1,'web','web',NULL, NULL,NULL),
                ('future', 0,'ios','phone','later', '5','DE')
            ) x(id,days,platform,device,user_id,version,country);
        `);
        const schema = new URL('../../drizzle/20260930120000_activity_snapshots/migration.sql', import.meta.url);
        await pg.exec(readFileSync(schema, 'utf8'));
        const date = (await pg.query<{ day: string }>('SELECT (current_date-1)::text AS day')).rows[0].day;
        const client = pg as unknown as NonNullable<Parameters<typeof snapshotActivityDay>[2]>;
        const compute = () => snapshotActivityDay('00000000-0000-0000-0000-000000000001', date, client);
        await compute();
        await compute();
        const counts = () => pg.query(`SELECT platform,dau,mau,dau_complete,mau_complete,membership_complete,
            version_dau,country_dau FROM activity_snapshots WHERE date=current_date-1 ORDER BY platform`);
        const before = (await counts()).rows;
        const complete = { dau_complete: true, mau_complete: true, membership_complete: true };
        expect(before).toEqual([
            { platform: 'all', dau: 2, mau: 3, version_dau: { '2': 1, '3': 1, Unknown: 1 }, country_dau: { US: 1, CA: 1 }, ...complete },
            { platform: 'android', dau: 1, mau: 1, version_dau: { '3': 1 }, country_dau: { CA: 1 }, ...complete },
            { platform: 'ios', dau: 1, mau: 1, version_dau: { '2': 1 }, country_dau: { US: 1 }, ...complete },
            { platform: 'mobile', dau: 1, mau: 1, version_dau: { '2': 1, '3': 1 }, country_dau: { US: 1, CA: 1 }, ...complete },
            { platform: 'web', dau: 1, mau: 2, version_dau: { Unknown: 1 }, country_dau: {}, ...complete },
        ]);
        expect((await pg.query(`SELECT count(*)::int AS n, count(DISTINCT identity_key)::int AS people
            FROM visitor_activity_days WHERE date=current_date-1`)).rows).toEqual([{ n: 3, people: 2 }]);
        // Incomplete, older data cannot lower an exact historical count on rerun.
        await pg.exec("UPDATE sessions SET identity_scrubbed_at=now(),device_id=NULL,user_display_id=NULL WHERE id='other'");
        await compute();
        expect((await counts()).rows).toEqual(before);
    } finally {
        await pg.close();
    }
}, 30000);
