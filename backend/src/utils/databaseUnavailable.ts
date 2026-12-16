// Drizzle wraps pg errors. Classify only connection failures from the initial
// artifact lookup. An upload or a commit may already have side effects.
const unavailableCodes = new Set([
    '08000', '08001', '08003', '08006', '57P01', '57P02', '57P03', '53300',
    'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN',
]);

const unavailableMessages = new Set([
    'timeout exceeded when trying to connect',
    'connection terminated unexpectedly',
    'connection terminated due to connection timeout',
]);

export function isDatabaseUnavailable(err: unknown): boolean {
    for (let i = 0; i < 4 && err && typeof err === 'object'; i++) {
        const { code, message, cause } = err as { code?: unknown; message?: unknown; cause?: unknown };
        if (typeof code === 'string' && unavailableCodes.has(code)) return true;
        if (typeof message === 'string' && unavailableMessages.has(message.toLowerCase())) return true;
        err = cause;
    }
    return false;
}
