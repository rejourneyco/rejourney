import { describe, expect, it, vi } from 'vitest';

import * as nativeArtifacts from '../services/nativeArtifactProcessing.js';
import { buildMobileAttentionHeatmap, type MobileHierarchySnapshot } from '../utils/mobileAttentionHeatmap.js';

const hierarchy = (
    timestamp: number,
    children: Array<Record<string, unknown>>,
    screenName = 'Home',
): MobileHierarchySnapshot => ({
    timestamp,
    screenName,
    screen: { width: 393, height: 852, scale: 3 },
    rootElement: {
        type: 'UIWindow',
        frame: { x: 0, y: 0, w: 393, h: 852 },
        children,
    },
});

const textNode = (x: number, y: number, w: number, h: number, textLength: number) => ({
    type: 'UILabel',
    frame: { x, y, w, h },
    textLength,
});

const buttonNode = (x: number, y: number, w: number, h: number, textLength = 12) => ({
    type: 'UIButton',
    frame: { x, y, w, h },
    textLength,
    interactive: true,
});

const imageNode = (x: number, y: number, w: number, h: number, type = 'UIImageView') => ({
    type,
    frame: { x, y, w, h },
    hasImage: true,
});

const containerNode = (
    x: number,
    y: number,
    w: number,
    h: number,
    type: string,
    children: Array<Record<string, unknown>> = [],
    extra: Record<string, unknown> = {},
) => ({
    type,
    frame: { x, y, w, h },
    children,
    ...extra,
});

