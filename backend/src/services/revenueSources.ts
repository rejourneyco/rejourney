import { and, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';

import { config, isTest } from '../config.js';
import { db, dbRead } from '../db/client.js';
import {
    projectRevenueConnections,
    projectRevenueDaily,
    projectRevenueSourceSettings,
    projects,
    revenueProviderTransactions,
    revenueTransactionExclusions,
    sessions,
} from '../db/schema.js';
import { logger } from '../logger.js';
import { createSingleFlight } from '../utils/asyncWork.js';
import { generateAnonymousName } from '../utils/anonymousName.js';
import {
    buildClickHouseRevenueEventRow,
    writeRevenueEventsToClickHouse,
} from './clickhouseRevenueEventsSink.js';
import { encrypt, isEncryptionKeyConfigured, safeDecrypt, safeEncrypt } from './crypto.js';
import { getUsdRatesByDate, toUsdCents, type UsdRates } from './fxRates.js';
import { getRedis } from '../db/redis.js';
import { acquireRedisLease, releaseRedisLease, startRedisLeaseRenewal, type RedisLease } from './redisLease.js';
import { customEventImportLockKey, reconcileCustomEventWindows } from './customEventRevenueWindows.js';
import { getRecentRevenueRefreshPending, REVENUE_REFRESH_INTERVAL_SECONDS } from './revenueRefreshQueue.js';

// Providers all write into the same generic revenue tables and ClickHouse
// revenue_events fact table.
export const SUPPORTED_REVENUE_PROVIDERS = ['custom_events', 'superwall', 'revenuecat'] as const;
export type RevenueProvider = typeof SUPPORTED_REVENUE_PROVIDERS[number];
export type RevenueConnectionStatus = 'not_connected' | 'connected' | 'syncing' | 'error' | 'disconnected';
export type RevenueSyncMode = 'initial' | 'manual' | 'scheduled';

export interface RevenueCurrencySummary {
    currency: string;
    grossAmountCents: number;
    transactionCount: number;
}

export type RevenueManualEntryKind = 'starting_balance' | 'adjustment';

export interface RevenueManualEntry {
    id: string;
    kind: RevenueManualEntryKind;
    date: string;
    currency: string;
    amountCents: number;
    transactionCount: number;
    note: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface RevenueDailyRow {
    date: string;
    currency: string;
    grossAmountCents: number;
    refundAmountCents: number;
    feeAmountCents: number;
    netAmountCents: number;
    transactionCount: number;
    refundCount: number;
    subscriberCount: number;
    trialCount: number;
    subscriptionStartCount: number;
    cancellationCount: number;
    conversionCount: number;
    customEventCounts: Record<string, number>;
}

export interface RevenueProviderStatus {
    provider: RevenueProvider;
    label: string;
    configured: boolean;
    status: RevenueConnectionStatus;
    accountId: string | null;
    accountName: string | null;
    connectedAt: string | null;
    lastSyncStartedAt: string | null;
    lastSyncCompletedAt: string | null;
    lastSyncError: string | null;
}

export interface RevenueSyncPreview {
    provider: RevenueProvider;
    scannedSessionCount: number;
    matchedSessionCount: number;
    matchedEventCount: number;
    revenueEventCount: number;
}

export interface CustomRevenueEventConfig {
    revenueEventName: string;
    revenueAmountProperty: string;
    revenueCurrencyProperty: string;
    defaultCurrency: string;
    amountUnit: 'major' | 'minor';
    refundEventName?: string | null;
    /**
     * NOTE: Maps to 'cart_add' funnel transition in researchLake.ts.
     * By default, the Research Lake includes 'product_added_to_cart' and 'added_to_cart'
     * as regex fallback equivalencies for this funnel transition.
     */
    subscriberEventName?: string | null;
    trialStartedEventName?: string | null;
    subscriptionStartedEventName?: string | null;
    cancellationEventName?: string | null;
    conversionEventName?: string | null;
}

export interface RevenueOverview {
    configured: boolean;
    activeProvider: RevenueProvider | null;
    /** A background import of recent purchases is still running; reload shortly. */
    importPending: boolean;
    providers: RevenueProviderStatus[];
    connection: RevenueProviderStatus & { canManage: boolean };
    customEventConfig: CustomRevenueEventConfig | null;
    syncPreview: RevenueSyncPreview | null;
    manualEntries: RevenueManualEntry[];
    exclusionSummary: RevenueExclusionSummary;
    currencies: RevenueCurrencySummary[];
    selectedCurrency: string | null;
    /**
     * Set when every currency was converted into one USD total (the default view).
     * Null when a single native currency is shown.
     */
    usdConversion: {
        /** Day of the newest rates used; each day's revenue converts at its own day's rates. */
        ratesAsOf: string | null;
        /** Currencies with no known rate, left out of the total. */
        unconvertedCurrencies: string[];
    } | null;
    summary: {
        grossAmountCents: number;
        refundAmountCents: number;
        feeAmountCents: number;
        netAmountCents: number;
        transactionCount: number;
        refundCount: number;
        subscriberCount: number;
        trialCount: number;
        subscriptionStartCount: number;
        cancellationCount: number;
        conversionCount: number;
        previousGrossAmountCents: number | null;
        grossChangePercent: number | null;
    };
    daily: RevenueDailyRow[];
}

export interface RevenueExclusionSummary {
    count: number;
    netAmountCents: number;
}

export interface RevenueLedgerEntry {
    id: string;
    externalTransactionId: string;
    occurredAt: string;
    date: string;
    currency: string;
    amountCents: number;
    category: string;
    label: string;
    sessionId: string | null;
    /** The session the purchase was logged in, when it still exists. */
    session: RevenueLedgerSession | null;
    transactionCount: number;
    exclusion: {
        id: string;
        reason: string | null;
        createdAt: string;
    } | null;
}

export interface RevenueLedgerSession {
    userId: string | null;
    anonymousDisplayName: string | null;
    deviceId: string | null;
    platform: string | null;
    deviceModel: string | null;
    osVersion: string | null;
    appVersion: string | null;
    country: string | null;
    countryCode: string | null;
    city: string | null;
    startedAt: string;
    durationSeconds: number | null;
    replayAvailable: boolean;
}

export interface RevenueLedgerPage {
    provider: RevenueProvider | null;
    currency: string | null;
    entries: RevenueLedgerEntry[];
    totalCount: number;
    excludedCount: number;
    hasMore: boolean;
}

export interface GenericRevenueTransaction {
    externalTransactionId: string;
    externalSourceId?: string | null;
    occurredAt: Date;
    amountCents: number;
    feeCents: number;
    netCents: number;
    grossAmountCents: number;
    refundAmountCents: number;
    currency: string;
    type: string;
    reportingCategory?: string | null;
    metadata?: Record<string, unknown>;
}

interface RawAggregateRow {
    date: string;
    currency: string;
    gross_amount_cents: string | number;
    refund_amount_cents: string | number;
    fee_amount_cents: string | number;
    net_amount_cents: string | number;
    transaction_count: string | number;
    refund_count: string | number;
    subscriber_count?: string | number;
    trial_count?: string | number;
    subscription_start_count?: string | number;
    cancellation_count?: string | number;
    conversion_count?: string | number;
}

interface CustomEventAggregateRow extends RawAggregateRow {
    custom_event_counts?: Record<string, number> | null;
}

const PROVIDER_LABELS: Record<RevenueProvider, string> = {
    superwall: 'Superwall',
    revenuecat: 'RevenueCat',
    custom_events: 'Custom events',
};

const MANUAL_REVENUE_SOURCE = 'manual_historical';
const REVENUE_LEDGER_MAX_PAGE_SIZE = 100;
const REVENUE_EXCLUSION_REASON_MAX_LENGTH = 200;
const RECENT_SWEEP_MS = 2 * 60 * 1000;
const RECENT_CHANGE_OVERLAP_MS = 15 * 60 * 1000;
const PROVIDER_POLL_INTERVAL_MS = 5 * 60 * 1000;
const CHART_SYNC_INTERVAL_MS = 15 * 60 * 1000;
const GENERIC_REVENUE_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;
const GENERIC_REVENUE_SYNC_STALE_MS = 60 * 60 * 1000;
const GENERIC_REVENUE_UPSERT_BATCH_SIZE = 500;
const GENERIC_REVENUE_BACKFILL_DAYS = 365;
const GENERIC_REVENUE_INCREMENTAL_OVERLAP_MS = 48 * 60 * 60 * 1000;
/**
 * Opening the revenue view imports purchases from recent sessions, so a refresh shows
 * them without waiting for the 6-hour sync. Throttled per project; the window covers
 * any session still recording or whose events are still being rolled up.
 */
const REFRESH_IMPORT_WINDOW_MS = 6 * 60 * 60 * 1000;

/**
 * Custom-event imports for a project (refresh, scheduled, manual, initial) hold this
 * lock, so a delete-and-rebuild never interleaves with a refresh import across pods.
 */
const CUSTOM_EVENT_IMPORT_LOCK_TTL_MS = 15 * 60 * 1000;
const CUSTOM_EVENT_IMPORT_LOCK_WAIT_MS = 60_000;
/** The setup preview scans every session, so page loads reuse it for a while. */
const CUSTOM_EVENT_SYNC_PREVIEW_TTL_SECONDS = 15 * 60;

const runningProviderSyncs = new Set<string>();
let recentSweepInterval: ReturnType<typeof setInterval> | null = null;
let recentSweepRunning = false;
let schedulerInterval: ReturnType<typeof setInterval> | null = null;

interface GenericRevenueProviderSyncResult {
    importedDateCount: number;
    transactionCount: number;
    fullBackfill: boolean;
}

export function resolveGenericRevenueSyncWindow(input: {
    mode: RevenueSyncMode;
    newestSyncedAt?: Date | null;
    hasProviderTransactions: boolean;
    now?: Date;
}): { startDate: Date; fullBackfill: boolean } {
    const now = input.now ?? new Date();
    const newestSyncedAt = input.newestSyncedAt ?? null;
    const fullBackfill = input.mode === 'initial' || !newestSyncedAt || !input.hasProviderTransactions;
    const startDate = fullBackfill
        ? new Date(now.getTime() - GENERIC_REVENUE_BACKFILL_DAYS * 24 * 60 * 60 * 1000)
        : new Date(newestSyncedAt.getTime() - GENERIC_REVENUE_INCREMENTAL_OVERLAP_MS);
    return { startDate, fullBackfill };
}
let initialSchedulerTimeout: ReturnType<typeof setTimeout> | null = null;

function providerSyncKey(projectId: string, provider: RevenueProvider): string {
    return `${projectId}:${provider}`;
}

export function isSuperwallRevenueSourceConfigured(): boolean {
    return isEncryptionKeyConfigured('superwallApiKey');
}

export function isRevenueCatRevenueSourceConfigured(): boolean {
    return isEncryptionKeyConfigured('revenueCatApiKey');
}

function isProviderConfigured(provider: RevenueProvider): boolean {
    if (provider === 'superwall') return isSuperwallRevenueSourceConfigured();
    if (provider === 'revenuecat') return isRevenueCatRevenueSourceConfigured();
    return true;
}

function toUtcDateKey(date: Date): string {
    return date.toISOString().slice(0, 10);
}

function numberFromDb(value: string | number | null | undefined): number {
    if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
    if (typeof value === 'string') {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : 0;
    }
    return 0;
}

function normalizeCurrency(value: unknown, fallback = 'usd'): string {
    const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return text || fallback;
}

function parseIsoDate(value: unknown): Date | null {
    if (value instanceof Date && Number.isFinite(value.getTime())) return value;
    if (typeof value === 'number' && Number.isFinite(value)) {
        const millis = value > 10_000_000_000 ? value : value * 1000;
        const date = new Date(millis);
        return Number.isNaN(date.getTime()) ? null : date;
    }
    if (typeof value !== 'string' || !value.trim()) return null;
    const date = new Date(value.includes('T') ? value : `${value}T00:00:00Z`);
    return Number.isNaN(date.getTime()) ? null : date;
}

function minorFromMajorAmount(value: unknown): number | null {
    const numeric = typeof value === 'number' ? value : Number(String(value ?? '').replace(/,/g, ''));
    if (!Number.isFinite(numeric)) return null;
    return Math.round(numeric * 100);
}

function positiveInt(value: unknown): number {
    const numeric = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : 0;
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

function safeJsonRecord(value: string): Record<string, unknown> {
    try {
        return asRecord(JSON.parse(value)) ?? {};
    } catch {
        return {};
    }
}

function modeSafeDateKey(value: Date | null): string {
    return value ? value.toISOString().slice(0, 10) : 'full';
}

async function getProjectForRevenue(projectId: string): Promise<{ id: string; teamId: string } | null> {
    const [project] = await dbRead
        .select({ id: projects.id, teamId: projects.teamId })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);

    return project ?? null;
}

async function getActiveProvider(projectId: string, source = dbRead): Promise<RevenueProvider | null> {
    const [settings] = await source
        .select({ activeProvider: projectRevenueSourceSettings.activeProvider })
        .from(projectRevenueSourceSettings)
        .where(eq(projectRevenueSourceSettings.projectId, projectId))
        .limit(1);

    if (isRevenueProvider(settings?.activeProvider)) return settings.activeProvider;

    return null;
}

function isRevenueProvider(value: unknown): value is RevenueProvider {
    return (SUPPORTED_REVENUE_PROVIDERS as readonly string[]).includes(String(value));
}

async function providerHasRevenueTransactions(projectId: string, provider: RevenueProvider): Promise<boolean> {
    const rows = await dbRead
        .select({ id: revenueProviderTransactions.id })
        .from(revenueProviderTransactions)
        .where(and(
            eq(revenueProviderTransactions.projectId, projectId),
            eq(revenueProviderTransactions.provider, provider),
            sql`COALESCE(${revenueProviderTransactions.metadata}->>'source', '') <> ${MANUAL_REVENUE_SOURCE}`,
            sql`(
                ${revenueProviderTransactions.amountCents} <> 0
                OR ${revenueProviderTransactions.grossAmountCents} <> 0
                OR ${revenueProviderTransactions.refundAmountCents} <> 0
                OR ${revenueProviderTransactions.netCents} <> 0
            )`,
        ))
        .limit(1);
    return rows.length > 0;
}

export async function setProjectRevenueActiveProvider(
    projectId: string,
    provider: RevenueProvider,
    userId: string | null,
): Promise<void> {
    const now = new Date();
    await db
        .insert(projectRevenueSourceSettings)
        .values({
            projectId,
            activeProvider: provider,
            connectedByUserId: userId,
            updatedAt: now,
        })
        .onConflictDoUpdate({
            target: projectRevenueSourceSettings.projectId,
            set: {
                activeProvider: provider,
                connectedByUserId: userId,
                updatedAt: now,
            },
        });
}

export async function updateProjectRevenueSource(
    projectId: string,
    provider: RevenueProvider,
    userId: string | null,
): Promise<void> {
    const connection = await getProviderConnection(projectId, provider);
    if (!connection || connection.status === 'disconnected') {
        throw new Error(`${PROVIDER_LABELS[provider]} revenue is not connected for this project`);
    }

    await setProjectRevenueActiveProvider(projectId, provider, userId);
}

function defaultProviderStatus(provider: RevenueProvider): RevenueProviderStatus {
    return {
        provider,
        label: PROVIDER_LABELS[provider],
        configured: isProviderConfigured(provider),
        status: 'not_connected',
        accountId: null,
        accountName: null,
        connectedAt: null,
        lastSyncStartedAt: null,
        lastSyncCompletedAt: null,
        lastSyncError: null,
    };
}

async function getOverviewProviderState(projectId: string) {
    const statuses = new Map<RevenueProvider, RevenueProviderStatus>(
        SUPPORTED_REVENUE_PROVIDERS
            .map((provider) => [provider, defaultProviderStatus(provider)]),
    );

    const genericConnections = await dbRead
        .select({
            provider: projectRevenueConnections.provider,
            status: projectRevenueConnections.status,
            externalAccountId: projectRevenueConnections.externalAccountId,
            externalAccountName: projectRevenueConnections.externalAccountName,
            createdAt: projectRevenueConnections.createdAt,
            lastSyncStartedAt: projectRevenueConnections.lastSyncStartedAt,
            lastSyncCompletedAt: projectRevenueConnections.lastSyncCompletedAt,
            lastSyncError: projectRevenueConnections.lastSyncError,
            customEventConfig: projectRevenueConnections.customEventConfig,
        })
        .from(projectRevenueConnections)
        .where(eq(projectRevenueConnections.projectId, projectId));

    let customEventConfig: CustomRevenueEventConfig | null = null;
    for (const connection of genericConnections) {
        if (connection.provider === 'custom_events') {
            customEventConfig = normalizeCustomEventConfig(connection.customEventConfig);
        }
        if (!isRevenueProvider(connection.provider)) continue;
        statuses.set(connection.provider, {
            ...defaultProviderStatus(connection.provider),
            status: connection.status as RevenueConnectionStatus,
            accountId: connection.externalAccountId ?? null,
            accountName: connection.externalAccountName ?? null,
            connectedAt: connection.createdAt?.toISOString() ?? null,
            lastSyncStartedAt: connection.lastSyncStartedAt?.toISOString() ?? null,
            lastSyncCompletedAt: connection.lastSyncCompletedAt?.toISOString() ?? null,
            lastSyncError: connection.lastSyncError ?? null,
        });
    }

    return { providers: Array.from(statuses.values()), customEventConfig };
}

function parseRevenueTimeRange(timeRange: string | undefined): number | null {
    if (!timeRange || timeRange === 'all') return null;
    if (timeRange === '24h') return 1;
    const match = /^(\d+)d$/.exec(timeRange);
    if (!match) return 30;
    const days = Number(match[1]);
    return Number.isFinite(days) && days > 0 ? days : 30;
}

function buildRevenueDateBounds(timeRange: string | undefined): {
    currentStartKey: string | null;
    previousStartKey: string | null;
    previousEndKey: string | null;
} {
    const days = parseRevenueTimeRange(timeRange);
    if (!days) return { currentStartKey: null, previousStartKey: null, previousEndKey: null };

    const today = new Date();
    const currentStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
    currentStart.setUTCDate(currentStart.getUTCDate() - (days - 1));

    const previousStart = new Date(currentStart);
    previousStart.setUTCDate(previousStart.getUTCDate() - days);

    return {
        currentStartKey: toUtcDateKey(currentStart),
        previousStartKey: toUtcDateKey(previousStart),
        previousEndKey: toUtcDateKey(currentStart),
    };
}

async function getCurrencySummaries(
    projectId: string,
    provider: RevenueProvider | null,
    currentStartKey: string | null,
): Promise<RevenueCurrencySummary[]> {
    if (!provider) return [];
    const conditions = [
        eq(projectRevenueDaily.projectId, projectId),
        eq(projectRevenueDaily.sourceProvider, provider),
    ];
    if (currentStartKey) conditions.push(gte(projectRevenueDaily.date, currentStartKey));

    const rows = await dbRead
        .select({
            currency: projectRevenueDaily.currency,
            grossAmountCents: sql<number>`COALESCE(SUM(${projectRevenueDaily.grossAmountCents}), 0)`,
            transactionCount: sql<number>`COALESCE(SUM(${projectRevenueDaily.transactionCount}), 0)`,
        })
        .from(projectRevenueDaily)
        .where(and(...conditions))
        .groupBy(projectRevenueDaily.currency)
        // Minor-unit sums are not comparable across currencies (1,500 IQD outweighs
        // 0.99 EUR), so rank by how often each currency was used.
        .orderBy(
            desc(sql`COALESCE(SUM(${projectRevenueDaily.transactionCount}), 0)`),
            projectRevenueDaily.currency,
        );

    const summaries = rows.map((row) => ({
        currency: row.currency,
        grossAmountCents: numberFromDb(row.grossAmountCents),
        transactionCount: numberFromDb(row.transactionCount),
    }));

    // A currency whose every transaction was excluded (test purchases) has no daily
    // rows left, but its excluded rows must stay reachable in the books.
    const excluded = await dbRead
        .selectDistinct({ currency: revenueTransactionExclusions.currency })
        .from(revenueTransactionExclusions)
        .where(and(
            eq(revenueTransactionExclusions.projectId, projectId),
            eq(revenueTransactionExclusions.provider, provider),
        ));
    for (const { currency } of excluded) {
        const code = currency?.toLowerCase();
        if (code && !summaries.some((row) => row.currency === code)) {
            summaries.push({ currency: code, grossAmountCents: 0, transactionCount: 0 });
        }
    }
    return summaries;
}

async function getDailyRows(
    projectId: string,
    provider: RevenueProvider | null,
    currencies: string[],
    currentStartKey: string | null,
): Promise<RevenueDailyRow[]> {
    if (!provider || currencies.length === 0) return [];
    const conditions = [
        eq(projectRevenueDaily.projectId, projectId),
        eq(projectRevenueDaily.sourceProvider, provider),
        inArray(projectRevenueDaily.currency, currencies),
    ];
    if (currentStartKey) conditions.push(gte(projectRevenueDaily.date, currentStartKey));

    const rows = await dbRead
        .select({
            date: projectRevenueDaily.date,
            currency: projectRevenueDaily.currency,
            grossAmountCents: projectRevenueDaily.grossAmountCents,
            refundAmountCents: projectRevenueDaily.refundAmountCents,
            feeAmountCents: projectRevenueDaily.feeAmountCents,
            netAmountCents: projectRevenueDaily.netAmountCents,
            transactionCount: projectRevenueDaily.transactionCount,
            refundCount: projectRevenueDaily.refundCount,
            subscriberCount: projectRevenueDaily.subscriberCount,
            trialCount: projectRevenueDaily.trialCount,
            subscriptionStartCount: projectRevenueDaily.subscriptionStartCount,
            cancellationCount: projectRevenueDaily.cancellationCount,
            conversionCount: projectRevenueDaily.conversionCount,
            customEventCounts: projectRevenueDaily.customEventCounts,
        })
        .from(projectRevenueDaily)
        .where(and(...conditions))
        .orderBy(projectRevenueDaily.date);

    return rows.map((row) => ({
        date: row.date,
        currency: row.currency,
        grossAmountCents: row.grossAmountCents,
        refundAmountCents: row.refundAmountCents,
        feeAmountCents: row.feeAmountCents,
        netAmountCents: row.netAmountCents,
        transactionCount: row.transactionCount,
        refundCount: row.refundCount,
        subscriberCount: row.subscriberCount,
        trialCount: row.trialCount,
        subscriptionStartCount: row.subscriptionStartCount,
        cancellationCount: row.cancellationCount,
        conversionCount: row.conversionCount,
        customEventCounts: row.customEventCounts || {},
    }));
}

/** Gross revenue per day of the previous period; null when the range has no previous period. */
async function getPreviousGrossByDate(
    projectId: string,
    provider: RevenueProvider | null,
    currencies: string[],
    previousStartKey: string | null,
    previousEndKey: string | null,
): Promise<Array<{ date: string; currency: string; grossAmountCents: number }> | null> {
    if (!provider || !previousStartKey || !previousEndKey) return null;

    const rows = await dbRead
        .select({
            date: projectRevenueDaily.date,
            currency: projectRevenueDaily.currency,
            grossAmountCents: projectRevenueDaily.grossAmountCents,
        })
        .from(projectRevenueDaily)
        .where(and(
            eq(projectRevenueDaily.projectId, projectId),
            eq(projectRevenueDaily.sourceProvider, provider),
            inArray(projectRevenueDaily.currency, currencies),
            gte(projectRevenueDaily.date, previousStartKey),
            lt(projectRevenueDaily.date, previousEndKey),
        ));
    return rows.map((row) => ({ ...row, grossAmountCents: numberFromDb(row.grossAmountCents) }));
}

async function getPreviousGrossAmountCents(
    projectId: string,
    provider: RevenueProvider | null,
    selectedCurrency: string | null,
    previousStartKey: string | null,
    previousEndKey: string | null,
): Promise<number | null> {
    if (!provider || !selectedCurrency || !previousStartKey || !previousEndKey) return null;

    const [row] = await dbRead
        .select({
            grossAmountCents: sql<number>`COALESCE(SUM(${projectRevenueDaily.grossAmountCents}), 0)`,
        })
        .from(projectRevenueDaily)
        .where(and(
            eq(projectRevenueDaily.projectId, projectId),
            eq(projectRevenueDaily.sourceProvider, provider),
            eq(projectRevenueDaily.currency, selectedCurrency),
            gte(projectRevenueDaily.date, previousStartKey),
            lt(projectRevenueDaily.date, previousEndKey),
        ));

    return numberFromDb(row?.grossAmountCents);
}

function normalizeCustomEventConfig(raw: unknown): CustomRevenueEventConfig | null {
    const record = asRecord(raw);
    if (!record) return null;
    const revenueEventName = String(record.revenueEventName || '').trim();
    if (!revenueEventName) return null;

    return {
        revenueEventName,
        revenueAmountProperty: String(record.revenueAmountProperty || 'amount').trim() || 'amount',
        revenueCurrencyProperty: String(record.revenueCurrencyProperty || 'currency').trim() || 'currency',
        defaultCurrency: normalizeCurrency(record.defaultCurrency, 'usd'),
        amountUnit: record.amountUnit === 'minor' ? 'minor' : 'major',
        refundEventName: nullableTrim(record.refundEventName),
        subscriberEventName: nullableTrim(record.subscriberEventName),
        trialStartedEventName: nullableTrim(record.trialStartedEventName),
        subscriptionStartedEventName: nullableTrim(record.subscriptionStartedEventName),
        cancellationEventName: nullableTrim(record.cancellationEventName),
        conversionEventName: nullableTrim(record.conversionEventName),
    };
}

function nullableTrim(value: unknown): string | null {
    const text = typeof value === 'string' ? value.trim() : '';
    return text || null;
}

function escapeClickHouseString(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/'/g, "''");
}

async function superwallResponseErrorMessage(response: Response, fallback: string): Promise<string> {
    const detail = await response.text()
        .then((text) => text
            .replace(/sk_[a-zA-Z0-9]+/g, 'sk_[REDACTED]')
            .replace(/pk_[a-zA-Z0-9]+/g, 'pk_[REDACTED]')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 240))
        .catch(() => '');
    return detail ? `${fallback}: ${detail}` : fallback;
}

export function buildSuperwallQueryEndpoint(baseUrl: string, organizationId: string): string {
    const trimmedOrganizationId = nullableTrim(organizationId);
    if (!trimmedOrganizationId) {
        throw new Error('Superwall organization ID is required for revenue sync');
    }

    return `${baseUrl.replace(/\/+$/, '')}/v2/organizations/${encodeURIComponent(trimmedOrganizationId)}/query`;
}

export function buildSuperwallProjectsEndpoint(baseUrl: string): string {
    return `${baseUrl.replace(/\/+$/, '')}/v2/projects?limit=1`;
}

function normalizeSuperwallId(value: unknown): string | null {
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return nullableTrim(value);
}

export function extractSuperwallOrganizationId(payload: unknown): string | null {
    const seen = new Set<unknown>();
    const visit = (value: unknown): string | null => {
        if (!value || typeof value !== 'object') return null;
        if (seen.has(value)) return null;
        seen.add(value);

        if (Array.isArray(value)) {
            for (const item of value) {
                const found = visit(item);
                if (found) return found;
            }
            return null;
        }

        const record = value as Record<string, unknown>;
        const direct = normalizeSuperwallId(record.organization_id ?? record.organizationId);
        if (direct) return direct;

        for (const child of Object.values(record)) {
            const found = visit(child);
            if (found) return found;
        }
        return null;
    };

    return visit(payload);
}

export function buildSuperwallRevenueQuery(since: Date, applicationId?: string | null): string {
    const appId = nullableTrim(applicationId);
    const appFilter = appId ? `AND toString(applicationId) = '${escapeClickHouseString(appId)}'` : '';
    const eventTimestamp = 'coalesce(transactionCompleteEventDate, purchasedAt, ts)';
    const amountExpression = 'toFloat64(coalesce(priceInPurchasedCurrency, price, proceeds, 0))';

    return `
        SELECT
          toDate(${eventTimestamp}) AS date,
          lower(coalesce(currencyCode, 'usd')) AS currency,
          sum(if(isRefund = 1, -abs(${amountExpression}), abs(${amountExpression}))) AS gross_amount,
          count() AS transaction_count
        FROM open_revenue.attributed_events_by_ts_rep
        WHERE ${eventTimestamp} >= toDateTime('${since.toISOString().replace('T', ' ').slice(0, 19)}')
          ${appFilter}
        GROUP BY date, currency
        ORDER BY date ASC
        FORMAT JSONEachRow
    `;
}

async function discoverSuperwallOrganizationId(apiKey: string): Promise<string> {
    const response = await fetch(buildSuperwallProjectsEndpoint(config.SUPERWALL_API_BASE_URL), {
        method: 'GET',
        headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: 'application/json',
        },
    });

    if (response.status === 401) {
        throw new Error('Superwall API key is invalid or revoked');
    }
    if (response.status === 403) {
        throw new Error('Superwall API key needs projects:read and data:read scopes');
    }
    if (!response.ok) {
        throw new Error(await superwallResponseErrorMessage(
            response,
            `Superwall project discovery failed (${response.status})`,
        ));
    }

    const payload = await response.json().catch(() => null);
    const organizationId = extractSuperwallOrganizationId(payload);
    if (!organizationId) {
        throw new Error('Unable to discover Superwall organization ID. Make sure the key has projects:read access to at least one Superwall project.');
    }

    return organizationId;
}

