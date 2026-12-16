import { Job, type MinimalQueue } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { artifactAttemptsExhausted } from '../worker/artifactJobAttempts.js';

describe('artifact failure handling', () => {
    it.each([1, 5, 8])('allows all %i configured attempts before marking the artifact failed', async attempts => {
        // Exercise BullMQ's own retry and attempt accounting. Stub only the
        // Redis commands so the test needs no live queue.
        const queue = {
            name: 'test-artifacts', qualifiedName: 'bull:test-artifacts', opts: {}, keys: {},
            toKey: (id: string) => 'bull:test-artifacts:' + id,
            trace: (_kind: unknown, _op: string, _name: string, fn: () => unknown) => fn(),
        } as unknown as MinimalQueue;
        const job = new Job(queue, 'events', { artifactId: 'test' },
            { attempts, backoff: { type: 'exponential', delay: 1000 } }, 'artifact-test');
        const delayed = vi.fn(async () => undefined);
        const finished = vi.fn(async () => undefined);
        Object.assign(job, { scripts: {
            moveToDelayed: delayed, moveToFinished: finished,
            moveToFailedArgs: () => [], moveToFinishedKeys: [],
        } });
        for (let n = 1; n <= attempts; n++) {
            await job.moveToFailed(new Error('temporary storage failure'), 'token');
            expect(job.attemptsMade).toBe(n);
            expect(artifactAttemptsExhausted(job, 5)).toBe(n === attempts);
        }
        expect(delayed).toHaveBeenCalledTimes(attempts - 1);
        expect(finished).toHaveBeenCalledOnce();
    });

    it('respects default retry counts and never treats an unattempted job as exhausted', () => {
        expect(artifactAttemptsExhausted({ attemptsMade: 4, opts: {} }, 5)).toBe(false);
        expect(artifactAttemptsExhausted({ attemptsMade: 8, opts: {} }, 8)).toBe(true);
        expect(artifactAttemptsExhausted({ attemptsMade: 0, opts: { attempts: 0 } }, 5)).toBe(false);
    });
});
