import { describe, expect, it, vi } from 'vitest';
import { gunzipSync, gzipSync } from 'zlib';

vi.mock('drizzle-orm', () => ({
    and: vi.fn(),
    eq: vi.fn(),
}));

vi.mock('../db/client.js', () => ({
    db: {},
    recordingArtifacts: {},
    sessions: {},
}));

vi.mock('../db/redis.js', () => ({
    getRedis: vi.fn(() => ({
        del: vi.fn(),
        get: vi.fn(),
        setex: vi.fn(),
    })),
}));

vi.mock('../db/s3.js', () => ({
    downloadFromS3ForArtifact: vi.fn(),
    downloadRawFromS3ForArtifact: vi.fn(),
    decodeDownloadedArtifact: vi.fn(async (bytes: Buffer) => bytes),
    getSignedDownloadUrl: vi.fn(),
    getSignedDownloadUrlForProject: vi.fn(),
    uploadToS3ForArtifact: vi.fn(),
}));

vi.mock('../logger.js', () => ({
    logger: {
        debug: vi.fn(),
        error: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
    },
}));

import {
    extractFramesFromArchive,
    normalizeScreenshotArchiveClockFields,
    normalizeScreenshotArchiveClockFieldsInStorage,
} from '../services/screenshotFrames.js';

import { extractThumbnailAtTimestampFromArchive, extractThumbnailFromScreenshotArchive } from '../services/sessionThumbnail.js';
import { uploadToS3ForArtifact } from '../db/s3.js';
import { selectNativeScreenshotThumbnail } from '../services/nativeArtifactProcessing.js';

function tarHeader(name: string, size: number): Buffer {
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, 100, 'utf8');
    header.write('0000777\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header[156] = '0'.charCodeAt(0);

    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    return header;
}

function tarGzipFiles(files: Array<[string, Buffer]>, level?: number): Buffer {
    const parts = files.flatMap(([name, data]) => [
        tarHeader(name, data.length),
        data,
        Buffer.alloc((512 - data.length % 512) % 512),
    ]);
    return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]), { level });
}

function tarGzipFile(name: string, data: Buffer): Buffer {
    return tarGzipFiles([[name, data]]);
}

function androidBinaryGzipFrame(timestampOffsetMs: number, data: Buffer): Buffer {
    const header = Buffer.alloc(12);
    const high = Math.floor(timestampOffsetMs / 0x100000000);
    const low = timestampOffsetMs >>> 0;
    header.writeUInt32BE(high, 0);
    header.writeUInt32BE(low, 4);
    header.writeUInt32BE(data.length, 8);
    return gzipSync(Buffer.concat([header, data]));
}

