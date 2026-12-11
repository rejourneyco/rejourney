import { describe, expect, it, vi } from 'vitest';
import { gzipSync } from 'zlib';

import {
    buildWebAttentionHeatmap,
    buildWebAttentionHeatmapAsync,
    dimensionsFromRrwebEnvelope,
    extractRrwebAttentionEvents,
    extractRrwebEventsFromArtifact,
} from '../utils/webAttentionHeatmap.js';
import * as nativeArtifacts from '../services/nativeArtifactProcessing.js';

const meta = (timestamp: number, width = 1440, height = 900, href = 'https://example.test/pricing') => ({
    type: 4,
    timestamp,
    data: { width, height, href },
});

const incremental = (timestamp: number, data: Record<string, unknown>) => ({
    type: 3,
    timestamp,
    data,
});

describe('webAttentionHeatmap', () => {
    it('converts cursor positions plus scroll into full-document coordinates', () => {
        const result = buildWebAttentionHeatmap([{
            events: [
                meta(1_000),
                incremental(1_200, { source: 3, id: 1, x: 0, y: 1800 }),
                incremental(1_400, { source: 1, positions: [{ x: 720, y: 300, id: 2, timeOffset: 0 }] }),
                incremental(4_400, { source: 1, positions: [{ x: 720, y: 320, id: 2, timeOffset: 0 }] }),
            ],
            dimensions: {
                pageWidth: 1440,
                pageHeight: 3600,
                viewportWidth: 1440,
                viewportHeight: 900,
            },
        }]);

        const strongest = result.hotspots[0];
        expect(result.pageHeight).toBe(3600);
        expect(strongest?.x).toBeGreaterThan(0.45);
        expect(strongest?.x).toBeLessThan(0.55);
        expect(strongest?.y).toBeGreaterThan(0.56);
        expect(strongest?.y).toBeLessThan(0.66);
    });

    it('preserves long landing page dimensions instead of capping to the first viewport', () => {
        const result = buildWebAttentionHeatmap([{
            events: [
                meta(1_000),
                incremental(1_200, { source: 3, id: 1, x: 0, y: 3200 }),
                incremental(1_400, { source: 1, positions: [{ x: 500, y: 700, id: 2, timeOffset: 0 }] }),
            ],
            dimensions: {
                pageWidth: 1440,
                pageHeight: 5200,
                viewportWidth: 1440,
                viewportHeight: 900,
            },
        }]);

        expect(result.pageWidth).toBe(1440);
        expect(result.pageHeight).toBe(5200);
        expect(result.viewportHeight).toBe(900);
    });

    it('weights click interactions above passive dwell points', () => {
        const result = buildWebAttentionHeatmap([{
            events: [
                meta(1_000, 1000, 800),
                incremental(1_100, { source: 1, positions: [{ x: 100, y: 100, id: 2, timeOffset: 0 }] }),
                incremental(1_200, { source: 2, type: 2, id: 3, x: 800, y: 600 }),
            ],
            dimensions: {
                pageWidth: 1000,
                pageHeight: 800,
                viewportWidth: 1000,
                viewportHeight: 800,
            },
        }]);

        const strongest = result.hotspots[0];
        expect(strongest?.kind).toBe('touch');
        expect(strongest?.x).toBeGreaterThan(0.7);
        expect(strongest?.y).toBeGreaterThan(0.65);
    });

    it('returns an empty low-confidence result for empty rrweb sessions', () => {
        const result = buildWebAttentionHeatmap([{ events: [] }], {
            pageWidth: 1440,
            pageHeight: 4200,
            viewportWidth: 1440,
            viewportHeight: 900,
        });

        expect(result.hotspots).toEqual([]);
        expect(result.sampledSessions).toBe(0);
        expect(result.avgSessionDurationMs).toBeNull();
        expect(result.eventCount).toBe(0);
        expect(result.confidence).toBe('low');
        expect(result.pageHeight).toBe(4200);
    });

    it('reports average sampled session duration for attention tooltips', () => {
        const result = buildWebAttentionHeatmap([
            {
                events: [
                    meta(1_000, 1000, 800),
                    incremental(3_000, { source: 3, id: 1, x: 0, y: 0 }),
                ],
                durationMs: 10_000,
                dimensions: { pageWidth: 1000, pageHeight: 800, viewportWidth: 1000, viewportHeight: 800 },
            },
            {
                events: [
                    meta(2_000, 1000, 800),
                    incremental(4_000, { source: 3, id: 1, x: 0, y: 0 }),
                ],
                durationMs: 20_000,
                dimensions: { pageWidth: 1000, pageHeight: 800, viewportWidth: 1000, viewportHeight: 800 },
            },
        ]);

        expect(result.sampledSessions).toBe(2);
        expect(result.avgSessionDurationMs).toBe(15_000);
    });

    it('uses the touch heatmap prior when rrweb is sparse or unavailable', () => {
        const result = buildWebAttentionHeatmap([], {
            pageWidth: 1200,
            pageHeight: 3000,
            viewportWidth: 1200,
            viewportHeight: 800,
        }, {
            touchBuckets: { '0.25,0.72': 18 },
            rageTapBuckets: {},
            totalTouches: 18,
            totalRageTaps: 0,
        }, '/pricing');

        const strongest = result.hotspots[0];
        expect(result.sampledSessions).toBe(0);
        expect(result.eventCount).toBe(0);
        expect(result.confidence).toBe('medium');
        expect(strongest?.kind).toBe('touch');
        expect(strongest?.x).toBeGreaterThan(0.2);
        expect(strongest?.x).toBeLessThan(0.3);
        expect(strongest?.y).toBeGreaterThan(0.68);
        expect(strongest?.y).toBeLessThan(0.76);
    });

    it('promotes rage tap buckets into high-intensity rage hotspots', () => {
        const result = buildWebAttentionHeatmap([], {
            pageWidth: 1200,
            pageHeight: 3000,
            viewportWidth: 1200,
            viewportHeight: 800,
        }, {
            touchBuckets: { '0.4,0.5': 8, '0.1,0.1': 12 },
            rageTapBuckets: { '0.4,0.5': 6 },
            totalTouches: 20,
            totalRageTaps: 6,
        }, '/pricing');

        const rage = result.hotspots.find((hotspot) => hotspot.kind === 'rage');
        expect(rage?.isRageTap).toBe(true);
        expect(rage?.x).toBeGreaterThan(0.36);
        expect(rage?.x).toBeLessThan(0.44);
        expect(rage?.y).toBeGreaterThan(0.46);
        expect(rage?.y).toBeLessThan(0.54);
    });

    it('route-scopes rrweb signals when href events identify the selected route', () => {
        const result = buildWebAttentionHeatmap([{
            events: [
                meta(1_000, 1000, 800, 'https://example.test/home'),
                incremental(1_200, { source: 1, positions: [{ x: 100, y: 120, id: 2, timeOffset: 0 }] }),
                incremental(5_200, { source: 1, positions: [{ x: 110, y: 130, id: 2, timeOffset: 0 }] }),
                meta(5_400, 1000, 800, 'https://example.test/pricing'),
                incremental(5_600, { source: 2, type: 2, id: 3, x: 820, y: 620 }),
            ],
            dimensions: {
                pageWidth: 1000,
                pageHeight: 800,
                viewportWidth: 1000,
                viewportHeight: 800,
            },
        }], {}, null, '/pricing');

        const strongest = result.hotspots[0];
        expect(strongest?.x).toBeGreaterThan(0.75);
        expect(strongest?.y).toBeGreaterThan(0.7);
    });

    it('credits a long fixation over a fast cursor sweep instead of flooding the trail', () => {
        const sweep = Array.from({ length: 12 }, (_, index) => ({
            x: 100 + index * 70,
            y: 120,
            id: 2,
            timeOffset: index * 4,
        }));
        const result = buildWebAttentionHeatmap([{
            events: [
                meta(1_000, 1440, 900),
                // Fast sweep across the page (tiny dwell between samples).
                incremental(1_050, { source: 1, positions: sweep }),
                // Cursor then rests at the bottom-right for ~3s.
                incremental(1_100, { source: 1, positions: [{ x: 1_100, y: 760, id: 2, timeOffset: 0 }] }),
                incremental(4_100, { source: 1, positions: [{ x: 1_100, y: 760, id: 2, timeOffset: 0 }] }),
            ],
            dimensions: { pageWidth: 1440, pageHeight: 900, viewportWidth: 1440, viewportHeight: 900 },
        }]);

        const strongest = result.hotspots[0];
        // The resting spot (~0.76, ~0.84) must dominate, not the mid-sweep path (~0.37, 0.13).
        expect(strongest?.x).toBeGreaterThan(0.7);
        expect(strongest?.y).toBeGreaterThan(0.75);
    });

    it('spreads passive dwell across a full-width read band rather than a center stripe', () => {
        const result = buildWebAttentionHeatmap([{
            events: [
                meta(1_000, 1440, 900),
                // No cursor activity at all — only the passage of time on screen.
                incremental(5_000, { source: 3, id: 1, x: 0, y: 0 }),
            ],
            dimensions: { pageWidth: 1440, pageHeight: 900, viewportWidth: 1440, viewportHeight: 900 },
        }]);

        const distinctColumns = new Set(result.hotspots.map((hotspot) => Math.round(hotspot.x * 10)));
        // A center stripe would collapse to one column; the read band should span several.
        expect(distinctColumns.size).toBeGreaterThanOrEqual(3);
        const centerHeavy = result.hotspots.filter((hotspot) => Math.abs(hotspot.x - 0.5) < 0.05);
        expect(centerHeavy.length).toBeLessThan(result.hotspots.length);
    });

    it('preserves web heatmap buckets, dwell and tie ordering when native scoring succeeds or rejects', async () => {
        const native = vi.spyOn(nativeArtifacts, 'accumulateNativeWebAttention');
        try {
            vi.stubEnv('RJ_NATIVE_WEB_ATTENTION_GRID', 'true');
            const events = [meta(1_000), ...Array.from({ length: 96 }, (_, index) => {
                const at = 1_400 + index * 400;
                if (index === 5) return meta(at, 900, 600, 'https://example.test/other');
                if (index === 10) return meta(at, 1450, 810);
                if (index % 7 === 0) return incremental(at, { source: 3, x: 16, y: index * 19 });
                if (index % 11 === 0) return incremental(at, { source: 2, type: 4, x: 900, y: 810 });
                return incremental(at, { source: 1, positions: [{ x: index * 7, y: 171 }] });
            })];
            const sessions = [{ events, dimensions: { pageWidth: 1550, pageHeight: 3300 } }];
            const prior = { touchBuckets: { '0.3:0.6': 5 }, rageTapBuckets: { '0.7,0.9': 3 } };
            const stable = (result: ReturnType<typeof buildWebAttentionHeatmap>) => ({ ...result, generatedAt: '' });
            const reference = stable(buildWebAttentionHeatmap(sessions, {}, prior, '/pricing'));
            expect(reference.hotspots.length).toBeGreaterThan(10);
            expect(stable(await buildWebAttentionHeatmapAsync(sessions, {}, prior, '/pricing'))).toEqual(reference);
            expect(native).toHaveBeenCalledOnce();
            if (native.mock.results[0]?.value) {
                await expect(native.mock.results[0].value).resolves.toMatchObject({
                    buckets: expect.any(Float64Array),
                    depth: expect.any(Float64Array),
                });
            }

            native.mockRejectedValueOnce(new Error('simulated native scoring failure'));
            expect(stable(await buildWebAttentionHeatmapAsync(sessions, {}, prior, '/pricing'))).toEqual(reference);
            expect(native).toHaveBeenCalledTimes(2);

            vi.stubEnv('RJ_NATIVE_WEB_ATTENTION_GRID', 'false');
            expect(stable(await buildWebAttentionHeatmapAsync(sessions, {}, prior, '/pricing'))).toEqual(reference);
            expect(native).toHaveBeenCalledTimes(2);
        } finally {
            native.mockRestore();
            vi.unstubAllEnvs();
        }
    });

    it('extracts gzipped rrweb envelopes', async () => {
        const artifact = gzipSync(JSON.stringify({
            format: 'rrweb',
            page: { width: 1440, height: 4200 },
            viewport: { width: 1440, height: 900 },
            events: [meta(1_000)],
        }));

        const extracted = await extractRrwebEventsFromArtifact(artifact, 'segment.rrweb.json.gz');
        expect(extracted.events).toHaveLength(1);
        expect(extracted.page?.height).toBe(4200);
        expect(extracted.viewport?.height).toBe(900);
    });

    it('builds the same heatmap from projected timestamps, route hints, and interactions', async ({ skip }) => {
        const dom = {
            childNodes: Array.from({ length: 1200 }, (_, id) => ({
                id, type: 3, textContent: 'Product description with recording-only content. '.repeat(3),
            })),
        };
        const artifact = Buffer.from(JSON.stringify({
            format: 'rrweb',
            page: { width: 1400, height: 2800 },
            viewport: { width: 1400, height: 900 },
            events: [
                meta(1000, 1400, 900, 'https://example.test/home'),
                { type: 2, timestamp: 1300, data: { node: dom, payload: { route: '/pricing' } } },
                incremental(1600, { source: '3', x: null, y: '400' }),
                incremental(2000, { source: 1, positions: [{ x: 200, y: 300 }, { x: 400, y: 450 }] }),
                incremental(2500, { source: 2, type: 4, x: 200, y: 350 }),
                incremental(3000, { source: 0, adds: [{ parentId: 7, node: dom.childNodes[0] }] }),
                incremental(4000, { source: 6, positions: [{ x: 20, y: 30 }, { x: '430', y: null }, { x: 'invalid', y: 80 }] }),
                { type: 5, timestamp: '4500', route: '/home', data: null },
            ],
        }));
        const projection = nativeArtifacts.projectNativeWebAttention(artifact);
        if (!projection) return skip();
        expect(await projection).not.toContain('Product description');

        const full = await extractRrwebEventsFromArtifact(artifact);
        const projected = await extractRrwebAttentionEvents(gzipSync(artifact));
        expect(projected.events).toHaveLength(full.events.length);
        expect(projected.events[1].data.node).toBeUndefined();
        expect(projected.events[3].data.positions).toEqual([{ x: 400, y: 450 }]);
        expect(projected.events[6].data.positions).toEqual(full.events[6].data.positions);
        const heatmap = ({ events, page, viewport }: typeof full) => ({
            ...buildWebAttentionHeatmap([{ events, dimensions: dimensionsFromRrwebEnvelope(page, viewport) }], {}, null, '/pricing'),
            generatedAt: '',
        });
        expect(heatmap(projected)).toEqual(heatmap(full));

        const legacy = Buffer.from(JSON.stringify([...full.events, { type: 5, data: ['legacy'] }]));
        await expect(nativeArtifacts.projectNativeWebAttention(legacy)).resolves.toBeNull();
        await expect(extractRrwebAttentionEvents(legacy)).resolves.toEqual(await extractRrwebEventsFromArtifact(legacy));
    });
});
