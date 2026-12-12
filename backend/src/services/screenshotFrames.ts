/**
 * Screenshot Frames Service
 * 
 * Extracts individual JPEG frames from screenshot archives.
 * Supports both on-demand extraction and Redis caching for performance.
 * 
 * Two replay segment formats are supported:
 *
 * Legacy tar.gz archive containing JPEG files named:
 *   {sessionEpoch}_1_{frameTimestamp}.jpeg
 *
 * Current binary.gz bundle where each frame is:
 *   [8-byte BE timestamp offset from session epoch]
 *   [4-byte BE JPEG size]
 *   [N bytes raw JPEG data]
 *   Repeated for each frame, then gzip-compressed.
 *
 * Client versions in the field may produce either format on either platform.
 * 
 * This service provides:
 * - Frame extraction from both archive formats
 * - Redis caching of extracted frame metadata (not raw bytes)
 * - Presigned URLs for direct frame access
 * - Frame index for timeline-accurate playback
 */

import { eq, and } from 'drizzle-orm';
import { gzip, gunzip, gzipSync, gunzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import { db, recordingArtifacts, sessions } from '../db/client.js';
import {
    downloadFromS3ForArtifact,
    getSignedDownloadUrl,
    getSignedDownloadUrlForProject,
    uploadToS3ForArtifact,
} from '../db/s3.js';
import { getRedis } from '../db/redis.js';
import { acquireLock, type HeldLock } from './distributedLock.js';
import { logger } from '../logger.js';
import { compressNativeFrameIndex, extractNativeScreenshotArchive } from './nativeArtifactProcessing.js';

// ============================================================================
// Types
// ============================================================================

export interface ExtractedFrame {
    /** Original filename in archive */
    filename: string;
    /** Frame timestamp in epoch milliseconds */
    timestamp: number;
    /** Frame index within this archive (0-based) */
    index: number;
    /** JPEG data */
    data: Buffer;
}

export interface FrameMetadata {
    /** Frame timestamp in epoch milliseconds */
    timestamp: number;
    /** S3 key for this individual frame (after extraction) */
    s3Key: string;
    /** Frame index within session (0-based, across all archives) */
    globalIndex: number;
    /** Size in bytes */
    sizeBytes: number;
}

export interface ScreenshotSegmentInfo {
    /** Archive artifact ID */
    artifactId: string;
    /** Archive S3 key */
    archiveS3Key: string;
    /** Storage endpoint that owns this archive */
    endpointId: string | null;
    /** Start time of first frame in this archive */
    startTime: number;
    /** End time of last frame in this archive */
    endTime: number | null;
    /** Number of frames in archive (if known) */
    frameCount: number | null;
}

export interface SessionScreenshotFrames {
    /** Total frames across all archives */
    totalFrames: number;
    /** Session start time for timeline sync */
    sessionStartTime: number;
    /** Array of individual frame metadata with presigned URLs */
    frames: Array<{
        timestamp: number;
        url: string;
        proxyUrl?: string | null;
        index: number;
    }>;
    /** Whether frames were served from cache */
    cached: boolean;
    /** Whether the frame index is still building or fully ready */
    status: 'ready' | 'building';
    /** Progress across screenshot archives */
    processedSegments: number;
    totalSegments: number;
}

export type ScreenshotFrameUrlMode = 'signed' | 'proxy' | 'none';

interface ScreenshotFrameResponse {
    timestamp: number;
    url: string;
    proxyUrl?: string | null;
    index: number;
}

interface SessionScreenshotFrameOptions {
    /** Skip cache lookup */
    skipCache?: boolean;
    /** Build the frame index if it is missing from cache */
    buildOnCacheMiss?: boolean;
    /** Max frames to return (for pagination) */
    limit?: number;
    /** Offset for pagination */
    offset?: number;
    /** How frame URLs should be generated */
    urlMode?: ScreenshotFrameUrlMode;
}

async function mapWithConcurrency<T, R>(
    items: readonly T[],
    concurrency: number,
    mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> {
    if (items.length === 0) return [];

    const output: R[] = new Array(items.length);
    let cursor = 0;
    const workerCount = Math.max(1, Math.min(concurrency, items.length));

    async function worker(): Promise<void> {
        while (cursor < items.length) {
            const index = cursor++;
            output[index] = await mapper(items[index], index);
        }
    }

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return output;
}

// ============================================================================
// Archive Format Detection & Parsing
// ============================================================================

/** JPEG magic bytes: FF D8 FF */
const JPEG_MAGIC = [0xFF, 0xD8, 0xFF];
// Current screenshot uploads are limited to 25 MiB and contain compressed JPEGs.
const SCREENSHOT_ARCHIVE_OUTPUT_LIMIT = 256 * 1024 * 1024;
const gunzipAsync = promisify(gunzip);
const gzipAsync = promisify(gzip);

type TarFile = { name: string; data: Buffer };

function isGzipArchive(data: Buffer): boolean {
    return data[0] === 0x1f && data[1] === 0x8b;
}

/**
 * Detect whether a decompressed buffer is a tar archive or Android binary format.
 * 
 * Android binary: starts with 8-byte BE timestamp + 4-byte BE size, then JPEG data.
 * Since timestamps are offsets (usually small numbers), bytes 0-7 will be mostly zeros
 * followed by the JPEG magic at byte 12.
 * 
 * Tar archive: starts with a 512-byte header containing a filename string.
 */
function isAndroidBinaryFormat(buf: Buffer): boolean {
    if (buf.length < 16) return false;
    
    // Read what would be the JPEG size in Android format (bytes 8-11, BE int)
    const possibleSize = buf.readUInt32BE(8);
    
    // Check if we find JPEG magic right after the 12-byte header
    if (buf.length >= 15 && 
        buf[12] === JPEG_MAGIC[0] && 
        buf[13] === JPEG_MAGIC[1] && 
        buf[14] === JPEG_MAGIC[2] &&
        possibleSize > 0 && 
        possibleSize < buf.length) {
        return true;
    }
    
    return false;
}

/**
 * Parse Android's custom binary screenshot format.
 * Format per frame: [8-byte BE timestamp offset][4-byte BE jpeg size][jpeg data]
 * 
 * @param buf - Decompressed binary data
 * @param sessionStartTime - Session start epoch ms, used to convert offsets to absolute timestamps
 */
function parseAndroidBinaryArchive(
    buf: Buffer, 
    sessionStartTime: number
): ExtractedFrame[] {
    const frames: ExtractedFrame[] = [];
    let offset = 0;
    const HEADER_SIZE = 12; // 8 (timestamp) + 4 (size)
    
    while (offset + HEADER_SIZE <= buf.length) {
        // Read 8-byte big-endian timestamp offset (ms from session epoch)
        const tsHigh = buf.readUInt32BE(offset);
        const tsLow = buf.readUInt32BE(offset + 4);
        const tsOffset = tsHigh * 0x100000000 + tsLow;
        
        // Read 4-byte big-endian JPEG size
        const jpegSize = buf.readUInt32BE(offset + 8);
        
        offset += HEADER_SIZE;
        
        // Sanity checks
        if (jpegSize <= 0 || jpegSize > 10 * 1024 * 1024) { // max 10MB per frame
            logger.warn({ jpegSize, offset }, '[screenshotFrames] Android binary: invalid frame size, stopping');
            break;
        }
        if (offset + jpegSize > buf.length) {
            logger.warn({ jpegSize, offset, bufLen: buf.length }, '[screenshotFrames] Android binary: frame extends past buffer, stopping');
            break;
        }
        
        // Verify JPEG magic
        if (buf[offset] !== 0xFF || buf[offset + 1] !== 0xD8) {
            logger.warn({ byte0: buf[offset], byte1: buf[offset + 1], offset }, '[screenshotFrames] Android binary: not JPEG data, stopping');
            break;
        }
        
        const jpegData = buf.subarray(offset, offset + jpegSize);
        const absoluteTimestamp = sessionStartTime + tsOffset;
        
        frames.push({
            filename: `android_${absoluteTimestamp}.jpeg`,
            timestamp: absoluteTimestamp,
            index: frames.length,
            data: jpegData,
        });
        
        offset += jpegSize;
    }
    
    logger.debug({
        frameCount: frames.length,
        bufferSize: buf.length,
        sessionStartTime,
        firstTs: frames[0]?.timestamp,
        lastTs: frames[frames.length - 1]?.timestamp,
    }, '[screenshotFrames] Parsed Android binary archive');
    
    return frames;
}

/**
 * Parse a tar archive buffer and extract all files
 */
function parseTarArchive(tarBuffer: Buffer): Array<{ name: string; data: Buffer }> {
    const files: Array<{ name: string; data: Buffer }> = [];
    let offset = 0;
    
    while (offset < tarBuffer.length - 512) {
        // Read 512-byte tar header
        const header = tarBuffer.subarray(offset, offset + 512);
        
        // Check for empty header (end of archive marker)
        if (header.every(byte => byte === 0)) {
            break;
        }
        
        // Extract filename (bytes 0-99, null-terminated)
        const nameEnd = header.indexOf(0);
        const name = header.subarray(0, nameEnd > 0 ? Math.min(nameEnd, 100) : 100).toString('utf8').trim();
        
        // Extract file size (bytes 124-135, octal string)
        const sizeStr = header.subarray(124, 136).toString('utf8').trim();
        const size = Math.max(0, parseInt(sizeStr, 8) || 0);
        
        // Extract file type (byte 156: '0' or '\0' = regular file)
        const typeFlag = header[156];
        const isRegularFile = typeFlag === 0 || typeFlag === 48; // 0 or '0'
        
        offset += 512; // Move past header
        
        if (isRegularFile && size > 0) {
            const data = tarBuffer.subarray(offset, offset + size);
            files.push({ name, data });
        }
        
        // Move to next header (file data is padded to 512-byte boundary)
        offset += Math.ceil(size / 512) * 512;
    }
    
    return files;
}

function writeTarOctal(header: Buffer, value: number, offset: number, length: number): void {
    header.write(value.toString(8).padStart(length - 1, '0') + '\0', offset, length, 'ascii');
}

function buildTarHeader(name: string, size: number): Buffer {
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, Math.min(Buffer.byteLength(name), 100), 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    writeTarOctal(header, size, 124, 12);
    writeTarOctal(header, 0, 136, 12);
    header.fill(0x20, 148, 156);
    header[156] = '0'.charCodeAt(0);
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    return header;
}

function buildTarArchive(files: Array<{ name: string; data: Buffer }>): Buffer {
    const chunks: Buffer[] = [];
    for (const file of files) {
        chunks.push(buildTarHeader(file.name, file.data.length), file.data);
        const paddingLength = (512 - (file.data.length % 512)) % 512;
        if (paddingLength > 0) {
            chunks.push(Buffer.alloc(paddingLength, 0));
        }
    }
    chunks.push(Buffer.alloc(1024, 0));
    return Buffer.concat(chunks);
}

function normalizeTarScreenshotFilename(name: string, sessionStartTime: number): { name: string; normalized: boolean } {
    const normalizedSessionStart = Number.isFinite(sessionStartTime) && sessionStartTime > 1e12
        ? Math.floor(sessionStartTime)
        : null;
    if (normalizedSessionStart === null) return { name, normalized: false };

    const match = name.match(/^(.*?)(\d+)_(\d+)_(\d+)\.(jpe?g)$/i);
    if (!match) return { name, normalized: false };

    const [, prefix, rawSessionEpoch, streamId, rawFramePart, extension] = match;
    const sessionEpoch = Number.parseInt(rawSessionEpoch, 10);
    const framePart = Number.parseInt(rawFramePart, 10);
    if (!Number.isFinite(sessionEpoch) || !Number.isFinite(framePart) || sessionEpoch <= 1e12) {
        return { name, normalized: false };
    }

    let normalizedFramePart = framePart;
    if (framePart > 1e12) {
        const relativeOffset = framePart - sessionEpoch;
        if (relativeOffset >= 0 && relativeOffset < 24 * 60 * 60 * 1000) {
            normalizedFramePart = normalizedSessionStart + relativeOffset;
        }
    }

    const normalizedName = `${prefix}${normalizedSessionStart}_${streamId}_${normalizedFramePart}.${extension}`;
    return {
        name: normalizedName,
        normalized: normalizedName !== name,
    };
}

export type ScreenshotArchiveClockNormalizationResult = {
    data: Buffer;
    normalized: boolean;
    normalizedFrameNameCount: number;
    uploadedSizeBytes: number | null;
};

export function normalizeScreenshotArchiveClockFields(
    archiveBuffer: Buffer,
    sessionStartTime: number,
    options?: { s3Key?: string | null },
): ScreenshotArchiveClockNormalizationResult {
    try {
        const isGzipped = isGzipArchive(archiveBuffer);
        const raw = isGzipped ? gunzipSync(archiveBuffer, { maxOutputLength: SCREENSHOT_ARCHIVE_OUTPUT_LIMIT }) : archiveBuffer;
        const files = isAndroidBinaryFormat(raw) ? [] : parseTarArchive(raw);
        const { normalizedFiles, normalizedFrameNameCount } = normalizeTarNames(files, sessionStartTime);
        if (!normalizedFrameNameCount) return unchangedArchive(archiveBuffer);

        const tar = buildTarArchive(normalizedFiles);
        const shouldGzip = isGzipped || Boolean(options?.s3Key?.endsWith('.gz'));
        return {
            data: shouldGzip ? gzipSync(tar, { level: 9 }) : tar,
            normalized: true,
            normalizedFrameNameCount,
            uploadedSizeBytes: null,
        };
    } catch (err) {
        logger.warn({ err }, '[screenshotFrames] Failed to normalize screenshot archive clock fields');
        return unchangedArchive(archiveBuffer);
    }
}

function unchangedArchive(data: Buffer): ScreenshotArchiveClockNormalizationResult {
    return { data, normalized: false, normalizedFrameNameCount: 0, uploadedSizeBytes: null };
}

function normalizeTarNames(files: TarFile[], sessionStartTime: number) {
    let normalizedFrameNameCount = 0;
    const normalizedFiles = files.map((file) => {
        if (!/\.jpe?g$/i.test(file.name)) return file;
        const { name, normalized } = normalizeTarScreenshotFilename(file.name, sessionStartTime);
        if (normalized) normalizedFrameNameCount += 1;
        return { ...file, name };
    });
    return { normalizedFiles, normalizedFrameNameCount };
}

export async function normalizeScreenshotArchiveClockFieldsInStorage(params: {
    artifactId?: string | null;
    data: Buffer;
    endpointId?: string | null;
    log?: { info: (payload: Record<string, unknown>, message: string) => void };
    projectId: string;
    s3Key: string;
    session: { id?: string | null; startedAt?: Date | string | null };
}): Promise<ScreenshotArchiveClockNormalizationResult & { frames?: ExtractedFrame[] }> {
    const sessionStartTime = params.session.startedAt instanceof Date
        ? params.session.startedAt.getTime()
        : new Date(String(params.session.startedAt)).getTime();
    let normalized = unchangedArchive(params.data);
    let frames: ExtractedFrame[];
    try {
        const archive = await readScreenshotArchive(params.data, sessionStartTime);
        if ('frames' in archive) {
            return { ...normalized, frames: orderArchiveFrames(archive.frames) };
        }
        const { normalizedFiles, normalizedFrameNameCount } = normalizeTarNames(archive.files, sessionStartTime);
        if (!normalizedFrameNameCount) {
            return { ...normalized, frames: tarFrames(normalizedFiles, sessionStartTime) };
        }
        const raw = buildTarArchive(normalizedFiles);
        // Read the rebuilt header names as stored, including tar's filename width.
        frames = tarFrames(parseTarArchive(raw), sessionStartTime);
        normalized = {
            data: isGzipArchive(params.data) || params.s3Key.endsWith('.gz')
                ? await gzipAsync(raw, { level: 9 })
                : raw,
            normalized: true,
            normalizedFrameNameCount,
            uploadedSizeBytes: null,
        };
    } catch (err) {
        logger.warn({ err }, '[screenshotFrames] Failed to normalize screenshot archive clock fields');
        return normalized;
    }

    const uploadResult = await uploadToS3ForArtifact(
        params.projectId,
        params.s3Key,
        normalized.data,
        params.s3Key.endsWith('.gz') ? 'application/gzip' : 'application/octet-stream',
        {
            artifact_id: params.artifactId ?? '',
            session_id: params.session.id ?? '',
            kind: 'screenshots',
            clock_normalized: 'true',
        },
        params.endpointId,
    );

    if (!uploadResult.success) {
        throw new Error(uploadResult.error || `Failed to normalize screenshot archive clock fields for ${params.s3Key}`);
    }

    params.log?.info({
        artifactId: params.artifactId ?? null,
        normalizedFrameNameCount: normalized.normalizedFrameNameCount,
        s3Key: params.s3Key,
        sessionId: params.session.id ?? null,
    }, 'Normalized future client-clock fields in screenshot archive');

    return {
        ...normalized,
        frames,
        uploadedSizeBytes: normalized.data.length,
    };
}

/**
 * Extract timestamp from screenshot filename.
 * Format: {sessionEpoch}_1_{frameTimestamp}.jpeg
 *
 * iOS SDKs store frameTimestamp as a relative offset in ms from sessionEpoch.
 * When sessionEpoch differs from the server-normalized session start, preserve
 * that relative offset against the normalized server time instead of reviving a
 * future client wall clock.
 */
function parseFrameTimestamp(filename: string, sessionStartTime: number = 0): number | null {
    const normalizedSessionStart = Number.isFinite(sessionStartTime) && sessionStartTime > 1e12
        ? Math.floor(sessionStartTime)
        : null;

    // Match pattern: digits_digits_digits.jpeg
    const match = filename.match(/(\d+)_\d+_(\d+)\.jpe?g$/i);
    if (match) {
        const sessionEpoch = parseInt(match[1], 10);
        const frameTs = parseInt(match[2], 10);
        // If sessionEpoch is an absolute epoch ms and frameTs is a relative offset
        if (sessionEpoch > 1e12 && frameTs < sessionEpoch) {
            return (normalizedSessionStart ?? sessionEpoch) + frameTs;
        }

        // Some legacy files store the absolute frame timestamp as the third part.
        // If the filename's session epoch was clamped on the server, translate the
        // absolute frame timestamp by the same delta so extracted frame objects and
        // URLs use normalized time.
        if (
            normalizedSessionStart !== null &&
            sessionEpoch > 1e12 &&
            frameTs > 1e12 &&
            sessionEpoch !== normalizedSessionStart
        ) {
            const relativeOffset = frameTs - sessionEpoch;
            if (relativeOffset >= 0 && relativeOffset < 24 * 60 * 60 * 1000) {
                return normalizedSessionStart + relativeOffset;
            }
        }
        return frameTs;
    }
    // Fallback: just extract any timestamp-like number
    const tsMatch = filename.match(/(\d{13,})\.jpe?g$/i);
    if (tsMatch) {
        return parseInt(tsMatch[1], 10);
    }
    return null;
}

// ============================================================================
// Frame Extraction
// ============================================================================

type ParsedScreenshotArchive = { frames: ExtractedFrame[] } | { files: TarFile[] };

async function readScreenshotArchive(data: Buffer, sessionStartTime: number): Promise<ParsedScreenshotArchive> {
    const native = extractNativeScreenshotArchive(data, SCREENSHOT_ARCHIVE_OUTPUT_LIMIT);
    if (native) {
        const { inflated, binary, entries } = await native;
        const raw = inflated ?? data;
        if (binary) {
            return {
                frames: entries.map((entry, index) => {
                    const timestamp = sessionStartTime + entry.timestampOffset!;
                    return {
                        filename: `android_${timestamp}.jpeg`,
                        timestamp,
                        index,
                        data: raw.subarray(entry.start, entry.end),
                    };
                }),
            };
        }
        return {
            files: entries.map((entry) => ({
                name: entry.name!,
                data: raw.subarray(entry.start, entry.end),
            })),
        };
    }

    const raw = isGzipArchive(data)
        ? await gunzipAsync(data, { maxOutputLength: SCREENSHOT_ARCHIVE_OUTPUT_LIMIT })
        : data;
    if (isAndroidBinaryFormat(raw)) return { frames: parseAndroidBinaryArchive(raw, sessionStartTime) };
    const files = parseTarArchive(raw);
    if (!files.length && raw.length > 12) return { frames: parseAndroidBinaryArchive(raw, sessionStartTime) };
    return { files };
}

function orderArchiveFrames(frames: ExtractedFrame[]): ExtractedFrame[] {
    frames.sort((a, b) => a.timestamp - b.timestamp);
    frames.forEach((frame, index) => { frame.index = index; });
    return frames;
}

function tarFrames(files: TarFile[], sessionStartTime: number): ExtractedFrame[] {
    const frames: ExtractedFrame[] = [];
    for (const { name, data } of files) {
        if (!name.endsWith('.jpg') && !name.endsWith('.jpeg')) continue;
        const timestamp = parseFrameTimestamp(name, sessionStartTime);
        if (timestamp === null) {
            logger.warn({ filename: name }, '[screenshotFrames] Could not parse timestamp from filename');
            continue;
        }
        frames.push({ filename: name, timestamp, index: 0, data });
    }
    return orderArchiveFrames(frames);
}

/** Extract and chronologically index JPEG frames from a binary or legacy tar archive. */
export async function extractFramesFromArchive(
    archiveBuffer: Buffer,
    sessionStartTime: number = 0,
): Promise<ExtractedFrame[]> {
    try {
        const archive = await readScreenshotArchive(archiveBuffer, sessionStartTime);
        return 'frames' in archive
            ? orderArchiveFrames(archive.frames)
            : tarFrames(archive.files, sessionStartTime);
    } catch (err) {
        logger.error({ err }, '[screenshotFrames] Failed to extract frames from archive');
        return [];
    }
}

// ============================================================================
// Redis Caching
// ============================================================================

const FRAME_CACHE_PREFIX = 'screenshot_frames:v2:';
const FRAME_CACHE_TTL = Number(process.env.RJ_SCREENSHOT_FRAME_CACHE_TTL_SECONDS ?? 604_800); // 7d default
const FRAME_COMPRESSION_MIN_BYTES = 1024;
const FRAME_COMPRESSION_MAX_BYTES = 32 * 1024 * 1024;
const URL_SIGN_CONCURRENCY = Number(process.env.RJ_SCREENSHOT_URL_SIGN_CONCURRENCY ?? 16);
// Frame URLs are signed as of the start of the current hour so every manifest
// built within that hour hands out the same URL and the browser reuses its
// cached frame bytes. The two-hour expiry leaves every URL more than the
// previous one hour of validity at the moment it is issued.
const FRAME_URL_SIGNING_WINDOW_SECONDS = 3600;
const FRAME_URL_EXPIRES_IN_SECONDS = 2 * FRAME_URL_SIGNING_WINDOW_SECONDS;

export function frameUrlSigningDate(nowMs: number = Date.now()): Date {
    const windowMs = FRAME_URL_SIGNING_WINDOW_SECONDS * 1000;
    return new Date(Math.floor(nowMs / windowMs) * windowMs);
}
const FRAME_UPLOAD_CONCURRENCY = Number(process.env.RJ_SCREENSHOT_FRAME_UPLOAD_CONCURRENCY ?? 4);
const MATERIALIZE_FRAME_OBJECTS = process.env.RJ_SCREENSHOT_FRAME_OBJECTS_ENABLED !== 'false';
const frameBuildInFlight = new Set<string>();

// Cross-pod single-flight for frame builds. Frame object keys are deterministic, so
// two pods building the same session write byte-identical objects to identical keys —
// which S3 rejects with a transient 409 OperationAborted. The lease keeps one builder
// per session cluster-wide; `frameBuildInFlight` above only ever covered one process.
const FRAME_BUILD_LOCK_PREFIX = 'screenshot_frames:build:v1:';
const FRAME_BUILD_LOCK_TTL_MS = Number(process.env.RJ_SCREENSHOT_FRAME_BUILD_LOCK_TTL_MS ?? 60_000);
/** How long a caller waits for another pod's in-progress build before returning its partial state. */
const FRAME_BUILD_WAIT_TIMEOUT_MS = Number(process.env.RJ_SCREENSHOT_FRAME_BUILD_WAIT_MS ?? 2_500);
const FRAME_BUILD_WAIT_POLL_MS = 250;

function buildFrameBuildLockKey(sessionId: string): string {
    return `${FRAME_BUILD_LOCK_PREFIX}${sessionId}`;
}

/**
 * Poll for another pod's build to reach 'ready'.
 * Returns null if the deadline passes while it is still building.
 */
async function waitForConcurrentFrameBuild(
    sessionId: string,
    timeoutMs: number
): Promise<CachedFrameIndex | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, FRAME_BUILD_WAIT_POLL_MS));
        const cached = await getCachedFrameIndex(sessionId);
        if (cached?.status === 'ready') {
            return cached;
        }
    }
    return null;
}

