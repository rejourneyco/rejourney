const DAY_MS = 86_400_000;

/** Resume oldest missing days first; bound each run so a long outage cannot monopolize the worker. */
export function pendingRollupDates(lastComplete: string | null, now = new Date(), limit = 7): Date[] {
    const yesterday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - DAY_MS;
    const previous = lastComplete && /^\d{4}-\d{2}-\d{2}$/.test(lastComplete)
        ? Date.parse(`${lastComplete}T00:00:00Z`) : NaN;
    const first = Number.isFinite(previous) ? previous + DAY_MS : yesterday;
    const dates: Date[] = [];
    for (let day = first; day <= yesterday && dates.length < limit; day += DAY_MS) dates.push(new Date(day));
    return dates;
}

/** Calendar days, not just occupied buckets: absence of sessions is a real zero. */
export function calendarDateKeys(first: string, last: string): string[] {
    const keys: string[] = [];
    const end = Date.parse(`${last}T00:00:00Z`);
    for (let day = Date.parse(`${first}T00:00:00Z`); day <= end; day += DAY_MS) {
        keys.push(new Date(day).toISOString().slice(0, 10));
    }
    return keys;
}

// Bad device clocks can put a single session decades before a project existed.
// Preserve observed rows but don't fabricate a zero for every day before launch.
export function trendCalendarStart(first: string, created: string | undefined): string {
    return created && created > first ? created : first;
}

/** Only a continuous suffix is safe to omit from fallback identity calculations.
 * A missing day can need identities from all of the preceding 29 days. */
export function snapshotSuffix(dates: ReadonlySet<string>, through: string): string | undefined {
    if (!dates.has(through)) return undefined;
    let day = Date.parse(through + 'T00:00:00Z');
    while (dates.has(new Date(day - DAY_MS).toISOString().slice(0, 10))) day -= DAY_MS;
    return new Date(day).toISOString().slice(0, 10);
}