describe('mobileAttentionHeatmap', () => {
    it('matches JavaScript rasterization across overlapping, clipped, and masked mobile regions', async () => {
        const time = 10_000;
        const content = containerNode(22, 90, 340, 570, 'Content', [
            buttonNode(-12, 0, 128, 58),
            imageNode(25, 105, 245, 150),
            textNode(5, 232, 300, 90, 240),
            containerNode(12, 300, 257, 240, 'UIInput', [], { masked: true, focused: true }),
            textNode(265, 507, 180, 100, 16),
        ]);
        const inputs = [{
            platform: 'ios',
            events: [
                { type: 'touch', timestamp: time + 733, screenName: 'Home', x: 122, y: 163 },
                { type: 'scroll', timestamp: time + 2533, screenName: 'Home' },
            ],
            hierarchySnapshots: [
                hierarchy(time, [content, imageNode(300, 20, 120, 70)]),
                hierarchy(time + 2400, [content, buttonNode(12, 650, 390, 182)]),
            ],
            screenshotTimestamps: Array.from({ length: 16 }, (_, index) => time + index * 400),
        }];
        const rasterize = nativeArtifacts.rasterizeNativeMobileAttentionAreas;
        const raster = vi.spyOn(nativeArtifacts, 'rasterizeNativeMobileAttentionAreas');
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            vi.stubEnv('RJ_NATIVE_MOBILE_ATTENTION_RASTER', 'false');
            const reference = await buildMobileAttentionHeatmap(inputs, {}, null, 'Home');
            expect(raster).not.toHaveBeenCalled();
            expect(reference.hotspots.length).toBeGreaterThan(0);

            vi.stubEnv('RJ_NATIVE_MOBILE_ATTENTION_RASTER', 'true');
            expect(await buildMobileAttentionHeatmap(inputs, {}, null, 'Home')).toEqual(reference);
            expect(raster).toHaveBeenCalled();
            for (const call of raster.mock.results) {
                if (call.value) expect((await call.value)?.normalized).toBe(true);
            }

            raster.mockImplementationOnce((areas, width, height) => rasterize(areas, width, height, false));
            expect(await buildMobileAttentionHeatmap(inputs, {}, null, 'Home')).toEqual(reference);

            raster.mockRejectedValueOnce(new Error('Rust raster unavailable'));
            expect(await buildMobileAttentionHeatmap(inputs, {}, null, 'Home')).toEqual(reference);
        } finally {
            raster.mockRestore();
            vi.unstubAllEnvs();
            vi.useRealTimers();
        }
    });

    it('preserves hotspots and dwell across Rust interval batches and hierarchy changes', async () => {
        const timestamp = 10_000;
        const changedAt = timestamp + 148 * 400;
        const inputs = [{
            platform: 'ios',
            events: [
                { type: 'touch', timestamp: timestamp + 1_337, screenName: 'Home', x: 150, y: 150 },
                { type: 'gesture', gestureType: 'scroll', timestamp: changedAt + 200, screenName: 'Home' },
                { type: 'touch', timestamp: changedAt + 1_337, screenName: 'Home', x: 230, y: 580 },
            ],
            hierarchySnapshots: [
                hierarchy(timestamp, [buttonNode(20, 100, 350, 240), textNode(20, 520, 325, 140, 30)]),
                hierarchy(changedAt, [imageNode(20, 100, 350, 240), buttonNode(20, 520, 325, 140)]),
            ],
            screenshotTimestamps: Array.from({ length: 158 }, (_, index) => timestamp + index * 400),
        }];
        const score = vi.spyOn(nativeArtifacts, 'scoreNativeMobileAttentionGrid');
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            vi.stubEnv('RJ_NATIVE_ATTENTION_GRID', 'false');
            const reference = await buildMobileAttentionHeatmap(inputs, {}, null, 'Home');
            expect(score).not.toHaveBeenCalled();

            vi.stubEnv('RJ_NATIVE_ATTENTION_GRID', 'true');
            const result = await buildMobileAttentionHeatmap(inputs, {}, null, 'Home');
            expect(score).toHaveBeenCalledTimes(3);
            for (const call of score.mock.results) {
                if (call.value) expect(await call.value).toBeDefined();
            }
            expect(result.hotspots.length).toBeGreaterThan(0);
            expect(result).toEqual(reference);

            score.mockRejectedValueOnce(new Error('Rust scorer unavailable'));
            expect(await buildMobileAttentionHeatmap(inputs, {}, null, 'Home')).toEqual(reference);
        } finally {
            score.mockRestore();
            vi.unstubAllEnvs();
            vi.useRealTimers();
        }
    });

    it('preserves hotspot coordinates, ordering, intensities and dwell with native selection', async () => {
        const start = 10_000;
        const input = [{
            platform: 'android',
            hierarchySnapshots: [
                hierarchy(start + 800, [
                    imageNode(0, 0, 393, 852, 'ImageView'),
                    buttonNode(22, 530, 220, 230),
                ]),
                hierarchy(start + 2400, [
                    textNode(40, 40, 330, 700, 70),
                    { ...imageNode(40, 20, 150, 270), masked: true },
                ]),
            ],
            events: [
                { type: 'touch', timestamp: start, screenName: 'Home', x: 80, y: 600 },
                { type: 'rage_tap', timestamp: start + 1840, screenName: 'Home', x: 140, y: 600 },
            ],
            screenshotTimestamps: Array.from({ length: 10 }, (_, index) => start + index * 500),
        }];
        const binding = nativeArtifacts.getNativeMobileAttentionHotspotSelection();
        const getter = vi.spyOn(nativeArtifacts, 'getNativeMobileAttentionHotspotSelection').mockReturnValue(undefined);
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            const expected = await buildMobileAttentionHeatmap(input, {}, null, 'Home');
            expect(expected.hotspots.length).toBeGreaterThan(720);
            expect(expected.hotspots.length).toBeLessThanOrEqual(1200);
            if (binding) {
                const select = vi.fn(binding);
                getter.mockReturnValue(select);
                expect(await buildMobileAttentionHeatmap(input, {}, null, 'Home')).toEqual(expected);
                expect(select).toHaveBeenCalledOnce();
                expect(select.mock.results[0].value).toHaveLength(expected.hotspots.length * 2);
            }
            getter.mockReturnValue(() => { throw new Error('native hotspot selection unavailable'); });
            expect(await buildMobileAttentionHeatmap(input, {}, null, 'Home')).toEqual(expected);
        } finally {
            vi.useRealTimers();
            getter.mockRestore();
        }
    });

    it('preserves the visible result when Rust scores dense touch windows', async () => {
        const timestamp = 10_000;
        const events = Array.from({ length: 18 }, (_, index) => ({
            type: 'touch',
            timestamp: timestamp + index * 280,
            screenName: 'Home',
            touches: Array.from({ length: 8 }, (_, tap) => ({
                x: 20 + (index * 23 + tap * 11) % 350,
                y: 50 + (index * 137 + tap * 17) % 750,
            })),
        }));
        const inputs = [{
            events,
            hierarchySnapshots: [hierarchy(timestamp, [
                buttonNode(16, 100, 361, 350),
                textNode(20, 482, 350, 130, 60),
            ])],
        }];
        const now = new Date();
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(now);
        try {
            vi.stubEnv('RJ_NATIVE_ATTENTION_GRID', 'false');
            vi.stubEnv('RJ_NATIVE_ATTENTION_TOUCH', 'false');
            const reference = await buildMobileAttentionHeatmap(inputs, {}, null, 'Home');
            vi.stubEnv('RJ_NATIVE_ATTENTION_TOUCH', 'true');
            const scored = await buildMobileAttentionHeatmap(inputs, {}, null, 'Home');
            expect(scored.hotspots.length).toBeGreaterThan(0);
            expect(scored).toEqual(reference);
        } finally {
            vi.unstubAllEnvs();
            vi.useRealTimers();
        }
    });

    it('turns a pause on visible hierarchy content into attention hotspots without taps', async () => {
        const result = await buildMobileAttentionHeatmap([
            {
                platform: 'ios',
                events: [],
                hierarchySnapshots: [
                    hierarchy(1_000, [
                        textNode(28, 84, 320, 42, 28),
                    ]),
                ],
                screenshotTimestamps: [1_700, 2_400],
                durationMs: 2_000,
            },
        ], {}, null, 'Home');

        expect(result.modelVersion).toBe('mobile-attention-v1');
        expect(result.sampledSessions).toBe(1);
        expect(result.hotspots.length).toBeGreaterThan(0);
        expect(result.hotspots[0]?.kind).toBe('attention');
        expect(result.hotspots[0]?.y).toBeLessThan(0.35);
        expect(result.hotspots.length).toBeGreaterThan(100);
        expect(Math.max(...result.hotspots.map((hotspot) => hotspot.y))).toBeGreaterThan(0.80);
        expect(result.dwellByDepth.some((value) => value > 0)).toBe(true);
        expect(result.signalsUsed).toContain('hierarchy');
        expect(result.signalsUsed).toContain('screenshots');
    });

    it('uses touch lookahead to lift the likely pre-tap target', async () => {
        const result = await buildMobileAttentionHeatmap([
            {
                platform: 'ios',
                events: [
                    {
                        type: 'touch',
                        gestureType: 'tap',
                        timestamp: 1_337,
                        screenName: 'Home',
                        x: 196,
                        y: 720,
                        touches: [{ x: 196, y: 720, timestamp: 1_337 }],
                    },
                ],
                hierarchySnapshots: [
                    hierarchy(500, [
                        buttonNode(60, 100, 270, 56),
                        buttonNode(60, 692, 270, 56),
                    ]),
                ],
                screenshotTimestamps: [1_500],
            },
        ], {}, null, 'Home');

        expect(result.hotspots[0]?.y).toBeGreaterThan(0.70);
        expect(result.hotspots[0]?.kind).toMatch(/attention|touch/);
    });

    it('lifts search bars as semantic attention targets before taps happen', async () => {
        const result = await buildMobileAttentionHeatmap([
            {
                platform: 'ios',
                events: [],
                hierarchySnapshots: [
                    hierarchy(1_000, [
                        textNode(28, 72, 320, 46, 9),
                        containerNode(20, 128, 353, 48, 'UISearchBar', [], { placeholder: 'Search countries' }),
                        textNode(28, 220, 320, 48, 90),
                    ], 'Countries'),
                ],
                screenshotTimestamps: [1_600, 2_200],
            },
        ], {}, null, 'Countries');

        expect(result.hotspots[0]?.y).toBeGreaterThan(0.12);
        expect(result.hotspots[0]?.y).toBeLessThan(0.28);
    });

    it('keeps bottom app bars and selected tabs visible in the attention field', async () => {
        const result = await buildMobileAttentionHeatmap([
            {
                platform: 'ios',
                events: [],
                hierarchySnapshots: [
                    hierarchy(1_000, [
                        textNode(28, 96, 320, 48, 32),
                        textNode(28, 232, 320, 72, 80),
                        containerNode(24, 752, 345, 72, 'UITabBar', [
                            buttonNode(42, 8, 72, 52, 9),
                            buttonNode(136, 8, 72, 52, 3),
                            buttonNode(230, 8, 72, 52, 5),
                        ], { label: 'Bottom navigation selected tab' }),
                    ]),
                ],
                screenshotTimestamps: [1_700, 2_400],
            },
        ], {}, null, 'Home');

        expect(result.hotspots.slice(0, 40).some((hotspot) => hotspot.y > 0.84 && hotspot.intensity > 0.55)).toBe(true);
    });

    it('treats image and video regions as strong visual attention candidates', async () => {
        const result = await buildMobileAttentionHeatmap([
            {
                platform: 'ios',
                events: [],
                hierarchySnapshots: [
                    hierarchy(1_000, [
                        containerNode(24, 88, 345, 80, 'UIView'),
                        imageNode(32, 220, 329, 210, 'AVPlayerView'),
                        textNode(28, 482, 320, 52, 26),
                    ]),
                ],
                screenshotTimestamps: [1_700, 2_400],
            },
        ], {}, null, 'Home');

        expect(result.hotspots[0]?.y).toBeGreaterThan(0.22);
        expect(result.hotspots[0]?.y).toBeLessThan(0.54);
    });

    it('suppresses dwell credited during fast scroll gestures', async () => {
        const stable = await buildMobileAttentionHeatmap([
            {
                platform: 'ios',
                events: [],
                hierarchySnapshots: [
                    hierarchy(1_000, [textNode(28, 160, 320, 80, 80)]),
                ],
                screenshotTimestamps: [1_300, 1_600],
            },
        ], {}, null, 'Home');
        const fastScroll = await buildMobileAttentionHeatmap([
            {
                platform: 'ios',
                events: [
                    {
                        type: 'gesture',
                        gestureType: 'scroll',
                        timestamp: 1_000,
                        screenName: 'Home',
                    },
                ],
                hierarchySnapshots: [
                    hierarchy(1_000, [textNode(28, 160, 320, 80, 80)]),
                ],
                screenshotTimestamps: [1_300, 1_600],
            },
        ], {}, null, 'Home');

        const stableDwell = stable.dwellByDepth.reduce((sum, dwell) => sum + dwell, 0);
        const fastScrollDwell = fastScroll.dwellByDepth.reduce((sum, dwell) => sum + dwell, 0);
        expect(fastScrollDwell).toBeLessThan(stableDwell);
    });

    it('does not credit attention while the app is backgrounded', async () => {
        const result = await buildMobileAttentionHeatmap([
            {
                platform: 'ios',
                events: [
                    { type: 'app_state', state: 'background', timestamp: 500, screenName: 'Home' },
                ],
                hierarchySnapshots: [
                    hierarchy(500, [textNode(28, 120, 320, 80, 70)]),
                ],
                screenshotTimestamps: [2_000],
            },
        ], {}, null, 'Home');

        expect(result.hotspots).toEqual([]);
        expect(result.dwellByDepth.every((value) => value === 0)).toBe(true);
    });

    it('falls back to normalized touch priors when replay signals are unavailable', async () => {
        const result = await buildMobileAttentionHeatmap([], {
            viewportWidth: 393,
            viewportHeight: 852,
        }, {
            touchBuckets: { '0.50,0.82': 10 },
            rageTapBuckets: { '0.52,0.82': 5 },
            totalTouches: 10,
            totalRageTaps: 5,
        }, 'Home');

        expect(result.hotspots.length).toBeGreaterThan(0);
        expect(result.hotspots[0]?.y).toBeGreaterThan(0.75);
        expect(result.hotspots.some((hotspot) => hotspot.kind === 'rage')).toBe(true);
        expect(result.confidence).toBe('low');
    });

    it('derives average session duration from replay sampling timestamps when stored duration is unavailable', async () => {
        const result = await buildMobileAttentionHeatmap([
            {
                platform: 'ios',
                events: [],
                hierarchySnapshots: [
                    hierarchy(1_000, [textNode(28, 160, 320, 80, 80)]),
                ],
                screenshotTimestamps: [1_400, 2_900],
            },
        ], {}, null, 'Home');

        expect(result.avgSessionDurationMs).toBe(1_900);
        expect(result.dwellByDepth.reduce((sum, value) => sum + value, 0)).toBeGreaterThan(0);
    });
});
