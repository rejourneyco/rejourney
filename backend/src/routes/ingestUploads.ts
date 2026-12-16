import { Router, type Response } from 'express';
import { randomBytes } from 'crypto';
import { and, eq } from 'drizzle-orm';
import { db, projects, sessionMetrics, sessions } from '../db/client.js';
import { logger } from '../logger.js';
import {
    getIngestProjectCache,
    getIngestSessionCache,
    getIdempotencyStatus,
    setIdempotencyStatus,
    setIngestProjectCache,
    setIngestSessionCache,
} from '../db/redis.js';
import { generateS3Key, getEndpointForSession } from '../db/s3.js';
import { apiKeyAuth, requireScope, asyncHandler, ApiError } from '../middleware/index.js';
import {
    ingestBatchPresignRateLimiter,
    ingestBatchCompleteProjectRateLimiter,
    ingestSegmentProjectRateLimiter,
    ingestSegmentPresignRateLimiter,
} from '../middleware/rateLimit.js';
import { updateDeviceUsage } from '../services/recording.js';
import {
    ensureIngestSession,
    ingestSessionSelection,
    maybeBackfillSessionStartedAt,
    setSessionUserDisplayIdIfChanged,
} from '../services/ingestSessionLifecycle.js';
import { checkBillingStatus, getTeamSessionUsage, incrementProjectSessionCount } from '../services/quotaCheck.js';
import { enforceIngestByteBudget } from '../services/ingestByteBudget.js';
import {
    completeArtifactUpload,
    prepareReplayArtifactForUpload,
    registerPendingArtifact,
} from '../services/ingestArtifactLifecycle.js';
import {
    ARTIFACT_UPLOAD_URL_TTL_SECONDS,
    buildArtifactUploadRelayUrl,
    getUploadRelayBuildContext,
} from '../services/ingestUploadRelay.js';
import {
    buildReplaySegmentId,
    eventUploadSuffix,
    extractDeviceIdFromUploadToken,
    parseBatchId,
    parseRequestedSizeBytes,
    parseSegmentId,
} from '../services/ingestProtocol.js';
import { buildSdkTelemetryMergeSet, normalizeSdkTelemetry, updateReplayUploadSdkTelemetry } from '../services/ingestSdkTelemetry.js';
import { getRequestIp } from '../utils/requestIp.js';
import { getRedisDiagnosticsForLog } from '../db/redis.js';
import {
    assertSessionAcceptsNewIngestWork,
    isSessionIngestImmutable,
} from '../services/sessionIngestImmutability.js';
import { selectMaxObservabilityMinutes } from '../services/sessionTiming.js';
import { normalizeArtifactTimeRangeForSession } from '../services/sessionClock.js';
import { assignSessionVisitorById } from '../services/visitorLedger.js';
import { checkSessionArtifactCap } from '../services/ingestSessionArtifactCap.js';
const router = Router();

type ReplayBillingGate = {
    replayQuotaBillingExhausted: boolean;
    reason?: string;
};

function logIngestPresignSkip(meta: {
    route: string;
    projectId: string;
    reason: string;
    sessionId?: string | null;
    kind?: string;
    deduplicated?: boolean;
    extra?: Record<string, unknown>;
}): void {
    logger.info(
        {
            event: 'ingest.presign_skip',
            ...meta,
            ...getRedisDiagnosticsForLog(),
        },
        'ingest.presign_skip',
    );
}

// The request stream can be destroyed just because its body was read.
// Check the response instead. Never cancel upload bodies, completions or
// mutations already in flight when a device loses its connection.
function presignDisconnected(res: Response): boolean {
    return res.destroyed || res.socket?.destroyed === true;
}

/**
 * Per-session upload cap. Answers a capped presign with the `skipUpload` body
 * every SDK already handles (drop the chunk, do not retry) and returns true so
 * the route stops. The once-per-session log line is written by the cap service;
 * rejected presigns are not logged individually. A lost response also stops
 * work here, without telling the SDK to drop anything.
 */
async function shouldStopPresign(
    res: Response,
    params: {
        route: string;
        projectId: string;
        session: { id: string; createdAt?: Date | string | null };
        kind: string;
    },
): Promise<boolean> {
    if (presignDisconnected(res)) return true;
    const decision = await checkSessionArtifactCap({
        projectId: params.projectId,
        sessionId: params.session.id,
        sessionCreatedAt: params.session.createdAt ?? null,
        route: params.route,
        kind: params.kind,
    });
    if (presignDisconnected(res)) return true;
    if (decision.allowed) return false;

    res.json({
        skipUpload: true,
        sessionId: params.session.id,
        reason: decision.message,
    });
    return true;
}

function isProjectSampledOut(project: { sampleRate?: number | null }): boolean {
    const sampleRate = typeof project.sampleRate === 'number' && Number.isFinite(project.sampleRate)
        ? Math.max(0, Math.min(100, Math.round(project.sampleRate)))
        : 100;
    return sampleRate <= 0;
}

function samplingSkipReason(project: { sampleRate?: number | null; recordingEnabled?: boolean | null }, data: any, req: any): string | null {
    if (isProjectSampledOut(project)) {
        return 'project_sample_rate_zero';
    }

    // New SDKs can send isSampledIn=false as a last-resort server-side guard.
    // Older SDKs used the same flag for dashboard recording-disabled telemetry,
    // so keep those observe-only/event-only paths intact.
    if (
        data?.isSampledIn === false &&
        project.recordingEnabled !== false &&
        req?.headers?.['x-rj-observe-only'] !== '1'
    ) {
        return 'client_sampled_out';
    }

    return null;
}

