import { ApiServiceUnavailableError } from '~/shared/api/client';

// Cover request attempts, response decoding and the retry delay with one budget.
// Stop waiting even if an intermediate request ignores its AbortSignal.
export async function readWithDeadline<T>(
    lifetime: AbortSignal,
    read: (signal: AbortSignal) => Promise<T>,
    timeoutMs: number,
    message = 'This widget took too long to load.',
): Promise<T> {
    if (lifetime.aborted) throw new DOMException('Cancelled', 'AbortError');
    const request = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let cancel: () => void;
    const interrupted = new Promise<never>((_, reject) => {
        cancel = () => {
            reject(new DOMException('Cancelled', 'AbortError'));
            request.abort();
        };
        lifetime.addEventListener('abort', cancel, { once: true });
        timer = setTimeout(() => {
            reject(new ApiServiceUnavailableError(message, 504));
            request.abort();
        }, timeoutMs);
    });
    try {
        return await Promise.race([read(request.signal), interrupted]);
    } finally {
        clearTimeout(timer!);
        lifetime.removeEventListener('abort', cancel!);
    }
}