interface CachedFrameIndex {
    sessionId: string;
    totalFrames: number;
    sessionStartTime: number;
    status: 'ready' | 'building';
    processedSegments: number;
    totalSegments: number;
    frames: Array<{
        timestamp: number;
        s3Key: string | null;
        endpointId?: string | null;
        directReady?: boolean;
        index: number;
        sizeBytes: number;
    }>;
    extractedAt: number;
}

/**
 * Get cached frame index for a session
 */
async function getCachedFrameIndex(sessionId: string): Promise<CachedFrameIndex | null> {
    try {
        const redis = getRedis();
        const cached = await redis.getBuffer(`${FRAME_CACHE_PREFIX}${sessionId}`);
        if (cached) {
            const json = cached[0] === 0x1f && cached[1] === 0x8b
                ? await gunzipAsync(cached, { maxOutputLength: FRAME_COMPRESSION_MAX_BYTES })
                : cached;
            return JSON.parse(json.toString('utf8'));
        }
    } catch (err) {
        logger.warn({ err, sessionId }, '[screenshotFrames] Failed to get cached frame index');
    }
    return null;
}

/**
 * Cache frame index for a session
 */
async function encodeFrameIndex(index: CachedFrameIndex): Promise<string | Buffer> {
    const json = JSON.stringify(index);
    if (index.status !== 'ready' || json.length < FRAME_COMPRESSION_MIN_BYTES
        || process.env.RJ_FRAME_INDEX_COMPRESSION === 'false') return json;
    const input = Buffer.from(json);
    if (input.length > FRAME_COMPRESSION_MAX_BYTES) return json;

    try {
        const native = await compressNativeFrameIndex(input)?.catch(() => undefined);
        const packed = native ?? await gzipAsync(input, { level: 1 });
        return packed.length < input.length ? packed : json;
    } catch {
        return json;
    }
}

