import { beforeEach, expect, it, vi } from 'vitest';
import { snapshotSuffix, trendCalendarStart } from '../utils/rollupCalendar.js';

const redis = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), ttl: vi.fn(), eval: vi.fn() }));
vi.mock('../db/redis.js', () => ({ getRedis: () => redis }));
import { cachedDashboardValue, dashboardSeries, readSeries } from '../services/dashboardSeries.js';

beforeEach(() => {
    vi.resetAllMocks();
    redis.get.mockResolvedValue(null);
    redis.set.mockResolvedValue('OK');
    redis.eval.mockResolvedValue(1);
    redis.ttl.mockResolvedValue(1795);
});

it('does not fill decades before launch or count across a snapshot gap', () => {
    expect(trendCalendarStart('1970-01-01', '2026-10-19')).toBe('2026-10-19');
    expect(trendCalendarStart('2026-11-01', '2026-10-19')).toBe('2026-11-01');
    const days = new Set(['2026-10-30', '2026-11-01', '2026-11-02']);
    expect(snapshotSuffix(days, '2026-11-02')).toBe('2026-11-01');
    expect(snapshotSuffix(days, '2026-11-03')).toBeUndefined();
});

it('shares concurrent misses only within a project, date and lens', async () => {
    const build = vi.fn(async () => ({ daily: [] }));
    await Promise.all(['a:mobile', 'a:mobile', 'b:mobile', 'a:web'].map(key => dashboardSeries(key, true, build)));
    expect(build).toHaveBeenCalledTimes(3);
});

it('serves the old result during a refresh without blocking or starting a duplicate build', async () => {
    redis.get.mockResolvedValue('{"cached":true}');
    redis.ttl.mockResolvedValue(1200);
    let finish!: (s: string) => void;
    const build = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
    const read = () => dashboardSeries('warm', false, build);
    expect(await read()).toBe('{"cached":true}');
    expect(await read()).toBe('{"cached":true}');
    expect(build).toHaveBeenCalledTimes(1);
    finish('new');
    await vi.waitFor(() => expect(redis.set).toHaveBeenCalledWith('warm', '"new"', 'EX', 1800));
});

it('reuses another replica’s result after contention', async () => {
    vi.useFakeTimers();
    try {
        redis.get.mockResolvedValueOnce(null).mockResolvedValue('"winner"');
        redis.set.mockResolvedValue(null);
        const build = vi.fn();
        const result = dashboardSeries('other', false, build);
        await vi.advanceTimersByTimeAsync(1100);
        expect(await result).toBe('"winner"');
        expect(build).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
});

it('shares a bounded miss locally even if Redis refuses writes', async () => {
    const req = { get: () => undefined } as unknown as import('express').Request;
    redis.set.mockRejectedValue(new Error('OOM'));
    const build = vi.fn(async () => ({ sessions: 2 }));
    const read = () => readSeries(req, 'bounded:7d', false, build);
    expect(await Promise.all([read(), read()])).toEqual(['{"sessions":2}', '{"sessions":2}']);
    expect(build).toHaveBeenCalledOnce();
    expect(redis.set).toHaveBeenCalledWith('bounded:7d', '{"sessions":2}', 'EX', 300);
});

it('honors a bounded refresh winner and serves the cache when another caller already won', async () => {
    const req = { get: () => '1' } as unknown as import('express').Request;
    redis.get.mockResolvedValue('"old"');
    const build = vi.fn(async () => 'new');
    expect(await readSeries(req, 'bounded:30d', false, build)).toBe('"new"');
    redis.set.mockResolvedValueOnce(null);
    expect(await readSeries(req, 'bounded:30d', false, build)).toBe('"old"');
    expect(build).toHaveBeenCalledOnce();
});

it('rechecks a bounded cache miss after taking the cross-pod lock', async () => {
    const req = { get: () => undefined } as unknown as import('express').Request;
    redis.get.mockResolvedValueOnce(null).mockResolvedValue('"finished"');
    const build = vi.fn();
    expect(await readSeries(req, 'bounded:90d', false, build)).toBe('"finished"');
    expect(build).not.toHaveBeenCalled();
});

it('shares a short-lived dashboard value without mixing scopes and repairs invalid JSON', async () => {
    const build = vi.fn(async () => ({ sessions: 3 }));
    const read = (key: string) => cachedDashboardValue(key, 15, build);
    const values = await Promise.all([read('one:all'), read('one:all'), read('two:all')]);
    expect(values).toEqual(Array(3).fill({ sessions: 3 }));
    expect(build).toHaveBeenCalledTimes(2);
    expect(redis.set).toHaveBeenCalledWith('one:all', '{"sessions":3}', 'EX', 15);
    redis.get.mockResolvedValue('bad-json');
    expect(await read('one:all')).toEqual({ sessions: 3 });
    redis.get.mockResolvedValue('{"sessions":4}');
    expect(await read('one:all')).toEqual({ sessions: 4 });
    expect(build).toHaveBeenCalledTimes(3);
});

it('returns fresh results if Redis refuses writes and lets errors retry', async () => {
    redis.set.mockRejectedValue(new Error('OOM'));
    await expect(dashboardSeries('fail', false, async () => { throw Error('failed'); })).rejects.toThrow('failed');
    expect(await dashboardSeries('fail', false, async () => 2)).toBe('2');
});
