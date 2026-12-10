import type { BinaryScreenshotSummary, HierarchySummary } from './nativeArtifactProcessing.js';
import { extractFramesFromArchive, type ExtractedFrame } from './screenshotFrames.js';

type ReplayArtifactVerificationParams = {
    artifactId?: string | null;
    data: Buffer;
    expectedFrameCount?: number | null;
    screenshotFrames?: readonly ExtractedFrame[];
    screenshotSummary?: BinaryScreenshotSummary | null;
    job: any;
    log: any;
    parsedPayload?: unknown;
    hierarchySummary?: HierarchySummary;
    sessionStartTime: number;
};

function assertValidHierarchyPayload(
    data: Buffer,
    parsedPayload?: unknown,
): HierarchySummary {
    const parsed = parsedPayload === undefined
        ? JSON.parse(data.toString('utf8'))
        : parsedPayload as any;
    const rootElement = parsed?.rootElement ?? parsed?.root ?? parsed;

    if (!rootElement || typeof rootElement !== 'object' || Array.isArray(rootElement)) {
        throw new Error('Hierarchy artifact missing a valid root element');
    }

    const queue: any[] = [rootElement];
    let nodeCount = 0;
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
        const node = queue[cursor];
        if (!node || typeof node !== 'object') continue;
        nodeCount += 1;
        if (Array.isArray(node.children)) {
            queue.push(...node.children);
        }
    }

    if (nodeCount === 0) {
        throw new Error('Hierarchy artifact contained zero nodes');
    }

    return {
        nodeCount,
        rootType: typeof rootElement.type === 'string' ? rootElement.type : 'unknown',
    };
}

export async function processRecoveredReplayArtifact(params: ReplayArtifactVerificationParams) {
    const { artifactId, data, expectedFrameCount, job, log, parsedPayload, sessionStartTime } = params;

    if (job.kind === 'screenshots') {
        const summary = params.screenshotSummary;
        const frames = summary ? undefined : params.screenshotFrames ?? await extractFramesFromArchive(data, sessionStartTime);
        const frameCount = summary?.frameCount ?? frames?.length ?? 0;
        if (frameCount === 0) {
            throw new Error('Replay screenshot artifact contained no decodable frames');
        }

        if (expectedFrameCount != null && expectedFrameCount > 0 && expectedFrameCount !== frameCount) {
            log.warn({
                artifactId,
                expectedFrameCount,
                extractedFrameCount: frameCount,
                sessionId: job.sessionId,
            }, 'Replay screenshot artifact frame count mismatch');
        }

        log.info({
            artifactId,
            extractedFrameCount: frameCount,
            firstTimestamp: summary ? sessionStartTime + summary.firstOffset : frames?.[0]?.timestamp ?? null,
            lastTimestamp: summary ? sessionStartTime + summary.lastOffset : frames?.at(-1)?.timestamp ?? null,
            sessionId: job.sessionId,
        }, 'Replay screenshot artifact verified');
        return;
    }

    if (job.kind === 'hierarchy') {
        const { nodeCount, rootType } = params.hierarchySummary ?? assertValidHierarchyPayload(data, parsedPayload);
        log.info({
            artifactId,
            nodeCount,
            rootType,
            sessionId: job.sessionId,
        }, 'Replay hierarchy artifact verified');
    }
}
