import { and, desc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { db, recordingArtifacts, sessions } from '../db/client.js';
import { getObjectSizeBytesForArtifact, inspectArtifactObject } from '../db/s3.js';
import { logger } from '../logger.js';
import {
    ABANDONED_ARTIFACT_TTL_MS,
    REPLAY_PENDING_ARTIFACT_GRACE_MS,
} from './ingestUploadRelay.js';
import { markSessionIngestActivity, reconcileSessionState } from './sessionReconciliation.js';
import { assertSessionAcceptsNewIngestWork, isSessionIngestImmutable } from './sessionIngestImmutability.js';
import { ApiError } from '../middleware/errorHandler.js';
import { claimRevenueRollupSlot, revenueNamesForUpload } from './ingestRevenueHint.js';
import { canVerifyStoredEvent, verifyStoredEvent, type StoredEventSource } from './verifyStoredEvent.js';
import {
    enqueueArtifactJob,
    ensureArtifactFlushJob,
    hasEventUploadWork,
    removeArtifactJobIfQueued,
    type ArtifactJobData,
} from './artifactBullQueue.js';

const artifactLifecycleSessionSelection = {
    endedAt: sessions.endedAt,
    lastIngestActivityAt: sessions.lastIngestActivityAt,
    id: sessions.id,
    isReplayExpired: sessions.isReplayExpired,
    platform: sessions.platform,
    projectId: sessions.projectId,
    recordingDeleted: sessions.recordingDeleted,
    status: sessions.status,
};

type PendingArtifactParams = {
    projectId?: string;
    sessionId: string;
    kind: string;
    s3ObjectKey: string;
    endpointId?: string | null;
    clientUploadId: string;
    reuseEventUpload?: boolean;
    declaredSizeBytes?: number | null;
    timestamp?: number | null;
    startTime?: number | null;
    endTime?: number | null;
    frameCount?: number | null;
    prefetchedSession?: any;
};

type CompleteArtifactParams = {
    projectId: string;
    clientUploadId: string;
    actualSizeBytes?: number | null;
    frameCount?: number | null;
};

type QueueArtifactJobResult = {
    queued: boolean;
    alreadyCompleted: boolean;
};

// Only send the fields needed to identify and sign the upload.
// On a conflict the full stored row still decides whether retry is safe.
const presignArtifactSelection = {
    id: recordingArtifacts.id,
    clientUploadId: recordingArtifacts.clientUploadId,
    s3ObjectKey: recordingArtifacts.s3ObjectKey,
    endpointId: recordingArtifacts.endpointId,
    status: recordingArtifacts.status,
};

type PresignArtifact = Pick<ArtifactRow, keyof typeof presignArtifactSelection>;

type ReplayArtifactPreparationResult = {
    artifact: PresignArtifact & Partial<ArtifactRow>;
    action: 'created' | 'reused' | 'reopened' | 'skip';
    alreadyCompleted: boolean;
};

type StalePendingReplayRecoveryResult = {
    checked: number;
    recovered: number;
};

function isReplayArtifactKind(kind: string | null | undefined): boolean {
    return kind === 'screenshots' || kind === 'hierarchy' || kind === 'rrweb';
}

function hasClosedTiming(session: { endedAt?: Date | string | null }): boolean {
    if (!session.endedAt) {
        return false;
    }
    const endedAt = session.endedAt instanceof Date ? session.endedAt : new Date(String(session.endedAt));
    return Number.isFinite(endedAt.getTime());
}

function toClientEpochMs(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return null;
    return numeric >= 10_000_000_000 ? numeric : numeric * 1000;
}

function artifactClientActivityMs(params: Pick<PendingArtifactParams, 'timestamp' | 'startTime' | 'endTime'>): number | null {
    const values = [params.timestamp, params.startTime, params.endTime]
        .map(toClientEpochMs)
        .filter((value): value is number => value !== null);
    return values.length > 0 ? Math.max(...values) : null;
}

function shouldReopenForArtifactMutation(
    session: { endedAt?: Date | string | null; platform?: string | null },
    params?: Pick<PendingArtifactParams, 'timestamp' | 'startTime' | 'endTime'>
): boolean {
    if (!hasClosedTiming(session)) return true;
    if (session.platform !== 'web' || !params) return false;

    const endedAt = session.endedAt instanceof Date ? session.endedAt : new Date(String(session.endedAt));
    const activityMs = artifactClientActivityMs(params);
    return activityMs !== null && activityMs > endedAt.getTime() + 1000;
}

async function touchSessionForArtifactMutation(
    session: { id: string; endedAt?: Date | string | null; platform?: string | null },
    params?: Pick<PendingArtifactParams, 'timestamp' | 'startTime' | 'endTime'>,
    at = new Date()
): Promise<void> {
    const reopen = shouldReopenForArtifactMutation(session, params);
    await markSessionIngestActivity(session.id, reopen ? { at, reopen: true } : { at });
}

// ─── BullMQ enqueue helpers ───────────────────────────────────────────────────

/**
 * Build the job data payload from an artifact row + projectId.
 */
function buildArtifactJobData(artifact: any, projectId: string): ArtifactJobData {
    return {
        artifactId: artifact.id,
        sessionId: artifact.sessionId,
        projectId,
        kind: artifact.kind,
        s3ObjectKey: artifact.s3ObjectKey,
        endpointId: artifact.endpointId ?? null,
    };
}

/**
 * Ensure a BullMQ processing job exists for this artifact.
 *
 * Uses jobId = `artifact:{artifactId}` deduplication — safe to call multiple
 * times; BullMQ won't create a duplicate while a live job exists.
 */
async function ensureArtifactProcessingJob(artifact: any, projectId: string): Promise<QueueArtifactJobResult> {
    // artifact.status === 'ready' means processing is already done
    if (artifact.status === 'ready') {
        return { queued: false, alreadyCompleted: true };
    }

    let enqueued: boolean;
    try {
        enqueued = await enqueueArtifactJob(buildArtifactJobData(artifact, projectId));
    } catch (err) {
        // This event is already in object storage, with a committed 'uploaded'
        // row for queueRecoverableArtifacts. Do not retry the PUT or exhaust the
        // flush worker just because Redis temporarily cannot enqueue processing.
        if (artifact.kind !== 'events' || artifact.status !== 'uploaded') throw err;
        logger.warn({ err, artifactId: artifact.id, projectId }, 'artifact.stored_event_enqueue_deferred');
        return { queued: false, alreadyCompleted: false };
    }

    const isReplay = isReplayArtifactKind(artifact.kind);
    if (enqueued && isReplay) {
        logger.info({
            event: 'ingest.replay_ingest_job_created',
            projectId,
            sessionId: artifact.sessionId,
            artifactId: artifact.id,
            kind: artifact.kind,
        }, 'ingest.replay_ingest_job_created');
    }

    return { queued: enqueued, alreadyCompleted: false };
}

// ─── Internal DB helpers ──────────────────────────────────────────────────────

async function getArtifactWithSessionByUploadId(projectId: string, clientUploadId: string) {
    const [artifactResult] = await db.select({
        artifact: recordingArtifacts,
        session: artifactLifecycleSessionSelection,
    })
        .from(recordingArtifacts)
        .innerJoin(sessions, eq(recordingArtifacts.sessionId, sessions.id))
        .where(and(
            eq(recordingArtifacts.clientUploadId, clientUploadId),
            eq(sessions.projectId, projectId),
        ))
        .limit(1);

    return artifactResult;
}

async function getArtifactWithSessionById(artifactId: string, withClock = false) {
    const [artifactResult] = await db.select({
        artifact: recordingArtifacts,
        session: artifactLifecycleSessionSelection,
        ...(withClock ? {
            startedAt: sessions.startedAt,
            clockClamped: sql<boolean>`coalesce(${sessions.metadata}->'ingestClock'->>'clamped', 'false') <> 'false'`,
        } : {}),
    })
        .from(recordingArtifacts)
        .innerJoin(sessions, eq(recordingArtifacts.sessionId, sessions.id))
        .where(eq(recordingArtifacts.id, artifactId))
        .limit(1);

    return artifactResult;
}

function buildArtifactRetryUpdate(params: PendingArtifactParams) {
    return {
        s3ObjectKey: params.s3ObjectKey,
        endpointId: params.endpointId ?? null,
        declaredSizeBytes: params.declaredSizeBytes ?? null,
        sizeBytes: null,
        status: 'pending',
        readyAt: null,
        uploadCompletedAt: null,
        verifiedAt: null,
        timestamp: params.timestamp ?? null,
        startTime: params.startTime ?? null,
        endTime: params.endTime ?? null,
        frameCount: params.frameCount ?? null,
    } as const;
}

// ─── Public lifecycle functions ───────────────────────────────────────────────

export async function prepareReplayArtifactForUpload(
    params: PendingArtifactParams & { projectId: string }
): Promise<ReplayArtifactPreparationResult> {
    // Concurrent presigns can both miss this first lookup. Let the unique
    // client_upload_id index choose a winner, then read it in a new statement.
    // Drizzle wraps database errors, so checking a top-level error code alone
    // can turn a routine retry into a 500.
    let current = await getArtifactWithSessionByUploadId(params.projectId, params.clientUploadId);
    const sessionTouchedOnInsert = !current;
    if (!current) {
        await checkAndTouchUploadSession(params);
        const created = await insertArtifactRow(params, true);
        if (created) {
            return { artifact: created, action: 'created', alreadyCompleted: false };
        }
        current = await getArtifactWithSessionByUploadId(params.projectId, params.clientUploadId);
    }

    if (!current || current.session.projectId !== params.projectId
        || current.session.id !== params.sessionId || current.artifact.kind !== params.kind
        || current.artifact.clientUploadId !== params.clientUploadId
        || (current.artifact.declaredSizeBytes != null && params.declaredSizeBytes != null
            && current.artifact.declaredSizeBytes !== params.declaredSizeBytes)) {
        throw ApiError.conflict('Replay upload conflict. The reservation does not match this segment.');
    }
    const { artifact, session } = current;

    if (artifact.status === 'ready') {
        return {
            artifact,
            action: 'skip',
            alreadyCompleted: true,
        };
    }

    if (isSessionIngestImmutable(session)) {
        throw ApiError.conflict('Session is closed to ingest; no new uploads or mutations are accepted.');
    }

    if (!sessionTouchedOnInsert) await touchSessionForArtifactMutation(session, params);

    if (artifact.status === 'abandoned' || artifact.status === 'failed') {
        const update = buildArtifactRetryUpdate(params);
        // A second retry may have reopened and stored this object since
        // the lookup. Never reset an upload that has advanced in the meantime.
        const [reopened] = await db.update(recordingArtifacts)
            .set(update)
            .where(and(
                eq(recordingArtifacts.id, artifact.id),
                eq(recordingArtifacts.status, artifact.status),
            ))
            .returning({ id: recordingArtifacts.id });
        if (!reopened) {
            throw ApiError.conflict('Replay reservation changed during retry. Request a fresh URL.');
        }

        logger.info({
            sessionId: session.id,
            artifactId: artifact.id,
            kind: artifact.kind,
            clientUploadId: artifact.clientUploadId,
        }, 'artifact.reopened');

        return {
            artifact: { ...artifact, ...update },
            action: 'reopened',
            alreadyCompleted: false,
        };
    }

    // A pending URL may already be in flight. Buffered jobs and stored
    // uploads also refer to the original destination. Keep that reservation
    // intact if storage routing has changed since the first request.
    logger.info({
        sessionId: session.id,
        artifactId: artifact.id,
        kind: artifact.kind,
        clientUploadId: artifact.clientUploadId,
        status: artifact.status,
    }, 'artifact.reused');

    return {
        artifact,
        action: 'reused',
        alreadyCompleted: false,
    };
}

export async function registerPendingArtifact(params: PendingArtifactParams) {
    await checkAndTouchUploadSession(params);
    return insertPendingArtifact(params, 0);
}

async function checkAndTouchUploadSession(params: PendingArtifactParams) {
    let guardSession = (
        params.prefetchedSession?.id === params.sessionId
        && (!params.projectId || params.prefetchedSession?.projectId === params.projectId)
    )
        ? params.prefetchedSession
        : null;

    if (!guardSession) {
        [guardSession] = await db
            .select(artifactLifecycleSessionSelection)
            .from(sessions)
            .where(eq(sessions.id, params.sessionId))
            .limit(1);
    }

    if (!guardSession) {
        throw ApiError.internal('Session not found for artifact registration');
    }
    if (params.projectId && params.projectId !== guardSession.projectId) {
        throw ApiError.conflict('Artifact registration conflict. Session does not match the project.');
    }
    assertSessionAcceptsNewIngestWork(guardSession);

    await touchSessionForArtifactMutation(guardSession, params);
}

type ArtifactRow = typeof recordingArtifacts.$inferSelect;

async function isEmptyEventAttempt(projectId: string, row: ArtifactRow): Promise<boolean> {
    if ((row.status !== 'abandoned' && row.status !== 'failed') || !row.endpointId
        || row.sizeBytes !== null || row.uploadCompletedAt !== null || row.readyAt !== null
        || row.verifiedAt !== null || row.eventRollupRequestedAt !== null || row.eventRollupProcessedAt !== null) {
        return false;
    }
    const inspection = await inspectArtifactObject(projectId, row.s3ObjectKey, row.endpointId);
    return inspection.status === 'missing' && !await hasEventUploadWork(row.id);
}

// A device can reconnect after an empty presign has expired. Use a bounded,
// deterministic successor so simultaneous retries still choose one row.
// Do not reopen a terminal artifact or change its original storage location.
const MAX_EVENT_SUCCESSORS = 3;

async function insertArtifactRow(
    params: PendingArtifactParams,
    allowDuplicateUploadId: boolean,
): Promise<PresignArtifact | undefined> {
    const insert = db.insert(recordingArtifacts).values({
        sessionId: params.sessionId,
        kind: params.kind,
        s3ObjectKey: params.s3ObjectKey,
        clientUploadId: params.clientUploadId,
        endpointId: params.endpointId ?? null,
        declaredSizeBytes: params.declaredSizeBytes ?? null,
        status: 'pending',
        timestamp: params.timestamp ?? null,
        startTime: params.startTime ?? null,
        endTime: params.endTime ?? null,
        frameCount: params.frameCount ?? null,
    });
    const [artifact] = await (allowDuplicateUploadId
        ? insert.onConflictDoNothing({ target: recordingArtifacts.clientUploadId })
        : insert).returning(presignArtifactSelection);
    if (!artifact) return undefined;

    const replayArtifact = params.kind === 'screenshots' || params.kind === 'hierarchy';
    logger.info({
        event: 'artifact.presigned',
        replayArtifact,
        sessionId: params.sessionId,
        artifactId: artifact.id,
        kind: params.kind,
        clientUploadId: params.clientUploadId,
        s3ObjectKey: params.s3ObjectKey,
        endpointId: params.endpointId ?? null,
    }, 'artifact.presigned');

    return artifact;
}

async function insertPendingArtifact(params: PendingArtifactParams, attempt: number): Promise<PresignArtifact> {
    // A second presign can race the first, or arrive after a successful
    // upload lost its response. A unique insert picks the winner without
    // an extra lookup on the normal path. Never reset or repoint it.
    const reuse = params.reuseEventUpload && params.kind === 'events' && Boolean(params.projectId);
    const artifact = await insertArtifactRow(params, Boolean(reuse));
    if (!artifact) {
        const current = reuse && params.projectId
            ? await getArtifactWithSessionByUploadId(params.projectId, params.clientUploadId)
            : null;
        const winner = current?.artifact;
        if (!current || !winner
            || current.session.projectId !== params.projectId || current.session.id !== params.sessionId
            || winner.sessionId !== params.sessionId || winner.kind !== params.kind
            || winner.clientUploadId !== params.clientUploadId
            || winner.declaredSizeBytes !== params.declaredSizeBytes) {
            throw ApiError.conflict('Event upload conflict. The original batch cannot be reused.');
        }
        assertSessionAcceptsNewIngestWork(current.session);
        if (['pending', 'buffered', 'uploaded', 'ready'].includes(winner.status)) return winner;
        if (attempt < MAX_EVENT_SUCCESSORS && params.projectId && winner.s3ObjectKey !== params.s3ObjectKey
            && await isEmptyEventAttempt(params.projectId, winner)) {
            return insertPendingArtifact({ ...params, clientUploadId: params.clientUploadId + 'r' }, attempt + 1);
        }
        throw ApiError.conflict('Event upload conflict. The original batch cannot be reused.');
    }


    return artifact;
}

export async function markArtifactBuffered(artifactId: string) {
    const artifactResult = await getArtifactWithSessionById(artifactId);
    if (!artifactResult) {
        logger.warn({ artifactId }, 'artifact.buffer_missing');
        return { ignored: true, buffered: false, queued: false };
    }

    const { artifact, session } = artifactResult;
    if (artifact.status === 'ready' || artifact.status === 'uploaded') {
        logger.info({
            sessionId: session.id,
            artifactId: artifact.id,
            kind: artifact.kind,
            status: artifact.status,
        }, 'artifact.buffer_already_stored');
        return { ignored: false, buffered: false, queued: false };
    }

    if (artifact.status !== 'pending' && artifact.status !== 'buffered') {
        logger.warn({
            sessionId: session.id,
            artifactId: artifact.id,
            kind: artifact.kind,
            status: artifact.status,
        }, 'artifact.buffer_ignored_for_terminal_status');
        return { ignored: true, buffered: false, queued: false };
    }

    const bufferedAt = new Date();
    if (artifact.status === 'pending') {
        const [claimed] = await db.update(recordingArtifacts)
            .set({ status: 'buffered' })
            .where(and(
                eq(recordingArtifacts.id, artifact.id),
                eq(recordingArtifacts.status, 'pending'),
                isNull(recordingArtifacts.uploadCompletedAt),
            ))
            .returning({ id: recordingArtifacts.id });
        if (!claimed) {
            const latest = await getArtifactWithSessionById(artifact.id);
            const sameArtifact = latest && latest.session.id === session.id
                && latest.session.projectId === session.projectId
                && latest.artifact.s3ObjectKey === artifact.s3ObjectKey
                && latest.artifact.endpointId === artifact.endpointId
                && latest.artifact.kind === artifact.kind;
            if (!sameArtifact || latest.artifact.status !== 'buffered') {
                const stored = sameArtifact && ['ready', 'uploaded'].includes(latest.artifact.status);
                return { ignored: !stored, buffered: false, queued: false };
            }
        }
    }

    if (!isSessionIngestImmutable(session)) {
        await markSessionIngestActivity(session.id, {
            at: bufferedAt,
            observedActivityAt: session.lastIngestActivityAt,
        });
    }

    const queued = await ensureArtifactFlushJob(artifact.id);

    logger.info({
        event: 'artifact.buffered',
        replayArtifact: isReplayArtifactKind(artifact.kind),
        projectId: session.projectId,
        sessionId: session.id,
        artifactId: artifact.id,
        kind: artifact.kind,
        s3ObjectKey: artifact.s3ObjectKey,
        endpointId: artifact.endpointId ?? null,
        queued,
    }, 'artifact.buffered');

    return { ignored: false, buffered: true, queued };
}

export async function markArtifactUploadStored(params: {
    artifactId: string;
    sizeBytes?: number | null;
    contentType?: string | null;
    endpointId?: string | null;
    onlyIfPending?: boolean;
    expectedObjectKey?: string;
    expectedEndpointId?: string | null;
    storedEvent?: StoredEventSource & { body: Buffer };
}) {
    const source = params.storedEvent;
    const checkTiming = canVerifyStoredEvent(source?.body);
    const artifactResult = await getArtifactWithSessionById(params.artifactId, checkTiming);
    if (!artifactResult) {
        logger.warn({ artifactId: params.artifactId }, 'artifact.upload_missing');
        return {
            ignored: true,
            queued: false,
            alreadyCompleted: false,
        };
    }

    const { artifact, session } = artifactResult;
    if (params.expectedObjectKey && (
        params.expectedObjectKey !== artifact.s3ObjectKey
        || (params.expectedEndpointId !== undefined && params.expectedEndpointId !== artifact.endpointId)
        || isSessionIngestImmutable(session)
    )) {
        return { ignored: true, queued: false, alreadyCompleted: false };
    }
    const expectedStatus = params.onlyIfPending ? 'pending' : 'buffered';
    if (source && (
        artifact.kind !== 'events' || artifact.status !== expectedStatus
        || source.objectKey !== artifact.s3ObjectKey || source.endpointId !== artifact.endpointId
        || source.projectId !== session.projectId || source.sessionId !== session.id
        || source.body.length !== params.sizeBytes || isSessionIngestImmutable(session)
    )) return { ignored: true, queued: false, alreadyCompleted: artifact.status === 'ready' };

    const uploadedAt = new Date();
    const timing = checkTiming && source && !artifact.eventRollupProcessedAt && !artifact.eventRollupRequestedAt
        ? await verifyStoredEvent(
            source.body, artifact.s3ObjectKey, artifactResult.startedAt, artifactResult.clockClamped, uploadedAt,
            revenueNamesForUpload(session.projectId),
        )
        : undefined;
    const nextStatus = timing || artifact.status === 'ready' ? 'ready' : 'uploaded';
    const resolvedSizeBytes = timing?.sizeBytes ?? params.sizeBytes ?? artifact.sizeBytes ?? artifact.declaredSizeBytes ?? null;
    const resolvedEndpointId = params.endpointId ?? artifact.endpointId ?? null;

    const update = db.update(recordingArtifacts)
        .set({
            status: nextStatus,
            sizeBytes: resolvedSizeBytes,
            endpointId: resolvedEndpointId,
            uploadCompletedAt: artifact.uploadCompletedAt ?? uploadedAt,
            // Never expose a verified file as ready without the durable
            // pending-rollup marker used by the recovery sweep.
            ...(timing ? {
                verifiedAt: uploadedAt,
                readyAt: uploadedAt,
                eventRollupRequestedAt: uploadedAt,
                startTime: timing.startTime,
                endTime: timing.endTime,
            } : {}),
        })
        .where(params.onlyIfPending || source
            ? and(
                eq(recordingArtifacts.id, artifact.id),
                eq(recordingArtifacts.status, expectedStatus),
                ...(source ? [
                    eq(recordingArtifacts.sessionId, source.sessionId),
                    eq(recordingArtifacts.kind, 'events'),
                ] : []),
                ...(timing ? [
                    isNull(recordingArtifacts.eventRollupRequestedAt),
                    isNull(recordingArtifacts.eventRollupProcessedAt),
                ] : []),
                eq(recordingArtifacts.s3ObjectKey, artifact.s3ObjectKey),
                artifact.endpointId == null
                    ? isNull(recordingArtifacts.endpointId)
                    : eq(recordingArtifacts.endpointId, artifact.endpointId),
            )
            : eq(recordingArtifacts.id, artifact.id));
    if (params.onlyIfPending || source) {
        const [stored] = await update.returning({ id: recordingArtifacts.id });
        if (!stored) return { ignored: true, queued: false, alreadyCompleted: false };
    } else {
        await update;
    }

    if (!isSessionIngestImmutable(session)) {
        await markSessionIngestActivity(session.id, {
            at: uploadedAt,
            observedActivityAt: session.lastIngestActivityAt,
        });
    }

    let jobState: QueueArtifactJobResult;
    let revenueSlotGranted = false;
    if (timing) {
        let queued = false;
        try {
            const { enqueueSessionEventRollupJob } = await import('./sessionEventRollupQueue.js');
            // Only use the hint after the guarded ready + pending marker write.
            revenueSlotGranted = Boolean(timing.revenueHint) && await claimRevenueRollupSlot(session.projectId);
            queued = revenueSlotGranted
                ? await enqueueSessionEventRollupJob(session.id, { expedite: true })
                : await enqueueSessionEventRollupJob(session.id);
        } catch (err) {
            logger.warn({ err, artifactId: artifact.id }, 'artifact.stored_event_rollup_deferred');
        }
        jobState = { queued, alreadyCompleted: false };
    } else {
        jobState = nextStatus === 'ready'
            ? { queued: false, alreadyCompleted: true }
            : await ensureArtifactProcessingJob(
                { ...artifact, status: nextStatus, endpointId: resolvedEndpointId },
                session.projectId,
            );
    }

    logger.info({
        event: 'artifact.upload_stored',
        verifiedOnPut: Boolean(timing),
        ...(timing?.revenueHint ? { revenueSlotGranted } : {}),
        replayArtifact: isReplayArtifactKind(artifact.kind),
        projectId: session.projectId,
        sessionId: session.id,
        artifactId: artifact.id,
        kind: artifact.kind,
        s3ObjectKey: artifact.s3ObjectKey,
        endpointId: resolvedEndpointId,
        sizeBytes: resolvedSizeBytes,
        contentType: params.contentType ?? null,
        queued: jobState.queued,
        alreadyCompleted: jobState.alreadyCompleted,
    }, 'artifact.upload_stored');

    return {
        ignored: false,
        queued: jobState.queued,
        alreadyCompleted: jobState.alreadyCompleted,
        sessionId: session.id,
        artifactId: artifact.id,
        projectId: session.projectId,
    };
}

export async function markArtifactBufferLost(params: {
    artifactId: string;
    errorMsg?: string | null;
    reason: string;
}) {
    const artifactResult = await getArtifactWithSessionById(params.artifactId);
    if (!artifactResult) {
        logger.warn({ artifactId: params.artifactId, reason: params.reason }, 'artifact.buffer_lost_missing');
        return { ignored: true };
    }

    const { artifact, session } = artifactResult;
    if (artifact.status !== 'buffered') {
        logger.info({
            sessionId: session.id,
            artifactId: artifact.id,
            kind: artifact.kind,
            status: artifact.status,
            reason: params.reason,
        }, 'artifact.buffer_lost_ignored_for_status');
        return { ignored: true };
    }

    const now = new Date();
    await db.update(recordingArtifacts)
        .set({ status: 'failed', readyAt: null, verifiedAt: null })
        .where(and(eq(recordingArtifacts.id, artifact.id), eq(recordingArtifacts.status, 'buffered')));

    if (!isSessionIngestImmutable(session)) {
        await touchSessionForArtifactMutation(session, undefined, now);
    }

    logger.warn({
        sessionId: session.id,
        artifactId: artifact.id,
        kind: artifact.kind,
        clientUploadId: artifact.clientUploadId,
        reason: params.reason,
        errorMsg: params.errorMsg ?? 'Buffered artifact payload missing before S3 flush',
    }, 'artifact.buffer_lost');

    return {
        ignored: false,
        sessionId: session.id,
        artifactId: artifact.id,
        status: 'failed',
    };
}

export async function markArtifactFlushFailedAfterExhausted(
    artifactId: string,
    errMsg: string,
): Promise<void> {
    try {
        await db.update(recordingArtifacts)
            .set({ status: 'failed', readyAt: null, verifiedAt: null })
            .where(and(eq(recordingArtifacts.id, artifactId), eq(recordingArtifacts.status, 'buffered')));
        logger.warn(
            { event: 'artifact.flush_exhausted', artifactId, errMsg: errMsg.slice(0, 400) },
            'artifact.flush_exhausted',
        );
    } catch (err) {
        logger.error({ err, artifactId }, 'Failed to mark artifact flush as failed after job exhausted');
    }
}

export async function markArtifactUploadInterrupted(params: {
    artifactId: string;
    errorMsg?: string | null;
    reason: string;
}) {
    const artifactResult = await getArtifactWithSessionById(params.artifactId);
    if (!artifactResult) {
        logger.warn({ artifactId: params.artifactId, reason: params.reason }, 'artifact.upload_interrupt_missing');
        return { ignored: true };
    }

    const { artifact, session } = artifactResult;
    // A disconnect describes one request, never a completed or buffered
    // artifact. The pending-event sweeper checks storage before abandonment.
    if (artifact.status !== 'pending' || artifact.uploadCompletedAt || artifact.kind === 'events') {
        return { ignored: true };
    }
    const now = new Date();
    const nextStatus = 'abandoned';
    const [changed] = await db.update(recordingArtifacts)
        .set({ status: nextStatus })
        .where(and(
            eq(recordingArtifacts.id, artifact.id),
            eq(recordingArtifacts.status, 'pending'),
            isNull(recordingArtifacts.uploadCompletedAt),
        ))
        .returning({ id: recordingArtifacts.id });

    // A new upload could already have queued work. Never cancel it here.
    if (!changed) return { ignored: true };

    if (!isSessionIngestImmutable(session)) {
        await touchSessionForArtifactMutation(session, undefined, now);
    }

    logger.warn({
        sessionId: session.id,
        artifactId: artifact.id,
        kind: artifact.kind,
        clientUploadId: artifact.clientUploadId,
        reason: params.reason,
        errorMsg: params.errorMsg ?? 'Upload interrupted before relay storage',
    }, 'artifact.upload_interrupted');

    return {
        ignored: false,
        sessionId: session.id,
        artifactId: artifact.id,
        status: nextStatus,
    };
}

export async function completeArtifactUpload(params: CompleteArtifactParams) {
    const artifactResult = await getArtifactWithSessionByUploadId(params.projectId, params.clientUploadId);

    if (!artifactResult) {
        logger.warn({
            projectId: params.projectId,
            clientUploadId: params.clientUploadId,
        }, 'artifact.complete_missing');
        return {
            success: true,
            ignored: true,
            queued: false,
            alreadyCompleted: false,
        };
    }

    const { artifact, session } = artifactResult;
    const acknowledgedAt = new Date();

    if (!isSessionIngestImmutable(session)) {
        await markSessionIngestActivity(session.id, {
            at: acknowledgedAt,
            observedActivityAt: session.lastIngestActivityAt,
        });
    }

    if (params.frameCount !== undefined && params.frameCount !== null) {
        await db.update(recordingArtifacts)
            .set({ frameCount: params.frameCount })
            .where(eq(recordingArtifacts.id, artifact.id));
    }

    let jobState: QueueArtifactJobResult = { queued: false, alreadyCompleted: false };
    if (artifact.status === 'uploaded') {
        jobState = await ensureArtifactProcessingJob(
            { ...artifact, projectId: session.projectId },
            session.projectId,
        );
    } else if (artifact.status === 'ready') {
        jobState = { queued: false, alreadyCompleted: true };
    }

    const isReplayKind = isReplayArtifactKind(artifact.kind);
    if (isReplayKind && artifact.status === 'pending') {
        logger.warn(
            {
                event: 'ingest.segment_complete_while_pending',
                projectId: params.projectId,
                sessionId: session.id,
                artifactId: artifact.id,
                kind: artifact.kind,
                clientUploadId: params.clientUploadId,
                actualSizeBytes: params.actualSizeBytes ?? null,
                frameCount: params.frameCount ?? null,
            },
            'ingest.segment_complete_while_pending',
        );
    }

    logger.info({
        event: 'artifact.complete_received',
        projectId: params.projectId,
        sessionId: session.id,
        artifactId: artifact.id,
        kind: artifact.kind,
        clientUploadId: params.clientUploadId,
        actualSizeBytes: params.actualSizeBytes ?? null,
        frameCount: params.frameCount ?? null,
        artifactStatus: artifact.status,
        queued: jobState.queued,
        alreadyCompleted: jobState.alreadyCompleted,
    }, 'artifact.complete_received');

    return {
        success: true,
        ignored: false,
        queued: jobState.queued,
        alreadyCompleted: jobState.alreadyCompleted,
    };
}

// Walk the partial uploaded index instead of checking the same first page
// of live jobs throughout a backlog. Use database precision at the boundary.
// Each worker can restart from the beginning, as the job ID is idempotent.
let uploadedCursor: { createdAt: string; id: string } | null = null;

export async function queueRecoverableArtifacts(limit = 100): Promise<number> {
    // Find uploaded/buffered artifacts with no active BullMQ job.
    // BullMQ's jobId deduplication makes this safe to call even when a job exists.
    const uploadedRows = await db.select({
        artifact: recordingArtifacts,
        projectId: sessions.projectId,
        cursorTime: sql<string>`${recordingArtifacts.createdAt}::text`,
    })
        .from(recordingArtifacts)
        .innerJoin(sessions, eq(recordingArtifacts.sessionId, sessions.id))
        .where(and(
            sql`${recordingArtifacts.status} = 'uploaded'`,
            uploadedCursor ? sql`(${recordingArtifacts.createdAt}, ${recordingArtifacts.id}) >
                (${uploadedCursor.createdAt}::timestamp, ${uploadedCursor.id}::uuid)` : undefined,
        ))
        .orderBy(recordingArtifacts.createdAt, recordingArtifacts.id)
        .limit(limit);

    let queued = 0;
    for (const row of uploadedRows) {
        const enqueued = await enqueueArtifactJob(buildArtifactJobData(row.artifact, row.projectId));
        if (enqueued) {
            queued += 1;
            logger.info({
                event: 'artifact.queued',
                replayArtifact: isReplayArtifactKind(row.artifact.kind),
                sessionId: row.artifact.sessionId,
                artifactId: row.artifact.id,
                kind: row.artifact.kind,
            }, 'artifact.queued');
        }
    }

    const last = uploadedRows.at(-1);
    uploadedCursor = last && uploadedRows.length === limit
        ? { createdAt: last.cursorTime, id: last.artifact.id }
        : null;

    const bufferedRows = await db.select({
        artifact: recordingArtifacts,
        projectId: sessions.projectId,
    })
        .from(recordingArtifacts)
        .innerJoin(sessions, eq(recordingArtifacts.sessionId, sessions.id))
        .where(eq(recordingArtifacts.status, 'buffered'))
        .limit(limit);

    for (const row of bufferedRows) {
        const enqueued = await ensureArtifactFlushJob(row.artifact.id);
        if (enqueued) {
            queued += 1;
            logger.info({
                event: 'artifact.flush_queued',
                replayArtifact: isReplayArtifactKind(row.artifact.kind),
                projectId: row.projectId,
                sessionId: row.artifact.sessionId,
                artifactId: row.artifact.id,
                kind: row.artifact.kind,
            }, 'artifact.flush_queued');
        }
    }

    const readyEventRows = await db.select({
        artifact: recordingArtifacts,
        projectId: sessions.projectId,
    })
        .from(recordingArtifacts)
        .innerJoin(sessions, eq(recordingArtifacts.sessionId, sessions.id))
        .where(and(
            eq(recordingArtifacts.status, 'ready'),
            eq(recordingArtifacts.kind, 'events'),
            or(
                isNull(recordingArtifacts.startTime),
                isNull(recordingArtifacts.endTime),
            ),
        ))
        .orderBy(desc(recordingArtifacts.createdAt))
        .limit(limit);

    for (const row of readyEventRows) {
        const enqueued = await enqueueArtifactJob(buildArtifactJobData(row.artifact, row.projectId));
        if (enqueued) {
            queued += 1;
            logger.info({
                event: 'artifact.ready_event_repair_queued',
                replayArtifact: false,
                projectId: row.projectId,
                sessionId: row.artifact.sessionId,
                artifactId: row.artifact.id,
                kind: row.artifact.kind,
            }, 'artifact.ready_event_repair_queued');
        }
    }

    return queued;
}

export async function recoverStalePendingReplayArtifacts(limit = 100): Promise<StalePendingReplayRecoveryResult> {
    const cutoff = new Date(Date.now() - ABANDONED_ARTIFACT_TTL_MS);
    const rows = await db.select({
        artifact: recordingArtifacts,
        projectId: sessions.projectId,
    })
        .from(recordingArtifacts)
        .innerJoin(sessions, eq(recordingArtifacts.sessionId, sessions.id))
        .where(and(
            eq(recordingArtifacts.status, 'pending'),
            isNull(recordingArtifacts.uploadCompletedAt),
            sql`${recordingArtifacts.kind} in ('screenshots', 'hierarchy', 'rrweb')`,
            lte(recordingArtifacts.createdAt, cutoff),
        ))
        .limit(limit);

    if (rows.length === 0) {
        return { checked: 0, recovered: 0 };
    }

    let recovered = 0;

    // Bound storage concurrency while keeping database updates and enqueueing serial.
    for (let offset = 0; offset < rows.length; offset += 4) {
        const batch = rows.slice(offset, offset + 4);
        const sizes = await Promise.all(batch.map((row) => getObjectSizeBytesForArtifact(
            row.projectId,
            row.artifact.s3ObjectKey,
            row.artifact.endpointId,
        )));
        for (const [index, row] of batch.entries()) {
            const sizeBytes = sizes[index];

            if (!sizeBytes || sizeBytes <= 0) {
                continue;
            }

            const recoveredAt = new Date();
            await db.update(recordingArtifacts)
                .set({
                    status: 'uploaded',
                    sizeBytes,
                    uploadCompletedAt: row.artifact.uploadCompletedAt ?? recoveredAt,
                })
                .where(eq(recordingArtifacts.id, row.artifact.id));

            await markSessionIngestActivity(row.artifact.sessionId, { at: recoveredAt });

            const enqueued = await enqueueArtifactJob(
                buildArtifactJobData({ ...row.artifact, status: 'uploaded' }, row.projectId),
            );

            recovered += 1;
            logger.info({
                event: 'artifact.recovered_from_storage',
                replayArtifact: true,
                sessionId: row.artifact.sessionId,
                artifactId: row.artifact.id,
                kind: row.artifact.kind,
                s3ObjectKey: row.artifact.s3ObjectKey,
                endpointId: row.artifact.endpointId ?? null,
                sizeBytes,
                queued: enqueued,
            }, 'artifact.recovered_from_storage');
        }
    }

    return { checked: rows.length, recovered };
}

export async function abandonExpiredPendingArtifacts(limit = 100): Promise<number> {
    const cutoff = new Date(Date.now() - ABANDONED_ARTIFACT_TTL_MS);
    const replayGraceCutoff = new Date(Date.now() - REPLAY_PENDING_ARTIFACT_GRACE_MS);
    const rows = await db.select({
        id: recordingArtifacts.id,
        sessionId: recordingArtifacts.sessionId,
        kind: recordingArtifacts.kind,
        clientUploadId: recordingArtifacts.clientUploadId,
        s3ObjectKey: recordingArtifacts.s3ObjectKey,
        endpointId: recordingArtifacts.endpointId,
        projectId: sessions.projectId,
    })
        .from(recordingArtifacts)
        .innerJoin(sessions, eq(recordingArtifacts.sessionId, sessions.id))
        .where(and(
            eq(recordingArtifacts.status, 'pending'),
            isNull(recordingArtifacts.uploadCompletedAt),
            lte(recordingArtifacts.createdAt, cutoff),
            sql`(
                ${recordingArtifacts.kind} NOT IN ('screenshots', 'hierarchy', 'rrweb')
                OR ${recordingArtifacts.createdAt} <= ${replayGraceCutoff}
            )`,
        ))
        .limit(limit);

    if (rows.length === 0) {
        return 0;
    }

    const candidates: typeof rows = [];
    for (let offset = 0; offset < rows.length; offset += 4) {
        const batch = rows.slice(offset, offset + 4);
        const inspections = await Promise.all(batch.map(async (row) => {
            if (row.kind !== 'events' && !isReplayArtifactKind(row.kind)) return null;
            return inspectArtifactObject(row.projectId, row.s3ObjectKey, row.endpointId);
        }));
        for (const [index, row] of batch.entries()) {
            const inspection = inspections[index];
            // A relay can finish its PUT just before a database or worker
            // failure. Rescue the event before considering abandonment.
            if (row.kind === 'events' && inspection?.status === 'present' && inspection.sizeBytes > 0) {
                await markArtifactUploadStored({
                    artifactId: row.id,
                    sizeBytes: inspection.sizeBytes,
                    expectedObjectKey: row.s3ObjectKey,
                    endpointId: row.endpointId,
                    expectedEndpointId: row.endpointId,
                    onlyIfPending: true,
                });
            }
            // Unknown storage results are retried by the next sweep.
            if (!inspection || inspection.status === 'missing') candidates.push(row);
        }
    }
    if (candidates.length === 0) return 0;

    const abandonedRows = await db.update(recordingArtifacts)
        .set({ status: 'abandoned' })
        .where(and(
            inArray(recordingArtifacts.id, candidates.map((row) => row.id)),
            eq(recordingArtifacts.status, 'pending'),
            isNull(recordingArtifacts.uploadCompletedAt),
        ))
        .returning({ id: recordingArtifacts.id });
    const abandonedIds = new Set(abandonedRows.map((row) => row.id));
    const abandoned = candidates.filter((row) => abandonedIds.has(row.id));

    const replaySessionIds = new Set<string>();

    // Remove any waiting BullMQ jobs for these artifacts (pending artifacts
    // shouldn't have jobs yet, but guard in case of race)
    for (const row of abandoned) {
        await removeArtifactJobIfQueued(row.id, row.kind);

        const replayArtifact = isReplayArtifactKind(row.kind);
        if (replayArtifact) {
            replaySessionIds.add(row.sessionId);
        }
        logger.warn(
            {
                event: 'artifact.abandoned',
                replayArtifact,
                sessionId: row.sessionId,
                artifactId: row.id,
                kind: row.kind,
                clientUploadId: row.clientUploadId,
                s3ObjectKey: row.s3ObjectKey,
            },
            replayArtifact ? 'ingest.replay_artifact_abandoned' : 'artifact.abandoned',
        );
    }

    for (const sessionId of replaySessionIds) {
        await reconcileSessionState(sessionId);
    }

    return abandoned.length;
}

/**
 * requeueStaleProcessingJobs is no longer needed.
 * BullMQ handles stalled job recovery automatically via the stalledInterval /
 * maxStalledCount Worker options.  This function is kept as a no-op so callers
 * (sessionLifecycleWorker) don't need an immediate follow-up change.
 *
 * @deprecated Remove after BullMQ migration is fully confirmed stable.
 */
export async function requeueStaleProcessingJobs(_limit = 100): Promise<number> {
    return 0;
}