async function cacheFrameIndex(sessionId: string, index: CachedFrameIndex, lock: HeldLock | null): Promise<void> {
    try {
        const redis = getRedis();
        const payload = await encodeFrameIndex(index);
        // Compression may outlive the lease. Recheck ownership immediately before publishing.
        if (lock && !(await lock.isStillOwned())) {
            logger.warn(
                { event: 'screenshot_frames.build_lease_lost', sessionId },
                '[screenshotFrames] Build lease lost; skipping frame index publish'
            );
            return;
        }
        await redis.setex(
            `${FRAME_CACHE_PREFIX}${sessionId}`,
            index.status === 'building' ? Math.min(FRAME_CACHE_TTL, 300) : FRAME_CACHE_TTL,
            payload
        );
    } catch (err) {
        logger.warn({ err, sessionId }, '[screenshotFrames] Failed to cache frame index');
    }
}

/**
 * Invalidate cached frame index for a session
 */
export async function invalidateFrameCache(sessionId: string): Promise<void> {
    try {
        const redis = getRedis();
        await redis.del(`${FRAME_CACHE_PREFIX}${sessionId}`);
    } catch (err) {
        logger.warn({ err, sessionId }, '[screenshotFrames] Failed to invalidate frame cache');
    }
}

// ============================================================================
// Main API
// ============================================================================