async function resolveReplayBillingGate(teamId: string): Promise<ReplayBillingGate> {
    const billingStatus = await checkBillingStatus(teamId);
    if (!billingStatus.canRecord) {
        throw ApiError.paymentRequired(billingStatus.reason || 'Recording blocked - billing issue');
    }

    const usage = await getTeamSessionUsage(teamId);
    if (!usage.isReplayAtLimit) {
        return { replayQuotaBillingExhausted: false };
    }

    return {
        replayQuotaBillingExhausted: true,
        reason: `Replay quota reached (${usage.sessionReplaysUsed}/${usage.sessionReplayLimit}). Analytics will continue without replay.`,
    };
}

async function findExistingProjectSession(
    projectId: string,
    sessionId?: string | null,
    _options: { hydrateCacheHit?: boolean } = {},
) {
    if (!sessionId) {
        return null;
    }

    const cachedSession = await getIngestSessionCache(projectId, sessionId);
    if (cachedSession) {
        return {
            ...cachedSession,
            __ingestSessionCacheHit: true,
        } as any;
    }

    const [session] = await db
        .select(ingestSessionSelection)
        .from(sessions)
        .where(and(eq(sessions.id, sessionId), eq(sessions.projectId, projectId)))
        .limit(1);

    if (session) {
        setIngestSessionCache(projectId, session as unknown as Record<string, unknown>).catch(() => {});
    }

    return session ?? null;
}

async function loadProjectForIngest(projectId: string) {
    const cachedProject = await getIngestProjectCache(projectId);
    if (cachedProject) {
        return cachedProject as any;
    }

    const [project] = await db
        .select()
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);

    if (project) {
        setIngestProjectCache(projectId, project as unknown as Record<string, unknown>).catch(() => {});
    }

    return project ?? null;
}

router.post(
    '/presign',
    apiKeyAuth,
    requireScope('ingest'),
    ingestBatchPresignRateLimiter,
    asyncHandler(async (req, res) => {
        if (presignDisconnected(res)) return;
        const data = req.body;
        const projectId = req.project!.id;
        const teamId = req.project!.teamId;

        if (!data.contentType || data.batchNumber === undefined || data.sizeBytes === undefined) {
            throw ApiError.badRequest('Missing required fields: contentType, batchNumber, sizeBytes');
        }

        const requestedSizeBytes = parseRequestedSizeBytes(data.sizeBytes);

        const providedSessionId = typeof data.sessionId === 'string' && data.sessionId !== ''
            ? data.sessionId
            : null;
        const sessionId = providedSessionId ?? `session_${Date.now()}_${randomBytes(16).toString('hex')}`;

        const idempotencyKey = req.headers['idempotency-key'] as string;
        if (idempotencyKey) {
            const existing = await getIdempotencyStatus(projectId, idempotencyKey);
            if (presignDisconnected(res)) return;
            if (existing?.status === 'done') {
                logIngestPresignSkip({
                    route: '/api/ingest/presign',
                    projectId,
                    reason: 'idempotency_already_done',
                    sessionId: data.sessionId || null,
                    deduplicated: true,
                });
                res.json({
                    skipUpload: true,
                    deduplicated: true,
                    sessionId: data.sessionId || null,
                    reason: 'Already processed',
                });
                return;
            }
            if (existing?.status === 'processing') {
                logger.info(
                    {
                        event: 'ingest.presign_idempotency_processing',
                        route: '/api/ingest/presign',
                        projectId,
                        sessionId: data.sessionId || null,
                        ...getRedisDiagnosticsForLog(),
                    },
                    'ingest.presign_idempotency_processing',
                );
                res.status(202).json({ message: 'Processing', retryAfter: 5 });
                return;
            }
        }

        const deviceAuthId = extractDeviceIdFromUploadToken(req);

        // Run the byte-budget check, project lookup, and session lookup in parallel —
        // all three are independent and together they were the first sequential wall
        // of DB round-trips on this hot path.
        const [, project, existingSession] = await Promise.all([
            enforceIngestByteBudget({
                projectId,
                deviceId: deviceAuthId,
                clientIp: getRequestIp(req),
                bytes: requestedSizeBytes,
                endpoint: 'presign',
            }),
            loadProjectForIngest(projectId),
            findExistingProjectSession(projectId, providedSessionId),
        ]);

        if (presignDisconnected(res)) return;
        if (!project) {
            throw ApiError.notFound('Project not found');
        }

        if (!project.rejourneyEnabled) {
            throw ApiError.forbidden('Rejourney is disabled for this project');
        }

        const sampleSkipReason = samplingSkipReason(project, data, req);
        if (sampleSkipReason) {
            logIngestPresignSkip({
                route: '/api/ingest/presign',
                projectId,
                reason: sampleSkipReason,
                sessionId,
            });
            res.json({
                skipUpload: true,
                sessionId,
                reason: 'Session sampled out - recording disabled for this session',
            });
            return;
        }

        const replayBillingGate = existingSession
            ? { replayQuotaBillingExhausted: Boolean(existingSession.replayQuotaBillingExhausted) }
            : await resolveReplayBillingGate(teamId);

        // Pass the already-fetched session so ensureIngestSession skips its own SELECT.
        const { session, created: isNewSession } = await ensureIngestSession(projectId, sessionId, req, {
            userId: data.userId,
            platform: data.platform,
            deviceModel: data.deviceModel,
            appVersion: data.appVersion,
            osVersion: data.osVersion,
            os: data.os,
            browser: data.browser,
            browserVersion: data.browserVersion,
            networkType: data.networkType,
            effectiveConnectionType: data.effectiveConnectionType,
            connectionSaveData: data.connectionSaveData,
            deviceId: deviceAuthId || undefined,
            sdkVersion: typeof data.sdkVersion === 'string' ? data.sdkVersion : undefined,
        }, {
            replayQuotaBillingExhausted: replayBillingGate.replayQuotaBillingExhausted,
        }, existingSession);

        assertSessionAcceptsNewIngestWork(session);

        if (isNewSession && project.rejourneyEnabled) {
            incrementProjectSessionCount(projectId, teamId, 1)
                .then(() => {
                    logger.debug({ projectId, teamId, sessionId: session.id }, 'Captured session counted for usage');
                })
                .catch((err) => {
                    logger.warn({ err, projectId, teamId, sessionId: session.id }, 'Failed to increment captured session count');
                });

            updateDeviceUsage(deviceAuthId || session.deviceId || null, projectId, {
                sessionsStarted: 1,
            }).catch(() => {});
        }

        const presignKind = data.contentType === 'crashes' || data.contentType === 'anrs' ? data.contentType : 'events';
        if (await shouldStopPresign(res, { route: '/api/ingest/presign', projectId, session, kind: presignKind })) {
            return;
        }

        if (deviceAuthId) {
            updateDeviceUsage(deviceAuthId, projectId, { requestCount: 1 }).catch(() => {});
        }

        const contentTypeMap: Record<string, string> = {
            events: 'events',
            crashes: 'crashes',
            anrs: 'anrs',
        };
        const kind = contentTypeMap[data.contentType] || 'events';
        const suffix = data.contentType === 'events' && providedSessionId
            ? eventUploadSuffix(projectId, session.id, data.batchNumber, requestedSizeBytes, data.eventUploadKey)
            : null;
        const requestedBatchId = `batch_${session.id}_${data.contentType}_${data.batchNumber}_${suffix ?? randomBytes(4).toString('hex')}`;
        const filename = `${data.contentType}_${data.batchNumber}_${Date.now()}${suffix ? '_' + suffix : ''}.json.gz`;
        const s3Key = generateS3Key(teamId, projectId, session.id, kind, filename);
        const endpoint = await getEndpointForSession(session.id, projectId);
        if (presignDisconnected(res)) return;

        const artifact = await registerPendingArtifact({
            projectId,
            sessionId: session.id,
            kind,
            s3ObjectKey: s3Key,
            endpointId: endpoint.id,
            clientUploadId: requestedBatchId,
            reuseEventUpload: suffix !== null,
            declaredSizeBytes: requestedSizeBytes,
            timestamp: Date.now(),
            prefetchedSession: session,
        });
        if (presignDisconnected(res)) return;
        const batchId = artifact.clientUploadId ?? requestedBatchId;
        const presignedUrl = buildArtifactUploadRelayUrl({
            artifactId: artifact.id,
            projectId,
            sessionId: session.id,
            kind,
        });

        logger.info({
            sessionId: session.id,
            artifactId: artifact.id,
            batchId,
            contentType: data.contentType,
            batchNumber: data.batchNumber,
            sizeBytes: requestedSizeBytes,
            isKeyframe: data.isKeyframe,
            deviceId: deviceAuthId,
        }, 'Presigned URL generated');

        if (idempotencyKey) {
            await setIdempotencyStatus(projectId, idempotencyKey, 'processing');
        }

        res.json({
            presignedUrl,
            batchId,
            sessionId: session.id,
            s3Key: suffix ? artifact.s3ObjectKey : s3Key,
            endpointId: suffix ? artifact.endpointId : endpoint.id,
        });
    })
);

