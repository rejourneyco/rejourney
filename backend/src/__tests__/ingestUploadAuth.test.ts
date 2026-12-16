import { createHmac } from 'node:crypto';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redis = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../db/redis.js', () => ({ getRedis: () => redis }));
vi.mock('../logger.js', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { config } from '../config.js';
import { apiKeyAuth } from '../middleware/auth.js';

const projectId = 'app-for-auth-test';
const deviceId = 'device-for-auth-test';
function uploadToken(extra: Record<string, unknown> = {}, current = true) {
    const payload = Buffer.from(JSON.stringify({
        type: 'upload', projectId, deviceId, platform: 'ios', teamId: 'team',
        projectName: 'Test', rejourneyEnabled: true, recordingEnabled: true,
        exp: Math.floor(Date.now() / 1000) + 3600,
        ...extra,
    })).toString('base64');
    const signature = createHmac('sha256', current ? config.INGEST_HMAC_SECRET : 'old-test-key')
        .update(payload).digest('hex');
    return `${payload}.${signature}`;
}

async function authorize(token: string, origin?: string) {
    const req = {
        originalUrl: '/api/ingest/presign',
        headers: { 'x-upload-token': token, ...(origin && { origin }) },
    } as unknown as Request;
    const status = vi.fn().mockReturnThis();
    const res = { status, json: vi.fn() } as unknown as Response;
    const next = vi.fn();
    await apiKeyAuth(req, res, next);
    return { req, status, next };
}

describe('upload token admission', () => {
    beforeEach(() => {
        redis.get.mockReset();
    });
    afterEach(() => { vi.useRealTimers(); });

    it('accepts a signed token without a Redis round trip or a timer', async () => {
        vi.useFakeTimers();
        const { req, next, status } = await authorize(uploadToken());
        expect(next).toHaveBeenCalledOnce();
        expect(status).not.toHaveBeenCalled();
        expect(req.project).toMatchObject({ id: projectId, teamId: 'team' });
        expect(req.apiKey).toMatchObject({ scopes: ['ingest'], projectId });
        expect(redis.get).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('retains the exact stored-token fallback after signing key rotation', async () => {
        vi.useFakeTimers();
        const legacy = uploadToken({}, false);
        redis.get.mockResolvedValue(legacy);
        const { next, status } = await authorize(legacy);
        expect(next).toHaveBeenCalledOnce();
        expect(status).not.toHaveBeenCalled();
        expect(redis.get).toHaveBeenCalledWith(`upload:token:${projectId}:${deviceId}`);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('rejects a token without either a current signature or an exact stored match', async () => {
        redis.get.mockResolvedValue(uploadToken());
        const { next, status } = await authorize(uploadToken({}, false));
        expect(status).toHaveBeenCalledWith(401);
        expect(next).not.toHaveBeenCalled();
    });

    it('does not trust a previous token if Redis is down', async () => {
        vi.useFakeTimers();
        redis.get.mockRejectedValue(new Error('offline'));
        const { next, status } = await authorize(uploadToken({}, false));
        expect(status).toHaveBeenCalledWith(401);
        expect(next).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('bounds a stalled fallback and ignores a late reply', async () => {
        vi.useFakeTimers();
        const token = uploadToken({}, false);
        let reply!: (value: string) => void;
        redis.get.mockReturnValue(new Promise<string>((resolve) => { reply = resolve; }));
        const result = authorize(token);
        await vi.advanceTimersByTimeAsync(210);
        const { next, status } = await result;
        reply(token);
        await Promise.resolve();
        expect(status).toHaveBeenCalledWith(401);
        expect(next).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('rejects expired uploads before consulting the stored token', async () => {
        const expired = uploadToken({ exp: Math.floor(Date.now() / 1000) - 1 });
        redis.get.mockResolvedValue(expired);
        const { next, status } = await authorize(expired);
        expect(status).toHaveBeenCalledWith(401);
        expect(next).not.toHaveBeenCalled();
        expect(redis.get).not.toHaveBeenCalled();
    });

    it('still requires matching browser origins for either validation path', async () => {
        for (const current of [true, false]) {
            const token = uploadToken({ platform: 'web', webOrigin: 'https://site.example' }, current);
            redis.get.mockResolvedValue(token);
            const allowed = await authorize(token, 'https://site.example');
            expect(allowed.next).toHaveBeenCalledOnce();
            const wrong = await authorize(token, 'https://other.example');
            expect(wrong.status).toHaveBeenCalledWith(403);
            expect(wrong.next).not.toHaveBeenCalled();
        }
    });
});
