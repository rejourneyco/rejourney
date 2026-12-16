import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const mocks = vi.hoisted(() => ({
    selectResults: [] as unknown[][],
    executed: [] as unknown[],
    deletes: 0,
    failExecution: 0,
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
            if (mocks.failExecution === mocks.executed.length) throw new Error('scan timed out');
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
const checkpoint = 'revenue:last-reconciled-start:project-1:connection-1';
const checkpoints = () => mocks.set.mock.calls.filter(([key]) => String(key).startsWith('revenue:last-reconciled-start:'));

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
    mocks.failExecution = 0;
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
        expect(checkpoints()).toHaveLength(0);
        expect(mocks.get).not.toHaveBeenCalledWith(checkpoint);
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
    it.each([
        ['normal', 4, 15, 15],
        ['delayed', 22, 24, 24],
        ['extended', 55, 57, 30],
        ['bounded', 359, 360, 30],
    ] as const)('covers the %s interval from the previous successful start', async (_, age, indexed, wide) => {
        const now = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
        mocks.get.mockImplementation(async key => key === checkpoint ? String(now - age * 60_000) : null);
        mocks.selectResults.push([connection()], [connection()], [connection()], [{ activeProvider: 'custom_events' }]);
        mocks.set.mockImplementation(async key => {
            if (key === checkpoint) expect(mocks.executed).toHaveLength(2);
            return 'OK';
        });
        try {
            await sweepRecentRevenue();
        } finally {
            clock.mockRestore();
        }
        expect(mocks.executed.map(q => dialect.sqlToQuery(q as SQL).params
            .filter((p): p is Date => p instanceof Date).map(d => (now - d.getTime()) / 60_000)))
            .toEqual([[10080, indexed], [360, wide]]);
        expect(checkpoints()).toEqual([[checkpoint, String(now), 'PX', 6 * 60 * 60_000]]);
    });

    it.each(['invalid', '0', 'NaN', '1e3', '9999999999999', null, undefined])(
        'keeps the normal lookback with checkpoint %s', async value => {
            mocks.get.mockImplementation(async key => {
                if (key !== checkpoint) return null;
                if (value === undefined) throw new Error('checkpoint read timed out');
                return value;
            });
            mocks.selectResults.push([connection()]);
            expect(await refreshRecentCustomEventRevenue('project-1', true)).toBe(true);
            expect(mocks.executed.map(q => {
                const dates = dialect.sqlToQuery(q as SQL).params.filter((p): p is Date => p instanceof Date);
                return Math.round((Date.now() - dates[1].getTime()) / 60_000);
            })).toEqual([15, 15]);
            expect(checkpoints()).toHaveLength(value === undefined ? 0 : 1);
        },
    );

    it('does not advance after a failed second scan, and tolerates checkpoint write errors', async () => {
        mocks.selectResults.push([connection()], [connection()]);
        mocks.failExecution = 2;
        expect(await refreshRecentCustomEventRevenue('project-1', true)).toBe(false);
        expect(checkpoints()).toHaveLength(0);
        mocks.set.mockImplementation(async key => {
            if (key === checkpoint) throw new Error('checkpoint write failed');
            return 'OK';
        });
        expect(await refreshRecentCustomEventRevenue('project-1', true)).toBe(true);
        expect(checkpoints()).toHaveLength(1);
        expect(mocks.executed).toHaveLength(4);
        expect(mocks.evalScript).toHaveBeenCalledTimes(2);
    });

    it('checks every active project before scanning alternative spellings', async () => {
        const a = connection();
        const b = { ...connection(), id: 'connection-2', projectId: 'project-2' };
        const active = { activeProvider: 'custom_events' };
        mocks.selectResults.push([a, b], [a], [b], [a], [active], [b], [active]);
        const now = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
        // An intervening project is slow enough to move a boundary.
        mocks.get.mockImplementationOnce(async () => {
            clock.mockReturnValue(now + 4 * 60_000);
            return null;
        });
        try {
            await Promise.all([sweepRecentRevenue(), sweepRecentRevenue()]);
        } finally {
            clock.mockRestore();
        }
        const queries = mocks.executed.map(q => dialect.sqlToQuery(q as SQL));
        expect(queries.map(q => [q.sql.includes('s.events @>'), q.params.includes(a.projectId)])).toEqual([
            [true, true], [true, false], [false, true], [false, false],
        ]);
        expect(checkpoints()).toEqual([
            [checkpoint, String(now), 'PX', 6 * 60 * 60_000],
            ['revenue:last-reconciled-start:project-2:connection-2', String(now + 4 * 60_000), 'PX', 6 * 60 * 60_000],
        ]);
        expect(queries[2].params.filter((p): p is Date => p instanceof Date)
            .map(p => (now - p.getTime()) / 60_000)).toEqual([360, 15]);
        expect(mocks.set.mock.calls.filter(([key]) => String(key).startsWith('revenue:scheduled-recent:'))).toHaveLength(2);
        expect(mocks.set.mock.calls.filter(([key]) => String(key).startsWith('lock:revenue-custom-events:'))).toHaveLength(4);
        expect(mocks.evalScript).toHaveBeenCalledTimes(4);
        expect(mocks.deletes).toBe(0);
    });

    it('releases each lease and skips changed rules or providers before the second pass', async () => {
        const a = connection();
        const b = { ...connection(), id: 'connection-2', projectId: 'project-2' };
        const changed = { ...a, customEventConfig: { ...a.customEventConfig, revenueEventName: 'pay' } };
        mocks.selectResults.push([a, b], [a], [b], [changed], [b], [{ activeProvider: 'revenuecat' }]);
        await sweepRecentRevenue();
        expect(mocks.executed).toHaveLength(2);
        expect(checkpoints()).toHaveLength(0);
        expect(mocks.executed.every(q => dialect.sqlToQuery(q as SQL).sql.includes('s.events @>'))).toBe(true);
        expect(mocks.evalScript).toHaveBeenCalledTimes(4);
        expect(mocks.deletes).toBe(0);
    });

    it('leaves the competing importer alone and still reconciles the other project', async () => {
        const a = connection();
        const b = { ...connection(), id: 'connection-2', projectId: 'project-2' };
        mocks.selectResults.push([a, b], [a], [b], [b], [{ activeProvider: 'custom_events' }]);
        let claims = 0;
        mocks.set.mockImplementation(async key => {
            if (key === 'lock:revenue-custom-events:project-1' && ++claims === 2) return null;
            return 'OK';
        });
        await sweepRecentRevenue();
        expect(mocks.executed).toHaveLength(3);
        const scan = dialect.sqlToQuery(mocks.executed[2] as SQL);
        expect(scan.sql).not.toContain('s.events @>');
        expect(scan.params).toContain(b.projectId);
        expect(checkpoints().map(([key]) => key)).toEqual(['revenue:last-reconciled-start:project-2:connection-2']);
        expect(mocks.evalScript).toHaveBeenCalledTimes(3);
        expect(mocks.deletes).toBe(0);
    });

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
        mocks.get.mockResolvedValueOnce(null).mockResolvedValueOnce(JSON.stringify({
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
        expect(checkpoints()).toHaveLength(0);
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