router.post(
    '/batch/complete',
    apiKeyAuth,
    requireScope('ingest'),
    ingestBatchCompleteProjectRateLimiter,
    asyncHandler(async (req, res) => {
        const { batchId, actualSizeBytes, eventCount, frameCount, sdkTelemetry } = req.body;
        const projectId = req.project!.id;
        const normalizedSdkTelemetry = normalizeSdkTelemetry(sdkTelemetry);

        if (!batchId) {
            throw ApiError.badRequest('batchId is required');
        }

        const { sessionId, contentType, batchNumber } = parseBatchId(batchId);
        const log = logger.child({
            route: '/api/ingest/batch/complete',
            projectId,
            sessionId,
            batchId,
            contentType,
            batchNumber,
        });

        // Read current ingest guards and identity without decoding session events or metadata.
        const [session] = await db
            .select({
                id: sessions.id,
                deviceId: sessions.deviceId,
                userDisplayId: sessions.userDisplayId,
                status: sessions.status,
                recordingDeleted: sessions.recordingDeleted,
                isReplayExpired: sessions.isReplayExpired,
            })
            .from(sessions)
            .where(and(eq(sessions.id, sessionId), eq(sessions.projectId, projectId)))
            .limit(1);

        const sessionOpen = Boolean(session && !isSessionIngestImmutable(session));
        if (normalizedSdkTelemetry && sessionOpen) {
            const sdkUpdates = buildSdkTelemetryMergeSet(normalizedSdkTelemetry);
            if (Object.keys(sdkUpdates).length > 0) {
                await db.update(sessionMetrics)
                    .set(sdkUpdates)
                    .where(eq(sessionMetrics.sessionId, sessionId));
            }
        }

        const completion = await completeArtifactUpload({
            projectId,
            clientUploadId: batchId,
            actualSizeBytes: actualSizeBytes ?? null,
        });

        const deviceId = extractDeviceIdFromUploadToken(req);
        if (sessionOpen && deviceId && session && !session.deviceId) {
            db.update(sessions)
                .set({ deviceId })
                .where(eq(sessions.id, sessionId))
                // Identity just became known: stamp the visitor ledger ordinal (best-effort).
                .then(() => assignSessionVisitorById(sessionId, projectId))
                .catch(() => {});
        }

        const userId = req.body.userId;
        if (
            sessionOpen
            && userId
            && userId !== 'anonymous'
            && typeof userId === 'string'
            && !userId.startsWith('anon_')
        ) {
            setSessionUserDisplayIdIfChanged(session!, userId).catch(() => {});
        }

        updateDeviceUsage(deviceId, projectId, {
            bytesUploaded: actualSizeBytes || 0,
            requestCount: 1,
        }).catch(() => {});

        const idempotencyKey = req.headers['idempotency-key'] as string;
        if (idempotencyKey) {
            await setIdempotencyStatus(projectId, idempotencyKey, 'done', batchId);
        }

        log.info({
            eventCount,
            frameCount,
            actualSizeBytes,
            deviceId,
            userId,
            hadSdkTelemetry: Boolean(normalizedSdkTelemetry && sessionOpen),
            queued: completion.queued,
            alreadyCompleted: completion.alreadyCompleted,
            ignored: completion.ignored,
        }, 'Batch completed');

        res.json({
            success: true,
            queued: completion.queued,
            alreadyCompleted: completion.alreadyCompleted,
        });
    })
);

