import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createPgliteHarness, PGLITE_START_TIMEOUT_MS, type PgliteHarness } from './helpers/pgliteHarness.js';

const state = vi.hoisted(() => ({
    pg: null as PgliteHarness | null,
    inspect: vi.fn(),
    work: vi.fn(),
    exists: vi.fn(),
}));
vi.mock('../db/client.js', async () => ({ ...await import('../db/schema.js'), db: state.pg!.db }));
vi.mock('../middleware/index.js', async () => ({ ApiError: (await import('../middleware/errorHandler.js')).ApiError }));
vi.mock('../db/s3.js', () => ({ inspectArtifactObject: state.inspect }));
vi.mock('../logger.js', () => ({ logger: { info: vi.fn() } }));
vi.mock('../services/sessionReconciliation.js', () => ({ markSessionIngestActivity: vi.fn() }));
vi.mock('../services/ingestRevenueHint.js', () => ({}));
vi.mock('../services/verifyStoredEvent.js', () => ({}));
vi.mock('../services/sessionEventRollupQueue.js', () => ({}));
vi.mock('../services/artifactBullQueue.js', () => ({ hasEventUploadWork: state.work }));
vi.mock('../db/redis.js', () => ({ getRedis: () => ({ exists: state.exists }) }));
vi.mock('../config.js', () => ({ config: {} }));
vi.mock('../services/ingestUploadRelay.js', () => ({}));

it('checks the real buffer and BullMQ keys together and fails closed on an unknown result', async () => {
    const { hasEventUploadWork } = await vi.importActual<typeof import('../services/artifactBullQueue.js')>(
        '../services/artifactBullQueue.js',
    );
    for (const count of [0, 1, 2, 3, null, undefined]) {
        state.exists.mockResolvedValueOnce(count);
        await expect(hasEventUploadWork('task')).resolves.toBe(count !== 0);
    }
    expect(state.exists).toHaveBeenCalledWith(
        'artifact:buf:task', 'bull:rj-artifact-flush:flush-task', 'bull:rj-ingest-artifacts:artifact-task',
    );
});