async function validateSuperwallDataReadAccess(apiKey: string, organizationId: string): Promise<void> {
    const response = await fetch(buildSuperwallQueryEndpoint(config.SUPERWALL_API_BASE_URL, organizationId), {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'text/plain; charset=utf-8',
            Accept: 'application/json, text/plain',
        },
        body: 'SELECT 1 FORMAT JSONEachRow',
    });

    if (response.status === 401) {
        throw new Error('Superwall API key is invalid or revoked');
    }
    if (response.status === 403) {
        throw new Error('Superwall API key needs projects:read and data:read scopes');
    }
    if (!response.ok) {
        throw new Error(await superwallResponseErrorMessage(
            response,
            `Superwall query access check failed (${response.status})`,
        ));
    }
}

async function revenueCatResponseErrorMessage(response: Response, fallback: string): Promise<string> {
    const detail = await response.text()
        .then((text) => {
            let message = text;
            try {
                const parsed = JSON.parse(text) as { message?: unknown };
                if (typeof parsed.message === 'string') message = parsed.message;
            } catch {
                // Keep the original response text when RevenueCat returns non-JSON errors.
            }
            return message
                .replace(/sk_[a-zA-Z0-9_:-]+/g, 'sk_[REDACTED]')
                .replace(/atk_[a-zA-Z0-9_:-]+/g, 'atk_[REDACTED]')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 240);
        })
        .catch(() => '');
    return detail ? `${fallback}: ${detail}` : fallback;
}

function buildRevenueCatApiUrl(baseUrl: string, path: string): URL {
    return new URL(`${baseUrl.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`);
}

export function buildRevenueCatOverviewEndpoint(
    baseUrl: string,
    revenueCatProjectId: string,
    currency?: string | null,
): string {
    const projectId = nullableTrim(revenueCatProjectId);
    if (!projectId) {
        throw new Error('RevenueCat project ID is required for revenue sync');
    }

    const url = buildRevenueCatApiUrl(
        baseUrl,
        `/projects/${encodeURIComponent(projectId)}/metrics/overview`,
    );
    const currencyCode = nullableTrim(currency);
    if (currencyCode) url.searchParams.set('currency', currencyCode.toUpperCase());
    return url.toString();
}

export function buildRevenueCatRevenueChartEndpoint(input: {
    baseUrl: string;
    revenueCatProjectId: string;
    startDate: string;
    endDate: string;
    currency?: string | null;
}): string {
    const projectId = nullableTrim(input.revenueCatProjectId);
    if (!projectId) {
        throw new Error('RevenueCat project ID is required for revenue sync');
    }

    const url = buildRevenueCatApiUrl(
        input.baseUrl,
        `/projects/${encodeURIComponent(projectId)}/charts/revenue`,
    );
    url.searchParams.set('realtime', 'true');
    url.searchParams.set('resolution', '0');
    url.searchParams.set('start_date', input.startDate);
    url.searchParams.set('end_date', input.endDate);
    const currencyCode = nullableTrim(input.currency);
    if (currencyCode) url.searchParams.set('currency', currencyCode.toUpperCase());
    return url.toString();
}

function parseRevenueCatDateKey(value: unknown): string | null {
    if (typeof value === 'string') {
        const text = value.trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
        const numeric = Number(text);
        if (Number.isFinite(numeric)) return parseRevenueCatDateKey(numeric);
        const parsed = new Date(text);
        return Number.isNaN(parsed.getTime()) ? null : toUtcDateKey(parsed);
    }

    if (typeof value === 'number' && Number.isFinite(value)) {
        const millis = value > 10_000_000_000 ? value : value * 1000;
        const parsed = new Date(millis);
        return Number.isNaN(parsed.getTime()) ? null : toUtcDateKey(parsed);
    }

    return null;
}

