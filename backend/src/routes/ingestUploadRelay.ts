import { Router, type Request } from 'express';
import { eq } from 'drizzle-orm';
import { db, recordingArtifacts, sessions } from '../db/client.js';
import { config } from '../config.js';
import { ApiError, asyncHandler } from '../middleware/index.js';
import { logger } from '../logger.js';
import {
    markArtifactBuffered,
    markArtifactUploadStored,
    markArtifactUploadInterrupted,
} from '../services/ingestArtifactLifecycle.js';
import {
    verifyArtifactUploadRelayTokenResult,
} from '../services/ingestUploadRelay.js';
import { claimEventBuffer, deleteArtifactBuffer, getRedisDiagnosticsForLog, setArtifactBuffer } from '../db/redis.js';
import { uploadToS3ForArtifact } from '../db/s3.js';
import { acquireLock } from '../services/distributedLock.js';
import { assertSessionAcceptsNewIngestWork } from '../services/sessionIngestImmutability.js';

const router = Router();
// Keep slow object storage from retaining unbounded relay bodies in the API.
const directUploads = { active: 0, limit: 4 };
// Separate capacity for small event payloads. At most 2 MiB of event bodies
// per process can be in this lane. Large replays keep their original cap.
const smallEventUploads = { active: 0, limit: 32 };
const SMALL_EVENT_MAX_BYTES = 64 * 1024;
const MAX_EARLY_READS = 128;
let earlyReads = 0;

function parseContentLength(value: string | undefined): number | null {
    if (!value) return null;
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 0) return null;
    return parsed;
}

async function collectRequestBody(req: Request, maxBytes: number, contentLength: number | null): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Buffer);
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) {
            throw ApiError.badRequest('Artifact exceeds ingest max object size');
        }
        chunks.push(buf);
    }

    if (contentLength !== null && totalBytes !== contentLength) {
        throw ApiError.badRequest('Artifact body length does not match Content-Length');
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
}

// The client may disconnect while the artifact lookup waits for a connection.
// Read a small, signed request in parallel so a complete body survives that
// wait. Keep at most 8 MiB of payloads here, including completed reads whose
// lookup is still pending. Storage and acknowledgements still require all guards.
function readSmallBodyDuringLookup(
    req: Request,
    contentLength: number | null,
    lookup: Promise<unknown>,
): Promise<Buffer> | null {
    if (contentLength === null || contentLength < 1 ||
        contentLength > Math.min(SMALL_EVENT_MAX_BYTES, config.INGEST_MAX_OBJECT_BYTES) ||
        earlyReads >= MAX_EARLY_READS) return null;

    earlyReads++;
    const body = collectRequestBody(req, contentLength, contentLength);
    // Attach both rejection handlers immediately. Invalid or already completed
    // artifacts can return without awaiting the stream.
    void Promise.allSettled([lookup, body]).then(() => { earlyReads--; });
    return body;
}

