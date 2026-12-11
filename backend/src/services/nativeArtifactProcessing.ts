import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import { logger } from '../logger.js';
import type { MmdbGeoData } from './geoIpMmdb.js';

type ArchiveEntry = {
    name?: string;
    timestampOffset?: number;
    start: number;
    end: number;
};

export type NativeScreenshotArchive = {
    inflated?: Buffer;
    binary: boolean;
    entries: ArchiveEntry[];
};

export type BinaryScreenshotSummary = {
    frameCount: number;
    firstOffset: number;
    lastOffset: number;
    decodedBytes: number;
};

export type NativeIngestVerification = 'rrweb' | 'events' | 'hierarchy';
export type HierarchySummary = { nodeCount: number; rootType: string };

const INGEST_VERIFICATION = { rrweb: 1, events: 2, hierarchy: 3 } as const;

export type InspectedJsonArtifact = {
    inflated?: Buffer;
    decodedBytes?: number;
    mayHaveFutureTimestamp: boolean;
    rrwebEventCount?: number;
    hierarchySummary?: HierarchySummary;
    eventSummary?: {
        eventCount: number;
        startTime?: number;
        endTime?: number;
    };
};

type NativeNetworkRollup = {
    eventCount: number;
    startTime: number;
    endTime: number;
    totalCount: number;
    successCount: number;
    errorCount: number;
    durationCount: number;
    totalDuration: number;
    deviceInfo?: string;
    remainingEvents?: string;
    rows: {
        index: number;
        timestamp: number;
        method: string;
        path: string;
        statusCode: number;
        duration: number;
        isError: boolean;
    }[];
};

type NativeAttentionGridState = {
    previous: Float64Array;
    exposedAt: Float64Array;
    raw: Float64Array;
    dwell: Float64Array;
    touch: Float64Array;
};

type NativeAttentionGridInput = {
    features: {
        candidates: Uint32Array;
        exposure: Float64Array;
        aoiExposure: Float64Array;
        saliency: Float64Array;
        suppression: Float64Array;
        positionPrior: Float64Array;
    };
    state: NativeAttentionGridState;
    touches: Float64Array;
    intervals: Float64Array;
    width: number;
    height: number;
    useSeparableTouchScores: boolean;
};

type WebAttentionSurface = { buckets: Float64Array; depth: Float64Array };

type MobileAttentionRaster = {
    candidates: Uint32Array;
    exposure: Float64Array;
    aoiExposure: Float64Array;
    saliency: Float64Array;
    suppression: Float64Array;
    normalized?: boolean;
};

export type NativeJourneyStats = {
    count: number;
    exitCount: number;
    continuationCount: number;
    replayCount: number;
    crashCount: number;
    anrCount: number;
    rageTapCount: number;
    apiErrorCount: number;
    apiTotalCount: number;
    latencySum: number;
    sampleSessionRows: number[];
};

export type HierarchyTiming = {
    medianIntervalMs?: number;
    nearestScreenshotMedianDeltaMs?: number;
    alignedSnapshots: number;
    coveredScreenshots: number;
};

export type JourneyFlowMetrics = {
    count: number;
    apiErrors: number;
    apiTotal: number;
    latencySum: number;
    rageTaps: number;
    crashes: number;
    anrs: number;
    replayCount: number;
};

