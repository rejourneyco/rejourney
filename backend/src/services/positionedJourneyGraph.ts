import { getNativePositionedJourneyAggregation, type NativeJourneyStats } from './nativeArtifactProcessing.js';

export type PositionedJourneyHealth = 'healthy' | 'degraded' | 'problematic';

export interface PositionedJourneySession {
    id: string;
    screensVisited?: string[] | null;
    replayAvailable: boolean;
    crashCount?: number | null;
    anrCount?: number | null;
    rageTapCount?: number | null;
    apiErrorCount?: number | null;
    apiTotalCount?: number | null;
    apiAvgResponseMs?: number | null;
}

export interface PositionedJourneyNode {
    id: string;
    step: number;
    screen: string;
    kind: 'screen' | 'other' | 'exit' | 'continue';
    count: number;
    share: number;
    exitCount: number;
    continuationCount: number;
    replayCount: number;
    crashCount: number;
    anrCount: number;
    rageTapCount: number;
    apiErrorCount: number;
    avgApiLatencyMs: number;
    health: PositionedJourneyHealth;
    sampleSessionIds: string[];
}

export interface PositionedJourneyLink {
    id: string;
    step: number;
    sourceId: string;
    targetId: string;
    from: string;
    to: string;
    count: number;
    trafficShare: number;
    replayCount: number;
    crashCount: number;
    anrCount: number;
    rageTapCount: number;
    apiErrorCount: number;
    apiErrorRate: number;
    avgApiLatencyMs: number;
    health: PositionedJourneyHealth;
    sampleSessionIds: string[];
    isAggregate: boolean;
    isTerminal: boolean;
}

export interface PositionedJourneyGraph {
    sampledSessions: number;
    maxAvailableStep: number;
    maxRenderedSteps: number;
    nodes: PositionedJourneyNode[];
    links: PositionedJourneyLink[];
}

interface MutableStats {
    count: number;
    exitCount: number;
    continuationCount: number;
    replayCount: number;
    crashCount: number;
    anrCount: number;
    rageTapCount: number;
    apiErrorCount: number;
    apiTotalCount: number;
    latencySum: number;
    sampleSessionIds: string[];
}

type PositionedLinkMeta = Pick<PositionedJourneyLink,
    'id' | 'step' | 'sourceId' | 'targetId' | 'from' | 'to' | 'isAggregate' | 'isTerminal'>;

type PositionedNodeMeta = Pick<PositionedJourneyNode, 'step' | 'screen' | 'kind'>;
type LinkEndpoint = Pick<PositionedJourneyNode, 'id' | 'screen' | 'kind'>;
type PathRow = { session: PositionedJourneySession; path: string[] };
type JourneyStats = {
    nodes: Map<string, { meta: PositionedNodeMeta; stats: MutableStats }>;
    links: Map<string, { meta: PositionedLinkMeta; stats: MutableStats }>;
};

const OTHER_SCREEN = 'Other';
const EXIT_SCREEN = 'Exit';
const CONTINUE_SCREEN = 'Continues';

const cleanPath = (path?: string[] | null): string[] => (path || [])
    .map((screen) => String(screen || '').trim())
    .filter(Boolean);

const nodeId = (step: number, screen: string, kind: PositionedJourneyNode['kind']): string =>
    `${step}:${kind}:${encodeURIComponent(screen)}`;

const linkId = (step: number, from: string, to: string): string =>
    `p${step}:${encodeURIComponent(from)}→${encodeURIComponent(to)}`;

const linkMetadata = (id: string, step: number, source: LinkEndpoint, target: LinkEndpoint): PositionedLinkMeta => ({
    id,
    step,
    sourceId: source.id,
    targetId: target.id,
    from: source.screen,
    to: target.screen,
    isAggregate: source.kind === 'other' || target.kind === 'other',
    isTerminal: target.kind === 'exit' || target.kind === 'continue',
});

const createStats = (): MutableStats => ({
    count: 0,
    exitCount: 0,
    continuationCount: 0,
    replayCount: 0,
    crashCount: 0,
    anrCount: 0,
    rageTapCount: 0,
    apiErrorCount: 0,
    apiTotalCount: 0,
    latencySum: 0,
    sampleSessionIds: [],
});

