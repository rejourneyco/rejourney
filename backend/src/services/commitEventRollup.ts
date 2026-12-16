import { and, eq, isNull, sql } from 'drizzle-orm';
import { db, recordingArtifacts, sessionMetrics, sessions } from '../db/client.js';

export interface EventRollupChanges {
    sessionChanges: Record<string, unknown>;
    metricChanges?: Record<string, unknown>;
    timing: { startTime?: number | null; endTime?: number | null };
}

/**
 * Apply the counters, append and marker in one PostgreSQL statement. If
 * either write fails, the whole statement rolls back. A redelivery after a lost
 * acknowledgement sees no marker to claim and cannot append the batch twice.
 */
export async function commitEventRollup(artifactId: string, sessionId: string, changes: EventRollupChanges) {
    const hasMetrics = changes.metricChanges && Object.keys(changes.metricChanges).length > 0;
    const hasSessionChanges = Object.keys(changes.sessionChanges).length > 0;
    const pending = and(
        eq(recordingArtifacts.id, artifactId),
        eq(recordingArtifacts.sessionId, sessionId),
        isNull(recordingArtifacts.eventRollupProcessedAt),
    );
    // The worker ensures one metrics row per session. Protect that row
    // from disappearing between the claim and the dependent update.
    const metricsExist = hasMetrics ? sql`EXISTS (
        SELECT 1 FROM ${sessionMetrics} WHERE ${sessionMetrics.sessionId} = ${sessionId} FOR KEY SHARE
    )` : undefined;
    const mark = db.update(recordingArtifacts)
        .set({ ...changes.timing, eventRollupProcessedAt: new Date() })
        .where(and(pending, metricsExist));

    if (!hasSessionChanges && !hasMetrics) {
        await mark;
        return;
    }

    const claimed = db.$with('claimed_event').as(mark.returning({ id: recordingArtifacts.id }));
    if (hasMetrics && changes.metricChanges) {
        const metrics = db.update(sessionMetrics)
            .set(changes.metricChanges)
            .where(and(eq(sessionMetrics.sessionId, sessionId), sql`EXISTS (SELECT 1 FROM ${claimed})`))
            .returning({ sessionId: sessionMetrics.sessionId });
        const applied = db.$with('applied_metrics').as(metrics);
        const rows = hasSessionChanges
            ? await db.with(claimed, applied).update(sessions)
                .set(changes.sessionChanges)
                .where(and(eq(sessions.id, sessionId), sql`EXISTS (SELECT 1 FROM ${applied})`))
                .returning({ id: sessions.id })
            : await db.with(claimed, applied).select({ id: applied.sessionId }).from(applied);
        if (!rows.length) {
            // A normal redelivery or a mismatched session has nothing to do.
            // A still-pending artifact must retry instead of being lost.
            const [unclaimed] = await db.select({ id: recordingArtifacts.id })
                .from(recordingArtifacts).where(pending).limit(1);
            if (unclaimed) throw new Error('Event rollup is missing its session metrics row');
        }
        return;
    }
    await db.with(claimed).update(sessions)
        .set(changes.sessionChanges)
        .where(and(eq(sessions.id, sessionId), sql`EXISTS (SELECT 1 FROM ${claimed})`));
}