/**
 * Get screenshot segments for a session (the raw archives)
 */
export async function getScreenshotSegments(sessionId: string): Promise<ScreenshotSegmentInfo[]> {
    const artifacts = await db
        .select({
            id: recordingArtifacts.id,
            s3ObjectKey: recordingArtifacts.s3ObjectKey,
            endpointId: recordingArtifacts.endpointId,
            startTime: recordingArtifacts.startTime,
            endTime: recordingArtifacts.endTime,
            frameCount: recordingArtifacts.frameCount,
        })
        .from(recordingArtifacts)
        .where(and(
            eq(recordingArtifacts.sessionId, sessionId),
            eq(recordingArtifacts.kind, 'screenshots'),
            eq(recordingArtifacts.status, 'ready')
        ))
        .orderBy(recordingArtifacts.startTime);
    
    return artifacts.map(a => ({
        artifactId: a.id,
        archiveS3Key: a.s3ObjectKey,
        endpointId: a.endpointId,
        startTime: a.startTime || 0,
        endTime: a.endTime,
        frameCount: a.frameCount,
    }));
}

async function buildFrameResponses(
    projectId: string,
    sessionId: string,
    frames: Array<{ timestamp: number; s3Key: string | null; endpointId?: string | null; directReady?: boolean; index: number }>,
    urlMode: ScreenshotFrameUrlMode
): Promise<ScreenshotFrameResponse[]> {
    if (urlMode === 'none') {
        return frames.map((f) => ({ timestamp: f.timestamp, url: '', index: f.index }));
    }

    if (urlMode === 'proxy') {
        return frames.map((f) => ({
            timestamp: f.timestamp,
            // Use the archive-backed extractor route as the compatibility path.
            url: `/api/session/frame/${sessionId}/${f.timestamp}`,
            index: f.index,
        }));
    }

    const signingDate = frameUrlSigningDate();
    const signed = await mapWithConcurrency(
        frames,
        URL_SIGN_CONCURRENCY,
        async (f) => {
            const proxyUrl = `/api/session/frame/${sessionId}/${f.timestamp}`;
            const directUrl = f.directReady && f.s3Key
                ? f.endpointId
                    ? await getSignedDownloadUrl(f.endpointId, f.s3Key, FRAME_URL_EXPIRES_IN_SECONDS, signingDate)
                    : await getSignedDownloadUrlForProject(projectId, f.s3Key, FRAME_URL_EXPIRES_IN_SECONDS, signingDate)
                : null;

            return {
                timestamp: f.timestamp,
                url: directUrl || proxyUrl,
                proxyUrl,
                index: f.index,
            };
        }
    );
    return signed.filter((f) => Boolean(f.url));
}

