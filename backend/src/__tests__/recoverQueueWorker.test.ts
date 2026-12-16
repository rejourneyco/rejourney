import { EventEmitter } from 'node:events';
import type { Worker } from 'bullmq';
import { afterEach, expect, it, vi } from 'vitest';
import { recoverQueueWorker } from '../services/recoverQueueWorker.js';

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

function setup() {
    vi.useFakeTimers();
    const redis = {
        llen: vi.fn(async () => 1), zcount: vi.fn(async () => 0),
        hexists: vi.fn(async () => 0), set: vi.fn(async (): Promise<string | null> => 'OK'),
    };
    const worker = Object.assign(new EventEmitter(), {
        client: Promise.resolve(redis), isPaused: () => false, isRunning: vi.fn(() => true),
        keys: { wait: 'wait', delayed: 'delayed', meta: 'meta' },
        toKey: (name: string) => 'test:' + name,
    });
    const restart = vi.fn(() => true);
    recoverQueueWorker(worker as unknown as Worker, restart);
    const oom = () => worker.emit('error', new Error('OOM command not allowed'));
    return { redis, worker, restart, oom };
}

it('detects a stopped loop even if the last active event cancelled the error timer', async () => {
    const { worker, restart, oom } = setup();
    oom();
    worker.emit('active');
    worker.isRunning.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(240000);
    expect(restart).toHaveBeenCalledOnce();
    worker.emit('closing');
    await vi.advanceTimersByTimeAsync(240000);
    expect(restart).toHaveBeenCalledOnce();
});

it('waits for writable Redis and a recovery permit, then restarts once', async () => {
    const { redis, restart, oom } = setup();
    redis.set.mockRejectedValueOnce(new Error('OOM')).mockResolvedValueOnce(null);
    oom();
    oom();
    await vi.advanceTimersByTimeAsync(240000);
    expect(restart).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(240000);
    expect(restart).toHaveBeenCalledTimes(1);
    expect(redis.set).toHaveBeenCalledWith('test:oom-recovery', '1', 'EX', 45, 'NX');
});

it.each(['active', 'closing', 'closed'])('disarms on %s', async event => {
    const { worker, redis, oom } = setup();
    oom();
    worker.emit(event);
    await vi.advanceTimersByTimeAsync(240000);
    expect(redis.llen).not.toHaveBeenCalled();
});

it('ignores unrelated errors, idle queues and pauses, but detects overdue jobs', async () => {
    const { worker, redis, restart, oom } = setup();
    worker.emit('error', new Error('unrelated'));
    await vi.advanceTimersByTimeAsync(120000);
    expect(redis.llen).not.toHaveBeenCalled();
    redis.llen.mockResolvedValue(0);
    oom();
    await vi.advanceTimersByTimeAsync(120000);
    redis.zcount.mockResolvedValue(1);
    redis.hexists.mockResolvedValueOnce(1);
    await vi.advanceTimersByTimeAsync(120000);
    expect(restart).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(120000);
    expect(restart).toHaveBeenCalledOnce();
});

it('does not restart if processing resumes during the probe', async () => {
    const { worker, redis, restart, oom } = setup();
    redis.set.mockImplementation(async () => { worker.emit('active'); return 'OK'; });
    oom();
    await vi.advanceTimersByTimeAsync(240000);
    expect(restart).not.toHaveBeenCalled();
});