function addDaysToDateKey(dateKey: string, days: number): string {
    const date = new Date(`${dateKey}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return toUtcDateKey(date);
}

function measureName(value: unknown): string {
    const record = asRecord(value);
    const raw = record
        ? record.id ?? record.name ?? record.display_name ?? record.key ?? record.label
        : value;
    return typeof raw === 'string' ? raw.toLowerCase() : '';
}

function findRevenueCatMeasureValue(
    values: unknown[],
    measures: string[],
    patterns: RegExp[],
    fallbackIndex: number,
): unknown {
    const measureIndex = measures.findIndex((name) => patterns.some((pattern) => pattern.test(name)));
    if (measureIndex >= 0) {
        const valueIndex = measures.length === values.length - 1 ? measureIndex + 1 : measureIndex;
        return values[valueIndex];
    }
    return values[fallbackIndex];
}

function findRevenueCatMeasureIndex(
    measures: string[],
    patterns: RegExp[],
    fallbackIndex: number,
): number {
    const measureIndex = measures.findIndex((name) => patterns.some((pattern) => pattern.test(name)));
    return measureIndex >= 0 ? measureIndex : fallbackIndex;
}

function revenueCatMeasureIndex(value: unknown): number | null {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
    return null;
}

function firstRecordValue(record: Record<string, unknown>, keys: string[]): unknown {
    for (const key of keys) {
        if (record[key] !== undefined && record[key] !== null) return record[key];
    }
    return undefined;
}

export function parseRevenueCatRevenueChartRows(payload: unknown): GenericRevenueTransaction[] {
    const record = asRecord(payload) ?? {};
    const chartCurrency = normalizeCurrency(
        record.yaxis_currency ?? record.currency ?? record.currency_code,
        'usd',
    );
    const values = Array.isArray(record.values) ? record.values : [];
    const measures = Array.isArray(record.measures) ? record.measures.map(measureName) : [];
    const revenueMeasureIndex = findRevenueCatMeasureIndex(
        measures,
        [/gross/, /revenue/, /proceeds/, /value/, /amount/],
        0,
    );
    const transactionMeasureIndex = findRevenueCatMeasureIndex(
        measures,
        [/transaction/, /purchase/, /count/],
        1,
    );
    const measureRowsByDate = new Map<string, {
        dateKey: string;
        amountValue?: unknown;
        transactionCountValue?: unknown;
        currency: string;
    }>();

    const rows = values.flatMap((point) => {
        const pointRecord = !Array.isArray(point) ? asRecord(point) : null;
        const measureIndex = pointRecord ? revenueCatMeasureIndex(pointRecord.measure) : null;
        const measureDateKey = pointRecord
            ? parseRevenueCatDateKey(firstRecordValue(pointRecord, [
                'date',
                'start_date',
                'end_date',
                'timestamp',
                'time',
                'cohort',
                'x',
            ]))
            : null;
        if (
            pointRecord
            && measureIndex !== null
            && measureDateKey
            && pointRecord.value !== undefined
            && (measureIndex === revenueMeasureIndex || measureIndex === transactionMeasureIndex)
        ) {
            const currency = normalizeCurrency(pointRecord.currency ?? pointRecord.currency_code, chartCurrency);
            const aggregate = measureRowsByDate.get(`${measureDateKey}:${currency}`) ?? {
                dateKey: measureDateKey,
                currency,
            };
            if (measureIndex === revenueMeasureIndex) {
                aggregate.amountValue = pointRecord.value;
            } else {
                aggregate.transactionCountValue = pointRecord.value;
            }
            measureRowsByDate.set(`${measureDateKey}:${currency}`, aggregate);
            return [];
        }

        let dateKey: string | null = null;
        let amountCents: number | null = null;
        let transactionCount = 0;
        let currency = chartCurrency;

        if (Array.isArray(point)) {
            dateKey = parseRevenueCatDateKey(point[0]);
            const amountValue = findRevenueCatMeasureValue(
                point,
                measures,
                [/gross/, /revenue/, /proceeds/, /value/, /amount/],
                1,
            );
            amountCents = minorFromMajorAmount(amountValue);
            transactionCount = positiveInt(findRevenueCatMeasureValue(
                point,
                measures,
                [/transaction/, /purchase/, /count/],
                2,
            ));
        } else {
            const pointRecord = asRecord(point);
            if (!pointRecord) return [];
            dateKey = parseRevenueCatDateKey(firstRecordValue(pointRecord, [
                'date',
                'start_date',
                'end_date',
                'timestamp',
                'time',
                'cohort',
                'x',
            ]));
            amountCents = minorFromMajorAmount(firstRecordValue(pointRecord, [
                'gross_revenue',
                'revenue',
                'proceeds',
                'amount',
                'value',
                'y',
            ]));
            transactionCount = positiveInt(firstRecordValue(pointRecord, [
                'transaction_count',
                'transactions',
                'purchase_count',
                'purchases',
                'count',
            ]));
            currency = normalizeCurrency(pointRecord.currency ?? pointRecord.currency_code, chartCurrency);
        }

        if (!dateKey || amountCents === null || amountCents === 0) return [];
        const effectiveTransactionCount = transactionCount || 1;
        const occurredAt = new Date(`${dateKey}T00:00:00Z`);
        const reportingCategory = amountCents < 0 ? 'refund' : 'revenue';
        return [{
            externalTransactionId: `revenuecat:${dateKey}:${currency}`,
            occurredAt,
            amountCents,
            feeCents: 0,
            netCents: amountCents,
            grossAmountCents: amountCents > 0 ? amountCents : 0,
            refundAmountCents: amountCents < 0 ? Math.abs(amountCents) : 0,
            currency,
            type: reportingCategory,
            reportingCategory,
            metadata: {
                source: 'revenuecat_revenue_chart',
                chart: 'revenue',
                transactionCount: effectiveTransactionCount,
            },
        } satisfies GenericRevenueTransaction];
    });

    for (const aggregate of measureRowsByDate.values()) {
        const amountCents = minorFromMajorAmount(aggregate.amountValue);
        if (amountCents === null || amountCents === 0) continue;
        const effectiveTransactionCount = positiveInt(aggregate.transactionCountValue) || 1;
        const occurredAt = new Date(`${aggregate.dateKey}T00:00:00Z`);
        const reportingCategory = amountCents < 0 ? 'refund' : 'revenue';
        rows.push({
            externalTransactionId: `revenuecat:${aggregate.dateKey}:${aggregate.currency}`,
            occurredAt,
            amountCents,
            feeCents: 0,
            netCents: amountCents,
            grossAmountCents: amountCents > 0 ? amountCents : 0,
            refundAmountCents: amountCents < 0 ? Math.abs(amountCents) : 0,
            currency: aggregate.currency,
            type: reportingCategory,
            reportingCategory,
            metadata: {
                source: 'revenuecat_revenue_chart',
                chart: 'revenue',
                transactionCount: effectiveTransactionCount,
            },
        });
    }

    return rows;
}

async function assertRevenueCatApiResponseOk(response: Response, fallback: string): Promise<void> {
    if (response.status === 401) {
        throw new Error('RevenueCat API key is invalid or revoked');
    }
    if (response.status === 403) {
        const detail = await revenueCatResponseErrorMessage(response, 'RevenueCat API access denied');
        if (/does not belong to the project/i.test(detail)) {
            throw new Error(detail);
        }
        throw new Error(`${detail}. Ensure the key has charts_metrics:overview:read and charts_metrics:charts:read permissions`);
    }
    if (response.status === 404) {
        throw new Error('RevenueCat project not found for this API key');
    }
    if (!response.ok) {
        throw new Error(await revenueCatResponseErrorMessage(
            response,
            fallback,
        ));
    }
}

async function validateRevenueCatApiAccess(apiKey: string, revenueCatProjectId: string): Promise<void> {
    const headers = {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
    };
    const overviewResponse = await fetch(buildRevenueCatOverviewEndpoint(
        config.REVENUECAT_API_BASE_URL,
        revenueCatProjectId,
    ), {
        method: 'GET',
        headers,
    });
    await assertRevenueCatApiResponseOk(
        overviewResponse,
        `RevenueCat overview access check failed (${overviewResponse.status})`,
    );

    const today = toUtcDateKey(new Date());
    const chartResponse = await fetch(buildRevenueCatRevenueChartEndpoint({
        baseUrl: config.REVENUECAT_API_BASE_URL,
        revenueCatProjectId,
        startDate: today,
        endDate: today,
    }), {
        method: 'GET',
        headers,
    });
    await assertRevenueCatApiResponseOk(
        chartResponse,
        `RevenueCat revenue chart access check failed (${chartResponse.status})`,
    );
}

function normalizeRevenueDateKey(value: unknown): string {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        throw new Error('Revenue date must be YYYY-MM-DD');
    }
    const parsed = new Date(`${value}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime()) || toUtcDateKey(parsed) !== value) {
        throw new Error('Revenue date is invalid');
    }
    return value;
}

function manualOccurredAt(dateKey: string): Date {
    return new Date(`${dateKey}T12:00:00Z`);
}

function normalizeManualAmountCents(value: unknown): number {
    const numeric = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(numeric) || !Number.isInteger(numeric)) {
        throw new Error('Manual revenue amount must be an integer number of cents');
    }
    if (Math.abs(numeric) > 2_000_000_000) {
        throw new Error('Manual revenue amount is too large');
    }
    return numeric;
}

function normalizeManualEntryKind(value: unknown): RevenueManualEntryKind {
    return value === 'adjustment' ? 'adjustment' : 'starting_balance';
}

// Starting balances count as revenue transactions; adjustments correct the
// day's gross/net (negative removes money) without touching transaction or
// refund counts.
function manualEntryAccounting(kind: RevenueManualEntryKind, amountCents: number): {
    grossAmountCents: number;
    refundAmountCents: number;
    reportingCategory: string;
} {
    if (kind === 'adjustment') {
        return { grossAmountCents: amountCents, refundAmountCents: 0, reportingCategory: 'adjustment' };
    }
    return {
        grossAmountCents: amountCents > 0 ? amountCents : 0,
        refundAmountCents: amountCents < 0 ? Math.abs(amountCents) : 0,
        reportingCategory: amountCents < 0 ? 'refund' : 'revenue',
    };
}

function manualRevenueMetadata(input: {
    existing?: Record<string, unknown> | null;
    kind: RevenueManualEntryKind;
    note?: string | null;
    transactionCount: number;
    userId: string;
}): Record<string, unknown> {
    return {
        ...(input.existing ?? {}),
        source: MANUAL_REVENUE_SOURCE,
        kind: input.kind,
        eventName: input.kind === 'adjustment' ? 'manual_revenue_adjustment' : 'manual_historical_revenue',
        note: nullableTrim(input.note),
        transactionCount: Math.max(1, input.transactionCount),
        updatedByUserId: input.userId,
        createdByUserId: input.existing?.createdByUserId ?? input.userId,
    };
}

async function getManualRevenueEntries(
    projectId: string,
    provider: RevenueProvider | null,
    selectedCurrency: string | null,
): Promise<RevenueManualEntry[]> {
    // Book entries are shown regardless of the chart range so a baseline dated
    // before the selected window can still be found and edited.
    const conditions = [
        eq(revenueProviderTransactions.projectId, projectId),
        eq(revenueProviderTransactions.provider, provider ?? 'custom_events'),
        sql`${revenueProviderTransactions.metadata}->>'source' = ${MANUAL_REVENUE_SOURCE}`,
    ];
    if (selectedCurrency) conditions.push(eq(revenueProviderTransactions.currency, selectedCurrency));

    const rows = await dbRead
        .select({
            id: revenueProviderTransactions.id,
            occurredAt: revenueProviderTransactions.occurredAt,
            currency: revenueProviderTransactions.currency,
            netCents: revenueProviderTransactions.netCents,
            metadata: revenueProviderTransactions.metadata,
            importedAt: revenueProviderTransactions.importedAt,
            updatedAt: revenueProviderTransactions.updatedAt,
        })
        .from(revenueProviderTransactions)
        .where(and(...conditions))
        .orderBy(desc(revenueProviderTransactions.occurredAt), desc(revenueProviderTransactions.updatedAt))
        .limit(200);

    const entries = rows.map((row) => {
        const metadata = asRecord(row.metadata) ?? {};
        return {
            id: row.id,
            kind: normalizeManualEntryKind(metadata.kind),
            date: toUtcDateKey(row.occurredAt),
            currency: row.currency,
            amountCents: row.netCents,
            transactionCount: positiveInt(metadata.transactionCount) || 1,
            note: nullableTrim(metadata.note),
            createdAt: row.importedAt.toISOString(),
            updatedAt: row.updatedAt.toISOString(),
        };
    });
    // Starting balance first, so existing clients reading manualEntries[0] keep working.
    return [
        ...entries.filter((entry) => entry.kind === 'starting_balance'),
        ...entries.filter((entry) => entry.kind === 'adjustment'),
    ];
}

async function getRevenueExclusionSummary(
    projectId: string,
    provider: RevenueProvider | null,
    selectedCurrency: string | null,
): Promise<RevenueExclusionSummary> {
    if (!provider) return { count: 0, netAmountCents: 0 };
    const conditions = [
        eq(revenueTransactionExclusions.projectId, projectId),
        eq(revenueTransactionExclusions.provider, provider),
    ];
    if (selectedCurrency) conditions.push(eq(revenueTransactionExclusions.currency, selectedCurrency));
    const [row] = await dbRead
        .select({
            count: sql<number>`COUNT(*)::int`,
            netAmountCents: sql<number>`COALESCE(SUM(${revenueTransactionExclusions.amountCents}), 0)`,
        })
        .from(revenueTransactionExclusions)
        .where(and(...conditions));
    return {
        count: numberFromDb(row?.count),
        netAmountCents: numberFromDb(row?.netAmountCents),
    };
}

async function getExcludedTransactionIds(projectId: string, provider: RevenueProvider): Promise<Set<string>> {
    const rows = await dbRead
        .select({ externalTransactionId: revenueTransactionExclusions.externalTransactionId })
        .from(revenueTransactionExclusions)
        .where(and(
            eq(revenueTransactionExclusions.projectId, projectId),
            eq(revenueTransactionExclusions.provider, provider),
        ));
    return new Set(rows.map((row) => row.externalTransactionId));
}

async function getCustomEventSyncPreview(
    projectId: string,
    config: CustomRevenueEventConfig | null,
): Promise<RevenueSyncPreview | null> {
    const normalizedConfig = normalizeCustomEventConfig(config);
    if (!normalizedConfig) return null;

    const eventNames = [
        normalizedConfig.revenueEventName,
        normalizedConfig.refundEventName,
        normalizedConfig.subscriberEventName,
        normalizedConfig.trialStartedEventName,
        normalizedConfig.subscriptionStartedEventName,
        normalizedConfig.cancellationEventName,
        normalizedConfig.conversionEventName,
    ]
        .filter((value): value is string => Boolean(value))
        .map((value) => value.toLowerCase());
    if (eventNames.length === 0) return null;

    // The scan covers every session in the project, so page loads share a cached
    // result for a while. Config changes drop it.
    const cacheKey = customEventSyncPreviewCacheKey(projectId);
    const configFingerprint = JSON.stringify([eventNames, normalizedConfig.revenueAmountProperty, normalizedConfig.amountUnit]);
    try {
        const cached = await getRedis().get(cacheKey);
        if (cached) {
            const parsed = JSON.parse(cached) as { config: string; preview: RevenueSyncPreview };
            if (parsed.config === configFingerprint) return parsed.preview;
        }
    } catch (err) {
        logger.debug({ err, projectId }, 'Revenue sync preview cache read failed');
    }

    const eventNameArraySql = sql`ARRAY[${sql.join(eventNames.map((eventName) => sql`${eventName}`), sql`, `)}]::text[]`;
    const amountMultiplier = normalizedConfig.amountUnit === 'minor' ? 1 : 100;
    const previewQuery = await dbRead.execute(sql`
        WITH event_rows AS (
          SELECT
            s.id AS session_id,
            lower(COALESCE(NULLIF(event->>'name', ''), NULLIF(event->>'type', ''))) AS event_name,
            event,
            CASE
              WHEN jsonb_typeof(event->'properties') = 'object' THEN event->'properties'
              WHEN jsonb_typeof(event->'properties') = 'string' THEN (event->>'properties')::jsonb
              WHEN jsonb_typeof(event->'payload') = 'object' THEN event->'payload'
              WHEN jsonb_typeof(event->'payload') = 'string' THEN (event->>'payload')::jsonb
              ELSE '{}'::jsonb
            END AS props
          FROM ${sessions} s
          CROSS JOIN LATERAL jsonb_array_elements(s.events) AS events(event)
          WHERE s.project_id = ${projectId}
        ),
        matched AS (
          SELECT
            session_id,
            event_name,
            event,
            props,
            CASE
              WHEN COALESCE(NULLIF(props->>${normalizedConfig.revenueAmountProperty}, ''), NULLIF(event->>${normalizedConfig.revenueAmountProperty}, ''), '0') ~ '^-?[0-9]+(\\.[0-9]+)?$'
              THEN (COALESCE(NULLIF(props->>${normalizedConfig.revenueAmountProperty}, ''), NULLIF(event->>${normalizedConfig.revenueAmountProperty}, ''), '0')::numeric * ${amountMultiplier})::int
              ELSE 0
            END AS amount_cents
          FROM event_rows
          WHERE event_name = ANY(${eventNameArraySql})
        )
        SELECT
          (SELECT COUNT(*)::int FROM ${sessions} WHERE ${sessions.projectId} = ${projectId}) AS scanned_session_count,
          COUNT(DISTINCT session_id)::int AS matched_session_count,
          COUNT(*)::int AS matched_event_count,
          COUNT(*) FILTER (
            WHERE event_name = ${normalizedConfig.revenueEventName.toLowerCase()}
              AND amount_cents > 0
          )::int AS revenue_event_count
        FROM matched
    `);
    const rows = Array.isArray(previewQuery)
        ? previewQuery as Array<{
            scanned_session_count: string | number;
            matched_session_count: string | number;
            matched_event_count: string | number;
            revenue_event_count: string | number;
        }>
        : (((previewQuery as unknown) as { rows?: Array<{
            scanned_session_count: string | number;
            matched_session_count: string | number;
            matched_event_count: string | number;
            revenue_event_count: string | number;
        }> }).rows ?? []);
    const row = rows[0];

    const preview: RevenueSyncPreview = {
        provider: 'custom_events',
        scannedSessionCount: numberFromDb(row?.scanned_session_count),
        matchedSessionCount: numberFromDb(row?.matched_session_count),
        matchedEventCount: numberFromDb(row?.matched_event_count),
        revenueEventCount: numberFromDb(row?.revenue_event_count),
    };
    try {
        await getRedis().set(cacheKey, JSON.stringify({ config: configFingerprint, preview }), 'EX', CUSTOM_EVENT_SYNC_PREVIEW_TTL_SECONDS);
    } catch (err) {
        logger.debug({ err, projectId }, 'Revenue sync preview cache write failed');
    }
    return preview;
}

function customEventSyncPreviewCacheKey(projectId: string): string {
    return `revenue:sync-preview:${projectId}`;
}

async function forgetCustomEventSyncPreview(projectId: string): Promise<void> {
    try {
        await getRedis().del(customEventSyncPreviewCacheKey(projectId));
    } catch (err) {
        logger.debug({ err, projectId }, 'Revenue sync preview cache delete failed');
    }
}