const addSession = (stats: MutableStats, session: PositionedJourneySession): void => {
    stats.count += 1;
    if (session.replayAvailable) stats.replayCount += 1;
    stats.crashCount += Number(session.crashCount || 0);
    stats.anrCount += Number(session.anrCount || 0);
    stats.rageTapCount += Number(session.rageTapCount || 0);
    stats.apiErrorCount += Number(session.apiErrorCount || 0);
    stats.apiTotalCount += Number(session.apiTotalCount || 0);
    stats.latencySum += Number(session.apiAvgResponseMs || 0);
    if (session.replayAvailable && stats.sampleSessionIds.length < 8 && !stats.sampleSessionIds.includes(session.id)) {
        stats.sampleSessionIds.push(session.id);
    }
};

const getHealth = (stats: MutableStats): PositionedJourneyHealth => {
    const apiErrorRate = stats.apiTotalCount > 0 ? (stats.apiErrorCount / stats.apiTotalCount) * 100 : 0;
    const avgLatency = stats.count > 0 ? stats.latencySum / stats.count : 0;
    if (stats.crashCount > 0 || stats.anrCount > 0) return 'problematic';
    if (stats.rageTapCount >= 2 || apiErrorRate > 5 || avgLatency > 1000) return 'degraded';
    return 'healthy';
};

function collectJourneyStats(
    pathRows: PathRow[],
    visibleScreens: Set<string>[],
    maxSteps: number,
): JourneyStats {
    const mapScreen = (step: number, screen: string): { screen: string; kind: PositionedJourneyNode['kind'] } =>
        visibleScreens[step]?.has(screen)
            ? { screen, kind: 'screen' }
            : { screen: OTHER_SCREEN, kind: 'other' };

    const nodes: JourneyStats['nodes'] = new Map();
    const links: JourneyStats['links'] = new Map();

    const ensureNode = (step: number, screen: string, kind: PositionedJourneyNode['kind']): [string, MutableStats] => {
        const id = nodeId(step, screen, kind);
        let node = nodes.get(id);
        if (!node) {
            node = { meta: { step, screen, kind }, stats: createStats() };
            nodes.set(id, node);
        }
        return [id, node.stats];
    };

    const ensureLink = (
        step: number,
        source: LinkEndpoint,
        target: LinkEndpoint,
    ): MutableStats => {
        const id = linkId(step, source.screen, target.screen);
        let link = links.get(id);
        if (!link) {
            link = { meta: linkMetadata(id, step, source, target), stats: createStats() };
            links.set(id, link);
        }
        return link.stats;
    };

    for (const { session, path } of pathRows) {
        const renderedPath = path.slice(0, maxSteps).map((screen, step) => ({ step, ...mapScreen(step, screen) }));
        renderedPath.forEach((item, index) => {
            const [sourceId, stats] = ensureNode(item.step, item.screen, item.kind);
            addSession(stats, session);
            if (index === path.length - 1) stats.exitCount += 1;
            else stats.continuationCount += 1;

            if (index < renderedPath.length - 1) {
                const next = renderedPath[index + 1];
                const [targetId] = ensureNode(next.step, next.screen, next.kind);
                addSession(ensureLink(item.step, { id: sourceId, screen: item.screen, kind: item.kind }, { id: targetId, screen: next.screen, kind: next.kind }), session);
                return;
            }

            const terminalKind: PositionedJourneyNode['kind'] = path.length > maxSteps ? 'continue' : 'exit';
            const terminalScreen = terminalKind === 'continue' ? CONTINUE_SCREEN : EXIT_SCREEN;
            const [targetId, terminalStats] = ensureNode(item.step + 1, terminalScreen, terminalKind);
            addSession(terminalStats, session);
            addSession(ensureLink(item.step, { id: sourceId, screen: item.screen, kind: item.kind }, { id: targetId, screen: terminalScreen, kind: terminalKind }), session);
        });
    }

    return { nodes, links };
}

const JOURNEY_NATIVE_MIN_SESSIONS = 512;
const JOURNEY_NATIVE_MAX_SESSIONS = 5_000;
const JOURNEY_SCREEN_SLOTS = 15;
const JOURNEY_OTHER_SLOT = 12;
const JOURNEY_EXIT_SLOT = 13;
const JOURNEY_CONTINUE_SLOT = 14;
const JOURNEY_METRIC_FIELDS = 7;