type ReplayNativeBinding = {
    buildResearchScreenVersions?: (
        secret: Buffer,
        prefix: string,
        screens: string[],
        names: string[],
        frames: Uint32Array,
        elements: Uint32Array,
        groupCount: number,
    ) => Promise<{ frameIndex: number; signature: string; added: number; removed: number }[] | null>;
    selectMobileAttentionHotspots?: (
        intensities: Float64Array,
        strata: Uint16Array,
        stratumCount: number,
        topLimit: number,
        limit: number,
    ) => Uint32Array | null;
    aggregateJourneyFlows?: (
        screens: Uint32Array,
        offsets: Uint32Array,
        metrics: Float64Array,
    ) => Promise<(JourneyFlowMetrics & { from: number; to: number; sampleRows: number[] })[] | null>;
    summarizeHierarchyAlignment?: (
        hierarchy: Float64Array,
        screenshots: Float64Array,
        toleranceMs: number,
    ) => HierarchyTiming | null;
    aggregatePositionedJourney?: (
        paths: Uint8Array,
        metrics: Float64Array,
        labelAliases: Uint8Array,
        stride: number,
    ) => {
        nodes: { node: number; stats: NativeJourneyStats }[];
        links: { source: number; target: number; stats: NativeJourneyStats }[];
    } | null;
    encodeSessionCsv?: (packed: Buffer, columns: number, rows: number) => Promise<Buffer | null>;
    hashResearchIdentifiers?: (secret: Buffer, messages: string[]) => Promise<Buffer>;
    accumulateWebAttention?: (signals: Float64Array, readCells: Float64Array, normalizer: number) => Promise<WebAttentionSurface>;
    inferTimelineRageTaps?: (
        commands: Float64Array,
        windowMs: number,
        radius: number,
        threshold: number,
        withinRadius: (dx: number, dy: number) => boolean,
    ) => Uint32Array | null;
    lookupGeoIp?: (databasePath: string, ip: string) => Promise<Partial<MmdbGeoData> | null>;
    projectWebAttention?: (input: Buffer) => Promise<string | null>;
    projectSdkEvents?: (input: Buffer) => Promise<string | null>;
    projectResearchDom?: (input: Buffer) => Promise<string | null>;
    summarizeNetworkArtifact?: (input: Buffer) => Promise<NativeNetworkRollup | null>;
    decodeResearchJpegFeatureGrid?: (input: Buffer, width: number, height: number, columns: number, rows: number) => Promise<Buffer | null>;
    sampleResearchFeatureGrid?: (input: Buffer, width: number, height: number, columns: number, rows: number) => Promise<Buffer>;
    compressResearchGzip?: (input: Buffer) => Promise<Buffer>;
    compressResearchGzipChunks?: (input: Buffer[]) => Promise<Buffer>;
    compressArtifactGzip?: (input: Buffer) => Promise<Buffer>;
    gzipArtifactTar?: (files: { name: string; data: Buffer }[]) => Promise<Buffer>;
    buildResearchZip?: (files: { name: string; buffer: Buffer }[], store: boolean) => Promise<Buffer>;
    buildChunkedResearchZip?: (files: { name: string; chunks: Buffer[] }[], store: boolean) => Promise<Buffer>;
    buildResearchArchives?: (files: { name: string; chunks: Buffer[] }[], gzipNames: string[]) => Promise<{ zip: Buffer; gzips: Buffer[] }>;
    computeMobileAttentionTouchScores?: (
        tiles: Uint32Array,
        touches: Float64Array,
        width: number,
        height: number,
        radius: number,
    ) => Promise<Float64Array>;
    scoreMobileAttentionGrid?: (input: NativeAttentionGridInput) => Promise<NativeAttentionGridState>;
    rasterizeMobileAttentionAreas?: (areas: Float64Array, width: number, height: number, normalize?: boolean) => Promise<MobileAttentionRaster>;
    extractScreenshotArchive(input: Buffer, maxOutputBytes: number): Promise<NativeScreenshotArchive>;
    selectBinaryScreenshotThumbnail?(input: Buffer, maxOutputBytes: number, sessionStartTime: number, targetTimestampMs?: number): Promise<Buffer | null>;
    selectScreenshotThumbnail?(input: Buffer, maxOutputBytes: number, sessionStartTime: number, targetTimestampMs?: number): Promise<Buffer | null>;
    summarizeBinaryScreenshotArchive?: (input: Buffer, maxOutputBytes: number) => Promise<BinaryScreenshotSummary | null>;
    inspectIngestJsonArtifact?: (
        input: Buffer,
        maxOutputBytes: number,
        futureTimestampThreshold: number | undefined,
        verification?: number,
    ) => Promise<InspectedJsonArtifact>;
};

