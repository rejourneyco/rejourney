import { beforeEach, describe, expect, it, vi } from 'vitest';

const { updates, heatmapRollups } = vi.hoisted(() => ({
    updates: [] as { table: unknown; values: Record<string, any> }[],
    heatmapRollups: [] as Record<string, any>[],
}));

vi.mock('drizzle-orm', () => {
    const sql = (strings: TemplateStringsArray, ...values: unknown[]) => ({ sql: strings.join('?'), values });
    const any = () => ({});
    return { sql, and: any, eq: any, isNotNull: any, isNull: any, lt: any, notInArray: any, or: any };
});

vi.mock('../db/client.js', () => {
    const table = (name: string) => new Proxy({ name }, { get: (target, key) => (key in target ? (target as any)[key] : `${name}.${String(key)}`) });
    const tables = { sessions: table('sessions'), sessionMetrics: table('session_metrics'), errors: table('errors'), recordingArtifacts: table('recording_artifacts') };
    return {
        ...tables,
        db: {
            update: (target: unknown) => ({
                set: (values: Record<string, any>) => {
                    updates.push({ table: target, values });
                    return { where: async () => undefined };
                },
            }),
            insert: () => ({ values: () => ({ onConflictDoNothing: async () => undefined, returning: async () => [] }) }),
            select: () => {
                const builder: any = {};
                builder.from = () => builder;
                builder.where = () => builder;
                builder.limit = async () => [];
                return builder;
            },
        },
    };
});
vi.mock('../db/s3.js', () => ({ downloadFromS3ForArtifact: vi.fn(async () => null) }));
vi.mock('../services/issueTracker.js', () => ({ resolveIssueUserId: vi.fn(async () => undefined), trackANRAsIssue: vi.fn(async () => undefined), trackErrorAsIssue: vi.fn(async () => undefined) }));
vi.mock('../services/stabilityIngest.js', () => ({ persistAnrOccurrence: vi.fn(async () => ({ inserted: false })) }));
vi.mock('../services/visitorLedger.js', () => ({ assignSessionVisitorById: vi.fn(async () => undefined) }));
vi.mock('../services/clickhouseApiStatsSink.js', () => ({
    buildClickHouseApiEndpointEventRow: vi.fn(() => ({})),
    writeApiEndpointEventsToClickHouse: vi.fn(async () => undefined),
}));
vi.mock('../services/clickhouseProductRollupsSink.js', () => ({
    buildClickHouseScreenHeatmapDailyRollupRows: vi.fn((params: Record<string, any>) => {
        heatmapRollups.push(params);
        return [];
    }),
    writeScreenHeatmapDailyRollupsToClickHouse: vi.fn(async () => undefined),
}));

import { buildClickHouseApiEndpointEventRow } from '../services/clickhouseApiStatsSink.js';
import { summarizeNativeNetworkArtifact } from '../services/nativeArtifactProcessing.js';
import { processEventsArtifact } from '../services/ingestEventArtifactProcessor.js';

const log = { child: () => log, debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() } as any;
const gameplayId = '7d3a9c1e5b2f4a6d8c0e1f2a3b4c5d6e';
const base = 1_770_000_000_000;
const tap = (offset: number, extra: Record<string, unknown> = {}) => ({
    type: 'touch', gestureType: 'tap', x: 120, y: 240, rageEligible: true,
    touches: [{ x: 120, y: 240, timestamp: base + offset }], timestamp: base + offset, ...extra,
});

async function ingest(events: unknown[]) {
    updates.length = 0;
    heatmapRollups.length = 0;
    await processEventsArtifact(
        { sessionId: 'session-1', artifactId: 'artifact-1' },
        { id: 'session-1', platform: 'ios', deviceId: 'device-1', startedAt: new Date(base), sdkPausedAt: null },
        { touchCount: 0, rageTapCount: 0, deadTapCount: 0, screensVisited: [], eventsSizeBytes: 0 },
        'project-1',
        Buffer.from(JSON.stringify({ events, deviceInfo: { screenWidth: 1080, screenHeight: 1920 } })),
        log,
        { recomputeMobileFrustrationCounts: false },
    );
    const metrics = updates.find((entry) => String((entry.table as any).name) === 'session_metrics' && 'touchCount' in entry.values)?.values;
    const stored = updates.find((entry) => String((entry.table as any).name) === 'sessions' && 'events' in entry.values)?.values.events;
    return { metrics, stored };
}

