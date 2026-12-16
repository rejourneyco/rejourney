import { inspectNativeIngestJsonArtifact } from './nativeArtifactProcessing.js';
import { MAX_FUTURE_CLIENT_CLOCK_SKEW_MS } from './sessionClock.js';

// Only the relay and the storage client construct these after a successful PUT.
export type StoredEventSource = {
    objectKey: string;
    endpointId: string | null;
    sessionId: string;
    projectId: string;
};

const MAX_STORED_BYTES = 64 * 1024;
const MAX_DECODED_BYTES = 1024 * 1024;

// A hint for whether to fetch the session clock. The Rust decoder enforces the
// actual output limit, including concatenated streams and invalid gzip trailers.
export function canVerifyStoredEvent(body?: Buffer): body is Buffer {
    if (!body || body.length < 18 || body.length > MAX_STORED_BYTES
        || body[0] !== 0x1f || body[1] !== 0x8b
        || process.env.RJ_VERIFY_STORED_EVENTS === 'false'
        || process.env.RJ_NATIVE_SMALL_COMPRESSED_EVENT_VERIFY === 'false') return false;
    const expanded = body.readUInt32LE(body.length - 4);
    return expanded >= 1024 && expanded <= MAX_DECODED_BYTES;
}

// Only use the bytes of a successful server-side PUT. A client-supplied
// summary is never authoritative. If clock repair or the JS decoder might
// be needed, leave the upload for the normal artifact worker.
export async function verifyStoredEvent(
    body: Buffer,
    objectKey: string,
    startedAt: Date | null | undefined,
    clockClamped: boolean | null | undefined,
    now: Date,
    revenueNames?: string[],
) {
    const threshold = now.getTime() + MAX_FUTURE_CLIENT_CLOCK_SKEW_MS;
    if (!canVerifyStoredEvent(body) || clockClamped !== false || !startedAt
        || !Number.isFinite(startedAt.getTime()) || startedAt.getTime() > threshold) return;
    try {
        const result = await inspectNativeIngestJsonArtifact(body, MAX_DECODED_BYTES, threshold, 'events', revenueNames);
        if (!result?.eventSummary || result.mayHaveFutureTimestamp || !result.decodedBytes
            || result.decodedBytes > MAX_DECODED_BYTES) return;
        const { startTime, endTime, eventCount } = result.eventSummary;
        if (!eventCount || startTime == null || endTime == null
            || !Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime)
            || startTime <= 0 || endTime < startTime || endTime > threshold) return;

        return {
            startTime, endTime,
            sizeBytes: objectKey.endsWith('.gz') ? result.decodedBytes : body.length,
            ...(result.eventSummary.revenueHint && revenueNames?.length ? { revenueHint: true } : {}),
        };
    } catch {
        return;
    }
}
