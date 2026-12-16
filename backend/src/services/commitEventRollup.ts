import { and, eq, isNull, sql } from 'drizzle-orm';
import { db, recordingArtifacts, sessions } from '../db/client.js';

export interface EventRollupChanges {
    sessionChanges: Record<string, unknown>;
    timing: { startTime?: number | null; endTime?: number | null };
}

/**
 * Append and mark the same artifact in a single PostgreSQL statement. If the
 * session write fails, its marker rolls back too. A redelivery after a lost
 * acknowledgement sees no marker to claim and cannot append the batch twice.
 */
export async function commitEventRollup(artifactId: string, sessionId: string, changes: EventRollupChanges) {
    const mark = db.update(recordingArtifacts)
        .set({ ...changes.timing, eventRollupProcessedAt: new Date() })
        .where(and(
            eq(recordingArtifacts.id, artifactId),
            eq(recordingArtifacts.sessionId, sessionId),
            isNull(recordingArtifacts.eventRollupProcessedAt),
        ));

    if (Object.keys(changes.sessionChanges).length === 0) {
        await mark;
        return;
    }

    const claimed = db.$with('claimed_event').as(mark.returning({ id: recordingArtifacts.id }));
    await db.with(claimed).update(sessions)
        .set(changes.sessionChanges)
        .where(and(eq(sessions.id, sessionId), sql`EXISTS (SELECT 1 FROM ${claimed})`));
}
