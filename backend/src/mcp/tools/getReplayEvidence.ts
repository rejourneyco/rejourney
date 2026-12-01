import { z } from 'zod';
import { invalidArgument, notFound } from '../errors.js';
import { outputMetaSchema } from '../output/emit.js';
import { out } from '../output/fields.js';
import { condenseTimeline } from '../timeline/condense.js';
import { sessionIdInput } from './common.js';
import { mdEventLine, timelineEventOutput } from './contextShared.js';
import { defineTool, UNTRUSTED_CONTENT_NOTE } from './types.js';

export const replayEvidence = defineTool({
    name: 'get_replay_evidence', title: 'Timestamped replay evidence',
    description: 'Read a window of up to two minutes around an investigation finding. Returns timestamped screen changes, actions, gameplay and fault evidence with dashboard links and recording coverage. Costs 2 credits. ' + UNTRUSTED_CONTENT_NOTE,
    inputSchema: z.strictObject({ sessionId: sessionIdInput, fromSeconds: z.number().min(0).max(864000), toSeconds: z.number().min(0).max(864000) }),
    outputSchema: z.strictObject({ sessionId: out.id(), fromSeconds: z.number(), toSeconds: z.number(),
        windowLink: out.link(), eventStream: z.enum(['ok','expired','none','partial']), omitted: z.number(), events: z.array(timelineEventOutput.extend({ link: out.link() })),
        markdown: out.derived(), meta: outputMetaSchema }),
    requiredScope: 'sessions:read', argKinds: { sessionId: 'session', fromSeconds: 'neutral', toSeconds: 'neutral' },
    credits: () => 2, maxDbRoundTrips: 3,
    validate(args) {
        if (args.toSeconds <= args.fromSeconds || args.toSeconds - args.fromSeconds > 120) throw invalidArgument('Choose a window between 0 and 120 seconds wide.');
    },
    async handler(args, ctx, deps) {
        const source = await deps.data.getSessionTimeline(ctx, args.sessionId, { seconds: { from: args.fromSeconds, to: args.toSeconds } });
        if (!source) throw notFound();
        const events = condenseTimeline(source.events, { sessionStartMs: source.sessionStartMs, fromSeconds: args.fromSeconds, toSeconds: args.toSeconds });
        const page = events.slice(0, 18).map(event => ({ ...event, link: deps.links.session(args.sessionId, source.sessionStartMs + 1000 * event.t) }));
        return { data: { ...args, windowLink: deps.links.session(args.sessionId, source.sessionStartMs + args.fromSeconds * 1000), eventStream: source.eventStream, events: page, omitted: events.length - page.length } };
    },
    renderMarkdown(result) {
        const coverage = {
            ok: 'Recorded event data was available.',
            expired: 'The raw event recording expired. Stored fault and other session evidence can still appear.',
            none: 'This session has no recorded event stream. Stored session evidence can still appear.',
            partial: 'Some source data was missing, unreadable or beyond the read limit. This window may omit activity.',
        };
        return [`Session seconds ${result.fromSeconds}–${result.toSeconds}. ${coverage[result.eventStream]} ${result.windowLink}`,
            ...(result.events.length ? [] : ['No matching events were found in this window.']),
            ...result.events.map(e => `${mdEventLine(e)} ${e.link}`),
            ...(result.omitted ? [`${result.omitted} additional events were omitted from this response.`] : [])].join('\n');
    },
});
