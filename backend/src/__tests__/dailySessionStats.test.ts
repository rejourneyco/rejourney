import { describe, expect, it } from 'vitest';
import { dailySessionStats } from '../services/dailySessionStats.js';
import { createPersonResolver, DailyPersonCount, type PersonIdentityRow } from '../services/personIdentity.js';
import type { DaySession } from '../services/dailySessions.js';

function session(id: string, overrides: Partial<DaySession> = {}): DaySession {
    return {
        id, status: 'ready', durationSeconds: null, deviceModel: null, platform: null,
        osVersion: null, geoCountry: null, appVersion: null, userDisplayId: null,
        deviceId: null, anonymousHash: null, anonymousDisplayId: null, identityScrubbedAt: null,
        interactionScore: null, uxScore: null, apiErrorCount: null, apiTotalCount: null,
        apiAvgResponseMs: null, errorCount: null, anrCount: null, crashCount: null, rageTapCount: null,
        deadTapCount: null, touchCount: null, scrollCount: null, gestureCount: null, inputCount: null,
        screensVisited: null, customEventNames: null, ...overrides,
    };
}

describe('single-pass session statistics', () => {
    it('matches the full-day person resolver for mixed identities in different row orders', () => {
        const rows: PersonIdentityRow[] = Array.from({ length: 6000 }, (_, i) => ({
            sessionId: i % 17 === 0 ? null : String(i),
            startedAt: (i * 271) % 127,
            deviceId: i % 5 ? ' d' + (i % 79) + ' ' : null,
            userDisplayId: i % 53 === 0 ? ' u' + (i % 37) : '  ',
            anonymousHash: i % 3 === 0 ? 'key' + (i % 317) : null,
            anonymousDisplayId: i % 2 ? 'u' + (i % 77) : null,
        }));
        rows.push(
            { deviceId: 'guest', anonymousHash: 'one' },
            { deviceId: 'guest', anonymousHash: 'two' },
            { deviceId: 'guest', anonymousHash: 'two' },
            { deviceId: 'guest', anonymousHash: 'three' },
            { deviceId: 'guest', anonymousHash: '  ' },
            { deviceId: 'temporary', anonymousHash: 'one' },
            { deviceId: 'temporary', userDisplayId: 'signed' },
            { deviceId: 'temporary', userDisplayId: 'another' },
            { anonymousDisplayId: ' one ' },
            {},
        );
        for (const order of [rows, [...rows].reverse(), [...rows].sort((a, b) => Number(a.startedAt ?? 0) - Number(b.startedAt ?? 0))]) {
            const resolve = createPersonResolver(order);
            const count = new DailyPersonCount();
            order.forEach(row => count.add(row));
            expect(count.finish()).toBe(new Set(order.map(resolve).filter(Boolean)).size);
        }
    });

    it('keeps exact percentiles, weighted API timings, breakdowns and totals', () => {
        const stats = dailySessionStats();
        stats.add(session('A', {
            durationSeconds: 30, interactionScore: 2.5, uxScore: 4,
            geoCountry: 'CA', appVersion: '1', deviceModel: 'Phone', platform: 'ios', osVersion: '12',
            apiTotalCount: 3, apiErrorCount: 2, apiAvgResponseMs: 20,
            screensVisited: ['Start', 'Start', 'Next', 'Start'], customEventNames: ['Open', 'Open'],
            touchCount: 2, inputCount: 4, scrollCount: 3, gestureCount: 1, errorCount: 8, anrCount: 1,
        }));
        stats.add(session('B', {
            durationSeconds: 10, interactionScore: 0.5, uxScore: -1,
            apiTotalCount: 1, apiAvgResponseMs: 100,
            customEventNames: ['__proto__', 'Open'], screensVisited: ['constructor'],
            touchCount: 5, crashCount: 3, rageTapCount: 4, deadTapCount: 5,
        }));
        stats.add(session('C', {
            durationSeconds: -1, interactionScore: 0, uxScore: 2, status: 'pending',
            apiTotalCount: 4, apiAvgResponseMs: 0, identityScrubbedAt: new Date(0),
        }));
        expect(stats.finish()).toEqual({
            computedUniqueUserCount: 2, identityScrubbedSessionCount: 1,
            metrics: {
                totalSessions: 3, completedSessions: 2, avgDurationSeconds: 20,
                avgInteractionScore: 1.5, avgUxScore: 3, avgApiErrorRate: 0.25, avgApiResponseMs: 40,
                p50Duration: 10, p90Duration: 30, p50InteractionScore: 0.5, p90InteractionScore: 2.5,
                totalErrors: 8, totalAnrs: 1, totalCrashes: 3, totalRageTaps: 4, totalDeadTaps: 5,
                totalTouches: 7, totalScrolls: 3, totalGestures: 1, totalInteractions: 15,
                deviceModelBreakdown: { Unknown: 2, Phone: 1 },
                appVersionBreakdown: { Unknown: 2, '1': 1 },
                osVersionBreakdown: { Unknown: 2, '12': 1 },
                platformBreakdown: { unknown: 2, ios: 1 }, geoCountryBreakdown: { CA: 1 },
                screenViewBreakdown: { Start: 3, Next: 1, constructor: 1 },
                screenTransitionBreakdown: { 'Start→Next': 1, 'Next→Start': 1 },
                entryScreenBreakdown: { Start: 1, constructor: 1 },
                exitScreenBreakdown: { Start: 1, constructor: 1 },
                customEventBreakdown: { ['__proto__']: 1, Open: 3 },
            },
        });
    });

    it('keeps unknown metrics null and returns zero for empty percentile inputs', () => {
        const stats = dailySessionStats();
        stats.add(session('missing'));
        expect(stats.finish().metrics).toMatchObject({
            avgDurationSeconds: null, avgInteractionScore: null, avgUxScore: null,
            p50Duration: 0, p90Duration: 0, p50InteractionScore: 0, p90InteractionScore: 0,
            avgApiErrorRate: null, avgApiResponseMs: null,
        });
    });
});
