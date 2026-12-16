import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    and: vi.fn((...args) => ({ args })),
    desc: vi.fn((...args) => ({ args })),
    eq: vi.fn((...args) => ({ args })),
    inArray: vi.fn((...args) => ({ args })),
    isNull: vi.fn((...args) => ({ args })),
    lte: vi.fn((...args) => ({ args })),
    or: vi.fn((...args) => ({ args })),
    sql: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values })),
    enqueueArtifactJob: vi.fn(async () => true),
    enqueueSessionEventRollupJob: vi.fn(),
    verifyStoredEvent: vi.fn(),
    claimRevenueRollupSlot: vi.fn(),
    ensureArtifactFlushJob: vi.fn(async () => true),
    removeArtifactJobIfQueued: vi.fn(async () => undefined),
    db: {
        select: vi.fn(),
        insert: vi.fn(),
        update: vi.fn(),
    },
    recordingArtifacts: {
        id: 'recording_artifacts.id',
        uploadCompletedAt: 'recording_artifacts.upload_completed_at',
        endpointId: 'recording_artifacts.endpoint_id',
        s3ObjectKey: 'recording_artifacts.s3_object_key',
        sessionId: 'recording_artifacts.session_id',
        clientUploadId: 'recording_artifacts.client_upload_id',
        status: 'recording_artifacts.status',
    } as any,
    sessions: {
        id: 'sessions.id',
        projectId: 'sessions.project_id',
    } as any,
    markSessionIngestActivity: vi.fn(),
    reconcileSessionState: vi.fn(),
    logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
    },
    getObjectSizeBytesForArtifact: vi.fn(),
    inspectArtifactObject: vi.fn(),
}));

vi.mock('drizzle-orm', () => ({
    and: mocks.and,
    desc: mocks.desc,
    eq: mocks.eq,
    inArray: mocks.inArray,
    isNull: mocks.isNull,
    lte: mocks.lte,
    or: mocks.or,
    sql: mocks.sql,
}));

vi.mock('../db/client.js', () => ({
    db: mocks.db,
    recordingArtifacts: mocks.recordingArtifacts,
    sessions: mocks.sessions,
}));

vi.mock('../services/sessionReconciliation.js', () => ({
    markSessionIngestActivity: mocks.markSessionIngestActivity,
    reconcileSessionState: mocks.reconcileSessionState,
}));

vi.mock('../logger.js', () => ({
    logger: mocks.logger,
}));

vi.mock('../db/s3.js', () => ({
    getObjectSizeBytesForArtifact: mocks.getObjectSizeBytesForArtifact,
    inspectArtifactObject: mocks.inspectArtifactObject,
}));

vi.mock('../services/ingestRevenueHint.js', () => ({
    revenueNamesForUpload: () => ['purchase_completed'],
    claimRevenueRollupSlot: mocks.claimRevenueRollupSlot,
}));
vi.mock('../services/verifyStoredEvent.js', () => ({
    canVerifyStoredEvent: (body?: Buffer) => Boolean(body),
    verifyStoredEvent: mocks.verifyStoredEvent,
}));
vi.mock('../services/sessionEventRollupQueue.js', () => ({
    enqueueSessionEventRollupJob: mocks.enqueueSessionEventRollupJob,
}));

vi.mock('../services/artifactBullQueue.js', () => ({
    enqueueArtifactJob: mocks.enqueueArtifactJob,
    ensureArtifactFlushJob: mocks.ensureArtifactFlushJob,
    removeArtifactJobIfQueued: mocks.removeArtifactJobIfQueued,
    getIngestQueueCounts: vi.fn(async () => ({ waiting: 0, delayed: 0, active: 0, failed: 0 })),
    getReplayQueueCounts: vi.fn(async () => ({ waiting: 0, delayed: 0, active: 0, failed: 0 })),
    getFlushQueueCounts: vi.fn(async () => ({ waiting: 0, delayed: 0, active: 0, failed: 0 })),
}));

import {
    queueRecoverableArtifacts,
    recoverStalePendingReplayArtifacts,
    abandonExpiredPendingArtifacts,
    markArtifactBuffered,
    markArtifactUploadStored,
    markArtifactUploadInterrupted,
    completeArtifactUpload,
    prepareReplayArtifactForUpload,
    registerPendingArtifact,
} from '../services/ingestArtifactLifecycle.js';

function queueJoinedSelectResult(result: any) {
    queueJoinedSelectRows(result ? [result] : []);
}

function queueJoinedSelectRows(result: any[]) {
    mocks.db.select.mockImplementationOnce(() => ({
        from: vi.fn(() => ({
            innerJoin: vi.fn(() => ({
                where: vi.fn(() => {
                    const chain = {
                        limit: vi.fn(async () => result),
                        orderBy: vi.fn(() => ({
                            limit: vi.fn(async () => result),
                        })),
                    };

                    return chain;
                }),
            })),
        })),
    }));
}

function simpleSelectResult(result: any[] = []) {
    mocks.db.select.mockImplementationOnce(() => ({
        from: vi.fn(() => ({
            where: vi.fn(() => ({
                limit: vi.fn(async () => result),
            })),
        })),
    }));
}

function mockAbandonedIds(ids: string[]) {
    mocks.db.update.mockImplementation(() => ({
        set: vi.fn(() => ({
            where: vi.fn(() => ({
                returning: vi.fn(async () => ids.map((id) => ({ id }))),
            })),
        })),
    }));
}

