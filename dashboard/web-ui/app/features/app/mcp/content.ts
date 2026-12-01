import { COHORT_REPORT_CREDITS, SESSION_REVIEW_CREDITS } from './presentation';

/** Static copy for the MCP page: client setup, example prompts and the tool cost reference. */

/** An AI client the MCP page shows setup for. */
export type McpSetupClientId = 'claude-code' | 'codex' | 'cursor' | 'vscode' | 'claude-desktop' | 'other';

export interface McpSetupClient {
    id: McpSetupClientId;
    label: string;
    /** What goes in the copy box: a command, a config file or the bare URL. */
    snippet: 'command' | 'json' | 'url';
    /** One line on what to do with the snippet. */
    hint: string;
}

/** Setup for each AI client. Any MCP client with remote-server and OAuth support works through "Other". */
export const MCP_CLIENTS: McpSetupClient[] = [
    { id: 'claude-code', label: 'Claude Code', snippet: 'command', hint: 'Then run /mcp in Claude Code and sign in.' },
    { id: 'codex', label: 'Codex', snippet: 'command', hint: 'Sign in with codex mcp login rejourney.' },
    { id: 'cursor', label: 'Cursor', snippet: 'json', hint: 'Add to ~/.cursor/mcp.json, then sign in from Cursor\'s MCP settings.' },
    { id: 'vscode', label: 'VS Code', snippet: 'command', hint: 'Then start rejourney in the MCP servers list and sign in.' },
    { id: 'claude-desktop', label: 'Claude app', snippet: 'url', hint: 'In Claude, add a custom connector from Plugins or Connectors and paste this URL.' },
    { id: 'other', label: 'Other', snippet: 'url', hint: 'Paste this URL into any MCP client that supports remote servers. It signs in with OAuth.' },
];

export interface McpPromptGuide {
    id: string;
    title: string;
    summary: string;
    explanation: string;
    prompts: string[];
    tools: string[];
    cost: string;
    comingSoon?: boolean;
}

export const MCP_PROMPT_GUIDES: McpPromptGuide[] = [
    {
        id: 'ask-review-session',
        title: 'Review a session',
        summary: 'What the user did and where they got stuck.',
        explanation:
            'Your AI client reads a session the way you would in the replay: screens visited, taps, failed requests, errors, and the moments where something went wrong with what led up to each. Every moment links to the replay at that second.',
        prompts: [
            'Review this Rejourney session and tell me what the user did, where they got stuck, and what to fix first: <session link>',
            'Find three sessions from the last 7 days with rage taps on the checkout screen and summarise what went wrong in each.',
            'Show me what the user saw in the 30 seconds before they left the payment screen in this session: <session link>',
            'Take a random sample of 20 sessions on the latest app version and list the most common friction points.',
        ],
        tools: ['find_friction', 'search_sessions', 'sample_sessions', 'get_session_digests', 'get_session_context', 'get_session_timeline', 'get_replay_evidence'],
        cost: `About ${SESSION_REVIEW_CREDITS} credits per session review.`,
    },
    {
        id: 'ask-triage-crash',
        title: 'Triage a crash',
        summary: 'Stack, device and what happened just before.',
        explanation:
            'One call breaks all crashes, ANRs or errors down by cause, version, device and OS. Another returns the stack, the device and the 30 seconds of timeline before a single crash, ANR or error.',
        prompts: [
            'Which crashes got worse in the latest app version? Rank them by affected users.',
            'Why did this session crash? Show the stack, the device, and what the user did just before: <session link>',
            'List the top five ANRs this week with the devices and versions they affect.',
            'For the top crash, pull three sample sessions and tell me what they have in common.',
        ],
        tools: ['get_project_health', 'summarize_faults', 'list_issues', 'get_issue_context', 'get_crash_context'],
        cost: 'A crash context call costs 4 credits, an issue context call 3, a breakdown 2. Listing or opening an issue costs 1.',
    },
    {
        id: 'ask-release-investigation',
        title: 'Investigate a release',
        summary: 'Compare releases and follow a finding into a replay.',
        explanation: 'Start with a fixed date range. Check the number of sessions examined and how many reported a metric before comparing releases.',
        prompts: [
            'Which app version had the highest ANR rate yesterday? Show the denominator and an example.',
            'Find two common screens and measure how many sessions reached both in order.',
            'Open a matching replay and describe the recorded events around the failure.',
        ],
        tools: ['get_stability_trends', 'compare_releases', 'get_performance_breakdown', 'get_replay_coverage', 'get_event_catalog', 'get_screen_transitions', 'run_funnel', 'get_replay_evidence'],
        cost: 'Each report or replay evidence window costs 2 credits.',
    },
    {
        id: 'ask-analyse-cohort',
        title: 'Analyse a cohort',
        summary: 'Where a group of users drops off, with sample sizes.',
        explanation:
            'Define a group of users, a time window and an outcome. Rejourney computes funnels, paths and comparisons and returns them with sample sizes, percentages and confidence intervals. Your AI client interprets the numbers and writes the report.',
        prompts: [
            'Of users who started a trial in October, where did the ones who did not convert drop off?',
            'What do users who convert do differently from those who do not in their first week?',
            'What percentage of new users hit a rage tap or an error on the onboarding screens?',
            'Test this hypothesis: users who see a failed request during checkout are less likely to subscribe.',
        ],
        tools: ['preview_cohort', 'cohort_funnel', 'cohort_paths', 'find_drop_offs', 'friction_prevalence', 'compare_cohorts', 'test_hypothesis'],
        cost: `About ${COHORT_REPORT_CREDITS} credits per cohort report.`,
        comingSoon: true,
    },
];

