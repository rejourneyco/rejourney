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

type ReplayNativeBinding = {
    extractScreenshotArchive(input: Buffer, maxOutputBytes: number): Promise<NativeScreenshotArchive>;
};

let binding: ReplayNativeBinding | null | undefined;

export function extractNativeScreenshotArchive(
    input: Buffer,
    maxOutputBytes: number,
): Promise<NativeScreenshotArchive> | undefined {
    if (process.env.RJ_NATIVE_REPLAY_ARCHIVE === 'false') return undefined;
    if (binding === undefined) {
        try {
            binding = createRequire(import.meta.url)('../../native/replay_archive.node') as ReplayNativeBinding;
            logger.info('Rust screenshot archive decoder loaded');
        } catch (err) {
            binding = null;
            if (process.env.NODE_ENV === 'production') {
                logger.warn({ err }, 'Rust screenshot archive decoder unavailable');
            }
        }
    }
    return binding?.extractScreenshotArchive(input, maxOutputBytes);
}