router.post(
    '/rrweb/presign',
    apiKeyAuth,
    requireScope('ingest'),
    ingestSegmentPresignRateLimiter,
    asyncHandler(async (req, res) => {
        if (presignDisconnected(res)) return;
        const data = req.body;
        const projectId = req.project!.id;
        const teamId = req.project!.teamId;

        if (!data.sessionId || data.sequence === undefined || data.startTime === undefined || data.sizeBytes === undefined) {
            throw ApiError.badRequest('Missing required fields: sessionId, sequence, startTime, sizeBytes');
        }

        const requestedSizeBytes = parseRequestedSizeBytes(data.sizeBytes);
        const idempotencyKey = req.headers['idempotency-key'] as string;
        if (idempotencyKey) {
            const existing = await getIdempotencyStatus(projectId, idempotencyKey);
            if (presignDisconnected(res)) return;
            if (existing?.status === 'done') {
                logIngestPresignSkip({
                    route: '/api/ingest/rrweb/presign',
                    projectId,
                    reason: 'idempotency_already_done',
                    sessionId: data.sessionId,
                    kind: 'rrweb',
                    deduplicated: true,
                });
                res.json({
                    skipUpload: true,
                    deduplicated: true,
                    sessionId: data.sessionId,
                    reason: 'Already processed',
                });
                return;
            }
            if (existing?.status === 'processing') {
                logger.info(
                    {
                        event: 'ingest.presign_idempotency_processing',
                        route: '/api/ingest/rrweb/presign',
                        projectId,
                        sessionId: data.sessionId,
                        kind: 'rrweb',
                        ...getRedisDiagnosticsForLog(),
                    },
                    'ingest.presign_idempotency_processing',
                );
                res.status(202).json({ message: 'Processing', retryAfter: 5 });
                return;
            }
        }

        const deviceId = extractDeviceIdFromUploadToken(req);
        const [, project, existingSession] = await Promise.all([
            enforceIngestByteBudget({
                projectId,
                deviceId,
                clientIp: getRequestIp(req),
                bytes: requestedSizeBytes,
                endpoint: 'segment/presign',
            }),
            loadProjectForIngest(projectId),
            findExistingProjectSession(projectId, data.sessionId, { hydrateCacheHit: true }),
        ]);

        if (presignDisconnected(res)) return;
        if (!project) {
            throw ApiError.notFound('Project not found');
        }

        if (!project.rejourneyEnabled) {
            throw ApiError.forbidden('Rejourney is disabled for this project');
        }

        const sampleSkipReason = samplingSkipReason(project, data, req);
        if (sampleSkipReason) {
            logIngestPresignSkip({
                route: '/api/ingest/rrweb/presign',
                projectId,
                reason: sampleSkipReason,
                sessionId: data.sessionId,
                kind: 'rrweb',
            });
            res.json({
                skipUpload: true,
                sessionId: data.sessionId,
                reason: 'Session sampled out - recording disabled for this session',
            });
            return;
        }

        if (!project.recordingEnabled) {
            logIngestPresignSkip({
                route: '/api/ingest/rrweb/presign',
                projectId,
                reason: 'recording_disabled_for_project',
                sessionId: data.sessionId,
                kind: 'rrweb',
            });
            res.json({
                skipUpload: true,
                sessionId: data.sessionId,
                reason: 'Recording disabled for project',
            });
            return;
        }

        const replayBillingGate = existingSession
            ? { replayQuotaBillingExhausted: Boolean(existingSession.replayQuotaBillingExhausted), reason: 'Replay quota reached. Analytics will continue without replay.' }
            : await resolveReplayBillingGate(teamId);
        if (replayBillingGate.replayQuotaBillingExhausted) {
            const { session } = await ensureIngestSession(projectId, data.sessionId, req, {
                platform: 'web',
                deviceModel: data.deviceModel || 'browser',
                appVersion: data.appVersion,
                osVersion: data.osVersion,
                os: data.os,
                browser: data.browser,
                browserVersion: data.browserVersion,
                networkType: data.networkType,
                effectiveConnectionType: data.effectiveConnectionType,
                connectionSaveData: data.connectionSaveData,
                deviceId: deviceId || undefined,
                sdkVersion: typeof data.sdkVersion === 'string' ? data.sdkVersion : undefined,
            }, {
                replayQuotaBillingExhausted: true,
            }, existingSession);
            logIngestPresignSkip({
                route: '/api/ingest/rrweb/presign',
                projectId,
                reason: 'replay_quota_billing_exhausted',
                sessionId: data.sessionId,
                kind: 'rrweb',
            });
            res.json({
                skipUpload: true,
                sessionId: session.id,
                reason: replayBillingGate.reason || 'Replay quota reached. Analytics will continue without replay.',
            });
            return;
        }

        const { session: initialSession, created: isNewSession } = await ensureIngestSession(projectId, data.sessionId, req, {
            platform: 'web',
            deviceModel: data.deviceModel || 'browser',
            appVersion: data.appVersion,
            osVersion: data.osVersion,
            os: data.os,
            browser: data.browser,
            browserVersion: data.browserVersion,
            networkType: data.networkType,
            effectiveConnectionType: data.effectiveConnectionType,
            connectionSaveData: data.connectionSaveData,
            deviceId: deviceId || undefined,
            sdkVersion: typeof data.sdkVersion === 'string' ? data.sdkVersion : undefined,
        }, undefined, existingSession);

        const rawStartTimeInt = Math.floor(Number(data.startTime));
        const rawEndTimeInt = data.endTime ? Math.floor(Number(data.endTime)) : rawStartTimeInt;
        const serverNow = new Date();
        const session = await maybeBackfillSessionStartedAt(
            initialSession.id, rawStartTimeInt, initialSession, serverNow,
        ) ?? initialSession;
        const normalizedTiming = normalizeArtifactTimeRangeForSession({
            session,
            serverNow,
            timestamp: rawStartTimeInt,
            startTime: rawStartTimeInt,
            endTime: rawEndTimeInt,
        });
        const startTimeInt = normalizedTiming.startTime ?? rawStartTimeInt;
        const endTimeInt = normalizedTiming.endTime ?? rawEndTimeInt;

        assertSessionAcceptsNewIngestWork(session);

        const sessionStartMs = session.startedAt instanceof Date
            ? session.startedAt.getTime()
            : new Date(session.startedAt).getTime();
        if (Number.isFinite(sessionStartMs)) {
            const maxObservabilityMinutes = selectMaxObservabilityMinutes(project, 'web');
            const maxObservabilityMs = maxObservabilityMinutes * 60 * 1000;
            const wallGraceMs = 120_000;
            const elapsedStartMs = startTimeInt - sessionStartMs;
            const elapsedEndMs = endTimeInt - sessionStartMs;

            if (elapsedStartMs > maxObservabilityMs) {
                logIngestPresignSkip({
                    route: '/api/ingest/rrweb/presign',
                    projectId,
                    reason: 'exceeds_web_max_observability_duration',
                    sessionId: data.sessionId,
                    kind: 'rrweb',
                    extra: {
                        startTimeInt,
                        endTimeInt,
                        sessionStartMs,
                        elapsedStartMs,
                        maxObservabilityMs,
                        maxObservabilityMinutes,
                    },
                });

                res.json({
                    skipUpload: true,
                    sessionId: data.sessionId,
                    reason: `Web observability limit exceeded (${maxObservabilityMinutes} minutes max)`,
                });
                return;
            }

            if (elapsedEndMs > maxObservabilityMs + wallGraceMs) {
                logIngestPresignSkip({
                    route: '/api/ingest/rrweb/presign',
                    projectId,
                    reason: 'exceeds_web_max_observability_duration_end',
                    sessionId: data.sessionId,
                    kind: 'rrweb',
                    extra: {
                        startTimeInt,
                        endTimeInt,
                        sessionStartMs,
                        elapsedEndMs,
                        maxObservabilityMs,
                        wallGraceMs,
                        maxObservabilityMinutes,
                    },
                });

                res.json({
                    skipUpload: true,
                    sessionId: data.sessionId,
                    reason: `Web observability limit exceeded (${maxObservabilityMinutes} minutes max)`,
                });
                return;
            }
        }

        if (isNewSession && project.rejourneyEnabled) {
            incrementProjectSessionCount(projectId, teamId, 1)
                .then(() => {
                    logger.debug({ projectId, teamId, sessionId: session.id }, 'Captured session counted for usage');
                })
                .catch((err) => {
                    logger.warn({ err, projectId, teamId, sessionId: session.id }, 'Failed to increment captured session count');
                });

            updateDeviceUsage(deviceId || session.deviceId || null, projectId, {
                sessionsStarted: 1,
            }).catch(() => {});
        }

        if (deviceId) {
            updateDeviceUsage(deviceId, projectId, { requestCount: 1 }).catch(() => {});
        }

        if (await shouldStopPresign(res, { route: '/api/ingest/rrweb/presign', projectId, session, kind: 'rrweb' })) {
            return;
        }

        const uploadId = buildReplaySegmentId({
            sessionId: session.id,
            kind: 'rrweb',
            startTime: startTimeInt,
            endTime: endTimeInt,
            frameCount: Number.isFinite(Number(data.eventCount)) ? Number(data.eventCount) : null,
            declaredSizeBytes: requestedSizeBytes,
        });
        const filename = `${startTimeInt}.rrweb.json.gz`;
        const s3Key = generateS3Key(teamId, projectId, session.id, 'rrweb', filename);
        const endpoint = await getEndpointForSession(session.id, projectId);
        if (presignDisconnected(res)) return;

        const preparation = await prepareReplayArtifactForUpload({
            projectId,
            sessionId: session.id,
            kind: 'rrweb',
            s3ObjectKey: s3Key,
            endpointId: endpoint.id,
            clientUploadId: uploadId,
            declaredSizeBytes: requestedSizeBytes,
            timestamp: startTimeInt,
            startTime: startTimeInt,
            endTime: endTimeInt,
            frameCount: Number.isFinite(Number(data.eventCount)) ? Number(data.eventCount) : null,
            prefetchedSession: session,
        });

        if (preparation.action === 'skip') {
            if (idempotencyKey) {
                await setIdempotencyStatus(projectId, idempotencyKey, 'done', uploadId);
            }
            res.json({
                skipUpload: true,
                deduplicated: true,
                sessionId: session.id,
                uploadId,
                segmentId: uploadId,
                reason: 'Already processed',
            });
            return;
        }

        if (presignDisconnected(res)) return;
        const artifact = preparation.artifact;
        const presignedUrl = buildArtifactUploadRelayUrl({
            artifactId: artifact.id,
            projectId,
            sessionId: session.id,
            kind: 'rrweb',
        });

        if (idempotencyKey) {
            await setIdempotencyStatus(projectId, idempotencyKey, 'processing');
        }

        logger.info({
            event: 'ingest.rrweb_relay_url_issued',
            sessionId: session.id,
            projectId,
            artifactId: artifact.id,
            uploadId,
            sequence: data.sequence,
            eventCount: data.eventCount,
            sizeBytes: requestedSizeBytes,
            endpointId: artifact.endpointId ?? endpoint.id,
        }, 'RRWeb presigned URL generated');

        res.json({
            presignedUrl,
            uploadId,
            segmentId: uploadId,
            sessionId: session.id,
            s3Key: artifact.s3ObjectKey,
            endpointId: artifact.endpointId ?? endpoint.id,
        });
    })
);

