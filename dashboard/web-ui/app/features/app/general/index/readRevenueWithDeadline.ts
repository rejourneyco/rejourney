import { readWithDeadline } from './readWithDeadline';

export function readRevenueWithDeadline<T>(
    lifetime: AbortSignal,
    read: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
    return readWithDeadline(lifetime, read, 12_000, 'Revenue took too long to load. Please try again.');
}
