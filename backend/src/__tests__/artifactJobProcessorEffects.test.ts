import { expectArtifactRecovery } from './artifactRecoveryRedis.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
    downloadFromS3ForArtifactMock,
    enqueueSessionEventRollupJobMock,
    enqueueSessionEffectsJobMock,
    executeMock,
    limitResults,
    processEventsArtifactMock,
    processRecoveredReplayArtifactMock,
    reconcileSessionStateMock,
    runArtifactCompletionEffectsMock,
    transactionMock,
    txUpdateSetMock,
    updateReturningRows,
} = vi.hoisted(() => {
    const txUpdateSetMock = vi.fn();
    return {
        downloadFromS3ForArtifactMock: vi.fn(async () => Buffer.from('{"events":[]}')),
        enqueueSessionEventRollupJobMock: vi.fn(async () => true),
        enqueueSessionEffectsJobMock: vi.fn(async () => true),
        executeMock: vi.fn(async () => undefined),
        limitResults: [] as (any[] | Error)[],
        processEventsArtifactMock: vi.fn(async () => undefined),
        processRecoveredReplayArtifactMock: vi.fn(async () => undefined),
        reconcileSessionStateMock: vi.fn(async () => ({
            finalized: false,
            replayAvailable: true,
            sessionId: 'session-1',
            status: 'processing',
        })),
        runArtifactCompletionEffectsMock: vi.fn(async () => undefined),
        transactionMock: vi.fn(async (fn: any) => fn({
            execute: vi.fn(async () => undefined),
            update: vi.fn(() => ({
                set: vi.fn((values: any) => {
                    txUpdateSetMock(values);
                    return { where: vi.fn(async () => undefined) };
                }),
            })),
        })),
        txUpdateSetMock,
        updateReturningRows: [] as any[][],
    };
});

const loggerMock = vi.hoisted(() => {
    const log: any = {
        child: vi.fn(() => log),
        debug: vi.fn(),
        error: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
    };
    return log;
});

function selectBuilder(result: any[] | Error) {
    const builder: any = {};
    builder.from = vi.fn(() => builder);
    builder.leftJoin = vi.fn(() => builder);
    builder.where = vi.fn(() => builder);
    builder.limit = vi.fn(async () => {
        if (result instanceof Error) throw result;
        return result;
    });
    return builder;
}

vi.mock('drizzle-orm', () => ({
    and: vi.fn(),
    eq: vi.fn(() => ({ op: 'eq' })),
    sql: vi.fn(() => ({ op: 'sql' })),
}));

vi.mock('../db/client.js', () => ({
    db: {
        execute: executeMock,
        select: vi.fn(() => selectBuilder(limitResults.shift() ?? [])),
        transaction: transactionMock,
        update: vi.fn(() => ({
            set: vi.fn(() => ({
                where: vi.fn(() => ({
                    returning: vi.fn(async () => updateReturningRows.shift() ?? []),
                })),
            })),
        })),
    },
    projects: { id: 'projects.id' },
    recordingArtifacts: {
        id: 'recording_artifacts.id',
        uploadCompletedAt: 'recording_artifacts.upload_completed_at',
    },
    sessionMetrics: { sessionId: 'session_metrics.session_id' },
    sessions: {
        id: 'sessions.id',
        projectId: 'sessions.project_id',
    },
}));

vi.mock('../db/s3.js', () => ({
    downloadFromS3ForArtifact: downloadFromS3ForArtifactMock,
    downloadRawFromS3ForArtifact: downloadFromS3ForArtifactMock,
    decodeDownloadedArtifact: vi.fn(async (data: Buffer) => data),
}));

vi.mock('../logger.js', () => ({
    logger: loggerMock,
}));

vi.mock('../services/artifactCompletionEffects.js', () => ({
    runArtifactCompletionEffects: runArtifactCompletionEffectsMock,
}));

vi.mock('../services/hierarchyArtifactCompression.js', () => ({
    ensureHierarchyArtifactCompressed: vi.fn(async () => ({
        data: Buffer.from('{"root":{"type":"View"}}'),
        sizeBytes: 128,
    })),
}));

vi.mock('../services/ingestEventArtifactProcessor.js', () => ({
    processEventsArtifact: processEventsArtifactMock,
    summarizeEventsArtifact: vi.fn((data: Buffer) => ({
        endTime: null,
        eventCount: 0,
        sizeBytes: data.length,
        startTime: null,
    })),
}));

vi.mock('../services/ingestFaultArtifactProcessors.js', () => ({
    processAnrsArtifact: vi.fn(async () => undefined),
    processCrashesArtifact: vi.fn(async () => undefined),
}));

vi.mock('../services/ingestReplayArtifactProcessor.js', () => ({
    processRecoveredReplayArtifact: processRecoveredReplayArtifactMock,
}));

