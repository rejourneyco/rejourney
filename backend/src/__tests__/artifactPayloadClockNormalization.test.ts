import { describe, expect, it, vi } from 'vitest';
import { gzipSync, gunzipSync } from 'node:zlib';
import {
    MAX_FUTURE_CLIENT_CLOCK_SKEW_MS,
    SESSION_CLOCK_METADATA_KEY,
} from '../services/sessionClock.js';
import { inspectNativeIngestJsonArtifact } from '../services/nativeArtifactProcessing.js';

type ArtifactUploadMock = (
    projectId: string,
    key: string,
    body: Buffer | string,
    contentType?: string,
    metadata?: Record<string, string>,
    endpointId?: string | null,
) => Promise<{ success: boolean; endpointId: string; error?: string }>;

const uploadToS3ForArtifactMock = vi.hoisted(() => vi.fn<ArtifactUploadMock>(async () => ({
    success: true,
    endpointId: 'endpoint_1',
})));

vi.mock('../db/s3.js', () => ({
    uploadToS3ForArtifact: uploadToS3ForArtifactMock,
}));

import {
    normalizeArtifactPayloadClockFields,
    normalizeArtifactPayloadClockFieldsInStorage,
} from '../services/artifactPayloadClockNormalization.js';

const SERVER_NOW = new Date('2026-06-12T18:00:00.000Z');
const RAW_SESSION_STARTED_AT_MS = Date.UTC(2026, 5, 27, 12, 15, 14, 606);
const FUTURE_SKEW_MS = RAW_SESSION_STARTED_AT_MS - SERVER_NOW.getTime();

function skewedSession() {
    return {
        id: 'session_1782562514606_f773101763561a6b10cbd164da847e8e',
        startedAt: SERVER_NOW,
        metadata: {
            [SESSION_CLOCK_METADATA_KEY]: {
                ruleVersion: 'future-client-clock-v1',
                clamped: true,
                rawSessionStartedAtMs: RAW_SESSION_STARTED_AT_MS,
                normalizedStartedAtMs: SERVER_NOW.getTime(),
                serverObservedAtMs: SERVER_NOW.getTime(),
                futureSkewMs: FUTURE_SKEW_MS,
                maxFutureSkewMs: MAX_FUTURE_CLIENT_CLOCK_SKEW_MS,
            },
        },
    };
}

