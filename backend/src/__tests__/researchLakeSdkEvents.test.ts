import { gzipSync } from 'node:zlib';
import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
    buildSdkEventTimeline,
    buildSdkFlowEdges,
    sdkEventTimelineQualityFields,
    sdkLifecycleEvidence,
    unavailableSdkEventTimeline,
    type SdkEventArtifact,
    type SdkPositionBuckets,
} from '../services/researchLakeSdkEvents.js';
import { __researchLakeTestInternals } from '../services/researchLake.js';
import { hashNativeResearchIdentifiers } from '../services/nativeArtifactProcessing.js';

const hash = (value: string, length = 24): string => createHmac('sha256', 'test-secret').update(value).digest('hex').slice(0, length);
const positionBuckets = (x: number, y: number, width: number | null, height: number | null): SdkPositionBuckets => ({
    x_norm_bucket: width ? Math.round((x / width) * 1000) : null,
    y_norm_bucket: height ? Math.round((y / height) * 1000) : null,
    x_cell: width ? Math.floor((x / width) * 64) : null,
    y_cell: height ? Math.floor((y / height) * 128) : null,
});

const startedAt = new Date('2026-08-10T07:18:17.588Z');
const t = (offsetMs: number): number => startedAt.getTime() + offsetMs;

function artifact(id: string, startTime: number | null = null): SdkEventArtifact {
    return { id, kind: 'events', s3ObjectKey: `sessions/s1/${id}.json`, start_time: startTime, size_bytes: 1000, declared_size_bytes: 1000 };
}

function envelope(events: unknown[], deviceInfo: Record<string, unknown> | null = { screenWidth: 414, screenHeight: 896 }): Buffer {
    return Buffer.from(JSON.stringify({ version: 1, sessionId: 'session_abcdefghijklmnopqrst', sdk: { name: 'rn', version: '1.1.0' }, deviceInfo, events }), 'utf8');
}

const baseEvents = [
    { type: 'custom', name: 'onboarding_step', payload: { secret: 'user@example.com' }, timestamp: t(25) },
    { type: 'navigation', screen: 'Intro', screenName: 'Intro', viewId: 'view-1', entering: true, timestamp: t(300) },
    { type: 'touch', gestureType: 'tap', label: 'Next', x: 319.4, y: 716.2, touches: [{ x: 319.4, y: 716.2, timestamp: t(2531) }], timestamp: t(2531) },
    { type: 'touch', gestureType: 'tap', label: 'UIKeyboardLayoutStar', x: 100, y: 800, timestamp: t(2600) },
    { type: 'gesture', gestureType: 'dead_tap', frustrationKind: 'dead_tap', label: 'Next', x: 319, y: 716, timestamp: t(3202) },
    { type: 'rage_tap', label: 'Next', x: 319, y: 716, count: 3, timestamp: t(3497) },
    { type: 'gesture', gestureType: 'swipe', direction: 'left', x: 10, y: 10, timestamp: t(4000) },
    { type: 'network_request', method: 'get', url: 'https://api.example.com/users/12345/profile?x=1', statusCode: 500, duration: 812, success: false, errorMessage: 'boom', requestBodySize: 0, responseBodySize: 2048, timestamp: t(5000) },
    { type: 'log', level: 'WARN', message: 'session_abcdefghijklmnop leaked 10.0.0.1', timestamp: t(5100) },
    { type: 'navigation', screen: 'Register', entering: true, timestamp: t(6572) },
    { type: 'app_background', timestamp: t(8000) },
    { type: 'app_foreground', totalBackgroundTime: 1500, timestamp: t(9500) },
    { type: 'user_identity_changed', userId: 'u-1', timestamp: t(9600) },
    { type: 'motion', timestamp: t(9700) },
    { type: 'something_new', timestamp: t(9800) },
    { type: 'keyboard_show', timestamp: t(9900) },
    { type: 'anr', durationMs: 5000, timestamp: t(10000) },
];

async function buildFixture(options: { gzip?: boolean; bare?: boolean; missing?: string[] } = {}) {
    const artifacts = [artifact('b', t(3000)), artifact('a', t(0))];
    const payloads: Record<string, Buffer> = {
        a: options.bare ? Buffer.from(JSON.stringify(baseEvents.slice(0, 9))) : envelope(baseEvents.slice(0, 9)),
        b: envelope(baseEvents.slice(9), null),
    };
    return buildSdkEventTimeline({
        session: { started_at: startedAt, ended_at: new Date(t(10_500)) },
        artifacts,
        projectKey: 'projkey',
        hash,
        positionBuckets,
        download: async (a) => {
            if (options.missing?.includes(a.id)) return null;
            const body = payloads[a.id];
            return options.gzip === false ? body : gzipSync(body);
        },
    });
}

