import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { inspectNativeIngestJsonArtifact } from '../services/nativeArtifactProcessing.js';
import { verifyStoredEvent, canVerifyStoredEvent } from '../services/verifyStoredEvent.js';
import { MAX_FUTURE_CLIENT_CLOCK_SKEW_MS } from '../services/sessionClock.js';

const now = new Date('2026-12-15T19:00:00Z');
const startedAt = new Date(+now - 20_000);
const threshold = +now + MAX_FUTURE_CLIENT_CLOCK_SKEW_MS;
function sample(timestamps: unknown[]) {
    const events = timestamps.map(timestamp => ({ type: 'custom', timestamp, payload: 'a'.repeat(1200) }));
    const raw = Buffer.from(JSON.stringify({ events }));
    return { raw, bytes: gzipSync(raw) };
}
const { raw, bytes } = sample([+now - 20, +now - 1500, +now - 500]);
afterEach(() => vi.unstubAllEnvs());

describe('verification from the successful storage PUT', () => {
    it('applies the same timestamp and object-size rules as the ingest worker', async ({ skip }) => {
        if (!await inspectNativeIngestJsonArtifact(bytes, 65536, threshold, 'events')) return skip();
        const range = { startTime: +now - 1500, endTime: +now - 20 };
        expect(await verifyStoredEvent(bytes, 'a.gz', startedAt, false, now)).toEqual({ ...range, sizeBytes: raw.length });
        expect(await verifyStoredEvent(bytes, 'a', startedAt, false, now)).toEqual({ ...range, sizeBytes: bytes.length });
    });
    it('hints only the configured top-level event names after verified storage', async ({ skip }) => {
        if (!await inspectNativeIngestJsonArtifact(bytes, 65536, threshold, 'events')) return skip();
        const names = ['purchase_completed', 'refund'];
        const compressed = (event: object) => gzipSync(JSON.stringify({ events: [
            { timestamp: +now - 5, payload: { name: 'refund', padding: 'x'.repeat(1200) }, ...event },
        ] }));
        const purchase = compressed({ name: 'Purchase_Completed' });
        for (const body of [purchase, compressed({ name: '', type: 'REFUND' })]) {
            const result = await verifyStoredEvent(body, 'a.gz', startedAt, false, now, names);
            expect(result?.revenueHint).toBe(true);
        }
        for (const body of [compressed({}), compressed({ name: 'other', type: 'refund' })]) {
            expect((await verifyStoredEvent(body, 'a.gz', startedAt, false, now, names))?.revenueHint).toBeUndefined();
        }
        expect((await verifyStoredEvent(purchase, 'a.gz', startedAt, false, now))?.revenueHint).toBeUndefined();
        expect(await verifyStoredEvent(purchase, 'a.gz', startedAt, true, now, names)).toBeUndefined();
    });
    it('leaves clamped, unknown, future and nonnumeric clocks for normalization', async () => {
        for (const flag of [true, undefined, null]) {
            expect(await verifyStoredEvent(bytes, 'a.gz', startedAt, flag, now)).toBeUndefined();
        }
        expect(await verifyStoredEvent(bytes, 'a.gz', new Date(threshold + 1), false, now)).toBeUndefined();
        for (const values of [[threshold + 50], [String(+now)], [null], [0]]) {
            expect(await verifyStoredEvent(sample(values).bytes, 'a.gz', startedAt, false, now)).toBeUndefined();
        }
    });
    it('falls back on corrupt, unsupported or oversized input without a synchronous JS decode', async () => {
        const corrupt = Buffer.from(bytes);
        corrupt[15] ^= 0xff;
        expect(await verifyStoredEvent(corrupt, 'a.gz', startedAt, false, now)).toBeUndefined();
        for (const data of [undefined, Buffer.alloc(1), raw, gzipSync('{}'), Buffer.alloc(65537),
            gzipSync(Buffer.alloc(1024 * 1024 + 1))]) {
            expect(canVerifyStoredEvent(data)).toBe(false);
        }
        // A concatenated stream can be larger than its final trailer advertises.
        const over = Buffer.concat([gzipSync(Buffer.alloc(1024 * 1024 + 1)), bytes]);
        expect(await verifyStoredEvent(over, 'a.gz', startedAt, false, now)).toBeUndefined();
    });
    it.each(['RJ_NATIVE_EVENT_CLOCK_SCAN', 'RJ_NATIVE_SMALL_COMPRESSED_EVENT_VERIFY', 'RJ_VERIFY_STORED_EVENTS'])(
        'honors %s=false', async name => {
            vi.stubEnv(name, 'false');
            expect(await verifyStoredEvent(bytes, 'a.gz', startedAt, false, now)).toBeUndefined();
        },
    );
});