vi.mock('../services/sessionEventRollupQueue.js', () => ({
    enqueueSessionEventRollupJob: enqueueSessionEventRollupJobMock,
}));

vi.mock('../services/sessionEffectsQueue.js', () => ({
    enqueueSessionEffectsJob: enqueueSessionEffectsJobMock,
}));

vi.mock('../services/sessionReconciliation.js', () => ({
    reconcileSessionState: reconcileSessionStateMock,
}));

import { markArtifactFailedAfterExhausted, processArtifactJobFromBullMQ } from '../services/artifactJobProcessor.js';

const sessionResult = {
    metrics: { sessionId: 'session-1' },
    project: { id: 'project-1' },
    session: {
        id: 'session-1',
        projectId: 'project-1',
        startedAt: new Date('2026-06-02T00:00:00.000Z'),
    },
};

function makeJob(kind: string) {
    return {
        attemptsMade: 0,
        data: {
            artifactId: 'artifact-1',
            endpointId: null,
            kind,
            projectId: 'project-1',
            s3ObjectKey: 'artifact.json.gz',
            sessionId: 'session-1',
        },
        id: `artifact-artifact-1`,
    };
}

describe('processArtifactJobFromBullMQ completion effects', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        limitResults.length = 0;
        updateReturningRows.length = 0;
        limitResults.push([{ ...sessionResult, artifact: {
                endpointId: null,
                frameCount: null,
                id: 'artifact-1',
                status: 'uploaded',
                uploadCompletedAt: null,
                verifiedAt: null,
        } }]);
    });

    const config = { maxAttempts: 5, workerId: 'worker-1' };
    function liveJob(kind: string, fields = {}) {
        return {
            ...makeJob(kind), timestamp: Date.now() - 90 * 60_000, token: 'owner', attemptsStarted: 1,
            moveToDelayed: vi.fn().mockResolvedValue(undefined), ...fields,
        };
    }

    function initialLookupFails(code = '57P03') {
        const err = new Error('Failed query', { cause: Object.assign(new Error('offline'), { code }) });
        limitResults.unshift(err);
        return err;
    }

    it.each(['screenshots', 'hierarchy', 'events'])(
        'defers an initial %s connection error before a download or update, even for old work',
        async kind => {
            const job = liveJob(kind);
            initialLookupFails();
            const start = Date.now();
            await expect(processArtifactJobFromBullMQ(job as any, config)).rejects.toMatchObject({ name: 'DelayedError' });
            expect(job.moveToDelayed).toHaveBeenCalledOnce();
            const [[at, token]] = job.moveToDelayed.mock.calls;
            expect(token).toBe('owner');
            expect(at).toBeGreaterThanOrEqual(start + 2500);
            expect(at).toBeLessThanOrEqual(Date.now() + 2000);
            expect(downloadFromS3ForArtifactMock).not.toHaveBeenCalled();
            expect(txUpdateSetMock).not.toHaveBeenCalled();
            expect(enqueueSessionEventRollupJobMock).not.toHaveBeenCalled();
            expect(runArtifactCompletionEffectsMock).not.toHaveBeenCalled();
        },
    );

    it.each([{ token: undefined }, { timestamp: Infinity }, { attemptsStarted: 73 }])(
        'keeps ordinary retries for a stored artifact with %o', async fields => {
            const job = liveJob('events', fields);
            const err = initialLookupFails();
            await expect(processArtifactJobFromBullMQ(job as any, config)).rejects.toBe(err);
            expect(job.moveToDelayed).not.toHaveBeenCalled();
        },
    );

    it('never defers a query bug, a missing artifact, a later download or a commit error', async () => {
        const job = liveJob('events');
        const readError = initialLookupFails('42703');
        await expect(processArtifactJobFromBullMQ(job as any, config)).rejects.toBe(readError);
        limitResults.unshift([{ ...sessionResult, artifact: null }]);
        await expect(processArtifactJobFromBullMQ(job as any, config)).rejects.toThrow('Artifact not found');
        limitResults.push(limitResults[0]);
        const reset = Object.assign(new Error('reset'), { code: 'ECONNRESET' });
        downloadFromS3ForArtifactMock.mockRejectedValueOnce(reset);
        await expect(processArtifactJobFromBullMQ(job as any, config)).rejects.toThrow();
        transactionMock.mockRejectedValueOnce(reset);
        await expect(processArtifactJobFromBullMQ(job as any, config)).rejects.toBe(reset);
        expect(job.moveToDelayed).not.toHaveBeenCalled();
        expect(enqueueSessionEventRollupJobMock).not.toHaveBeenCalled();
    });

    it.runIf(process.env.RUN_FLUSH_REDIS_TEST === '1')(
        'lets the original stored event continue exactly once after the lookup recovers',
        async () => {
            initialLookupFails('ECONNREFUSED');
            await expectArtifactRecovery(makeJob('events').data, job => processArtifactJobFromBullMQ(job, config), 2);
            expect(downloadFromS3ForArtifactMock).toHaveBeenCalledOnce();
            expect(txUpdateSetMock).toHaveBeenCalledOnce();
            expect(enqueueSessionEventRollupJobMock).toHaveBeenCalledOnce();
        },
        18_000,
    );

    it('keeps a missing session distinct from a missing or unrelated artifact', async () => {
        const config = { maxAttempts: 5, workerId: 'worker-1' };
        limitResults.length = 0;
        limitResults.push([], [{ ...sessionResult, artifact: null }]);
        await expect(processArtifactJobFromBullMQ(makeJob('events') as any, config)).resolves.toBeUndefined();
        await expect(processArtifactJobFromBullMQ(makeJob('events') as any, config)).rejects.toThrow('Artifact not found');
        expect(txUpdateSetMock).not.toHaveBeenCalled();
        expect(runArtifactCompletionEffectsMock).not.toHaveBeenCalled();
    });

    it('defers event metrics rollup for event artifacts after marking them ready', async () => {
        await processArtifactJobFromBullMQ(makeJob('events') as any, {
            maxAttempts: 5,
            workerId: 'worker-1',
        });

        expect(processEventsArtifactMock).not.toHaveBeenCalled();
        expect(txUpdateSetMock).toHaveBeenCalledWith(expect.objectContaining({
            eventRollupRequestedAt: expect.any(Date),
            sizeBytes: expect.any(Number),
            status: 'ready',
        }));
        expect(enqueueSessionEventRollupJobMock).toHaveBeenCalledWith('session-1');
        expect(enqueueSessionEffectsJobMock).not.toHaveBeenCalled();
        expect(reconcileSessionStateMock).not.toHaveBeenCalled();
        expect(runArtifactCompletionEffectsMock).not.toHaveBeenCalled();
    });

    it('keeps the first replay artifact of a session on the immediate reconcile path', async () => {
        await processArtifactJobFromBullMQ(makeJob('screenshots') as any, {
            maxAttempts: 5,
            workerId: 'worker-1',
        });

        expect(processRecoveredReplayArtifactMock).toHaveBeenCalledTimes(1);
        expect(enqueueSessionEffectsJobMock).not.toHaveBeenCalled();
        expect(reconcileSessionStateMock).toHaveBeenCalledWith('session-1');
        expect(runArtifactCompletionEffectsMock).toHaveBeenCalledWith({
            kind: 'screenshots',
            prewarmScreenshots: true,
            sessionId: 'session-1',
        });
    });

    function queueSessionWithReplayState(replayState: Record<string, unknown>, artifact: Record<string, unknown> = {}) {
        limitResults.length = 0;
        limitResults.push([{ ...sessionResult, replayState, artifact: {
                endpointId: null,
                frameCount: null,
                id: 'artifact-1',
                status: 'uploaded',
                uploadCompletedAt: null,
                verifiedAt: null,
                ...artifact,
        } }]);
    }

    it('reconciles the first rrweb segment immediately too', async () => {
        queueSessionWithReplayState({ replayAvailable: false, replayRetentionState: 'not_available' });
        downloadFromS3ForArtifactMock.mockResolvedValueOnce(
            Buffer.from(JSON.stringify({ format: 'rrweb', events: [{ timestamp: 1 }] })),
        );

        await processArtifactJobFromBullMQ(makeJob('rrweb') as any, { maxAttempts: 5, workerId: 'worker-1' });

        expect(enqueueSessionEffectsJobMock).not.toHaveBeenCalled();
        expect(reconcileSessionStateMock).toHaveBeenCalledWith('session-1');
        expect(runArtifactCompletionEffectsMock).toHaveBeenCalledWith({
            kind: 'rrweb',
            prewarmScreenshots: false,
            sessionId: 'session-1',
        });
    });

    it('debounces later screenshot artifacts through the session-effects queue once replay is available', async () => {
        queueSessionWithReplayState({
            isReplayExpired: false,
            recordingDeleted: false,
            replayAvailable: true,
            replayQuotaBillingExhausted: false,
            replayRetentionState: 'saved',
            smartCaptureStatus: 'not_applicable',
        });

        await processArtifactJobFromBullMQ(makeJob('screenshots') as any, { maxAttempts: 5, workerId: 'worker-1' });

        expect(txUpdateSetMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'ready' }));
        expect(enqueueSessionEffectsJobMock).toHaveBeenCalledTimes(1);
        expect(enqueueSessionEffectsJobMock).toHaveBeenCalledWith('session-1');
        expect(reconcileSessionStateMock).not.toHaveBeenCalled();
        // Invalidate now and let the viewer schedule the next prewarm.
        expect(runArtifactCompletionEffectsMock).toHaveBeenCalledTimes(1);
        expect(runArtifactCompletionEffectsMock).toHaveBeenCalledWith({
            kind: 'screenshots',
            sessionId: 'session-1',
        });
    });

    it('always debounces hierarchy snapshots, which never decide replay availability', async () => {
        queueSessionWithReplayState({ replayAvailable: false, replayRetentionState: 'not_available' });

        await processArtifactJobFromBullMQ(makeJob('hierarchy') as any, { maxAttempts: 5, workerId: 'worker-1' });

        expect(enqueueSessionEffectsJobMock).toHaveBeenCalledWith('session-1');
        expect(reconcileSessionStateMock).not.toHaveBeenCalled();
        expect(runArtifactCompletionEffectsMock).toHaveBeenCalledWith({
            kind: 'hierarchy',
            sessionId: 'session-1',
        });
    });

    it('does not prewarm a hidden Smart Capture buffer on the debounced path', async () => {
        queueSessionWithReplayState({
            replayAvailable: true,
            replayRetentionState: 'buffered',
            smartCaptureStatus: 'pending',
        });

        await processArtifactJobFromBullMQ(makeJob('screenshots') as any, { maxAttempts: 5, workerId: 'worker-1' });

        expect(enqueueSessionEffectsJobMock).toHaveBeenCalledWith('session-1');
        expect(reconcileSessionStateMock).not.toHaveBeenCalled();
        expect(runArtifactCompletionEffectsMock).toHaveBeenCalledWith({
            kind: 'screenshots',
            sessionId: 'session-1',
        });
    });

    it('keeps reconciling immediately while a screenshots session has no available replay', async () => {
        queueSessionWithReplayState({
            replayAvailable: false,
            replayRetentionState: 'analytics_only',
            smartCaptureStatus: 'discarded',
        });

        await processArtifactJobFromBullMQ(makeJob('screenshots') as any, { maxAttempts: 5, workerId: 'worker-1' });

        expect(enqueueSessionEffectsJobMock).not.toHaveBeenCalled();
        expect(reconcileSessionStateMock).toHaveBeenCalledWith('session-1');
    });

    it('falls back to the immediate reconcile when the session-effects queue cannot be reached', async () => {
        queueSessionWithReplayState({ replayAvailable: true, replayRetentionState: 'saved' });
        enqueueSessionEffectsJobMock.mockRejectedValueOnce(new Error('redis unavailable'));

        await processArtifactJobFromBullMQ(makeJob('screenshots') as any, { maxAttempts: 5, workerId: 'worker-1' });

        expect(reconcileSessionStateMock).toHaveBeenCalledWith('session-1');
        expect(runArtifactCompletionEffectsMock).toHaveBeenCalledTimes(1);
        expect(runArtifactCompletionEffectsMock).toHaveBeenCalledWith({
            kind: 'screenshots',
            prewarmScreenshots: false,
            sessionId: 'session-1',
        });
    });

    it('applies the same debounce when a retried job finds its replay artifact already ready', async () => {
        queueSessionWithReplayState({ replayAvailable: true, replayRetentionState: 'saved' }, { status: 'ready' });

        await processArtifactJobFromBullMQ(makeJob('screenshots') as any, { maxAttempts: 5, workerId: 'worker-1' });

        expect(processRecoveredReplayArtifactMock).not.toHaveBeenCalled();
        expect(txUpdateSetMock).not.toHaveBeenCalled();
        expect(enqueueSessionEffectsJobMock).toHaveBeenCalledWith('session-1');
        expect(reconcileSessionStateMock).not.toHaveBeenCalled();
    });

    it('does not let an exhausted retry overwrite an artifact that already became ready', async () => {
        updateReturningRows.push([]);

        await markArtifactFailedAfterExhausted('artifact-1', 'late quota failure');

        expect(reconcileSessionStateMock).not.toHaveBeenCalled();
        expect(loggerMock.warn).toHaveBeenCalledWith(
            expect.objectContaining({
                artifactId: 'artifact-1',
                event: 'artifact.exhausted_ignored',
            }),
            'artifact.exhausted_ignored',
        );
    });

    it('still reconciles replay sessions when a non-ready artifact exhausts retries', async () => {
        updateReturningRows.push([{ kind: 'screenshots', sessionId: 'session-1' }]);

        await markArtifactFailedAfterExhausted('artifact-1', 'decoder failure');

        expect(reconcileSessionStateMock).toHaveBeenCalledWith('session-1');
        expect(loggerMock.warn).toHaveBeenCalledWith(
            expect.objectContaining({
                artifactId: 'artifact-1',
                event: 'artifact.exhausted',
                kind: 'screenshots',
                sessionId: 'session-1',
            }),
            'artifact.exhausted',
        );
    });
});
