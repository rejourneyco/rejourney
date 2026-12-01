import { and, desc, eq, gte, lt, sql } from 'drizzle-orm';
import { sessionMetrics, sessions } from '../../db/schema.js';
import type { McpContext } from '../context.js';
import type { McpDb } from './db.js';
import type { TimeRange } from './types.js';

export interface InvestigationInput {
    projectId: string;
    range: TimeRange;
    journey: boolean;
}

export const SUMMARY_CAP = 2000;
export const JOURNEY_CAP = 256;

// Select a bounded set of session IDs before touching metrics or event payloads.
// Only the short event fields used by the report cross the database connection.
async function load(db: McpDb, input: InvestigationInput) {
    const { projectId, range, journey } = input;
    const cap = journey ? JOURNEY_CAP : SUMMARY_CAP;
    const sessionFields = {
        id: sessions.id, startedAt: sessions.startedAt, endedAt: sessions.endedAt,
        version: sessions.appVersion, device: sessions.deviceModel, platform: sessions.platform,
        replayAvailable: sessions.replayAvailable, replayRetentionState: sessions.replayRetentionState,
        recordingDeleted: sessions.recordingDeleted, isReplayExpired: sessions.isReplayExpired,
        replayQuotaBillingExhausted: sessions.replayQuotaBillingExhausted, smartCaptureStatus: sessions.smartCaptureStatus,
    };
    const cohort = db.select({ ...sessionFields, events: sessions.events, rawEventsDeletedAt: sessions.rawEventsDeletedAt })
        .from(sessions).where(and(eq(sessions.projectId, projectId), gte(sessions.startedAt, range.from), lt(sessions.startedAt, range.to)))
        .orderBy(desc(sessions.startedAt), desc(sessions.status), desc(sessions.id)).limit(cap + 1).as('cohort');
    // The correlated limit keeps the metrics lookup on its session primary key even for sparse legacy projects.
    const metric = db.select({
        crash: sessionMetrics.crashCount, anr: sessionMetrics.anrCount, error: sessionMetrics.errorCount,
        startupMs: sessionMetrics.appStartupTimeMs, requests: sessionMetrics.apiTotalCount, avgMs: sessionMetrics.apiAvgResponseMs,
        screens: sessionMetrics.screensVisited,
    }).from(sessionMetrics).where(eq(sessionMetrics.sessionId, cohort.id)).limit(1).as('metric');
    const rows = await db.select({
        id: cohort.id, startedAt: cohort.startedAt, endedAt: cohort.endedAt,
        version: cohort.version, device: cohort.device, platform: cohort.platform,
        replayAvailable: cohort.replayAvailable, replayRetentionState: cohort.replayRetentionState,
        recordingDeleted: cohort.recordingDeleted, isReplayExpired: cohort.isReplayExpired,
        replayQuotaBillingExhausted: cohort.replayQuotaBillingExhausted, smartCaptureStatus: cohort.smartCaptureStatus,
        crash: metric.crash, anr: metric.anr, error: metric.error, startupMs: metric.startupMs,
        requests: metric.requests, avgMs: metric.avgMs,
        screens: journey ? sql<string[] | null>`case when cardinality(${metric.screens}) <= 64
            and pg_column_size(${metric.screens}) <= 8192 then array(select left(screen, 128)
            from unnest(${metric.screens}) as screen) end` : sql<null>`null`,
        events: journey ? sql<Array<{ name: string; at: string | null }> | null>`case when ${cohort.rawEventsDeletedAt} is null and pg_column_size(${cohort.events}) <= 16384
            and jsonb_typeof(${cohort.events}) = 'array' then case when jsonb_array_length(${cohort.events}) <= 64 then
            coalesce((select jsonb_agg(jsonb_build_object('name',left(coalesce(nullif(e->>'name',''),e->>'type'),128),
                'at',left(e->>'timestamp',32)) order by n)
                from jsonb_array_elements(${cohort.events}) with ordinality entries(e,n)
                where coalesce(e->>'type','') <> 'gameplay' and coalesce(e->>'type','') not like '$%'
                and coalesce(nullif(e->>'name',''),e->>'type','') not in ('','custom') and coalesce(e->>'name','') not like '$%'), '[]'::jsonb)
            end end` : sql<null>`null`,
    }).from(cohort).leftJoinLateral(metric, sql`true`)
        .orderBy(desc(cohort.startedAt), desc(cohort.id));
    return { rows: rows.slice(0, cap), capped: rows.length > cap, cap };
}

export type InvestigationCohort = Awaited<ReturnType<typeof load>>;
export type InvestigationRow = InvestigationCohort['rows'][number];

// Share only simultaneous identical reads. Settled results and failed reads are evicted.
export function createInvestigationReader(db: McpDb) {
    const pending = new Map<string, Promise<InvestigationCohort>>();
    return async (ctx: McpContext, input: InvestigationInput) => {
        if (!ctx.allowedProjectIds.includes(input.projectId)) return null;
        const key = JSON.stringify([ctx.teamId, ctx.grantId, ctx.maskIdentifiers, ctx.allowedProjectIds,
            input.projectId, input.range.from, input.range.to, input.journey]);
        const hit = pending.get(key);
        if (hit) return hit;
        const result = load(db, input).finally(() => pending.delete(key));
        pending.set(key, result);
        return result;
    };
}
