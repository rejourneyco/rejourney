import { expect, it, vi } from 'vitest';
import { createPgliteHarness, type PgliteHarness } from './helpers/pgliteHarness.js';

const state = vi.hoisted(() => ({ harness: null as PgliteHarness | null, previousStart: null as string | null }));
vi.mock('../db/client.js', () => ({ db: state.harness!.db, dbRead: state.harness!.db }));
vi.mock('../db/redis.js', () => ({
    getRedis: () => ({
        set: async () => 'OK',
        eval: async () => 1,
        get: async (key: string) => key.startsWith('revenue:last-reconciled-start:') ? state.previousStart : null,
    }),
}));
vi.mock('../services/clickhouseRevenueEventsSink.js', () => ({
    buildClickHouseRevenueEventRow: (row: unknown) => row,
    writeRevenueEventsToClickHouse: async () => undefined,
}));
vi.mock('../services/revenueRefreshQueue.js', () => ({
    REVENUE_REFRESH_INTERVAL_SECONDS: 60, getRecentRevenueRefreshPending: async () => false,
}));

it('refreshes changed sessions without dashboard traffic, double counting, or importing inactive sources', async () => {
    const pg = await createPgliteHarness({ tables: 'all' });
    state.harness = pg;
    try {
        const { sweepRecentRevenue, refreshRecentCustomEventRevenue } = await import('../services/revenueSources.js');
        const { teamA, teamB } = pg.seed;
        for (const team of [teamA, teamB]) {
            await pg.client.query('INSERT INTO project_revenue_source_settings(project_id,active_provider) VALUES ($1,$2)',
                [team.projectId, team === teamA ? 'custom_events' : 'revenuecat']);
            await pg.client.query(`INSERT INTO project_revenue_connections(project_id,team_id,provider,custom_event_config)
                VALUES ($1,$2,'custom_events',$3::jsonb)`, [team.projectId, team.id, JSON.stringify({
                revenueEventName: 'purchase', refundEventName: 'refund', revenueAmountProperty: 'price',
                revenueCurrencyProperty: 'currency', defaultCurrency: 'usd', amountUnit: 'major',
            })]);
            await pg.client.query(`UPDATE sessions SET started_at=now()-interval '3 hours', updated_at=now(),
                events=$1::jsonb WHERE id=$2`, [JSON.stringify([
                { name: 'purchase', properties: { transaction_id: 'sale1', price: 12.50 } },
                { name: 'refund', properties: { transaction_id: 'refund1', price: 2 } },
            ]), team.sessionIds[0]]);
        }
        // Delayed files can land long after the session began. Test both
        // supported event representations, plus a session outside the window.
        await pg.client.query(`UPDATE sessions SET started_at=now()-interval '12 hours', updated_at=now(),
            events=$1::jsonb WHERE id=$2`, [JSON.stringify([
            { type: 'purchase', properties: { transaction_id: 'late', price: 4.25 } },
        ]), teamA.sessionIds[1]]);
        await pg.client.query(`UPDATE sessions SET started_at=now()-interval '8 days', updated_at=now(),
            events=$1::jsonb WHERE id=$2`, [JSON.stringify([
            { name: 'purchase', properties: { transaction_id: 'historical', price: 8 } },
        ]), teamA.sessionIds[2]]);
        await sweepRecentRevenue();
        await sweepRecentRevenue();
        const totals = await pg.client.query('SELECT project_id, sum(net_amount_cents)::int AS net_amount_cents, sum(transaction_count)::int AS transaction_count, sum(refund_count)::int AS refund_count FROM project_revenue_daily GROUP BY project_id');
        expect(totals.rows).toEqual([{ project_id: teamA.projectId, net_amount_cents: 1475, transaction_count: 2, refund_count: 1 }]);
        const payments = await pg.client.query('SELECT id FROM revenue_provider_transactions');
        expect(payments.rows).toHaveLength(3);

        await pg.client.query(`UPDATE sessions SET started_at=now()-interval '9 hours', updated_at=now()-interval '1 hour',
            events=$1::jsonb WHERE id=$2`, [JSON.stringify([
            { name: 'purchase', properties: { transaction_id: 'recovered', price: 3 } },
        ]), teamA.sessionIds[2]]);
        await sweepRecentRevenue();
        expect((await pg.client.query('SELECT id FROM revenue_provider_transactions')).rows).toHaveLength(3);
        expect(await refreshRecentCustomEventRevenue(teamA.projectId)).toBe(true);
        expect(await refreshRecentCustomEventRevenue(teamA.projectId)).toBe(true);
        expect((await pg.client.query('SELECT id FROM revenue_provider_transactions')).rows).toHaveLength(4);

        // A differently cased session with no exact match cannot be found by
        // the GIN pass. The reconciliation must still process it exactly once.
        await pg.client.query(`UPDATE sessions SET started_at=now()-interval '1 hour', updated_at=now(),
            events=$1::jsonb WHERE id=$2`, [JSON.stringify([
            { name: 'PuRcHaSe', properties: { transaction_id: 'mixed', price: 1.50 } },
        ]), teamA.sessionIds[2]]);
        await sweepRecentRevenue();
        await sweepRecentRevenue();
        const rows = await pg.client.query(`SELECT count(*)::int AS n, sum(net_cents)::int AS net
            FROM revenue_provider_transactions WHERE project_id=$1`, [teamA.projectId]);
        expect(rows.rows).toEqual([{ n: 5, net: 1925 }]);

        // An interrupted daily write must roll back the corresponding ledger
        // insert. Otherwise the unchanged-row optimization would skip it forever.
        await pg.client.query(`ALTER TABLE project_revenue_daily ADD CONSTRAINT simulate_daily_failure
            CHECK (net_amount_cents < 1000000)`);
        await pg.client.query(`UPDATE sessions SET events = events || $1::jsonb, updated_at = now()
            WHERE id = $2`, [JSON.stringify([
            { name: 'purchase', properties: { transaction_id: 'retry', price: 20000 } },
        ]), teamA.sessionIds[0]]);
        expect(await refreshRecentCustomEventRevenue(teamA.projectId)).toBe(false);
        const balances = async () => (await pg.client.query(`
            SELECT (SELECT count(*)::int FROM revenue_provider_transactions WHERE project_id = $1) AS n,
                   (SELECT sum(net_amount_cents)::int FROM project_revenue_daily WHERE project_id = $1) AS daily
        `, [teamA.projectId])).rows;
        expect(await balances()).toEqual([{ n: 5, daily: 1925 }]);
        await pg.client.query('ALTER TABLE project_revenue_daily DROP CONSTRAINT simulate_daily_failure');
        expect(await refreshRecentCustomEventRevenue(teamA.projectId)).toBe(true);
        expect(await refreshRecentCustomEventRevenue(teamA.projectId)).toBe(true);
        expect(await balances()).toEqual([{ n: 6, daily: 2001925 }]);

        // Preserve the provider ID when the same purchase arrives with a
        // corrected session day. Neither day may count it twice.
        await pg.client.query(`UPDATE sessions SET started_at = date_trunc('day', now()) - interval '2 days',
            updated_at = now() WHERE id = $1`, [teamA.sessionIds[0]]);
        expect(await refreshRecentCustomEventRevenue(teamA.projectId)).toBe(true);
        expect(await balances()).toEqual([{ n: 6, daily: 2001925 }]);
        const mismatch = await pg.client.query(`
            WITH tx AS (
                SELECT occurred_at::date AS date, currency, sum(net_cents) AS net
                FROM revenue_provider_transactions WHERE project_id = $1 GROUP BY 1, 2
            ), daily AS (
                SELECT date, currency, net_amount_cents AS net
                FROM project_revenue_daily WHERE project_id = $1 AND source_provider = 'custom_events'
            )
            SELECT 1 FROM tx FULL JOIN daily USING (date, currency) WHERE tx.net IS DISTINCT FROM daily.net
        `, [teamA.projectId]);
        expect(mismatch.rows).toHaveLength(0);

        // With both sources active the fallback runs after both indexed passes.
        // The same provider transaction IDs in separate projects stay isolated.
        await pg.client.query("UPDATE project_revenue_source_settings SET active_provider='custom_events' WHERE project_id=$1",
            [teamB.projectId]);
        await pg.client.query(`UPDATE sessions SET started_at=now()-interval '2 hours', updated_at=now(),
            events=$1::jsonb WHERE id=$2`, [JSON.stringify([
            { type: 'PuRcHaSe', properties: { transaction_id: 'mixed', price: 1.50 } },
        ]), teamB.sessionIds[1]]);
        await sweepRecentRevenue();
        await sweepRecentRevenue();
        expect(await balances()).toEqual([{ n: 6, daily: 2001925 }]);
        const other = await pg.client.query(`
            SELECT (SELECT count(*)::int FROM revenue_provider_transactions WHERE project_id = $1) AS n,
                   sum(net_amount_cents)::int AS net, sum(refund_count)::int AS refunds
              FROM project_revenue_daily WHERE project_id = $1`, [teamB.projectId]);
        expect(other.rows).toEqual([{ n: 3, net: 1200, refunds: 1 }]);

        // A 22-minute gap between starts leaves this rollup outside the
        // normal 15-minute overlap. Cover both the late indexed path and the
        // deferred case-insensitive scan, then prove a retry is idempotent.
        state.previousStart = String(Date.now() - 22 * 60_000);
        for (const [session, age, name] of [
            [teamA.sessionIds[1], 12, 'purchase'],
            [teamB.sessionIds[1], 2, 'PuRcHaSe'],
        ] as const) {
            const changed = await pg.client.query(`UPDATE sessions SET started_at=now()-$1::int*interval '1 hour',
                updated_at=now()-interval '19 minutes', events=events || $2::jsonb WHERE id=$3 RETURNING id`, [
                age, JSON.stringify([{ name, properties: { transaction_id: 'gap', price: 2.25 } }]), session,
            ]);
            expect(changed.rows).toEqual([{ id: session }]);
        }
        await sweepRecentRevenue();
        await sweepRecentRevenue();
        expect(await balances()).toEqual([{ n: 7, daily: 2002150 }]);
        const delayed = await pg.client.query(`
            SELECT count(*)::int AS n, sum(net_cents)::int AS net
            FROM revenue_provider_transactions WHERE project_id=$1`, [teamB.projectId]);
        expect(delayed.rows).toEqual([{ n: 4, net: 1425 }]);
    } finally {
        await pg.close();
    }
}, 30000);
