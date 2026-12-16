import { afterEach, describe, expect, it, vi } from 'vitest';
import { claimRevenueRollupSlot, createRevenueNameCache } from '../services/ingestRevenueHint.js';

const { query, redisEval } = vi.hoisted(() => ({
    query: vi.fn(),
    redisEval: vi.fn(),
}));
vi.mock('../db/client.js', () => ({ pool: { query } }));
vi.mock('../db/redis.js', () => ({ getRedis: () => ({ eval: redisEval }) }));

afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.resetAllMocks();
});

describe('configured purchase scheduling hints', () => {
    it('keeps upload verification off the database wait path, scoped by project and time', async () => {
        let ms = 100;
        query.mockResolvedValueOnce({ rows: [{ purchase: ' Paid ', refund: ' Refund ' }] })
            .mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ purchase: 'new', refund: null }] });
        const names = createRevenueNameCache(undefined, () => ms);
        for (let i = 0; i < 1000; i++) expect(names('one')).toBeUndefined();
        expect(query).toHaveBeenCalledOnce();
        expect(query.mock.calls[0][0].values).toEqual(['one']);
        await new Promise(resolve => setImmediate(resolve));
        expect(names('one')).toEqual(['Paid', 'Refund']);
        ms += 500;
        expect(names('two')).toBeUndefined();
        await new Promise(resolve => setImmediate(resolve));
        expect(names('two')).toBeUndefined();
        expect(query).toHaveBeenCalledTimes(2);
        expect(names('one')).toEqual(['Paid', 'Refund']);
        ms += 120_000;
        expect(names('one')).toBeUndefined();
        await new Promise(resolve => setImmediate(resolve));
        expect(names('one')).toEqual(['new']);
    });

    it('caps outstanding lookups and leaves normal work alone on failures', async () => {
        let ms = 1;
        const load = vi.fn().mockRejectedValueOnce(new Error('offline'))
            .mockImplementation(() => new Promise(() => {}));
        const names = createRevenueNameCache(load, () => ms);
        expect(names('p')).toBeUndefined();
        await new Promise(resolve => setImmediate(resolve));
        ms += 1000;
        expect(names('p')).toBeUndefined();
        expect(load).toHaveBeenCalledOnce();
        for (let i = 0; i < 30; i++) {
            ms += 500;
            expect(names('new-' + i)).toBeUndefined();
        }
        expect(load).toHaveBeenCalledTimes(3);
    });

    it('only grants explicit claims and fails closed to normal scheduling', async () => {
        redisEval.mockResolvedValueOnce(1).mockResolvedValueOnce(0).mockRejectedValueOnce(new Error('offline'));
        expect(await claimRevenueRollupSlot('a')).toBe(true);
        expect(redisEval).toHaveBeenCalledWith(expect.any(String), 2, 'rj:{revenue-rollup}:global', 'rj:{revenue-rollup}:project:a');
        expect(await claimRevenueRollupSlot('b')).toBe(false);
        expect(await claimRevenueRollupSlot('c')).toBe(false);
        vi.useFakeTimers();
        redisEval.mockImplementation(() => new Promise(() => {}));
        const slow = claimRevenueRollupSlot('slow');
        await vi.advanceTimersByTimeAsync(120);
        expect(await slow).toBe(false);
    });

    it('can disable all additional lookup and scheduling work', async () => {
        vi.stubEnv('RJ_REVENUE_ROLLUP_HINTS', 'false');
        expect(createRevenueNameCache()('p')).toBeUndefined();
        expect(await claimRevenueRollupSlot('p')).toBe(false);
        expect(query).not.toHaveBeenCalled();
        expect(redisEval).not.toHaveBeenCalled();
    });
});
