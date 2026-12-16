import type { Request, Response } from 'express';
import { afterEach, expect, it, vi } from 'vitest';
import { checkRateLimitStrict } from '../db/redis.js';
import { ingestBatchProjectRateLimiter, ingestBatchCompleteProjectRateLimiter, ingestLifecycleProjectRateLimiter } from '../middleware/rateLimit.js';

vi.mock('../db/redis.js', () => ({
    checkRateLimitStrict: vi.fn(),
    getRedis: () => ({ status: 'ready' }),
    getRedisDiagnosticsForLog: () => ({}),
    isRedisConnected: () => true,
}));

afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
});

it('uses one shared admission budget for pause and end without changing the cap', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const limiter = vi.mocked(checkRateLimitStrict);
    const resetAt = Date.now() + 60000;
    limiter.mockResolvedValueOnce({ allowed: false, remaining: 0, resetAt })
        .mockResolvedValueOnce({ allowed: true, remaining: 0, resetAt });
    const next = vi.fn();
    const req = { project: { id: 'p' }, headers: {}, path: '/session/pause-state' } as Request;
    const res = { set: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() } as unknown as Response;
    await ingestLifecycleProjectRateLimiter(req, res, next);
    expect(res.status).toHaveBeenCalledWith(429);
    expect(next).not.toHaveBeenCalled();
    await ingestLifecycleProjectRateLimiter({ ...req, path: '/session/end' } as Request, res, next);
    expect(next).toHaveBeenCalledOnce();
    const budget = ['rate:ingest:project:p:bucket:lifecycle', 60000, 4000, 'admissions'];
    expect(limiter.mock.calls).toEqual([budget, budget]);
});

it('keeps the project admission limits independent for presigns and completions', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const limiter = vi.mocked(checkRateLimitStrict);
    const resetAt = Date.now() + 60000;
    limiter.mockResolvedValueOnce({ allowed: false, remaining: 0, resetAt })
        .mockResolvedValueOnce({ allowed: true, remaining: 1, resetAt });
    const next = vi.fn();
    const req = { project: { id: 'p' }, headers: {}, path: '/presign' } as Request;
    const res = { set: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() } as unknown as Response;
    await ingestBatchProjectRateLimiter(req, res, next);
    expect(res.status).toHaveBeenCalledWith(429);
    expect(next).not.toHaveBeenCalled();
    await ingestBatchCompleteProjectRateLimiter({ ...req, path: '/batch/complete' } as Request, res, next);
    expect(next).toHaveBeenCalledOnce();
    expect(limiter.mock.calls).toEqual([
        ['rate:ingest:project:p:bucket:batch-ingest', 60000, 20000, 'admissions'],
        ['rate:ingest:project:p:bucket:batch-complete', 60000, 20000, 'admissions'],
    ]);
});