export function lookupNativeGeoIp(databasePath: string, ip: string): Promise<Partial<MmdbGeoData> | null> | undefined {
    if (process.env.RJ_NATIVE_GEOIP === 'false') return undefined;
    return loadBinding()?.lookupGeoIp?.(databasePath, ip);
}

let binding: ReplayNativeBinding | null | undefined;

function loadBinding(): ReplayNativeBinding | null {
    if (binding === undefined) {
        try {
            binding = createRequire(import.meta.url)('../../native/replay_archive.node') as ReplayNativeBinding;
            logger.info('Rust artifact processing addon loaded');
        } catch (err) {
            binding = null;
            if (process.env.NODE_ENV === 'production') {
                logger.warn({ err }, 'Rust artifact processing addon unavailable');
            }
        }
    }
    return binding;
}

export function extractNativeScreenshotArchive(
    input: Buffer,
    maxOutputBytes: number,
): Promise<NativeScreenshotArchive> | undefined {
    if (process.env.RJ_NATIVE_REPLAY_ARCHIVE === 'false') return undefined;
    return loadBinding()?.extractScreenshotArchive(input, maxOutputBytes);
}

export function inspectNativeIngestJsonArtifact(
    input: Buffer,
    maxOutputBytes: number,
    futureTimestampThreshold: number,
    verification?: NativeIngestVerification,
): Promise<InspectedJsonArtifact> | undefined {
    if (process.env.RJ_NATIVE_EVENT_CLOCK_SCAN === 'false') return undefined;
    const verifier = verification && INGEST_VERIFICATION[verification];
    return loadBinding()?.inspectIngestJsonArtifact?.(input, maxOutputBytes, futureTimestampThreshold, verifier);
}

export function summarizeNativeNetworkArtifact(input: Buffer): Promise<NativeNetworkRollup | null> | undefined {
    if (input.length < 64 * 1024 || process.env.RJ_NATIVE_EVENT_ROLLUP === 'false') return undefined;
    return loadBinding()?.summarizeNetworkArtifact?.(input);
}

const gunzipAsync = promisify(gunzip);
const gzipAsync = promisify(gzip);
const NATIVE_ARTIFACT_OUTPUT_LIMIT = 256 * 1024 * 1024;

export function projectNativeWebAttention(input: Buffer): Promise<string | null> | undefined {
    if (input.length < 128 * 1024 || input.length > NATIVE_ARTIFACT_OUTPUT_LIMIT
        || process.env.RJ_NATIVE_WEB_ATTENTION_PROJECTION === 'false') return undefined;
    // The browser SDK writes compact JSON. Skip batches that lack DOM data.
    if (!input.includes('"childNodes":[{') && !input.includes('"adds":[{')
        && !input.includes('"texts":[{') && !input.includes('"attributes":[{')
        && !input.includes('"removes":[{')) return undefined;
    return loadBinding()?.projectWebAttention?.(input);
}

export function projectNativeSdkEvents(input: Buffer): Promise<string | null> | undefined {
    if (input.length < 2 * 1024 * 1024 || input.length > NATIVE_ARTIFACT_OUTPUT_LIMIT
        || process.env.RJ_NATIVE_SDK_EVENT_PROJECTION === 'false') return undefined;
    if (!input.includes('"payload"') && !input.includes('"properties"') && !input.includes('"message"')
        && !input.includes('"stack"') && !input.includes('"responseBody"') && !input.includes('"requestBody"')) return undefined;
    return loadBinding()?.projectSdkEvents?.(input);
}

