import { request } from 'node:http';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listenEphemeral, type TestServer } from './helpers/httpTestServer.js';

const mocks = vi.hoisted(() => ({
    read: vi.fn(),
    bodyEnded: vi.fn(),
    interrupt: vi.fn(),
    relayError: vi.fn(),
    select: vi.fn(),
    upload: vi.fn(),
    acquire: vi.fn(),
    release: vi.fn(async () => undefined),
    store: vi.fn(),
    buffer: vi.fn(),
    claimEventBuffer: vi.fn(),
    markBuffered: vi.fn(),
    deleteBuffer: vi.fn(),
}));

vi.mock('../db/client.js', async () => {
    const { recordingArtifacts, sessions } = await import('../db/schema.js');
    const chain = { from: () => chain, innerJoin: () => chain, where: () => chain, limit: mocks.read };
    return { recordingArtifacts, sessions, db: { select: (fields: unknown) => {
        mocks.select(fields);
        return chain;
    } } };
});
vi.mock('../logger.js', () => ({
    logger: { warn: vi.fn(), child: () => ({ info: vi.fn(), warn: vi.fn(), error: mocks.relayError }) },
}));
vi.mock('../config.js', () => ({
    config: { INGEST_MAX_OBJECT_BYTES: 4096, INGEST_RELAY_DIRECT_STORAGE_MIN_BYTES: 128 },
}));
vi.mock('../middleware/index.js', async () => {
    const { ApiError, asyncHandler } = await vi.importActual<typeof import('../middleware/errorHandler.js')>('../middleware/errorHandler.js');
    return { ApiError, asyncHandler };
});
vi.mock('../services/ingestUploadRelay.js', () => ({
    verifyArtifactUploadRelayTokenResult: () => ({ ok: true, payload: { projectId: 'project-1', sessionId: 'session-1' } }),
}));
vi.mock('../services/ingestArtifactLifecycle.js', () => ({
    markArtifactBuffered: mocks.markBuffered,
    markArtifactUploadStored: mocks.store,
    markArtifactUploadInterrupted: mocks.interrupt,
}));
vi.mock('../db/redis.js', () => ({
    deleteArtifactBuffer: mocks.deleteBuffer,
    getRedisDiagnosticsForLog: () => ({}),
    setArtifactBuffer: mocks.buffer,
    claimEventBuffer: mocks.claimEventBuffer,
}));
vi.mock('../db/s3.js', () => ({ uploadToS3ForArtifact: mocks.upload }));
vi.mock('../services/distributedLock.js', () => ({ acquireLock: mocks.acquire }));

import router from '../routes/ingestUploadRelay.js';

