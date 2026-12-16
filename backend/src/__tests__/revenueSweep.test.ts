import { expect, it, vi } from 'vitest';
import { createPgliteHarness, type PgliteHarness } from './helpers/pgliteHarness.js';

const state = vi.hoisted(() => ({ harness: null as PgliteHarness | null }));
vi.mock('../db/client.js', () => ({ db: state.harness!.db, dbRead: state.harness!.db }));
vi.mock('../db/redis.js', () => ({
    getRedis: () => ({ set: async () => 'OK', eval: async () => 1 }),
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
    } finally {
        await pg.close();
    }
}, 30000);