describe('SDK event timeline builder', () => {
    it('projects large SDK artifacts without changing rows, provenance, or the size budget', async () => {
        const richEvents = [
            ...baseEvents,
            {
                type: 'gesture',
                properties: {
                    x: '33',
                    y: '42',
                    timestamp: t(6900),
                    frustrationKind: 'dead_tap',
                    gameplayId: 'game-1',
                    discarded: 'x'.repeat(2_300_000),
                },
                payload: { timestamp: t(6900), secret: 'should not be exported' },
            },
        ];
        const raw = envelope(richEvents);
        const compressed = gzipSync(raw);
        const options = {
            session: { started_at: startedAt },
            artifacts: [artifact('rich')],
            projectKey: 'projkey',
            hash,
            positionBuckets,
        };
        const projected = await buildSdkEventTimeline({ ...options, download: async () => raw });
        const projectedGzip = await buildSdkEventTimeline({ ...options, download: async () => compressed });
        let reference;
        vi.stubEnv('RJ_NATIVE_SDK_EVENT_PROJECTION', 'false');
        try {
            reference = await buildSdkEventTimeline({ ...options, download: async () => raw });
        } finally {
            vi.unstubAllEnvs();
        }

        expect(projected).toEqual(reference);
        expect(projectedGzip).toEqual(reference);
        const gesture = projected.rows.find((row) => row.source_event_ordinal === baseEvents.length);
        expect(gesture).toMatchObject({ elapsed_ms: 6900, x: 33, y: 42, gesture_kind: 'dead_tap' });
        const oversized = await buildSdkEventTimeline({
            ...options,
            maxDecompressedBytes: 2 * 1024 * 1024,
            download: async () => raw,
        });
        expect(oversized.summary.sdk_event_artifact_oversized_count).toBe(1);
    });

    it('reads gzipped envelopes without a .gz key and orders rows across artifacts', async () => {
        const timeline = await buildFixture();
        expect(timeline.summary.sdk_event_timeline).toBe('observed');
        expect(timeline.summary.sdk_event_artifact_count).toBe(2);
        expect(timeline.summary.sdk_event_artifact_missing_count).toBe(0);
        const types = timeline.rows.map((row) => row.type);
        expect(types).toEqual([
            'custom', 'navigation', 'touch', 'touch', 'gesture', 'gesture', 'gesture', 'network_request', 'log',
            'navigation', 'app_background', 'app_foreground', 'keyboard', 'anr',
        ]);
        expect(timeline.rows.map((row) => row.index)).toEqual(timeline.rows.map((_, index) => index));
        // Artifact "a" starts first even though it was listed second.
        expect(timeline.rows[0].source_artifact_index).toBe(0);
        expect(timeline.rows[9].source_artifact_index).toBe(1);
        expect(timeline.summary.sdk_event_unrecognized_count).toBe(1);
        expect(timeline.summary.sdk_event_type_counts.touch).toBe(2);
    });

    it('preserves privacy-safe identifiers and navigation across artifacts when batching HMAC', async () => {
        const artifacts = [artifact('later', t(50_000)), artifact('earlier', t(0))];
        const entries = Array.from({ length: 80 }, (_, idx) => ({
            type: 'custom', name: `Unique test identifier 🌈 ${idx}`, timestamp: t(80 * idx + 2_000),
        }));
        const bodies = {
            earlier: envelope([
                { type: 'navigation', screen: 'Test screen 🌈', viewId: 'test-view', entering: true, timestamp: t(25) },
                { type: 'navigation', screen: 'Leaving screen', entering: false, timestamp: t(50) },
                { type: 'touch', label: 'Test button', x: 4, y: 9, timestamp: t(300) },
                ...entries,
            ]),
            later: envelope(entries.map((event) => ({ ...event, timestamp: event.timestamp + 50_000 }))),
        };
        const options = {
            session: { started_at: startedAt }, artifacts, projectKey: 'test-project', positionBuckets, hash,
            download: async (item: SdkEventArtifact) => bodies[item.id as keyof typeof bodies],
        };
        const reference = await buildSdkEventTimeline(options);
        const expectedScreen = hash('test-project:screen:Test screen 🌈', 20);
        expect(reference.rows.at(-1)?.screen_key).toBe(expectedScreen);
        expect(JSON.stringify(reference)).not.toContain('Unique test identifier');

        let batches = 0;
        const batched = await buildSdkEventTimeline({
            ...options,
            hashIdentifiers: async (values) => {
                batches += 1;
                const native = await hashNativeResearchIdentifiers(Buffer.from('test-secret'), values);
                if (native) expect(native).toEqual(values.map((value) => hash(value, 20)));
                return native;
            },
        });
        expect(batches).toBe(2);
        expect(batched).toEqual(reference);
        const recovered = await buildSdkEventTimeline({
            ...options,
            hashIdentifiers: async () => { throw new Error('simulated native failure'); },
        });
        expect(recovered).toEqual(reference);
    });

    it('consumes sequentially downloaded artifacts before fetching the next one', async () => {
        let firstProcessed = false;
        let secondSawFirstProcessed = false;
        const timeline = await buildSdkEventTimeline({
            session: { started_at: startedAt },
            artifacts: [artifact('a', t(0)), artifact('b', t(10))],
            projectKey: 'projkey',
            hash: (value, length) => {
                if (value === 'projkey:artifact:a') firstProcessed = true;
                return hash(value, length);
            },
            positionBuckets,
            artifactConcurrency: 1,
            download: async (item) => {
                if (item.id === 'b') secondSawFirstProcessed = firstProcessed;
                return envelope([{ type: 'custom', name: item.id, timestamp: t(1) }]);
            },
        });
        expect(secondSawFirstProcessed).toBe(true);
        expect(timeline.rows.map((row) => row.source_artifact_index)).toEqual([0, 1]);
    });

    it('accepts plain JSON and bare arrays', async () => {
        const plain = await buildFixture({ gzip: false });
        expect(plain.rows).toHaveLength(14);
        const bare = await buildFixture({ bare: true });
        expect(bare.rows).toHaveLength(14);
        // Bare arrays carry no device info, so coordinates stay unbucketed.
        expect(bare.rows[2].screen_width).toBeNull();
        expect(bare.rows[2].x_cell).toBeNull();
    });

    it('maps taps, detectors, coordinates and keyboard surfaces', async () => {
        const { rows } = await buildFixture();
        const tap = rows[2];
        expect(tap.gesture_kind).toBe('tap');
        expect(tap.frustration_kind).toBeNull();
        expect(tap.x).toBe(319);
        expect(tap.y).toBe(716);
        expect(tap.screen_width).toBe(414);
        expect(tap.x_cell).toBe(49);
        expect(tap.target_key).toBe(hash('projkey:sdk-target:Next', 20));
        expect(tap.is_keyboard_surface).toBe(false);
        expect(tap.screen_key).toBe(hash('projkey:screen:Intro', 20));
        expect(tap.elapsed_ms).toBe(2531);
        expect(rows[3].is_keyboard_surface).toBe(true);
        expect(rows[4].frustration_kind).toBe('dead_tap');
        expect(rows[4].gesture_kind).toBe('dead_tap');
        expect(rows[5].frustration_kind).toBe('rage_tap');
        expect(rows[5].type).toBe('gesture');
        expect(rows[5].tap_count).toBe(3);
        expect(rows[6].gesture_kind).toBe('swipe');
        expect(rows[6].direction).toBe('left');
    });

    it('carries navigation screen keys forward and hashes view ids', async () => {
        const { rows } = await buildFixture();
        expect(rows[1].screen_key).toBe(hash('projkey:screen:Intro', 20));
        expect(rows[1].view_key).toBe(hash('projkey:sdk-view:view-1', 20));
        expect(rows[1].entering).toBe(true);
        expect(rows[9].screen_key).toBe(hash('projkey:screen:Register', 20));
        expect(rows[10].screen_key).toBe(hash('projkey:screen:Register', 20));
        expect(rows[11].total_background_ms).toBe(1500);
    });

    it('reduces network requests and logs to privacy-safe fields', async () => {
        const { rows } = await buildFixture();
        const request = rows[7];
        expect(request.method).toBe('GET');
        expect(request.host_key).toBe(hash('projkey:host:api.example.com', 20));
        expect(request.path_key).toBe(hash('projkey:path:/users/:id/profile', 20));
        expect(request.status_code).toBe(500);
        expect(request.status_class).toBe('5xx');
        expect(request.duration_ms).toBe(812);
        expect(request.success).toBe(false);
        expect(request.has_error_message).toBe(true);
        expect(request.response_bytes_bucket).toBe(2048);
        expect(rows[8].log_level).toBe('warn');
        expect(rows[0].event_name_key).toBe(hash('projkey:event-name:onboarding_step', 20));
        expect(rows[12].keyboard_action).toBe('show');
    });

    it('never emits identifier-risk keys or values', async () => {
        const { rows } = await buildFixture();
        expect(__researchLakeTestInternals.containsIdentifierRisk({ sdkEvents: rows })).toBe(false);
        const serialized = JSON.stringify(rows);
        expect(serialized).not.toContain('example.com');
        expect(serialized).not.toContain('Next');
        expect(serialized).not.toContain('boom');
        expect(serialized).not.toContain('u-1');
        expect(serialized).not.toContain('session_abcdefghijklmnop');
    });

    it('records clock relation for events outside the session window', async () => {
        const timeline = await buildSdkEventTimeline({
            session: { started_at: startedAt },
            artifacts: [artifact('a')],
            projectKey: 'projkey',
            hash,
            positionBuckets,
            download: async () => envelope([
                { type: 'touch', x: 1, y: 1, timestamp: t(-2000) },
                { type: 'touch', x: 1, y: 1, timestamp: t(1000) },
                { type: 'touch', x: 1, y: 1, timestamp: t(90_000_000) },
                { type: 'touch', x: 1, y: 1 },
            ]),
        });
        expect(timeline.rows.map((row) => row.clock_relation)).toEqual(['before_session_start', 'in_session', 'after_24h', 'unavailable']);
        expect(timeline.rows[0].elapsed_ms).toBe(-2000);
        expect(timeline.summary.sdk_event_clock_out_of_range_count).toBe(2);
        expect(timeline.warnings).toContain('sdk_event_clock_out_of_range');
    });

    it('reports partial and unavailable timelines', async () => {
        const partial = await buildFixture({ missing: ['b'] });
        expect(partial.summary.sdk_event_timeline).toBe('partial');
        expect(partial.summary.sdk_event_artifact_missing_count).toBe(1);
        expect(partial.warnings).toContain('sdk_event_artifacts_partially_unavailable');
        expect(partial.rows).toHaveLength(9);

        const unavailable = await buildFixture({ missing: ['a', 'b'] });
        expect(unavailable.summary.sdk_event_timeline).toBe('unavailable');
        expect(unavailable.warnings).toContain('sdk_event_timeline_unavailable');

        const none = await buildSdkEventTimeline({
            session: { started_at: startedAt }, artifacts: [{ id: 'x', kind: 'screenshots', s3ObjectKey: 'k', start_time: null }],
            projectKey: 'projkey', hash, positionBuckets, download: async () => null,
        });
        expect(none.summary.sdk_event_timeline).toBe('unavailable');
        expect(none.summary.sdk_event_artifact_count).toBe(0);

        const withheld = unavailableSdkEventTimeline([artifact('a')], 'identifier_risk');
        expect(withheld.warnings).toContain('sdk_event_timeline_identifier_risk_detected');
        expect(withheld.summary.sdk_event_artifact_missing_count).toBe(1);
    });

    it('maps the JS-side lifecycle, frustration, gesture detail, and safe error fields', async () => {
        const timeline = await buildSdkEventTimeline({
            session: { started_at: startedAt }, artifacts: [artifact('a')], projectKey: 'projkey', hash, positionBuckets,
            download: async () => envelope([
                { type: 'screen_change', screenName: 'Home', timestamp: t(100) },
                { type: 'app_state', state: 'background', timestamp: t(200) },
                { type: 'app_lifecycle', state: 'app_terminated', timestamp: t(300) },
                { type: 'app_state', state: 'inactive', timestamp: t(350) },
                { type: 'frustration', frustrationKind: 'rage_tap', x: 5, y: 6, timestamp: t(400) },
                { type: 'frustration', frustrationKind: 'ui_freeze', timestamp: t(450) },
                { type: 'gesture', gestureType: 'pinch', x: 1, y: 1, scale: 1.23456, timestamp: t(500) },
                { type: 'gesture', gestureType: 'rotation', x: 1, y: 1, angle: 12.3456, timestamp: t(600) },
                { type: 'error', name: 'TypeError', message: 'secret text', stack: 'at file:///Users/x', timestamp: t(700) },
                { type: 'app_startup', durationMs: 812, platform: 'ios', timestamp: t(800) },
                { type: 'session_timeout', backgroundDuration: 900000, timeoutThreshold: 600000, reason: 'background_timeout', timestamp: t(900) },
                { type: 'external_url_opened', scheme: 'https', url: 'https://example.com/x', timestamp: t(1000) },
                { type: 'oauth_completed', timestamp: t(1100) },
                { type: 'keyboard_typing', keyPressCount: 7, timestamp: t(1200) },
                { type: 'input', value: '***', redacted: true, label: 'Email', timestamp: t(1300) },
                { type: 'device_info', model: 'iPhone', timestamp: t(1400) },
                { type: 'feedback', message: 'free text', timestamp: t(1500) },
            ]),
        });
        const rows = timeline.rows;
        expect(rows.map((row) => row.type)).toEqual([
            'navigation', 'app_background', 'app_terminated', 'gesture', 'anr', 'gesture', 'gesture', 'error', 'app_startup',
            'session_timeout', 'external_url_opened', 'oauth', 'input', 'input',
        ]);
        expect(rows[0].screen_key).toBe(hash('projkey:screen:Home', 20));
        expect(rows[3].frustration_kind).toBe('rage_tap');
        expect(rows[5].gesture_scale).toBe(1.235);
        expect(rows[6].gesture_angle).toBe(12.346);
        expect(rows[7].error_name_key).toBe(hash('projkey:error-name:TypeError', 20));
        expect(rows[8].duration_ms).toBe(812);
        expect(rows[9].duration_ms).toBe(900000);
        expect(rows[10].scheme_key).toBe(hash('projkey:url-scheme:https', 20));
        expect(rows[11].oauth_stage).toBe('completed');
        expect(rows[12].key_press_count).toBe(7);
        expect(rows[13].input_redacted).toBe(true);
        expect(timeline.summary.sdk_event_unrecognized_count).toBe(0);
        const serialized = JSON.stringify(rows);
        expect(serialized).not.toContain('secret text');
        expect(serialized).not.toContain('example.com');
        expect(serialized).not.toContain('iPhone');
        expect(serialized).not.toContain('free text');
        expect(__researchLakeTestInternals.containsIdentifierRisk({ sdkEvents: rows })).toBe(false);
    });

    it('refuses runaway recorders with too many artifacts', async () => {
        const many = Array.from({ length: 5001 }, (_, i) => artifact(`a${i}`, t(i)));
        let downloads = 0;
        const timeline = await buildSdkEventTimeline({
            session: { started_at: startedAt }, artifacts: many, projectKey: 'projkey', hash, positionBuckets,
            download: async () => { downloads += 1; return envelope([]); },
        });
        expect(downloads).toBe(0);
        expect(timeline.summary.sdk_event_timeline).toBe('unavailable');
        expect(timeline.summary.sdk_event_artifact_count).toBe(5001);
        expect(timeline.warnings).toContain('sdk_event_artifact_count_exceeded');
    });

    it('caps rows and flags the limit', async () => {
        const timeline = await buildSdkEventTimeline({
            session: { started_at: startedAt }, artifacts: [artifact('a')], projectKey: 'projkey', hash, positionBuckets, maxRows: 3,
            download: async () => envelope(Array.from({ length: 10 }, (_, i) => ({ type: 'touch', x: 1, y: 1, timestamp: t(i * 10) }))),
        });
        expect(timeline.rows).toHaveLength(3);
        expect(timeline.summary.sdk_event_row_limit_reached).toBe(true);
        expect(timeline.warnings).toContain('sdk_event_row_limit_reached');
    });

    it('derives quality fields, flow edges and lifecycle evidence', async () => {
        const timeline = await buildFixture();
        const quality = sdkEventTimelineQualityFields(timeline.summary, false);
        expect(quality).toMatchObject({
            sdk_event_timeline: 'observed',
            touch_timeline_present: true,
            navigation_timeline_present: true,
            lifecycle_timeline_present: true,
            network_timeline_present: true,
            sdk_events_zip_entry_present: false,
            sdk_event_count: 14,
        });

        const edges = buildSdkFlowEdges(timeline.rows);
        expect(edges).toHaveLength(1);
        expect(edges[0]).toMatchObject({
            from_screen_key: hash('projkey:screen:Intro', 20),
            to_screen_key: hash('projkey:screen:Register', 20),
            action_kind: 'swipe',
            action_event_index: 6,
            transition_elapsed_ms: 6572,
            transition_elapsed_ms_bucket: 6500,
            evidence_source: 'observed_navigation_event',
        });

        const lifecycle = sdkLifecycleEvidence(timeline.rows, { started_at: startedAt, ended_at: new Date(t(10_500)) });
        expect(lifecycle.background_count).toBe(1);
        expect(lifecycle.foreground_count).toBe(1);
        expect(lifecycle.ended_in_background).toBe(false);

        const backgrounded = sdkLifecycleEvidence(timeline.rows.filter((row) => row.type !== 'app_foreground'), { started_at: startedAt, ended_at: new Date(t(9_000)) });
        expect(backgrounded.ended_in_background).toBe(true);
        const stale = sdkLifecycleEvidence(timeline.rows.filter((row) => row.type !== 'app_foreground'), { started_at: startedAt, ended_at: new Date(t(20 * 60 * 1000)) });
        expect(stale.ended_in_background).toBe(false);
    });
});

