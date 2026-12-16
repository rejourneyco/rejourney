import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const mocks = vi.hoisted(() => ({
    selectResults: [] as unknown[][],
    executed: [] as unknown[],
    deletes: 0,
    set: vi.fn(async (..._args: unknown[]): Promise<string | null> => 'OK'),
    evalScript: vi.fn(async () => 1),
    refreshPending: vi.fn(async () => true),
    get: vi.fn(async (_key: string): Promise<string | null> => null),
}));

// A drizzle query chain that resolves to the next queued select result.
function chain(): any {
    const result = mocks.selectResults.shift() ?? [];
    const builder: any = {};
    for (const method of ['from', 'where', 'orderBy', 'groupBy', 'innerJoin', 'leftJoin', 'limit']) builder[method] = vi.fn(() => builder);
    builder.then = (resolve: (value: unknown) => unknown, reject: (err: unknown) => unknown) => Promise.resolve(result).then(resolve, reject);
    return builder;
}

vi.mock('../db/client.js', async () => {
    const schema = await import('../db/schema.js');
    const client = {
        select: vi.fn(() => chain()),
        selectDistinct: vi.fn(() => chain()),
        execute: vi.fn(async (query: unknown) => {
            mocks.executed.push(query);
            return [];
        }),
        delete: vi.fn(() => {
            mocks.deletes += 1;
            return { where: vi.fn(async () => undefined) };
        }),
    };
    const db = {
        ...client,
        transaction: vi.fn(async (run: (tx: typeof client) => Promise<unknown>) => run(client)),
    };
    return { ...schema, db, dbRead: db };
});
vi.mock('../db/redis.js', () => ({
    getRedis: () => ({ set: mocks.set, eval: mocks.evalScript, get: mocks.get, del: vi.fn(async () => 1) }),
}));
vi.mock('../services/clickhouseRevenueEventsSink.js', () => ({
    buildClickHouseRevenueEventRow: vi.fn((row: unknown) => row),
    writeRevenueEventsToClickHouse: vi.fn(async () => undefined),
}));

vi.mock('../services/revenueRefreshQueue.js', () => ({
    REVENUE_REFRESH_INTERVAL_SECONDS: 60,
    getRecentRevenueRefreshPending: mocks.refreshPending,
}));

const { getRevenueOverview, refreshRecentCustomEventRevenue, sweepRecentRevenue, getConnectedGenericRevenueProvidersDueForSync } = await import('../services/revenueSources.js');
const dialect = new PgDialect();

function connection(status = 'connected') {
    return {
        id: 'connection-1',
        projectId: 'project-1',
        provider: 'custom_events',
        status,
        customEventConfig: { revenueEventName: 'purchase_completed', revenueAmountProperty: 'amount', revenueCurrencyProperty: 'currency', defaultCurrency: 'usd', amountUnit: 'major' },
    };
}

beforeEach(() => {
    mocks.selectResults.length = 0;
    mocks.executed.length = 0;
    mocks.deletes = 0;
    mocks.set.mockReset();
    mocks.get.mockReset();
    mocks.get.mockResolvedValue(null);
    mocks.set.mockResolvedValue('OK');
    mocks.evalScript.mockClear();
});

