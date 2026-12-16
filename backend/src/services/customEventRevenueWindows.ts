export function customEventImportLockKey(projectId: string): string {
    return `lock:revenue-custom-events:${projectId}`;
}

/**
 * The indexed pass can bring a recent purchase into the ledger while a large
 * scheduled reconciliation is still catching up. Only run one import at a time
 * under the provider lease. Every range is inclusive at the start and exclusive
 * at the end. The final range stays open for late commits and clock skew.
 */
export async function reconcileCustomEventWindows(options: {
    since: Date;
    signal?: AbortSignal;
    scan: (from: Date, before?: Date) => Promise<number>;
    refresh: () => Promise<number>;
    now?: () => number;
}): Promise<number> {
    const { since, signal, scan, refresh, now = Date.now } = options;
    const started = now();
    const start = since.getTime();
    if (!Number.isFinite(start)) throw new Error('Invalid revenue reconciliation date');
    // A provider with a very old watermark must not generate thousands of queries.
    const step = Math.max(60 * 60_000, Math.ceil((started - start) / 64));
    let nextRefresh = started;
    let imported = 0;

    async function catchUp() {
        signal?.throwIfAborted();
        if (now() < nextRefresh) return;
        imported += await refresh();
        nextRefresh = now() + 2 * 60_000;
    }

    for (let cursor = start; ; cursor += step) {
        await catchUp();
        signal?.throwIfAborted();
        const end = cursor + step;
        const last = end >= started;
        imported += await scan(new Date(cursor), last ? undefined : new Date(end));
        if (last) break;
    }
    await catchUp();
    return imported;
}