function buildMaterializedFrameKey(sessionId: string, timestamp: number): string {
    return `sessions/${sessionId}/frames/${timestamp}.jpg`;
}

/**
 * Get all screenshot frames for a session with presigned URLs
 * 
 * Strategy:
 * 1. Check Redis cache for extracted frame index
 * 2. If not cached, download archives and extract frame metadata
 * 3. Store extracted frames as individual S3 objects for direct access
 * 4. Return presigned URLs for each frame
 * 
 * For performance, we extract frames lazily and cache the index.
 * Individual frame bytes are stored in S3 under sessions/{sessionId}/frames/{timestamp}.jpg
 */
export async function getSessionScreenshotFrames(
    sessionId: string,
    options?: SessionScreenshotFrameOptions
): Promise<SessionScreenshotFrames | null> {
    const {
        skipCache = false,
        buildOnCacheMiss = true,
        limit,
        offset = 0,
        urlMode = 'signed',
    } = options || {};
    
    // Get session info
    const [session] = await db
        .select({
            projectId: sessions.projectId,
            startedAt: sessions.startedAt,
            endedAt: sessions.endedAt,
        })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
    
    if (!session) {
        logger.warn({ sessionId }, '[screenshotFrames] Session not found');
        return null;
    }
    
    const sessionStartTime = session.startedAt.getTime();
    const sessionEndTime = session.endedAt?.getTime() ?? null;
    
    const respondFromCachedIndex = async (
        cached: CachedFrameIndex
    ): Promise<SessionScreenshotFrames> => {
        // Apply session-window filter to cached frames too (cache may predate this fix)
        const cachedUpper = sessionEndTime ? sessionEndTime + 5000 : Infinity;
        let framesToReturn = cached.frames.filter(
            f => f.timestamp >= sessionStartTime && f.timestamp <= cachedUpper
        );
        // Reassign indices after filtering
        framesToReturn.forEach((f, idx) => { f.index = idx; });

        if (offset > 0) {
            framesToReturn = framesToReturn.slice(offset);
        }
        if (limit) {
            framesToReturn = framesToReturn.slice(0, limit);
        }

        const framesWithUrls = await buildFrameResponses(
            session.projectId,
            sessionId,
            framesToReturn,
            urlMode
        );

        return {
            totalFrames: cached.totalFrames,
            sessionStartTime: cached.sessionStartTime,
            frames: framesWithUrls,
            cached: true,
            status: cached.status,
            processedSegments: cached.processedSegments,
            totalSegments: cached.totalSegments,
        };
    };

    // Check cache first
    if (!skipCache) {
        const cached = await getCachedFrameIndex(sessionId);
        if (cached) {
            return respondFromCachedIndex(cached);
        }
    }

    if (!buildOnCacheMiss) {
        return null;
    }
    
    // Frame object keys are deterministic, so a second pod building the same session
    // rewrites byte-identical objects to identical keys and S3 rejects the overlap with
    // a transient 409 OperationAborted. One lease per session makes that build single-flight
    // across the cluster instead of only within this process.
    const acquisition = await acquireLock(buildFrameBuildLockKey(sessionId), FRAME_BUILD_LOCK_TTL_MS);

    if (acquisition.outcome === 'held_by_other') {
        const ready = await waitForConcurrentFrameBuild(sessionId, FRAME_BUILD_WAIT_TIMEOUT_MS);
        if (ready) {
            return respondFromCachedIndex(ready);
        }
        // Still building elsewhere: report its progress rather than starting a rival build.
        const inProgress = await getCachedFrameIndex(sessionId);
        return inProgress ? respondFromCachedIndex(inProgress) : null;
    }

    // `unavailable` means Redis could not answer, so we build unfenced exactly as before.
    const buildLock: HeldLock | null = acquisition.outcome === 'acquired' ? acquisition.lock : null;

    if (buildLock) {
        // The previous lease holder may have finished while we were blocked on acquisition.
        const justFinished = await getCachedFrameIndex(sessionId);
        if (justFinished?.status === 'ready') {
            await buildLock.release();
            return respondFromCachedIndex(justFinished);
        }
    }

    /**
     * A cache write must never outlive the lease that authorized it: if the lease expired
     * and another pod took over, publishing here would overwrite fresher state with ours.
     */
    const publishIndex = (index: CachedFrameIndex) => cacheFrameIndex(sessionId, index, buildLock);

    try {
        // Get screenshot archive artifacts
        const segments = await getScreenshotSegments(sessionId);
    
        if (segments.length === 0) {
            logger.info({ sessionId }, '[screenshotFrames] No screenshot segments found');
            return null;
        }

        await publishIndex({
            sessionId,
            totalFrames: 0,
            sessionStartTime,
            status: 'building',
            processedSegments: 0,
            totalSegments: segments.length,
            frames: [],
            extractedAt: Date.now(),
        });
    
        // Extract frames from all archives
        const allFrames: Array<{
            timestamp: number;
            s3Key: string | null;
            endpointId?: string | null;
            directReady?: boolean;
            index: number;
            sizeBytes: number;
        }> = [];
        type MaterializedFrameUpload = Awaited<ReturnType<typeof uploadToS3ForArtifact>>;
        const materializedFrameUploads = new Map<string, Promise<MaterializedFrameUpload>>();
    
        let globalIndex = 0;
    
        for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex++) {
            const segment = segments[segmentIndex];
            // Download archive
            const archiveData = await downloadFromS3ForArtifact(session.projectId, segment.archiveS3Key, segment.endpointId);
            if (!archiveData) {
                logger.warn({ sessionId, s3Key: segment.archiveS3Key }, '[screenshotFrames] Failed to download archive');
                await publishIndex({
                    sessionId,
                    totalFrames: allFrames.length,
                    sessionStartTime,
                    status: 'building',
                    processedSegments: segmentIndex + 1,
                    totalSegments: segments.length,
                    frames: allFrames,
                    extractedAt: Date.now(),
                });
                continue;
            }
        
            // Extract frames (pass sessionStartTime for Android binary format)
            const frames = await extractFramesFromArchive(archiveData, sessionStartTime);
        
            const materializedFrames = MATERIALIZE_FRAME_OBJECTS
                ? await mapWithConcurrency(
                    frames,
                    FRAME_UPLOAD_CONCURRENCY,
                    async (frame) => {
                        const s3Key = buildMaterializedFrameKey(sessionId, frame.timestamp);
                        const uploadMemoKey = `${segment.endpointId ?? 'project-default'}\0${s3Key}`;
                        let uploadPromise = materializedFrameUploads.get(uploadMemoKey);
                        if (!uploadPromise) {
                            uploadPromise = uploadToS3ForArtifact(
                                session.projectId,
                                s3Key,
                                frame.data,
                                'image/jpeg',
                                {
                                    session_id: sessionId,
                                    kind: 'screenshot_frame',
                                    timestamp: String(frame.timestamp),
                                },
                                segment.endpointId,
                            );
                            materializedFrameUploads.set(uploadMemoKey, uploadPromise);
                        }
                        let upload: MaterializedFrameUpload;
                        try {
                            upload = await uploadPromise;
                        } catch (err) {
                            if (materializedFrameUploads.get(uploadMemoKey) === uploadPromise) {
                                materializedFrameUploads.delete(uploadMemoKey);
                            }
                            throw err;
                        }
                        if (!upload.success && materializedFrameUploads.get(uploadMemoKey) === uploadPromise) {
                            materializedFrameUploads.delete(uploadMemoKey);
                        }

                        if (!upload.success) {
                            logger.warn(
                                { sessionId, s3Key, error: upload.error },
                                '[screenshotFrames] Failed to materialize screenshot frame object; proxy fallback will be used'
                            );
                        }

                        return {
                            timestamp: frame.timestamp,
                            s3Key: upload.success ? s3Key : null,
                            endpointId: upload.success ? upload.endpointId : null,
                            directReady: upload.success,
                            index: 0,
                            sizeBytes: frame.data.length,
                        };
                    }
                )
                : frames.map((frame) => ({
                    timestamp: frame.timestamp,
                    s3Key: null,
                    endpointId: null,
                    directReady: false,
                    index: 0,
                    sizeBytes: frame.data.length,
                }));

            for (const uploaded of materializedFrames) {
                uploaded.index = globalIndex;
                allFrames.push(uploaded);
                globalIndex++;
            }

            await publishIndex({
                sessionId,
                totalFrames: allFrames.length,
                sessionStartTime,
                status: 'building',
                processedSegments: segmentIndex + 1,
                totalSegments: segments.length,
                frames: allFrames,
                extractedAt: Date.now(),
            });
        }
    
        if (allFrames.length === 0) {
            logger.warn({ sessionId }, '[screenshotFrames] No frames extracted from archives');
            return null;
        }
    
        // Sort all frames by timestamp
        allFrames.sort((a, b) => a.timestamp - b.timestamp);

        // Filter out frames that fall outside the session time window.
        // Cross-session frame leakage can occur when the SDK doesn't fully flush
        // its screenshot buffer before a new session starts, causing frames from
        // the previous session to be uploaded under the new session ID.
        const preFilterCount = allFrames.length;
        const lowerBound = sessionStartTime;
        const upperBound = sessionEndTime ? sessionEndTime + 5000 : Infinity; // 5s grace for upload lag
        const filteredFrames = allFrames.filter(f => f.timestamp >= lowerBound && f.timestamp <= upperBound);

        if (filteredFrames.length < preFilterCount) {
            logger.warn({
                sessionId,
                removed: preFilterCount - filteredFrames.length,
                total: preFilterCount,
                sessionStartTime,
                sessionEndTime,
            }, '[screenshotFrames] Filtered out-of-window frames (cross-session leakage)');
        }

        // Reassign indices after filtering
        filteredFrames.forEach((f, idx) => {
            f.index = idx;
        });

        // Replace allFrames with filtered set
        allFrames.length = 0;
        allFrames.push(...filteredFrames);
    
        // Cache the frame index
        const cacheEntry: CachedFrameIndex = {
            sessionId,
            totalFrames: allFrames.length,
            sessionStartTime,
            status: 'ready',
            processedSegments: segments.length,
            totalSegments: segments.length,
            frames: allFrames,
            extractedAt: Date.now(),
        };
        await publishIndex(cacheEntry);
    
        // Apply pagination
        let framesToReturn = allFrames;
        if (offset > 0) {
            framesToReturn = framesToReturn.slice(offset);
        }
        if (limit) {
            framesToReturn = framesToReturn.slice(0, limit);
        }
    
        const framesWithUrls = await buildFrameResponses(
            session.projectId,
            sessionId,
            framesToReturn,
            urlMode
        );
    
        logger.info({
            sessionId,
            totalFrames: allFrames.length,
            returnedFrames: framesWithUrls.length,
            urlMode,
        }, '[screenshotFrames] Extracted and cached session frames');
    
        return {
            totalFrames: allFrames.length,
            sessionStartTime,
            frames: framesWithUrls,
            cached: false,
            status: 'ready',
            processedSegments: segments.length,
            totalSegments: segments.length,
        };
    } finally {
        await buildLock?.release();
    }
}

