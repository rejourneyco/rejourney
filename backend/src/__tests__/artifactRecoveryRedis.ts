import { expect, vi } from 'vitest';
import type { Job } from 'bullmq';

// Exercise real BullMQ lock ownership and retry accounting on a private socket.
export async function expectArtifactRecovery<T>(
    data: T, processJob: (job: Job<T>) => Promise<void>, starts: number,
) {
    const { Queue, Worker } = await import('bullmq');
    const { spawn } = await import('node:child_process');
    const { existsSync, mkdtempSync, rmdirSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'rj-art-'));
    const path = join(dir, 'r.sock');
    const server = spawn('redis-server', [
        '--port', '0', '--unixsocket', path, '--unixsocketperm', '700',
        '--save', '', '--appendonly', 'no',
    ], { cwd: dir, stdio: 'ignore' });
    const exit = new Promise<void>(resolve => server.once('close', () => resolve()));
    try {
        await new Promise<void>((resolve, reject) => {
            server.once('spawn', resolve);
            server.once('error', reject);
        });
        await vi.waitFor(() => expect(existsSync(path)).toBe(true));
        const connection = { path, maxRetriesPerRequest: null };
        const queue = new Queue('artifact-tests', { connection });
        const calls: number[][] = [];
        const worker = new Worker<T>(queue.name, async current => {
            calls.push([current.attemptsStarted, current.attemptsMade]);
            await processJob(current);
        }, { connection });
        try {
            const active = await queue.add('artifact', data, { jobId: 'same-artifact', attempts: 1 });
            await vi.waitFor(async () => {
                expect(await active.getState()).toBe('completed');
            }, { timeout: 12_000, interval: 150 });
            expect(calls).toEqual(Array.from({ length: starts }, (_, i) => [i + 1, 0]));
            expect(await queue.getCompletedCount()).toBe(1);
            expect(await queue.getFailedCount()).toBe(0);
        } finally {
            await worker.close();
            await queue.close();
        }
    } finally {
        server.kill('SIGTERM');
        await exit;
        rmdirSync(dir);
    }
}