describe('ingestArtifactLifecycle', () => {
    beforeEach(() => {
        vi.clearAllMocks();

        mocks.db.update.mockImplementation((table: unknown) => ({
            set: vi.fn((payload) => ({
                where: vi.fn(async () => ({ table, payload })),
            })),
        }));

        mocks.db.insert.mockImplementation(() => ({
            values: vi.fn((payload) => ({
                returning: vi.fn(async () => [{
                    id: 'artifact_new',
                    status: 'pending',
                    ...payload,
                }]),
            })),
        }));
        mocks.getObjectSizeBytesForArtifact.mockReset();
        mocks.inspectArtifactObject.mockReset();
    });

    it.each(['events', 'crashes', 'anrs', 'screenshots', 'hierarchy', 'rrweb'])(
        'returns only the upload fields for a new %s presign',
        async kind => {
            const row = {
                id: 'artifact', clientUploadId: 'client', s3ObjectKey: 'bucket/object', endpointId: 'store', status: 'pending',
            };
            const returning = vi.fn(async () => [row]);
            const values = vi.fn(() => ({ returning }));
            mocks.db.insert.mockReturnValueOnce({ values });
            const result = await registerPendingArtifact({
                kind, sessionId: 's', clientUploadId: row.clientUploadId,
                endpointId: row.endpointId, s3ObjectKey: row.s3ObjectKey, declaredSizeBytes: 42,
                prefetchedSession: { id: 's', projectId: 'p', status: 'processing' },
            });
            expect(values).toHaveBeenCalledWith(expect.objectContaining({
                kind, sessionId: 's', declaredSizeBytes: 42, status: 'pending',
            }));
            expect(returning).toHaveBeenCalledExactlyOnceWith({
                id: mocks.recordingArtifacts.id, clientUploadId: mocks.recordingArtifacts.clientUploadId,
                s3ObjectKey: mocks.recordingArtifacts.s3ObjectKey, endpointId: mocks.recordingArtifacts.endpointId,
                status: mocks.recordingArtifacts.status,
            });
            expect(result).toEqual(row);
            expect(mocks.db.select).not.toHaveBeenCalled();
        },
    );

    describe('native event upload retry', () => {
        const session = { id: 'session_1', projectId: 'project_1', status: 'processing' };
        const params = {
            projectId: 'project_1', sessionId: 'session_1', kind: 'events', clientUploadId: 'batch_session_1_events_2_e1',
            s3ObjectKey: 'another-key', endpointId: 'new-endpoint', declaredSizeBytes: 234,
            reuseEventUpload: true, prefetchedSession: session,
        };
        const existing = {
            id: 'winner', kind: 'events', clientUploadId: params.clientUploadId, sessionId: session.id,
            s3ObjectKey: 'winner-key', endpointId: 'winner-store', declaredSizeBytes: 234, status: 'pending',
        };
        function insertResult(rows: unknown[]) {
            const onConflictDoNothing = vi.fn(() => ({ returning: async () => rows }));
            mocks.db.insert.mockReturnValueOnce({ values: () => ({ onConflictDoNothing }) });
            return onConflictDoNothing;
        }

        it('uses one insert on the first attempt with the client upload ID as conflict target', async () => {
            const conflict = insertResult([existing]);
            await expect(registerPendingArtifact(params)).resolves.toEqual(existing);
            expect(conflict).toHaveBeenCalledWith({ target: 'recording_artifacts.client_upload_id' });
            expect(mocks.db.select).not.toHaveBeenCalled();
        });

        it.each(['pending', 'buffered', 'uploaded', 'ready'])('keeps the %s winner intact', async (status) => {
            insertResult([]);
            const artifact = { ...existing, status };
            queueJoinedSelectRows([{ artifact, session }]);
            await expect(registerPendingArtifact(params)).resolves.toEqual(artifact);
            expect(mocks.db.update).not.toHaveBeenCalled();
            expect(mocks.db.insert).toHaveBeenCalledTimes(1);
            expect(mocks.removeArtifactJobIfQueued).not.toHaveBeenCalled();
        });

        it.each([
            { sessionId: 'another' }, { kind: 'screenshots' }, { declaredSizeBytes: 99 },
            { clientUploadId: 'another' }, { status: 'abandoned' }, { status: 'failed' },
        ])('never signs an unsafe winner (%j)', async (change) => {
            insertResult([]);
            queueJoinedSelectRows([{ artifact: { ...existing, ...change }, session }]);
            await expect(registerPendingArtifact(params)).rejects.toThrow(/conflict/i);
            expect(mocks.db.update).not.toHaveBeenCalled();
        });

        it.each([null, { ...session, id: 'another' }, { ...session, projectId: 'another' },
            { ...session, recordingDeleted: true }, { ...session, isReplayExpired: true },
        ])('rechecks session ownership and eligibility after a conflict (%j)', async (owner) => {
            insertResult([]);
            queueJoinedSelectRows(owner ? [{ artifact: existing, session: owner }] : []);
            await expect(registerPendingArtifact(params)).rejects.toThrow(/closed|conflict/i);
            expect(mocks.db.update).not.toHaveBeenCalled();
        });
    });

    it('reconciles sessions when expired pending replay artifacts are abandoned', async () => {
        queueJoinedSelectRows([
            {
                id: 'artifact_screenshot',
                sessionId: 'session_1',
                kind: 'screenshots',
                clientUploadId: 'seg_session_1_screenshots_1000_na',
                s3ObjectKey: 'tenant/team/project/session/screenshots/1000.tar.gz',
            },
            {
                id: 'artifact_events',
                sessionId: 'session_1',
                kind: 'events',
                clientUploadId: 'batch_session_1_events_0',
                s3ObjectKey: 'tenant/team/project/session/events/events_0.json.gz',
            },
        ]);

        mocks.inspectArtifactObject.mockResolvedValue({ status: 'missing' });
        mockAbandonedIds(['artifact_screenshot', 'artifact_events']);
        const count = await abandonExpiredPendingArtifacts(10);

        expect(count).toBe(2);
        expect(mocks.removeArtifactJobIfQueued).toHaveBeenCalledWith('artifact_screenshot', 'screenshots');
        expect(mocks.removeArtifactJobIfQueued).toHaveBeenCalledWith('artifact_events', 'events');
        expect(mocks.reconcileSessionState).toHaveBeenCalledTimes(1);
        expect(mocks.reconcileSessionState).toHaveBeenCalledWith('session_1');
    });

    it('recovers an event PUT whose database acknowledgement was interrupted', async () => {
        const artifact = {
            id: 'stored', sessionId: 'session', status: 'pending', kind: 'events',
            s3ObjectKey: 'event-key', endpointId: 'primary',
        };
        queueJoinedSelectRows([artifact, { ...artifact, id: 'unknown' }]);
        mocks.inspectArtifactObject
            .mockResolvedValueOnce({ status: 'present', sizeBytes: 123 })
            .mockResolvedValueOnce({ status: 'unknown' });
        queueJoinedSelectResult({ artifact, session: { id: 'session', projectId: 'project', status: 'processing' } });
        mockAbandonedIds(['stored']);
        expect(await abandonExpiredPendingArtifacts()).toBe(0);
        expect(mocks.enqueueArtifactJob).toHaveBeenCalledWith(expect.objectContaining({
            artifactId: 'stored', projectId: 'project', kind: 'events',
        }));
        expect(mocks.removeArtifactJobIfQueued).not.toHaveBeenCalled();
    });

    it('does not resurrect a pending object if its registration changed during inspection', async () => {
        const artifact = { id: 'conflict', sessionId: 'session', status: 'pending', kind: 'events', s3ObjectKey: 'new' };
        queueJoinedSelectResult({ artifact, session: { id: 'session', projectId: 'project', status: 'processing' } });
        const result = await markArtifactUploadStored({
            artifactId: 'conflict', onlyIfPending: true, expectedObjectKey: 'previous', sizeBytes: 100,
        });
        expect(result.ignored).toBe(true);
        expect(mocks.db.update).not.toHaveBeenCalled();
        expect(mocks.enqueueArtifactJob).not.toHaveBeenCalled();
    });

    it('preserves existing objects and unavailable storage results during abandonment', async () => {
        queueJoinedSelectRows(['present', 'unknown', 'missing'].map((id) => ({
            id, sessionId: 'session_1', kind: 'screenshots', projectId: 'project_1',
            s3ObjectKey: id, endpointId: 'endpoint_1',
        })));
        mocks.inspectArtifactObject
            .mockResolvedValueOnce({ status: 'present', sizeBytes: 2048 })
            .mockResolvedValueOnce({ status: 'unknown' })
            .mockResolvedValueOnce({ status: 'missing' });
        mockAbandonedIds(['missing']);

        expect(await abandonExpiredPendingArtifacts()).toBe(1);
        expect(mocks.removeArtifactJobIfQueued).toHaveBeenCalledTimes(1);
        expect(mocks.removeArtifactJobIfQueued).toHaveBeenCalledWith('missing', 'screenshots');
    });

    it('does not remove jobs when an upload completes before abandonment updates it', async () => {
        queueJoinedSelectRows([{
            id: 'racing', sessionId: 'session_1', kind: 'screenshots', projectId: 'project_1',
            s3ObjectKey: 'key', endpointId: 'endpoint_1',
        }]);
        mocks.inspectArtifactObject.mockResolvedValue({ status: 'missing' });
        mockAbandonedIds([]);

        expect(await abandonExpiredPendingArtifacts()).toBe(0);
        expect(mocks.removeArtifactJobIfQueued).not.toHaveBeenCalled();
        expect(mocks.reconcileSessionState).not.toHaveBeenCalled();
        expect(mocks.and).toHaveBeenCalledWith(
            expect.anything(),
            mocks.eq(mocks.recordingArtifacts.status, 'pending'),
            mocks.isNull(mocks.recordingArtifacts.uploadCompletedAt),
        );
    });

    describe('replay reservations', () => {
        const session = { id: 'session_1', projectId: 'project_1', status: 'processing' };
        const params = {
            projectId: session.projectId, sessionId: session.id, kind: 'rrweb',
            clientUploadId: 'seg_session_1_rrweb_1000_na', s3ObjectKey: 'new/key',
            endpointId: 'new-store', declaredSizeBytes: 256, prefetchedSession: session,
        };
        const winner = {
            id: 'winner', clientUploadId: params.clientUploadId, kind: params.kind,
            sessionId: session.id, s3ObjectKey: 'initial/key', endpointId: 'first-store',
            declaredSizeBytes: 256, status: 'pending',
        };

        const queueInsert = (rows: unknown[]) => {
            const returning = vi.fn(async () => rows);
            const onConflictDoNothing = vi.fn(() => ({ returning }));
            mocks.db.insert.mockReturnValueOnce({ values: () => ({ onConflictDoNothing }) });
            return onConflictDoNothing;
        };

        it('inserts a new reservation with the client upload ID as the conflict target', async () => {
            queueJoinedSelectResult(null);
            const target = queueInsert([winner]);
            const result = await prepareReplayArtifactForUpload(params);
            expect(result).toMatchObject({ artifact: winner, action: 'created', alreadyCompleted: false });
            expect(target).toHaveBeenCalledWith({ target: mocks.recordingArtifacts.clientUploadId });
            expect(mocks.db.select).toHaveBeenCalledTimes(1);
        });

        it.each(['pending', 'buffered', 'uploaded', 'ready'])('preserves a concurrent %s winner', async status => {
            queueJoinedSelectResult(null);
            const target = queueInsert([]);
            const stored = { ...winner, status };
            queueJoinedSelectResult({ session, artifact: stored });
            const result = await prepareReplayArtifactForUpload(params);
            expect(target).toHaveBeenCalledOnce();
            expect(result.artifact).toEqual(stored);
            expect(result.action).toBe(status === 'ready' ? 'skip' : 'reused');
            expect(mocks.markSessionIngestActivity).toHaveBeenCalledTimes(1);
            expect(mocks.db.update).not.toHaveBeenCalled();
        });

        it.each([
            null,
            { session: { ...session, projectId: 'other' }, artifact: winner },
            { session: { ...session, id: 'other' }, artifact: winner },
            { session, artifact: { ...winner, kind: 'events' } },
            { session, artifact: { ...winner, declaredSizeBytes: 512 } },
            { session, artifact: { ...winner, clientUploadId: 'other' } },
        ])('rejects missing or inconsistent retry targets', async current => {
            queueJoinedSelectResult(null);
            queueInsert([]);
            queueJoinedSelectResult(current);
            await expect(prepareReplayArtifactForUpload(params)).rejects.toThrow('Replay upload conflict');
            expect(mocks.db.update).not.toHaveBeenCalled();
        });

        it('preserves the no-write rule if a concurrent retry already reopened the row', async () => {
            queueJoinedSelectResult({ session, artifact: { ...winner, status: 'failed' } });
            const returning = vi.fn(async () => []);
            mocks.db.update.mockReturnValueOnce({ set: () => ({ where: () => ({ returning }) }) });
            await expect(prepareReplayArtifactForUpload(params)).rejects.toThrow('changed during retry');
            expect(mocks.eq).toHaveBeenCalledWith(mocks.recordingArtifacts.status, 'failed');
            expect(returning).toHaveBeenCalledOnce();
        });

        it('propagates unrelated database errors without another lookup', async () => {
            queueJoinedSelectResult(null);
            const fail = new Error('storage unavailable');
            mocks.db.insert.mockImplementationOnce(() => { throw fail; });
            await expect(prepareReplayArtifactForUpload(params)).rejects.toBe(fail);
            expect(mocks.db.select).toHaveBeenCalledOnce();
        });
    });

    it('skips replay upload when the segment is already ready', async () => {
        queueJoinedSelectResult({
            artifact: {
                id: 'artifact_ready',
                status: 'ready',
                kind: 'screenshots',
                clientUploadId: 'seg_session_1_screenshots_1000_na',
            },
            session: {
                id: 'session_1',
                projectId: 'project_1',
            },
        });

        const result = await prepareReplayArtifactForUpload({
            projectId: 'project_1',
            sessionId: 'session_1',
            kind: 'screenshots',
            s3ObjectKey: 'tenant/team/project/session/screenshots/1000.tar.gz',
            endpointId: 'endpoint_1',
            clientUploadId: 'seg_session_1_screenshots_1000_na',
            declaredSizeBytes: 128,
            timestamp: 1000,
            startTime: 1000,
            endTime: null,
            frameCount: 1,
        });

        expect(result.action).toBe('skip');
        expect(result.alreadyCompleted).toBe(true);
        expect(mocks.db.insert).not.toHaveBeenCalled();
        expect(mocks.markSessionIngestActivity).not.toHaveBeenCalled();
    });

    it('reuses an uploaded replay artifact instead of creating a duplicate row', async () => {
        queueJoinedSelectResult({
            artifact: {
                id: 'artifact_uploaded',
                status: 'uploaded',
                kind: 'screenshots',
                clientUploadId: 'seg_session_1_screenshots_1000_na',
            },
            session: {
                id: 'session_1',
                projectId: 'project_1',
            },
        });

        const result = await prepareReplayArtifactForUpload({
            projectId: 'project_1',
            sessionId: 'session_1',
            kind: 'screenshots',
            s3ObjectKey: 'tenant/team/project/session/screenshots/1000.tar.gz',
            endpointId: 'endpoint_1',
            clientUploadId: 'seg_session_1_screenshots_1000_na',
            declaredSizeBytes: 256,
            timestamp: 1000,
            startTime: 1000,
            endTime: null,
            frameCount: 4,
        });

        expect(result.action).toBe('reused');
        expect(mocks.db.insert).not.toHaveBeenCalled();
        expect(mocks.db.update).not.toHaveBeenCalled();
    });

    it('reopens an abandoned replay artifact for retry and clears upload state', async () => {
        const updateCalls: Array<{ table: unknown; payload: any }> = [];
        mocks.db.update.mockImplementation((table: unknown) => ({
            set: vi.fn((payload) => {
                updateCalls.push({ table, payload });
                return {
                    where: vi.fn(() => ({ returning: vi.fn(async () => [{ id: 'artifact_abandoned' }]) })),
                };
            }),
        }));

        queueJoinedSelectResult({
            artifact: {
                id: 'artifact_abandoned',
                status: 'abandoned',
                kind: 'hierarchy',
                clientUploadId: 'seg_session_1_hierarchy_1000_na',
                uploadCompletedAt: new Date('2026-03-29T10:00:00Z'),
                readyAt: new Date('2026-03-29T10:00:00Z'),
                verifiedAt: new Date('2026-03-29T10:00:00Z'),
                sizeBytes: 999,
            },
            session: {
                id: 'session_1',
                projectId: 'project_1',
            },
        });

        const result = await prepareReplayArtifactForUpload({
            projectId: 'project_1',
            sessionId: 'session_1',
            kind: 'hierarchy',
            s3ObjectKey: 'tenant/team/project/session/hierarchy/1000.json.gz',
            endpointId: 'endpoint_1',
            clientUploadId: 'seg_session_1_hierarchy_1000_na',
            declaredSizeBytes: 64,
            timestamp: 1000,
            startTime: 1000,
            endTime: null,
            frameCount: 1,
        });

        expect(result.action).toBe('reopened');
        expect(updateCalls).toHaveLength(1);
        expect(updateCalls[0]?.payload).toMatchObject({
            status: 'pending',
            uploadCompletedAt: null,
            readyAt: null,
            verifiedAt: null,
            sizeBytes: null,
        });
    });

    it('does not logically reopen a closed session for delayed replay artifact retries', async () => {
        queueJoinedSelectResult({
            artifact: {
                id: 'artifact_abandoned',
                status: 'abandoned',
                kind: 'hierarchy',
                clientUploadId: 'seg_session_1_hierarchy_1000_na',
            },
            session: {
                id: 'session_1',
                projectId: 'project_1',
                status: 'ready',
                endedAt: new Date('2026-04-10T12:01:01.000Z'),
            },
        });

        mockAbandonedIds(['artifact_abandoned']);
        await prepareReplayArtifactForUpload({
            projectId: 'project_1',
            sessionId: 'session_1',
            kind: 'hierarchy',
            s3ObjectKey: 'tenant/team/project/session/hierarchy/1000.json.gz',
            endpointId: 'endpoint_1',
            clientUploadId: 'seg_session_1_hierarchy_1000_na',
            declaredSizeBytes: 64,
            timestamp: 1000,
            startTime: 1000,
            endTime: null,
            frameCount: 1,
        });

        expect(mocks.markSessionIngestActivity).toHaveBeenCalledTimes(1);
        expect(mocks.markSessionIngestActivity.mock.calls[0]?.[0]).toBe('session_1');
        expect(mocks.markSessionIngestActivity.mock.calls[0]?.[1]).not.toMatchObject({ reopen: true });
    });

    it('registers delayed replay artifacts for closed sessions without clearing close timing', async () => {
        mocks.db.select.mockImplementationOnce(() => ({
            from: vi.fn(() => ({
                where: vi.fn(() => ({
                    limit: vi.fn(async () => [{
                        id: 'session_1',
                        projectId: 'project_1',
                        status: 'ready',
                        endedAt: new Date('2026-04-10T12:01:01.000Z'),
                    }]),
                })),
            })),
        }));

        await registerPendingArtifact({
            sessionId: 'session_1',
            kind: 'screenshots',
            s3ObjectKey: 'tenant/team/project/session/screenshots/1000.tar.gz',
            endpointId: 'endpoint_1',
            clientUploadId: 'seg_session_1_screenshots_1000_na',
            declaredSizeBytes: 128,
            timestamp: 1000,
            startTime: 1000,
            endTime: null,
            frameCount: 1,
        });

        expect(mocks.markSessionIngestActivity).toHaveBeenCalledTimes(1);
        expect(mocks.markSessionIngestActivity.mock.calls[0]?.[0]).toBe('session_1');
        expect(mocks.markSessionIngestActivity.mock.calls[0]?.[1]).not.toMatchObject({ reopen: true });
    });

    it('reopens a closed web session when a later same-session artifact arrives', async () => {
        mocks.db.select.mockImplementationOnce(() => ({
            from: vi.fn(() => ({
                where: vi.fn(() => ({
                    limit: vi.fn(async () => [{
                        id: 'session_1',
                        projectId: 'project_1',
                        platform: 'web',
                        status: 'ready',
                        endedAt: new Date('2026-04-10T12:01:01.000Z'),
                    }]),
                })),
            })),
        }));

        await registerPendingArtifact({
            sessionId: 'session_1',
            kind: 'rrweb',
            s3ObjectKey: 'tenant/team/project/session/rrweb/1770000080000.rrweb.json.gz',
            endpointId: 'endpoint_1',
            clientUploadId: 'seg_session_1_rrweb_1770000080000_1770000085000_na',
            declaredSizeBytes: 128,
            timestamp: Date.parse('2026-04-10T12:02:20.000Z'),
            startTime: Date.parse('2026-04-10T12:02:20.000Z'),
            endTime: Date.parse('2026-04-10T12:02:25.000Z'),
            frameCount: 4,
        });

        expect(mocks.markSessionIngestActivity).toHaveBeenCalledTimes(1);
        expect(mocks.markSessionIngestActivity.mock.calls[0]?.[0]).toBe('session_1');
        expect(mocks.markSessionIngestActivity.mock.calls[0]?.[1]).toMatchObject({ reopen: true });
    });

    it.each([
        ['events', 'pending'], ['events', 'buffered'], ['events', 'uploaded'], ['events', 'ready'],
        ['screenshots', 'buffered'], ['rrweb', 'uploaded'], ['hierarchy', 'ready'], ['events', 'failed'],
    ])('keeps %s %s intact when another upload disconnects', async (kind, status) => {
        queueJoinedSelectResult({
            artifact: { id: 'a', status, kind, uploadCompletedAt: ['ready', 'uploaded'].includes(status) ? new Date() : null },
            session: { id: 's', projectId: 'p' },
        });
        expect(await markArtifactUploadInterrupted({ artifactId: 'a', reason: 'relay_upload_aborted' }))
            .toMatchObject({ ignored: true });
        expect(mocks.db.update).not.toHaveBeenCalled();
        expect(mocks.removeArtifactJobIfQueued).not.toHaveBeenCalled();
        expect(mocks.markSessionIngestActivity).not.toHaveBeenCalled();
    });

    it('cannot abandon or cancel a replay that finished during the abort check', async () => {
        queueJoinedSelectResult({
            artifact: { id: 'a', status: 'pending', kind: 'screenshots', uploadCompletedAt: null },
            session: { id: 's', projectId: 'p' },
        });
        mockAbandonedIds([]);
        expect(await markArtifactUploadInterrupted({ artifactId: 'a', reason: 'relay_upload_aborted' }))
            .toMatchObject({ ignored: true });
        expect(mocks.eq).toHaveBeenCalledWith(mocks.recordingArtifacts.status, 'pending');
        expect(mocks.isNull).toHaveBeenCalledWith(mocks.recordingArtifacts.uploadCompletedAt);
        expect(mocks.removeArtifactJobIfQueued).not.toHaveBeenCalled();
        expect(mocks.markSessionIngestActivity).not.toHaveBeenCalled();
    });

    it.each(['failed', 'abandoned', 'uploaded', 'ready', 'buffered'])(
        'rechecks a lost claim before acknowledging a buffer that became %s', async status => {
            const session = { id: 's', status: 'processing', projectId: 'p' };
            const artifact = { id: 'a', status: 'pending', kind: 'events', sessionId: 's' };
            queueJoinedSelectResult({ artifact, session });
            queueJoinedSelectResult({ artifact: { ...artifact, status }, session });
            mockAbandonedIds([]);
            const result = await markArtifactBuffered('a');
            expect(result.ignored).toBe(['failed', 'abandoned'].includes(status));
            expect(result.buffered).toBe(status === 'buffered');
            expect(mocks.ensureArtifactFlushJob).toHaveBeenCalledTimes(status === 'buffered' ? 1 : 0);
        },
    );

    it('abandons a pending interrupted replay without removing a job', async () => {
        const updateCalls: Array<{ table: unknown; payload: any }> = [];
        mocks.db.update.mockImplementation((table: unknown) => ({
            set: vi.fn((payload) => {
                updateCalls.push({ table, payload });
                return {
                    where: vi.fn(() => ({ returning: async () => [{ id: 'artifact_pending' }] })),
                };
            }),
        }));

        queueJoinedSelectResult({
            artifact: {
                id: 'artifact_pending',
                status: 'pending',
                kind: 'screenshots',
                clientUploadId: 'seg_session_1_screenshots_1000_na',
                uploadCompletedAt: null,
            },
            session: {
                id: 'session_1',
                projectId: 'project_1',
            },
        });

        const result = await markArtifactUploadInterrupted({
            artifactId: 'artifact_pending',
            reason: 'relay_upload_aborted',
            errorMsg: 'Error: aborted',
        });

        expect(result).toMatchObject({
            ignored: false,
            sessionId: 'session_1',
            artifactId: 'artifact_pending',
            status: 'abandoned',
        });
        expect(updateCalls).toHaveLength(1);
        expect(updateCalls[0]?.table).toBe(mocks.recordingArtifacts);
        expect(updateCalls[0]?.payload).toMatchObject({
            status: 'abandoned',
        });
        expect(mocks.markSessionIngestActivity).toHaveBeenCalledWith(
            'session_1',
            expect.objectContaining({ reopen: true }),
        );
    });

    it('does not logically reopen a closed session when a delayed upload is interrupted', async () => {
        mockAbandonedIds(['artifact_pending']);
        queueJoinedSelectResult({
            artifact: {
                id: 'artifact_pending',
                status: 'pending',
                kind: 'screenshots',
                clientUploadId: 'seg_session_1_screenshots_1000_na',
                uploadCompletedAt: null,
            },
            session: {
                id: 'session_1',
                projectId: 'project_1',
                status: 'ready',
                endedAt: new Date('2026-04-10T12:01:01.000Z'),
            },
        });

        await markArtifactUploadInterrupted({
            artifactId: 'artifact_pending',
            reason: 'relay_upload_aborted',
            errorMsg: 'Error: aborted',
        });

        expect(mocks.markSessionIngestActivity).toHaveBeenCalledTimes(1);
        expect(mocks.markSessionIngestActivity.mock.calls[0]?.[0]).toBe('session_1');
        expect(mocks.markSessionIngestActivity.mock.calls[0]?.[1]).not.toMatchObject({ reopen: true });
    });

    it('persists the resolved endpoint when relay upload falls back', async () => {
        const updateCalls: Array<{ table: unknown; payload: any }> = [];
        mocks.db.update.mockImplementation((table: unknown) => ({
            set: vi.fn((payload) => {
                updateCalls.push({ table, payload });
                return {
                    where: vi.fn(async () => ({ table, payload })),
                };
            }),
        }));
        mocks.db.select.mockReset();
        queueJoinedSelectResult({
            artifact: {
                id: 'artifact_uploaded',
                status: 'pending',
                kind: 'screenshots',
                s3ObjectKey: 'tenant/t/p/s/screenshots/1.tar.gz',
                endpointId: 'endpoint_old',
                declaredSizeBytes: 100,
                sizeBytes: null,
                uploadCompletedAt: null,
            },
            session: {
                id: 'session_1',
                projectId: 'project_1',
            },
        });
        await markArtifactUploadStored({
            artifactId: 'artifact_uploaded',
            endpointId: 'endpoint_new',
            sizeBytes: 123,
            contentType: 'application/gzip',
        });

        expect(updateCalls[0]?.table).toBe(mocks.recordingArtifacts);
        expect(updateCalls[0]?.payload).toMatchObject({
            endpointId: 'endpoint_new',
            status: 'uploaded',
            sizeBytes: 123,
        });
    });

    describe('stored event verification', () => {
        const session = { id: 's', projectId: 'p', status: 'processing' };
        const source = { projectId: 'p', sessionId: 's', objectKey: 'ev.gz', endpointId: 'primary', body: Buffer.from('data') };
        const options = { artifactId: 'a', storedEvent: source, sizeBytes: 4, endpointId: 'fallback' };
        const timing = { startTime: 100, endTime: 120, sizeBytes: 2048 };
        const startedAt = new Date(90);

        function select(status: string, changed = false) {
            const artifact = { id: 'a', sessionId: 's', kind: 'events', s3ObjectKey: source.objectKey, endpointId: 'primary', status };
            queueJoinedSelectResult({ artifact, session, startedAt, clockClamped: false });
            const set = vi.fn(() => ({
                where: vi.fn(() => ({ returning: vi.fn(async () => changed ? [] : [{ id: 'a' }]) })),
            }));
            mocks.db.update.mockImplementation(() => ({ set }));
            return set;
        }

        beforeEach(() => {
            mocks.db.select.mockReset();
            mocks.claimRevenueRollupSlot.mockReset();
            mocks.verifyStoredEvent.mockReset().mockResolvedValue(timing);
            mocks.enqueueSessionEventRollupJob.mockReset().mockResolvedValue(true);
        });

        it.each([true, false])('uses only a granted revenue slot after storage (granted %s)', async allowed => {
            select('buffered');
            mocks.verifyStoredEvent.mockResolvedValueOnce({ ...timing, revenueHint: true });
            mocks.claimRevenueRollupSlot.mockResolvedValueOnce(allowed);
            await markArtifactUploadStored(options);
            expect(mocks.claimRevenueRollupSlot).toHaveBeenCalledWith(session.projectId);
            expect(mocks.enqueueSessionEventRollupJob.mock.calls).toEqual(
                allowed ? [['s', { expedite: true }]] : [['s']],
            );
        });

        it.each(['pending', 'buffered'])('records ready status and rollup together for a %s PUT', async status => {
            const set = select(status);
            const result = await markArtifactUploadStored({ ...options, onlyIfPending: status === 'pending' });
            expect(result).toMatchObject({ ignored: false, queued: true, alreadyCompleted: false });
            expect(mocks.verifyStoredEvent).toHaveBeenCalledWith(source.body, source.objectKey, startedAt, false, expect.any(Date), ['purchase_completed']);
            expect(set).toHaveBeenCalledOnce();
            expect(set).toHaveBeenCalledWith({
                ...timing, status: 'ready', endpointId: 'fallback',
                readyAt: expect.any(Date), verifiedAt: expect.any(Date),
                uploadCompletedAt: expect.any(Date), eventRollupRequestedAt: expect.any(Date),
            });
            expect(mocks.eq).toHaveBeenCalledWith(mocks.recordingArtifacts.status, status);
            expect(mocks.eq).toHaveBeenCalledWith(mocks.recordingArtifacts.sessionId, 's');
            expect(mocks.enqueueSessionEventRollupJob).toHaveBeenCalledWith('s');
            expect(mocks.enqueueArtifactJob).not.toHaveBeenCalled();
        });

        it('keeps a durable request if rollup enqueue fails after the object and timing commit', async () => {
            const set = select('buffered');
            mocks.enqueueSessionEventRollupJob.mockRejectedValueOnce(new Error('Redis offline'));
            expect(await markArtifactUploadStored(options)).toMatchObject({ ignored: false, queued: false });
            expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: 'ready', eventRollupRequestedAt: expect.any(Date) }));
            expect(mocks.logger.warn).toHaveBeenCalledWith(expect.anything(), 'artifact.stored_event_rollup_deferred');
            expect(mocks.enqueueArtifactJob).not.toHaveBeenCalled();
        });

        it('keeps the existing ingest job when the native path cannot verify a PUT', async () => {
            const set = select('buffered');
            mocks.verifyStoredEvent.mockResolvedValueOnce(undefined);
            expect(await markArtifactUploadStored(options)).toMatchObject({ ignored: false, queued: true });
            expect(set).toHaveBeenCalledWith({ status: 'uploaded', sizeBytes: 4, uploadCompletedAt: expect.any(Date), endpointId: 'fallback' });
            expect(mocks.enqueueArtifactJob).toHaveBeenCalledOnce();
            expect(mocks.enqueueSessionEventRollupJob).not.toHaveBeenCalled();
        });

        it('does not schedule follow-up work if the artifact changed during verification', async () => {
            select('buffered', true);
            mocks.verifyStoredEvent.mockResolvedValueOnce({ ...timing, revenueHint: true });
            expect(await markArtifactUploadStored(options)).toMatchObject({ ignored: true, queued: false });
            expect(mocks.claimRevenueRollupSlot).not.toHaveBeenCalled();
            expect(mocks.markSessionIngestActivity).not.toHaveBeenCalled();
            expect(mocks.enqueueArtifactJob).not.toHaveBeenCalled();
            expect(mocks.enqueueSessionEventRollupJob).not.toHaveBeenCalled();
        });

        it.each([{ projectId: 'other' }, { sessionId: 'other' }, { endpointId: 'other' }, { objectKey: 'other' }, { body: Buffer.from('other') }])(
            'rejects mismatched PUT metadata %j', async mismatch => {
                const set = select('buffered');
                expect(await markArtifactUploadStored({ ...options, storedEvent: { ...source, ...mismatch } })).toMatchObject({ ignored: true });
                expect(set).not.toHaveBeenCalled();
                expect(mocks.verifyStoredEvent).not.toHaveBeenCalled();
                expect(mocks.enqueueSessionEventRollupJob).not.toHaveBeenCalled();
            },
        );
    });

    it('uses the joined session activity on buffer, storage and completion without dropping work', async () => {
        const artifact = {
            id: 'event', sessionId: 's', status: 'buffered', kind: 'events',
            clientUploadId: 'batch', s3ObjectKey: 'ev', endpointId: 'endpoint',
        };
        const session = { id: 's', projectId: 'project', status: 'processing' };
        const times = [new Date(1000), new Date(2000), new Date(3000)];
        for (const [i, lastIngestActivityAt] of times.entries()) {
            queueJoinedSelectResult({
                artifact: i === 2 ? { ...artifact, status: 'ready' } : artifact,
                session: { ...session, lastIngestActivityAt },
            });
        }

        expect(await markArtifactBuffered('event')).toMatchObject({ buffered: true, queued: true });
        expect(await markArtifactUploadStored({ artifactId: 'event', sizeBytes: 100 }))
            .toMatchObject({ ignored: false, queued: true });
        expect(await completeArtifactUpload({ projectId: 'project', clientUploadId: 'batch' }))
            .toMatchObject({ success: true, alreadyCompleted: true });

        expect(mocks.ensureArtifactFlushJob).toHaveBeenCalledWith('event');
        expect(mocks.enqueueArtifactJob).toHaveBeenCalledTimes(1);
        expect(mocks.markSessionIngestActivity.mock.calls.map(([id, options]) => [id, options.observedActivityAt]))
            .toEqual(times.map(time => ['s', time]));
    });

    it('marks pending artifacts buffered and enqueues a flush job', async () => {
        const updateCalls: Array<{ table: unknown; payload: any }> = [];
        mocks.db.update.mockImplementation((table: unknown) => ({
            set: vi.fn((payload) => {
                updateCalls.push({ table, payload });
                return {
                    where: vi.fn(() => ({ returning: async () => [{ id: 'artifact_pending' }] })),
                };
            }),
        }));

        queueJoinedSelectResult({
            artifact: {
                id: 'artifact_pending',
                sessionId: 'session_1',
                status: 'pending',
                kind: 'screenshots',
                s3ObjectKey: 'tenant/t/p/s/screenshots/1.tar.gz',
                endpointId: 'endpoint_1',
            },
            session: {
                id: 'session_1',
                projectId: 'project_1',
            },
        });

        const result = await markArtifactBuffered('artifact_pending');

        expect(result).toMatchObject({ ignored: false, buffered: true, queued: true });
        expect(updateCalls[0]?.table).toBe(mocks.recordingArtifacts);
        expect(updateCalls[0]?.payload).toMatchObject({ status: 'buffered' });
        expect(mocks.ensureArtifactFlushJob).toHaveBeenCalledWith('artifact_pending');
        expect(mocks.markSessionIngestActivity).toHaveBeenCalledWith(
            'session_1',
            expect.objectContaining({ at: expect.any(Date) }),
        );
    });

    it('defers processing a stored event when Redis is full and recovers it on a later sweep', async () => {
        const artifact = { id: 'event', sessionId: 's', status: 'pending', kind: 'events', s3ObjectKey: 'ev' };
        queueJoinedSelectResult({ artifact, session: { id: 's', projectId: 'project', status: 'processing' } });
        mocks.enqueueArtifactJob.mockRejectedValueOnce(new Error('OOM command not allowed'));
        expect(await markArtifactUploadStored({ artifactId: 'event', sizeBytes: 100 }))
            .toMatchObject({ ignored: false, queued: false, alreadyCompleted: false });
        expect(mocks.logger.warn).toHaveBeenCalledWith(expect.anything(), 'artifact.stored_event_enqueue_deferred');
        queueJoinedSelectRows([{ artifact: { ...artifact, status: 'uploaded' }, projectId: 'project' }]);
        queueJoinedSelectRows([]);
        queueJoinedSelectRows([]);
        expect(await queueRecoverableArtifacts(10)).toBe(1);
        expect(mocks.enqueueArtifactJob).toHaveBeenCalledTimes(2);
        expect(mocks.enqueueArtifactJob.mock.calls[1]).toEqual(mocks.enqueueArtifactJob.mock.calls[0]);
    });

    it('recovers buffered artifacts by re-enqueueing flush jobs', async () => {
        mocks.db.select.mockReset();
        queueJoinedSelectRows([]);
        queueJoinedSelectRows([{
            artifact: {
                id: 'artifact_buffered',
                sessionId: 'session_1',
                status: 'buffered',
                kind: 'screenshots',
            },
            projectId: 'project_1',
        }]);
        queueJoinedSelectRows([]);

        const result = await queueRecoverableArtifacts(10);

        expect(result).toBe(1);
        expect(mocks.enqueueArtifactJob).not.toHaveBeenCalled();
        expect(mocks.ensureArtifactFlushJob).toHaveBeenCalledWith('artifact_buffered');
    });

    it('recovers stale pending replay artifacts when the object already exists in storage', async () => {
        const updateCalls: Array<{ table: unknown; payload: any }> = [];
        mocks.db.update.mockImplementation((table: unknown) => ({
            set: vi.fn((payload) => {
                updateCalls.push({ table, payload });
                return {
                    where: vi.fn(async () => ({ table, payload })),
                };
            }),
        }));
        mocks.getObjectSizeBytesForArtifact.mockResolvedValueOnce(2048);
        mocks.db.select.mockReset();
        queueJoinedSelectResult({
            artifact: {
                id: 'artifact_pending',
                sessionId: 'session_1',
                status: 'pending',
                kind: 'screenshots',
                s3ObjectKey: 'tenant/team/project/session/screenshots/1000.tar.gz',
                endpointId: 'endpoint_1',
                uploadCompletedAt: null,
            },
            projectId: 'project_1',
        });
        simpleSelectResult([]);

        const result = await recoverStalePendingReplayArtifacts(10);

        expect(result).toEqual({ checked: 1, recovered: 1 });
        expect(mocks.getObjectSizeBytesForArtifact).toHaveBeenCalledWith(
            'project_1',
            'tenant/team/project/session/screenshots/1000.tar.gz',
            'endpoint_1',
        );
        expect(updateCalls[0]?.table).toBe(mocks.recordingArtifacts);
        expect(updateCalls[0]?.payload).toMatchObject({
            status: 'uploaded',
            sizeBytes: 2048,
        });
        expect(mocks.markSessionIngestActivity).toHaveBeenCalledWith(
            'session_1',
            expect.objectContaining({ at: expect.any(Date) }),
        );
        expect(mocks.enqueueArtifactJob).toHaveBeenCalled();
    });

    it('bounds concurrent storage checks and never publishes missing objects', async () => {
        mocks.db.select.mockReset();
        queueJoinedSelectRows(Array.from({ length: 5 }, (_, index) => ({
            artifact: {
                id: `artifact_${index}`,
                sessionId: 'session_1',
                status: 'pending',
                kind: 'screenshots',
                s3ObjectKey: `object_${index}`,
                uploadCompletedAt: null,
            },
            projectId: 'project_1',
        })));
        const complete: Array<(size: number | null) => void> = [];
        mocks.getObjectSizeBytesForArtifact.mockImplementation(() => new Promise((resolve) => {
            complete.push(resolve);
        }));
        const recovery = recoverStalePendingReplayArtifacts(10);
        await vi.waitFor(() => expect(complete).toHaveLength(4));
        expect(mocks.db.update).not.toHaveBeenCalled();
        for (const finish of complete) finish(null);
        await vi.waitFor(() => expect(complete).toHaveLength(5));
        complete[4]!(2048);
        expect(await recovery).toEqual({ checked: 5, recovered: 1 });
        expect(mocks.db.update).toHaveBeenCalledTimes(1);
        expect(mocks.enqueueArtifactJob).toHaveBeenCalledTimes(1);
    });

    it('leaves stale pending replay artifacts recoverable when the storage object is still missing', async () => {
        const updateCalls: Array<{ table: unknown; payload: any }> = [];
        mocks.db.update.mockImplementation((table: unknown) => ({
            set: vi.fn((payload) => {
                updateCalls.push({ table, payload });
                return {
                    where: vi.fn(async () => ({ table, payload })),
                };
            }),
        }));
        mocks.getObjectSizeBytesForArtifact.mockResolvedValueOnce(null);
        mocks.db.select.mockReset();
        queueJoinedSelectResult({
            artifact: {
                id: 'artifact_pending',
                sessionId: 'session_1',
                status: 'pending',
                kind: 'hierarchy',
                s3ObjectKey: 'tenant/team/project/session/hierarchy/1000.json.gz',
                endpointId: 'endpoint_1',
                uploadCompletedAt: null,
            },
            projectId: 'project_1',
        });

        const result = await recoverStalePendingReplayArtifacts(10);

        expect(result).toEqual({ checked: 1, recovered: 0 });
        expect(updateCalls).toHaveLength(0);
        expect(mocks.markSessionIngestActivity).not.toHaveBeenCalled();
        expect(mocks.db.insert).not.toHaveBeenCalled();
    });
});