describe('SDK event timeline gameplay intervals', () => {
    const gameplayId = '4f7d1c2e9b8a4d6c8e1f2a3b4c5d6e7f';
    const nextId = '0a1b2c3d4e5f40718293a4b5c6d7e8f9';
    const gameplayEvents = [
        { type: 'navigation', screen: 'Menu', entering: true, timestamp: t(100) },
        { type: 'touch', gestureType: 'tap', label: 'Play', x: 10, y: 10, timestamp: t(900) },
        { type: 'gameplay', phase: 'start', gameplayId, name: 'Boss Arena', continued: false, startedAt: t(1_000), properties: { difficulty: 'hard' }, timestamp: t(1_000) },
        { type: 'touch', gestureType: 'tap', label: 'HUD/Fire', x: 20, y: 20, rageEligible: false, gameplayId, timestamp: t(1_500) },
        { type: 'log', level: 'info', message: 'wave 2', timestamp: t(2_000) },
        { type: 'gameplay', phase: 'end', gameplayId, name: 'Boss Arena', outcome: 'Failed', durationMs: 2_000, properties: { score: 90 }, timestamp: t(3_000) },
        { type: 'navigation', screen: 'Results', entering: true, timestamp: t(3_100) },
        { type: 'gameplay', phase: 'start', gameplayId: nextId, name: 'Boss Arena', continued: true, startedAt: t(4_000), timestamp: t(4_000) },
        { type: 'touch', gestureType: 'tap', x: 30, y: 30, gameplayId: nextId, timestamp: t(4_500) },
    ];

    async function build(events: unknown[], endedAtOffset: number | null = 6_000) {
        return buildSdkEventTimeline({
            session: { started_at: startedAt, ended_at: endedAtOffset === null ? null : new Date(t(endedAtOffset)) },
            artifacts: [artifact('g')],
            projectKey: 'projkey',
            hash,
            positionBuckets,
            download: async () => gzipSync(envelope(events)),
        });
    }

    it('exports markers with keyed ids and names and a closed outcome vocabulary', async () => {
        const timeline = await build(gameplayEvents);
        const markers = timeline.rows.filter((row) => row.type === 'gameplay');
        expect(markers.map((row) => row.gameplay_phase)).toEqual(['start', 'end', 'start']);
        expect(markers[0]).toMatchObject({
            gameplay_continued: false,
            gameplay_name_key: hash('projkey:gameplay-name:Boss Arena', 20),
            gameplay_key: hash(`projkey:gameplay:${gameplayId}`, 20),
            in_gameplay: true,
            gameplay_segment_index: 0,
            elapsed_ms: 1_000,
        });
        expect(markers[1]).toMatchObject({ gameplay_outcome: 'failed', duration_ms: 2_000, gameplay_continued: null, in_gameplay: true });
        expect(markers[2]).toMatchObject({ gameplay_continued: true, gameplay_segment_index: 1 });
        const serialized = JSON.stringify(timeline);
        for (const raw of [gameplayId, nextId, 'Boss Arena', 'difficulty', 'score']) expect(serialized).not.toContain(raw);
        expect(__researchLakeTestInternals.containsIdentifierRisk({ rows: timeline.rows, intervals: timeline.gameplayIntervals })).toBe(false);
        expect(timeline.summary.sdk_event_unrecognized_count).toBe(0);
    });

    it('marks every row inside an interval and runs an open interval to the session end', async () => {
        const timeline = await build(gameplayEvents);
        expect(timeline.rows.map((row) => [row.type, row.elapsed_ms, row.in_gameplay])).toEqual([
            ['navigation', 100, false],
            ['touch', 900, false],
            ['gameplay', 1_000, true],
            ['touch', 1_500, true],
            ['log', 2_000, true],
            ['gameplay', 3_000, true],
            ['navigation', 3_100, false],
            ['gameplay', 4_000, true],
            ['touch', 4_500, true],
        ]);
        expect(timeline.gameplayIntervals).toEqual([
            {
                segment_index: 0, gameplay_key: hash(`projkey:gameplay:${gameplayId}`, 20), gameplay_name_key: hash('projkey:gameplay-name:Boss Arena', 20),
                start_elapsed_ms: 1_000, end_elapsed_ms: 3_000, duration_ms: 2_000, outcome: 'failed', continued: false, start_inferred: false, end_inferred: false,
            },
            {
                segment_index: 1, gameplay_key: hash(`projkey:gameplay:${nextId}`, 20), gameplay_name_key: hash('projkey:gameplay-name:Boss Arena', 20),
                start_elapsed_ms: 4_000, end_elapsed_ms: 6_000, duration_ms: 2_000, outcome: null, continued: true, start_inferred: false, end_inferred: true,
            },
        ]);
        expect(timeline.summary).toMatchObject({
            gameplay_timeline_present: true, gameplay_segment_count: 2, gameplay_elapsed_ms: 4_000, gameplay_event_count: 6,
        });
        expect(sdkEventTimelineQualityFields(timeline.summary, true)).toMatchObject({ gameplay_segment_count: 2, gameplay_event_count: 6 });

        // Without a session end the open interval stops at the last observed row.
        const live = await build(gameplayEvents, null);
        expect(live.gameplayIntervals[1]).toMatchObject({ end_elapsed_ms: 4_500, end_inferred: true });
    });

    it('trusts the input tag when a start marker is missing', async () => {
        const timeline = await build([
            { type: 'touch', gestureType: 'tap', x: 1, y: 1, timestamp: t(100) },
            { type: 'touch', gestureType: 'tap', x: 2, y: 2, gameplayId, timestamp: t(200) },
        ]);
        expect(timeline.rows.map((row) => row.in_gameplay)).toEqual([false, true]);
        expect(timeline.rows[1]).toMatchObject({ gameplay_key: hash(`projkey:gameplay:${gameplayId}`, 20), gameplay_segment_index: null });
        expect(timeline.gameplayIntervals).toEqual([]);
        expect(timeline.summary).toMatchObject({ gameplay_timeline_present: false, gameplay_segment_count: 0, gameplay_event_count: 1 });
    });

    it('marks flow edges taken during play', async () => {
        const timeline = await build([
            { type: 'navigation', screen: 'Menu', entering: true, timestamp: t(100) },
            { type: 'gameplay', phase: 'start', gameplayId, timestamp: t(200) },
            { type: 'navigation', screen: 'Pause', entering: true, timestamp: t(300) },
            { type: 'gameplay', phase: 'end', gameplayId, outcome: 'quit', timestamp: t(400) },
            { type: 'navigation', screen: 'Menu', entering: true, timestamp: t(500) },
        ]);
        expect(buildSdkFlowEdges(timeline.rows).map((edge) => edge.in_gameplay)).toEqual([true, false]);
    });

    it('reports no gameplay fields for sessions without markers', async () => {
        const timeline = await buildFixture();
        expect(timeline.rows.every((row) => row.in_gameplay === false && row.gameplay_key === null)).toBe(true);
        expect(timeline.gameplayIntervals).toEqual([]);
        expect(timeline.summary).toMatchObject({ gameplay_timeline_present: false, gameplay_segment_count: 0, gameplay_elapsed_ms: 0, gameplay_event_count: 0 });
        expect(unavailableSdkEventTimeline([]).gameplayIntervals).toEqual([]);
    });
});
