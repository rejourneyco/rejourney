import { beforeEach, describe, expect, it, vi } from 'vitest';

const returningMetricsMock = vi.hoisted(() => vi.fn(async (): Promise<unknown[]> => []));

const {
    addMock,
    closeMock,
    createArtifactBullWorkerMock,
    delMock,
    downloadFromS3ForArtifactMock,
    enqueueSessionEffectsJobMock,
    evalMock,
    executeMock,
    existsMock,
    getJobMock,
    waitingCount,
    insertValuesMock,
    processEventsArtifactMock,
    selectProjectionArgs,
    selectResults,
    setMock,
    updateSetMock,
} = vi.hoisted(() => ({
    addMock: vi.fn(async () => undefined),
    closeMock: vi.fn(async () => undefined),
    createArtifactBullWorkerMock: vi.fn(() => ({ close: closeMock })),
    delMock: vi.fn(async () => 1),
    downloadFromS3ForArtifactMock: vi.fn(async () => Buffer.from('{"events":[]}')),
    enqueueSessionEffectsJobMock: vi.fn(async () => true),
    evalMock: vi.fn(async () => 1),
    executeMock: vi.fn(async () => undefined),
    existsMock: vi.fn(async () => 0),
    getJobMock: vi.fn(async (): Promise<any> => null),
    waitingCount: vi.fn(async () => 1_200),
    insertValuesMock: vi.fn(() => ({ onConflictDoNothing: () => ({ returning: returningMetricsMock }) })),
    processEventsArtifactMock: vi.fn(async () => ({ sessionChanges: {}, timing: {} })),
    selectProjectionArgs: [] as any[],
    selectResults: [] as (any[] | Error)[],
    setMock: vi.fn(async () => 'OK'),
    updateSetMock: vi.fn(() => ({ where: vi.fn(async () => undefined) })),
}));

function selectBuilder(result: any[] | Error) {
    const builder: any = {};
    builder.from = vi.fn(() => builder);
    builder.leftJoin = vi.fn(() => builder);
    builder.where = vi.fn(() => builder);
    builder.orderBy = vi.fn(() => builder);
    builder.groupBy = vi.fn(() => builder);
    builder.limit = vi.fn(async () => {
        if (result instanceof Error) throw result;
        return result;
    });
    return builder;
}

vi.mock('drizzle-orm', () => ({
    sql: (parts: TemplateStringsArray) => parts.join(''),
    and: vi.fn((...args) => ({ args, op: 'and' })),
    eq: vi.fn((...args) => ({ args, op: 'eq' })),
    isNotNull: vi.fn((arg) => ({ arg, op: 'isNotNull' })),
    isNull: vi.fn((arg) => ({ arg, op: 'isNull' })),
}));

