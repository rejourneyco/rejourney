import { z } from 'zod';
import { McpToolError, notFound } from '../errors.js';
import { outputMetaSchema } from '../output/emit.js';
import { out } from '../output/fields.js';
import { defineTool, UNTRUSTED_CONTENT_NOTE } from './types.js';

const status = z.enum(['unresolved','resolved','ignored','ongoing']);
const change = z.strictObject({ issueId: z.uuid(), status });
const output = z.strictObject({ issueId: out.id(), previousStatus: out.text(20), resultingStatus: status, link: out.link(), meta: outputMetaSchema });

export const previewIssueUpdate = defineTool({
    name: 'preview_issue_update', title: 'Preview an issue status change',
    description: 'Check the current status before proposing one change. Returns the expected status to pass to update_issue_status. Costs 1 credit. ' + UNTRUSTED_CONTENT_NOTE,
    inputSchema: change, outputSchema: output, requiredScope: 'issues:read', argKinds: { issueId: 'issue', status: 'neutral' },
    credits: () => 1, maxDbRoundTrips: 2,
    async handler(args, ctx, deps) {
        const existing = await deps.data.readIssueStatus(ctx, args.issueId);
        if (!existing) throw notFound();
        return { data: { issueId: args.issueId, previousStatus: existing, resultingStatus: args.status, link: deps.links.issue(args.issueId) } };
    },
});

export const updateIssueStatus = defineTool({
    name: 'update_issue_status', title: 'Update an issue status',
    description: 'Apply one previewed status change. Supply the expected current status and a unique requestId. Reuse the same requestId and arguments for retries. Costs 0 credits. ' + UNTRUSTED_CONTENT_NOTE,
    inputSchema: change.extend({ expectedStatus: status, requestId: z.uuid() }), outputSchema: output.extend({ replayed: z.boolean() }),
    requiredScope: 'issues:write', mutates: true, argKinds: { issueId: 'issue', status: 'neutral', expectedStatus: 'neutral', requestId: 'neutral' },
    credits: () => 0, maxDbRoundTrips: 2,
    async handler(args, ctx, deps) {
        const result = await deps.data.updateIssueStatus(ctx, args);
        if (result === 'not_found') throw notFound();
        if (result === 'conflict') throw new McpToolError('conflict');
        if (result !== 'applied' && result !== 'replayed') throw new McpToolError('internal');
        return { data: { issueId: args.issueId, previousStatus: args.expectedStatus, resultingStatus: args.status,
            replayed: result === 'replayed', link: deps.links.issue(args.issueId) } };
    },
});