export function projectNativeResearchDom(input: Buffer): Promise<string | null> | undefined {
    if (input.length < 2 * 1024 * 1024 || input.length > NATIVE_ARTIFACT_OUTPUT_LIMIT
        || process.env.RJ_NATIVE_RESEARCH_DOM_PROJECTION === 'false') return undefined;

    // V8 is faster for compact DOM trees. Sample quote density to route only
    // payloads likely to spend most of their bytes on long strings.
    let sparseWindows = 0;
    for (const fraction of [0.25, 0.5, 0.75]) {
        const start = Math.floor(input.length * fraction);
        const sample = input.subarray(start, start + 4096);
        let offset = 0;
        for (let quotes = 0; quotes < 128; quotes++) {
            const next = sample.indexOf(0x22, offset);
            if (next === -1) {
                sparseWindows++;
                break;
            }
            offset = next + 1;
        }
    }
    if (sparseWindows < 2) return undefined;
    return loadBinding()?.projectResearchDom?.(input);
}

export function summarizeNativeBinaryScreenshotArchive(input: Buffer): Promise<BinaryScreenshotSummary | null> | undefined {
    if (process.env.RJ_NATIVE_REPLAY_ARCHIVE === 'false') return undefined;
    return loadBinding()?.summarizeBinaryScreenshotArchive?.(input, NATIVE_ARTIFACT_OUTPUT_LIMIT);
}

export function selectNativeScreenshotThumbnail(
    input: Buffer,
    sessionStartTime: number,
    targetTimestampMs?: number,
): Promise<Buffer | null> | undefined {
    if (input.length < 1024 * 1024 || input[0] !== 0x1f || input[1] !== 0x8b
        || process.env.RJ_NATIVE_REPLAY_ARCHIVE === 'false' || !Number.isFinite(sessionStartTime)
        || (targetTimestampMs !== undefined && !Number.isFinite(targetTimestampMs))) return undefined;
    const binding = loadBinding();
    const select = binding?.selectScreenshotThumbnail ?? binding?.selectBinaryScreenshotThumbnail;
    return select?.(
        input,
        NATIVE_ARTIFACT_OUTPUT_LIMIT,
        sessionStartTime,
        targetTimestampMs,
    ).catch((err) => {
        logger.warn({ err, archiveSize: input.length }, 'Native screenshot thumbnail selection failed');
        return null;
    });
}

/** Decode gzip off the request thread and accept legacy uncompressed objects. */
export async function decodeArtifactBytes(data: Buffer, maxOutputLength?: number): Promise<Buffer> {
    if (data[0] !== 0x1f || data[1] !== 0x8b) return data;
    const reportedSize = data.length >= 18 ? data.readUInt32LE(data.length - 4) : 0;
    const nativeLimit = maxOutputLength ?? NATIVE_ARTIFACT_OUTPUT_LIMIT;
    if (Number.isInteger(nativeLimit) && nativeLimit >= 1 && nativeLimit <= 0xffff_ffff
        && reportedSize <= nativeLimit && Math.max(data.length, reportedSize) >= 8 * 1024
        && process.env.RJ_NATIVE_REPLAY_JSON !== 'false') {
        const native = loadBinding()?.inspectIngestJsonArtifact?.(data, nativeLimit, undefined);
        if (native) {
            try {
                const { inflated } = await native;
                if (inflated) return inflated;
            } catch {
                // Legacy oversized members can still use the platform decoder.
            }
        }
    }
    return maxOutputLength === undefined
        ? gunzipAsync(data)
        : gunzipAsync(data, { maxOutputLength });
}

export async function compressArtifactGzip(data: Buffer): Promise<Buffer> {
    if (data.byteLength >= 8 * 1024 && process.env.RJ_NATIVE_ARTIFACT_GZIP !== 'false') {
        try {
            const compressed = await loadBinding()?.compressArtifactGzip?.(data);
            if (compressed) return compressed;
        } catch (err) {
            logger.warn({ err }, 'Rust artifact gzip writer failed; falling back to Node gzip');
        }
    }
    return gzipAsync(data, { level: 9 });
}

export async function gzipNativeArtifactTar(files: { name: string; data: Buffer }[]): Promise<Buffer | undefined> {
    if (process.env.RJ_NATIVE_ARTIFACT_GZIP === 'false') return undefined;
    let bytes = 0;
    for (const { name, data } of files) {
        // The fallback parses the emitted names after the TAR header width and whitespace rules.
        if (name !== name.trim() || name.includes('\0') || Buffer.byteLength(name) > 100) return undefined;
        bytes += data.byteLength;
    }
    if (bytes < 512 * 1024) return undefined;

    try {
        return await loadBinding()?.gzipArtifactTar?.(files);
    } catch (err) {
        logger.warn({ err }, 'Rust artifact TAR writer failed; falling back to the buffered writer');
        return undefined;
    }
}

