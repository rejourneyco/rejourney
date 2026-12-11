import { decodeArtifactBytes } from '../services/nativeArtifactProcessing.js';

export type GzipMagicMinimumBytes = 2 | 3;

export function isMaybeGzippedJson(
    data: Buffer,
    s3ObjectKey?: string | null,
    gzipMagicMinimumBytes: GzipMagicMinimumBytes = 2,
): boolean {
    return (
        data.length >= gzipMagicMinimumBytes
        && data[0] === 0x1f
        && data[1] === 0x8b
    ) || Boolean(s3ObjectKey?.endsWith('.gz'));
}

/**
 * Parse artifact JSON without blocking the event loop while inflating gzip data.
 * If a `.gz` object actually contains raw JSON, retain the historical raw-JSON fallback.
 */
export async function parseMaybeGzippedJson(
    data: Buffer,
    s3ObjectKey?: string | null,
    gzipMagicMinimumBytes: GzipMagicMinimumBytes = 2,
): Promise<any> {
    if (isMaybeGzippedJson(data, s3ObjectKey, gzipMagicMinimumBytes)) {
        try {
            const decoded = await decodeArtifactBytes(data);
            // Storage may have already decompressed a .gz artifact.
            if (decoded !== data) return JSON.parse(decoded.toString('utf8'));
        } catch {
            // Preserve the original raw JSON fallback, including its syntax errors.
        }
    }
    return JSON.parse(data.toString('utf8'));
}