async function acquireCustomEventImportLock(projectId: string, waitMs: number): Promise<RedisLease | null> {
    const deadline = Date.now() + waitMs;
    for (;;) {
        const lease = await acquireRedisLease(getRedis(), customEventImportLockKey(projectId), CUSTOM_EVENT_IMPORT_LOCK_TTL_MS);
        if (lease || Date.now() >= deadline) return lease;
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
}

async function releaseCustomEventImportLock(lease: RedisLease | null): Promise<void> {
    if (!lease) return;
    await releaseRedisLease(getRedis(), lease).catch((err) => {
        logger.debug({ err, key: lease.key }, 'Custom-event import lock release failed');
    });
}

// Use the start of the previous successful scan. A transaction can commit
// while the scan is still running, so using its finish would skip changes.
// Leave one tick of overlap and never shorten the normal 15-minute lookback.
function scheduledChangeStart(startMs: number, prior: string | null | undefined): Date {
    const normal = startMs - RECENT_CHANGE_OVERLAP_MS;
    const previousMs = Number(prior);
    if (!prior || !/^\d{13}$/.test(prior) || previousMs >= startMs) {
        return new Date(normal);
    }
    return new Date(Math.max(startMs - REFRESH_IMPORT_WINDOW_MS, Math.min(normal, previousMs - RECENT_SWEEP_MS)));
}

type PendingRevenueScan = {
    kind: 'reconcile';
    projectId: string;
    connectionId: string;
    configFingerprint: string;
    startedAtMs: number;
    changedSince: Date;
    canCheckpoint: boolean;
};

type RecentRevenueImport =
    | { kind: 'viewer'; projectId: string }
    | { kind: 'scheduled'; projectId: string; pending?: PendingRevenueScan[] }
    | PendingRevenueScan;

/** Refresh on demand or for a single background project under one lease. */
export function refreshRecentCustomEventRevenue(projectId: string, background = false): Promise<boolean> {
    return runRecentRevenueImport({ projectId, kind: background ? 'scheduled' : 'viewer' });
}

async function runRecentRevenueImport(request: RecentRevenueImport): Promise<boolean> {
    const { projectId } = request;
    const background = request.kind !== 'viewer';
    let lease: RedisLease | null = null;
    try {
        if (runningProviderSyncs.has(providerSyncKey(projectId, 'custom_events'))) return false;
        // The second pass is part of the original tick. It needs a fresh lease,
        // but taking the throttle a second time would suppress reconciliation.
        if (request.kind !== 'reconcile') {
            const claimed = await getRedis().set(
                background ? `revenue:scheduled-recent:${projectId}` : `revenue:refresh-import:${projectId}`,
                '1',
                'EX',
                REVENUE_REFRESH_INTERVAL_SECONDS,
                'NX',
            );
            if (claimed !== 'OK') return false;
        }
        lease = await acquireCustomEventImportLock(projectId, 0);
        if (!lease) return false;
        const renewal = startRedisLeaseRenewal(getRedis(), lease);
        try {
            const connection = await getProviderConnection(projectId, 'custom_events');
            if (!connection || (connection.status !== 'connected' && (background || connection.status !== 'error'))) return false;
            const config = normalizeCustomEventConfig(connection.customEventConfig);
            if (!config) return false;
            const fingerprint = JSON.stringify(config);
            const startedAtMs = request.kind === 'reconcile' ? request.startedAtMs : Date.now();
            const since = new Date(startedAtMs - REFRESH_IMPORT_WINDOW_MS);
            const checkpoint = `revenue:last-reconciled-start:${projectId}:${connection.id}`;
            const previousStart = request.kind === 'scheduled'
                ? await getRedis().get(checkpoint).catch(() => undefined) : undefined;
            const canCheckpoint = request.kind === 'reconcile' ? request.canCheckpoint : previousStart !== undefined;
            const changedSince = request.kind === 'reconcile' ? request.changedSince
                : background ? scheduledChangeStart(startedAtMs, previousStart) : undefined;

            if (request.kind === 'reconcile') {
                // The lease was released while other projects ran. Check the
                // primary so a provider switch or edit cannot reuse stale rules.
                if (connection.id !== request.connectionId || fingerprint !== request.configFingerprint
                    || await getActiveProvider(projectId, db) !== 'custom_events') return false;
            } else {
                renewal.signal.throwIfAborted();
                await rebuildCustomEventRevenueTransactions(connection, config, since, { indexed: true, changedSince });
                renewal.signal.throwIfAborted();
            }

            const scope = background ? 'changes' : 'viewer';
            const key = `revenue:wide-refresh:${scope}:${projectId}`;
            const previous = await getRedis().get(key).catch(() => null);
            renewal.signal.throwIfAborted();
            if (previous === fingerprint) return true;
            if (request.kind === 'scheduled' && request.pending && changedSince) {
                // Freeze both lower bounds before releasing this lease. A slow
                // intervening project must not age a mixed-case purchase out.
                request.pending.push({
                    kind: 'reconcile', projectId, connectionId: connection.id,
                    configFingerprint: fingerprint, startedAtMs, changedSince, canCheckpoint,
                });
                return true;
            }

            // The JSON index can cover longer delays cheaply. Cap the
            // case-insensitive fallback at two normal windows under load.
            const wideChanges = changedSince
                ? new Date(Math.max(changedSince.getTime(), startedAtMs - 2 * RECENT_CHANGE_OVERLAP_MS))
                : undefined;
            const start = Date.now();
            await rebuildCustomEventRevenueTransactions(connection, config, since, { changedSince: wideChanges });
            renewal.signal.throwIfAborted();
            const slow = Date.now() - start >= 30_000;
            if (canCheckpoint) {
                // Both passes committed under their leases. A failed read, a
                // cooldown, a skipped project or a viewer refresh cannot advance this.
                await getRedis().set(checkpoint, String(startedAtMs), 'PX', REFRESH_IMPORT_WINDOW_MS).catch(() => null);
            }
            if (slow) {
                await getRedis().set(key, fingerprint, 'EX', 240).catch(() => null);
            }
            return true;
        } finally {
            renewal.stop();
        }
    } catch (err) {
        logger.warn({ err, projectId }, 'Recent custom-event revenue import failed');
        return false;
    } finally {
        await releaseCustomEventImportLock(lease);
    }
}

/** The `currency` query value that asks for every currency converted into one USD total. */
export const USD_TOTAL_CURRENCY = 'all';

type RatesByDate = Map<string, UsdRates>;

/** Converts at the rates of `date`; records the currency when they do not cover it. */
function usdCentsOn(date: string, cents: number, currency: string, rates: RatesByDate, unconverted?: Set<string>): number {
    if (currency === 'usd' || cents === 0) return cents;
    const dayRates = rates.get(date);
    const usd = dayRates ? toUsdCents(cents, currency, dayRates) : null;
    if (usd === null) unconverted?.add(currency);
    return usd ?? 0;
}

export function mergeDailyRowsAsUsd(
    perCurrency: Array<{ currency: string; daily: RevenueDailyRow[] }>,
    rates: RatesByDate,
    unconverted?: Set<string>,
): RevenueDailyRow[] {
    const byDate = new Map<string, RevenueDailyRow>();
    for (const { currency, daily } of perCurrency) {
        for (const row of daily) {
            const usd = (cents: number) => usdCentsOn(row.date, cents, currency, rates, unconverted);
            const merged = byDate.get(row.date) ?? {
                date: row.date,
                currency: 'usd',
                grossAmountCents: 0,
                refundAmountCents: 0,
                feeAmountCents: 0,
                netAmountCents: 0,
                transactionCount: 0,
                refundCount: 0,
                subscriberCount: 0,
                trialCount: 0,
                subscriptionStartCount: 0,
                cancellationCount: 0,
                conversionCount: 0,
                customEventCounts: {},
            };
            merged.grossAmountCents += usd(row.grossAmountCents);
            merged.refundAmountCents += usd(row.refundAmountCents);
            merged.feeAmountCents += usd(row.feeAmountCents);
            merged.netAmountCents += usd(row.netAmountCents);
            merged.transactionCount += row.transactionCount;
            merged.refundCount += row.refundCount;
            merged.subscriberCount += row.subscriberCount;
            merged.trialCount += row.trialCount;
            merged.subscriptionStartCount += row.subscriptionStartCount;
            merged.cancellationCount += row.cancellationCount;
            merged.conversionCount += row.conversionCount;
            for (const [name, count] of Object.entries(row.customEventCounts)) {
                merged.customEventCounts[name] = (merged.customEventCounts[name] ?? 0) + count;
            }
            byDate.set(row.date, merged);
        }
    }
    return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

type DatedAmount = { currency: string; date: string; netAmountCents: number; count: number };

/** Excluded revenue per currency and day; an exclusion converts at the rate of the day it occurred. */
async function getExclusionsByCurrencyAndDate(
    projectId: string,
    provider: RevenueProvider | null,
    currencies: string[],
): Promise<DatedAmount[]> {
    if (!provider || currencies.length === 0) return [];
    const rows = await dbRead
        .select({
            currency: revenueTransactionExclusions.currency,
            date: sql<string>`(${revenueTransactionExclusions.occurredAt})::date::text`,
            count: sql<number>`COUNT(*)::int`,
            netAmountCents: sql<number>`COALESCE(SUM(${revenueTransactionExclusions.amountCents}), 0)`,
        })
        .from(revenueTransactionExclusions)
        .where(and(
            eq(revenueTransactionExclusions.projectId, projectId),
            eq(revenueTransactionExclusions.provider, provider),
            inArray(revenueTransactionExclusions.currency, currencies),
        ))
        .groupBy(revenueTransactionExclusions.currency, sql`2`);
    return rows.map((row) => ({
        currency: row.currency,
        date: row.date,
        count: numberFromDb(row.count),
        netAmountCents: numberFromDb(row.netAmountCents),
    }));
}

/** Everything a USD total needs converted, by currency and day. */
async function getUsdTotalInputs(
    projectId: string,
    provider: RevenueProvider | null,
    currencies: string[],
    bounds: ReturnType<typeof buildRevenueDateBounds>,
) {
    const [dailyRows, previousRows, exclusions] = await Promise.all([
        getDailyRows(projectId, provider, currencies, bounds.currentStartKey),
        getPreviousGrossByDate(projectId, provider, currencies, bounds.previousStartKey, bounds.previousEndKey),
        getExclusionsByCurrencyAndDate(projectId, provider, currencies),
    ]);
    const perCurrency = new Map(currencies.map((currency) => [currency, {
        currency,
        daily: [] as RevenueDailyRow[],
        previous: previousRows ? [] as Array<{ date: string; grossAmountCents: number }> : null,
    }]));
    const dates = new Set(exclusions.filter((row) => row.currency !== 'usd' && row.netAmountCents !== 0).map((row) => row.date));
    for (const row of dailyRows) {
        perCurrency.get(row.currency)?.daily.push(row);
        if (row.currency !== 'usd' && (row.grossAmountCents || row.refundAmountCents || row.feeAmountCents || row.netAmountCents)) {
            dates.add(row.date);
        }
    }
    for (const row of previousRows ?? []) {
        perCurrency.get(row.currency)?.previous?.push(row);
        if (row.currency !== 'usd' && row.grossAmountCents !== 0) dates.add(row.date);
    }
    return { perCurrency: [...perCurrency.values()], exclusions, dates };
}

type RevenueOverviewOptions = {
    timeRange?: string;
    currency?: string | null;
    canManage: boolean;
    checkPendingOnly?: boolean;
};

const loadRevenueOnce = createSingleFlight<RevenueOverview>();

export function getRevenueOverview(projectId: string, options: RevenueOverviewOptions): Promise<RevenueOverview> {
    // Permissions affect the response and polling must never schedule an import.
    const key = JSON.stringify([projectId, options.timeRange, options.currency, options.canManage, !!options.checkPendingOnly]);
    return loadRevenueOnce(key, () => loadRevenueOverview(projectId, options));
}

async function loadRevenueOverview(
    projectId: string,
    options: RevenueOverviewOptions,
): Promise<RevenueOverview> {
    const [{ providers, customEventConfig }, activeProvider] = await Promise.all([
        getOverviewProviderState(projectId),
        getActiveProvider(projectId),
    ]);
    const activeStatus = activeProvider
        ? providers.find((provider) => provider.provider === activeProvider) ?? defaultProviderStatus(activeProvider)
        : defaultProviderStatus('custom_events');

    const importPending = activeProvider === 'custom_events' && customEventConfig
        && (activeStatus.status === 'connected' || activeStatus.status === 'error')
        ? getRecentRevenueRefreshPending(projectId, !options.checkPendingOnly)
        : Promise.resolve(false);

    const bounds = buildRevenueDateBounds(options.timeRange);
    const currencies = await getCurrencySummaries(projectId, activeProvider, bounds.currentStartKey);
    const requestedCurrency = options.currency?.trim().toLowerCase() || null;
    const wantsUsdTotal = requestedCurrency === USD_TOTAL_CURRENCY;
    const configuredCurrency = activeProvider === 'custom_events' ? customEventConfig?.defaultCurrency ?? null : null;
    const nativeCurrency = [wantsUsdTotal ? null : requestedCurrency, configuredCurrency]
        .find((candidate) => candidate && currencies.some((row) => row.currency === candidate
            && (candidate === requestedCurrency || row.transactionCount > 0)))
        ?? currencies[0]?.currency
        ?? null;
    // A USD total converts each day's revenue at that day's rates, so past revenue
    // keeps its value. A project that only ever sold in USD needs no rates; without
    // rates the native view is shown.
    const onlyUsd = currencies.every((row) => row.currency === 'usd');
    const usdInputs = wantsUsdTotal && !onlyUsd
        ? await getUsdTotalInputs(projectId, activeProvider, currencies.map((row) => row.currency), bounds)
        : null;
    const rates = usdInputs ? await getUsdRatesByDate(usdInputs.dates) : null;
    const selectedCurrency = rates ? 'usd' : nativeCurrency;

    let daily: RevenueDailyRow[];
    let previousGrossAmountCents: number | null;
    let usdConversion: RevenueOverview['usdConversion'] = null;
    let usdExclusionSummary: RevenueExclusionSummary | null = null;
    if (usdInputs && rates) {
        const unconverted = new Set<string>();
        daily = mergeDailyRowsAsUsd(usdInputs.perCurrency, rates, unconverted);
        previousGrossAmountCents = usdInputs.perCurrency.some((row) => row.previous !== null)
            ? usdInputs.perCurrency.reduce((total, { currency, previous }) => total + (previous ?? []).reduce(
                (sum, row) => sum + usdCentsOn(row.date, row.grossAmountCents, currency, rates, unconverted),
                0,
            ), 0)
            : null;
        usdExclusionSummary = usdInputs.exclusions.reduce(
            (acc, row) => ({
                count: acc.count + row.count,
                netAmountCents: acc.netAmountCents + usdCentsOn(row.date, row.netAmountCents, row.currency, rates, unconverted),
            }),
            { count: 0, netAmountCents: 0 },
        );
        usdConversion = {
            ratesAsOf: [...rates.values()].map((day) => day.asOf).sort().pop() ?? null,
            unconvertedCurrencies: [...unconverted],
        };
    } else {
        [daily, previousGrossAmountCents] = await Promise.all([
            getDailyRows(projectId, activeProvider, selectedCurrency ? [selectedCurrency] : [], bounds.currentStartKey),
            getPreviousGrossAmountCents(
                projectId, activeProvider, selectedCurrency, bounds.previousStartKey, bounds.previousEndKey,
            ),
        ]);
    }

    const summary = daily.reduce(
        (acc, row) => {
            acc.grossAmountCents += row.grossAmountCents;
            acc.refundAmountCents += row.refundAmountCents;
            acc.feeAmountCents += row.feeAmountCents;
            acc.netAmountCents += row.netAmountCents;
            acc.transactionCount += row.transactionCount;
            acc.refundCount += row.refundCount;
            acc.subscriberCount += row.subscriberCount;
            acc.trialCount += row.trialCount;
            acc.subscriptionStartCount += row.subscriptionStartCount;
            acc.cancellationCount += row.cancellationCount;
            acc.conversionCount += row.conversionCount;
            return acc;
        },
        {
            grossAmountCents: 0,
            refundAmountCents: 0,
            feeAmountCents: 0,
            netAmountCents: 0,
            transactionCount: 0,
            refundCount: 0,
            subscriberCount: 0,
            trialCount: 0,
            subscriptionStartCount: 0,
            cancellationCount: 0,
            conversionCount: 0,
        },
    );

    // Book entries keep their own currency; the USD view lists them all.
    const [manualEntries, exclusionSummary, refreshPending] = await Promise.all([
        getManualRevenueEntries(projectId, activeProvider, usdConversion ? null : selectedCurrency),
        usdExclusionSummary ?? getRevenueExclusionSummary(projectId, activeProvider, selectedCurrency),
        importPending,
    ]);
    const grossChangePercent = previousGrossAmountCents && previousGrossAmountCents > 0
        ? ((summary.grossAmountCents - previousGrossAmountCents) / previousGrossAmountCents) * 100
        : null;

    return {
        configured: activeProvider ? activeStatus.configured : providers.some((provider) => provider.configured),
        activeProvider,
        importPending: refreshPending,
        providers,
        connection: {
            ...activeStatus,
            canManage: options.canManage,
        },
        customEventConfig,
        syncPreview: null,
        manualEntries,
        exclusionSummary,
        currencies,
        selectedCurrency,
        usdConversion,
        summary: {
            ...summary,
            previousGrossAmountCents,
            grossChangePercent,
        },
        daily,
    };
}

export async function getRevenueEventPreview(projectId: string): Promise<RevenueSyncPreview | null> {
    const connection = await getProviderConnection(projectId, 'custom_events');
    return getCustomEventSyncPreview(projectId, normalizeCustomEventConfig(connection?.customEventConfig));
}

async function getProviderConnection(projectId: string, provider: RevenueProvider) {
    const [connection] = await db
        .select()
        .from(projectRevenueConnections)
        .where(and(
            eq(projectRevenueConnections.projectId, projectId),
            eq(projectRevenueConnections.provider, provider),
        ))
        .limit(1);

    return connection ?? null;
}

async function ensureManualRevenueConnection(projectId: string, userId: string) {
    const project = await getProjectForRevenue(projectId);
    if (!project) throw new Error('Project not found');

    const existing = await getProviderConnection(projectId, 'custom_events');
    if (existing) {
        if (existing.status === 'disconnected') {
            await db
                .update(projectRevenueConnections)
                .set({
                    status: 'connected',
                    externalAccountName: existing.externalAccountName || 'Custom events and historical revenue',
                    lastSyncError: null,
                    updatedAt: new Date(),
                })
                .where(eq(projectRevenueConnections.id, existing.id));
            return {
                ...existing,
                status: 'connected',
                externalAccountName: existing.externalAccountName || 'Custom events and historical revenue',
            };
        }
        return existing;
    }

    const [connection] = await db
        .insert(projectRevenueConnections)
        .values({
            projectId: project.id,
            teamId: project.teamId,
            connectedByUserId: userId,
            provider: 'custom_events',
            externalAccountId: 'manual_historical_revenue',
            externalAccountName: 'Custom events and historical revenue',
            status: 'connected',
            customEventConfig: {},
            connectionConfig: { hasManualHistoricalRevenue: true },
            updatedAt: new Date(),
        })
        .returning();

    return connection;
}

async function writeManualRevenueEntryToClickHouse(params: {
    projectId: string;
    provider: RevenueProvider;
    kind: RevenueManualEntryKind;
    entryId: string;
    externalTransactionId: string;
    occurredAt: Date;
    amountCents: number;
    currency: string;
    metadata: Record<string, unknown>;
    isDeleted?: boolean;
    operationId: string;
}): Promise<void> {
    const accounting = manualEntryAccounting(params.kind, params.amountCents);
    await writeRevenueEventsToClickHouse({
        dedupeKey: `${params.projectId}:${params.provider}:manual:${params.externalTransactionId}:${params.operationId}`,
        rows: [buildClickHouseRevenueEventRow({
            projectId: params.projectId,
            provider: params.provider,
            occurredAt: params.occurredAt,
            externalTransactionId: params.externalTransactionId,
            externalSourceId: params.entryId,
            amountCents: params.amountCents,
            grossAmountCents: accounting.grossAmountCents,
            refundAmountCents: accounting.refundAmountCents,
            feeCents: 0,
            netCents: params.amountCents,
            currency: params.currency,
            type: 'manual_adjustment',
            reportingCategory: params.isDeleted ? 'deleted' : accounting.reportingCategory,
            metadata: params.metadata,
            isDeleted: params.isDeleted,
        })],
    });
}

async function getManualRevenueConnection(projectId: string, provider: RevenueProvider, userId: string) {
    if (provider === 'custom_events') return ensureManualRevenueConnection(projectId, userId);
    const connection = await getProviderConnection(projectId, provider);
    if (!connection) throw new Error(`${PROVIDER_LABELS[provider]} revenue is not connected for this project`);
    return connection;
}

export async function upsertManualRevenueEntry(input: {
    projectId: string;
    userId: string;
    entryId?: string | null;
    kind?: RevenueManualEntryKind | null;
    date: string;
    amountCents: number;
    currency: string;
    transactionCount?: number | null;
    note?: string | null;
}): Promise<RevenueManualEntry> {
    const dateKey = normalizeRevenueDateKey(input.date);
    const occurredAt = manualOccurredAt(dateKey);
    const amountCents = normalizeManualAmountCents(input.amountCents);
    const currency = normalizeCurrency(input.currency, 'usd');
    const transactionCount = Math.max(1, positiveInt(input.transactionCount ?? 1));
    const now = new Date();
    let kind = normalizeManualEntryKind(input.kind);
    let oldDateKey: string | null = null;
    let externalTransactionId = `manual:${randomUUID()}`;
    let existingMetadata: Record<string, unknown> | null = null;
    let targetEntryId = input.entryId ?? null;
    let provider: RevenueProvider = (await getActiveProvider(input.projectId)) ?? 'custom_events';
    let staleManualRows: Array<{
        id: string;
        occurredAt: Date;
        externalTransactionId: string;
        currency: string;
        metadata: Record<string, unknown>;
    }> = [];

    if (targetEntryId) {
        const [existing] = await db
            .select()
            .from(revenueProviderTransactions)
            .where(and(
                eq(revenueProviderTransactions.id, targetEntryId),
                eq(revenueProviderTransactions.projectId, input.projectId),
                sql`${revenueProviderTransactions.metadata}->>'source' = ${MANUAL_REVENUE_SOURCE}`,
            ))
            .limit(1);
        if (!existing || !isRevenueProvider(existing.provider)) throw new Error('Revenue book entry not found');
        provider = existing.provider;
        oldDateKey = toUtcDateKey(existing.occurredAt);
        externalTransactionId = existing.externalTransactionId;
        existingMetadata = asRecord(existing.metadata) ?? {};
        kind = normalizeManualEntryKind(existingMetadata.kind);
    } else if (kind === 'starting_balance') {
        // A project keeps one starting balance; saving a new one replaces it.
        const existingRows = await db
            .select({
                id: revenueProviderTransactions.id,
                occurredAt: revenueProviderTransactions.occurredAt,
                externalTransactionId: revenueProviderTransactions.externalTransactionId,
                currency: revenueProviderTransactions.currency,
                metadata: revenueProviderTransactions.metadata,
                updatedAt: revenueProviderTransactions.updatedAt,
            })
            .from(revenueProviderTransactions)
            .where(and(
                eq(revenueProviderTransactions.projectId, input.projectId),
                eq(revenueProviderTransactions.provider, provider),
                sql`${revenueProviderTransactions.metadata}->>'source' = ${MANUAL_REVENUE_SOURCE}`,
                sql`COALESCE(${revenueProviderTransactions.metadata}->>'kind', 'starting_balance') = 'starting_balance'`,
            ))
            .orderBy(desc(revenueProviderTransactions.updatedAt), desc(revenueProviderTransactions.occurredAt))
            .limit(100);
        const existing = existingRows[0] ?? null;
        if (existing) {
            targetEntryId = existing.id;
            oldDateKey = toUtcDateKey(existing.occurredAt);
            externalTransactionId = existing.externalTransactionId;
            existingMetadata = asRecord(existing.metadata) ?? {};
            staleManualRows = existingRows.slice(1).map((row) => ({
                id: row.id,
                occurredAt: row.occurredAt,
                externalTransactionId: row.externalTransactionId,
                currency: row.currency,
                metadata: asRecord(row.metadata) ?? {},
            }));
        }
    }

    if (kind === 'starting_balance' && amountCents <= 0) {
        throw new Error('Starting revenue must be greater than 0');
    }
    if (kind === 'adjustment' && amountCents === 0) {
        throw new Error('Adjustment amount cannot be 0');
    }

    const connection = await getManualRevenueConnection(input.projectId, provider, input.userId);
    const metadata = manualRevenueMetadata({
        existing: existingMetadata,
        kind,
        note: input.note,
        transactionCount,
        userId: input.userId,
    });
    const accounting = manualEntryAccounting(kind, amountCents);
    const values = {
        connectionId: connection.id,
        projectId: input.projectId,
        provider,
        externalTransactionId,
        externalSourceId: 'manual',
        occurredAt,
        amountCents,
        feeCents: 0,
        netCents: amountCents,
        grossAmountCents: accounting.grossAmountCents,
        refundAmountCents: accounting.refundAmountCents,
        currency,
        type: 'manual_adjustment',
        reportingCategory: accounting.reportingCategory,
        metadata,
        updatedAt: now,
    };

    const [row] = targetEntryId
        ? await db
            .update(revenueProviderTransactions)
            .set(values)
            .where(and(
                eq(revenueProviderTransactions.id, targetEntryId),
                eq(revenueProviderTransactions.projectId, input.projectId),
            ))
            .returning()
        : await db
            .insert(revenueProviderTransactions)
            .values(values)
            .returning();

    const rebuildDateKeys = [dateKey, oldDateKey ?? dateKey];
    if (staleManualRows.length > 0) {
        const staleIds = staleManualRows.map((staleRow) => staleRow.id);
        await db
            .delete(revenueProviderTransactions)
            .where(inArray(revenueProviderTransactions.id, staleIds));
        rebuildDateKeys.push(...staleManualRows.map((staleRow) => toUtcDateKey(staleRow.occurredAt)));
        await Promise.all(staleManualRows.map((staleRow) => writeManualRevenueEntryToClickHouse({
            projectId: input.projectId,
            provider,
            kind: 'starting_balance',
            entryId: staleRow.id,
            externalTransactionId: staleRow.externalTransactionId,
            occurredAt: staleRow.occurredAt,
            amountCents: 0,
            currency: staleRow.currency,
            metadata: {
                ...staleRow.metadata,
                source: MANUAL_REVENUE_SOURCE,
                eventName: 'manual_historical_revenue',
                deleted: true,
                deletedAt: now.toISOString(),
                replacedByEntryId: row.id,
            },
            isDeleted: true,
            operationId: `${now.toISOString()}:${staleRow.id}`,
        })));
    }

    if (!(await getActiveProvider(input.projectId))) {
        await setProjectRevenueActiveProvider(input.projectId, provider, input.userId);
    }
    await rebuildGenericProviderDailyRollups(input.projectId, provider, rebuildDateKeys);
    await writeManualRevenueEntryToClickHouse({
        projectId: input.projectId,
        provider,
        kind,
        entryId: row.id,
        externalTransactionId,
        occurredAt,
        amountCents,
        currency,
        metadata,
        operationId: now.toISOString(),
    });

    return {
        id: row.id,
        kind,
        date: dateKey,
        currency,
        amountCents,
        transactionCount,
        note: nullableTrim(input.note),
        createdAt: row.importedAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
    };
}

export async function deleteManualRevenueEntry(projectId: string, entryId: string): Promise<boolean> {
    const [existing] = await db
        .select({
            id: revenueProviderTransactions.id,
            provider: revenueProviderTransactions.provider,
            occurredAt: revenueProviderTransactions.occurredAt,
            externalTransactionId: revenueProviderTransactions.externalTransactionId,
            currency: revenueProviderTransactions.currency,
            metadata: revenueProviderTransactions.metadata,
        })
        .from(revenueProviderTransactions)
        .where(and(
            eq(revenueProviderTransactions.id, entryId),
            eq(revenueProviderTransactions.projectId, projectId),
            sql`${revenueProviderTransactions.metadata}->>'source' = ${MANUAL_REVENUE_SOURCE}`,
        ))
        .limit(1);

    if (!existing || !isRevenueProvider(existing.provider)) return false;
    const metadata = asRecord(existing.metadata) ?? {};
    const dateKey = toUtcDateKey(existing.occurredAt);
    const deletedAt = new Date();
    await db
        .delete(revenueProviderTransactions)
        .where(eq(revenueProviderTransactions.id, entryId));
    await rebuildGenericProviderDailyRollups(projectId, existing.provider, [dateKey]);
    await writeManualRevenueEntryToClickHouse({
        projectId,
        provider: existing.provider,
        kind: normalizeManualEntryKind(metadata.kind),
        entryId: existing.id,
        externalTransactionId: existing.externalTransactionId,
        occurredAt: existing.occurredAt,
        amountCents: 0,
        currency: existing.currency,
        metadata: {
            ...metadata,
            source: MANUAL_REVENUE_SOURCE,
            deleted: true,
            deletedAt: deletedAt.toISOString(),
        },
        isDeleted: true,
        operationId: deletedAt.toISOString(),
    });
    return true;
}

type RevenueLedgerQueryRow = {
    id: string;
    external_transaction_id: string;
    occurred_at: Date | string;
    currency: string;
    net_cents: string | number;
    reporting_category: string | null;
    type: string;
    metadata: Record<string, unknown> | string | null;
    external_source_id: string | null;
    exclusion_id: string | null;
    exclusion_reason: string | null;
    excluded_at: Date | string | null;
    session_id: string | null;
    session_user_display_id: string | null;
    session_device_id: string | null;
    session_platform: string | null;
    session_device_model: string | null;
    session_os_version: string | null;
    session_app_version: string | null;
    session_geo_country: string | null;
    session_geo_country_code: string | null;
    session_geo_city: string | null;
    session_started_at: Date | string | null;
    session_duration_seconds: number | string | null;
    session_replay_available: boolean | null;
};

function rowsFromExecute<T>(result: unknown): T[] {
    return Array.isArray(result)
        ? result as T[]
        : ((result as { rows?: T[] }).rows ?? []);
}

function toIsoString(value: Date | string): string {
    return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function ledgerEntryLabel(provider: RevenueProvider, category: string, metadata: Record<string, unknown>): string {
    if (provider === 'revenuecat') return category === 'refund' ? 'RevenueCat daily refunds' : 'RevenueCat daily revenue';
    if (provider === 'superwall') return category === 'refund' ? 'Superwall daily refunds' : 'Superwall daily revenue';
    return nullableTrim(metadata.eventName) || (category === 'refund' ? 'Refund' : 'Purchase');
}

/**
 * Money-moving provider rows for the revenue books editor, newest first, with
 * their exclusion state. Manual book entries are listed in the overview instead.
 */
export async function listRevenueLedgerEntries(
    projectId: string,
    options: {
        timeRange?: string;
        currency?: string | null;
        filter?: 'all' | 'excluded';
        offset?: number;
        limit?: number;
    },
): Promise<RevenueLedgerPage> {
    const provider = await getActiveProvider(projectId);
    const currency = options.currency?.trim().toLowerCase() || null;
    // `all` lists every currency, each row in its own currency.
    const allCurrencies = currency === USD_TOTAL_CURRENCY;
    if (!provider || !currency) {
        return { provider, currency, entries: [], totalCount: 0, excludedCount: 0, hasMore: false };
    }
    const limit = Math.min(Math.max(1, Math.floor(options.limit ?? 25)), REVENUE_LEDGER_MAX_PAGE_SIZE);
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const { currentStartKey } = buildRevenueDateBounds(options.timeRange);
    const whereSql = sql`
        t.project_id = ${projectId}
        AND t.provider = ${provider}
        ${allCurrencies ? sql`` : sql`AND t.currency = ${currency}`}
        AND (t.net_cents <> 0 OR t.gross_amount_cents <> 0 OR t.refund_amount_cents <> 0)
        AND COALESCE(t.metadata->>'source', '') <> ${MANUAL_REVENUE_SOURCE}
        ${currentStartKey ? sql`AND t.occurred_at >= ${new Date(`${currentStartKey}T00:00:00Z`)}` : sql``}
    `;
    const joinSql = sql`
        LEFT JOIN revenue_transaction_exclusions x
          ON x.project_id = t.project_id
         AND x.provider = t.provider
         AND x.external_transaction_id = t.external_transaction_id
    `;

    const pageResult = await dbRead.execute(sql`
        SELECT
          t.id,
          t.external_transaction_id,
          t.occurred_at,
          t.currency,
          t.net_cents,
          t.reporting_category,
          t.type,
          t.metadata,
          t.external_source_id,
          x.id AS exclusion_id,
          x.reason AS exclusion_reason,
          x.created_at AS excluded_at,
          s.id AS session_id,
          s.user_display_id AS session_user_display_id,
          s.device_id AS session_device_id,
          s.platform AS session_platform,
          s.device_model AS session_device_model,
          s.os_version AS session_os_version,
          s.app_version AS session_app_version,
          s.geo_country AS session_geo_country,
          s.geo_country_code AS session_geo_country_code,
          s.geo_city AS session_geo_city,
          s.started_at AS session_started_at,
          s.duration_seconds AS session_duration_seconds,
          (s.replay_available AND NOT s.is_replay_expired) AS session_replay_available
        FROM revenue_provider_transactions t
        ${joinSql}
        LEFT JOIN sessions s
          ON s.project_id = t.project_id
         AND s.id = COALESCE(
               NULLIF(t.metadata->>'sessionId', ''),
               CASE WHEN t.provider = 'custom_events' THEN t.external_source_id END
             )
        WHERE ${whereSql}
          ${options.filter === 'excluded' ? sql`AND x.id IS NOT NULL` : sql``}
        ORDER BY t.occurred_at DESC, t.id DESC
        LIMIT ${limit + 1}
        OFFSET ${offset}
    `);
    const countResult = await dbRead.execute(sql`
        SELECT
          COUNT(*)::int AS total_count,
          COUNT(x.id)::int AS excluded_count
        FROM revenue_provider_transactions t
        ${joinSql}
        WHERE ${whereSql}
    `);

    const rows = rowsFromExecute<RevenueLedgerQueryRow>(pageResult);
    const [counts] = rowsFromExecute<{ total_count: number | string; excluded_count: number | string }>(countResult);
    const entries = rows.slice(0, limit).map((row): RevenueLedgerEntry => {
        const metadata = typeof row.metadata === 'string' ? safeJsonRecord(row.metadata) : (row.metadata ?? {});
        const category = row.reporting_category || row.type;
        const occurredAt = toIsoString(row.occurred_at);
        return {
            id: row.id,
            externalTransactionId: row.external_transaction_id,
            occurredAt,
            date: occurredAt.slice(0, 10),
            currency: row.currency,
            amountCents: numberFromDb(row.net_cents),
            category,
            label: ledgerEntryLabel(provider, category, metadata),
            sessionId: nullableTrim(metadata.sessionId) || (provider === 'custom_events' ? nullableTrim(row.external_source_id) : null),
            session: row.session_id
                ? {
                    userId: nullableTrim(row.session_user_display_id),
                    anonymousDisplayName: row.session_device_id ? generateAnonymousName(row.session_device_id) : null,
                    deviceId: row.session_device_id,
                    platform: row.session_platform,
                    deviceModel: row.session_device_model,
                    osVersion: row.session_os_version,
                    appVersion: row.session_app_version,
                    country: row.session_geo_country,
                    countryCode: row.session_geo_country_code,
                    city: row.session_geo_city,
                    startedAt: toIsoString(row.session_started_at ?? row.occurred_at),
                    durationSeconds: row.session_duration_seconds === null ? null : numberFromDb(row.session_duration_seconds),
                    replayAvailable: Boolean(row.session_replay_available),
                }
                : null,
            transactionCount: positiveInt(metadata.transactionCount) || 1,
            exclusion: row.exclusion_id
                ? {
                    id: row.exclusion_id,
                    reason: nullableTrim(row.exclusion_reason),
                    createdAt: toIsoString(row.excluded_at ?? new Date()),
                }
                : null,
        };
    });

    const totalCount = numberFromDb(counts?.total_count);
    const excludedCount = numberFromDb(counts?.excluded_count);
    return {
        provider,
        currency,
        entries,
        totalCount: options.filter === 'excluded' ? excludedCount : totalCount,
        excludedCount,
        hasMore: rows.length > limit,
    };
}

async function writeLedgerTransactionToClickHouse(
    transaction: typeof revenueProviderTransactions.$inferSelect,
    isDeleted: boolean,
    operationId: string,
): Promise<void> {
    await writeRevenueEventsToClickHouse({
        dedupeKey: `${transaction.projectId}:${transaction.provider}:book:${transaction.externalTransactionId}:${operationId}`,
        rows: [buildClickHouseRevenueEventRow({
            projectId: transaction.projectId,
            provider: transaction.provider,
            occurredAt: transaction.occurredAt,
            externalTransactionId: transaction.externalTransactionId,
            externalSourceId: transaction.externalSourceId,
            amountCents: transaction.amountCents,
            grossAmountCents: transaction.grossAmountCents,
            refundAmountCents: transaction.refundAmountCents,
            feeCents: transaction.feeCents,
            netCents: transaction.netCents,
            currency: transaction.currency,
            type: transaction.type,
            reportingCategory: transaction.reportingCategory,
            metadata: asRecord(transaction.metadata),
            isDeleted,
        })],
    });
}

export async function excludeRevenueTransaction(input: {
    projectId: string;
    userId: string;
    transactionId: string;
    reason?: string | null;
}): Promise<{ id: string; externalTransactionId: string; reason: string | null; createdAt: string }> {
    const [transaction] = await db
        .select()
        .from(revenueProviderTransactions)
        .where(and(
            eq(revenueProviderTransactions.id, input.transactionId),
            eq(revenueProviderTransactions.projectId, input.projectId),
            sql`COALESCE(${revenueProviderTransactions.metadata}->>'source', '') <> ${MANUAL_REVENUE_SOURCE}`,
        ))
        .limit(1);
    if (!transaction || !isRevenueProvider(transaction.provider)) throw new Error('Revenue transaction not found');

    const reason = nullableTrim(input.reason)?.slice(0, REVENUE_EXCLUSION_REASON_MAX_LENGTH) ?? null;
    const [exclusion] = await db
        .insert(revenueTransactionExclusions)
        .values({
            projectId: input.projectId,
            provider: transaction.provider,
            externalTransactionId: transaction.externalTransactionId,
            occurredAt: transaction.occurredAt,
            currency: transaction.currency,
            amountCents: transaction.netCents,
            reason,
            excludedByUserId: input.userId,
        })
        .onConflictDoUpdate({
            target: [
                revenueTransactionExclusions.projectId,
                revenueTransactionExclusions.provider,
                revenueTransactionExclusions.externalTransactionId,
            ],
            set: { reason, excludedByUserId: input.userId },
        })
        .returning();

    await rebuildGenericProviderDailyRollups(input.projectId, transaction.provider, [toUtcDateKey(transaction.occurredAt)]);
    await writeLedgerTransactionToClickHouse(transaction, true, `exclude:${exclusion.id}:${Date.now()}`);

    return {
        id: exclusion.id,
        externalTransactionId: exclusion.externalTransactionId,
        reason: exclusion.reason,
        createdAt: exclusion.createdAt.toISOString(),
    };
}

export async function restoreRevenueTransaction(projectId: string, exclusionId: string): Promise<boolean> {
    const [exclusion] = await db
        .delete(revenueTransactionExclusions)
        .where(and(
            eq(revenueTransactionExclusions.id, exclusionId),
            eq(revenueTransactionExclusions.projectId, projectId),
        ))
        .returning();
    if (!exclusion || !isRevenueProvider(exclusion.provider)) return false;

    const [transaction] = await db
        .select()
        .from(revenueProviderTransactions)
        .where(and(
            eq(revenueProviderTransactions.projectId, projectId),
            eq(revenueProviderTransactions.provider, exclusion.provider),
            eq(revenueProviderTransactions.externalTransactionId, exclusion.externalTransactionId),
        ))
        .limit(1);
    const dateKeys = [toUtcDateKey(exclusion.occurredAt)];
    if (transaction) dateKeys.push(toUtcDateKey(transaction.occurredAt));
    await rebuildGenericProviderDailyRollups(projectId, exclusion.provider, dateKeys);
    if (transaction) {
        await writeLedgerTransactionToClickHouse(transaction, false, `restore:${exclusion.id}:${Date.now()}`);
    }
    return true;
}

export async function connectSuperwallRevenue(input: {
    projectId: string;
    userId: string;
    apiKey: string;
}): Promise<{ connectionId: string }> {
    if (!isSuperwallRevenueSourceConfigured()) {
        throw new Error('SUPERWALL_API_KEY_ENCRYPTION_KEY is required for Superwall API key storage');
    }

    const project = await getProjectForRevenue(input.projectId);
    if (!project) throw new Error('Project not found');
    const apiKey = input.apiKey.trim();
    if (apiKey.length < 12) throw new Error('A scoped Superwall API key is required');
    const organizationId = await discoverSuperwallOrganizationId(apiKey);
    await validateSuperwallDataReadAccess(apiKey, organizationId);
    const encryptedApiKey = encrypt(apiKey, 'superwallApiKey');
    const now = new Date();
    const [connection] = await db
        .insert(projectRevenueConnections)
        .values({
            projectId: project.id,
            teamId: project.teamId,
            connectedByUserId: input.userId,
            provider: 'superwall',
            externalAccountId: organizationId,
            externalAccountName: 'Superwall',
            status: 'connected',
            apiKeyEncrypted: encryptedApiKey,
            apiKeyLast4: apiKey.slice(-4),
            connectionConfig: {
                organizationId,
                applicationId: null,
            },
            lastSyncStartedAt: now,
            lastSyncError: null,
            updatedAt: now,
        })
        .onConflictDoUpdate({
            target: [projectRevenueConnections.projectId, projectRevenueConnections.provider],
            set: {
                teamId: project.teamId,
                connectedByUserId: input.userId,
                externalAccountId: organizationId,
                externalAccountName: 'Superwall',
                status: 'connected',
                apiKeyEncrypted: encryptedApiKey,
                apiKeyLast4: apiKey.slice(-4),
                connectionConfig: {
                    organizationId,
                    applicationId: null,
                },
                lastSyncStartedAt: now,
                lastSyncError: null,
                updatedAt: now,
            },
        })
        .returning({ id: projectRevenueConnections.id });

    await setProjectRevenueActiveProvider(input.projectId, 'superwall', input.userId);
    void enqueueGenericRevenueSync(input.projectId, 'superwall', 'initial').catch((err) => {
        logger.error({ err, projectId: input.projectId }, 'Unable to enqueue initial Superwall revenue sync');
    });

    return { connectionId: connection.id };
}

async function syncSuperwallRevenue(projectId: string, mode: RevenueSyncMode): Promise<GenericRevenueProviderSyncResult> {
    if (!isSuperwallRevenueSourceConfigured()) {
        throw new Error('SUPERWALL_API_KEY_ENCRYPTION_KEY is required for Superwall API key storage');
    }

    const connection = await getProviderConnection(projectId, 'superwall');
    if (!connection || connection.status === 'disconnected') {
        throw new Error('Superwall revenue is not connected for this project');
    }
    const apiKey = connection.apiKeyEncrypted ? safeDecrypt(connection.apiKeyEncrypted, 'superwallApiKey') : null;
    if (!apiKey || apiKey === 'disconnected') {
        throw new Error('Superwall API key is unavailable');
    }

    const connectionConfig = asRecord(connection.connectionConfig) || {};
    const hasProviderTransactions = await providerHasRevenueTransactions(projectId, 'superwall');
    const syncWindow = resolveGenericRevenueSyncWindow({
        mode,
        newestSyncedAt: connection.newestSyncedAt,
        hasProviderTransactions,
    });
    const since = syncWindow.startDate;
    let organizationId = nullableTrim(connectionConfig.organizationId);
    if (!organizationId) {
        organizationId = await discoverSuperwallOrganizationId(apiKey);
        await validateSuperwallDataReadAccess(apiKey, organizationId);
        await db
            .update(projectRevenueConnections)
            .set({
                externalAccountId: organizationId,
                connectionConfig: {
                    ...connectionConfig,
                    organizationId,
                    applicationId: nullableTrim(connectionConfig.applicationId),
                },
                lastSyncError: null,
                updatedAt: new Date(),
            })
            .where(eq(projectRevenueConnections.id, connection.id));
    }
    const queryEndpoint = buildSuperwallQueryEndpoint(config.SUPERWALL_API_BASE_URL, organizationId);
    const applicationId = nullableTrim(connectionConfig.applicationId);
    const query = buildSuperwallRevenueQuery(since, applicationId);

    const response = await fetch(queryEndpoint, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'text/plain; charset=utf-8',
            Accept: 'application/json, text/plain',
        },
        body: query,
    });
    if (!response.ok) {
        throw new Error(await superwallResponseErrorMessage(
            response,
            `Superwall revenue query failed (${response.status})`,
        ));
    }

    const body = await response.text();
    const transactions: GenericRevenueTransaction[] = body
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .flatMap((line) => {
            try {
                const row = JSON.parse(line) as Record<string, unknown>;
                const occurredAt = parseIsoDate(row.date);
                const amount = minorFromMajorAmount(row.gross_amount);
                if (!occurredAt || amount === null || amount === 0) return [];
                const currency = normalizeCurrency(row.currency, 'usd');
                const reportingCategory = amount < 0 ? 'refund' : 'revenue';
                return [{
                    externalTransactionId: `superwall:${toUtcDateKey(occurredAt)}:${currency}`,
                    occurredAt,
                    amountCents: amount,
                    feeCents: 0,
                    netCents: amount,
                    grossAmountCents: amount > 0 ? amount : 0,
                    refundAmountCents: amount < 0 ? Math.abs(amount) : 0,
                    currency,
                    type: reportingCategory,
                    reportingCategory,
                    metadata: { transactionCount: positiveInt(row.transaction_count) },
                } satisfies GenericRevenueTransaction];
            } catch {
                return [];
            }
        });

    const rebuildDateKeys = transactions.map((row) => toUtcDateKey(row.occurredAt));
    if (syncWindow.fullBackfill) {
        const existingRows = await dbRead
            .select({
                id: revenueProviderTransactions.id,
                externalTransactionId: revenueProviderTransactions.externalTransactionId,
                date: sql<string>`${revenueProviderTransactions.occurredAt}::date::text`,
            })
            .from(revenueProviderTransactions)
            .where(and(
                eq(revenueProviderTransactions.projectId, projectId),
                eq(revenueProviderTransactions.provider, 'superwall'),
                sql`COALESCE(${revenueProviderTransactions.metadata}->>'source', '') <> ${MANUAL_REVENUE_SOURCE}`,
            ));
        const nextTransactionIds = new Set(transactions.map((row) => row.externalTransactionId));
        const staleIds = existingRows
            .filter((row) => !nextTransactionIds.has(row.externalTransactionId))
            .map((row) => row.id);
        for (let index = 0; index < staleIds.length; index += GENERIC_REVENUE_UPSERT_BATCH_SIZE) {
            const batch = staleIds.slice(index, index + GENERIC_REVENUE_UPSERT_BATCH_SIZE);
            await db
                .delete(revenueProviderTransactions)
                .where(inArray(revenueProviderTransactions.id, batch));
        }
        rebuildDateKeys.push(...existingRows.map((row) => row.date).filter(Boolean));
    }

    await upsertGenericRevenueTransactions(connection, 'superwall', transactions);
    const importedDateCount = await rebuildGenericProviderDailyRollups(projectId, 'superwall', rebuildDateKeys);
    return {
        importedDateCount,
        transactionCount: transactions.length,
        fullBackfill: syncWindow.fullBackfill,
    };
}

export async function connectRevenueCatRevenue(input: {
    projectId: string;
    userId: string;
    apiKey: string;
    revenueCatProjectId: string;
}): Promise<{ connectionId: string }> {
    if (!isRevenueCatRevenueSourceConfigured()) {
        throw new Error('REVENUECAT_API_KEY_ENCRYPTION_KEY is required for RevenueCat API key storage');
    }

    const project = await getProjectForRevenue(input.projectId);
    if (!project) throw new Error('Project not found');
    const apiKey = input.apiKey.trim();
    const revenueCatProjectId = input.revenueCatProjectId.trim();
    if (!/^sk_[a-zA-Z0-9_:-]{8,}$/.test(apiKey)) {
        throw new Error('A RevenueCat v2 secret API key is required');
    }
    if (!/^proj[a-zA-Z0-9_:-]{4,}$/.test(revenueCatProjectId)) {
        throw new Error('RevenueCat project ID must start with proj');
    }

    await validateRevenueCatApiAccess(apiKey, revenueCatProjectId);
    const encryptedApiKey = encrypt(apiKey, 'revenueCatApiKey');
    const now = new Date();
    const [connection] = await db
        .insert(projectRevenueConnections)
        .values({
            projectId: project.id,
            teamId: project.teamId,
            connectedByUserId: input.userId,
            provider: 'revenuecat',
            externalAccountId: revenueCatProjectId,
            externalAccountName: `RevenueCat project ${revenueCatProjectId}`,
            status: 'connected',
            apiKeyEncrypted: encryptedApiKey,
            apiKeyLast4: apiKey.slice(-4),
            connectionConfig: {
                projectId: revenueCatProjectId,
                apiVersion: 'v2',
                requiredPermissions: [
                    'charts_metrics:overview:read',
                    'charts_metrics:charts:read',
                ],
            },
            lastSyncStartedAt: now,
            lastSyncError: null,
            updatedAt: now,
        })
        .onConflictDoUpdate({
            target: [projectRevenueConnections.projectId, projectRevenueConnections.provider],
            set: {
                teamId: project.teamId,
                connectedByUserId: input.userId,
                externalAccountId: revenueCatProjectId,
                externalAccountName: `RevenueCat project ${revenueCatProjectId}`,
                status: 'connected',
                apiKeyEncrypted: encryptedApiKey,
                apiKeyLast4: apiKey.slice(-4),
                connectionConfig: {
                    projectId: revenueCatProjectId,
                    apiVersion: 'v2',
                    requiredPermissions: [
                        'charts_metrics:overview:read',
                        'charts_metrics:charts:read',
                    ],
                },
                lastSyncStartedAt: now,
                lastSyncError: null,
                updatedAt: now,
            },
        })
        .returning({ id: projectRevenueConnections.id });

    await setProjectRevenueActiveProvider(input.projectId, 'revenuecat', input.userId);
    void enqueueGenericRevenueSync(input.projectId, 'revenuecat', 'initial').catch((err) => {
        logger.error({ err, projectId: input.projectId }, 'Unable to enqueue initial RevenueCat revenue sync');
    });

    return { connectionId: connection.id };
}

async function replaceRevenueProviderTransactionsForDateRange(
    connection: NonNullable<Awaited<ReturnType<typeof getProviderConnection>>>,
    provider: RevenueProvider,
    rows: GenericRevenueTransaction[],
    startDateKey: string,
    endDateKey: string,
): Promise<string[]> {
    const startAt = new Date(`${startDateKey}T00:00:00Z`);
    const endExclusive = new Date(`${addDaysToDateKey(endDateKey, 1)}T00:00:00Z`);
    const existingRows = await dbRead
        .select({
            id: revenueProviderTransactions.id,
            date: sql<string>`${revenueProviderTransactions.occurredAt}::date::text`,
        })
        .from(revenueProviderTransactions)
        .where(and(
            eq(revenueProviderTransactions.projectId, connection.projectId),
            eq(revenueProviderTransactions.provider, provider),
            gte(revenueProviderTransactions.occurredAt, startAt),
            lt(revenueProviderTransactions.occurredAt, endExclusive),
            sql`COALESCE(${revenueProviderTransactions.metadata}->>'source', '') <> ${MANUAL_REVENUE_SOURCE}`,
        ));

    for (let index = 0; index < existingRows.length; index += GENERIC_REVENUE_UPSERT_BATCH_SIZE) {
        const batch = existingRows.slice(index, index + GENERIC_REVENUE_UPSERT_BATCH_SIZE).map((row) => row.id);
        await db
            .delete(revenueProviderTransactions)
            .where(inArray(revenueProviderTransactions.id, batch));
    }

    await upsertGenericRevenueTransactions(connection, provider, rows);
    return [
        ...existingRows.map((row) => row.date).filter(Boolean),
        ...rows.map((row) => toUtcDateKey(row.occurredAt)),
    ];
}

async function syncRevenueCatRevenue(projectId: string, mode: RevenueSyncMode): Promise<GenericRevenueProviderSyncResult> {
    if (!isRevenueCatRevenueSourceConfigured()) {
        throw new Error('REVENUECAT_API_KEY_ENCRYPTION_KEY is required for RevenueCat API key storage');
    }

    const connection = await getProviderConnection(projectId, 'revenuecat');
    if (!connection || connection.status === 'disconnected') {
        throw new Error('RevenueCat revenue is not connected for this project');
    }
    const apiKey = connection.apiKeyEncrypted ? safeDecrypt(connection.apiKeyEncrypted, 'revenueCatApiKey') : null;
    if (!apiKey || apiKey === 'disconnected') {
        throw new Error('RevenueCat API key is unavailable');
    }

    const connectionConfig = asRecord(connection.connectionConfig) || {};
    const revenueCatProjectId = nullableTrim(connectionConfig.projectId) || nullableTrim(connection.externalAccountId);
    if (!revenueCatProjectId) {
        throw new Error('RevenueCat project ID is unavailable');
    }

    const hasProviderTransactions = await providerHasRevenueTransactions(projectId, 'revenuecat');
    const syncWindow = resolveGenericRevenueSyncWindow({
        mode,
        newestSyncedAt: connection.newestSyncedAt,
        hasProviderTransactions,
    });
    const startDate = syncWindow.startDate;
    const startDateKey = toUtcDateKey(startDate);
    const endDateKey = toUtcDateKey(new Date());
    const response = await fetch(buildRevenueCatRevenueChartEndpoint({
        baseUrl: config.REVENUECAT_API_BASE_URL,
        revenueCatProjectId,
        startDate: startDateKey,
        endDate: endDateKey,
    }), {
        method: 'GET',
        headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: 'application/json',
        },
    });

    await assertRevenueCatApiResponseOk(
        response,
        `RevenueCat revenue chart sync failed (${response.status})`,
    );

    const payload = await response.json().catch(() => null);
    const transactions = parseRevenueCatRevenueChartRows(payload);
    const rebuildDateKeys = await replaceRevenueProviderTransactionsForDateRange(
        connection,
        'revenuecat',
        transactions,
        startDateKey,
        endDateKey,
    );
    const importedDateCount = await rebuildGenericProviderDailyRollups(projectId, 'revenuecat', rebuildDateKeys);
    return {
        importedDateCount,
        transactionCount: transactions.length,
        fullBackfill: syncWindow.fullBackfill,
    };
}