export function computeNativeMobileAttentionTouchScores(
    tiles: Uint32Array,
    touches: Float64Array,
    width: number,
    height: number,
    radius: number,
): Promise<Float64Array> | undefined {
    return loadBinding()?.computeMobileAttentionTouchScores?.(tiles, touches, width, height, radius);
}

export function rasterizeNativeMobileAttentionAreas(
    areas: Float64Array,
    width: number,
    height: number,
    normalize?: boolean,
): Promise<MobileAttentionRaster> | undefined {
    return loadBinding()?.rasterizeMobileAttentionAreas?.(areas, width, height, normalize);
}

export function getNativeTimelineRageTapInference(): ReplayNativeBinding['inferTimelineRageTaps'] {
    return loadBinding()?.inferTimelineRageTaps;
}

export function getNativePositionedJourneyAggregation(): ReplayNativeBinding['aggregatePositionedJourney'] {
    if (process.env.RJ_NATIVE_POSITIONED_JOURNEY === 'false') return undefined;
    return loadBinding()?.aggregatePositionedJourney;
}

export function summarizeNativeHierarchyAlignment(
    hierarchy: number[],
    screenshots: number[],
    toleranceMs: number,
): HierarchyTiming | undefined {
    const count = hierarchy.length + screenshots.length;
    if (count < 512 || count > 65_536 || process.env.RJ_NATIVE_HIERARCHY_ALIGNMENT === 'false') return;
    const summarize = loadBinding()?.summarizeHierarchyAlignment;
    if (!summarize) return;
    try {
        return summarize(Float64Array.from(hierarchy), Float64Array.from(screenshots), toleranceMs) ?? undefined;
    } catch {
        return undefined;
    }
}

export function getNativeJourneyFlowAggregation(): ReplayNativeBinding['aggregateJourneyFlows'] {
    if (process.env.RJ_NATIVE_JOURNEY_FLOWS === 'false') return undefined;
    return loadBinding()?.aggregateJourneyFlows;
}

export function getNativeMobileAttentionHotspotSelection(): ReplayNativeBinding['selectMobileAttentionHotspots'] {
    if (process.env.RJ_NATIVE_MOBILE_ATTENTION_HOTSPOTS === 'false') return undefined;
    return loadBinding()?.selectMobileAttentionHotspots;
}

export function getNativeResearchScreenVersionBuilder(): ReplayNativeBinding['buildResearchScreenVersions'] {
    if (process.env.RJ_NATIVE_RESEARCH_SCREEN_VERSIONS === 'false') return undefined;
    return loadBinding()?.buildResearchScreenVersions;
}

export function scoreNativeMobileAttentionGrid(input: NativeAttentionGridInput): Promise<NativeAttentionGridState> | undefined {
    return loadBinding()?.scoreMobileAttentionGrid?.(input);
}

export function accumulateNativeWebAttention(
    signals: Float64Array,
    readCells: Float64Array,
    normalizer: number,
): Promise<WebAttentionSurface> | undefined {
    return loadBinding()?.accumulateWebAttention?.(signals, readCells, normalizer);
}

export function encodeNativeSessionCsv(packed: Buffer, columns: number, rows: number): Promise<Buffer | null> | undefined {
    return loadBinding()?.encodeSessionCsv?.(packed, columns, rows);
}

export const RESEARCH_IDENTIFIER_BATCH_LIMIT = 4096;

