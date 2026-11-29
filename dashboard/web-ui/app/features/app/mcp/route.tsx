import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Copy, EyeOff, Loader2, Plug, RefreshCw } from 'lucide-react';
import { useLocation } from 'react-router';
import { MCP_SERVER_URL } from '~/shared/config/appConfig';
import { useDashboardManualRefreshVersion } from '~/shared/providers/DashboardManualRefreshContext';
import { useDemoMode } from '~/shared/providers/DemoModeContext';
import { useSafeTeam } from '~/shared/providers/TeamContext';
import { DashboardPageHeader } from '~/shared/ui/core/DashboardPageHeader';
import {
    dashboardButtonClass,
    dashboardCardClass,
    dashboardChipClass,
    dashboardLabelClass,
    dashboardSectionTitleClass,
} from '~/shared/ui/core/dashboardStyles';
import { dashboardPageHeaderProps } from '~/shell/navigation/dashboardPageMeta';
import { writeClipboardText } from './clipboard';
import { MCP_CLIENTS, type McpSetupClientId } from './content';
import { getMcpActivity, getMcpOverview, revokeMcpConnection, updateMcpSettings } from './mcpApi';
import { SettingSwitch, UsageBar } from './McpPrimitives';
import {
    buildConnectSnippet,
    creditsRemaining,
    formatCredits,
    formatDate,
    formatRelativeTime,
    outcomeMeta,
    usagePercent,
} from './presentation';
import type { McpActivityItem, McpOverview, McpSettings } from './types';

export const meta = () => [
    { title: 'MCP - Rejourney' },
    { name: 'robots', content: 'noindex' },
];

type LoadStatus = 'loading' | 'ready' | 'unavailable';

/** How many recent calls the page shows inline. */
const RECENT_ACTIVITY_ROWS = 8;

function Card({ title, aside, children }: { title: string; aside?: React.ReactNode; children: React.ReactNode }) {
    return (
        <section className={dashboardCardClass}>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#e8eaed] px-4 py-3 sm:px-5">
                <h2 className={dashboardSectionTitleClass}>{title}</h2>
                {aside}
            </div>
            {children}
        </section>
    );
}

function Stat({ label, value }: { label: string; value: string }) {
    return (
        <div className="min-w-0">
            <p className={dashboardLabelClass}>{label}</p>
            <p className="mt-1 truncate text-xl font-normal tabular-nums text-[#202124]">{value}</p>
        </div>
    );
}

function EmptyRow({ children }: { children: React.ReactNode }) {
    return <p className="px-4 py-6 text-center text-sm text-[#5f6368] sm:px-5">{children}</p>;
}

const th = 'px-4 py-2 text-left text-xs font-medium text-[#5f6368] first:pl-4 sm:first:pl-5 last:pr-4 sm:last:pr-5';
const td = 'px-4 py-3 align-middle first:pl-4 sm:first:pl-5 last:pr-4 sm:last:pr-5';