describe('refreshRecentCustomEventRevenue', () => {
    it('imports only recent sessions without deleting existing revenue', async () => {
        mocks.selectResults.push([connection()], []);

        expect(await refreshRecentCustomEventRevenue('project-1')).toBe(true);

        expect(mocks.set).toHaveBeenCalledWith('revenue:refresh-import:project-1', '1', 'EX', 60, 'NX');
        // The import holds the per-project lock that full and scheduled syncs also take, then releases it.
        expect(mocks.set).toHaveBeenCalledWith('lock:revenue-custom-events:project-1', expect.any(String), 'PX', expect.any(Number), 'NX');
        expect(mocks.evalScript).toHaveBeenCalledTimes(1);
        expect(mocks.deletes).toBe(0);
        const { sql, params } = dialect.sqlToQuery(mocks.executed[0] as SQL);
        expect(sql).toContain('s.started_at >=');
        expect(mocks.executed).toHaveLength(2);
        expect(sql).toMatch(/AND \(s\.events @>[\s\S]+AND s\.started_at >= \$\d+\s+AND \(s\.started_at >= \$\d+ OR s\.updated_at >=/);
        const broad = dialect.sqlToQuery(mocks.executed[1] as SQL);
        expect(broad.sql).not.toContain('s.events @>');
        expect(broad.sql).not.toContain('s.updated_at >=');
        expect(broad.sql).toContain('lower(COALESCE(NULLIF');
        expect(broad.sql).toContain('s.started_at >=');
        // Re-importing unchanged purchases writes nothing.
        expect(sql).toContain('IS DISTINCT FROM');
        expect(params).toContain('[{"name":"purchase_completed"}]');
        const since = broad.params.find((param): param is Date => param instanceof Date);
        expect(Date.now() - (since?.getTime() ?? 0)).toBeGreaterThan(5.9 * 60 * 60 * 1000);
        expect(Date.now() - (since?.getTime() ?? 0)).toBeLessThan(6.1 * 60 * 60 * 1000);
    });

    it('runs at most once a minute per project', async () => {
        mocks.set.mockResolvedValue(null);

        expect(await refreshRecentCustomEventRevenue('project-1')).toBe(false);
        expect(mocks.set).toHaveBeenCalledTimes(1);
        expect(mocks.executed).toEqual([]);
    });

    it('skips while another import holds the project', async () => {
        mocks.set.mockResolvedValueOnce('OK').mockResolvedValueOnce(null);

        expect(await refreshRecentCustomEventRevenue('project-1')).toBe(false);
        expect(mocks.executed).toEqual([]);
        expect(mocks.evalScript).not.toHaveBeenCalled();
    });

    it('leaves a running full or scheduled sync alone', async () => {
        mocks.selectResults.push([connection('syncing')]);

        expect(await refreshRecentCustomEventRevenue('project-1')).toBe(false);
        expect(mocks.executed).toEqual([]);
        expect(mocks.evalScript).toHaveBeenCalledTimes(1);
    });

    it('never throws when the throttle is unavailable', async () => {
        mocks.set.mockRejectedValue(new Error('redis down'));

        expect(await refreshRecentCustomEventRevenue('project-1')).toBe(false);
        expect(mocks.executed).toEqual([]);
    });
});

describe('the Rejourney Events revenue overview', () => {
    it('shares a burst of identical requests only until the load settles', async () => {
        mocks.refreshPending.mockClear();
        mocks.selectResults.push([connection()], [{ activeProvider: 'custom_events' }]);
        const load = () => getRevenueOverview('project-1', { canManage: true });
        const results = await Promise.all(Array.from({ length: 100 }, load));
        expect(mocks.refreshPending).toHaveBeenCalledTimes(1);
        expect(results.every(result => result === results[0])).toBe(true);
        expect(await load()).not.toBe(results[0]);
    });

    it('isolates concurrent projects, permissions, filters and polling', async () => {
        const options = { canManage: true };
        const loads = [
            getRevenueOverview('a', options),
            getRevenueOverview('b', options),
            getRevenueOverview('a', { canManage: false }),
            getRevenueOverview('a', { ...options, currency: 'eur' }),
            getRevenueOverview('a', { ...options, timeRange: '7d' }),
            getRevenueOverview('a', { ...options, checkPendingOnly: true }),
        ];
        expect(new Set(await Promise.all(loads)).size).toBe(loads.length);
    });

    it('returns saved totals while a recent import is running without scanning session history', async () => {
        mocks.selectResults.push([connection()], [{ activeProvider: 'custom_events' }]);
        const overview = await getRevenueOverview('project-1', { canManage: true, currency: 'usd' });

        expect(overview.activeProvider).toBe('custom_events');
        expect(overview.importPending).toBe(true);
        expect(overview.syncPreview).toBeNull();
        expect(mocks.refreshPending).toHaveBeenLastCalledWith('project-1', true);
        expect(mocks.executed).toEqual([]);
        expect(mocks.set).not.toHaveBeenCalled();
    });

    it('checks the existing import when a viewer re-reads totals instead of queuing another one', async () => {
        mocks.selectResults.push([connection()], [{ activeProvider: 'custom_events' }]);
        await getRevenueOverview('project-1', { canManage: true, checkPendingOnly: true });

        expect(mocks.refreshPending).toHaveBeenLastCalledWith('project-1', false);
    });
});

describe('scheduled revenue freshness', () => {
    it('coalesces simultaneous ticks and scans only recently changed sessions', async () => {
        mocks.selectResults.push([{ projectId: 'project-1' }], [connection()], []);
        await Promise.all([sweepRecentRevenue(), sweepRecentRevenue()]);
        expect(mocks.executed).toHaveLength(2);
        expect(mocks.set).toHaveBeenCalledWith('revenue:scheduled-recent:project-1', '1', 'EX', 60, 'NX');
        const { sql, params } = dialect.sqlToQuery(mocks.executed[0] as SQL);
        expect(sql).toContain('s.started_at >=');
        expect(sql).toContain('s.updated_at >=');
        const dates = params.filter((p): p is Date => p instanceof Date);
        expect(sql).toContain('s.events @>');
        expect(params).toContain('[{"name":"purchase_completed"}]');
        expect(params).toContain('[{"type":"purchase_completed"}]');
        expect(dates.map(d => Math.round((Date.now() - d.getTime()) / 60000))).toEqual([10080, 15]);
        const broad = dialect.sqlToQuery(mocks.executed[1] as SQL);
        expect(broad.sql).not.toContain('s.events @>');
        expect(broad.sql).toContain('s.updated_at >=');
        expect(broad.params.filter((p): p is Date => p instanceof Date)
            .map(d => Math.round((Date.now() - d.getTime()) / 60000))).toEqual([360, 15]);
        expect(mocks.deletes).toBe(0);
    });

    it('still imports recent and late purchases during the slow scan cooldown', async () => {
        const config = connection().customEventConfig;
        mocks.get.mockResolvedValueOnce(JSON.stringify({
            revenueEventName: config.revenueEventName,
            revenueAmountProperty: config.revenueAmountProperty,
            revenueCurrencyProperty: config.revenueCurrencyProperty,
            defaultCurrency: 'usd', amountUnit: 'major',
            refundEventName: null, subscriberEventName: null, trialStartedEventName: null,
            subscriptionStartedEventName: null, cancellationEventName: null, conversionEventName: null,
        }));
        mocks.selectResults.push([connection()]);
        expect(await refreshRecentCustomEventRevenue('project-1', true)).toBe(true);
        expect(mocks.get).toHaveBeenCalledWith('revenue:wide-refresh:changes:project-1');
        expect(mocks.executed).toHaveLength(1);
        expect(dialect.sqlToQuery(mocks.executed[0] as SQL).sql).toContain('s.events @>');
        expect(mocks.deletes).toBe(0);
    });

    it('skips error connections and releases the import lease', async () => {
        mocks.selectResults.push([connection('error')]);
        expect(await refreshRecentCustomEventRevenue('project-1', true)).toBe(false);
        expect(mocks.executed).toEqual([]);
        expect(mocks.evalScript).toHaveBeenCalledOnce();
    });

    it('refreshes connected charts but backs off failures, empty accounts and full imports', async () => {
        const ago = (minutes: number) => new Date(Date.now() - minutes * 60000);
        const base = { provider: 'revenuecat', status: 'connected', newestSyncedAt: ago(60), lastSyncCompletedAt: ago(16) };
        mocks.selectResults.push([
            { ...base, projectId: 'due' },
            { ...base, projectId: 'fresh', lastSyncCompletedAt: ago(14) },
            { ...base, projectId: 'empty', newestSyncedAt: null },
            { ...base, projectId: 'failed', status: 'error', lastSyncCompletedAt: ago(500), lastSyncStartedAt: ago(20) },
            { ...base, projectId: 'busy', status: 'syncing', lastSyncStartedAt: ago(1) },
            { ...base, projectId: 'events', provider: 'custom_events' },
        ]);
        expect(await getConnectedGenericRevenueProvidersDueForSync()).toEqual([{ projectId: 'due', provider: 'revenuecat' }]);
    });
});
