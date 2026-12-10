import { createRequire } from 'node:module';
import { logger } from '../logger.js';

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

export type InspectedJsonArtifact = {
    inflated?: Buffer;
    mayHaveFutureTimestamp: boolean;
    rrwebEventCount?: number;
};

type ReplayNativeBinding = {
    extractScreenshotArchive(input: Buffer, maxOutputBytes: number): Promise<NativeScreenshotArchive>;
    inspectIngestJsonArtifact?: (
        input: Buffer,
        maxOutputBytes: number,
        futureTimestampThreshold: number,
        verifyRrweb: boolean,
    ) => Promise<InspectedJsonArtifact>;
};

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
    verifyRrweb = false,
): Promise<InspectedJsonArtifact> | undefined {
    if (process.env.RJ_NATIVE_EVENT_CLOCK_SCAN === 'false') return undefined;
    return loadBinding()?.inspectIngestJsonArtifact?.(input, maxOutputBytes, futureTimestampThreshold, verifyRrweb);
}