router.post(
    '/rrweb/complete',
    apiKeyAuth,
    requireScope('ingest'),
    ingestSegmentProjectRateLimiter,
    asyncHandler(async (req, res) => {
        const { uploadId, segmentId, actualSizeBytes, eventCount, sdkTelemetry } = req.body;
        const projectId = req.project!.id;
        const resolvedUploadId = uploadId || segmentId;
        const normalizedSdkTelemetry = normalizeSdkTelemetry(sdkTelemetry);

        if (!resolvedUploadId) {
            throw ApiError.badRequest('uploadId is required');
        }

        const { sessionId, kind, startTime } = parseSegmentId(resolvedUploadId);
        const log = logger.child({
            route: '/api/ingest/rrweb/complete',
            projectId,
            sessionId,
            uploadId: resolvedUploadId,
            kind,
            startTime,
        });

        await updateReplayUploadSdkTelemetry(projectId, sessionId, normalizedSdkTelemetry);

        const completion = await completeArtifactUpload({
            projectId,
            clientUploadId: resolvedUploadId,
            actualSizeBytes: actualSizeBytes ?? null,
            frameCount: eventCount ?? null,
        });

        const deviceId = extractDeviceIdFromUploadToken(req);
        updateDeviceUsage(deviceId, projectId, {
            bytesUploaded: actualSizeBytes || 0,
            requestCount: 1,
        }).catch(() => {});

        const idempotencyKey = req.headers['idempotency-key'] as string;
        if (idempotencyKey) {
            await setIdempotencyStatus(projectId, idempotencyKey, 'done', resolvedUploadId);
        }

        log.info({
            actualSizeBytes,
            eventCount,
            hadSdkTelemetry: Boolean(normalizedSdkTelemetry),
            queued: completion.queued,
            alreadyCompleted: completion.alreadyCompleted,
            ignored: completion.ignored,
        }, 'RRWeb segment completed');

        res.json({
            success: true,
            queued: completion.queued,
            alreadyCompleted: completion.alreadyCompleted,
        });
    })
);

