import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
    query: vi.fn(),
    cache: vi.fn(async () => undefined),
    visitor: vi.fn(async () => null),
}));

vi.mock('../db/client.js', async () => {
    const schema = await import('../db/schema.js');
    const { drizzle } = await import('drizzle-orm/node-postgres');
    // Let Drizzle generate SQL and map rows just as it does on the wire.
    const db = drizzle({ client: { query: state.query } as any });
    return { ...schema, db, dbRead: db };
});

vi.mock('../db/redis.js', () => ({ setIngestSessionCache: state.cache }));
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../middleware/index.js', () => ({
    ApiError: {
        internal: (msg: string) => new Error(msg),
        conflict: (msg: string) => new Error(msg),
    },
}));
vi.mock('../services/visitorLedger.js', () => ({
    assignSessionVisitorForRow: state.visitor,
    isVisitorLedgerWriteEnabled: () => true,
}));
vi.mock('../services/videoRetention.js', () => ({
    FREE_VIDEO_RETENTION_TIER: 1,
    normalizeVideoRetentionTier: () => 1,
    getVideoRetentionDetailsForTier: async () => ({ tier: 1, days: 7 }),
}));
vi.mock('../utils/requestIp.js', () => ({ getRequestIp: () => null }));
vi.mock('../services/recording.js', () => ({ lookupGeoIp: vi.fn() }));

import {
    ensureIngestSession,
    ingestSessionSelection,
    invalidateProjectRetentionCache,
    resolveLifecycleSession,
} from '../services/ingestSessionLifecycle.js';

const project = '00000000-0000-4000-8000-000000000001';
const id = `session_${Date.now() - 20_000}_mobile`;
const start = '2026-01-10 01:02:03';
const fields = Object.keys(ingestSessionSelection);

function row(extra: Record<string, unknown> = {}) {
    const values: Record<string, unknown> = {
        id, projectId: project, platform: 'ios', status: 'processing',
        startedAt: start, createdAt: start, isSampledIn: true, geoCountryCode: 'US',
        replayRetentionState: 'not_available', retentionDays: 7, metadata: {},
        ...extra,
    };
    return fields.map(key => values[key] ?? null);
}

let reads: unknown[][][];
let inserts: unknown[][];
let queries: string[];
const sessionReads = () => queries.filter(sql => sql.includes('from "sessions"'));
const metricsWrites = () => queries.filter(sql => sql.startsWith('insert into "session_metrics"'));

beforeEach(() => {
    vi.clearAllMocks();
    invalidateProjectRetentionCache(project);
    reads = [];
    inserts = [];
    queries = [];
    state.query.mockImplementation(async ({ text }: { text: string }) => {
        queries.push(text);
        if (text.includes('from "projects"')) return { rows: [[1]] };
        if (text.startsWith('insert into "sessions"')) return { rows: inserts };
        if (text.startsWith('insert into "session_metrics"')) return { rows: [] };
        if (text.includes('from "sessions"') && reads.length) return { rows: reads.shift() };
        throw new Error('Unexpected query: ' + text);
    });
});

describe('session creation', () => {
    it('uses the winning insert, including defaults, for visitor, metrics and cache work', async () => {
        reads = [[]];
        inserts = [row({ replayQuotaBillingExhausted: true, replayRetentionState: 'analytics_only' })];
        const result = await ensureIngestSession(project, id);
        expect(result.created).toBe(true);
        expect(result.session).toMatchObject({
            id, projectId: project, replayQuotaBillingExhausted: true,
            replayRetentionState: 'analytics_only', createdAt: new Date(start + 'Z'),
        });
        expect(sessionReads()).toHaveLength(1);
        const insert = queries.find(sql => sql.startsWith('insert into "sessions"'))!;
        expect(insert).toContain('on conflict do nothing returning');
        const returning = insert.split(' returning ')[1];
        for (const col of Object.values(ingestSessionSelection)) expect(returning).toContain('"' + col.name + '"');
        expect(returning).not.toContain('"events"');
        expect(metricsWrites()).toHaveLength(1);
        expect(state.visitor).toHaveBeenCalledWith(result.session);
        expect(state.cache).toHaveBeenCalledWith(project, result.session);
    });

    it('uses a fresh statement when another writer created the row', async () => {
        reads = [[], [row({ visitorSessionOrdinal: 8, sdkVersion: '1.2' })]];
        const result = await ensureIngestSession(project, id);
        expect(result.created).toBe(false);
        expect(result.session.sdkVersion).toBe('1.2');
        expect(sessionReads()).toHaveLength(2);
        expect(metricsWrites()).toHaveLength(0);
        expect(state.visitor).not.toHaveBeenCalled();
        expect(state.cache).toHaveBeenCalledWith(project, result.session);
    });

    it('refuses a conflicting session from another project before any secondary writes', async () => {
        reads = [[], [row({ projectId: 'other' })]];
        await expect(ensureIngestSession(project, id)).rejects.toThrow('different project');
        expect(metricsWrites()).toHaveLength(0);
        expect(state.visitor).not.toHaveBeenCalled();
        expect(state.cache).not.toHaveBeenCalled();
    });

    it('fails if the winner vanished before the conflict read', async () => {
        reads = [[], []];
        await expect(ensureIngestSession(project, id)).rejects.toThrow('Failed to materialize');
        expect(metricsWrites()).toHaveLength(0);
        expect(state.cache).not.toHaveBeenCalled();
    });
});

describe('pause and end lookup', () => {
    it('gets current lifecycle fields without joining metrics or reading events', async () => {
        reads = [[row({ status: 'completed', sdkPauseId: 'paused' })]];
        const result = await resolveLifecycleSession(project, id);
        expect(result).toMatchObject({ session: { id, status: 'completed', sdkPauseId: 'paused' }, resolution: 'existing' });
        expect(queries).toHaveLength(1);
        expect(queries[0]).not.toMatch(/join|session_metrics|"events"/i);
    });

    it('still rechecks the row after creating a fresh missing session', async () => {
        reads = [[], [], [row({ status: 'completed' })]];
        inserts = [row()];
        const result = await resolveLifecycleSession(project, id);
        expect(result).toMatchObject({ session: { id, status: 'completed' }, resolution: 'materialized' });
        expect(metricsWrites()).toHaveLength(1);
        expect(sessionReads()).toHaveLength(3);
        for (const read of sessionReads()) expect(read).not.toContain('session_metrics');
    });

    it('does not return a different project if the row changes after materialization', async () => {
        reads = [[], [], [row({ projectId: 'other' })]];
        inserts = [row()];
        expect(await resolveLifecycleSession(project, id)).toEqual({ session: null, resolution: 'ignored_stale_missing' });
    });

    it('ignores stale IDs without creating a session', async () => {
        reads = [[]];
        expect(await resolveLifecycleSession(project, 'stale')).toEqual({ session: null, resolution: 'ignored_stale_missing' });
        expect(queries).toHaveLength(1);
    });
});
