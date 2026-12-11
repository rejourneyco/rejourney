import { gunzipSync, gzipSync } from 'zlib';
import { describe, expect, it } from 'vitest';
import {
    decodeHierarchyArtifactBuffer,
    isGzipBuffer,
    normalizeHierarchyArtifactBuffer,
} from '../services/hierarchyArtifactCompression.js';

describe('hierarchyArtifactCompression', () => {
    it('detects gzip magic bytes', () => {
        const gzipped = gzipSync(Buffer.from('{"ok":true}', 'utf8'));
        expect(isGzipBuffer(gzipped)).toBe(true);
        expect(isGzipBuffer(Buffer.from('{"ok":true}', 'utf8'))).toBe(false);
    });

    it('reuses a fetched gzip payload as decoded hierarchy JSON', async () => {
        const raw = Buffer.from('{"root":{"type":"View"}}', 'utf8');
        const gzipped = gzipSync(raw);

        await expect(decodeHierarchyArtifactBuffer('hierarchy/123.json.gz', gzipped)).resolves.toEqual(raw);
    });

    it('preserves bytes for non-gzip keys', async () => {
        const gzipped = gzipSync(Buffer.from('{"ok":true}', 'utf8'));

        await expect(decodeHierarchyArtifactBuffer('hierarchy/123.json', gzipped)).resolves.toBe(gzipped);
    });

    it('preserves corrupt gzip bytes for downstream JSON validation', async () => {
        const corrupt = Buffer.from([0x1f, 0x8b, 0x00, 0x01]);

        await expect(decodeHierarchyArtifactBuffer('hierarchy/123.json.gz', corrupt)).resolves.toBe(corrupt);
    });

    it('recompresses raw hierarchy JSON stored under a .json.gz key', async () => {
        const raw = Buffer.from('{"timestamp":1,"root":{"type":"View"}}', 'utf8');
        const result = await normalizeHierarchyArtifactBuffer('tenant/team/project/sessions/id/hierarchy/123.json.gz', raw);

        expect(result.repaired).toBe(true);
        expect(result.reason).toBe('recompressed_raw_json');
        expect(isGzipBuffer(result.normalizedBuffer)).toBe(true);
        expect(gunzipSync(result.normalizedBuffer).toString('utf8')).toBe(raw.toString('utf8'));
    });

    it('preserves the raw bytes when repairing a large hierarchy with legacy string escapes', async () => {
        const raw = Buffer.from(JSON.stringify({
            root: { type: 'View', children: Array(256).fill({ type: 'Label', text: 'é\ud800' }) },
        }));
        const repaired = await normalizeHierarchyArtifactBuffer('hierarchy/large.json.gz', raw);

        expect(repaired.reason).toBe('recompressed_raw_json');
        expect(gunzipSync(repaired.normalizedBuffer)).toEqual(raw);
    });

    it('keeps already-gzipped hierarchy payloads unchanged', async () => {
        const gzipped = gzipSync(Buffer.from('{"timestamp":2}', 'utf8'));
        const result = await normalizeHierarchyArtifactBuffer('tenant/team/project/sessions/id/hierarchy/124.json.gz', gzipped);

        expect(result.repaired).toBe(false);
        expect(result.reason).toBe('already_gzipped');
        expect(result.normalizedBuffer).toEqual(gzipped);
    });

    it('does not touch non-target keys', async () => {
        const raw = Buffer.from('{"timestamp":3}', 'utf8');
        const result = await normalizeHierarchyArtifactBuffer('tenant/team/project/sessions/id/hierarchy/125.json', raw);

        expect(result.repaired).toBe(false);
        expect(result.reason).toBe('not_target');
        expect(result.normalizedBuffer).toEqual(raw);
    });

    it('refuses to repair invalid raw payloads', async () => {
        const invalid = Buffer.from('not-json', 'utf8');
        const result = await normalizeHierarchyArtifactBuffer('tenant/team/project/sessions/id/hierarchy/126.json.gz', invalid);

        expect(result.repaired).toBe(false);
        expect(result.reason).toBe('invalid_raw_payload');
        expect(result.normalizedBuffer).toEqual(invalid);
    });
});