export async function configureCustomEventRevenue(input: {
    projectId: string;
    userId: string;
    config: CustomRevenueEventConfig;
}): Promise<{ connectionId: string }> {
    const project = await getProjectForRevenue(input.projectId);
    if (!project) throw new Error('Project not found');
    const normalizedConfig = normalizeCustomEventConfig(input.config);
    if (!normalizedConfig) throw new Error('A revenue custom event name is required');

    const now = new Date();
    const [connection] = await db
        .insert(projectRevenueConnections)
        .values({
            projectId: project.id,
            teamId: project.teamId,
            connectedByUserId: input.userId,
            provider: 'custom_events',
            externalAccountId: normalizedConfig.revenueEventName,
            externalAccountName: 'Track Revenue With Custom Events',
            status: 'connected',
            customEventConfig: normalizedConfig as unknown as Record<string, unknown>,
            lastSyncStartedAt: now,
            lastSyncError: null,
            updatedAt: now,
        })
        .onConflictDoUpdate({
            target: [projectRevenueConnections.projectId, projectRevenueConnections.provider],
            set: {
                teamId: project.teamId,
                connectedByUserId: input.userId,
                externalAccountId: normalizedConfig.revenueEventName,
                externalAccountName: 'Track Revenue With Custom Events',
                status: 'connected',
                customEventConfig: normalizedConfig as unknown as Record<string, unknown>,
                lastSyncStartedAt: now,
                lastSyncError: null,
                updatedAt: now,
            },
        })
        .returning({ id: projectRevenueConnections.id });

    await setProjectRevenueActiveProvider(input.projectId, 'custom_events', input.userId);
    await forgetCustomEventSyncPreview(input.projectId);
    void enqueueGenericRevenueSync(input.projectId, 'custom_events', 'initial').catch((err) => {
        logger.error({ err, projectId: input.projectId }, 'Unable to enqueue custom event revenue rebuild');
    });

    return { connectionId: connection.id };
}

