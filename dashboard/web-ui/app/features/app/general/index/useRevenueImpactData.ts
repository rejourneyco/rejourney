import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from 'react';
import {
    ApiServiceUnavailableError, ApiUnauthorizedError, getRevenueOverview, getRevenueRefreshStatus,
    type RevenueOverview, type RevenueProvider,
} from '~/shared/api/client';
import { readRevenueWithDeadline } from './readRevenueWithDeadline';
import { watchRevenueImport } from './watchRevenueImport';

export type RevenueActionState = {
    kind:
        | 'select_provider'
        | 'sync'
        | 'connect_superwall'
        | 'connect_revenuecat'
        | 'save_custom_events'
        | 'disconnect';
    provider?: RevenueProvider;
} | null;

interface Scope {
    projectId: string | null;
    timeRange: string;
    currency: string | null;
}

interface Panel {
    scope: Scope;
    data: RevenueOverview | null;
    loadedAt: number | null;
    loading: boolean;
    error: string | null;
    action: RevenueActionState;
    stale: boolean;
}

function empty(scope: Scope): Panel {
    return { scope, data: null, loadedAt: null, loading: Boolean(scope.projectId), error: null, action: null, stale: false };
}

function loaded(state: Panel, data: RevenueOverview, now: number): Panel {
    return { ...state, data, loadedAt: now, loading: false, stale: false, error: null };
}

function failed(state: Panel, error: unknown): Panel {
    // Only keep confirmed totals for the same view on a transient read failure.
    // Never keep optimistic source changes or data after a permissions failure.
    if (error instanceof ApiServiceUnavailableError && state.data && state.loadedAt !== null) {
        return { ...state, loading: false, stale: true, error: null };
    }
    return {
        ...state, data: null, loadedAt: null, loading: false, stale: false,
        error: error instanceof ApiServiceUnavailableError
            ? 'Revenue is temporarily unavailable. Please try again.'
            : 'Unable to load revenue. Check your project access and try again.',
    };
}

export function useRevenueImpactData({ projectId, timeRange, currency }: Scope, refreshVersion: number) {
    const scope = useMemo(() => ({ projectId, timeRange, currency }), [projectId, timeRange, currency]);
    const active = useRef<Scope | null>(null);
    const request = useRef<AbortController | null>(null);
    const [state, setState] = useState(() => empty(scope));
    // Hide the previous view synchronously, before effects run. Revisiting a
    // project also gets a new scope, so a late callback cannot update it.
    const panel = state.scope === scope ? state : empty(scope);
    const update = useCallback((change: (current: Panel) => Panel) => {
        setState(current => current.scope === scope ? change(current) : current);
    }, [scope]);

    const loadRevenue = useCallback(async () => {
        if (!scope.projectId || active.current !== scope) return;
        request.current?.abort();
        const controller = new AbortController();
        request.current = controller;
        setState(current => current.scope === scope ? { ...current, loading: true, error: null } : empty(scope));
        try {
            const id = scope.projectId;
            const result = await readRevenueWithDeadline(controller.signal, signal =>
                getRevenueOverview(id, scope.timeRange, scope.currency, { signal }));
            if (controller.signal.aborted) return;
            const now = Date.now();
            update(current => loaded(current, result, now));
        } catch (error) {
            if (!controller.signal.aborted) update(current => failed(current, error));
        } finally {
            if (request.current === controller) request.current = null;
        }
    }, [scope, update]);

    useEffect(() => {
        active.current = scope;
        if (scope.projectId) void loadRevenue();
        else setState(empty(scope));
        return () => {
            active.current = null;
            request.current?.abort();
            request.current = null;
        };
    }, [scope, refreshVersion, loadRevenue]);

    const fullSync = panel.data?.connection.status === 'syncing';
    const pending = Boolean(panel.data?.importPending);
    const paused = panel.loading || panel.stale || Boolean(panel.action || panel.error);
    useEffect(() => {
        if (!projectId || paused || !(fullSync || pending)) return;
        const lifetime = new AbortController();
        const poll = async <T,>(read: (signal: AbortSignal) => Promise<T>) => {
            try {
                return await readRevenueWithDeadline(lifetime.signal, read);
            } catch (error) {
                const status = (error as { status?: number } | null)?.status;
                if (!lifetime.signal.aborted && (error instanceof ApiUnauthorizedError || status === 403 || status === 404)) {
                    update(current => failed(current, error));
                }
                throw error;
            }
        };
        const stop = watchRevenueImport<RevenueOverview>({
            pending: async () => !fullSync && (await poll(signal => getRevenueRefreshStatus(projectId, signal))).pending,
            read: () => poll(signal => getRevenueOverview(projectId, timeRange, currency, { checkPendingOnly: true, signal })),
            publish: data => {
                if (request.current) return;
                const now = Date.now();
                update(current => current.action ? current : loaded(current, data, now));
            },
            stillRunning: data => data.connection.status === 'syncing' || Boolean(data.importPending),
        });
        return () => { stop(); lifetime.abort(); };
    }, [paused, pending, fullSync, projectId, timeRange, currency, update]);

    const setRevenue = useCallback((next: SetStateAction<RevenueOverview | null>) => {
        update(current => ({
            ...current, data: typeof next === 'function' ? next(current.data) : next,
            loadedAt: null, stale: false,
        }));
    }, [update]);
    const setRevenueError = useCallback((error: string | null) => {
        update(current => ({ ...current, error }));
    }, [update]);
    const setRevenueActionState = useCallback((action: RevenueActionState) => {
        if (action && active.current === scope) request.current?.abort();
        update(current => ({ ...current, action, loading: action ? false : current.loading }));
    }, [scope, update]);

    return {
        revenueOverview: panel.data, isRevenueLoading: panel.loading, revenueOverviewError: panel.error,
        staleAt: panel.stale ? panel.loadedAt : null, revenueActionState: panel.action,
        setRevenue, setRevenueError, setRevenueActionState, loadRevenue,
    };
}
