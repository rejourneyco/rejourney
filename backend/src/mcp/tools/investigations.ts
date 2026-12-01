import { z } from 'zod';
import type { McpContext } from '../context.js';
import type { InvestigationRow } from '../data/investigation.js';
import { createTimestampCoercer } from '../timeline/normalize.js';
import { invalidArgument, notFound } from '../errors.js';
import { outputMetaSchema } from '../output/emit.js';
import { out } from '../output/fields.js';
import { projectIdInput, rangeOutput, resolveTimeRange, timeRangeInput, toRangeOutput } from './common.js';
import { UNTRUSTED_CONTENT_NOTE, defineTool, type McpToolDeps } from './types.js';
import { replayUnavailableReason } from '../../services/replayAvailability.js';

const base = z.strictObject({ projectId: projectIdInput, ...timeRangeInput });
const argKinds = { projectId: 'project', from: 'neutral', to: 'neutral' } as const;
const common = {
    requiredScope: 'analytics:read', credits: () => 2, maxDbRoundTrips: 2,
    validate(args: z.infer<typeof base>, { now }: { now: Date }) { resolveTimeRange(args, now); },
};
const note = ' The newest sessions in the window are examined first. Costs 2 credits. ' + UNTRUSTED_CONTENT_NOTE;
const coverage = { projectId: out.id(), range: rangeOutput, sessionsExamined: z.number(), scanLimit: z.number(), capped: z.boolean(), meta: outputMetaSchema };
const examples = z.array(out.id());
const byCount = <T extends { count: number; name: string }>(a: T, b: T) => b.count - a.count || a.name.localeCompare(b.name, 'en');

async function cohort(args: z.infer<typeof base>, ctx: McpContext, deps: McpToolDeps, journey = false) {
    const range = resolveTimeRange(args, deps.now());
    const result = await deps.data.readInvestigation(ctx, { projectId: args.projectId, range, journey });
    if (!result) throw notFound();
    return { rows: result.rows, info: { projectId: args.projectId, range: toRangeOutput(range), capped: result.capped, sessionsExamined: result.rows.length, scanLimit: result.cap } };
}

const stability = z.strictObject({
    sessions: z.number(), measured: z.number(), crashed: z.number(), stalled: z.number(), errored: z.number(),
    crashRate: z.number().nullable(), anrRate: z.number().nullable(), errorRate: z.number().nullable(),
    exampleSessionIds: examples, anrExampleSessionIds: examples, errorExampleSessionIds: examples,
});

function summarize(rows: InvestigationRow[]) {
    const measured = rows.filter(row => row.crash !== null);
    const crashed = measured.filter(row => Number(row.crash) > 0);
    const stalled = measured.filter(row => Number(row.anr) > 0);
    const errored = measured.filter(row => Number(row.error) > 0);
    const rate = (affected: InvestigationRow[]) => measured.length ? affected.length / measured.length : null;
    const sample = (affected: InvestigationRow[]) => affected.slice(0, 2).map(row => row.id);
    return {
        sessions: rows.length, measured: measured.length, crashed: crashed.length, stalled: stalled.length, errored: errored.length,
        crashRate: rate(crashed), anrRate: rate(stalled), errorRate: rate(errored),
        exampleSessionIds: sample(crashed), anrExampleSessionIds: sample(stalled), errorExampleSessionIds: sample(errored),
    };
}

function groupRows(rows: InvestigationRow[], key: (row: InvestigationRow) => string) {
    const groups = new Map<string, InvestigationRow[]>();
    for (const row of rows) {
        const name = key(row);
        const group = groups.get(name);
        if (group) group.push(row);
        else groups.set(name, [row]);
    }
    return groups;
}

export const stabilityTrends = defineTool({
    ...common, name: 'get_stability_trends', title: 'Daily stability trends',
    description: 'Daily UTC counts and measured-session rates for investigating stability changes. Includes matching crash, ANR and error session IDs.' + note,
    inputSchema: base, argKinds, outputSchema: z.strictObject({ ...coverage, days: z.array(stability.extend({ day: out.text(10) })) }),
    async handler(args, ctx, deps) {
        const { rows, info } = await cohort(args, ctx, deps);
        const days = [...groupRows(rows, r => r.startedAt.toISOString().slice(0, 10))].reverse()
            .map(([day, entries]) => ({ day, ...summarize(entries) }));
        return { data: { ...info, days } };
    },
});