async function upsertGenericRevenueTransactions(
    connection: NonNullable<Awaited<ReturnType<typeof getProviderConnection>>>,
    provider: RevenueProvider,
    rows: GenericRevenueTransaction[],
): Promise<void> {
    if (!rows.length) return;
    const excludedIds = await getExcludedTransactionIds(connection.projectId, provider);

    for (let index = 0; index < rows.length; index += GENERIC_REVENUE_UPSERT_BATCH_SIZE) {
        const batch = rows.slice(index, index + GENERIC_REVENUE_UPSERT_BATCH_SIZE);
        const updatedAt = new Date();
        await db
            .insert(revenueProviderTransactions)
            .values(batch.map((row) => ({
                connectionId: connection.id,
                projectId: connection.projectId,
                provider,
                externalTransactionId: row.externalTransactionId,
                externalSourceId: row.externalSourceId ?? null,
                occurredAt: row.occurredAt,
                amountCents: row.amountCents,
                feeCents: row.feeCents,
                netCents: row.netCents,
                grossAmountCents: row.grossAmountCents,
                refundAmountCents: row.refundAmountCents,
                currency: row.currency,
                type: row.type,
                reportingCategory: row.reportingCategory ?? null,
                metadata: row.metadata ?? {},
                updatedAt,
            })))
            .onConflictDoUpdate({
                target: [
                    revenueProviderTransactions.projectId,
                    revenueProviderTransactions.provider,
                    revenueProviderTransactions.externalTransactionId,
                ],
                set: {
                    connectionId: sql`excluded.connection_id`,
                    externalSourceId: sql`excluded.external_source_id`,
                    occurredAt: sql`excluded.occurred_at`,
                    amountCents: sql`excluded.amount_cents`,
                    feeCents: sql`excluded.fee_cents`,
                    netCents: sql`excluded.net_cents`,
                    grossAmountCents: sql`excluded.gross_amount_cents`,
                    refundAmountCents: sql`excluded.refund_amount_cents`,
                    currency: sql`excluded.currency`,
                    type: sql`excluded.type`,
                    reportingCategory: sql`excluded.reporting_category`,
                    metadata: sql`excluded.metadata`,
                    updatedAt: sql`excluded.updated_at`,
                },
            });

        await writeRevenueEventsToClickHouse({
            dedupeKey: `${connection.projectId}:${provider}:${batch[0]?.externalTransactionId ?? index}:${batch[batch.length - 1]?.externalTransactionId ?? index}:x${excludedIds.size}`,
            rows: batch.map((row) => buildClickHouseRevenueEventRow({
                projectId: connection.projectId,
                provider,
                occurredAt: row.occurredAt,
                externalTransactionId: row.externalTransactionId,
                externalSourceId: row.externalSourceId,
                amountCents: row.amountCents,
                grossAmountCents: row.grossAmountCents,
                refundAmountCents: row.refundAmountCents,
                feeCents: row.feeCents,
                netCents: row.netCents,
                currency: row.currency,
                type: row.type,
                reportingCategory: row.reportingCategory,
                metadata: row.metadata,
                isDeleted: excludedIds.has(row.externalTransactionId),
            })),
        });
    }
}