describe('ingest of gameplay intervals', () => {
    beforeEach(() => vi.clearAllMocks());

    it('counts taps during play as activity but never as rage taps or heatmap touches', async () => {
        const { metrics } = await ingest([
            { type: 'navigation', screen: 'Arena', timestamp: base },
            { type: 'gameplay', phase: 'start', gameplayId, name: 'arena', continued: false, startedAt: base + 50, timestamp: base + 50 },
            ...[100, 200, 300, 400, 500].map((offset) => tap(offset, { gameplayId })),
            { type: 'gameplay', phase: 'end', gameplayId, name: 'arena', outcome: 'quit', durationMs: 550, timestamp: base + 600 },
            { type: 'navigation', screen: 'Menu', timestamp: base + 700 },
            ...[800, 900, 1000].map((offset) => tap(offset)),
        ]);
        expect(metrics).toMatchObject({ touchCount: 8, rageTapCount: 1, deadTapCount: 0 });
        const arena = heatmapRollups.find((rollup) => rollup.screenName === 'Arena');
        const menu = heatmapRollups.find((rollup) => rollup.screenName === 'Menu');
        expect(arena).toBeUndefined();
        expect(Object.values(menu?.touchBuckets ?? {}).reduce((sum: number, count) => sum + Number(count), 0)).toBe(3);
        expect(Object.values(menu?.rageTapBuckets ?? {}).reduce((sum: number, count) => sum + Number(count), 0)).toBe(1);
    });

    it('ignores frustration shapes reported for input during play', async () => {
        const { metrics } = await ingest([
            { type: 'navigation', screen: 'Arena', timestamp: base },
            { type: 'rage_tap', x: 10, y: 10, gameplayId, timestamp: base + 100 },
            { type: 'dead_tap', x: 10, y: 10, gameplayId, timestamp: base + 200 },
            { type: 'gesture', gestureType: 'dead_tap', frustrationKind: 'dead_tap', x: 10, y: 10, gameplayId, timestamp: base + 300 },
            { type: 'gesture', gestureType: 'rage_tap', frustrationKind: 'rage_tap', x: 10, y: 10, timestamp: base + 400 },
        ]);
        expect(metrics).toMatchObject({ rageTapCount: 1, deadTapCount: 0 });
    });

    it('stores gameplay markers with headroom past the custom-event cap', async () => {
        const start = { type: 'gameplay', phase: 'start', gameplayId, name: 'arena', timestamp: base + 50 };
        const custom = { type: 'custom', name: 'coin_collected', payload: '{}', timestamp: base + 60 };
        const { stored } = await ingest([start, custom]);
        expect(stored.sql).toContain('jsonb_array_length');
        expect(stored.values).toContain(2000);
        expect(stored.values).toContain(2500);
        expect(stored.values).toContain(JSON.stringify([custom]));
        expect(stored.values).toContain(JSON.stringify([start]));
        // Markers never count as custom analytics events.
        const { metrics } = await ingest([start]);
        expect(metrics).toMatchObject({ customEventCount: 0 });
    });
});