describe('relay storage routing', () => {
    let server: TestServer;
    const body = 'a'.repeat(128);

    beforeEach(async () => {
        vi.resetAllMocks();
        mocks.read.mockResolvedValueOnce([{
            artifact: {
                id: 'artifact-1', status: 'pending', kind: 'screenshots', endpointId: 'original', s3ObjectKey: 'object',
            },
            session: { id: 'session-1', projectId: 'project-1' },
        }]).mockResolvedValue([{ status: 'pending' }]);
        mocks.acquire.mockResolvedValue({ outcome: 'acquired', lock: { release: mocks.release } });
        mocks.upload.mockResolvedValue({ success: true, endpointId: 'stored' });
        mocks.store.mockResolvedValue({ ignored: false });
        mocks.markBuffered.mockResolvedValue({ buffered: true });
        server = await listenEphemeral();
        const app = express();
        app.use((req, _res, next) => {
            req.once('end', mocks.bodyEnded);
            next();
        });
        app.use(router);
        app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
            res.sendStatus(err.statusCode ?? 500);
        });
        server.handle(app);
    });

    afterEach(async () => {
        await server.close();
    });

    const put = async (baseUrl: string, value: string) =>
        fetch(`${baseUrl}/artifacts/artifact-1?token=test`, { method: 'PUT', body: value });

    it('collects a signed small body while metadata is blocked but never stores before authorization', async () => {
        let release!: () => void;
        const delayed = new Promise<void>((resolve) => { release = resolve; });
        mocks.read.mockReset().mockImplementationOnce(async () => {
            await delayed;
            return [{
                artifact: { id: 'artifact-1', status: 'pending', kind: 'events', endpointId: 'primary', s3ObjectKey: 'e.gz' },
                session: { id: 'session-1', projectId: 'wrong-project' },
            }];
        });
        const response = put(server.baseUrl, 'before-lookup');
        try {
            await vi.waitFor(() => expect(mocks.bodyEnded).toHaveBeenCalledOnce());
            expect(mocks.upload).not.toHaveBeenCalled();
            expect(mocks.buffer).not.toHaveBeenCalled();
        } finally {
            release();
        }
        expect((await response).status).toBe(403);
        expect(mocks.acquire).not.toHaveBeenCalled();
        expect(mocks.upload).not.toHaveBeenCalled();
        expect(mocks.buffer).not.toHaveBeenCalled();
    });

    it('rejects a body above the configured limit without uploading it', async () => {
        const response = await put(server.baseUrl, 'x'.repeat(4097));
        expect(response.status).toBe(400);
        expect(mocks.acquire).not.toHaveBeenCalled();
        expect(mocks.buffer).not.toHaveBeenCalled();
        expect(mocks.upload).not.toHaveBeenCalled();
    });

    it('reads only upload, scope and retention columns', async () => {
        const { sessions, recordingArtifacts } = await import('../db/schema.js');
        expect((await put(server.baseUrl, 'small')).status).toBe(204);
        const { artifact, session } = mocks.select.mock.calls[0][0];
        for (const [fields, table, keys] of [
            [session, sessions, ['id', 'projectId', 'status', 'recordingDeleted', 'isReplayExpired']],
            [artifact, recordingArtifacts, ['id', 'status', 'kind', 'endpointId', 's3ObjectKey']],
        ] as const) {
            expect(Object.keys(fields).sort()).toEqual([...keys].sort());
            for (const key of keys) expect(fields[key]).toBe(Reflect.get(table, key));
        }
    });

    it.each([
        [{ projectId: 'other' }, 403],
        [{ id: 'other' }, 403],
        [{ status: 'deleted' }, 409],
        [{ status: 'failed' }, 409],
        [{ recordingDeleted: true }, 409],
        [{ isReplayExpired: true }, 409],
    ] as const)('rejects session %j before writing bytes', async (changes, expected) => {
        mocks.read.mockReset().mockResolvedValueOnce([{
            artifact: { id: 'artifact-1', status: 'pending' },
            session: { id: 'session-1', projectId: 'project-1', status: 'ready', ...changes },
        }]);
        expect((await put(server.baseUrl, body)).status).toBe(expected);
        expect(mocks.acquire).not.toHaveBeenCalled();
        expect(mocks.upload).not.toHaveBeenCalled();
        expect(mocks.buffer).not.toHaveBeenCalled();
    });

    it('stores eligible bytes in object storage, avoiding the Redis payload and flush queue', async () => {
        const response = await put(server.baseUrl, body);

        expect(response.status).toBe(204);
        expect(mocks.upload).toHaveBeenCalledWith('project-1', 'object', Buffer.from(body), 'application/octet-stream',
            { artifact_id: 'artifact-1', session_id: 'session-1', kind: 'screenshots' }, 'original', undefined);
        expect(mocks.store).toHaveBeenCalledWith(expect.objectContaining({
            artifactId: 'artifact-1', endpointId: 'stored', sizeBytes: 128, onlyIfPending: true,
        }));
        expect(mocks.buffer).not.toHaveBeenCalled();
        expect(mocks.markBuffered).not.toHaveBeenCalled();
        expect(mocks.release).toHaveBeenCalledOnce();
    });

    function pendingEvent() {
        mocks.read.mockReset().mockResolvedValueOnce([{
            artifact: {
                id: 'artifact-1', status: 'pending', kind: 'events', endpointId: 'primary', s3ObjectKey: 'events.gz',
            },
            session: { id: 'session-1', projectId: 'project-1' },
        }]).mockResolvedValue([{ status: 'pending' }]);
    }

    it('accepts a retry after the first event PUT disconnects halfway through its body', async () => {
        pendingEvent();
        const req = request(server.baseUrl + '/artifacts/artifact-1?token=test',
            { method: 'PUT', headers: { 'Content-Length': body.length } });
        req.on('error', () => { /* connection deliberately interrupted */ });
        try {
            req.write(body.slice(0, body.length / 2));
            await vi.waitFor(() => expect(mocks.read).toHaveBeenCalledOnce());
        } finally {
            req.destroy();
        }
        await vi.waitFor(() => expect(mocks.relayError).toHaveBeenCalledWith(
            expect.objectContaining({ event: 'ingest.relay_body_read_failed' }),
            'ingest.relay_body_read_failed',
        ));
        expect(mocks.interrupt).not.toHaveBeenCalled();
        expect(mocks.upload).not.toHaveBeenCalled();
        expect(mocks.markBuffered).not.toHaveBeenCalled();
        pendingEvent();
        expect((await put(server.baseUrl, body)).status).toBe(204);
        expect(mocks.store).toHaveBeenCalledOnce();
        expect(mocks.upload).toHaveBeenCalledOnce();
    });

    it('writes even a small purchase batch durably before acknowledgement', async () => {
        pendingEvent();
        expect((await put(server.baseUrl, 'tiny')).status).toBe(204);
        expect(mocks.upload).toHaveBeenCalledOnce();
        expect(mocks.store).toHaveBeenCalledWith(expect.objectContaining({
            sizeBytes: 4, onlyIfPending: true,
            storedEvent: {
                body: Buffer.from('tiny'), objectKey: 'events.gz', endpointId: 'primary',
                sessionId: 'session-1', projectId: 'project-1',
            },
        }));
        expect(mocks.buffer).not.toHaveBeenCalled();
        expect(mocks.release).toHaveBeenCalledOnce();
    });

    it('uses a create-only object write for events when Redis cannot grant a lease', async () => {
        pendingEvent();
        mocks.acquire.mockResolvedValue({ outcome: 'unavailable' });
        expect((await put(server.baseUrl, 'tiny')).status).toBe(204);
        expect(mocks.upload.mock.calls[0].at(-1)).toEqual({ createOnly: true });
        expect(mocks.store).toHaveBeenCalledOnce();
        expect(mocks.buffer).not.toHaveBeenCalled();
        expect(mocks.release).not.toHaveBeenCalled();
    });

    it('does not overwrite, queue a flush or acknowledge a failed conditional write', async () => {
        pendingEvent();
        mocks.acquire.mockResolvedValue({ outcome: 'unavailable' });
        mocks.upload.mockResolvedValue({ success: false, error: 'precondition failed' });
        expect((await put(server.baseUrl, 'tiny')).status).toBe(503);
        expect(mocks.store).not.toHaveBeenCalled();
        expect(mocks.buffer).not.toHaveBeenCalled();
    });

    it('keeps the existing durable write if another request already finished', async () => {
        pendingEvent();
        mocks.read.mockResolvedValue([{ status: 'uploaded' }]);
        expect((await put(server.baseUrl, 'tiny')).status).toBe(204);
        expect(mocks.upload).not.toHaveBeenCalled();
        expect(mocks.buffer).not.toHaveBeenCalled();
        expect(mocks.release).toHaveBeenCalledOnce();
    });

    it('does not acknowledge or discard an event if its row stopped accepting uploads', async () => {
        pendingEvent();
        mocks.upload.mockResolvedValue({ success: false, error: 'timeout' });
        mocks.claimEventBuffer.mockResolvedValue(true);
        mocks.markBuffered.mockResolvedValue({ ignored: true, buffered: false });
        expect((await put(server.baseUrl, body)).status).toBe(503);
        expect(mocks.deleteBuffer).not.toHaveBeenCalled();
        expect(mocks.release).toHaveBeenCalledOnce();
    });

    it('leaves a different buffered body alone and asks the client to retry', async () => {
        pendingEvent();
        mocks.upload.mockResolvedValue({ success: false, error: 'timeout' });
        mocks.claimEventBuffer.mockResolvedValue(false);
        expect((await put(server.baseUrl, body)).status).toBe(503);
        expect(mocks.claimEventBuffer).toHaveBeenCalledWith('artifact-1', Buffer.from(body));
        expect(mocks.markBuffered).not.toHaveBeenCalled();
        expect(mocks.deleteBuffer).not.toHaveBeenCalled();
        expect(mocks.buffer).not.toHaveBeenCalled();
    });

    it('repairs an interrupted queue handoff for a matching event retry', async () => {
        pendingEvent();
        mocks.upload.mockResolvedValue({ success: false, error: 'timeout' });
        mocks.claimEventBuffer.mockResolvedValue(true);
        expect((await put(server.baseUrl, body)).status).toBe(204);
        expect(mocks.claimEventBuffer).toHaveBeenCalledWith('artifact-1', Buffer.from(body));
        expect(mocks.markBuffered).toHaveBeenCalledWith('artifact-1');
        expect(mocks.deleteBuffer).not.toHaveBeenCalled();
    });

    it('buffers the original bytes when the direct object write fails', async () => {
        mocks.upload.mockResolvedValue({ success: false, error: 'timeout' });

        expect((await put(server.baseUrl, body)).status).toBe(204);
        expect(mocks.store).not.toHaveBeenCalled();
        expect(mocks.buffer).toHaveBeenCalledWith('artifact-1', Buffer.from(body));
        expect(mocks.markBuffered).toHaveBeenCalledWith('artifact-1');
        expect(mocks.release).toHaveBeenCalledOnce();
    });

    it('keeps small uploads on the existing flush path', async () => {
        expect((await put(server.baseUrl, 'small')).status).toBe(204);
        expect(mocks.acquire).not.toHaveBeenCalled();
        expect(mocks.upload).not.toHaveBeenCalled();
        expect(mocks.buffer).toHaveBeenCalledWith('artifact-1', Buffer.from('small'));
    });

    it('preserves a successful object write when updating its record fails', async () => {
        mocks.store.mockRejectedValue(new Error('database unavailable'));

        expect((await put(server.baseUrl, body)).status).toBe(500);
        expect(mocks.buffer).not.toHaveBeenCalled();
        expect(mocks.release).toHaveBeenCalledOnce();
    });

    it('avoids a second write if another request is uploading the same artifact', async () => {
        mocks.acquire.mockResolvedValue({ outcome: 'held_by_other' });

        expect((await put(server.baseUrl, body)).status).toBe(503);
        expect(mocks.upload).not.toHaveBeenCalled();
        expect(mocks.buffer).not.toHaveBeenCalled();
    });
});