describe('artifactPayloadClockNormalization', () => {
    it('normalizes numeric epoch-ms timestamp fields and preserves relative time fields', () => {
        const payload = {
            events: [
                {
                    timestamp: RAW_SESSION_STARTED_AT_MS + 1500,
                    payload: {
                        startTimestamp: RAW_SESSION_STARTED_AT_MS + 1000,
                        endTimestamp: RAW_SESSION_STARTED_AT_MS + 2500,
                        durationMs: 1500,
                        offsetMs: 42,
                        timestampSeconds: Math.floor(RAW_SESSION_STARTED_AT_MS / 1000),
                        timestampString: String(RAW_SESSION_STARTED_AT_MS),
                    },
                },
            ],
        };

        const normalized = normalizeArtifactPayloadClockFields({
            data: Buffer.from(JSON.stringify(payload), 'utf8'),
            serverNow: SERVER_NOW,
            session: skewedSession(),
        });

        expect(normalized.normalized).toBe(true);
        expect(normalized.normalizedFieldCount).toBe(3);

        const parsed = JSON.parse(normalized.data.toString('utf8'));
        expect(parsed.events[0].timestamp).toBe(SERVER_NOW.getTime() + 1500);
        expect(parsed.events[0].payload.startTimestamp).toBe(SERVER_NOW.getTime() + 1000);
        expect(parsed.events[0].payload.endTimestamp).toBe(SERVER_NOW.getTime() + 2500);
        expect(parsed.events[0].payload.durationMs).toBe(1500);
        expect(parsed.events[0].payload.offsetMs).toBe(42);
        expect(parsed.events[0].payload.timestampSeconds).toBe(Math.floor(RAW_SESSION_STARTED_AT_MS / 1000));
        expect(parsed.events[0].payload.timestampString).toBe(String(RAW_SESSION_STARTED_AT_MS));
    });

    it('normalizes nested SDK timestamp fields without changing relative frame timing', () => {
        const payload = {
            frames: [
                {
                    capturedAt: RAW_SESSION_STARTED_AT_MS + 33,
                    captureTimeMs: RAW_SESSION_STARTED_AT_MS + 44,
                    frameOffsetMs: 33,
                    renderTimeMs: 18,
                    runtimeMs: 2_000,
                },
            ],
            network: {
                startTimestamp: RAW_SESSION_STARTED_AT_MS + 100,
                endTimestamp: RAW_SESSION_STARTED_AT_MS + 350,
                duration: 250,
            },
            touches: [
                {
                    x: 100,
                    y: 200,
                    timestamp: RAW_SESSION_STARTED_AT_MS + 120,
                },
            ],
            savedAt: RAW_SESSION_STARTED_AT_MS + 400,
            deviceInfo: {
                time: Math.floor(RAW_SESSION_STARTED_AT_MS / 1000),
            },
        };

        const normalized = normalizeArtifactPayloadClockFields({
            data: Buffer.from(JSON.stringify(payload), 'utf8'),
            serverNow: SERVER_NOW,
            session: skewedSession(),
        });

        const parsed = JSON.parse(normalized.data.toString('utf8'));
        expect(normalized.normalizedFieldCount).toBe(6);
        expect(parsed.frames[0].capturedAt).toBe(SERVER_NOW.getTime() + 33);
        expect(parsed.frames[0].captureTimeMs).toBe(SERVER_NOW.getTime() + 44);
        expect(parsed.network.startTimestamp).toBe(SERVER_NOW.getTime() + 100);
        expect(parsed.network.endTimestamp).toBe(SERVER_NOW.getTime() + 350);
        expect(parsed.touches[0].timestamp).toBe(SERVER_NOW.getTime() + 120);
        expect(parsed.savedAt).toBe(SERVER_NOW.getTime() + 400);
        expect(parsed.frames[0].frameOffsetMs).toBe(33);
        expect(parsed.frames[0].renderTimeMs).toBe(18);
        expect(parsed.frames[0].runtimeMs).toBe(2_000);
        expect(parsed.deviceInfo.time).toBe(Math.floor(RAW_SESSION_STARTED_AT_MS / 1000));
    });

    it('leaves non-JSON binary artifacts unchanged', () => {
        const data = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

        const normalized = normalizeArtifactPayloadClockFields({
            data,
            serverNow: SERVER_NOW,
            session: skewedSession(),
        });

        expect(normalized.normalized).toBe(false);
        expect(normalized.data).toBe(data);
        expect(normalized.normalizedFieldCount).toBe(0);
    });

    it('leaves server-corrected payloads unchanged for a skewed session', () => {
        const payload = {
            format: 'rrweb',
            events: [{ timestamp: SERVER_NOW.getTime() + 2000, data: { source: 0 } }],
        };

        const normalized = normalizeArtifactPayloadClockFields({
            data: Buffer.from(JSON.stringify(payload), 'utf8'),
            serverNow: SERVER_NOW,
            session: skewedSession(),
        });

        expect(normalized.normalized).toBe(false);
        expect(JSON.parse(normalized.data.toString('utf8'))).toEqual(payload);
        expect(normalized.parsed).toEqual(payload);
    });

    it('uses one payload-wide correction for future payloads without stored session metadata', () => {
        const payload = {
            events: [{
                timestamp: RAW_SESSION_STARTED_AT_MS + 500,
                payload: {
                    startTimestamp: RAW_SESSION_STARTED_AT_MS,
                    endTimestamp: RAW_SESSION_STARTED_AT_MS + 2500,
                },
            }],
        };

        const normalized = normalizeArtifactPayloadClockFields({
            data: Buffer.from(JSON.stringify(payload), 'utf8'),
            serverNow: SERVER_NOW,
            session: { startedAt: SERVER_NOW },
        });

        const parsed = JSON.parse(normalized.data.toString('utf8'));
        expect(parsed.events[0].payload.startTimestamp).toBe(SERVER_NOW.getTime());
        expect(parsed.events[0].timestamp).toBe(SERVER_NOW.getTime() + 500);
        expect(parsed.events[0].payload.endTimestamp).toBe(SERVER_NOW.getTime() + 2500);
    });

    it.each([false, true])('preserves clock behavior for large compressed payloads with future values %s', async (future) => {
        uploadToS3ForArtifactMock.mockClear();
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(SERVER_NOW);
        try {
            const time = future ? RAW_SESSION_STARTED_AT_MS : SERVER_NOW.getTime();
            const event = '{"\\u0074imestamp":' + (time / 1e6) + 'e6,"label":"escaped \\"9000000000000"}';
            const data = gzipSync(Buffer.from('{"events":[' + Array(1400).fill(event).join(',') + ']}'));
            const session = { startedAt: SERVER_NOW };
            const sync = normalizeArtifactPayloadClockFields({ data, session, serverNow: SERVER_NOW });
            const result = await normalizeArtifactPayloadClockFieldsInStorage({
                data,
                kind: 'events',
                projectId: 'project',
                s3Key: 'events.json.gz',
                session,
            });

            expect(result.normalized).toBe(future);
            expect(result.parsed).toEqual(sync.parsed);
            expect(result.normalizedFieldCount).toBe(sync.normalizedFieldCount);
            expect(uploadToS3ForArtifactMock).toHaveBeenCalledTimes(future ? 1 : 0);
        } finally {
            vi.useRealTimers();
        }
    });

    it('keeps large canonical replay verification and legacy timestamp compatibility', async () => {
        const timestamp = SERVER_NOW.getTime() - 1200;
        const base = { kind: 'rrweb', projectId: 'project', s3Key: 'rrweb.json.gz', session: { startedAt: SERVER_NOW }, inspectFor: 'rrweb' as const };
        const events = Array.from({ length: 30 }, () => ({ timestamp, data: { text: 'data'.repeat(400) } }));
        const canonical = await normalizeArtifactPayloadClockFieldsInStorage({
            ...base, data: gzipSync(JSON.stringify({ format: 'rrweb', events })),
        });
        expect(canonical.normalized).toBe(false);
        expect(canonical.verifiedRrwebEventCount ?? (canonical.parsed as { events: unknown[] }).events.length).toBe(events.length);

        const legacyEvents = events.map((event) => ({ ...event, timestamp: String(event.timestamp) }));
        const legacy = await normalizeArtifactPayloadClockFieldsInStorage({
            ...base, data: gzipSync(JSON.stringify(legacyEvents)),
        });
        expect(legacy.verifiedRrwebEventCount).toBeUndefined();
        expect(legacy.parsed).toEqual(legacyEvents);
    });

    it('verifies small gzipped replays with the native verifier and preserves its fallbacks', async ({ skip }) => {
        const now = Date.now();
        const params = {
            kind: 'rrweb',
            inspectFor: 'rrweb' as const,
            projectId: 'project',
            s3Key: 'rrweb.json.gz',
            session: { startedAt: new Date(now - 2000) },
        };
        const events = [{ timestamp: now - 1000, data: { text: 'replay'.repeat(256) } }];
        const payload = { format: 'rrweb', events };
        const raw = Buffer.from(JSON.stringify(payload));
        const data = gzipSync(raw);
        expect(raw.length).toBeGreaterThan(1024);
        expect(raw.length).toBeLessThan(32 * 1024);
        expect(data.length).toBeLessThan(1024);
        if (!(await inspectNativeIngestJsonArtifact(data, 32768, now + 60000, 'rrweb'))) return skip();

        const verified = await normalizeArtifactPayloadClockFieldsInStorage({ ...params, data });
        expect(verified).toMatchObject({
            normalized: false, parsed: null, decodedSizeBytes: raw.length, verifiedRrwebEventCount: 1,
        });
        expect(verified.data).toBe(data);

        const legacyEvents = [{ ...events[0], timestamp: String(events[0].timestamp) }];
        const legacy = await normalizeArtifactPayloadClockFieldsInStorage({
            ...params, data: gzipSync(JSON.stringify(legacyEvents)),
        });
        expect(legacy.verifiedRrwebEventCount).toBeUndefined();
        expect(legacy.parsed).toEqual(legacyEvents);

        const futureEvents = [{ ...events[0], timestamp: now + MAX_FUTURE_CLIENT_CLOCK_SKEW_MS + 60000 }];
        const corrected = await normalizeArtifactPayloadClockFieldsInStorage({
            ...params, data: gzipSync(JSON.stringify({ format: 'rrweb', events: futureEvents })),
        });
        expect(corrected.normalized).toBe(true);
        expect(corrected.verifiedRrwebEventCount).toBeUndefined();

        vi.stubEnv('RJ_NATIVE_SMALL_COMPRESSED_RRWEB_VERIFY', 'false');
        try {
            const disabled = await normalizeArtifactPayloadClockFieldsInStorage({ ...params, data });
            expect(disabled).toMatchObject({ parsed: payload, decodedSizeBytes: raw.length });
            expect(disabled.verifiedRrwebEventCount).toBeUndefined();
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('summarizes large numeric event artifacts without a payload rewrite', async () => {
        const epoch = SERVER_NOW.getTime();
        const events = Array.from({ length: 80 }, (_, index) => ({
            timestamp: index % 2 ? (epoch - 2000) / 1000 : epoch - 5.75,
            payload: { filler: 'data'.repeat(150) },
        }));
        const normalized = await normalizeArtifactPayloadClockFieldsInStorage({
            inspectFor: 'events',
            data: gzipSync(JSON.stringify({ events })),
            kind: 'events',
            projectId: 'project',
            s3Key: 'events.json.gz',
            session: { startedAt: SERVER_NOW },
        });
        expect(normalized.normalized).toBe(false);
        if (normalized.numericEventSummary) {
            expect(normalized.numericEventSummary).toEqual({ eventCount: 80, startTime: epoch - 2000, endTime: epoch - 6 });
        } else {
            expect(normalized.parsed).toEqual({ events });
        }
    });

    it('verifies small compressed numeric event batches and preserves legacy clock handling', async ({ skip }) => {
        const now = Math.floor(Date.now() / 1000) * 1000;
        const params = {
            kind: 'events',
            inspectFor: 'events' as const,
            projectId: 'project',
            s3Key: 'events.json.gz',
            session: { startedAt: new Date(now - 2000) },
        };
        const events = [
            { type: 'touch', timestamp: now - 1000, payload: 'synthetic'.repeat(150) },
            { type: 'navigation', timestamp: (now - 1500) / 1000 },
            { type: 'custom', timestamp: now - 500 },
        ];
        const raw = Buffer.from(JSON.stringify({ events }));
        const data = gzipSync(raw);
        expect(raw.length).toBeLessThan(32 * 1024);
        expect(data.length).toBeLessThan(1024);
        if (!(await inspectNativeIngestJsonArtifact(data, 32768, now + 60000, 'events'))) return skip();
        const checked = await normalizeArtifactPayloadClockFieldsInStorage({ ...params, data });
        expect(checked).toMatchObject({
            normalized: false, parsed: null, decodedSizeBytes: raw.length,
            numericEventSummary: { eventCount: 3, startTime: now - 1500, endTime: now - 500 },
        });
        expect(checked.data).toBe(data);

        const legacyEvents = [{ ...events[0], timestamp: new Date(now - 1000).toISOString() }];
        const legacy = await normalizeArtifactPayloadClockFieldsInStorage({
            ...params, data: gzipSync(JSON.stringify({ events: legacyEvents })),
        });
        expect(legacy.numericEventSummary).toBeUndefined();
        expect(legacy.parsed).toEqual({ events: legacyEvents });

        const futureEvents = [{ ...events[0], timestamp: now + MAX_FUTURE_CLIENT_CLOCK_SKEW_MS + 60000 }];
        const corrected = await normalizeArtifactPayloadClockFieldsInStorage({
            ...params, data: gzipSync(JSON.stringify({ events: futureEvents })),
        });
        expect(corrected.normalized).toBe(true);
        expect(corrected.numericEventSummary).toBeUndefined();

        vi.stubEnv('RJ_NATIVE_SMALL_COMPRESSED_EVENT_VERIFY', 'false');
        try {
            const disabled = await normalizeArtifactPayloadClockFieldsInStorage({ ...params, data });
            expect(disabled).toMatchObject({ parsed: { events }, decodedSizeBytes: raw.length });
            expect(disabled.numericEventSummary).toBeUndefined();
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('rewrites normalized payloads back to gzipped S3 objects when the key is gzipped', async () => {
        uploadToS3ForArtifactMock.mockClear();
        const payload = {
            format: 'rrweb',
            events: [{ timestamp: RAW_SESSION_STARTED_AT_MS + 500 }],
        };

        const normalized = await normalizeArtifactPayloadClockFieldsInStorage({
            artifactId: 'artifact_1',
            data: Buffer.from(JSON.stringify(payload), 'utf8'),
            endpointId: 'endpoint_1',
            kind: 'rrweb',
            projectId: 'project_1',
            s3Key: 'tenant/team/project/sessions/session/rrweb/1782562514606.rrweb.json.gz',
            session: skewedSession(),
        });

        expect(normalized.normalized).toBe(true);
        expect(uploadToS3ForArtifactMock).toHaveBeenCalledTimes(1);
        const [, , uploadedBody, contentType] = uploadToS3ForArtifactMock.mock.calls[0];
        expect(contentType).toBe('application/gzip');
        const rewritten = JSON.parse(gunzipSync(uploadedBody as Buffer).toString('utf8'));
        expect(rewritten.events[0].timestamp).toBe(SERVER_NOW.getTime() + 500);
    });
});
