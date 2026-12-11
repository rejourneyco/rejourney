import { getNativeJourneyFlowAggregation, type JourneyFlowMetrics } from './nativeArtifactProcessing.js';
import type { PositionedJourneySession } from './positionedJourneyGraph.js';

const FLOW_LIMIT = 50;
const SAMPLE_LIMIT = 6;
const MIN_NATIVE_TRANSITIONS = 2_048;
const MAX_NATIVE_SESSIONS = 5_000;
const MAX_NATIVE_SCREEN_VISITS = 300_000;
const METRIC_FIELDS = 8;

type JourneyFlowSession = PositionedJourneySession & {
    crashCount: number;
    anrCount: number;
    rageTapCount: number;
    apiErrorCount: number;
    apiTotalCount: number;
    apiAvgResponseMs: number;
};

type Transition = JourneyFlowMetrics & { sampleSessionIds: string[]; replaySessionIds: string[] };

function responseRow(from: string, to: string, stats: JourneyFlowMetrics, sampleSessionIds: string[]) {
    const apiErrorRate = stats.apiTotal > 0 ? (stats.apiErrors / stats.apiTotal) * 100 : 0;
    const avgLatency = stats.count > 0 ? stats.latencySum / stats.count : 0;
    const health = stats.crashes > 0 || stats.anrs > 0 ? 'problematic'
        : stats.rageTaps >= 2 || apiErrorRate > 5 || avgLatency > 1000 ? 'degraded'
        : 'healthy';
    return {
        from,
        to,
        count: stats.count,
        apiErrors: Math.round(stats.apiErrors),
        apiErrorRate: Math.round(apiErrorRate * 10) / 10,
        avgApiLatencyMs: Math.round(avgLatency),
        rageTapCount: Math.round(stats.rageTaps),
        crashCount: Math.round(stats.crashes),
        anrCount: Math.round(stats.anrs),
        health,
        replayCount: stats.replayCount,
        sampleSessionIds,
    };
}

function addSample(samples: string[], sessionId: string): void {
    if (samples.length < SAMPLE_LIMIT && !samples.includes(sessionId)) samples.push(sessionId);
}

function buildJavaScriptFlows(sessions: JourneyFlowSession[]) {
    const statsByTransition = new Map<string, Transition>();
    for (const session of sessions) {
        const screens = session.screensVisited || [];
        if (screens.length < 2) continue;
        const share = 1 / (screens.length - 1);
        const apiErrors = session.apiErrorCount * share;
        const apiTotal = session.apiTotalCount * share;
        const latency = session.apiAvgResponseMs;
        const rage = session.rageTapCount * share;
        const crashes = session.crashCount * share;
        const anrs = session.anrCount * share;
        for (let index = 1; index < screens.length; index++) {
            const key = `${screens[index - 1]}→${screens[index]}`;
            let stats = statsByTransition.get(key);
            if (!stats) {
                stats = {
                    count: 0, apiErrors: 0, apiTotal: 0, latencySum: 0, rageTaps: 0, crashes: 0, anrs: 0,
                    replayCount: 0, sampleSessionIds: [], replaySessionIds: [],
                };
                statsByTransition.set(key, stats);
            }
            stats.count++;
            stats.apiErrors += apiErrors;
            stats.apiTotal += apiTotal;
            stats.latencySum += latency;
            stats.rageTaps += rage;
            stats.crashes += crashes;
            stats.anrs += anrs;
            addSample(stats.sampleSessionIds, session.id);
            if (session.replayAvailable) {
                stats.replayCount++;
                addSample(stats.replaySessionIds, session.id);
            }
        }
    }

    return [...statsByTransition]
        .sort((left, right) => right[1].count - left[1].count)
        .slice(0, FLOW_LIMIT)
        .map(([key, stats]) => {
            const [from, to] = key.split('→');
            const samples = stats.replaySessionIds.length ? stats.replaySessionIds : stats.sampleSessionIds;
            return responseRow(from, to, stats, samples);
        });
}

async function tryNativeFlows(sessions: JourneyFlowSession[]) {
    if (sessions.length > MAX_NATIVE_SESSIONS) return;
    let visits = 0;
    let transitions = 0;
    for (const session of sessions) {
        const length = session.screensVisited?.length ?? 0;
        visits += length;
        transitions += Math.max(length - 1, 0);
    }
    if (transitions < MIN_NATIVE_TRANSITIONS || visits > MAX_NATIVE_SCREEN_VISITS) return;

    const aggregate = getNativeJourneyFlowAggregation();
    if (!aggregate) return;
    const labels: string[] = [];
    const screenIds = new Map<string, number>();
    const sessionRows = new Map<string, number>();
    const screens = new Uint32Array(visits);
    const offsets = new Uint32Array(sessions.length + 1);
    const metrics = new Float64Array(sessions.length * METRIC_FIELDS);
    let cursor = 0;
    for (let row = 0; row < sessions.length; row++) {
        const session = sessions[row];
        for (const screen of session.screensVisited || []) {
            let screenId = screenIds.get(screen);
            if (screenId === undefined) {
                // Preserve how the original response joins and splits arrow labels.
                if (typeof screen !== 'string' || screen.includes('→')) return;
                screenId = labels.length;
                screenIds.set(screen, screenId);
                labels.push(screen);
            }
            screens[cursor++] = screenId;
        }
        offsets[row + 1] = cursor;
        const firstRow = sessionRows.get(session.id) ?? row;
        sessionRows.set(session.id, firstRow);
        const offset = row * METRIC_FIELDS;
        metrics[offset] = firstRow;
        metrics[offset + 1] = session.replayAvailable ? 1 : 0;
        metrics[offset + 2] = session.apiErrorCount;
        metrics[offset + 3] = session.apiTotalCount;
        metrics[offset + 4] = session.apiAvgResponseMs;
        metrics[offset + 5] = session.rageTapCount;
        metrics[offset + 6] = session.crashCount;
        metrics[offset + 7] = session.anrCount;
    }

    try {
        const rows = await aggregate(screens, offsets, metrics);
        return rows?.map(({ from, to, sampleRows, ...stats }) => responseRow(
            labels[from], labels[to], stats, sampleRows.map((row) => sessions[row].id),
        ));
    } catch {
        return undefined;
    }
}

export async function buildJourneyFlows(sessions: JourneyFlowSession[]) {
    return await tryNativeFlows(sessions) ?? buildJavaScriptFlows(sessions);
}