vi.mock('../db/client.js', () => ({
    db: {
        transaction: vi.fn(async (run) => run({
            execute: executeMock,
            select: (projection: any) => {
                selectProjectionArgs.push(projection);
                return selectBuilder(selectResults.shift() ?? []);
            },
        })),
        insert: vi.fn(() => ({ values: insertValuesMock })),
        select: vi.fn((projection) => {
            selectProjectionArgs.push(projection);
            return selectBuilder(selectResults.shift() ?? []);
        }),
        update: vi.fn(() => ({ set: updateSetMock })),
    },
    recordingArtifacts: {
        createdAt: 'recording_artifacts.created_at',
        endpointId: 'recording_artifacts.endpoint_id',
        eventRollupProcessedAt: 'recording_artifacts.event_rollup_processed_at',
        eventRollupRequestedAt: 'recording_artifacts.event_rollup_requested_at',
        id: 'recording_artifacts.id',
        kind: 'recording_artifacts.kind',
        s3ObjectKey: 'recording_artifacts.s3_object_key',
        sessionId: 'recording_artifacts.session_id',
        status: 'recording_artifacts.status',
    },
    sessionMetrics: {
        sessionId: 'session_metrics.session_id',
        eventsSizeBytes: 'session_metrics.events_size_bytes',
        apiAvgResponseMs: 'session_metrics.api_avg_response_ms',
        apiErrorCount: 'session_metrics.api_error_count',
        apiSuccessCount: 'session_metrics.api_success_count',
        apiTotalCount: 'session_metrics.api_total_count',
        customEventCount: 'session_metrics.custom_event_count',
        deadTapCount: 'session_metrics.dead_tap_count',
        errorCount: 'session_metrics.error_count',
        gestureCount: 'session_metrics.gesture_count',
        inputCount: 'session_metrics.input_count',
        rageTapCount: 'session_metrics.rage_tap_count',
        screensVisited: 'session_metrics.screens_visited',
        scrollCount: 'session_metrics.scroll_count',
        touchCount: 'session_metrics.touch_count',
    },
    sessions: {
        anonymousHash: 'sessions.anonymous_hash',
        appVersion: 'sessions.app_version',
        deviceId: 'sessions.device_id',
        deviceModel: 'sessions.device_model',
        events: 'sessions.events',
        id: 'sessions.id',
        osVersion: 'sessions.os_version',
        platform: 'sessions.platform',
        projectId: 'sessions.project_id',
        sdkVersion: 'sessions.sdk_version',
        startedAt: 'sessions.started_at',
        userDisplayId: 'sessions.user_display_id',
    },
}));

vi.mock('../db/redis.js', () => ({
    getRedis: () => ({
        del: delMock,
        eval: evalMock,
        exists: existsMock,
        set: setMock,
    }),
}));

vi.mock('../db/s3.js', () => ({
    downloadFromS3ForArtifact: downloadFromS3ForArtifactMock,
}));

vi.mock('../logger.js', () => {
    const log: any = {
        child: vi.fn(() => log),
        debug: vi.fn(),
        error: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
    };
    return { logger: log };
});

vi.mock('../services/artifactBullQueue.js', () => ({
    SESSION_EVENT_ROLLUP_QUEUE_NAME: 'rj-session-event-rollup',
    createArtifactBullWorker: createArtifactBullWorkerMock,
    getSessionEventRollupQueue: () => ({
        add: addMock,
        getJob: getJobMock,
        getWaitingCount: waitingCount,
    }),
}));

vi.mock('../services/ingestEventArtifactProcessor.js', () => ({
    processEventsArtifact: processEventsArtifactMock,
}));

vi.mock('../services/sessionEffectsQueue.js', () => ({
    enqueueSessionEffectsJob: enqueueSessionEffectsJobMock,
}));

import {
    buildSessionEventRollupJobId,
    enqueueSessionEventRollupJob,
    processSessionEventRollupBatch,
    processSessionEventRollupJobFromBullMQ,
    queuePendingSessionEventRollups,
    resolveSessionEventRollupBatchSize,
    resolveSessionEventRollupConcurrency,
    resolveSessionEventRollupDelayMs,
    shouldSweepPendingSessionEventRollups,
    startSessionEventRollupWorker,
} from '../services/sessionEventRollupQueue.js';