export interface McpToolCost {
    tool: string;
    returns: string;
    cost: string;
    comingSoon?: boolean;
}

/** Session and crash review tools. */
export const MCP_REVIEW_TOOL_COSTS: McpToolCost[] = [
    { tool: 'list_projects', returns: 'Projects this connection may read', cost: '0' },
    { tool: 'get_usage', returns: 'Allowance used, remaining and reset date', cost: '0' },
    { tool: 'get_project_health', returns: 'Sessions, crash-free rate, top issues for a date range', cost: '1' },
    { tool: 'find_friction', returns: 'Where users struggle, ranked, against the previous period', cost: '2' },
    { tool: 'search_sessions', returns: 'Sessions matching a filter, 25 per page', cost: '1' },
    { tool: 'get_session', returns: 'Device, version, duration and screens visited', cost: '1' },
    { tool: 'get_session_timeline', returns: 'Screens, taps, failed requests, errors and logs', cost: '1' },
    { tool: 'get_session_context', returns: 'One session explained: screens, moments that went wrong, evidence', cost: '3' },
    { tool: 'summarize_faults', returns: 'All crashes, ANRs or errors by cause, version, device and OS', cost: '2' },
    { tool: 'list_issues', returns: 'Grouped crashes, ANRs and errors', cost: '1' },
    { tool: 'get_issue', returns: 'One issue with stack, versions and sample sessions', cost: '1' },
    { tool: 'get_issue_context', returns: 'One issue explained, with what users did before it', cost: '3' },
    { tool: 'get_crash_context', returns: 'Stack, device and the 30 seconds before one crash, ANR or error', cost: '4' },
    { tool: 'sample_sessions', returns: 'A uniform random sample of matching sessions', cost: '1' },
    { tool: 'get_session_digests', returns: 'Up to 50 compact session digests', cost: '1 + 1 per 10 sessions' },
    { tool: 'get_stability_trends', returns: 'Daily measured sessions and stability rates', cost: '2' },
    { tool: 'compare_releases', returns: 'Crash, ANR and error rate differences between two versions', cost: '2' },
    { tool: 'get_performance_breakdown', returns: 'Startup and network measurements by device, platform or release', cost: '2' },
    { tool: 'get_replay_coverage', returns: 'Playable sessions and reasons for missing recordings', cost: '2' },
    { tool: 'get_event_catalog', returns: 'Recorded screen and custom-event names', cost: '2' },
    { tool: 'get_screen_transitions', returns: 'Consecutive screens, counts and examples', cost: '2' },
    { tool: 'run_funnel', returns: 'Step counts, observed drop-offs and sessions with insufficient evidence', cost: '2' },
    { tool: 'get_replay_evidence', returns: 'Timestamped events and replay links for a two-minute window', cost: '2' },
    { tool: 'preview_issue_update', returns: 'Current and proposed status for one issue', cost: '1' },
    { tool: 'update_issue_status', returns: 'Apply a status change with explicit write permission', cost: '0' },
];

/** Cohort analysis tools. These ship in a later phase. */
export const MCP_COHORT_TOOL_COSTS: McpToolCost[] = [
    { tool: 'preview_cohort', returns: 'Cohort size and outcome split', cost: '2', comingSoon: true },
    { tool: 'cohort_funnel', returns: 'People reaching each step, with intervals', cost: '5', comingSoon: true },
    { tool: 'cohort_paths', returns: 'Top paths and furthest point reached', cost: '5', comingSoon: true },
    { tool: 'find_drop_offs', returns: 'Steps ranked by people lost', cost: '5', comingSoon: true },
    { tool: 'friction_prevalence', returns: 'Share of people hitting each friction type', cost: '5', comingSoon: true },
    { tool: 'compare_cohorts', returns: 'Behaviours ranked by significance and effect size', cost: '8', comingSoon: true },
    { tool: 'test_hypothesis', returns: 'One test, fully reported', cost: '3', comingSoon: true },
];

/** What an AI client can read for the projects shared with it. */
export const MCP_VISIBLE_DATA: string[] = [
    'Sessions',
    'Timelines',
    'Replay links',
    'Crashes and errors',
];

/** What an AI client never receives. */
export const MCP_HIDDEN_DATA: string[] = [
    "Other teams' data",
    'API keys',
    'Billing details',
    'Storage links',
];

export const MCP_LIMIT_BEHAVIOUR =
    'At the limit, tools return a clear "allowance used" message with the reset date. There are no overage charges.';