router.post(
    '/segment/presign',
    apiKeyAuth,
    requireScope('ingest'),
    ingestSegmentPresignRateLimiter,
    asyncHandler(async (req, res) => {
        if (presignDisconnected(res)) return;
        const data = req.body;
        const projectId = req.project!.id;
        const teamId = req.project!.teamId;

        if (!data.sessionId || !data.kind || data.startTime === undefined || data.sizeBytes === undefined) {
            throw ApiError.badRequest('Missing required fields: sessionId, kind, startTime, sizeBytes');
        }

        const requestedSizeBytes = parseRequestedSizeBytes(data.sizeBytes);
        if (data.kind !== 'screenshots' && data.kind !== 'hierarchy') {
            throw ApiError.badRequest('kind must be "screenshots" or "hierarchy"');
        }

        const idempotencyKey = req.headers['idempotency-key'] as string;
        if (idempotencyKey) {
            const existing = await getIdempotencyStatus(projectId, idempotencyKey);
            if (presignDisconnected(res)) return;
            if (existing?.status === 'done') {
                logIngestPresignSkip({
                    route: '/api/ingest/segment/presign',
                    projectId,
                    reason: 'idempotency_already_done',
                    sessionId: data.sessionId,
                    kind: data.kind,
                    deduplicated: true,
                });
                res.json({
                    skipUpload: true,
                    deduplicated: true,
                    sessionId: data.sessionId,
                    reason: 'Already processed',
                });
                return;
            }
            if (existing?.status === 'processing') {
                logger.info(
                    {
                        event: 'ingest.presign_idempotency_processing',
                        route: '/api/ingest/segment/presign',
                        projectId,
                        sessionId: data.sessionId,
                        kind: data.kind,
                        ...getRedisDiagnosticsForLog(),
                    },
                    'ingest.presign_idempotency_processing',
                );
                res.status(202).json({ message: 'Processing', retryAfter: 5 });
                return;
            }
        }

        const segmentDeviceId = extractDeviceIdFromUploadToken(req);

        // Byte-budget check, project resolution, and session lookup are all independent
        // — run them in parallel to collapse three serial round-trips into one wall-clock wait.
        const [, project, existingSession] = await Promise.all([
            enforceIngestByteBudget({
                projectId,
                deviceId: segmentDeviceId,
                clientIp: getRequestIp(req),
                bytes: requestedSizeBytes,
                endpoint: 'segment/presign',
            }),
            loadProjectForIngest(projectId),
            findExistingProjectSession(projectId, data.sessionId, { hydrateCacheHit: true }),
        ]);

        if (presignDisconnected(res)) return;
        if (!project) {
            throw ApiError.notFound('Project not found');
        }

        if (!project.rejourneyEnabled) {
            throw ApiError.forbidden('Rejourney is disabled for this project');
        }

        const sampleSkipReason = samplingSkipReason(project, data, req);
        if (sampleSkipReason) {
            logIngestPresignSkip({
                route: '/api/ingest/segment/presign',
                projectId,
                reason: sampleSkipReason,
                sessionId: data.sessionId,
                kind: data.kind,
            });
            res.json({
                skipUpload: true,
                sessionId: data.sessionId,
                reason: 'Session sampled out - recording disabled for this session',
            });
            return;
        }

        if (!project.recordingEnabled && data.kind === 'screenshots') {
            logIngestPresignSkip({
                route: '/api/ingest/segment/presign',
                projectId,
                reason: 'recording_disabled_for_project',
                sessionId: data.sessionId,
                kind: data.kind,
            });
            res.json({
                skipUpload: true,
                sessionId: data.sessionId,
                reason: 'Recording disabled for project',
            });
            return;
        }

        const replayBillingGate = existingSession
            ? { replayQuotaBillingExhausted: Boolean(existingSession.replayQuotaBillingExhausted), reason: 'Replay quota reached. Analytics will continue without replay.' }
            : await resolveReplayBillingGate(teamId);

        // Pass the already-fetched session so ensureIngestSession skips its own SELECT.
        const { session: initialSession, created: isNewSession } = await ensureIngestSession(projectId, data.sessionId, req, {
            platform: data.platform,
            deviceModel: data.deviceModel,
            appVersion: data.appVersion,
            deviceId: segmentDeviceId || undefined,
            sdkVersion: typeof data.sdkVersion === 'string' ? data.sdkVersion : undefined,
        }, {
            replayQuotaBillingExhausted: replayBillingGate.replayQuotaBillingExhausted,
        }, existingSession);

        const rawStartTimeInt = Math.floor(Number(data.startTime));
        const rawEndTimeInt = data.endTime ? Math.floor(Number(data.endTime)) : null;
        const serverNow = new Date();
        // Pass the session we already have so maybeBackfillSessionStartedAt skips its SELECT
        // when the timestamp is already correct (the common case).
        const session = await maybeBackfillSessionStartedAt(
            initialSession.id, rawStartTimeInt, initialSession, serverNow,
        ) ?? initialSession;
        const normalizedTiming = normalizeArtifactTimeRangeForSession({
            session,
            serverNow,
            timestamp: rawStartTimeInt,
            startTime: rawStartTimeInt,
            endTime: rawEndTimeInt,
        });
        const startTimeInt = normalizedTiming.startTime ?? rawStartTimeInt;
        const endTimeInt = normalizedTiming.endTime;

        assertSessionAcceptsNewIngestWork(session);

        if (isNewSession && project.rejourneyEnabled) {
            incrementProjectSessionCount(projectId, teamId, 1)
                .then(() => {
                    logger.debug({ projectId, teamId, sessionId: session.id }, 'Captured session counted for usage');
                })
                .catch((err) => {
                    logger.warn({ err, projectId, teamId, sessionId: session.id }, 'Failed to increment captured session count');
                });

            updateDeviceUsage(segmentDeviceId || session.deviceId || null, projectId, {
                sessionsStarted: 1,
            }).catch(() => {});
        }

        if (data.kind === 'screenshots' && !session.isSampledIn) {
            logIngestPresignSkip({
                route: '/api/ingest/segment/presign',
                projectId,
                reason: 'session_sampled_out',
                sessionId: data.sessionId,
                kind: data.kind,
            });
            res.json({
                skipUpload: true,
                sessionId: data.sessionId,
                reason: 'Session sampled out - recording disabled for this session',
            });
            return;
        }

        if (data.kind === 'screenshots' && session.replayQuotaBillingExhausted) {
            logIngestPresignSkip({
                route: '/api/ingest/segment/presign',
                projectId,
                reason: 'replay_quota_billing_exhausted',
                sessionId: data.sessionId,
                kind: data.kind,
            });
            res.json({
                skipUpload: true,
                sessionId: session.id,
                reason: replayBillingGate.reason || 'Replay quota reached. Analytics will continue without replay.',
            });
            return;
        }

        if ((data.kind === 'screenshots' || data.kind === 'hierarchy') && project.maxRecordingMinutes) {
            const maxRecordingMs = project.maxRecordingMinutes * 60 * 1000;
            const sessionStartMs = session.startedAt.getTime();
            const segmentStartMs = startTimeInt;
            const segmentEndMs = endTimeInt ?? segmentStartMs;
            const wallGraceMs = 120_000;
            const elapsedStartMs = segmentStartMs - sessionStartMs;
            const elapsedEndMs = segmentEndMs - sessionStartMs;

            if (elapsedStartMs > maxRecordingMs) {
                logIngestPresignSkip({
                    route: '/api/ingest/segment/presign',
                    projectId,
                    reason: 'exceeds_max_recording_duration',
                    sessionId: data.sessionId,
                    kind: data.kind,
                    extra: {
                        segmentStartMs,
                        segmentEndMs,
                        sessionStartMs,
                        elapsedStartMs,
                        maxRecordingMs,
                        maxRecordingMinutes: project.maxRecordingMinutes,
                    },
                });

                res.json({
                    skipUpload: true,
                    sessionId: data.sessionId,
                    reason: `Recording limit exceeded (${project.maxRecordingMinutes} minutes max)`,
                });
                return;
            }

            if (elapsedEndMs > maxRecordingMs + wallGraceMs) {
                logIngestPresignSkip({
                    route: '/api/ingest/segment/presign',
                    projectId,
                    reason: 'exceeds_max_recording_duration_end',
                    sessionId: data.sessionId,
                    kind: data.kind,
                    extra: {
                        segmentStartMs,
                        segmentEndMs,
                        sessionStartMs,
                        elapsedEndMs,
                        maxRecordingMs,
                        wallGraceMs,
                        maxRecordingMinutes: project.maxRecordingMinutes,
                    },
                });

                res.json({
                    skipUpload: true,
                    sessionId: data.sessionId,
                    reason: `Recording limit exceeded (${project.maxRecordingMinutes} minutes max)`,
                });
                return;
            }
        }

        if (await shouldStopPresign(res, { route: '/api/ingest/segment/presign', projectId, session, kind: data.kind })) {
            return;
        }

        let extension: string;
        let subFolder: string;

        switch (data.kind) {
            case 'screenshots':
                extension = 'tar.gz';
                subFolder = 'screenshots';
                break;
            case 'hierarchy':
                extension = data.compression === 'gzip' ? 'json.gz' : 'json';
                subFolder = 'hierarchy';
                break;
            default:
                extension = 'bin';
                subFolder = 'other';
        }

        const segmentId = buildReplaySegmentId({
            sessionId: session.id,
            kind: data.kind,
            startTime: startTimeInt,
            endTime: endTimeInt,
            frameCount: data.frameCount,
            declaredSizeBytes: requestedSizeBytes,
        });
        const filename = `${startTimeInt}.${extension}`;
        const s3Key = generateS3Key(teamId, projectId, session.id, subFolder, filename);
        const endpoint = await getEndpointForSession(session.id, projectId);
        if (presignDisconnected(res)) return;

        const preparation = await prepareReplayArtifactForUpload({
            projectId,
            sessionId: session.id,
            kind: data.kind,
            s3ObjectKey: s3Key,
            endpointId: endpoint.id,
            clientUploadId: segmentId,
            declaredSizeBytes: requestedSizeBytes,
            timestamp: startTimeInt,
            startTime: startTimeInt,
            endTime: endTimeInt,
            frameCount: data.frameCount || null,
            prefetchedSession: session,
        });
        if (preparation.action === 'skip') {
            if (idempotencyKey) {
                await setIdempotencyStatus(projectId, idempotencyKey, 'done', segmentId);
            }

            logIngestPresignSkip({
                route: '/api/ingest/segment/presign',
                projectId,
                reason: 'replay_segment_already_processed',
                sessionId: session.id,
                kind: data.kind,
                deduplicated: true,
                extra: { segmentId },
            });

            res.json({
                skipUpload: true,
                deduplicated: true,
                sessionId: session.id,
                segmentId,
                reason: 'Already processed',
            });
            return;
        }

        if (presignDisconnected(res)) return;
        const artifact = preparation.artifact;
        const presignedUrl = buildArtifactUploadRelayUrl({
            artifactId: artifact.id,
            projectId,
            sessionId: session.id,
            kind: data.kind,
        });

        if (segmentDeviceId) {
            updateDeviceUsage(segmentDeviceId, projectId, { requestCount: 1 }).catch(() => {});
        }

        if (idempotencyKey) {
            await setIdempotencyStatus(projectId, idempotencyKey, 'processing');
        }

        const relayCtx = getUploadRelayBuildContext();
        logger.info(
            {
                event: 'ingest.replay_relay_url_issued',
                sessionId: session.id,
                projectId,
                artifactId: artifact.id,
                segmentId,
                kind: data.kind,
                preparationAction: preparation.action,
                isSampledIn: session.isSampledIn,
                recordingEnabled: project.recordingEnabled,
                relayHost: relayCtx.relayHost,
                relayBaseUrl: relayCtx.relayBaseUrl,
                publicBaseSource: relayCtx.publicBaseSource,
                uploadPathTemplate: `/upload/artifacts/${artifact.id}`,
                tokenTtlSeconds: ARTIFACT_UPLOAD_URL_TTL_SECONDS,
                startTime: data.startTime,
                endTime: data.endTime,
                frameCount: data.frameCount,
                sizeBytes: requestedSizeBytes,
                s3KeySuffix: artifact.s3ObjectKey.slice(-80),
                endpointId: artifact.endpointId ?? endpoint.id,
            },
            'ingest.replay_relay_url_issued',
        );

        logger.info({
            sessionId: session.id,
            artifactId: artifact.id,
            segmentId,
            kind: data.kind,
            startTime: data.startTime,
            endTime: data.endTime,
            frameCount: data.frameCount,
            sizeBytes: requestedSizeBytes,
            action: preparation.action,
        }, 'Replay segment presigned URL generated');

        res.json({
            presignedUrl,
            segmentId,
            sessionId: session.id,
            s3Key: artifact.s3ObjectKey,
            endpointId: artifact.endpointId ?? endpoint.id,
        });
    })
);

