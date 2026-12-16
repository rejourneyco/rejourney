import { EventEmitter } from 'node:events';
import type { Worker } from 'bullmq';
import RedisMock from 'ioredis-mock';
import { afterEach, expect, it, vi } from 'vitest';
import { recoverQueueWorker } from '../services/recoverQueueWorker.js';

const interval = 120_000;
let seed = 0;
function setup() {
    vi.useFakeTimers();
    const redis = new RedisMock({ port: 5900 + seed++ });
    const toKey = (name: string) => 'bull:rj-replay-artifacts:' + name;
    const keys = Object.fromEntries(
        ['wait', 'active', 'meta', 'limiter', 'completed', 'failed', 'delayed'].map(name => [name, toKey(name)]),
    );
    const worker = Object.assign(new EventEmitter(), {
        name: 'rj-replay-artifacts', isPaused: vi.fn(() => false), isRunning: (): boolean => true,
        keys, toKey,
    });
    const restart = vi.fn();
    const observer = vi.fn(() => redis);
    recoverQueueWorker(worker as unknown as Worker, restart, observer);
    async function waiting(age = interval + 1) {
        await redis.hset(toKey('video'), 'timestamp', String(Date.now() - age));
        await redis.lpush(keys.wait, 'video');
    }
    return { worker, redis, restart, observer, waiting, keys, toKey };
}
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

it('can recover a blocked fetch loop after a disconnect even when BullMQ still reports running', async () => {
    const { worker, redis, restart, waiting, keys, toKey } = setup();
    worker.emit('error', new Error('Connection is closed.'));
    await waiting();
    await vi.advanceTimersByTimeAsync(interval - 1);
    expect(restart).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(restart).toHaveBeenCalledOnce();
    expect(await redis.llen(keys.wait)).toBe(1);
    expect(await redis.get(toKey('oom-recovery'))).toBe('1');
    await vi.advanceTimersByTimeAsync(interval * 2);
    expect(restart).toHaveBeenCalledOnce();
});

it.each(['active', 'paused', 'limiter', 'completed', 'failed', 'permit', 'local pause', 'fresh', 'no job', 'missing job', 'closing'])(
    'does not restart a healthy or intentionally idle queue (%s)', async reason => {
        const { worker, redis, restart, waiting, keys, toKey } = setup();
        if (reason !== 'no job' && reason !== 'missing job' && reason !== 'fresh') await waiting();
        if (reason === 'missing job') await redis.lpush(keys.wait, 'missing');
        if (reason === 'active') await redis.lpush(keys.active, 'in-flight');
        if (reason === 'paused') await redis.hset(keys.meta, 'paused', '1');
        if (reason === 'limiter') await redis.set(keys.limiter, '1', 'EX', 300);
        if (reason === 'completed' || reason === 'failed') {
            await redis.zadd(keys[reason], Date.now() + 1000, 'recent');
        }
        if (reason === 'permit') await redis.set(toKey('oom-recovery'), '1', 'EX', 300);
        if (reason === 'local pause') worker.isPaused.mockReturnValue(true);
        if (reason === 'closing') worker.emit('closing');
        await vi.advanceTimersByTimeAsync(interval - 500);
        if (reason === 'fresh') await waiting(0);
        await vi.advanceTimersByTimeAsync(500);
        expect(restart).not.toHaveBeenCalled();
    },
);

it('does not poll during active work and retries safely on an observer error', async () => {
    const { worker, observer, restart, waiting } = setup();
    await waiting();
    await vi.advanceTimersByTimeAsync(interval - 1);
    worker.emit('active');
    await vi.advanceTimersByTimeAsync(1);
    expect(observer).not.toHaveBeenCalled();
    observer.mockImplementationOnce(() => { throw new Error('unreachable'); });
    await vi.advanceTimersByTimeAsync(interval);
    expect(restart).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(interval);
    expect(restart).toHaveBeenCalledOnce();
});

it('only considers delayed work after the retry is overdue by a full interval', async () => {
    const { worker, redis, keys, toKey, restart } = setup();
    const now = Date.now();
    await redis.hset(toKey('delayed-video'), 'timestamp', String(now - interval * 2));
    await redis.zadd(keys.delayed, (now + 800) * 4096, 'delayed-video');
    worker.emit('error', new Error('OOM command not allowed'));
    await vi.advanceTimersByTimeAsync(interval);
    expect(restart).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(interval);
    expect(restart).toHaveBeenCalledOnce();
});

it('uses the independent observer even when the main worker connection is stuck', async () => {
    const { worker, waiting, restart } = setup();
    worker.isRunning = () => false;
    Object.assign(worker, { client: new Promise(() => {}) });
    await waiting();
    await vi.advanceTimersByTimeAsync(interval * 2);
    expect(restart).toHaveBeenCalledOnce();
});

it('ignores stale probe results after local work resumes', async () => {
    const { worker, observer, restart, redis, waiting } = setup();
    await waiting();
    observer.mockImplementationOnce(() => {
        worker.emit('active');
        return redis;
    });
    await vi.advanceTimersByTimeAsync(interval);
    expect(restart).not.toHaveBeenCalled();
});
