import type { Request, Response } from 'express';
import RedisMock from 'ioredis-mock';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ redis: null as InstanceType<typeof RedisMock> | null }));
vi.mock('../logger.js', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('../db/redis.js', async importOriginal => ({
    ...await importOriginal<typeof import('../db/redis.js')>(),
    getRedis: () => mocks.redis,
    getRedisDiagnosticsForLog: () => ({}),
    isRedisConnected: () => true,
}));

import { checkPresignLimitsWithClient, checkRateLimitWithClient } from '../db/redis.js';
import { ingestBatchPresignRateLimiter, ingestSegmentPresignRateLimiter } from '../middleware/rateLimit.js';

const base = { key: 'project', max: 4, windowMs: 60000 };
const device = { key: 'device', max: 2, windowMs: 30000 };

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    mocks.redis = null;
});

describe('ordered presign admission', () => {
    it.each([false, true])('matches the separate windows and denials with admissionsOnly=%s', async countAdmissionsOnly => {
        const redis = new RedisMock();
        const project = { ...base, key: 'paired:' + countAdmissionsOnly, countAdmissionsOnly };
        const attempts = [0, 0, 7, 8, 8, 9, 30001, 60000, 60001, 60008, 90000, 120000];
        for (const t of attempts) {
            const now = 300000 + t;
            const client = { ...device, key: 'paired-device:' + countAdmissionsOnly };
            const expected = await checkRateLimitWithClient(redis, 'single:' + countAdmissionsOnly,
                base.windowMs, base.max, now, undefined, countAdmissionsOnly ? 'admissions' : 'attempts');
            const final = expected.allowed
                ? await checkRateLimitWithClient(redis, 'single-device:' + countAdmissionsOnly, device.windowMs, device.max, now)
                : expected;
            const actual = await checkPresignLimitsWithClient(redis, project, client, now);
            expect(actual).toEqual({ ...final, projectDenied: !expected.allowed });
            expect(await redis.zcard(project.key)).toBe(await redis.zcard('single:' + countAdmissionsOnly));
            expect(await redis.zcard(client.key)).toBe(await redis.zcard('single-device:' + countAdmissionsOnly));
        }
    });

    it('never spends a device attempt when a project admission is denied', async () => {
        const redis = new RedisMock();
        const project = { ...base, key: 'full-project', max: 1, countAdmissionsOnly: true };
        const first = { ...device, key: 'first' };
        const untouched = { ...device, key: 'second' };
        expect((await checkPresignLimitsWithClient(redis, project, first)).allowed).toBe(true);
        expect((await checkPresignLimitsWithClient(redis, project, untouched)).allowed).toBe(false);
        expect(await redis.exists(untouched.key)).toBe(0);
        expect(await redis.zcard(project.key)).toBe(1);
    });

    it.each([[], [1], [5, 1], [-1, 1], ['x', 1]])('rejects an incomplete or inconsistent script result %#', async (...counts) => {
        await expect(checkPresignLimitsWithClient({ eval: vi.fn(async () => counts) }, base, device))
            .rejects.toThrow('Unexpected Redis');
    });

    it.each([
        { path: '/presign', run: ingestBatchPresignRateLimiter, project: 'batch-ingest', device: 'batch-presign', limit: 120 },
        { path: '/segment/presign', run: ingestSegmentPresignRateLimiter, project: 'segment-ingest', device: 'segment-presign', limit: 1500 },
    ])('checks both existing keys and returns device headers in one call on $path', async ({ path, run, project, device, limit }) => {
        vi.stubEnv('NODE_ENV', 'development');
        const redis = mocks.redis = new RedisMock();
        const evalSpy = vi.spyOn(redis, 'eval');
        const next = vi.fn();
        const req = { path, headers: {}, project: { id: 'project-a' }, body: { deviceId: 'mobile' } } as Request;
        const res = { set: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() } as unknown as Response;
        await run(req, res, next);
        expect(next).toHaveBeenCalledOnce();
        expect(evalSpy).toHaveBeenCalledOnce();
        expect(evalSpy.mock.calls[0].slice(1, 4)).toEqual([2,
            'rate:ingest:project:project-a:bucket:' + project,
            'rate:ingest:device:project:project-a:mobile:bucket:' + device,
        ]);
        expect(res.set).toHaveBeenCalledWith('X-RateLimit-Limit', String(limit));
        expect(res.set).toHaveBeenCalledWith('X-RateLimit-Remaining', String(limit - 1));
    });

    it.each([
        { result: [20001], max: '20000', message: 'Batch ingest rate limit exceeded for this project.' },
        { result: [1, 121], max: '120', message: 'Ingest batch rate limit exceeded for this device.' },
    ])('preserves the $max denial and does not continue', async ({ result, max, message }) => {
        vi.stubEnv('NODE_ENV', 'development');
        const redis = mocks.redis = new RedisMock();
        vi.spyOn(redis, 'eval').mockResolvedValueOnce(result);
        const next = vi.fn();
        const req = { path: '/presign', headers: {}, project: { id: 'p' }, body: { deviceId: 'd' } } as Request;
        const res = { set: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() } as unknown as Response;
        await ingestBatchPresignRateLimiter(req, res, next);
        expect(res.status).toHaveBeenCalledWith(429);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ message }));
        expect(res.set).toHaveBeenCalledWith('X-RateLimit-Limit', max);
        expect(next).not.toHaveBeenCalled();
    });
});
