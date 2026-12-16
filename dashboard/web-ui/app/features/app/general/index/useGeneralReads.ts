import { useEffect, useMemo, useState } from 'react';
import {
    ApiServiceUnavailableError, getActivityPreview, getDashboardOverviewHeavy, getGeneralTrends,
    getGeoSummary, getGrowthObservability, getObservabilityDeepMetrics, getRetentionCohorts,
    getSessionsPaginated, getUserEngagementTrends,
    type RetentionCohortRow, type TopUserEntry,
} from '~/shared/api/client';
import type { RecordingSession } from '~/shared/types';
import { readWithDeadline } from './readWithDeadline';

type Read<T> = (signal: AbortSignal) => Promise<T>;
type Result<T> = { read: Read<T>; attempt: number } & (
    | { status: 'ready'; data: T }
    | { status: 'error'; allowFallback: boolean }
);

function useWidget<T>(read: Read<T> | undefined, timeoutMs = 20_000, delayMs = 0) {
    const [attempt, setAttempt] = useState(0);
    const [result, setResult] = useState<Result<T>>();
    // Hide the previous scope on the same render, even before the old effect is cleaned up.
    const current = read && result?.read === read && result.attempt === attempt ? result : undefined;
    useEffect(() => {
        if (!read) {
            setResult(undefined);
            return;
        }
        const controller = new AbortController();
        const run = async () => {
            try {
                const data = await readWithDeadline(controller.signal, read, timeoutMs);
                if (!controller.signal.aborted) setResult({ read, attempt, status: 'ready', data });
            } catch (error) {
                if (controller.signal.aborted) return;
                // Retrying a denied read must not briefly reveal its old fallback.
                setResult(previous => ({
                    read, attempt, status: 'error',
                    allowFallback: error instanceof ApiServiceUnavailableError &&
                        !(previous?.read === read && previous.status === 'error' && !previous.allowFallback),
                }));
            }
        };
        const timer = delayMs ? window.setTimeout(run, delayMs) : undefined;
        if (!delayMs) void run();
        return () => {
            if (timer !== undefined) window.clearTimeout(timer);
            controller.abort();
        };
    }, [read, attempt, timeoutMs, delayMs]);
    return {
        status: current?.status ?? (read ? 'loading' : 'idle'),
        data: current?.status === 'ready' ? current.data : null,
        allowFallback: !(result?.read === read && result?.status === 'error' && !result.allowFallback),
        retry: () => { if (current?.status === 'error') setAttempt(n => n + 1); },
    };
}

interface Scope {
    projectId?: string;
    timeRange: string;
    platform?: string;
    isDemoMode: boolean;
    refreshVersion: number;
    loadRetention: boolean;
    topUsersNear: boolean;
}

const NO_SESSIONS: RecordingSession[] = [];
const NO_USERS: TopUserEntry[] = [];
const NO_COHORTS: RetentionCohortRow[] = [];

export function useGeneralReads({
    projectId, timeRange, platform, isDemoMode, refreshVersion, loadRetention, topUsersNear,
}: Scope) {
    // Panel visibility mustn't restart the other requests or reset their deadlines.
    const reads = useMemo(() => {
        if (!projectId) return;
        const filter = platform && platform !== 'all' ? platform : undefined;
        const range = timeRange === 'all' ? undefined : timeRange;
        const mode = filter ? 'full' : 'summary';
        const heavy = async (section: 'sessions' | 'topUsers', signal: AbortSignal) => {
            const result = await getDashboardOverviewHeavy(projectId, timeRange, platform, section, signal);
            if (result.failedSections?.length) throw new ApiServiceUnavailableError('Partial response', 503);
            return result;
        };
        return {
            trends: (signal: AbortSignal) => getGeneralTrends(projectId, timeRange, filter, signal),
            preview: !isDemoMode && filter && timeRange === 'all'
                ? (signal: AbortSignal) => getActivityPreview(projectId, filter, signal) : undefined,
            // General only reads custom events here. Avoid the full session sample.
            observability: (signal: AbortSignal) => getGrowthObservability(projectId, range, 'summary', filter, signal),
            deepMetrics: (signal: AbortSignal) => getObservabilityDeepMetrics(projectId, range, mode, filter, signal),
            engagement: (signal: AbortSignal) => getUserEngagementTrends(projectId, range, filter, mode, signal),
            geo: (signal: AbortSignal) => getGeoSummary(projectId, range, signal),
            retention: (signal: AbortSignal) => getRetentionCohorts(projectId, timeRange, filter, signal),
            topUsers: (signal: AbortSignal) => heavy('topUsers', signal),
            sessions: (signal: AbortSignal) => heavy('sessions', signal),
            referrals: platform === 'mobile' ? undefined : (signal: AbortSignal) => getSessionsPaginated({
                projectId, timeRange, platform: 'web', limit: 200, includeTotal: false, sort: 'date', sortDir: 'desc',
            }, { signal }),
        };
    }, [projectId, timeRange, platform, isDemoMode, refreshVersion]);

    const trends = useWidget(reads?.trends, timeRange === 'all' ? 45_000 : 20_000);
    // A dated snapshot is useful while cold history builds, including after a timeout.
    // Don't retain it on an access error, or issue a second request on a warm cache hit.
    const showPreview = trends.status !== 'ready' && trends.allowFallback;
    const preview = useWidget(showPreview ? reads?.preview : undefined, 8_000, 400);
    const observability = useWidget(reads?.observability);
    const deepMetrics = useWidget(reads?.deepMetrics);
    const engagement = useWidget(reads?.engagement);
    const geo = useWidget(reads?.geo);
    const retention = useWidget(loadRetention ? reads?.retention : undefined, 45_000);
    const referrals = useWidget(reads?.referrals);
    const users = useWidget(!isDemoMode && topUsersNear ? reads?.topUsers : undefined, 45_000);
    // The session sample is only used as a fallback for an empty Top users result.
    const needSessions = isDemoMode || (users.status === 'ready' && !users.data?.topUsers?.length);
    const sessions = useWidget(needSessions ? reads?.sessions : undefined);
    const ranking = needSessions ? sessions : users;
    const sections = { trends, observability, deepMetrics, engagement, geo, retention };
    const widgets = [
        ['activity trends', trends], ['custom events', observability], ['stability', deepMetrics],
        ['engagement segments', engagement], ['geographic activity', geo], ['retention cohorts', retention],
        ['referral sources', referrals], ['top users', ranking],
    ] as const;
    const failed = widgets.filter(([, widget]) => widget.status === 'error');
    return {
        sections, failedSections: failed.map(([label]) => label),
        retryFailed: () => {
            for (const [, widget] of failed) widget.retry();
            if (trends.status === 'error') preview.retry();
        },
        trends: trends.data, activityPreview: preview.data?.daily.length ? preview.data : null,
        overviewObs: observability.data, deepMetrics: deepMetrics.data, engagementTrends: engagement.data,
        geoSummary: geo.data, retentionCohortRows: retention.data?.rows ?? NO_COHORTS,
        topUsersFromBackend: users.data?.topUsers ?? NO_USERS,
        sessions: sessions.data?.sessions ?? NO_SESSIONS,
        webReferralSessions: (referrals.data?.sessions as RecordingSession[] | undefined) ?? NO_SESSIONS,
        isTopUsersSectionLoading: (!isDemoMode && !topUsersNear) || ranking.status === 'loading',
        topUsersFailed: ranking.status === 'error',
        isReferralLoading: referrals.status === 'loading', referralsFailed: referrals.status === 'error',
    };
}
