// Imports can last minutes. Ask for status first and fetch committed totals
// periodically so a long reconciliation can still show recent purchases.
export function watchRevenueImport<T>(options: {
    pending: () => Promise<boolean>;
    read: () => Promise<T>;
    publish: (data: T) => void;
    stillRunning: (data: T) => boolean;
}): () => void {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    let delay = 3000;
    let nextPreview = Date.now() + 60_000;
    const poll = async () => {
        if (cancelled) return;
        if (typeof document !== 'undefined' && document.hidden) {
            timer = setTimeout(poll, 15_000);
            return;
        }
        try {
            const pending = await options.pending();
            if (cancelled) return;
            if (!pending || Date.now() >= nextPreview) {
                const data = await options.read();
                if (cancelled) return;
                options.publish(data);
                if (!options.stillRunning(data)) return;
                nextPreview = Date.now() + 60_000;
            }
        } catch {
            // Preserve the last successful result across transient outages.
        }
        if (cancelled) return;
        delay = Math.min(delay * 2, 30_000);
        timer = setTimeout(poll, delay);
    };
    timer = setTimeout(poll, delay);
    return () => {
        cancelled = true;
        clearTimeout(timer);
    };
}