const version = z.string().trim().min(1).max(50);
export const compareReleases = defineTool({
    ...common, name: 'compare_releases', title: 'Compare two releases',
    description: 'Compare two exact app versions within the same bounded project cohort. Rate deltas are candidate minus baseline for crashes, ANRs and errors.' + note,
    inputSchema: base.extend({ baseline: version, candidate: version }), argKinds: { ...argKinds, baseline: 'filter', candidate: 'filter' },
    outputSchema: z.strictObject({ ...coverage, baseline: stability, candidate: stability, crashRateDelta: z.number().nullable(), anrRateDelta: z.number().nullable(), errorRateDelta: z.number().nullable() }),
    async handler(args, ctx, deps) {
        if (args.baseline === args.candidate) throw invalidArgument('Choose two different app versions.');
        const { rows, info } = await cohort(args, ctx, deps);
        const baseline = summarize(rows.filter(r => r.version === args.baseline));
        const candidate = summarize(rows.filter(r => r.version === args.candidate));
        const delta = (key: 'crashRate' | 'anrRate' | 'errorRate') => {
            const before = baseline[key], after = candidate[key];
            return before === null || after === null ? null : after - before;
        };
        return { data: { ...info, baseline, candidate, crashRateDelta: delta('crashRate'), anrRateDelta: delta('anrRate'), errorRateDelta: delta('errorRate') } };
    },
});

export const performanceBreakdown = defineTool({
    ...common, name: 'get_performance_breakdown', title: 'Device and release performance',
    description: 'Rank groups by sessions with a startup or average request time above 3 seconds. Reports measurement coverage and request-weighted mean latency.' + note,
    inputSchema: base.extend({ groupBy: z.enum(['device', 'version', 'platform']).default('device') }), argKinds: { ...argKinds, groupBy: 'neutral' },
    outputSchema: z.strictObject({ ...coverage, groupsOmitted: z.number(), groups: z.array(z.strictObject({ name: out.text(100), sessions: z.number(),
        slowSessions: z.number(), startupMeasured: z.number(), networkMeasured: z.number(), requestsMeasured: z.number(),
        meanStartupMs: z.number().nullable(), meanRequestMs: z.number().nullable(), exampleSessionIds: examples })) }),
    async handler(args, ctx, deps) {
        const { rows, info } = await cohort(args, ctx, deps);
        const groups = [...groupRows(rows, r => r[args.groupBy] ?? '(unknown)')].map(([name, entries]) => {
            const startup = entries.filter(r => Number(r.startupMs) > 0);
            const network = entries.filter(r => Number(r.requests) > 0 && Number(r.avgMs) > 0);
            const requests = network.reduce((n, r) => n + Number(r.requests), 0);
            const slow = entries.filter(r => Number(r.startupMs) > 3000 || (Number(r.requests) > 0 && Number(r.avgMs) > 3000));
            return { name, sessions: entries.length, slowSessions: slow.length, startupMeasured: startup.length, networkMeasured: network.length,
                requestsMeasured: requests, meanStartupMs: startup.length ? startup.reduce((n,r) => n + Number(r.startupMs), 0) / startup.length : null,
                meanRequestMs: requests ? network.reduce((n,r) => n + Number(r.requests) * Number(r.avgMs), 0) / requests : null,
                exampleSessionIds: slow.slice(0, 2).map(r => r.id) };
        }).sort((a,b) => b.slowSessions - a.slowSessions || b.sessions - a.sessions || a.name.localeCompare(b.name, 'en'));
        return { data: { ...info, groups: groups.slice(0, 20), groupsOmitted: Math.max(0, groups.length - 20) } };
    },
});

const countOutput = z.strictObject({ name: out.text(128), count: z.number(), exampleSessionIds: examples });
export const replayCoverage = defineTool({
    ...common, name: 'get_replay_coverage', title: 'Replay coverage',
    description: 'Count playable sessions and group unavailable replays by the same reason shown for individual sessions.' + note,
    inputSchema: base, argKinds, outputSchema: z.strictObject({ ...coverage, groups: z.array(countOutput) }),
    async handler(args, ctx, deps) {
        const { rows, info } = await cohort(args, ctx, deps);
        const groups = [...groupRows(rows, r => replayUnavailableReason(r) ?? 'playable')].map(([name, entries]) =>
            ({ name, count: entries.length, exampleSessionIds: entries.slice(0, 2).map(r => r.id) })).sort(byCount);
        return { data: { ...info, groups } };
    },
});

interface Count { name: string; count: number; exampleSessionIds: string[] }
function increment(counts: Map<string, Count>, name: string, id: string) {
    const item = counts.get(name) ?? { name, count: 0, exampleSessionIds: [] };
    item.count++;
    if (item.exampleSessionIds.length < 2 && !item.exampleSessionIds.includes(id)) item.exampleSessionIds.push(id);
    counts.set(name, item);
}

