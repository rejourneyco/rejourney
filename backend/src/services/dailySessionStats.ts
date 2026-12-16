import { DailyPersonCount } from './personIdentity.js';
import type { DaySession } from './dailySessions.js';

function counts(): Record<string, number> {
    return Object.create(null);
}

function increment(target: Record<string, number>, name: string): void {
    target[name] = (target[name] ?? 0) + 1;
}

function percentiles(values: number[]): [number, number] {
    if (!values.length) return [0, 0];
    values.sort((a, b) => a - b);
    return [values[Math.ceil(values.length * 0.5) - 1], values[Math.ceil(values.length * 0.9) - 1]];
}

/** Keep exact percentiles and distinct counts while letting each session's
 * screen list, custom events and metrics go as soon as it has been counted. */
export function dailySessionStats() {
    const people = new DailyPersonCount();
    const durations: number[] = [];
    const scores: number[] = [];
    const breakdowns = {
        deviceModelBreakdown: counts(), osVersionBreakdown: counts(),
        platformBreakdown: counts(), appVersionBreakdown: counts(),
        geoCountryBreakdown: counts(), customEventBreakdown: counts(),
        screenViewBreakdown: counts(), screenTransitionBreakdown: counts(),
        entryScreenBreakdown: counts(), exitScreenBreakdown: counts(),
    };
    let identityScrubbedSessionCount = 0;
    let totalSessions = 0, completedSessions = 0;
    let durationSum = 0, scoreSum = 0, uxSum = 0, uxCount = 0;
    let apiCalls = 0, apiErrors = 0, timedCalls = 0, responseSum = 0;
    let totalErrors = 0, totalCrashes = 0, totalAnrs = 0, totalRageTaps = 0, totalDeadTaps = 0;
    let totalTouches = 0, totalScrolls = 0, totalGestures = 0, totalInputs = 0;

    function add(s: DaySession): void {
        totalSessions++;
        if (s.status === 'ready') completedSessions++;
        if (s.identityScrubbedAt) identityScrubbedSessionCount++;
        people.add({
            sessionId: s.identityScrubbedAt ? null : s.id,
            userDisplayId: s.userDisplayId, deviceId: s.deviceId,
            anonymousHash: s.anonymousHash, anonymousDisplayId: s.anonymousDisplayId,
        });

        increment(breakdowns.deviceModelBreakdown, s.deviceModel || 'Unknown');
        increment(breakdowns.osVersionBreakdown, s.osVersion || 'Unknown');
        increment(breakdowns.platformBreakdown, s.platform || 'unknown');
        increment(breakdowns.appVersionBreakdown, s.appVersion || 'Unknown');
        if (s.geoCountry) increment(breakdowns.geoCountryBreakdown, s.geoCountry);
        for (const name of s.customEventNames ?? []) increment(breakdowns.customEventBreakdown, name);
        const screens = s.screensVisited;
        if (screens?.length) {
            increment(breakdowns.entryScreenBreakdown, screens[0]);
            increment(breakdowns.exitScreenBreakdown, screens[screens.length - 1]);
            for (let i = 0; i < screens.length; i++) {
                increment(breakdowns.screenViewBreakdown, screens[i]);
                if (i && screens[i - 1] !== screens[i]) {
                    increment(breakdowns.screenTransitionBreakdown, `${screens[i - 1]}→${screens[i]}`);
                }
            }
        }

        if (s.durationSeconds && s.durationSeconds > 0) {
            durations.push(s.durationSeconds);
            durationSum += s.durationSeconds;
        }
        if (s.interactionScore && s.interactionScore > 0) {
            scores.push(s.interactionScore);
            scoreSum += s.interactionScore;
        }
        if (s.uxScore && s.uxScore > 0) {
            uxCount++;
            uxSum += s.uxScore;
        }
        const calls = s.apiTotalCount || 0;
        apiCalls += calls;
        apiErrors += s.apiErrorCount || 0;
        if (calls > 0 && s.apiAvgResponseMs && s.apiAvgResponseMs > 0) {
            timedCalls += calls;
            responseSum += calls * s.apiAvgResponseMs;
        }
        totalErrors += s.errorCount || 0;
        totalCrashes += s.crashCount || 0;
        totalAnrs += s.anrCount || 0;
        totalRageTaps += s.rageTapCount || 0;
        totalDeadTaps += s.deadTapCount || 0;
        totalTouches += s.touchCount || 0;
        totalScrolls += s.scrollCount || 0;
        totalGestures += s.gestureCount || 0;
        totalInputs += s.inputCount || 0;
    }

    function finish() {
        const [p50Duration, p90Duration] = percentiles(durations);
        const [p50InteractionScore, p90InteractionScore] = percentiles(scores);
        return {
            identityScrubbedSessionCount,
            computedUniqueUserCount: people.finish(),
            metrics: {
                totalSessions, completedSessions,
                avgDurationSeconds: durations.length ? durationSum / durations.length : null,
                avgInteractionScore: scores.length ? scoreSum / scores.length : null,
                avgUxScore: uxCount ? uxSum / uxCount : null,
                avgApiErrorRate: apiCalls > 0 ? apiErrors / apiCalls : null,
                avgApiResponseMs: timedCalls ? responseSum / timedCalls : null,
                p50Duration, p90Duration, p50InteractionScore, p90InteractionScore,
                totalErrors, totalCrashes, totalAnrs, totalRageTaps, totalDeadTaps,
                totalTouches, totalScrolls, totalGestures,
                totalInteractions: totalTouches + totalScrolls + totalGestures + totalInputs,
                ...breakdowns,
            },
        };
    }
    return { add, finish };
}