it('resolves repeated event presigns to one row without merging a second purchase', async () => {
    const pg = await createPgliteHarness();
    state.pg = pg;
    try {
        const { registerPendingArtifact } = await import('../services/ingestArtifactLifecycle.js');
        const { eventUploadSuffix, parseBatchId } = await import('../services/ingestProtocol.js');
        const { projectId, sessionIds: [sessionId] } = pg.seed.teamA;
        const payload = Buffer.from('same compressed event bytes');
        const nonce = '488c9361-41c9-4560-b513-c56e91f680ad';
        const digest = (key: string) => createHash('sha256').update(key).update(payload).digest('base64');
        const suffix = (key: string) => eventUploadSuffix(projectId, sessionId, 17, payload.length, digest(key));
        const first = suffix(nonce);
        expect(first).toMatch(/^e[0-9a-f]{32}$/);
        expect(eventUploadSuffix(pg.seed.teamB.projectId, sessionId, 17, payload.length, digest(nonce))).not.toBe(first);
        expect(eventUploadSuffix(projectId, sessionId, 18, payload.length, digest(nonce))).not.toBe(first);
        expect(eventUploadSuffix(projectId, sessionId, 17, 400, digest(nonce))).not.toBe(first);
        const retry = (key: string, index: number) => ({
            projectId, sessionId, reuseEventUpload: true, kind: 'events', declaredSizeBytes: payload.length,
            clientUploadId: `batch_${sessionId}_events_17_${suffix(key)}`,
            s3ObjectKey: `candidate-${index}.json.gz`, endpointId: `store-${index}`,
        });
        const registrations = await Promise.all(Array.from({ length: 12 }, (_, i) => registerPendingArtifact(retry(nonce, i))));
        expect(new Set(registrations.map(row => row.id)).size).toBe(1);
        expect(new Set(registrations.map(row => row.s3ObjectKey)).size).toBe(1);
        const original = registrations[0];
        expect(parseBatchId(original.clientUploadId!)).toEqual({ sessionId, contentType: 'events', batchNumber: '17' });
        await pg.client.query(`UPDATE recording_artifacts SET status='ready', upload_completed_at=now(),
            verified_at=now(), event_rollup_processed_at=now() WHERE id=$1`, [original.id]);
        const retryAfterCommit = await registerPendingArtifact(retry(nonce, 15));
        expect(retryAfterCommit).toMatchObject({
            id: original.id, status: 'ready', s3ObjectKey: original.s3ObjectKey, endpointId: original.endpointId,
            verifiedAt: expect.any(Date), eventRollupProcessedAt: expect.any(Date),
        });
        const second = await registerPendingArtifact(retry('02cf4ad4-cec6-46fb-a724-63c238db5582', 18));
        expect(second.id).not.toEqual(original.id);
        expect(Object.keys(second).sort()).toEqual(['clientUploadId', 'endpointId', 'id', 's3ObjectKey', 'status']);
        const stored = await pg.client.query(
            'SELECT status, client_upload_id, endpoint_id, s3_object_key, declared_size_bytes FROM recording_artifacts WHERE id=$1',
            [second.id],
        );
        expect(stored.rows).toEqual([{
            status: 'pending', client_upload_id: second.clientUploadId, endpoint_id: second.endpointId,
            s3_object_key: second.s3ObjectKey, declared_size_bytes: payload.length,
        }]);
        const other = pg.seed.teamB;
        await expect(registerPendingArtifact({
            ...retry(nonce, 19), sessionId: other.sessionIds[0], projectId: other.projectId,
        })).rejects.toThrow(/conflict/i);
        await expect(registerPendingArtifact({
            ...retry(nonce, 20), clientUploadId: 'wrong-owner', projectId: other.projectId,
        })).rejects.toThrow(/conflict/i);
        const rows = await pg.client.query("SELECT id FROM recording_artifacts WHERE client_upload_id IS NOT NULL");
        expect(rows.rows).toHaveLength(2);
        expect(state.inspect).not.toHaveBeenCalled();
        expect(state.work).not.toHaveBeenCalled();

        // The device went offline between presign and PUT. These rows are
        // deliberately retained, including the original batch ID and key.
        const offline = '02cf4ad4-cec6-46fb-a724-63c238db5582';
        const expire = (id: string) => pg.client.query(
            "UPDATE recording_artifacts SET status='abandoned' WHERE id=$1", [id],
        );
        await expire(second.id);
        state.inspect.mockResolvedValueOnce({ status: 'present', sizeBytes: payload.length })
            .mockResolvedValueOnce({ status: 'unknown' })
            .mockResolvedValue({ status: 'missing' });
        for (const index of [21, 22]) {
            await expect(registerPendingArtifact(retry(offline, index))).rejects.toThrow(/conflict/i);
        }
        expect(state.work).not.toHaveBeenCalled();
        state.work.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('queue unavailable')).mockResolvedValue(false);
        await expect(registerPendingArtifact(retry(offline, 23))).rejects.toThrow(/conflict/i);
        await expect(registerPendingArtifact(retry(offline, 24))).rejects.toThrow(/queue unavailable/);
        expect(state.inspect).toHaveBeenCalledWith(projectId, second.s3ObjectKey, second.endpointId);
        expect(state.work).toHaveBeenCalledWith(second.id);

        const late = await Promise.all([25, 26, 27].map(i => registerPendingArtifact(retry(offline, i))));
        expect(new Set(late.map(row => row.id)).size).toBe(1);
        expect(late[0]).toMatchObject({ clientUploadId: second.clientUploadId + 'r', status: 'pending' });
        expect(late[0].s3ObjectKey).not.toEqual(second.s3ObjectKey);
        expect(parseBatchId(late[0].clientUploadId!)).toEqual({ sessionId, contentType: 'events', batchNumber: '17' });
        await pg.client.query("UPDATE recording_artifacts SET status='uploaded',upload_completed_at=now() WHERE id=$1", [late[0].id]);
        await expect(registerPendingArtifact(retry(offline, 28))).resolves.toMatchObject({ id: late[0].id, status: 'uploaded' });
        const prior = await pg.client.query('SELECT status, s3_object_key FROM recording_artifacts WHERE id=$1', [second.id]);
        expect(prior.rows).toEqual([{ status: 'abandoned', s3_object_key: second.s3ObjectKey }]);
        await expire(late[0].id);
        await expect(registerPendingArtifact(retry(offline, 29))).rejects.toThrow(/conflict/i);

        const bounded = '02cf4ad4-cec6-46fb-a724-63c238db5583';
        for (let index = 0; index <= 3; index++) {
            const slot = await registerPendingArtifact(retry(bounded, 30 + index));
            expect(slot.clientUploadId).toBe(retry(bounded, 30).clientUploadId + 'r'.repeat(index));
            await expire(slot.id);
        }
        await expect(registerPendingArtifact(retry(bounded, 34))).rejects.toThrow(/conflict/i);
    } finally {
        await pg.close();
    }
}, PGLITE_START_TIMEOUT_MS);
