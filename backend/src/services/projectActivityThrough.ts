import { and, eq, inArray, sql } from 'drizzle-orm';
import { activitySnapshots, db } from '../db/client.js';
import { pendingRollupDates } from '../utils/rollupCalendar.js';

/**
 * The daily worker publishes each project's activity before it can finish
 * every other project. Only the platform-specific General reads can use
 * these rows independently of the global ClickHouse rollup date.
 */
export async function projectActivityThrough(
    projectId: string, platform: string, sharedThrough: string, now = new Date(),
): Promise<string> {
    if (!['mobile', 'web', 'ios', 'android'].includes(platform)) return sharedThrough;
    const pending = pendingRollupDates(sharedThrough, now).map(date => date.toISOString().slice(0, 10));
    if (!pending.length) return sharedThrough;

    // A snapshot can also be taken during the day before identity expiry.
    // Only advance across closed UTC days with both identity counts intact.
    const dates = await db.select({ date: activitySnapshots.date }).from(activitySnapshots).where(and(
        eq(activitySnapshots.projectId, projectId),
        eq(activitySnapshots.platform, platform),
        inArray(activitySnapshots.date, pending),
        eq(activitySnapshots.dauComplete, true),
        eq(activitySnapshots.mauComplete, true),
        sql`${activitySnapshots.updatedAt} >= ${activitySnapshots.date} + 1`,
    ));
    const complete = new Set(dates.map(row => row.date));
    let through = sharedThrough;
    for (const day of pending) {
        if (!complete.has(day)) break;
        through = day;
    }
    return through;
}
