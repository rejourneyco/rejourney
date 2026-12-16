import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCapturedSessionCounter } from '../services/capturedSessionCounter.js';

function barrier() {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    return { release, wait };
}

const period = async () => '2026-12-01';

describe('captured analytics sessions', () => {
    afterEach(() => { vi.useRealTimers(); });

    it('starts the first write immediately and only combines overlapping increments for one team, project and period', async () => {
        vi.useFakeTimers();
        const busy = barrier();
        let current = 'dec';
        const save = vi.fn(async (project: string, team: string, date: string, count: number) => {
            if (project === 'p' && team === 't' && date === 'dec' && count === 1) await busy.wait;
        });
        const lookup = vi.fn(async () => current);
        const counter = createCapturedSessionCounter(lookup, save);
        const first = counter.count('p', 't');
        const followers = [counter.count('p', 't'), counter.count('p', 't')];
        await Promise.resolve();
        expect(save.mock.calls).toEqual([['p', 't', 'dec', 1]]);
        await counter.count('other', 't');
        await counter.count('p', 'other');
        await counter.count('p', 't', 4);
        current = 'jan';
        await counter.count('p', 't');
        busy.release();
        await Promise.all([first, ...followers]);
        expect(lookup).toHaveBeenCalledTimes(7);
        expect(save.mock.calls).toEqual([
            ['p', 't', 'dec', 1], ['other', 't', 'dec', 1], ['p', 'other', 'dec', 1],
            ['p', 't', 'dec', 4], ['p', 't', 'jan', 1], ['p', 't', 'dec', 2],
        ]);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('flushes at 32 and after 50 ms, even when the initial write is stuck', async () => {
        vi.useFakeTimers();
        const busy = barrier();
        const save = vi.fn(async (_p: string, _t: string, _d: string, count: number) => {
            if (count === 1) await busy.wait;
        });
        const counter = createCapturedSessionCounter(period, save);
        const leading = counter.count('p', 't');
        const pending = Array.from({ length: 67 }, () => counter.count('p', 't'));
        await vi.advanceTimersByTimeAsync(49);
        expect(save.mock.calls.map(c => c[3])).toEqual([1, 32, 32]);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.all(pending);
        expect(save.mock.calls.map(c => c[3])).toEqual([1, 32, 32, 3]);
        busy.release();
        await leading;
        await counter.count('p', 't');
        await counter.drain();
        expect(save.mock.calls.map(c => c[3])).toEqual([1, 32, 32, 3, 1]);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('delivers ambiguous write failures to exactly the affected callers without replay', async () => {
        const busy = barrier();
        const commit = vi.fn().mockImplementationOnce(async () => {
            await busy.wait;
            throw new Error('unknown');
        }).mockRejectedValueOnce(new Error('cache failure after commit')).mockResolvedValue(undefined);
        const counter = createCapturedSessionCounter(period, commit);
        const outcomes = Promise.allSettled(Array.from({ length: 6 }, () => counter.count('p', 't')));
        busy.release();
        const results = await outcomes;
        expect(results.map(r => r.status === 'rejected' && r.reason.message))
            .toEqual(['unknown', ...Array(5).fill('cache failure after commit')]);
        await counter.count('p', 't');
        expect(commit.mock.calls.map(c => c[3])).toEqual([1, 5, 1]);
    });

    it('drains lookups, queued writes and failures during graceful shutdown', async () => {
        const fetching = barrier();
        const first = barrier();
        const second = barrier();
        const lookup = vi.fn(async () => { await fetching.wait; return 'period'; })
            .mockRejectedValueOnce(new Error('lookup'));
        const save = vi.fn().mockImplementationOnce(() => first.wait).mockImplementationOnce(() => second.wait);
        const counter = createCapturedSessionCounter(lookup, save);
        const results = Promise.allSettled(Array.from({ length: 5 }, () => counter.count('p', 't')));
        const drained = vi.fn();
        const shutdown = counter.drain().then(drained);
        await Promise.resolve();
        expect(drained).not.toHaveBeenCalled();
        fetching.release();
        await new Promise<void>(r => setImmediate(r));
        expect(save).toHaveBeenCalledTimes(1);
        first.release();
        await new Promise<void>(r => setImmediate(r));
        expect(save.mock.calls.map(c => c[3])).toEqual([1, 3]);
        expect(drained).not.toHaveBeenCalled();
        second.release();
        await shutdown;
        expect(drained).toHaveBeenCalledTimes(1);
        expect((await results).map(r => r.status)).toEqual(['rejected', ...Array(4).fill('fulfilled')]);
    });

    it('preserves counts through overlapping arrivals and out-of-order completions', async () => {
        vi.useFakeTimers();
        const expected = new Map<string, number>();
        const totals = new Map<string, number>();
        let n = 0;
        const counter = createCapturedSessionCounter(period, async (p, t, date, count) => {
            await new Promise(resolve => setTimeout(resolve, (n++ * 43) % 121));
            const key = [p, t, date].join('/');
            totals.set(key, (totals.get(key) ?? 0) + count);
        });
        const requests = [];
        for (let i = 0; i < 3_000; i++) {
            const p = String(i % 5);
            const t = String(i % 3);
            const key = [p, t, await period()].join('/');
            expected.set(key, (expected.get(key) ?? 0) + 1);
            requests.push(counter.count(p, t));
            if (i % 44 === 0) await vi.advanceTimersByTimeAsync(4);
        }
        await vi.runAllTimersAsync();
        await Promise.all(requests);
        await counter.drain();
        expect(totals).toEqual(expected);
        expect(n).toBeLessThan(300);
        expect(vi.getTimerCount()).toBe(0);
    });
});