router.put(
    '/artifacts/:artifactId',
    asyncHandler(async (req, res) => {
        const artifactId = req.params.artifactId;
        const token = typeof req.query.token === 'string' ? req.query.token : undefined;
        const tokenResult = verifyArtifactUploadRelayTokenResult(token, artifactId);

        if (!tokenResult.ok) {
            logger.warn(
                {
                    event: 'ingest.relay_auth_failed',
                    artifactId,
                    reason: tokenResult.reason,
                    hasToken: Boolean(token),
                    ...getRedisDiagnosticsForLog(),
                },
                'ingest.relay_auth_failed',
            );
            throw ApiError.forbidden('Invalid or expired upload token');
        }
        const payload = tokenResult.payload;

        const lookup = Promise.resolve(db.select({
            // Avoid transferring and decoding the session event history on every PUT.
            artifact: {
                id: recordingArtifacts.id,
                status: recordingArtifacts.status,
                kind: recordingArtifacts.kind,
                endpointId: recordingArtifacts.endpointId,
                s3ObjectKey: recordingArtifacts.s3ObjectKey,
            },
            session: {
                id: sessions.id,
                projectId: sessions.projectId,
                status: sessions.status,
                recordingDeleted: sessions.recordingDeleted,
                isReplayExpired: sessions.isReplayExpired,
            },
        })
            .from(recordingArtifacts)
            .innerJoin(sessions, eq(recordingArtifacts.sessionId, sessions.id))
            .where(eq(recordingArtifacts.id, artifactId))
            .limit(1));
        const contentLength = parseContentLength(req.header('content-length') || undefined);
        const earlyBody = readSmallBodyDuringLookup(req, contentLength, lookup);
        const [artifactResult] = await lookup;

        if (!artifactResult) {
            logger.warn(
                {
                    event: 'ingest.relay_artifact_not_found',
                    artifactId,
                    projectIdFromToken: payload.projectId,
                    sessionIdFromToken: payload.sessionId,
                    ...getRedisDiagnosticsForLog(),
                },
                'ingest.relay_artifact_not_found',
            );
            throw ApiError.notFound('Artifact not found');
        }

        const { artifact, session } = artifactResult;
        if (session.projectId !== payload.projectId || session.id !== payload.sessionId) {
            logger.warn(
                {
                    event: 'ingest.relay_token_scope_mismatch',
                    artifactId,
                    sessionProjectId: session.projectId,
                    tokenProjectId: payload.projectId,
                    sessionId: session.id,
                    tokenSessionId: payload.sessionId,
                    ...getRedisDiagnosticsForLog(),
                },
                'ingest.relay_token_scope_mismatch',
            );
            throw ApiError.forbidden('Upload token scope mismatch');
        }

        try {
            assertSessionAcceptsNewIngestWork(session);
        } catch (err) {
            logger.warn(
                {
                    event: 'ingest.relay_rejected_session_immutable',
                    sessionId: session.id,
                    artifactId,
                    projectId: session.projectId,
                },
                'ingest.relay_rejected_session_immutable',
            );
            throw err;
        }

        if (contentLength && contentLength > config.INGEST_MAX_OBJECT_BYTES) {
            logger.warn(
                {
                    event: 'ingest.relay_payload_too_large',
                    artifactId,
                    contentLength,
                    maxObjectBytes: config.INGEST_MAX_OBJECT_BYTES,
                    ...getRedisDiagnosticsForLog(),
                },
                'ingest.relay_payload_too_large',
            );
            throw ApiError.badRequest('Artifact exceeds ingest max object size');
        }

        const contentType = req.header('content-type') || 'application/octet-stream';
        const log = logger.child({
            route: '/upload/artifacts/:artifactId',
            artifactId,
            sessionId: session.id,
            projectId: session.projectId,
            kind: artifact.kind,
            endpointId: artifact.endpointId ?? null,
            s3ObjectKey: artifact.s3ObjectKey,
        });

        log.info({
            contentLength,
            contentType,
            previousStatus: artifact.status,
        }, 'artifact.upload_received');

        if (artifact.status === 'ready' || artifact.status === 'uploaded') {
            log.info({
                event: 'ingest.relay_artifact_already_stored',
                status: artifact.status,
            }, 'ingest.relay_artifact_already_stored');
            res.status(204).end();
            return;
        }

        if (artifact.status !== 'pending' && artifact.status !== 'buffered') {
            throw ApiError.conflict(`Artifact is not accepting uploads in status ${artifact.status}`);
        }

        let requestInterrupted = Boolean(req.aborted);
        const markInterrupted = () => {
            requestInterrupted = true;
        };
        req.once('aborted', markInterrupted);
        req.once('error', markInterrupted);
        req.once('close', () => {
            if (!req.complete && !res.writableEnded) {
                requestInterrupted = true;
            }
        });

        let body: Buffer;
        try {
            body = await (earlyBody ?? collectRequestBody(req, config.INGEST_MAX_OBJECT_BYTES, contentLength));
        } catch (err) {
            if (err instanceof ApiError) {
                throw err;
            }

            const wasInterrupted = requestInterrupted || req.aborted;
            log.error(
                {
                    event: 'ingest.relay_body_read_failed',
                    wasInterrupted,
                    errorMessage: String(err),
                    contentLength,
                    ...getRedisDiagnosticsForLog(),
                },
                'ingest.relay_body_read_failed',
            );
            // The attempt lost its stream, but a concurrent attempt may still
            // finish. Keep the signed URL usable for a pending event retry.
            if (artifact.status === 'pending' && artifact.kind !== 'events') {
                await markArtifactUploadInterrupted({
                    artifactId: artifact.id,
                    reason: wasInterrupted ? 'relay_upload_aborted' : 'relay_upload_failed',
                    errorMsg: String(err),
                });
            }

            if (!res.headersSent && !res.writableEnded && !res.destroyed) {
                const statusCode = wasInterrupted ? 499 : 503;
                res.status(statusCode).json({
                    error: wasInterrupted ? 'CLIENT_CLOSED_REQUEST' : 'SERVICE_UNAVAILABLE',
                    message: wasInterrupted
                        ? 'Artifact upload interrupted before storage completed'
                        : 'Failed to store artifact upload',
                });
            }
            return;
        }

        const directThreshold = config.INGEST_RELAY_DIRECT_STORAGE_MIN_BYTES;
        const pendingEvent = artifact.kind === 'events' && artifact.status === 'pending' && body.length > 0;
        const smallEvent = pendingEvent && body.byteLength <= SMALL_EVENT_MAX_BYTES;
        const slots = smallEvent ? smallEventUploads : directUploads;
        const eligibleForDirectUpload = directThreshold > 0 && (pendingEvent || body.byteLength >= directThreshold);
        const lease = eligibleForDirectUpload ? await acquireLock(`ingest:relay-upload:${artifact.id}`, 30_000) : null;
        if (lease?.outcome === 'held_by_other') {
            throw ApiError.serviceUnavailable('Another upload for this artifact is in progress');
        }

        try {
            // An unavailable Redis lease must never allow an unconditional
            // overwrite. A conditional PUT can still durably store the event.
            const createOnly = lease?.outcome === 'unavailable' && pendingEvent;
            if ((lease?.outcome === 'acquired' || createOnly) && slots.active < slots.limit) {
                const [currentArtifact] = await db.select({ status: recordingArtifacts.status })
                    .from(recordingArtifacts)
                    .where(eq(recordingArtifacts.id, artifact.id))
                    .limit(1);
                if (!currentArtifact) throw ApiError.notFound('Artifact not found');
                if (currentArtifact.status === 'ready' || currentArtifact.status === 'uploaded') {
                    res.status(204).end();
                    return;
                }
                if (currentArtifact.status !== 'pending' && currentArtifact.status !== 'buffered') {
                    throw ApiError.conflict(`Artifact is not accepting uploads in status ${currentArtifact.status}`);
                }

                if (currentArtifact.status === 'pending' && slots.active < slots.limit) {
                    slots.active++;
                    try {
                        const upload = await uploadToS3ForArtifact(
                            session.projectId, artifact.s3ObjectKey, body,
                            'application/octet-stream',
                            { artifact_id: artifact.id, session_id: session.id, kind: artifact.kind },
                            artifact.endpointId,
                            createOnly ? { createOnly: true } : undefined,
                        );
                        if (upload.success) {
                            const state = await markArtifactUploadStored({
                                artifactId: artifact.id,
                                sizeBytes: body.byteLength,
                                contentType,
                                endpointId: upload.endpointId,
                                onlyIfPending: true,
                                expectedObjectKey: artifact.s3ObjectKey,
                                expectedEndpointId: artifact.endpointId,
                                storedEvent: smallEvent ? {
                                    body,
                                    objectKey: artifact.s3ObjectKey,
                                    endpointId: artifact.endpointId,
                                    sessionId: session.id,
                                    projectId: session.projectId,
                                } : undefined,
                            });
                            if (state.ignored) {
                                throw ApiError.conflict('Artifact stopped accepting uploads');
                            }
                            log.info({
                                event: 'ingest.relay_artifact_stored_direct',
                                receivedBytes: body.byteLength,
                            }, 'ingest.relay_artifact_stored_direct');
                            res.status(204).end();
                            return;
                        }
                        if (createOnly) {
                            // A conflicting PUT may already own the object. Never
                            // schedule a flush that could overwrite that object.
                            throw ApiError.serviceUnavailable('Event storage unavailable, retry upload');
                        }
                        log.warn({ error: upload.error }, 'ingest.relay_direct_storage_falling_back');
                    } finally {
                        slots.active--;
                    }
                }
            }

            if (createOnly) {
                throw ApiError.serviceUnavailable('Event storage busy, retry upload');
            }
            try {
                if (artifact.kind === 'events') {
                    if (!await claimEventBuffer(artifact.id, body)) {
                        throw ApiError.serviceUnavailable('Event buffer changed, retry upload');
                    }
                } else {
                    await setArtifactBuffer(artifact.id, body);
                }
                const bufferState = await markArtifactBuffered(artifact.id);
                if (bufferState.ignored) {
                    throw ApiError.serviceUnavailable('Artifact stopped accepting uploads, retry upload');
                }
                // A late response must not unlink a concurrent event retry.
                // The confirmed storage worker owns cleanup of event buffers.
                if (!bufferState.buffered && artifact.kind !== 'events') {
                    deleteArtifactBuffer(artifact.id).catch((err) => {
                        log.warn({ err }, 'ingest.relay_buffer_cleanup_failed');
                    });
                }
            } catch (err) {
                log.error(
                    {
                        event: 'ingest.relay_buffer_write_failed',
                        errorMessage: String(err),
                        contentLength,
                        receivedBytes: body.byteLength,
                        ...getRedisDiagnosticsForLog(),
                    },
                    'ingest.relay_buffer_write_failed',
                );
                throw ApiError.serviceUnavailable('Failed to buffer artifact upload');
            }

            log.info({
                event: 'ingest.relay_artifact_buffered',
                contentLength,
                receivedBytes: body.byteLength,
                contentType,
            });

            res.status(204).end();
        } finally {
            if (lease?.outcome === 'acquired') await lease.lock.release();
        }
    })
);

export default router;
