import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiReadiness } from '../services/apiReadiness.js';

function delay(ms: number, value = true) {
    return new Promise<boolean>(resolve => setTimeout(resolve, ms, value));
}

describe('API readiness under load', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('runs PostgreSQL and Redis concurrently and shares overlapping probes only', async () => {
        const probes = {
            database: vi.fn(() => delay(1950)),
            redis: vi.fn(() => delay(2600)),
            s3: vi.fn(() => delay(50)),
        };
        const failed = vi.fn();
        const check = createApiReadiness(probes, failed);
        const burst = Promise.all(Array.from({ length: 40 }, () => check()));
        await vi.advanceTimersByTimeAsync(2600);
        expect(await burst).toEqual(Array(40).fill({ database: true, redis: true, s3: true }));
        for (const probe of Object.values(probes)) expect(probe).toHaveBeenCalledOnce();
        const next = check();
        await vi.advanceTimersByTimeAsync(2600);
        await next;
        for (const probe of Object.values(probes)) expect(probe).toHaveBeenCalledTimes(2);
        expect(failed).not.toHaveBeenCalled();
    });

    it('does not let an optional object-store timeout remove a healthy replica', async () => {
        const failed = vi.fn();
        const s3 = vi.fn(() => delay(60000));
        const check = createApiReadiness({ database: async () => true, redis: async () => true, s3 }, failed);
        const result = check();
        await vi.advanceTimersByTimeAsync(250);
        expect(await result).toEqual({ database: true, redis: true, s3: 'unknown' });
        for (let i = 0; i < 10; i++) expect((await check()).s3).toBe('unknown');
        expect(s3).toHaveBeenCalledOnce();
        expect(failed).toHaveBeenCalledExactlyOnceWith('s3', expect.any(Error));
    });

    it.each(['database', 'redis'] as const)('fails closed on a stuck %s read without piling up more work', async (name) => {
        const failed = vi.fn();
        const stuck = vi.fn().mockImplementationOnce(() => delay(30000)).mockResolvedValue(false);
        const check = createApiReadiness({
            database: async () => true, redis: async () => true, s3: async () => false, [name]: stuck,
        }, failed);
        const first = check();
        await vi.advanceTimersByTimeAsync(3500);
        expect((await first)[name]).toBe(false);
        expect((await check())[name]).toBe(false);
        expect(stuck).toHaveBeenCalledOnce();
        expect(failed).toHaveBeenCalledExactlyOnceWith(name, expect.any(Error));
        await vi.advanceTimersByTimeAsync(26500);
        expect((await check())[name]).toBe(false);
        expect(stuck).toHaveBeenCalledTimes(2);
        stuck.mockResolvedValue(true);
        expect(await check()).toEqual({ database: true, redis: true, s3: false });
        expect(vi.getTimerCount()).toBe(0);
    });

    it('handles synchronous errors and asynchronous failures without retaining a failed probe', async () => {
        const failed = vi.fn();
        const database = vi.fn().mockImplementationOnce(() => { throw new Error('connect'); }).mockResolvedValue(true);
        const redis = vi.fn().mockRejectedValueOnce(new Error('disconnect')).mockResolvedValue(true);
        const s3 = vi.fn().mockRejectedValueOnce(new Error('storage')).mockResolvedValue(false);
        const check = createApiReadiness({ database, redis, s3 }, failed);
        expect(await check()).toEqual({ database: false, redis: false, s3: 'unknown' });
        expect(failed).toHaveBeenCalledTimes(3);
        expect(await check()).toEqual({ database: true, redis: true, s3: false });
        expect(vi.getTimerCount()).toBe(0);
    });
});