function collectNativeJourneyStats(
    pathRows: PathRow[],
    visibleScreens: Set<string>[],
    maxSteps: number,
): JourneyStats | undefined {
    if (pathRows.length < JOURNEY_NATIVE_MIN_SESSIONS || pathRows.length > JOURNEY_NATIVE_MAX_SESSIONS
        || !Number.isInteger(maxSteps)) return;
    const aggregate = getNativePositionedJourneyAggregation();
    if (!aggregate) return;

    const stride = maxSteps + 1;
    const paths = new Uint8Array(pathRows.length * stride);
    const metrics = new Float64Array(pathRows.length * JOURNEY_METRIC_FIELDS);
    const labelAliases = new Uint8Array(stride * JOURNEY_SCREEN_SLOTS);
    const reservedLabels = [OTHER_SCREEN, EXIT_SCREEN, CONTINUE_SCREEN];
    const reservedKinds = ['other', 'exit', 'continue'] as const;
    const labelsByStep = Array.from({ length: stride }, (_, step) => Array.from(visibleScreens[step] ?? []));
    const slotsByStep = labelsByStep.map((labels, step) => {
        const slots = new Map(labels.map((label, slot) => [label, slot]));
        const offset = step * JOURNEY_SCREEN_SLOTS;
        for (let slot = 0; slot < JOURNEY_SCREEN_SLOTS; slot++) labelAliases[offset + slot] = slot;
        reservedLabels.forEach((label, index) => {
            const slot = JOURNEY_OTHER_SLOT + index;
            labelAliases[offset + slot] = slots.get(label) ?? slot;
        });
        return slots;
    });
    // Repeated IDs share an index, with zero reserved for sessions without replay.
    const replayRows = new Map<string, number>();
    for (let row = 0; row < pathRows.length; row++) {
        const { session, path } = pathRows[row];
        const end = Math.min(maxSteps, path.length);
        const offset = row * stride;
        for (let step = 0; step < end; step++) {
            paths[offset + step] = slotsByStep[step].get(path[step]) ?? JOURNEY_OTHER_SLOT;
        }
        paths[offset + end] = path.length > maxSteps ? JOURNEY_CONTINUE_SLOT : JOURNEY_EXIT_SLOT;
        let replayRow = 0;
        if (session.replayAvailable) {
            replayRow = replayRows.get(session.id) ?? row + 1;
            if (replayRow === row + 1) replayRows.set(session.id, replayRow);
        }
        const metricOffset = row * JOURNEY_METRIC_FIELDS;
        metrics[metricOffset] = replayRow;
        metrics[metricOffset + 1] = Number(session.crashCount || 0);
        metrics[metricOffset + 2] = Number(session.anrCount || 0);
        metrics[metricOffset + 3] = Number(session.rageTapCount || 0);
        metrics[metricOffset + 4] = Number(session.apiErrorCount || 0);
        metrics[metricOffset + 5] = Number(session.apiTotalCount || 0);
        metrics[metricOffset + 6] = Number(session.apiAvgResponseMs || 0);
    }

    try {
        const result = aggregate(paths, metrics, labelAliases, stride);
        if (!result) return;
        const unpack = ({ sampleSessionRows, ...stats }: NativeJourneyStats): MutableStats => ({
            ...stats,
            sampleSessionIds: sampleSessionRows.map((row) => pathRows[row - 1].session.id),
        });
        const metadata = new Map<number, PositionedNodeMeta & { id: string }>();
        const nodes: JourneyStats['nodes'] = new Map();
        for (const { node, stats } of result.nodes) {
            const step = Math.floor(node / JOURNEY_SCREEN_SLOTS);
            const slot = node % JOURNEY_SCREEN_SLOTS;
            const kind = reservedKinds[slot - JOURNEY_OTHER_SLOT] ?? 'screen';
            const screen = reservedLabels[slot - JOURNEY_OTHER_SLOT] ?? labelsByStep[step][slot];
            const id = nodeId(step, screen, kind);
            const meta = { step, kind, screen };
            metadata.set(node, { ...meta, id });
            nodes.set(id, { meta, stats: unpack(stats) });
        }
        const links: JourneyStats['links'] = new Map();
        for (const { source, target, stats } of result.links) {
            const from = metadata.get(source)!;
            const to = metadata.get(target)!;
            const id = linkId(from.step, from.screen, to.screen);
            links.set(id, {
                meta: linkMetadata(id, from.step, from, to),
                stats: unpack(stats),
            });
        }
        return { nodes, links };
    } catch {
        return undefined;
    }
}