export async function hashNativeResearchIdentifiers(secret: Buffer, messages: string[]): Promise<string[] | undefined> {
    if (messages.length < 64 || messages.length > RESEARCH_IDENTIFIER_BATCH_LIMIT || process.env.RJ_NATIVE_RESEARCH_IDENTIFIERS === 'false') return undefined;
    const bytes = await loadBinding()?.hashResearchIdentifiers?.(secret, messages);
    const hexLength = 20;
    if (bytes?.length !== messages.length * (hexLength / 2)) return undefined;
    const hex = bytes.toString('hex');
    return messages.map((_, index) => hex.slice(index * hexLength, (index + 1) * hexLength));
}

export type ResearchArchiveInput = Buffer | Buffer[];
export type ResearchZipEntry = { name: string; buffer: ResearchArchiveInput };

function researchArchiveBytes(input: ResearchArchiveInput): number {
    return Array.isArray(input) ? input.reduce((sum, chunk) => sum + chunk.length, 0) : input.length;
}

function canBuildNativeResearchZip(files: ResearchZipEntry[], maxBytes: number): boolean {
    if (process.env.RJ_NATIVE_RESEARCH_ZIP === 'false' || files.length > 16_384) return false;
    const bytes = files.reduce((sum, file) => sum + researchArchiveBytes(file.buffer), 0);
    if (bytes < 128 * 1024 || bytes > maxBytes) return false;
    return !files.some(({ name }) => name.includes('\\') || name.startsWith('/') || name.split('/').includes('..'));
}

function researchZipChunks({ name, buffer }: ResearchZipEntry): { name: string; chunks: Buffer[] } {
    return { name, chunks: Array.isArray(buffer) ? buffer : [buffer] };
}

export function buildNativeResearchZip(
    files: ResearchZipEntry[],
    store: boolean,
): Promise<Buffer> | undefined {
    if (!canBuildNativeResearchZip(files, NATIVE_ARTIFACT_OUTPUT_LIMIT)) return undefined;
    const addon = loadBinding();
    if (files.every((file): file is { name: string; buffer: Buffer } => Buffer.isBuffer(file.buffer))) {
        return addon?.buildResearchZip?.(files, store);
    }
    return addon?.buildChunkedResearchZip?.(files.map(researchZipChunks), store);
}

export function buildNativeResearchArchives(
    files: ResearchZipEntry[],
    gzipNames: string[],
): Promise<{ zip: Buffer; gzips: Buffer[] }> | undefined {
    // Large exports have lower peak memory when the chunked writers run separately.
    if (process.env.RJ_NATIVE_RESEARCH_GZIP === 'false'
        || !canBuildNativeResearchZip(files, 16 * 1024 * 1024)) return undefined;
    return loadBinding()?.buildResearchArchives?.(files.map(researchZipChunks), gzipNames);
}

export function compressNativeResearchGzip(input: ResearchArchiveInput): Promise<Buffer> | undefined {
    if (researchArchiveBytes(input) < 128 * 1024 || process.env.RJ_NATIVE_RESEARCH_GZIP === 'false') return undefined;
    const addon = loadBinding();
    return Array.isArray(input) ? addon?.compressResearchGzipChunks?.(input) : addon?.compressResearchGzip?.(input);
}

export function sampleNativeResearchFeatureGrid(
    pixels: Uint8Array,
    width: number,
    height: number,
    columns: number,
    rows: number,
): Promise<Buffer> | undefined {
    if (pixels.length < 300 * 1024 || process.env.RJ_NATIVE_RESEARCH_GRID === 'false') return undefined;
    const buffer = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    return loadBinding()?.sampleResearchFeatureGrid?.(buffer, width, height, columns, rows);
}

export function decodeNativeResearchJpegFeatureGrid(
    input: Buffer,
    width: number,
    height: number,
    columns: number,
    rows: number,
): Promise<Buffer | null> | undefined {
    const pixels = width * height;
    if (pixels < 100 * 1024 || pixels > 8_000_000
        || process.env.RJ_NATIVE_RESEARCH_GRID === 'false'
        || process.env.RJ_NATIVE_RESEARCH_JPEG === 'false') return undefined;
    return loadBinding()?.decodeResearchJpegFeatureGrid?.(input, width, height, columns, rows);
}