router.post(
    '/segment/complete',
    apiKeyAuth,
    requireScope('ingest'),
    ingestSegmentProjectRateLimiter,
    asyncHandler(async (req, res) => {
        const { segmentId, actualSizeBytes, frameCount, sdkTelemetry } = req.body;
        const projectId = req.project!.id;
        const normalizedSdkTelemetry = normalizeSdkTelemetry(sdkTelemetry);

        if (!segmentId) {
            throw ApiError.badRequest('segmentId is required');
        }

        const { sessionId, kind, startTime } = parseSegmentId(segmentId);
        const log = logger.child({
            route: '/api/ingest/segment/complete',
            projectId,
            sessionId,
            segmentId,
            kind,
            startTime,
        });

        await updateReplayUploadSdkTelemetry(projectId, sessionId, normalizedSdkTelemetry);

        const completion = await completeArtifactUpload({
            projectId,
            clientUploadId: segmentId,
            actualSizeBytes: actualSizeBytes ?? null,
            frameCount: frameCount ?? null,
        });

        const deviceId = extractDeviceIdFromUploadToken(req);
        updateDeviceUsage(deviceId, projectId, {
            bytesUploaded: actualSizeBytes || 0,
            requestCount: 1,
        }).catch(() => {});

        const idempotencyKey = req.headers['idempotency-key'] as string;
        if (idempotencyKey) {
            await setIdempotencyStatus(projectId, idempotencyKey, 'done', segmentId);
        }

        log.info({
            actualSizeBytes,
            frameCount,
            hadSdkTelemetry: Boolean(normalizedSdkTelemetry),
            queued: completion.queued,
            alreadyCompleted: completion.alreadyCompleted,
            ignored: completion.ignored,
        }, 'Replay segment completed');

        res.json({
            success: true,
            queued: completion.queued,
            alreadyCompleted: completion.alreadyCompleted,
        });
    })
);

export default router;