async function rebuildGenericProviderDailyRollups(
    projectId: string,
    provider: RevenueProvider,
    dateKeys: string[],
    transaction?: Pick<typeof db, 'delete' | 'insert' | 'execute'>,
): Promise<number> {
    const uniqueDateKeys = Array.from(new Set(dateKeys)).filter(Boolean);
    if (!uniqueDateKeys.length) return 0;
    const dateKeyArraySql = sql`ARRAY[${sql.join(uniqueDateKeys.map((dateKey) => sql`${dateKey}`), sql`, `)}]::date[]`;

    // One transaction, so readers never see the days deleted but not yet rebuilt.
    const rebuild = async (tx: Pick<typeof db, 'delete' | 'insert' | 'execute'>) => {
        await tx
            .delete(projectRevenueDaily)
            .where(and(
                eq(projectRevenueDaily.projectId, projectId),
                eq(projectRevenueDaily.sourceProvider, provider),
                sql`${projectRevenueDaily.date} = ANY(${dateKeyArraySql})`,
            ));

        const aggregateQuery = await tx.execute(sql`
            WITH base AS (
              SELECT
                occurred_at::date::text AS date,
                currency,
                provider,
                type,
                reporting_category,
                gross_amount_cents,
                refund_amount_cents,
                fee_cents,
                net_cents,
                metadata,
                COALESCE(NULLIF(metadata->>'eventName', ''), reporting_category, type) AS event_name
              FROM ${revenueProviderTransactions}
              WHERE ${revenueProviderTransactions.projectId} = ${projectId}
                AND ${revenueProviderTransactions.provider} = ${provider}
                AND occurred_at::date = ANY(${dateKeyArraySql})
                AND NOT EXISTS (
                  SELECT 1
                  FROM revenue_transaction_exclusions x
                  WHERE x.project_id = revenue_provider_transactions.project_id
                    AND x.provider = revenue_provider_transactions.provider
                    AND x.external_transaction_id = revenue_provider_transactions.external_transaction_id
                )
            ),
            event_counts AS (
              SELECT date, currency, event_name, COUNT(*)::int AS event_count
              FROM base
              WHERE event_name IS NOT NULL AND event_name <> ''
              GROUP BY date, currency, event_name
            ),
            aggregates AS (
              SELECT
                date,
                currency,
                COALESCE(SUM(gross_amount_cents), 0) AS gross_amount_cents,
                COALESCE(SUM(refund_amount_cents), 0) AS refund_amount_cents,
                COALESCE(SUM(fee_cents), 0) AS fee_amount_cents,
                COALESCE(SUM(net_cents), 0) AS net_amount_cents,
                COALESCE(SUM(CASE WHEN reporting_category = 'revenue' THEN COALESCE((metadata->>'transactionCount')::int, 1) ELSE 0 END), 0) AS transaction_count,
                COALESCE(SUM(CASE WHEN reporting_category = 'refund' OR refund_amount_cents > 0 THEN 1 ELSE 0 END), 0) AS refund_count,
                COALESCE(SUM(CASE WHEN reporting_category = 'subscriber' THEN 1 ELSE 0 END), 0) AS subscriber_count,
                COALESCE(SUM(CASE WHEN reporting_category = 'trial' THEN 1 ELSE 0 END), 0) AS trial_count,
                COALESCE(SUM(CASE WHEN reporting_category = 'subscription_start' THEN 1 ELSE 0 END), 0) AS subscription_start_count,
                COALESCE(SUM(CASE WHEN reporting_category = 'cancellation' THEN 1 ELSE 0 END), 0) AS cancellation_count,
                COALESCE(SUM(CASE WHEN reporting_category = 'conversion' THEN 1 ELSE 0 END), 0) AS conversion_count
              FROM base
              GROUP BY date, currency
            )
            SELECT
              aggregates.*,
              COALESCE((
                SELECT jsonb_object_agg(event_counts.event_name, event_counts.event_count)
                FROM event_counts
                WHERE event_counts.date = aggregates.date
                  AND event_counts.currency = aggregates.currency
              ), '{}'::jsonb) AS custom_event_counts
            FROM aggregates
        `);

        const rows = Array.isArray(aggregateQuery)
            ? aggregateQuery as CustomEventAggregateRow[]
            : (((aggregateQuery as unknown) as { rows?: CustomEventAggregateRow[] }).rows ?? []);

        for (const row of rows) {
            await upsertDailyRow(tx, projectId, provider, row, {
                customEventCounts: row.custom_event_counts || {},
            });
        }

        return uniqueDateKeys.length;
    };
    return transaction ? rebuild(transaction) : db.transaction(rebuild);
}

async function upsertDailyRow(
    executor: Pick<typeof db, 'insert'>,
    projectId: string,
    provider: RevenueProvider,
    row: RawAggregateRow,
    extra: { customEventCounts?: Record<string, number> },
): Promise<void> {
    await executor
        .insert(projectRevenueDaily)
        .values({
            projectId,
            sourceProvider: provider,
            date: row.date,
            currency: row.currency,
            grossAmountCents: numberFromDb(row.gross_amount_cents),
            refundAmountCents: numberFromDb(row.refund_amount_cents),
            feeAmountCents: numberFromDb(row.fee_amount_cents),
            netAmountCents: numberFromDb(row.net_amount_cents),
            transactionCount: numberFromDb(row.transaction_count),
            refundCount: numberFromDb(row.refund_count),
            subscriberCount: numberFromDb(row.subscriber_count),
            trialCount: numberFromDb(row.trial_count),
            subscriptionStartCount: numberFromDb(row.subscription_start_count),
            cancellationCount: numberFromDb(row.cancellation_count),
            conversionCount: numberFromDb(row.conversion_count),
            customEventCounts: extra.customEventCounts ?? {},
            updatedAt: new Date(),
        })
        .onConflictDoUpdate({
            target: [
                projectRevenueDaily.projectId,
                projectRevenueDaily.sourceProvider,
                projectRevenueDaily.date,
                projectRevenueDaily.currency,
            ],
            set: {
                grossAmountCents: numberFromDb(row.gross_amount_cents),
                refundAmountCents: numberFromDb(row.refund_amount_cents),
                feeAmountCents: numberFromDb(row.fee_amount_cents),
                netAmountCents: numberFromDb(row.net_amount_cents),
                transactionCount: numberFromDb(row.transaction_count),
                refundCount: numberFromDb(row.refund_count),
                subscriberCount: numberFromDb(row.subscriber_count),
                trialCount: numberFromDb(row.trial_count),
                subscriptionStartCount: numberFromDb(row.subscription_start_count),
                cancellationCount: numberFromDb(row.cancellation_count),
                conversionCount: numberFromDb(row.conversion_count),
                customEventCounts: extra.customEventCounts ?? {},
                updatedAt: new Date(),
            },
        });
}

async function rebuildCustomEventRevenueTransactions(
    connection: NonNullable<Awaited<ReturnType<typeof getProviderConnection>>>,
    config: CustomRevenueEventConfig,
    since: Date | null,
    window?: { indexed?: boolean; changedSince?: Date; before?: Date },
): Promise<number> {
    const normalizedConfig = normalizeCustomEventConfig(config);
    if (!normalizedConfig) throw new Error('A revenue custom event name is required');

    const amountMultiplier = normalizedConfig.amountUnit === 'minor' ? 1 : 100;
    const configuredNames = [
        normalizedConfig.revenueEventName,
        normalizedConfig.refundEventName,
        normalizedConfig.subscriberEventName,
        normalizedConfig.trialStartedEventName,
        normalizedConfig.subscriptionStartedEventName,
        normalizedConfig.cancellationEventName,
        normalizedConfig.conversionEventName,
    ].filter((value): value is string => Boolean(value));
    const eventNames = configuredNames.map((value) => value.toLowerCase());

    if (eventNames.length === 0) return 0;
    const eventNameArraySql = sql`ARRAY[${sql.join(eventNames.map((eventName) => sql`${eventName}`), sql`, `)}]::text[]`;

    // An upload can arrive after its session has left the six-hour window.
    // Include late files from the queue recovery period without walking seven
    // days of sessions. Both containment checks use sessions_events_path_idx.
    // Keep the original case-insensitive scan for the entire recent window.
    const lateNames = [...new Set([...configuredNames, ...eventNames])];
    const lateMatches = sql.join(lateNames.flatMap(name => [
        sql`s.events @> ${JSON.stringify([{ name }])}::jsonb`,
        sql`s.events @> ${JSON.stringify([{ type: name }])}::jsonb`,
    ]), sql` OR `);
    const lateCutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    // Keep event containment outside the time disjunction. Postgres can
    // intersect the JSON index with the project filter before expanding arrays.
    // The narrow pass also catches late rollups after a skipped sweep.
    const timeFilter = !since ? sql`` : window?.indexed ? sql`
        AND (${lateMatches})
        AND s.started_at >= ${lateCutoff}
        ${window.changedSince
            ? sql`AND s.updated_at >= ${window.changedSince}`
            : sql`AND (s.started_at >= ${since} OR s.updated_at >= ${since})`}` : sql`
        AND s.started_at >= ${since}
        ${window?.before ? sql`AND s.started_at < ${window.before}` : sql``}
        ${window?.changedSince ? sql`AND s.updated_at >= ${window.changedSince}` : sql``}`;

    const upsert = sql`
        WITH event_rows AS (
          SELECT
            s.id AS session_id,
            s.device_id,
            s.user_display_id,
            s.anonymous_hash,
            s.anonymous_display_id,
            s.platform,
            s.app_version,
            s.started_at,
            event,
            ordinality - 1 AS event_index,
            lower(COALESCE(NULLIF(event->>'name', ''), NULLIF(event->>'type', ''))) AS event_name,
            CASE
              WHEN jsonb_typeof(event->'properties') = 'object' THEN event->'properties'
              WHEN jsonb_typeof(event->'properties') = 'string' THEN (event->>'properties')::jsonb
              WHEN jsonb_typeof(event->'payload') = 'object' THEN event->'payload'
              WHEN jsonb_typeof(event->'payload') = 'string' THEN (event->>'payload')::jsonb
              ELSE '{}'::jsonb
            END AS props
          FROM ${sessions} s
          CROSS JOIN LATERAL jsonb_array_elements(s.events) WITH ORDINALITY AS events(event, ordinality)
          WHERE s.project_id = ${connection.projectId}
            ${timeFilter}
        ),
        normalized AS (
          SELECT
            session_id,
            device_id,
            user_display_id,
            anonymous_hash,
            anonymous_display_id,
            platform,
            app_version,
            started_at,
            event,
            event_index,
            event_name,
            props,
            lower(COALESCE(
              NULLIF(props->>${normalizedConfig.revenueCurrencyProperty}, ''),
              NULLIF(event->>${normalizedConfig.revenueCurrencyProperty}, ''),
              ${normalizedConfig.defaultCurrency}
            )) AS currency,
            CASE
              WHEN COALESCE(NULLIF(props->>${normalizedConfig.revenueAmountProperty}, ''), NULLIF(event->>${normalizedConfig.revenueAmountProperty}, ''), '0') ~ '^-?[0-9]+(\\.[0-9]+)?$'
              THEN (COALESCE(NULLIF(props->>${normalizedConfig.revenueAmountProperty}, ''), NULLIF(event->>${normalizedConfig.revenueAmountProperty}, ''), '0')::numeric * ${amountMultiplier})::int
              ELSE 0
            END AS amount_cents
          FROM event_rows
          WHERE event_name = ANY(${eventNameArraySql})
        ),
        typed AS (
          SELECT
            *,
            CASE
              WHEN event_name = ${normalizedConfig.revenueEventName.toLowerCase()} THEN 'revenue'
              WHEN event_name = ${normalizedConfig.refundEventName?.toLowerCase() || '__none__'} THEN 'refund'
              WHEN event_name = ${normalizedConfig.subscriberEventName?.toLowerCase() || '__none__'} THEN 'subscriber'
              WHEN event_name = ${normalizedConfig.trialStartedEventName?.toLowerCase() || '__none__'} THEN 'trial'
              WHEN event_name = ${normalizedConfig.subscriptionStartedEventName?.toLowerCase() || '__none__'} THEN 'subscription_start'
              WHEN event_name = ${normalizedConfig.cancellationEventName?.toLowerCase() || '__none__'} THEN 'cancellation'
              WHEN event_name = ${normalizedConfig.conversionEventName?.toLowerCase() || '__none__'} THEN 'conversion'
              ELSE 'custom_event'
            END AS category
          FROM normalized
        ),
        inserted AS (
          INSERT INTO ${revenueProviderTransactions} (
            id,
            connection_id,
            project_id,
            provider,
            external_transaction_id,
            external_source_id,
            occurred_at,
            amount_cents,
            fee_cents,
            net_cents,
            gross_amount_cents,
            refund_amount_cents,
            currency,
            type,
            reporting_category,
            metadata,
            updated_at
          )
          SELECT
            gen_random_uuid(),
            ${connection.id},
            ${connection.projectId},
            'custom_events',
            concat(
              'custom_events:',
              event_name,
              ':',
              COALESCE(NULLIF(props->>'transaction_id', ''), NULLIF(props->>'transactionId', ''), NULLIF(event->>'id', ''), session_id || ':' || event_index::text)
            ),
            session_id,
            started_at,
            CASE WHEN category IN ('revenue', 'refund') THEN amount_cents ELSE 0 END,
            0,
            CASE
              WHEN category = 'revenue' THEN GREATEST(amount_cents, 0)
              WHEN category = 'refund' THEN -ABS(amount_cents)
              ELSE 0
            END,
            CASE WHEN category = 'revenue' THEN GREATEST(amount_cents, 0) ELSE 0 END,
            CASE WHEN category = 'refund' THEN ABS(amount_cents) ELSE 0 END,
            currency,
            category,
            category,
            jsonb_strip_nulls(jsonb_build_object(
              'source', 'rejourney_custom_events',
              'eventName', event_name,
              'eventIndex', event_index,
              'sessionId', session_id,
              'deviceId', device_id,
              'userDisplayId', user_display_id,
              'anonymousHash', anonymous_hash,
              'anonymousDisplayId', anonymous_display_id,
              'platform', platform,
              'appVersion', app_version
            )),
            now()
          FROM typed
          WHERE (
            (category = 'revenue' AND amount_cents > 0)
            OR (category = 'refund' AND amount_cents <> 0)
            OR category NOT IN ('revenue', 'refund')
          )
          ON CONFLICT (project_id, provider, external_transaction_id)
          DO UPDATE SET
            connection_id = excluded.connection_id,
            external_source_id = excluded.external_source_id,
            occurred_at = excluded.occurred_at,
            amount_cents = excluded.amount_cents,
            fee_cents = excluded.fee_cents,
            net_cents = excluded.net_cents,
            gross_amount_cents = excluded.gross_amount_cents,
            refund_amount_cents = excluded.refund_amount_cents,
            currency = excluded.currency,
            type = excluded.type,
            reporting_category = excluded.reporting_category,
            metadata = excluded.metadata,
            updated_at = excluded.updated_at
          -- Unchanged rows are neither rewritten nor returned, so a repeat import of the
          -- same window writes nothing and rebuilds no rollups.
          WHERE (
            ${revenueProviderTransactions}.connection_id,
            ${revenueProviderTransactions}.external_source_id,
            ${revenueProviderTransactions}.occurred_at,
            ${revenueProviderTransactions}.amount_cents,
            ${revenueProviderTransactions}.fee_cents,
            ${revenueProviderTransactions}.net_cents,
            ${revenueProviderTransactions}.gross_amount_cents,
            ${revenueProviderTransactions}.refund_amount_cents,
            ${revenueProviderTransactions}.currency,
            ${revenueProviderTransactions}.type,
            ${revenueProviderTransactions}.reporting_category,
            ${revenueProviderTransactions}.metadata
          ) IS DISTINCT FROM (
            excluded.connection_id,
            excluded.external_source_id,
            excluded.occurred_at,
            excluded.amount_cents,
            excluded.fee_cents,
            excluded.net_cents,
            excluded.gross_amount_cents,
            excluded.refund_amount_cents,
            excluded.currency,
            excluded.type,
            excluded.reporting_category,
            excluded.metadata
          )
          RETURNING
            external_transaction_id,
            external_source_id,
            occurred_at,
            amount_cents,
            gross_amount_cents,
            refund_amount_cents,
            fee_cents,
            net_cents,
            currency,
            type,
            reporting_category,
            metadata,
            occurred_at::date::text AS date
        )
        -- A data-modifying CTE and its parent share the pre-write snapshot.
        -- If a corrected transaction crosses midnight, refresh both dates.
        SELECT i.*, prior.occurred_at::date::text AS previous_date
        FROM inserted i
        LEFT JOIN ${revenueProviderTransactions} prior
          ON prior.project_id = ${connection.projectId}
         AND prior.provider = 'custom_events'
         AND prior.external_transaction_id = i.external_transaction_id
    `;

    type CustomRevenueInsertedRow = {
        external_transaction_id: string;
        external_source_id: string | null;
        occurred_at: Date | string;
        amount_cents: string | number;
        gross_amount_cents: string | number;
        refund_amount_cents: string | number;
        fee_cents: string | number;
        net_cents: string | number;
        currency: string;
        type: string;
        reporting_category: string | null;
        metadata: Record<string, unknown> | string | null;
        date: string;
        previous_date: string | null;
    };
    // Commit the ledger and its daily totals together. A retry skips unchanged
    // rows, so a crash between separate commits could leave totals stale.
    const rows = await db.transaction(async (tx) => {
        if (!since) {
            await tx
                .delete(revenueProviderTransactions)
                .where(and(
                    eq(revenueProviderTransactions.projectId, connection.projectId),
                    eq(revenueProviderTransactions.provider, 'custom_events'),
                    sql`COALESCE(${revenueProviderTransactions.metadata}->>'source', '') <> ${MANUAL_REVENUE_SOURCE}`,
                ));
            await tx
                .delete(projectRevenueDaily)
                .where(and(
                    eq(projectRevenueDaily.projectId, connection.projectId),
                    eq(projectRevenueDaily.sourceProvider, 'custom_events'),
                ));
        }

        const insertQuery = await tx.execute(upsert);
        const changed = Array.isArray(insertQuery)
            ? insertQuery as CustomRevenueInsertedRow[]
            : (((insertQuery as unknown) as { rows?: CustomRevenueInsertedRow[] }).rows ?? []);
        if (since && changed.length === 0) return changed;
        let dateKeys = Array.from(new Set(changed.flatMap((row) => row.previous_date ? [row.previous_date, row.date] : [row.date])));
        if (!since) {
            const allDateRows = await tx
                .select({
                    date: sql<string>`${revenueProviderTransactions.occurredAt}::date::text`,
                })
                .from(revenueProviderTransactions)
                .where(and(
                    eq(revenueProviderTransactions.projectId, connection.projectId),
                    eq(revenueProviderTransactions.provider, 'custom_events'),
                ))
                .groupBy(sql`${revenueProviderTransactions.occurredAt}::date::text`);
            dateKeys = allDateRows.map((row) => row.date).filter(Boolean);
        }
        await rebuildGenericProviderDailyRollups(connection.projectId, 'custom_events', dateKeys, tx);
        return changed;
    });
    if (rows.length === 0) return 0;

    // External writes must only see committed PostgreSQL transactions.
    const excludedIds = await getExcludedTransactionIds(connection.projectId, 'custom_events');
    const clickHouseRows = rows.map((row) => {
        const occurredAt = row.occurred_at instanceof Date ? row.occurred_at : new Date(row.occurred_at);
        const metadata = typeof row.metadata === 'string'
            ? safeJsonRecord(row.metadata)
            : (row.metadata ?? {});
        return buildClickHouseRevenueEventRow({
            projectId: connection.projectId,
            provider: 'custom_events',
            occurredAt,
            externalTransactionId: row.external_transaction_id,
            externalSourceId: row.external_source_id,
            amountCents: numberFromDb(row.amount_cents),
            grossAmountCents: numberFromDb(row.gross_amount_cents),
            refundAmountCents: numberFromDb(row.refund_amount_cents),
            feeCents: numberFromDb(row.fee_cents),
            netCents: numberFromDb(row.net_cents),
            currency: row.currency,
            type: row.type,
            reportingCategory: row.reporting_category,
            metadata,
            isDeleted: excludedIds.has(row.external_transaction_id),
        });
    });
    await writeRevenueEventsToClickHouse({
        dedupeKey: `${connection.projectId}:custom_events:${modeSafeDateKey(since)}:${rows[0]?.external_transaction_id ?? 'empty'}:${rows[rows.length - 1]?.external_transaction_id ?? 'empty'}:x${excludedIds.size}`,
        rows: clickHouseRows,
    });
    return rows.length;
}

