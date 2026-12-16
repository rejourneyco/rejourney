import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { watchRevenueImport } from './watchRevenueImport';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

function options() {
    return {
        pending: vi.fn(async () => true),
        read: vi.fn(async () => ({ running: true })),
        publish: vi.fn(),
        stillRunning: (data: { running: boolean }) => data.running,
    };
}

it('tracks long imports, shows intermediate totals and stops at the final result', async () => {
    const checks = options();
    watchRevenueImport(checks);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(checks.pending).toHaveBeenCalledTimes(4);
    expect(checks.read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(checks.publish).toHaveBeenCalledWith({ running: true });
    checks.pending.mockResolvedValue(false);
    checks.read.mockResolvedValue({ running: false });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(checks.publish).toHaveBeenLastCalledWith({ running: false });
    expect(checks.publish).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
});

it('leaves hidden panels idle and retries a failed status check with backoff', async () => {
    const checks = options();
    checks.pending.mockRejectedValueOnce(new Error('503')).mockResolvedValue(false);
    checks.read.mockResolvedValue({ running: false });
    const doc = { hidden: true };
    vi.stubGlobal('document', doc);
    watchRevenueImport(checks);
    await vi.advanceTimersByTimeAsync(17_000);
    expect(checks.pending).not.toHaveBeenCalled();
    doc.hidden = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(checks.publish).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(6000);
    expect(checks.publish).toHaveBeenCalledTimes(1);
});

it.each(['pending', 'read'] as const)('ignores an old project while waiting for %s', async step => {
    const checks = options();
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    checks.pending.mockImplementation(async () => {
        if (step === 'pending') await gate;
        return false;
    });
    checks.read.mockImplementation(async () => { await gate; return { running: true }; });
    const cancel = watchRevenueImport(checks);
    await vi.advanceTimersByTimeAsync(3000);
    cancel();
    finish();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(checks.read).toHaveBeenCalledTimes(step === 'read' ? 1 : 0);
    expect(checks.publish).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
});