export const eventCatalog = defineTool({
    ...common, name: 'get_event_catalog', title: 'Recorded screen and event names',
    description: 'Discover exact labels and counts for stored screen observations and custom events. Use names as funnel steps.' + note,
    inputSchema: base, argKinds, outputSchema: z.strictObject({ ...coverage, screens: z.array(countOutput), events: z.array(countOutput),
        missingScreenLists: z.number(), missingEventLists: z.number(), omittedScreenNames: z.number(), omittedEventNames: z.number() }),
    async handler(args, ctx, deps) {
        const { rows, info } = await cohort(args, ctx, deps, true);
        const screens = new Map<string, Count>(), events = new Map<string, Count>();
        for (const r of rows) {
            for (const name of r.screens ?? []) if (name) increment(screens, name, r.id);
            for (const event of r.events ?? []) if (event.name) increment(events, event.name, r.id);
        }
        return { data: { ...info, screens: [...screens.values()].sort(byCount).slice(0, 25), events: [...events.values()].sort(byCount).slice(0, 25),
            missingScreenLists: rows.filter(r => !r.screens).length, missingEventLists: rows.filter(r => !r.events).length,
            omittedScreenNames: Math.max(0, screens.size - 25), omittedEventNames: Math.max(0, events.size - 25) } };
    },
});

export const transitions = defineTool({
    ...common, name: 'get_screen_transitions', title: 'Recorded screen transitions',
    description: 'Rank consecutive screens in stored session paths. Reports examples and sessions with insufficient path evidence.' + note,
    inputSchema: base, argKinds, outputSchema: z.strictObject({ ...coverage, insufficientPaths: z.number(), pairsOmitted: z.number(),
        transitions: z.array(z.strictObject({ from: out.text(128), to: out.text(128), count: z.number(), exampleSessionIds: examples })) }),
    async handler(args, ctx, deps) {
        const { rows, info } = await cohort(args, ctx, deps, true);
        const pairs = new Map<string, Count>();
        for (const row of rows) {
            const path = row.screens ?? [];
            for (let i = 1; i < path.length; i++) increment(pairs, JSON.stringify([path[i-1], path[i]]), row.id);
        }
        return { data: { ...info, insufficientPaths: rows.filter(r => (r.screens?.length ?? 0) < 2).length, pairsOmitted: Math.max(0,pairs.size - 25),
            transitions: [...pairs.values()].sort(byCount).slice(0,25).map(({ name, count, exampleSessionIds }) => {
                const [from,to] = JSON.parse(name) as [string,string];
                return { from,to,count,exampleSessionIds };
            }) } };
    },
});

export const funnel = defineTool({
    ...common, name: 'run_funnel', title: 'Ordered session funnel',
    description: 'Measure 2–8 exact names in sequence within one stored screen path or chronological custom-event stream. A session can skip unrelated steps. Missing, ambiguous and unfinished evidence is counted separately.' + note,
    inputSchema: base.extend({ kind: z.enum(['screen','custom']), steps: z.array(z.string().trim().min(1).max(128)).min(2).max(8) }),
    argKinds: { ...argKinds, kind: 'neutral', steps: 'filter' },
    outputSchema: z.strictObject({ ...coverage, insufficientEvidence: z.number(), steps: z.array(z.strictObject({
        step: z.number(), reached: z.number(), droppedAfter: z.number(), exampleSessionIds: examples, exampleDropoffSessionIds: examples })) }),
    async handler(args, ctx, deps) {
        const { rows, info } = await cohort(args, ctx, deps, true);
        const steps = args.steps.map((_name, index) => ({ step: index + 1, reached: 0, droppedAfter: 0, exampleSessionIds: [] as string[], exampleDropoffSessionIds: [] as string[] }));
        let insufficientEvidence = 0;
        for (const row of rows) {
            let path = row.screens;
            if (args.kind === 'custom') {
                const start = row.startedAt.getTime(), end = row.endedAt?.getTime() ?? start;
                const coerce = createTimestampCoercer(start, end);
                const events = row.events?.map(e => ({ name: e.name, time: coerce(e.at, NaN) }));
                path = events?.length && events.every(e => Number.isFinite(e.time) && e.time >= start - 60000 && e.time <= end + 60000) && new Set(events.map(e => e.time)).size === events.length
                    ? events.sort((a,b) => a.time-b.time).map(e => e.name) : null;
            }
            if (!path?.length || !row.endedAt) { insufficientEvidence++; continue; }
            let reached = 0;
            for (const name of path) {
                if (reached === steps.length) break;
                if (name !== args.steps[reached]) continue;
                const step = steps[reached++];
                step.reached++;
                if (step.exampleSessionIds.length < 2) step.exampleSessionIds.push(row.id);
            }
            if (reached > 0 && reached < steps.length) {
                const last = steps[reached-1];
                last.droppedAfter++;
                if (last.exampleDropoffSessionIds.length < 2) last.exampleDropoffSessionIds.push(row.id);
            }
        }
        return { data: { ...info, steps, insufficientEvidence } };
    },
});