export async function enqueueGenericRevenueSync(
    projectId: string,
    provider: RevenueProvider,
    mode: RevenueSyncMode,
): Promise<{ enqueued: boolean; status: RevenueConnectionStatus }> {
    const connection = await getProviderConnection(projectId, provider);
    if (!connection || connection.status === 'disconnected') {
        throw new Error(`${PROVIDER_LABELS[provider]} revenue is not connected for this project`);
    }

    const key = providerSyncKey(projectId, provider);
    if (runningProviderSyncs.has(key)) {
        return { enqueued: false, status: 'syncing' };
    }

    const now = new Date();
    const staleBefore = new Date(now.getTime() - GENERIC_REVENUE_SYNC_STALE_MS);
    const claimed = await db
        .update(projectRevenueConnections)
        .set({
            status: 'syncing',
            lastSyncStartedAt: now,
            lastSyncError: null,
            updatedAt: now,
        })
        .where(and(
            eq(projectRevenueConnections.id, connection.id),
            sql`(
                ${projectRevenueConnections.status} <> 'syncing'
                OR ${projectRevenueConnections.lastSyncStartedAt} IS NULL
                OR ${projectRevenueConnections.lastSyncStartedAt} < ${staleBefore}
            )`,
        ))
        .returning({ id: projectRevenueConnections.id });

    if (claimed.length === 0) {
        return { enqueued: false, status: 'syncing' };
    }

    setTimeout(() => {
        void syncGenericRevenueProvider(projectId, provider, mode).catch((err) => {
            logger.error({ err, projectId, provider, mode }, 'Revenue provider sync failed after enqueue');
        });
    }, 0);

    return { enqueued: true, status: 'syncing' };
}

export async function syncGenericRevenueProvider(
    projectId: string,
    provider: RevenueProvider,
    mode: RevenueSyncMode,
): Promise<void> {
    const key = providerSyncKey(projectId, provider);
    if (runningProviderSyncs.has(key)) return;
    runningProviderSyncs.add(key);

    const startedAt = new Date();
    let syncResult: GenericRevenueProviderSyncResult = {
        importedDateCount: 0,
        transactionCount: 0,
        fullBackfill: mode === 'initial',
    };
    try {
        const connection = await getProviderConnection(projectId, provider);
        if (!connection || connection.status === 'disconnected') {
            throw new Error(`${PROVIDER_LABELS[provider]} revenue is not connected for this project`);
        }

        if (provider === 'superwall') {
            syncResult = await syncSuperwallRevenue(projectId, mode);
        } else if (provider === 'revenuecat') {
            syncResult = await syncRevenueCatRevenue(projectId, mode);
        } else if (provider === 'custom_events') {
            const normalizedConfig = normalizeCustomEventConfig(connection.customEventConfig);
            const fullBackfill = mode === 'initial' || !connection.newestSyncedAt;
            let importedDateCount = 0;
            if (normalizedConfig) {
                const since = mode === 'initial'
                    ? null
                    : (connection.newestSyncedAt
                        ? new Date(connection.newestSyncedAt.getTime() - GENERIC_REVENUE_INCREMENTAL_OVERLAP_MS)
                        : null);
                const lease = await acquireCustomEventImportLock(projectId, CUSTOM_EVENT_IMPORT_LOCK_WAIT_MS);
                if (!lease) throw new Error('Another custom revenue import is still active');
                const renewal = startRedisLeaseRenewal(getRedis(), lease);
                try {
                    // An initial import has its own replacement semantics. Never
                    // pass a null cutoff to an incremental page or fresh check.
                    importedDateCount = since
                        ? await reconcileCustomEventWindows({
                            since,
                            signal: renewal.signal,
                            refresh: () => rebuildCustomEventRevenueTransactions(
                                connection, normalizedConfig, new Date(Date.now() - REFRESH_IMPORT_WINDOW_MS), { indexed: true },
                            ),
                            scan: (from, before) => rebuildCustomEventRevenueTransactions(
                                connection, normalizedConfig, from, { before },
                            ),
                        })
                        : await rebuildCustomEventRevenueTransactions(connection, normalizedConfig, null);
                } finally {
                    renewal.stop();
                    await releaseCustomEventImportLock(lease);
                }
            } else {
                const manualDateRows = await dbRead
                    .select({
                        date: sql<string>`${revenueProviderTransactions.occurredAt}::date::text`,
                    })
                    .from(revenueProviderTransactions)
                    .where(and(
                        eq(revenueProviderTransactions.projectId, projectId),
                        eq(revenueProviderTransactions.provider, 'custom_events'),
                        sql`${revenueProviderTransactions.metadata}->>'source' = ${MANUAL_REVENUE_SOURCE}`,
                    ))
                    .groupBy(sql`${revenueProviderTransactions.occurredAt}::date::text`);
                importedDateCount = await rebuildGenericProviderDailyRollups(
                    projectId,
                    'custom_events',
                    manualDateRows.map((row) => row.date).filter(Boolean),
                );
            }
            syncResult = {
                importedDateCount,
                transactionCount: importedDateCount,
                fullBackfill,
            };
        }

        const completedAt = new Date();
        const latestTransactionConditions = [
            eq(revenueProviderTransactions.projectId, projectId),
            eq(revenueProviderTransactions.provider, provider),
        ];
        if (provider === 'superwall' || provider === 'revenuecat') {
            latestTransactionConditions.push(sql`(
                ${revenueProviderTransactions.amountCents} <> 0
                OR ${revenueProviderTransactions.grossAmountCents} <> 0
                OR ${revenueProviderTransactions.refundAmountCents} <> 0
                OR ${revenueProviderTransactions.netCents} <> 0
            )`);
        }
        const latestTransaction = await dbRead
            .select({ occurredAt: revenueProviderTransactions.occurredAt })
            .from(revenueProviderTransactions)
            .where(and(...latestTransactionConditions))
            .orderBy(desc(revenueProviderTransactions.occurredAt))
            .limit(1);

        await db
            .update(projectRevenueConnections)
            .set({
                status: 'connected',
                lastSyncStartedAt: startedAt,
                lastSyncCompletedAt: completedAt,
                lastSyncError: null,
                newestSyncedAt: latestTransaction[0]?.occurredAt ?? null,
                updatedAt: completedAt,
            })
            .where(and(
                eq(projectRevenueConnections.projectId, projectId),
                eq(projectRevenueConnections.provider, provider),
            ));

        if (provider === 'custom_events') await forgetCustomEventSyncPreview(projectId);
        logger.info({
            projectId,
            provider,
            mode,
            importedDateCount: syncResult.importedDateCount,
            transactionCount: syncResult.transactionCount,
            fullBackfill: syncResult.fullBackfill,
            newestSyncedAt: latestTransaction[0]?.occurredAt ?? null,
        }, 'Revenue provider sync completed');
    } catch (err) {
        const errorText = err instanceof Error ? err.message : String(err);
        await db
            .update(projectRevenueConnections)
            .set({
                status: 'error',
                lastSyncError: errorText,
                updatedAt: new Date(),
            })
            .where(and(
                eq(projectRevenueConnections.projectId, projectId),
                eq(projectRevenueConnections.provider, provider),
            ));
        logger.error({ err, projectId, provider, mode }, 'Revenue provider sync failed');
    } finally {
        runningProviderSyncs.delete(key);
    }
}

export async function disconnectGenericRevenueProvider(projectId: string, provider: RevenueProvider): Promise<void> {
    const connection = await getProviderConnection(projectId, provider);
    if (!connection) return;
    const credentialKeyPurpose = provider === 'superwall'
        ? 'superwallApiKey'
        : provider === 'revenuecat'
            ? 'revenueCatApiKey'
            : 'storage';

    await db
        .update(projectRevenueConnections)
        .set({
            status: 'disconnected',
            accessTokenEncrypted: connection.accessTokenEncrypted ? safeEncrypt('disconnected', credentialKeyPurpose) : null,
            refreshTokenEncrypted: null,
            apiKeyEncrypted: connection.apiKeyEncrypted ? safeEncrypt('disconnected', credentialKeyPurpose) : null,
            lastSyncError: null,
            updatedAt: new Date(),
        })
        .where(eq(projectRevenueConnections.id, connection.id));
    if (provider === 'custom_events') await forgetCustomEventSyncPreview(projectId);
}

// The refresh worker runs independently of dashboard visits. Limit to one project
// at a time per worker and skip overlapping ticks. The project lease coordinates
// manual, on-demand and scheduled imports across replicas.
export async function sweepRecentRevenue(): Promise<void> {
    if (recentSweepRunning) return;
    recentSweepRunning = true;
    const started = Date.now();
    try {
        const active = await dbRead.select({ projectId: projectRevenueConnections.projectId })
            .from(projectRevenueConnections)
            .innerJoin(projectRevenueSourceSettings, and(
                eq(projectRevenueSourceSettings.projectId, projectRevenueConnections.projectId),
                eq(projectRevenueSourceSettings.activeProvider, projectRevenueConnections.provider),
            ))
            .where(and(
                eq(projectRevenueConnections.provider, 'custom_events'),
                eq(projectRevenueConnections.status, 'connected'),
            ));
        // Keep database concurrency at one. Check every project's indexed
        // matches before any project starts a potentially long fallback scan.
        const pending: PendingRevenueScan[] = [];
        let indexed = 0;
        for (const { projectId } of active) {
            if (await runRecentRevenueImport({
                kind: 'scheduled', projectId, pending: active.length > 1 ? pending : undefined,
            })) indexed++;
        }
        let refreshed = indexed - pending.length;
        for (const scan of pending) {
            if (await runRecentRevenueImport(scan)) refreshed++;
        }
        logger.info({ projects: active.length, indexed, refreshed, durationMs: Date.now() - started }, 'Recent revenue sweep complete');
    } finally {
        recentSweepRunning = false;
    }
}

function runRecentSweep(): void {
    void sweepRecentRevenue().catch(err => logger.warn({ err }, 'Recent revenue sweep failed'));
}

export async function getConnectedGenericRevenueProvidersDueForSync(): Promise<Array<{ projectId: string; provider: RevenueProvider }>> {
    const rows = await dbRead
        .select({
            projectId: projectRevenueConnections.projectId,
            provider: projectRevenueConnections.provider,
            status: projectRevenueConnections.status,
            newestSyncedAt: projectRevenueConnections.newestSyncedAt,
            lastSyncStartedAt: projectRevenueConnections.lastSyncStartedAt,
            lastSyncCompletedAt: projectRevenueConnections.lastSyncCompletedAt,
        })
        .from(projectRevenueConnections)
        .where(inArray(projectRevenueConnections.status, ['connected', 'syncing', 'error']))
        .orderBy(projectRevenueConnections.updatedAt);

    const due: Array<{ projectId: string; provider: RevenueProvider }> = [];
    for (const row of rows) {
        if (!isRevenueProvider(row.provider)) continue;
        // Poll due work frequently without retrying broken credentials on every tick
        // or repeatedly requesting the initial full backfill on an empty account.
        const lastAttempt = Math.max(row.lastSyncCompletedAt?.getTime() ?? 0, row.lastSyncStartedAt?.getTime() ?? 0);
        const interval = row.status === 'syncing' ? GENERIC_REVENUE_SYNC_STALE_MS
            : row.provider === 'revenuecat' && row.status === 'connected' && row.newestSyncedAt
                ? CHART_SYNC_INTERVAL_MS : GENERIC_REVENUE_SYNC_INTERVAL_MS;
        if (lastAttempt && Date.now() - lastAttempt < interval) continue;
        due.push({ projectId: row.projectId, provider: row.provider });
    }
    return due;
}

async function syncDueGenericRevenueConnections(): Promise<void> {
    const dueConnections = await getConnectedGenericRevenueProvidersDueForSync();
    for (const connection of dueConnections) {
        await enqueueGenericRevenueSync(connection.projectId, connection.provider, 'scheduled').catch((err) => {
            logger.warn(
                { err, projectId: connection.projectId, provider: connection.provider },
                'Unable to enqueue scheduled revenue provider sync',
            );
        });
    }
}

export function startRevenueSourceSyncScheduler(): void {
    if (isTest || schedulerInterval) return;

    recentSweepInterval = setInterval(runRecentSweep, RECENT_SWEEP_MS);
    initialSchedulerTimeout = setTimeout(() => {
        runRecentSweep();
        void syncDueGenericRevenueConnections().catch((err) => {
            logger.error({ err }, 'Initial revenue provider scheduled sync failed');
        });
    }, 45_000);

    schedulerInterval = setInterval(() => {
        void syncDueGenericRevenueConnections().catch((err) => {
            logger.error({ err }, 'Scheduled revenue provider sync failed');
        });
    }, PROVIDER_POLL_INTERVAL_MS);

    logger.info('Revenue provider sync scheduler started');
}

export function stopRevenueSourceSyncScheduler(): void {
    if (recentSweepInterval) {
        clearInterval(recentSweepInterval);
        recentSweepInterval = null;
    }
    if (initialSchedulerTimeout) {
        clearTimeout(initialSchedulerTimeout);
        initialSchedulerTimeout = null;
    }
    if (schedulerInterval) {
        clearInterval(schedulerInterval);
        schedulerInterval = null;
    }
}