describe('sessionEventRollupQueue', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        executeMock.mockResolvedValue(undefined);
        delete process.env.RJ_SESSION_EVENT_ROLLUP_BATCH_SIZE;
        delete process.env.RJ_SESSION_EVENT_ROLLUP_CONCURRENCY;
        delete process.env.RJ_SESSION_EVENT_ROLLUP_DELAY_MS;
        delete process.env.RJ_SESSION_EVENT_ROLLUP_SWEEP_ENABLED;
        selectResults.length = 0;
        selectProjectionArgs.length = 0;
        getJobMock.mockResolvedValue(null);
        existsMock.mockResolvedValue(0);
        setMock.mockResolvedValue('OK');
    });

    it('bounds lookup execution and propagates cancellation for queue retry', async () => {
        const timeout = Object.assign(new Error('statement timeout'), { code: '57014' });
        selectResults.push(timeout);
        await expect(processSessionEventRollupBatch('session-1')).rejects.toBe(timeout);
        expect(executeMock).toHaveBeenCalledWith("SET LOCAL statement_timeout = '10s'");
        expect(processEventsArtifactMock).not.toHaveBeenCalled();
    });

    it('inlines the partial-index predicate values so generic plans still match the pending index', async () => {
        const { and, eq } = await import('drizzle-orm');
        selectResults.push([]);
        await processSessionEventRollupBatch('session-1');

        const predicateArgs = (and as any).mock.calls.at(-1) as unknown[];
        expect(predicateArgs).toContain(" = 'events'");
        expect(predicateArgs).toContain(" = 'ready'");
        const eqValues = (eq as any).mock.calls.map((call: unknown[]) => call[1]);
        expect(eqValues).not.toContain('events');
        expect(eqValues).not.toContain('ready');
        expect(eqValues).toContain('session-1');
    });

    it('builds one coalesced job id per session', () => {
        expect(buildSessionEventRollupJobId('session-1', 100_000, 2_000))
            .toBe('session-event-rollup-session-1');
        expect(buildSessionEventRollupJobId('session-1', 102_000, 2_000))
            .toBe('session-event-rollup-session-1');
    });

    it('bounds env values', () => {
        expect(resolveSessionEventRollupDelayMs('50')).toBe(500);
        expect(resolveSessionEventRollupDelayMs('120000')).toBe(60000);
        expect(resolveSessionEventRollupDelayMs('bad')).toBe(60000);
        expect(resolveSessionEventRollupConcurrency('0')).toBe(1);
        expect(resolveSessionEventRollupConcurrency('128')).toBe(64);
        expect(resolveSessionEventRollupConcurrency('bad')).toBe(48);
        expect(resolveSessionEventRollupBatchSize('0')).toBe(1);
        expect(resolveSessionEventRollupBatchSize('1000')).toBe(250);
        expect(resolveSessionEventRollupBatchSize('bad')).toBe(250);
        expect(shouldSweepPendingSessionEventRollups()).toBe(false);
        expect(shouldSweepPendingSessionEventRollups('true')).toBe(true);
        expect(shouldSweepPendingSessionEventRollups('1')).toBe(true);
        expect(shouldSweepPendingSessionEventRollups('off')).toBe(false);
    });

    it('enqueues a delayed session event rollup job', async () => {
        const queued = await enqueueSessionEventRollupJob('session-1', {
            delayMs: 2_000,
            nowMs: 100_000,
        });

        expect(queued).toBe(true);
        expect(addMock).toHaveBeenCalledWith(
            'session-event-rollup',
            { sessionId: 'session-1' },
            {
                delay: 2_000,
                jobId: 'session-event-rollup-session-1',
            },
        );
    });

    it('moves a verified purchase to the front without a second job or removing history', async () => {
        const job = {
            getState: vi.fn(async () => 'delayed'),
            remove: vi.fn(), promote: vi.fn(), changePriority: vi.fn(),
        };
        getJobMock.mockResolvedValueOnce(job);
        expect(await enqueueSessionEventRollupJob('session-1', { expedite: true })).toBe(false);
        expect(job.promote).toHaveBeenCalledOnce();
        expect(job.changePriority).toHaveBeenCalledWith({ priority: 0, lifo: true });
        expect(job.remove).not.toHaveBeenCalled();
        expect(addMock).not.toHaveBeenCalled();
    });

    it('keeps active work intact and tolerates a race with a worker', async () => {
        const job = {
            getState: vi.fn(async () => 'active'), remove: vi.fn(), promote: vi.fn(),
            changePriority: vi.fn(async () => { throw new Error('already processed'); }),
        };
        getJobMock.mockResolvedValueOnce(job);
        await enqueueSessionEventRollupJob('session-2', { expedite: true });
        expect(job.changePriority).not.toHaveBeenCalled();
        job.getState.mockResolvedValue('waiting');
        getJobMock.mockResolvedValueOnce(job);
        expect(await enqueueSessionEventRollupJob('session-2', { expedite: true })).toBe(false);
        expect(job.changePriority).toHaveBeenCalledOnce();
        expect(job.promote).not.toHaveBeenCalled();
        expect(job.remove).not.toHaveBeenCalled();
        expect(addMock).not.toHaveBeenCalled();
    });

    it('avoids a linear list search in a severely backlogged queue', async () => {
        const job = { getState: async () => 'waiting', changePriority: vi.fn(), remove: vi.fn() };
        waitingCount.mockResolvedValueOnce(50_001);
        getJobMock.mockResolvedValueOnce(job);
        await enqueueSessionEventRollupJob('session-2', { expedite: true });
        expect(job.changePriority).not.toHaveBeenCalled();
        expect(job.remove).not.toHaveBeenCalled();
        expect(addMock).not.toHaveBeenCalled();
    });

    it('puts a new expedited job first using the same id and no wait', async () => {
        getJobMock.mockResolvedValueOnce(null);
        await enqueueSessionEventRollupJob('session-3', { expedite: true });
        expect(addMock).toHaveBeenCalledWith('session-event-rollup', { sessionId: 'session-3' },
            { delay: 0, lifo: true, jobId: 'session-event-rollup-session-3' });
    });

    it('marks a dirty flag but skips enqueue when a live session job exists', async () => {
        getJobMock.mockResolvedValue({
            getState: vi.fn(async () => 'waiting'),
            remove: vi.fn(async () => undefined),
        });

        const queued = await enqueueSessionEventRollupJob('session-1');

        expect(queued).toBe(false);
        expect(setMock).toHaveBeenCalledWith(
            'dirty:session-event-rollup:session-1',
            '1',
            'PX',
            expect.any(Number),
        );
        expect(addMock).not.toHaveBeenCalled();
    });

    it('processes a bounded batch and marks artifacts rolled up after event processing', async () => {
        selectResults.push([
            { endpointId: 'endpoint-1', id: 'artifact-1', s3ObjectKey: 'artifact-1.json.gz' },
            { endpointId: 'endpoint-1', id: 'artifact-2', s3ObjectKey: 'artifact-2.json.gz' },
        ]);
        selectResults.push([{
            metrics: { sessionId: 'session-1', eventsSizeBytes: 0 },
            session: { id: 'session-1', projectId: 'project-1' },
        }]);

        const result = await processSessionEventRollupBatch('session-1', 1);

        expect(result).toEqual({ hasMore: true, processed: 1 });
        expect(downloadFromS3ForArtifactMock).toHaveBeenCalledWith(
            'project-1',
            'artifact-1.json.gz',
            'endpoint-1',
        );
        expect(processEventsArtifactMock).toHaveBeenCalledWith(
            expect.objectContaining({ artifactId: 'artifact-1', kind: 'events', sessionId: 'session-1' }),
            expect.objectContaining({ id: 'session-1' }),
            expect.objectContaining({ sessionId: 'session-1' }),
            'project-1',
            expect.any(Buffer),
            expect.any(Object),
            { recomputeMobileFrustrationCounts: false, deferRollupCommit: true },
        );
        expect(updateSetMock).toHaveBeenCalledWith({
            eventRollupProcessedAt: expect.any(Date),
        });
    });

    const artifact = { endpointId: 'ep', id: 'artifact-first', s3ObjectKey: 'first.json.gz' };
    const session = { id: 'session-1', projectId: 'project-1', status: 'processing' };

    it('uses database defaults returned on first insert and the same narrow projection for each read', async () => {
        selectResults.push([artifact], [{ session, metrics: null }]);
        const created = { sessionId: session.id, eventsSizeBytes: 0, apiTotalCount: 0 };
        returningMetricsMock.mockResolvedValueOnce([created]);
        expect(await processSessionEventRollupBatch(session.id)).toEqual({ processed: 1, hasMore: false });
        expect(insertValuesMock).toHaveBeenCalledWith({ sessionId: session.id });
        expect(selectProjectionArgs).toHaveLength(2);
        expect(returningMetricsMock).toHaveBeenCalledWith(selectProjectionArgs[1].metrics);
        expect(Object.keys(selectProjectionArgs[1].metrics).sort()).toEqual([
            'apiAvgResponseMs', 'apiErrorCount', 'apiSuccessCount', 'apiTotalCount', 'customEventCount',
            'deadTapCount', 'errorCount', 'eventsSizeBytes', 'gestureCount', 'inputCount', 'rageTapCount',
            'screensVisited', 'scrollCount', 'sessionId', 'touchCount',
        ]);
        expect(processEventsArtifactMock).toHaveBeenCalledWith(
            expect.anything(), session, created, session.projectId,
            expect.any(Buffer), expect.anything(), expect.anything(),
        );
    });

    it('reads the winning metrics and session after losing a concurrent insert', async () => {
        const winner = { ...session, userDisplayId: 'another-writer' };
        const metrics = { sessionId: session.id, eventsSizeBytes: 928, touchCount: 7 };
        selectResults.push([artifact], [{ session, metrics: null }], [{ session: winner, metrics }]);
        returningMetricsMock.mockResolvedValueOnce([]);
        await processSessionEventRollupBatch(session.id);
        expect(insertValuesMock).toHaveBeenCalledTimes(1);
        expect(processEventsArtifactMock).toHaveBeenCalledWith(
            expect.anything(), winner, metrics, session.projectId,
            expect.any(Buffer), expect.anything(), expect.anything(),
        );
    });

    it('retries before download or commit if no metrics are visible after a conflict', async () => {
        selectResults.push([artifact], [{ session, metrics: null }], [{ session, metrics: null }]);
        returningMetricsMock.mockResolvedValueOnce([]);
        await expect(processSessionEventRollupBatch(session.id)).rejects.toThrow('Session metrics missing');
        expect(downloadFromS3ForArtifactMock).not.toHaveBeenCalled();
        expect(updateSetMock).not.toHaveBeenCalled();
    });

    it.each([false, true])('honors immutability during recovery, including a concurrent close (%s)', async closedDuringInsert => {
        const closed = { session: { ...session, status: 'deleted' }, metrics: null };
        selectResults.push([artifact]);
        if (closedDuringInsert) {
            selectResults.push([{ session, metrics: null }]);
            returningMetricsMock.mockResolvedValueOnce([]);
        }
        selectResults.push([closed]);
        expect(await processSessionEventRollupBatch(session.id, 1, true)).toEqual({ processed: 0, hasMore: false });
        expect(insertValuesMock).toHaveBeenCalledTimes(closedDuringInsert ? 1 : 0);
        expect(processEventsArtifactMock).not.toHaveBeenCalled();
        expect(downloadFromS3ForArtifactMock).not.toHaveBeenCalled();
    });

    it('avoids redundant metrics inserts while refreshing mutable context for every artifact', async () => {
        selectResults.push([
            { endpointId: 'endpoint-1', id: 'artifact-1', s3ObjectKey: 'artifact-1.json.gz' },
            { endpointId: 'endpoint-1', id: 'artifact-2', s3ObjectKey: 'artifact-2.json.gz' },
        ]);
        selectResults.push([{
            metrics: { sessionId: 'session-1', eventsSizeBytes: 0 },
            session: { id: 'session-1', projectId: 'project-1', userDisplayId: null },
        }]);
        selectResults.push([{
            metrics: { sessionId: 'session-1', eventsSizeBytes: 10 },
            session: { id: 'session-1', projectId: 'project-1', userDisplayId: 'user-1' },
        }]);

        const result = await processSessionEventRollupBatch('session-1', 2);

        expect(result).toEqual({ hasMore: false, processed: 2 });
        expect(insertValuesMock).not.toHaveBeenCalled();
        expect(processEventsArtifactMock).toHaveBeenCalledTimes(2);
        const processCalls = processEventsArtifactMock.mock.calls as unknown as any[][];
        expect(processCalls[1]?.[1]).toEqual(
            expect.objectContaining({ userDisplayId: 'user-1' }),
        );
        expect(selectProjectionArgs[1]?.session).not.toHaveProperty('events');
        expect(selectProjectionArgs[1]?.session).toEqual(expect.objectContaining({
            id: 'sessions.id',
            projectId: 'sessions.project_id',
            startedAt: 'sessions.started_at',
        }));
    });

    it('recovers old files once per session without touching live jobs or their diagnostics', async () => {
        const old = new Date(Date.now() - 10 * 60_000);
        selectResults.push([
            { id: 'f1', sessionId: 's1', createdAt: old },
            { id: 'f2', sessionId: 's1', createdAt: old },
            { id: 'f3', sessionId: 's2', createdAt: old },
            { id: 'f4', sessionId: 's3', createdAt: new Date() },
            { id: 'f5', sessionId: 's4', createdAt: old },
        ]);
        const failed = { getState: vi.fn(async () => 'failed'), remove: vi.fn() };
        getJobMock.mockResolvedValueOnce(failed).mockResolvedValueOnce(null)
            .mockResolvedValueOnce({ getState: async () => 'active' })
            .mockResolvedValueOnce(null).mockResolvedValueOnce({});
        expect(await queuePendingSessionEventRollups(100)).toBe(1);
        expect(executeMock).toHaveBeenCalledWith("SET LOCAL statement_timeout = '2s'");
        expect(failed.remove).not.toHaveBeenCalled();
        expect(addMock).toHaveBeenCalledOnce();
        expect(addMock).toHaveBeenCalledWith('session-event-rollup', { sessionId: 's1' },
            { jobId: 'session-event-recovery-f1' });
    });

    it('allows a recovery timeout without failing the rest of reconciliation', async () => {
        selectResults.push(new Error('statement timeout'));
        expect(await queuePendingSessionEventRollups(100)).toBe(0);
        expect(addMock).not.toHaveBeenCalled();
    });

    it('leaves the broad pending rollup sweep disabled unless explicitly enabled', async () => {
        process.env.RJ_SESSION_EVENT_ROLLUP_SWEEP_ENABLED = 'off';
        selectResults.push([{ sessionId: 'session-1' }]);
        expect(await queuePendingSessionEventRollups(100)).toBe(0);
        expect(addMock).not.toHaveBeenCalled();

        process.env.RJ_SESSION_EVENT_ROLLUP_SWEEP_ENABLED = 'true';
        expect(await queuePendingSessionEventRollups(100)).toBe(1);
        expect(addMock).toHaveBeenCalledWith(
            'session-event-rollup',
            { sessionId: 'session-1' },
            expect.objectContaining({ delay: 60_000 }),
        );
    });

    it('requeues and sends session effects from the worker processor', async () => {
        process.env.RJ_SESSION_EVENT_ROLLUP_BATCH_SIZE = '1';
        selectResults.push([
            { endpointId: null, id: 'artifact-1', s3ObjectKey: 'artifact-1.json.gz' },
            { endpointId: null, id: 'artifact-2', s3ObjectKey: 'artifact-2.json.gz' },
        ]);
        selectResults.push([{
            metrics: { sessionId: 'session-1', eventsSizeBytes: 0 },
            session: { id: 'session-1', projectId: 'project-1' },
        }]);

        await processSessionEventRollupJobFromBullMQ({
            attemptsMade: 0,
            data: { sessionId: 'session-1' },
            id: 'job-1',
        } as any);

        expect(setMock).toHaveBeenCalled();
        expect(enqueueSessionEffectsJobMock).toHaveBeenCalledWith('session-1');
        expect(addMock).toHaveBeenCalledWith(
            'session-event-rollup',
            { sessionId: 'session-1' },
            expect.objectContaining({ delay: 1_000 }),
        );
        expect(evalMock).toHaveBeenCalled();
    });

    it('starts a BullMQ worker with configured concurrency', () => {
        const worker = startSessionEventRollupWorker();

        expect(createArtifactBullWorkerMock).toHaveBeenCalledWith(
            'rj-session-event-rollup',
            processSessionEventRollupJobFromBullMQ,
            48,
        );
        expect(worker.close).toBe(closeMock);
    });
});