export const McpPage: React.FC = () => {
    const { isDemoMode } = useDemoMode();
    const { currentTeam, isLoading: teamLoading } = useSafeTeam();
    const location = useLocation();
    const manualRefreshVersion = useDashboardManualRefreshVersion();
    const serverUrl = MCP_SERVER_URL;
    const [clientId, setClientId] = useState<McpSetupClientId>('claude-code');
    const client = MCP_CLIENTS.find((option) => option.id === clientId) ?? MCP_CLIENTS[0];
    const snippet = buildConnectSnippet(client.id, serverUrl);
    const teamId = currentTeam?.id ?? '';
    // Demo only: ?preview=empty or ?preview=unavailable shows those states without a backend.
    const demoPreview = isDemoMode ? new URLSearchParams(location.search).get('preview') : null;

    const [status, setStatus] = useState<LoadStatus>('loading');
    const [overview, setOverview] = useState<McpOverview | null>(null);
    const [activity, setActivity] = useState<McpActivityItem[] | null>(null);
    const [now, setNow] = useState(0);
    const [reload, setReload] = useState(0);
    const [error, setError] = useState<string | null>(null);
    const [savingSettings, setSavingSettings] = useState(false);
    const [revokingId, setRevokingId] = useState<string | null>(null);
    const [copiedKey, setCopiedKey] = useState<string | null>(null);
    const copiedTimerRef = useRef<number | null>(null);
    const scopeRef = useRef<string | null>(null);

    useEffect(() => {
        let cancelled = false;

        if (isDemoMode) {
            void import('./demoData').then((demo) => {
                if (cancelled) return;
                setNow(demo.DEMO_MCP_NOW);
                if (demoPreview === 'unavailable') {
                    setOverview(null);
                    setActivity([]);
                    setStatus('unavailable');
                    return;
                }
                const empty = demoPreview === 'empty';
                setOverview(empty ? { ...demo.demoMcpOverview, connections: [] } : demo.demoMcpOverview);
                setActivity(empty ? [] : demo.demoMcpActivity.items);
                setStatus('ready');
            });
            return () => {
                cancelled = true;
            };
        }

        if (!teamId) {
            scopeRef.current = null;
            setOverview(null);
            setActivity(null);
            setStatus(teamLoading ? 'loading' : 'unavailable');
            return;
        }

        // A refresh keeps the current team's data on screen; another team starts empty.
        const sameTeam = scopeRef.current === teamId;
        if (!sameTeam) {
            scopeRef.current = teamId;
            setOverview(null);
            setActivity(null);
            setStatus('loading');
        }

        const controller = new AbortController();
        getMcpOverview(teamId, controller.signal)
            .then((next) => {
                if (cancelled) return;
                setNow(Date.now());
                setOverview(next);
                setStatus('ready');
                return getMcpActivity(teamId, controller.signal)
                    .then((result) => {
                        if (!cancelled) setActivity(result.items ?? []);
                    })
                    .catch(() => {
                        if (!cancelled) setActivity((current) => current ?? []);
                    });
            })
            .catch(() => {
                // A missing endpoint and a failed request read the same: not available yet.
                // A failed refresh keeps what is already on screen.
                if (cancelled || sameTeam) return;
                setOverview(null);
                setStatus('unavailable');
            });

        return () => {
            cancelled = true;
            controller.abort();
        };
    }, [demoPreview, isDemoMode, manualRefreshVersion, reload, teamId, teamLoading]);

    useEffect(() => () => {
        if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    }, []);

    const copy = useCallback(async (text: string, key: string) => {
        const copied = await writeClipboardText(text);
        setCopiedKey(copied ? key : null);
        if (!copied) setError('Could not copy automatically. Select the text and copy it manually.');
        if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = window.setTimeout(() => setCopiedKey(null), 2400);
    }, []);

    const changeSettings = async (next: Partial<McpSettings>) => {
        if (isDemoMode || !teamId || !overview) return;
        setSavingSettings(true);
        setError(null);
        try {
            const saved = await updateMcpSettings(teamId, next);
            setOverview((current) => (current ? { ...current, settings: saved } : current));
        } catch {
            setError('The setting could not be saved. Try again in a moment.');
        } finally {
            setSavingSettings(false);
        }
    };

    const revoke = async (connectionId: string, clientName: string) => {
        if (isDemoMode || !teamId) return;
        if (typeof window !== 'undefined' && !window.confirm(`Revoke access for ${clientName}? It stops working at once.`)) return;
        setRevokingId(connectionId);
        setError(null);
        try {
            await revokeMcpConnection(teamId, connectionId);
            setOverview((current) => (current
                ? { ...current, connections: current.connections.filter((connection) => connection.id !== connectionId) }
                : current));
        } catch {
            setError('Access could not be revoked. Try again in a moment.');
        } finally {
            setRevokingId(null);
        }
    };

    const isLoading = status === 'loading';
    const notEnabled = status === 'unavailable';
    const usage = overview?.usage ?? null;
    const settings = overview?.settings ?? null;
    const connections = overview?.connections ?? [];
    const canManage = Boolean(overview?.canManageSettings) && !isDemoMode;
    const percent = usage ? usagePercent(usage.creditsUsed, usage.creditLimit) : 0;
    const remaining = usage ? creditsRemaining(usage.creditsUsed, usage.creditLimit) : null;
    const recent = (activity ?? []).slice(0, RECENT_ACTIVITY_ROWS);

    const copyButton = (text: string, key: string, label: string, variant: 'primary' | 'secondary' = 'secondary') => (
        <button type="button" onClick={() => void copy(text, key)} className={dashboardButtonClass(variant, 'sm')}>
            {copiedKey === key ? <CheckCircle2 className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
            {copiedKey === key ? 'Copied' : label}
        </button>
    );

    return (
        <div className="rejourney-general-page flex h-full min-h-0 flex-col overflow-hidden bg-[#f8fafd] font-sans text-[#202124]">
            <div className="shrink-0">
                <DashboardPageHeader title="MCP" {...dashboardPageHeaderProps('mcp')}>
                    <span className={dashboardChipClass('info')}>Read-only</span>
                </DashboardPageHeader>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto">
                <div className="mx-auto flex w-full max-w-[1080px] flex-col gap-4 px-3 py-4 sm:px-5 sm:py-5">
                    {error && (
                        <div className="flex items-start justify-between gap-3 rounded-none border border-[#f6aea9] bg-[#fce8e6] px-4 py-2.5 text-sm font-medium text-[#a50e0e]">
                            <span className="flex items-start gap-2"><AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />{error}</span>
                            <button type="button" onClick={() => setError(null)} className="text-xs underline">Dismiss</button>
                        </div>
                    )}

                    <Card title="Connect your AI">
                        <div role="tablist" aria-label="AI client" className="flex overflow-x-auto border-b border-[#e8eaed] px-2 [scrollbar-width:none] sm:px-3">
                            {MCP_CLIENTS.map((option) => (
                                <button
                                    key={option.id}
                                    type="button"
                                    role="tab"
                                    aria-selected={option.id === client.id}
                                    onClick={() => setClientId(option.id)}
                                    className={`-mb-px shrink-0 whitespace-nowrap border-b-2 px-3 py-2.5 text-sm font-medium transition-colors ${
                                        option.id === client.id
                                            ? 'border-[#1a73e8] text-[#1967d2]'
                                            : 'border-transparent text-[#5f6368] hover:text-[#202124]'
                                    }`}
                                >
                                    {option.label}
                                </button>
                            ))}
                        </div>
                        <div role="tabpanel" className="space-y-2 px-4 py-4 sm:px-5">
                            <div className="flex min-w-0 items-stretch">
                                <pre className={`flex min-w-0 flex-1 items-center overflow-x-auto border border-[#dadce0] bg-[#f8fafd] px-3 py-2 font-mono text-xs leading-5 text-[#3c4043] [scrollbar-width:none] ${client.snippet === 'json' ? 'whitespace-pre' : 'whitespace-nowrap'}`}>
                                    {snippet}
                                </pre>
                                <div className="-ml-px flex">{copyButton(snippet, `snippet:${client.id}`, 'Copy', 'primary')}</div>
                            </div>
                            <p className="text-xs text-[#5f6368]">{client.hint}</p>
                        </div>
                    </Card>

                    {notEnabled ? (
                        <section className={`${dashboardCardClass} flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5`}>
                            <div>
                                <p className="text-sm font-medium text-[#202124]">MCP is not enabled on this server</p>
                            </div>
                            <button
                                type="button"
                                onClick={() => {
                                    setStatus('loading');
                                    setReload((value) => value + 1);
                                }}
                                className={dashboardButtonClass('secondary', 'md')}
                            >
                                <RefreshCw className="h-4 w-4" /> Check again
                            </button>
                        </section>
                    ) : isLoading ? (
                        <section className={`${dashboardCardClass} flex items-center gap-2 px-5 py-6 text-sm font-medium text-[#5f6368]`}>
                            <Loader2 className="h-4 w-4 animate-spin" /> Loading
                        </section>
                    ) : (
                        <>
                            {usage && (
                                <Card title="Usage">
                                    <div className="space-y-4 px-4 py-4 sm:px-5">
                                        <div className="grid grid-cols-3 gap-4">
                                            <Stat
                                                label="Credits"
                                                value={usage.creditLimit === null
                                                    ? formatCredits(usage.creditsUsed)
                                                    : `${formatCredits(usage.creditsUsed)} / ${formatCredits(usage.creditLimit)}`}
                                            />
                                            <Stat label="Remaining" value={remaining === null ? 'No limit' : formatCredits(remaining)} />
                                            <Stat label="Resets" value={formatDate(usage.resetsAt)} />
                                        </div>
                                        {usage.creditLimit !== null && <UsageBar label="Credits used this period" percent={percent} />}
                                    </div>
                                </Card>
                            )}

                            <Card title="Connected apps">
                                {connections.length === 0 ? (
                                    <EmptyRow>No apps connected yet.</EmptyRow>
                                ) : (
                                    <div className="overflow-x-auto">
                                        <table className="w-full min-w-[640px] text-sm">
                                            <thead className="border-b border-[#e8eaed] bg-[#f8fafd]">
                                                <tr>
                                                    <th className={th}>App</th>
                                                    <th className={th}>Connected by</th>
                                                    <th className={th}>Last used</th>
                                                    <th className={th}>Projects</th>
                                                    <th className={`${th} text-right`}>Credits</th>
                                                    <th className={th}><span className="sr-only">Actions</span></th>
                                                </tr>
                                            </thead>
                                            <tbody className="divide-y divide-[#e8eaed]">
                                                {connections.map((connection) => (
                                                    <tr key={connection.id}>
                                                        <td className={`${td} font-medium text-[#202124]`}>{connection.clientName}</td>
                                                        <td className={`${td} text-[#3c4043]`}>{connection.connectedBy.name}</td>
                                                        <td className={`${td} text-[#5f6368]`}>{formatRelativeTime(connection.lastUsedAt, now)}</td>
                                                        <td className={`${td} text-[#5f6368]`} title={connection.projects.map((project) => project.name).join(', ')}>
                                                            {connection.projects.length}
                                                        </td>
                                                        <td className={`${td} text-right tabular-nums text-[#3c4043]`}>{formatCredits(connection.creditsThisPeriod)}</td>
                                                        <td className={`${td} text-right`}>
                                                            {connection.canRevoke !== false && (
                                                                <button
                                                                    type="button"
                                                                    disabled={isDemoMode || revokingId === connection.id}
                                                                    title={isDemoMode ? 'Not available in the demo' : undefined}
                                                                    onClick={() => void revoke(connection.id, connection.clientName)}
                                                                    className="text-xs font-medium text-[#d93025] hover:underline disabled:cursor-not-allowed disabled:opacity-50 disabled:no-underline"
                                                                >
                                                                    {revokingId === connection.id ? 'Revoking' : 'Revoke'}
                                                                </button>
                                                            )}
                                                        </td>
                                                    </tr>
                                                ))}
                                            </tbody>
                                        </table>
                                    </div>
                                )}
                            </Card>

                            <Card title="Recent activity">
                                {activity === null ? (
                                    <EmptyRow><Loader2 className="mr-2 inline h-4 w-4 animate-spin" />Loading</EmptyRow>
                                ) : recent.length === 0 ? (
                                    <EmptyRow>No calls yet.</EmptyRow>
                                ) : (
                                    <div className="overflow-x-auto">
                                        <table className="w-full min-w-[560px] text-sm">
                                            <thead className="border-b border-[#e8eaed] bg-[#f8fafd]">
                                                <tr>
                                                    <th className={th}>Tool</th>
                                                    <th className={th}>Member</th>
                                                    <th className={th}>When</th>
                                                    <th className={`${th} text-right`}>Credits</th>
                                                    <th className={`${th} text-right`}>Result</th>
                                                </tr>
                                            </thead>
                                            <tbody className="divide-y divide-[#e8eaed]">
                                                {recent.map((item) => {
                                                    const outcome = outcomeMeta(item.outcome);
                                                    return (
                                                        <tr key={item.id}>
                                                            <td className={`${td} font-mono text-xs text-[#202124]`}>{item.tool}</td>
                                                            <td className={`${td} text-[#3c4043]`}>{item.userName}</td>
                                                            <td className={`${td} text-[#5f6368]`}>{formatRelativeTime(item.at, now)}</td>
                                                            <td className={`${td} text-right tabular-nums text-[#3c4043]`}>{formatCredits(item.credits)}</td>
                                                            <td className={`${td} text-right`}>
                                                                <span className={dashboardChipClass(outcome.tone)} title={item.detail}>{outcome.label}</span>
                                                            </td>
                                                        </tr>
                                                    );
                                                })}
                                            </tbody>
                                        </table>
                                    </div>
                                )}
                            </Card>

                            {settings && (
                                <Card
                                    title="Settings"
                                    aside={!canManage && <span className="text-xs text-[#5f6368]">Admins only</span>}
                                >
                                    <div className="divide-y divide-[#e8eaed] [&>div]:!px-4 sm:[&>div]:!px-5">
                                        <SettingSwitch
                                            icon={<Plug className="h-4 w-4 text-[#5f6368]" />}
                                            label="MCP access"
                                            description="Off disconnects every app."
                                            checked={settings.mcpEnabled}
                                            disabled={!canManage || savingSettings}
                                            onChange={(next) => void changeSettings({ mcpEnabled: next })}
                                        />
                                        <SettingSwitch
                                            icon={<EyeOff className="h-4 w-4 text-[#5f6368]" />}
                                            label="Mask user identifiers"
                                            description="Hides emails, IDs and city."
                                            checked={settings.maskEndUserIdentifiers}
                                            disabled={!canManage || savingSettings}
                                            onChange={(next) => void changeSettings({ maskEndUserIdentifiers: next })}
                                        />
                                    </div>
                                </Card>
                            )}
                        </>
                    )}
                </div>
            </div>
        </div>
    );
};

export default McpPage;