describe('screenshot frame clock normalization', () => {
    const rawSessionStartMs = Date.UTC(2026, 5, 27, 12, 15, 14, 606);
    const normalizedSessionStartMs = Date.UTC(2026, 5, 12, 18, 0, 0, 0);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

    it('selects the first and nearest JPEG from a large unordered frame bundle', async () => {
        const first = Buffer.from([0xff, 0xd8, 0xff, 1]);
        const last = Buffer.from([0xff, 0xd8, 0xff, 2]);
        const filler = Buffer.alloc(1024 * 1024);
        jpeg.copy(filler);
        const frames: Array<[number, Buffer]> = [[30, last], [10, first], [80, filler]];
        const raw = frames.flatMap(([offset, data]) => {
            const header = Buffer.alloc(12);
            header.writeBigUInt64BE(BigInt(offset));
            header.writeUInt32BE(data.length, 8);
            return [header, data];
        });
        const archive = gzipSync(Buffer.concat(raw), { level: 0 });

        await expect(extractThumbnailFromScreenshotArchive(archive, {}, rawSessionStartMs)).resolves.toEqual(first);
        await expect(extractThumbnailAtTimestampFromArchive(archive, rawSessionStartMs + 20, {}, rawSessionStartMs)).resolves.toEqual(first);
        await expect(extractThumbnailAtTimestampFromArchive(archive, rawSessionStartMs + 29, {}, rawSessionStartMs)).resolves.toEqual(last);
    });

    it('streams legacy TAR covers and nearest frames with normalized clocks and stable ties', async () => {
        const first = Buffer.from([0xff, 0xd8, 0xff, 1]);
        const last = Buffer.from([0xff, 0xd8, 0xff, 2]);
        const tie = Buffer.from([0xff, 0xd8, 0xff, 3]);
        const filler = Buffer.alloc(1024 * 1024);
        jpeg.copy(filler);
        const archive = tarGzipFiles([
            [`dir/${rawSessionStartMs}_1_${rawSessionStartMs + 300}.jpeg`, last],
            [`${rawSessionStartMs}_1_500.jpeg`, filler],
            [`${rawSessionStartMs}_1_100.jpg`, first],
            [`${rawSessionStartMs}_2_100.jpeg`, tie],
        ], 0);
        const target = normalizedSessionStartMs + 200;
        const oddName = tarGzipFiles([[`frame-${normalizedSessionStartMs}.jpeg`, filler]], 0);
        const corrupt = Buffer.from(archive);
        corrupt[corrupt.length - 8] ^= 0x80;

        const native = selectNativeScreenshotThumbnail(archive, normalizedSessionStartMs, target);
        if (native) {
            await expect(native).resolves.toEqual(first);
            await expect(selectNativeScreenshotThumbnail(oddName, normalizedSessionStartMs)).resolves.toBeNull();
            await expect(selectNativeScreenshotThumbnail(corrupt, normalizedSessionStartMs)).resolves.toBeNull();
        }
        const extract = () => Promise.all([
            extractThumbnailFromScreenshotArchive(archive, {}, normalizedSessionStartMs),
            extractThumbnailAtTimestampFromArchive(archive, target, {}, normalizedSessionStartMs),
            extractThumbnailAtTimestampFromArchive(archive, target + 65, {}, normalizedSessionStartMs),
            extractThumbnailFromScreenshotArchive(oddName, {}, normalizedSessionStartMs),
            extractThumbnailFromScreenshotArchive(corrupt, {}, normalizedSessionStartMs),
        ]);
        const expected = [first, first, last, filler, null];
        const expectSelectedFrames = async () => {
            const frames = await extract();
            for (const [index, reference] of expected.entries()) {
                if (reference === null) {
                    expect(frames[index]).toBeNull();
                } else {
                    expect(frames[index]?.equals(reference)).toBe(true);
                }
            }
        };
        await expectSelectedFrames();
        vi.stubEnv('RJ_NATIVE_REPLAY_ARCHIVE', 'false');
        try {
            await expectSelectedFrames();
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('maps legacy relative frame filenames onto the normalized session start', async () => {
        const archive = tarGzipFile(`${rawSessionStartMs}_1_500.jpeg`, jpeg);

        const frames = await extractFramesFromArchive(archive, normalizedSessionStartMs);

        expect(frames).toHaveLength(1);
        expect(frames[0].timestamp).toBe(normalizedSessionStartMs + 500);
    });

    it('maps legacy absolute frame filenames by the filename session epoch delta', async () => {
        const archive = tarGzipFile(`${rawSessionStartMs}_1_${rawSessionStartMs + 750}.jpeg`, jpeg);

        const frames = await extractFramesFromArchive(archive, normalizedSessionStartMs);

        expect(frames).toHaveLength(1);
        expect(frames[0].timestamp).toBe(normalizedSessionStartMs + 750);
    });

    it('rewrites legacy relative screenshot archive frame filenames in the stored object body', async () => {
        const archive = tarGzipFile(`${rawSessionStartMs}_1_500.jpeg`, jpeg);

        const normalized = normalizeScreenshotArchiveClockFields(archive, normalizedSessionStartMs, {
            s3Key: 'tenant/t/project/p/sessions/s/screenshots/segment.tar.gz',
        });
        const frames = await extractFramesFromArchive(normalized.data, normalizedSessionStartMs);

        expect(normalized.normalized).toBe(true);
        expect(normalized.normalizedFrameNameCount).toBe(1);
        expect(frames[0].filename).toBe(`${normalizedSessionStartMs}_1_500.jpeg`);
        expect(frames[0].timestamp).toBe(normalizedSessionStartMs + 500);
    });

    it('rewrites legacy absolute screenshot archive frame filenames in the stored object body', async () => {
        const archive = tarGzipFile(`${rawSessionStartMs}_1_${rawSessionStartMs + 750}.jpeg`, jpeg);

        const normalized = normalizeScreenshotArchiveClockFields(archive, normalizedSessionStartMs, {
            s3Key: 'tenant/t/project/p/sessions/s/screenshots/segment.tar.gz',
        });
        const frames = await extractFramesFromArchive(normalized.data, normalizedSessionStartMs);

        expect(normalized.normalized).toBe(true);
        expect(normalized.normalizedFrameNameCount).toBe(1);
        expect(frames[0].filename).toBe(`${normalizedSessionStartMs}_1_${normalizedSessionStartMs + 750}.jpeg`);
        expect(frames[0].timestamp).toBe(normalizedSessionStartMs + 750);
    });

    it('reuses frames when verifying a normalized legacy archive from storage', async () => {
        const frame = Buffer.concat([jpeg, Buffer.alloc(512 * 1024)]);
        const archive = tarGzipFile(`réplay_${rawSessionStartMs}_1_500.jpeg`, frame);
        vi.mocked(uploadToS3ForArtifact).mockResolvedValueOnce({ success: true, endpointId: 'endpoint' });
        const normalized = await normalizeScreenshotArchiveClockFieldsInStorage({
            data: archive,
            projectId: 'project',
            s3Key: 'screenshots/segment.tar.gz',
            session: { startedAt: new Date(normalizedSessionStartMs) },
        });
        expect(normalized.normalized).toBe(true);
        const extracted = await extractFramesFromArchive(normalized.data, normalizedSessionStartMs);
        expect(normalized.frames).toHaveLength(1);
        expect(extracted).toHaveLength(1);
        const [{ data: extractedBytes, ...extractedFrame }] = extracted;
        const [{ data: verifiedBytes, ...verifiedFrame }] = normalized.frames!;
        expect(verifiedFrame).toEqual(extractedFrame);
        expect(verifiedBytes.equals(extractedBytes)).toBe(true);
        expect(verifiedBytes.equals(frame)).toBe(true);
        const buffered = normalizeScreenshotArchiveClockFields(archive, normalizedSessionStartMs);
        expect(gunzipSync(normalized.data).equals(gunzipSync(buffered.data))).toBe(true);
    });

    it('matches fallback output for concatenated binaries with frames out of order', async () => {
        const archive = Buffer.concat([androidBinaryGzipFrame(500, jpeg), androidBinaryGzipFrame(200, jpeg)]);
        const actual = await extractFramesFromArchive(archive, normalizedSessionStartMs);
        vi.stubEnv('RJ_NATIVE_REPLAY_ARCHIVE', 'false');
        try {
            expect(actual).toEqual(await extractFramesFromArchive(archive, normalizedSessionStartMs));
            expect(actual.map(({ timestamp, index }) => [timestamp, index])).toEqual([
                [normalizedSessionStartMs + 200, 0],
                [normalizedSessionStartMs + 500, 1],
            ]);
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('does not rewrite Android binary screenshot bundles because they already store offsets', () => {
        const archive = androidBinaryGzipFrame(500, jpeg);

        const normalized = normalizeScreenshotArchiveClockFields(archive, normalizedSessionStartMs, {
            s3Key: 'tenant/t/project/p/sessions/s/screenshots/segment.bin.gz',
        });

        expect(normalized.normalized).toBe(false);
        expect(normalized.data).toEqual(archive);
    });
});