export function buildPositionedJourneyGraph(
    sessions: PositionedJourneySession[],
    happyPath: string[] | null = null,
    options: { maxSteps?: number; maxScreensPerStep?: number } = {},
): PositionedJourneyGraph {
    const maxSteps = Math.min(10, Math.max(3, options.maxSteps ?? 10));
    const maxScreensPerStep = Math.min(12, Math.max(1, options.maxScreensPerStep ?? 8));
    const pathRows = sessions
        .map((session) => ({ session, path: cleanPath(session.screensVisited) }))
        .filter((row) => row.path.length > 0);
    const maxAvailableStep = pathRows.reduce((max, row) => Math.max(max, row.path.length), 0);

    const screenCounts = Array.from({ length: maxSteps }, () => new Map<string, number>());
    for (const { path } of pathRows) {
        path.slice(0, maxSteps).forEach((screen, step) => {
            screenCounts[step].set(screen, (screenCounts[step].get(screen) || 0) + 1);
        });
    }

    const visibleScreens = screenCounts.map((counts, step) => {
        const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
        const visible = ranked.slice(0, maxScreensPerStep).map(([screen]) => screen);
        const requiredHappyScreen = happyPath?.[step];
        if (requiredHappyScreen && counts.has(requiredHappyScreen) && !visible.includes(requiredHappyScreen)) {
            if (visible.length >= maxScreensPerStep) visible.pop();
            visible.push(requiredHappyScreen);
        }
        return new Set(visible);
    });

    const statsById = collectNativeJourneyStats(pathRows, visibleScreens, maxSteps)
        ?? collectJourneyStats(pathRows, visibleScreens, maxSteps);
    const stepTotals = new Map<number, number>();
    for (const { meta, stats } of statsById.nodes.values()) {
        if (meta.kind === 'screen' || meta.kind === 'other') {
            stepTotals.set(meta.step, (stepTotals.get(meta.step) || 0) + stats.count);
        }
    }

    const nodes: PositionedJourneyNode[] = [...statsById.nodes].map(([id, { meta, stats }]) => {
        const denominator = meta.kind === 'screen' || meta.kind === 'other'
            ? stepTotals.get(meta.step) || pathRows.length
            : pathRows.length;
        return {
            id,
            ...meta,
            count: stats.count,
            share: denominator > 0 ? stats.count / denominator : 0,
            exitCount: stats.exitCount,
            continuationCount: stats.continuationCount,
            replayCount: stats.replayCount,
            crashCount: Math.round(stats.crashCount),
            anrCount: Math.round(stats.anrCount),
            rageTapCount: Math.round(stats.rageTapCount),
            apiErrorCount: Math.round(stats.apiErrorCount),
            avgApiLatencyMs: stats.count > 0 ? Math.round(stats.latencySum / stats.count) : 0,
            health: getHealth(stats),
            sampleSessionIds: stats.sampleSessionIds.slice(0, 6),
        };
    });

    const nodeCountById = new Map(nodes.map((node) => [node.id, node.count]));
    const links: PositionedJourneyLink[] = [...statsById.links.values()].map(({ meta, stats }) => {
        const sourceCount = nodeCountById.get(meta.sourceId) || stats.count;
        return {
            ...meta,
            count: stats.count,
            trafficShare: sourceCount > 0 ? stats.count / sourceCount : 0,
            replayCount: stats.replayCount,
            crashCount: Math.round(stats.crashCount),
            anrCount: Math.round(stats.anrCount),
            rageTapCount: Math.round(stats.rageTapCount),
            apiErrorCount: Math.round(stats.apiErrorCount),
            apiErrorRate: stats.apiTotalCount > 0 ? Math.round((stats.apiErrorCount / stats.apiTotalCount) * 1000) / 10 : 0,
            avgApiLatencyMs: stats.count > 0 ? Math.round(stats.latencySum / stats.count) : 0,
            health: getHealth(stats),
            sampleSessionIds: stats.sampleSessionIds.slice(0, 6),
        };
    });

    return {
        sampledSessions: pathRows.length,
        maxAvailableStep,
        maxRenderedSteps: maxSteps,
        nodes,
        links,
    };
}