describe('canonical network telemetry rollup', () => {
    beforeEach(() => vi.clearAllMocks());

    it('matches the JavaScript metrics and endpoint row inputs when the native addon is installed', async ({ skip }) => {
        const events = [
            { type: 'network_request', timestamp: base, url: 'https://api.example.com/static/a.png?w=1' },
            { type: 'network_request', timestamp: base + 12, url: 'https://api.example.com/v2/items/123?q=1', method: 'post', statusCode: 200, duration: 15.25 },
            { type: 'api_call', timestamp: base / 1000 + 1, endpoint: '/v2/items', statusCode: 503, success: false, duration: 91 },
            { type: 'network_request', timestamp: base + 99, url: 'https://assets.rejourney.co/internal' },
        ].map((event) => ({ ...event, responseBody: 'payload'.repeat(3000) }));
        const addon = summarizeNativeNetworkArtifact(Buffer.from(JSON.stringify({ events })));
        if (!addon) return skip();
        expect(await addon).toMatchObject({ totalCount: 2, successCount: 1, errorCount: 1 });

        const native = await ingest(events);
        const rowBuilder = vi.mocked(buildClickHouseApiEndpointEventRow);
        const nativeRows = [...rowBuilder.mock.calls];
        rowBuilder.mockClear();
        vi.stubEnv('RJ_NATIVE_EVENT_ROLLUP', 'false');
        try {
            const legacy = await ingest(events);
            expect(native.metrics).toEqual(legacy.metrics);
            expect(nativeRows).toEqual(rowBuilder.mock.calls);
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('preserves interleaved touches, gameplay, custom events and original network indices', async ({ skip }) => {
        const events = [
            { type: 'network_request', timestamp: base - 1000, responseBody: 'é🙂legacy'.repeat(18_000), endpoint: '/v2/catalog', statusCode: 200, duration: 6.25 },
            { type: 'navigation', timestamp: base, screen: 'Menu' },
            tap(100),
            { type: 'api_call', timestamp: base + 150, url: 'https://api.example.com/static/logo.png?q=1' },
            tap(200),
            tap(300),
            { type: 'gameplay', phase: 'start', gameplayId, timestamp: base + 500 },
            { type: 'custom', name: 'shop_viewed', properties: { category: 'sample' }, timestamp: base + 700 },
            { type: 'api_call', timestamp: base + 1000, endpoint: '/v2/cart', statusCode: 403, duration: 25.75 },
        ];
        const scan = summarizeNativeNetworkArtifact(Buffer.from(JSON.stringify({ events })));
        if (!scan) return skip();
        const projection = await scan;
        expect(projection?.rows.map((row) => row.index)).toEqual([0, 8]);
        expect(JSON.parse(projection!.remainingEvents!)).toEqual([1, 2, 4, 5, 6, 7].map((index) => events[index]));

        const native = await ingest(events);
        const nativeHeatmaps = [...heatmapRollups];
        const rowBuilder = vi.mocked(buildClickHouseApiEndpointEventRow);
        const nativeRows = [...rowBuilder.mock.calls];
        expect(native.metrics).toMatchObject({
            touchCount: 3,
            rageTapCount: 1,
            apiTotalCount: 2,
            apiAvgResponseMs: 16,
        });
        expect(nativeRows.map(([row]) => row.eventIndex)).toEqual([0, 8]);
        rowBuilder.mockClear();

        vi.stubEnv('RJ_NATIVE_EVENT_ROLLUP', 'false');
        try {
            const fallback = await ingest(events);
            expect(native).toEqual(fallback);
            expect(nativeHeatmaps).toEqual(heatmapRollups);
            expect(nativeRows).toEqual(rowBuilder.mock.calls);
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('keeps a legacy tap reset in the worker when it occurs on a network event', async ({ skip }) => {
        const events = [
            { type: 'network_request', timestamp: base - 1000, responseBody: 'legacy payload'.repeat(14_000), endpoint: '/v2/catalog' },
            { type: 'navigation', timestamp: base, screen: 'Menu' },
            tap(100),
            tap(200),
            { type: 'network_request', timestamp: base + 250, endpoint: '/v2/cart', properties: { rageEligible: false } },
            tap(300),
        ];
        const scan = summarizeNativeNetworkArtifact(Buffer.from(JSON.stringify({ events })));
        if (!scan) return skip();
        expect(await scan).toBeNull();
        expect((await ingest(events)).metrics).toMatchObject({ touchCount: 3, rageTapCount: 0, apiTotalCount: 2 });
    });
});