/**
 * Get a single frame at a specific timestamp
 * Useful for seeking to specific points
 */
export async function getFrameAtTimestamp(
    sessionId: string,
    targetTimestampMs: number
): Promise<{ url: string; timestamp: number } | null> {
    const framesResult = await getSessionScreenshotFrames(sessionId);
    if (!framesResult || framesResult.frames.length === 0) {
        return null;
    }
    
    // Find closest frame to target timestamp
    let closestFrame = framesResult.frames[0];
    let minDiff = Math.abs(closestFrame.timestamp - targetTimestampMs);
    
    for (const frame of framesResult.frames) {
        const diff = Math.abs(frame.timestamp - targetTimestampMs);
        if (diff < minDiff) {
            minDiff = diff;
            closestFrame = frame;
        }
        // Stop if we've passed the target (frames are sorted)
        if (frame.timestamp > targetTimestampMs) {
            break;
        }
    }
    
    return {
        url: closestFrame.url,
        timestamp: closestFrame.timestamp,
    };
}

/**
 * Get frame count without extracting all frames
 * Uses cached info or archive metadata
 */
export async function getScreenshotFrameCount(sessionId: string): Promise<number> {
    // Check cache
    const cached = await getCachedFrameIndex(sessionId);
    if (cached) {
        return cached.totalFrames;
    }
    
    // Sum frame counts from artifacts
    const segments = await getScreenshotSegments(sessionId);
    let total = 0;
    for (const seg of segments) {
        total += seg.frameCount || 0;
    }
    
    return total;
}

/**
 * Ensure a session's screenshot frame index and extracted frame objects exist.
 * Used by ingest worker so replay open path avoids cold extraction work.
 */
export async function prewarmSessionScreenshotFrames(sessionId: string): Promise<boolean> {
    if (frameBuildInFlight.has(sessionId)) return true;
    frameBuildInFlight.add(sessionId);
    try {
        const result = await getSessionScreenshotFrames(sessionId, {
            skipCache: false,
            urlMode: 'none',
        });
        return Boolean(result && result.totalFrames > 0);
    } catch (err) {
        logger.warn({ err, sessionId }, '[screenshotFrames] Failed to prewarm screenshot frames');
        return false;
    } finally {
        frameBuildInFlight.delete(sessionId);
    }
}

export function isSessionScreenshotFramePrewarmInFlight(sessionId: string): boolean {
    return frameBuildInFlight.has(sessionId);
}

export function triggerSessionScreenshotFramePrewarm(sessionId: string) {
    if (frameBuildInFlight.has(sessionId)) return;
    prewarmSessionScreenshotFrames(sessionId).catch((err) => {
        logger.warn({ err, sessionId }, '[screenshotFrames] Background prewarm failed');
    });
}
