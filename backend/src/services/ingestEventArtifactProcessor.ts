import { decodeArtifactBytes, summarizeNativeNetworkArtifact } from './nativeArtifactProcessing.js';
import { createHash } from 'crypto';
import { gunzipSync } from 'zlib';
import { and, eq, or, sql } from 'drizzle-orm';
import { db, sessions, sessionMetrics, errors, recordingArtifacts } from '../db/client.js';
import { downloadFromS3ForArtifact } from '../db/s3.js';
import { resolveIssueUserId, trackANRAsIssue, trackErrorAsIssue } from './issueTracker.js';
import { normalizeStabilityIncidentId } from './stabilityAnalytics.js';
import { persistAnrOccurrence } from './stabilityIngest.js';
import { normalizeIngestAppVersion, normalizeIngestSdkVersion } from './ingestSessionLifecycle.js';
import { getUniqueScreenCount, mergeScreenPaths, normalizeScreenPath } from '../utils/screenPaths.js';
import { normalizeHeatmapScreenName } from '../utils/heatmapScreens.js';
import { getNetworkEventAnalyticsPath } from '../utils/internalToolEndpointFilter.js';
import { isGameplayMarkerEvent, isGameplayTelemetryEvent } from '../utils/gameplayIntervals.js';
import { mergeAnrDeviceMetadata, resolveAnrStackTrace } from './anrStack.js';
import { extractSessionIdentityChange } from './sessionIdentityEvents.js';
import { assignSessionVisitorById } from './visitorLedger.js';
import {
    buildClickHouseApiEndpointEventRow,
    writeApiEndpointEventsToClickHouse,
    type ClickHouseApiEndpointEventRow,
} from './clickhouseApiStatsSink.js';
import {
    buildClickHouseScreenHeatmapDailyRollupRows,
    writeScreenHeatmapDailyRollupsToClickHouse,
} from './clickhouseProductRollupsSink.js';
import {
    coerceTimestampToDate,
    extractBackgroundDurationSeconds,
    extractCumulativeBackgroundSeconds,
} from './sessionClientEvidence.js';
import {
    computeMobileFrustrationCounts,
    getFrustrationTapKind as getFrustrationTapKindForIngest,
    isKeyboardAreaTelemetryEvent as isKeyboardAreaEventForIngest,
    MOBILE_FRUSTRATION_COUNTS_VERSION,
    registerTapForMobileRageInference as registerTapForIngestRageInference,
    type MobileTapPoint,
} from '../utils/mobileFrustration.js';
import { shouldTrustClientFrustrationCountsForPlatform } from './ingestSessionEnd.js';
import {
    applySdkPauseTransition,
    extractSdkPauseTransitionFromEvent,
    normalizeSdkPauseTransition,
    sessionAcceptsSdkPauseTransition,
    shouldApplySdkPauseTransition,
    type SdkPauseTransition,
} from './sessionSdkPause.js';

export {
    computeMobileFrustrationCounts as computeMobileFrustrationCountsForIngest,
    MOBILE_FRUSTRATION_COUNTS_VERSION,
    getFrustrationTapKind as getFrustrationTapKindForIngest,
    isKeyboardAreaTelemetryEvent as isKeyboardAreaEventForIngest,
    registerTapForMobileRageInference as registerTapForIngestRageInference,
} from '../utils/mobileFrustration.js';
const MAX_SCREEN_PATH_LENGTH = 200;
const SESSION_CUSTOM_EVENT_CAP = 2000;
const SESSION_GAMEPLAY_MARKER_CAP = 2500;
const WEB_ATTRIBUTION_METADATA_KEYS = [
    'webReferral',
    'webReferrer',
    'webReferrerDomain',
    'webAttributionSource',
    'webAttributionMedium',
    'webAttributionCampaign',
    'webAttributionTerm',
    'webAttributionContent',
    'webAttributionCampaignId',
    'webAttributionSourcePlatform',
    'webAttributionCreativeFormat',
    'webAttributionMarketingTactic',
    'webAttributionChannel',
    'webLandingRoute',
    'webEntryPath',
    'webEntryUrl',
    'webNavigationType',
    'utm_id',
    'utm_source',
    'utm_medium',
    'utm_campaign',
    'utm_term',
    'utm_content',
    'utm_source_platform',
    'utm_creative_format',
    'utm_marketing_tactic',
] as const;

function toNonNegativeCount(value: unknown): number {
    const numberValue = Number(value);
    if (!Number.isFinite(numberValue) || numberValue <= 0) return 0;
    return Math.floor(numberValue);
}

export function hasPriorEventArtifactMetrics(metrics: any): boolean {
    return toNonNegativeCount(metrics?.eventsSizeBytes) > 0;
}

export function mergeEventArtifactFrustrationCounts(
    existingMetrics: any,
    artifactCounts: { rageTapCount: number; deadTapCount: number }
) {
    const hasPriorArtifacts = hasPriorEventArtifactMetrics(existingMetrics);
    // Compatibility note: mobile /session/end metrics from Swift 0.2.x / RN 1.2.x
    // may include keyboard typing as rage. On the first processed events artifact,
    // replace any client-reported frustration summary with backend-derived counts.
    // Later artifacts keep accumulating on the server-derived aggregate.
    const baseRageTapCount = hasPriorArtifacts ? toNonNegativeCount(existingMetrics?.rageTapCount) : 0;
    const baseDeadTapCount = hasPriorArtifacts ? toNonNegativeCount(existingMetrics?.deadTapCount) : 0;

    return {
        rageTapCount: baseRageTapCount + toNonNegativeCount(artifactCounts.rageTapCount),
        deadTapCount: baseDeadTapCount + toNonNegativeCount(artifactCounts.deadTapCount),
    };
}

function extractTelemetryEvents(parsedArtifact: any): any[] {
    if (Array.isArray(parsedArtifact)) return parsedArtifact;
    if (Array.isArray(parsedArtifact?.events)) return parsedArtifact.events;
    return [];
}

export type EventArtifactSummary = {
    endTime: number | null;
    eventCount: number;
    sizeBytes: number;
    startTime: number | null;
};

export function summarizeEventsArtifact(data: Buffer, parsedPayload?: unknown): EventArtifactSummary {
    const payload = parsedPayload === undefined ? parseMaybeGzippedJson(data) : parsedPayload;
    const eventsData = extractTelemetryEvents(payload);
    let earliestClientEventAt: Date | null = null;
    let latestClientEventAt: Date | null = null;

    for (const event of eventsData) {
        const eventAt = coerceTimestampToDate(event?.timestamp);
        earliestClientEventAt = minDate(earliestClientEventAt, eventAt);
        latestClientEventAt = maxDate(latestClientEventAt, eventAt);
    }

    return {
        endTime: latestClientEventAt?.getTime() ?? null,
        eventCount: eventsData.length,
        sizeBytes: data.length,
        startTime: earliestClientEventAt?.getTime() ?? null,
    };
}

async function recomputeCanonicalMobileFrustrationCounts(params: {
    sessionId: string;
    projectId: string;
    currentArtifactId?: string | null;
    currentEvents: any[];
    log: any;
}): Promise<{ rageTapCount: number; deadTapCount: number } | null> {
    try {
        const readyEventArtifacts = await db
            .select({
                id: recordingArtifacts.id,
                s3ObjectKey: recordingArtifacts.s3ObjectKey,
                endpointId: recordingArtifacts.endpointId,
            })
            .from(recordingArtifacts)
            .where(and(
                eq(recordingArtifacts.sessionId, params.sessionId),
                eq(recordingArtifacts.kind, 'events'),
                eq(recordingArtifacts.status, 'ready'),
            ));

        const allEvents = [...params.currentEvents];
        for (const artifact of readyEventArtifacts) {
            if (artifact.id === params.currentArtifactId) continue;
            const artifactData = await downloadFromS3ForArtifact(
                params.projectId,
                artifact.s3ObjectKey,
                artifact.endpointId,
            );
            if (!artifactData) {
                throw new Error(`Ready events artifact missing from S3: ${artifact.id}`);
            }
            allEvents.push(...extractTelemetryEvents(parseMaybeGzippedJson(artifactData)));
        }

        // Mobile compatibility contract: for Swift 0.2.x / RN 1.2.x and newer,
        // raw event artifacts are the source of truth for frustration counts.
        // This deliberately overwrites stale client summaries or stale counts
        // produced by an older worker during rolling/local mixed-version runs.
        return computeMobileFrustrationCounts(allEvents);
    } catch (err) {
        params.log.warn({ err, sessionId: params.sessionId }, 'Failed to recompute canonical mobile frustration counts');
        return null;
    }
}

function parseMaybeGzippedJson(data: Buffer): any {
    const isGzipped = data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b;
    const raw = isGzipped ? gunzipSync(data).toString('utf8') : data.toString('utf8');
    return JSON.parse(raw);
}

function normalizeMetadataString(value: unknown, maxLength = 512): string | null {
    if (value === null || value === undefined) return null;
    const normalized = String(value).trim();
    if (!normalized) return null;
    return normalized.slice(0, maxLength);
}

function hostnameFromUrl(value: unknown): string | null {
    const raw = normalizeMetadataString(value, 2048);
    if (!raw) return null;
    try {
        return new URL(raw).hostname;
    } catch {
        try {
            return new URL(`https://${raw}`).hostname;
        } catch {
            return null;
        }
    }
}

function extractWebAttribution(event: any): any | null {
    const attribution = event?.attribution || event?.payload?.attribution || event?.properties?.attribution;
    return attribution && typeof attribution === 'object' ? attribution : null;
}

export function buildWebAttributionMetadata(event: any): Record<string, string> {
    const attribution = extractWebAttribution(event);
    if (!attribution) return {};

    const entryQuery = attribution.entryQuery && typeof attribution.entryQuery === 'object' ? attribution.entryQuery : {};
    const readQueryValue = (queryKey: string) => {
        const directValue = normalizeMetadataString(entryQuery[queryKey]) || normalizeMetadataString(entryQuery[queryKey.toLowerCase()]);
        if (directValue) return directValue;
        const normalizedKey = queryKey.toLowerCase();
        for (const [key, value] of Object.entries(entryQuery)) {
            if (key.toLowerCase() === normalizedKey) {
                return normalizeMetadataString(value);
            }
        }
        return null;
    };
    const readAttributionValue = (field: string, queryKey: string) => (
        normalizeMetadataString(attribution[field]) ||
        readQueryValue(queryKey)
    );
    const source = readAttributionValue('source', 'utm_source');
    const medium = readAttributionValue('medium', 'utm_medium');
    const campaign = readAttributionValue('campaign', 'utm_campaign');
    const term = readAttributionValue('term', 'utm_term');
    const content = readAttributionValue('content', 'utm_content');
    const campaignId = readAttributionValue('campaignId', 'utm_id');
    const sourcePlatform = readAttributionValue('sourcePlatform', 'utm_source_platform');
    const creativeFormat = readAttributionValue('creativeFormat', 'utm_creative_format');
    const marketingTactic = readAttributionValue('marketingTactic', 'utm_marketing_tactic');
    const referrerDomain =
        normalizeMetadataString(attribution.referrerDomain) ||
        hostnameFromUrl(attribution.referrer);
    const channel = normalizeMetadataString(attribution.channel, 128);
    const webReferral =
        referrerDomain ||
        normalizeMetadataString(source, 256) ||
        (channel === 'direct' ? 'Direct' : null);

    const updates: Record<string, string> = {};
    const assign = (key: typeof WEB_ATTRIBUTION_METADATA_KEYS[number], value: unknown, maxLength = 512) => {
        const normalized = normalizeMetadataString(value, maxLength);
        if (normalized) updates[key] = normalized;
    };

    assign('webReferral', webReferral);
    assign('webReferrer', attribution.referrer, 2048);
    assign('webReferrerDomain', referrerDomain);
    assign('webAttributionSource', source);
    assign('webAttributionMedium', medium);
    assign('webAttributionCampaign', campaign);
    assign('webAttributionTerm', term);
    assign('webAttributionContent', content);
    assign('webAttributionCampaignId', campaignId);
    assign('webAttributionSourcePlatform', sourcePlatform);
    assign('webAttributionCreativeFormat', creativeFormat);
    assign('webAttributionMarketingTactic', marketingTactic);
    assign('webAttributionChannel', channel);
    assign('webLandingRoute', attribution.landingRoute);
    assign('webEntryPath', attribution.entryPath);
    assign('webEntryUrl', attribution.entryUrl, 2048);
    assign('webNavigationType', attribution.navigationType, 128);
    assign('utm_id', campaignId);
    assign('utm_source', source);
    assign('utm_medium', medium);
    assign('utm_campaign', campaign);
    assign('utm_term', term);
    assign('utm_content', content);
    assign('utm_source_platform', sourcePlatform);
    assign('utm_creative_format', creativeFormat);
    assign('utm_marketing_tactic', marketingTactic);

    return updates;
}

export function buildDeviceMetadataUpdates(deviceInfo: any): Record<string, string | boolean> {
    const updates: Record<string, string | boolean> = {};
    const assign = (key: string, value: unknown, maxLength = 512) => {
        if (typeof value === 'boolean') {
            updates[key] = value;
            return;
        }
        if (value === null || value === undefined) return;
        const normalized = String(value).trim();
        if (normalized) updates[key] = normalized.slice(0, maxLength);
    };

    assign('browser', deviceInfo?.browser, 128);
    assign('browserVersion', deviceInfo?.browserVersion, 128);
    assign('os', deviceInfo?.os, 128);
    assign('osVersion', deviceInfo?.systemVersion || deviceInfo?.osVersion, 128);
    assign('networkType', deviceInfo?.networkType, 128);
    assign('effectiveConnectionType', deviceInfo?.effectiveConnectionType, 128);
    assign('connectionSaveData', deviceInfo?.connectionSaveData);
    assign('sdkVersion', normalizeIngestSdkVersion(deviceInfo?.sdkVersion), 50);
    // Integration family is independent of the session operating system.
    for (const key of ['sdkFamily', 'unityVersion', 'scriptingBackend', 'graphicsApi', 'renderPipeline', 'buildIdentifier']) {
        assign(key, deviceInfo?.[key], 128);
    }

    assign('appVersion', normalizeIngestAppVersion({
        platform: deviceInfo?.platform,
        os: deviceInfo?.os,
        appVersion: deviceInfo?.appVersion,
        sdkVersion: deviceInfo?.sdkVersion,
    }), 128);
    assign('userAgent', deviceInfo?.userAgent, 2048);

    return updates;
}

const DEVICE_INFO_SESSION_COLUMNS = ['appVersion', 'deviceModel', 'platform', 'deviceId', 'osVersion', 'sdkVersion'] as const;
type DeviceInfoSessionColumn = typeof DEVICE_INFO_SESSION_COLUMNS[number];

export type DeviceInfoSessionUpdate = {
    /** Columns (and the JSON metadata merge) to write, plus updated_at. */
    set: Record<string, unknown>;
    /** Row filter: the session id and "at least one written value differs". */
    where: ReturnType<typeof and>;
    /** Flat metadata keys merged by this write (empty when metadata is untouched). */
    metadataPatch: Record<string, string | boolean>;
};

/**
 * Plan the session row write for an events artifact's deviceInfo.
 *
 * Only values that differ from the session row the caller just loaded are
 * written, and the statement repeats that test in SQL (`IS DISTINCT FROM` per
 * column, `@>` for the flat metadata merge) so a row another writer already
 * brought up to date is not rewritten. Returns null when nothing differs: the
 * caller then issues no statement at all, and `updated_at` is left alone.
 *
 * `session.metadata` is optional. When the caller did not load it, the whole
 * metadata patch is sent and the SQL containment test alone decides.
 */
export function buildDeviceInfoSessionUpdate(
    sessionId: string,
    session: Partial<Record<DeviceInfoSessionColumn, unknown>> & { metadata?: unknown },
    deviceInfo: any,
    now: Date = new Date(),
): DeviceInfoSessionUpdate | null {
    const candidates: Partial<Record<DeviceInfoSessionColumn, unknown>> = {};
    const deviceAppVersion = normalizeIngestAppVersion({
        platform: deviceInfo?.platform,
        os: deviceInfo?.os,
        appVersion: deviceInfo?.appVersion,
        sdkVersion: deviceInfo?.sdkVersion,
    });
    if (deviceAppVersion) candidates.appVersion = deviceAppVersion;
    if (deviceInfo.model) candidates.deviceModel = deviceInfo.model;
    if (deviceInfo.platform) candidates.platform = deviceInfo.platform;
    if ((!session.deviceId || session.deviceId === '') && (deviceInfo.deviceId || deviceInfo.vendorId || deviceInfo.deviceHash)) {
        candidates.deviceId = deviceInfo.deviceId || deviceInfo.vendorId || deviceInfo.deviceHash;
    }
    if (deviceInfo.systemVersion) candidates.osVersion = deviceInfo.systemVersion;
    else if (deviceInfo.osVersion) candidates.osVersion = deviceInfo.osVersion;
    else if (deviceInfo.os && deviceInfo.os !== 'web') candidates.osVersion = deviceInfo.os;

    const fromDeviceInfo = normalizeIngestSdkVersion(deviceInfo.sdkVersion);
    if (fromDeviceInfo && !session.sdkVersion) {
        candidates.sdkVersion = fromDeviceInfo;
    }

    const set: Record<string, unknown> = {};
    const differs: Array<ReturnType<typeof sql>> = [];
    for (const column of DEVICE_INFO_SESSION_COLUMNS) {
        if (!(column in candidates)) continue;
        const value = candidates[column];
        if (session[column] === value) continue;
        set[column] = value;
        differs.push(sql`${sessions[column]} is distinct from ${value}`);
    }

    const deviceMetadataUpdates = buildDeviceMetadataUpdates(deviceInfo);
    const storedMetadata = session.metadata && typeof session.metadata === 'object' && !Array.isArray(session.metadata)
        ? session.metadata as Record<string, unknown>
        : null;
    const metadataPatch = storedMetadata
        ? Object.fromEntries(Object.entries(deviceMetadataUpdates).filter(([key, value]) => storedMetadata[key] !== value))
        : deviceMetadataUpdates;
    if (Object.keys(metadataPatch).length > 0) {
        const patchJson = JSON.stringify(metadataPatch);
        set.metadata = sql`${sessions.metadata} || ${patchJson}::jsonb`;
        differs.push(sql`not (${sessions.metadata} @> ${patchJson}::jsonb)`);
    }

    if (differs.length === 0) return null;

    set.updatedAt = now;
    return {
        set,
        where: and(eq(sessions.id, sessionId), or(...differs)),
        metadataPatch,
    };
}

const MOBILE_BATTERY_STATES = new Set(['charging', 'full', 'unplugged', 'unknown']);

export function normalizeBatteryLevelPercent(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return null;
    if (numeric < 0 || numeric > 100) return null;
    return Math.round(numeric);
}

function normalizeLegacyBatteryLevel(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return null;
    return normalizeBatteryLevelPercent(numeric >= 0 && numeric <= 1 ? numeric * 100 : numeric);
}

export function buildBatteryMetricUpdates(deviceInfo: any): Record<string, string | boolean | number> {
    const updates: Record<string, string | boolean | number> = {};
    const hasPercentField = deviceInfo?.batteryLevelPercent !== null
        && deviceInfo?.batteryLevelPercent !== undefined
        && deviceInfo?.batteryLevelPercent !== '';
    const level = hasPercentField
        ? normalizeBatteryLevelPercent(deviceInfo.batteryLevelPercent)
        : normalizeLegacyBatteryLevel(deviceInfo?.batteryLevel);
    if (level !== null) updates.batteryLevelPercent = level;

    if (typeof deviceInfo?.batteryState === 'string') {
        const state = deviceInfo.batteryState.trim().toLowerCase();
        if (MOBILE_BATTERY_STATES.has(state)) updates.batteryState = state;
    }
    if (typeof deviceInfo?.lowPowerModeEnabled === 'boolean') {
        updates.lowPowerModeEnabled = deviceInfo.lowPowerModeEnabled;
    }
    return updates;
}

function maxDate(current: Date | null, candidate: Date | null): Date | null {
    if (!candidate) return current;
    return !current || candidate.getTime() > current.getTime() ? candidate : current;
}

function minDate(current: Date | null, candidate: Date | null): Date | null {
    if (!candidate) return current;
    return !current || candidate.getTime() < current.getTime() ? candidate : current;
}

function capBackgroundSecondsToElapsed(
    backgroundSeconds: number,
    startedAt: Date | string | null | undefined,
    at: Date | null,
): number {
    const start = startedAt instanceof Date ? startedAt : startedAt ? new Date(String(startedAt)) : null;
    if (!start || !at || !Number.isFinite(start.getTime()) || !Number.isFinite(at.getTime())) {
        return backgroundSeconds;
    }
    const elapsedSeconds = Math.max(0, Math.round((at.getTime() - start.getTime()) / 1000));
    return Math.min(backgroundSeconds, elapsedSeconds);
}

export async function processEventsArtifact(
    job: any,
    session: any,
    metrics: any,
    projectId: string,
    data: Buffer,
    log: any,
    options: { recomputeMobileFrustrationCounts?: boolean } = {},
) {
    const decodedData = options.recomputeMobileFrustrationCounts === false
        ? await decodeArtifactBytes(data)
        : null;
    let networkRollup = decodedData
        ? await summarizeNativeNetworkArtifact(decodedData)?.catch((err) => {
            log.debug({ err }, 'Native event rollup failed');
            return null;
        })
        : null;
    let payload;
    if (networkRollup) {
        try {
            // Preserve the network rows' original indices, then run the complete
            // event processor on the retained events in their original order.
            payload = {
                deviceInfo: networkRollup.deviceInfo ? JSON.parse(networkRollup.deviceInfo) : null,
                events: networkRollup.remainingEvents ? JSON.parse(networkRollup.remainingEvents) : [],
            };
        } catch (err) {
            log.debug({ err }, 'Native event projection could not be parsed');
            networkRollup = null;
        }
    }
    payload ??= decodedData ? JSON.parse(decodedData.toString('utf8')) : parseMaybeGzippedJson(data);
    const eventsData = payload.events || [];
    const deviceInfo = payload.deviceInfo;
    // Update session metadata from device info
    if (deviceInfo) {
        const sessionUpdate = buildDeviceInfoSessionUpdate(job.sessionId, session, deviceInfo);
        if (sessionUpdate) {
            await db.update(sessions).set(sessionUpdate.set).where(sessionUpdate.where);
        }

        if (sessionUpdate?.set.deviceId) {
            // Device identity arrived after the row was created: stamp the visitor
            // ledger ordinal now (no-op if a concurrent path already did).
            session.deviceId = sessionUpdate.set.deviceId;
            await assignSessionVisitorById(job.sessionId, projectId);
        }

        const deviceMetricUpdates: Record<string, string | boolean | number> = buildBatteryMetricUpdates(deviceInfo);
        if (deviceInfo.networkType) {
            Object.assign(deviceMetricUpdates, {
                networkType: deviceInfo.networkType,
                cellularGeneration: deviceInfo.cellularGeneration,
                isConstrained: deviceInfo.isConstrained,
                isExpensive: deviceInfo.isExpensive,
            });
        }
        if (Object.keys(deviceMetricUpdates).length > 0) {
            await db.update(sessionMetrics)
                .set(deviceMetricUpdates)
                .where(eq(sessionMetrics.sessionId, job.sessionId));
        }
    }

    // Extract event metrics
    let touchCount = 0, scrollCount = 0, gestureCount = 0, inputCount = 0;
    let networkTotalCount = networkRollup?.totalCount ?? 0;
    let networkSuccessCount = networkRollup?.successCount ?? 0;
    let networkErrorCount = networkRollup?.errorCount ?? 0;
    let networkTotalDuration = networkRollup?.totalDuration ?? 0;
    let networkDurationCount = networkRollup?.durationCount ?? 0;
    let errorCount = 0, rageTapCount = 0, customEventCount = 0;
    let deadTapCount = 0;
    let appStartupTimeMs: number | null = null;
    let observedBackgroundTimeSeconds: number | null = null;
    let earliestClientEventAt = networkRollup ? new Date(networkRollup.startTime) : null;
    let latestClientEventAt = networkRollup ? new Date(networkRollup.endTime) : null;
    let latestSdkPauseTransition: SdkPauseTransition | null = null;
    const recentTaps: MobileTapPoint[] = [];
    const screenPath: string[] = [];
    const apiEndpointStatsDate = new Date().toISOString().split('T')[0];
    const clickHouseApiEndpointRows: ClickHouseApiEndpointEventRow[] = networkRollup?.rows.map((row) =>
        buildClickHouseApiEndpointEventRow({
            projectId,
            sessionId: job.sessionId,
            artifactId: job.artifactId,
            eventIndex: row.index,
            method: row.method,
            path: row.path,
            statusCode: row.statusCode,
            isError: row.isError,
            durationMs: row.duration,
            eventAt: new Date(row.timestamp),
            eventDate: apiEndpointStatsDate,
            region: 'unknown',
        })) ?? [];

    // Collect errors for batch insert
    const errorEvents: Array<{
        incidentId?: string;
        timestamp: Date;
        errorType: string;
        errorName: string;
        exceptionCategory?: string;
        source?: string;
        isHandled?: boolean;
        message: string;
        stack?: string;
        screenName?: string;
    }> = [];

    // Collect ANRs for batch insert
    const anrEvents: Array<{
        incidentId?: string;
        timestamp: Date;
        durationMs: number;
        threadState?: string;
        stackTrace?: string;
        rawThreadState?: string;
        screenName?: string;
    }> = [];

    // Track current screen for touch coordinate association
    let currentScreen: string | null = null;

    type HeatmapCoordinateFrame = {
        width: number;
        height: number;
        pageWidth: number | null;
        pageHeight: number | null;
        viewportWidth: number;
        viewportHeight: number;
        usesPageCoordinates: boolean;
    };

    // Screen touch heatmap data: screenName -> aggregated coordinate buckets and the largest observed frame dimensions.
    const screenHeatmapData: Record<string, {
        touchBuckets: Record<string, number>;
        rageTapBuckets: Record<string, number>;
        totalTouches: number;
        totalRageTaps: number;
        firstSeenMs: number | null; // Timestamp when this screen was first seen in this session
        pageWidth: number | null;
        pageHeight: number | null;
        viewportWidth: number | null;
        viewportHeight: number | null;
    }> = {};

    // Helper to bucket coordinates to grid cells (50 columns x 100 rows for fine-grained heatmaps)
    const bucketCoordinate = (x: number, y: number, frame: HeatmapCoordinateFrame): string => {
        // Normalize to 0-1 range
        const normX = Math.max(0, Math.min(1, x / frame.width));
        const normY = Math.max(0, Math.min(1, y / frame.height));
        // Bucket to fine grid (50 columns x 100 rows) for more precise heatmap data
        const bucketX = Math.floor(normX * 50) / 50;
        const bucketY = Math.floor(normY * 100) / 100;
        return `${bucketX.toFixed(2)},${bucketY.toFixed(2)}`;
    };

    const coercePositiveNumber = (value: unknown): number | null => {
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    };

    const coerceNumber = (value: unknown): number | null => {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : null;
    };

    const eventTimestampMs = (event: any): number | null => {
        const eventAt = coerceTimestampToDate(event?.timestamp);
        return eventAt ? Math.round(eventAt.getTime()) : null;
    };

    const normalizedScreenFromEvent = (event: any): string | null => {
        const rawScreenName =
            event?.screen ||
            event?.screenName ||
            event?.payload?.screenName ||
            event?.payload?.name ||
            event?.payload?.route;
        if (!rawScreenName) return null;
        return normalizeHeatmapScreenName(String(rawScreenName));
    };

    const ensureHeatmapStats = (screenName: string, firstSeenMs: number | null) => {
        if (!screenHeatmapData[screenName]) {
            screenHeatmapData[screenName] = {
                touchBuckets: {},
                rageTapBuckets: {},
                totalTouches: 0,
                totalRageTaps: 0,
                firstSeenMs,
                pageWidth: null,
                pageHeight: null,
                viewportWidth: null,
                viewportHeight: null,
            };
        } else if (!screenHeatmapData[screenName].firstSeenMs && firstSeenMs) {
            screenHeatmapData[screenName].firstSeenMs = firstSeenMs;
        }
        return screenHeatmapData[screenName];
    };

    const recordScreenSeen = (screenName: string | null, firstSeenMs: number | null): string | null => {
        if (!screenName) return null;
        if (screenPath.length === 0 || screenPath[screenPath.length - 1] !== screenName) {
            screenPath.push(screenName);
        }
        currentScreen = screenName;
        ensureHeatmapStats(screenName, firstSeenMs);
        return screenName;
    };

    const getCoordinateFrame = (event: any): HeatmapCoordinateFrame => {
        const viewportWidth = coercePositiveNumber(
            event?.viewportWidth ??
            event?.payload?.viewportWidth ??
            deviceInfo?.viewportWidth ??
            deviceInfo?.screenWidth ??
            375
        ) ?? 375;
        const viewportHeight = coercePositiveNumber(
            event?.viewportHeight ??
            event?.payload?.viewportHeight ??
            deviceInfo?.viewportHeight ??
            deviceInfo?.screenHeight ??
            812
        ) ?? 812;
        const documentWidth = coercePositiveNumber(event?.documentWidth ?? event?.payload?.documentWidth);
        const documentHeight = coercePositiveNumber(event?.documentHeight ?? event?.payload?.documentHeight);
        const scrollX = coerceNumber(event?.scrollX ?? event?.payload?.scrollX) ?? 0;
        const scrollY = coerceNumber(event?.scrollY ?? event?.payload?.scrollY) ?? 0;
        const hasDocumentFrame = Boolean(documentWidth && documentHeight);
        const usesPageCoordinates = Boolean(
            hasDocumentFrame &&
            (
                (documentWidth ?? 0) > viewportWidth * 1.02 ||
                (documentHeight ?? 0) > viewportHeight * 1.02 ||
                scrollX > 0 ||
                scrollY > 0
            )
        );

        return {
            width: usesPageCoordinates ? documentWidth! : viewportWidth,
            height: usesPageCoordinates ? documentHeight! : viewportHeight,
            pageWidth: usesPageCoordinates ? documentWidth : null,
            pageHeight: usesPageCoordinates ? documentHeight : null,
            viewportWidth,
            viewportHeight,
            usesPageCoordinates,
        };
    };

    const updateHeatmapFrameStats = (
        stats: (typeof screenHeatmapData)[string],
        frame: HeatmapCoordinateFrame,
    ) => {
        stats.viewportWidth = Math.max(stats.viewportWidth ?? 0, Math.round(frame.viewportWidth));
        stats.viewportHeight = Math.max(stats.viewportHeight ?? 0, Math.round(frame.viewportHeight));
        if (frame.usesPageCoordinates && frame.pageWidth && frame.pageHeight) {
            stats.pageWidth = Math.max(stats.pageWidth ?? 0, Math.round(frame.pageWidth));
            stats.pageHeight = Math.max(stats.pageHeight ?? 0, Math.round(frame.pageHeight));
        }
    };

    const addHeatmapTouch = (
        screenName: string | null,
        x: unknown,
        y: unknown,
        event: any,
        isRageTap: boolean,
        firstSeenMs: number | null,
    ) => {
        if (!screenName) return;
        const tapX = Number(x);
        const tapY = Number(y);
        if (!Number.isFinite(tapX) || !Number.isFinite(tapY) || tapX < 0 || tapY < 0) return;

        const frame = getCoordinateFrame(event);
        const scrollX = frame.usesPageCoordinates ? (coerceNumber(event?.scrollX ?? event?.payload?.scrollX) ?? 0) : 0;
        const scrollY = frame.usesPageCoordinates ? (coerceNumber(event?.scrollY ?? event?.payload?.scrollY) ?? 0) : 0;
        const bucket = bucketCoordinate(tapX + scrollX, tapY + scrollY, frame);
        const stats = ensureHeatmapStats(screenName, firstSeenMs);
        updateHeatmapFrameStats(stats, frame);
        stats.touchBuckets[bucket] = (stats.touchBuckets[bucket] || 0) + 1;
        stats.totalTouches++;

        if (isRageTap) {
            stats.rageTapBuckets[bucket] = (stats.rageTapBuckets[bucket] || 0) + 1;
            stats.totalRageTaps++;
        }
    };

    for (let eventIndex = 0; eventIndex < eventsData.length; eventIndex++) {
        const event = eventsData[eventIndex];
        const eventAt = coerceTimestampToDate(event.timestamp);
        earliestClientEventAt = minDate(earliestClientEventAt, eventAt);
        latestClientEventAt = maxDate(latestClientEventAt, eventAt);

        const type = (event.type || '').toLowerCase();
        const gestureType = (event.gestureType || '').toLowerCase();
        const rageEligible = event.rageEligible !== false && event.properties?.rageEligible !== false;
        // Input during a marked gameplay interval is game input: it counts as
        // activity but never as frustration or heatmap evidence.
        const inGameplay = isGameplayTelemetryEvent(event);
        if (!rageEligible || inGameplay) recentTaps.length = 0;

        const rawPauseTransition = extractSdkPauseTransitionFromEvent(event);
        const pauseTransition = rawPauseTransition
            ? normalizeSdkPauseTransition({
                occurredAt: rawPauseTransition.occurredAt.getTime(),
                pauseId: rawPauseTransition.pauseId,
                paused: rawPauseTransition.paused,
                session,
            })
            : null;
        if (
            pauseTransition
            && shouldApplySdkPauseTransition(
                latestSdkPauseTransition?.occurredAt,
                pauseTransition.occurredAt,
                latestSdkPauseTransition
                    ? {
                        existingPaused: latestSdkPauseTransition.paused,
                        incomingPaused: pauseTransition.paused,
                        samePauseId: latestSdkPauseTransition.pauseId === pauseTransition.pauseId,
                    }
                    : undefined,
            )
        ) {
            latestSdkPauseTransition = pauseTransition;
        }

        // Native cores send navigation; Unity sends screen_view.
        if (type === 'navigation' || type === 'screen_view' || type === 'screen_change') {
            recordScreenSeen(normalizedScreenFromEvent(event), eventTimestampMs(event));
        }

        if (type === 'motion' || type === 'scroll_motion' || type === 'pan_motion') {
            if (type.includes('scroll')) scrollCount++;
        } else if (type === 'touch' || type === 'tap' || type === 'click' || gestureType === 'tap' || gestureType === 'single_tap') {
            touchCount++;
            // Do not let already-shipped Swift 0.2.x / RN 1.2.x keyboard taps
            // seed rage clusters when those binaries talk to newer backends.
            const isKeyboardTap = isKeyboardAreaEventForIngest(event);
            const firstSeenMs = eventTimestampMs(event);
            const touchScreen = recordScreenSeen(normalizedScreenFromEvent(event), firstSeenMs) || currentScreen;
            const tapX = event.x || event.touches?.[0]?.x || 0;
            const tapY = event.y || event.touches?.[0]?.y || 0;
            const tapTime = event.timestamp || 0;

            if (isKeyboardTap || inGameplay) {
                recentTaps.length = 0;
            } else {
                // Match native-package rage semantics for older tap-only
                // Swift 0.2.x / RN 1.2.x uploads: 3 nearby taps within 1s.
                const isRageTap = rageEligible && registerTapForIngestRageInference(recentTaps, { x: tapX, y: tapY, timestamp: tapTime });
                if (isRageTap) rageTapCount++;

                // Record touch coordinate for heatmap (if we have a current screen)
                addHeatmapTouch(touchScreen, tapX, tapY, event, isRageTap, firstSeenMs);
            }
        } else if (type === 'scroll') {
            scrollCount++;
        } else if (type === 'gesture') {
            gestureCount++;
            // Native packages may upload explicit `gestureType: rage_tap` or
            // older inferred tap streams. Handle explicit frustration first so
            // new SDKs are counted directly and old SDKs still use inference.
            const isKeyboardGesture = isKeyboardAreaEventForIngest(event);
            const frustrationTapKind = getFrustrationTapKindForIngest(event);
            const firstSeenMs = eventTimestampMs(event);
            const gestureScreen = recordScreenSeen(normalizedScreenFromEvent(event), firstSeenMs) || currentScreen;
            const isTapLikeGesture = gestureType === 'tap' || gestureType === 'single_tap' || gestureType === 'double_tap' ||
                gestureType === 'long_press' || gestureType.includes('tap');

            if (frustrationTapKind) {
                if (isTapLikeGesture) touchCount++;
                if (isKeyboardGesture || inGameplay) {
                    recentTaps.length = 0;
                } else {
                    if (frustrationTapKind === 'rage_tap') rageTapCount++;
                    else deadTapCount++;

                    const firstTouch = Array.isArray(event.touches) && event.touches.length > 0 ? event.touches[0] : null;
                    const tapX = firstTouch?.x ?? event.x ?? 0;
                    const tapY = firstTouch?.y ?? event.y ?? 0;
                    addHeatmapTouch(gestureScreen, tapX, tapY, event, frustrationTapKind === 'rage_tap', firstSeenMs);
                }
            } else if (gestureType.includes('scroll') || gestureType.includes('swipe')) {
                scrollCount++;
            }
            // Extract touch coordinates from gesture events (iOS SDK sends touches in the touches array)
            // This is critical for heatmap data - gestures with tap-like types have coordinate data
            if (!frustrationTapKind && isTapLikeGesture) {
                touchCount++;
                // Extract coordinates from the touches array
                const touches = event.touches || [];
                if (Array.isArray(touches) && touches.length > 0) {
                    for (const touch of touches) {
                        const tapX = touch.x || 0;
                        const tapY = touch.y || 0;
                        const tapTime = touch.timestamp || event.timestamp || 0;

                        if (isKeyboardGesture || inGameplay) {
                            recentTaps.length = 0;
                        } else if (gestureScreen) {
                            // Track for old native tap streams that did not
                            // emit explicit rage_tap events. See utility docs.
                            const isRageTap = rageEligible && registerTapForIngestRageInference(recentTaps, { x: tapX, y: tapY, timestamp: tapTime });
                            if (isRageTap) {
                                rageTapCount++;
                            }
                            addHeatmapTouch(gestureScreen, tapX, tapY, event, isRageTap, firstSeenMs);
                        }
                    }
                } else {
                    // Fallback: try to get coordinates from event directly
                    const tapX = event.x || 0;
                    const tapY = event.y || 0;
                    if (!isKeyboardGesture && !inGameplay) {
                        addHeatmapTouch(gestureScreen, tapX, tapY, event, false, firstSeenMs);
                    }
                }
            }
        } else if (type === 'rage_tap' || type === 'rage_click') {
            if (isKeyboardAreaEventForIngest(event) || inGameplay) {
                recentTaps.length = 0;
                continue;
            }
            rageTapCount++;
            // Also record rage tap coordinates for heatmap
            const firstSeenMs = eventTimestampMs(event);
            const rageScreen = recordScreenSeen(normalizedScreenFromEvent(event), firstSeenMs) || currentScreen;
            const tapX = event.x || event.touches?.[0]?.x || 0;
            const tapY = event.y || event.touches?.[0]?.y || 0;
            addHeatmapTouch(rageScreen, tapX, tapY, event, true, firstSeenMs);
        } else if (type === 'dead_tap' || gestureType === 'dead_tap') {
            if (isKeyboardAreaEventForIngest(event) || inGameplay) {
                recentTaps.length = 0;
                continue;
            }
            deadTapCount++;
        } else if (type === 'api_call' || type === 'network_request') {
            const path = getNetworkEventAnalyticsPath(event);
            if (path === null) continue;
            const method = event.method || 'GET';

            networkTotalCount++;
            if (event.duration && typeof event.duration === 'number') {
                networkTotalDuration += event.duration;
                networkDurationCount++;
            }
            const parsedStatusCode = Number(event.statusCode);
            const hasNumericStatusCode = Number.isFinite(parsedStatusCode);
            const isError = event.success === false || (hasNumericStatusCode && parsedStatusCode >= 400);
            if (event.success === true || (hasNumericStatusCode && parsedStatusCode >= 200 && parsedStatusCode < 400)) {
                networkSuccessCount++;
            } else if (isError) {
                networkErrorCount++;
            }

            if (path) {
                clickHouseApiEndpointRows.push(buildClickHouseApiEndpointEventRow({
                    projectId,
                    sessionId: job.sessionId,
                    artifactId: job.artifactId,
                    eventIndex,
                    method,
                    path,
                    statusCode: hasNumericStatusCode ? parsedStatusCode : 0,
                    isError,
                    durationMs: Number(event.duration || 0),
                    eventAt,
                    eventDate: apiEndpointStatsDate,
                    region: 'unknown',
                }));
            }
        } else if (type === 'error' || type === 'resource_error') {
            errorCount++;
            // Collect error details for batch insert
            const errorName = event.name || (type === 'resource_error' ? 'ResourceError' : 'Error');
            const errorMessage = event.message || 'Unknown error';
            // Native and C# type names nearly all end in "Exception", so the name alone
            // cannot mark one unhandled when the SDK says the app handled it.
            const errorType = type === 'resource_error' ? 'resource_error'
                : errorName === 'UnhandledRejection' ? 'promise_rejection'
                    : errorName.includes('Exception') && event.handled !== true ? 'unhandled_exception'
                        : 'js_error';
            errorEvents.push({
                incidentId: normalizeStabilityIncidentId(event.incidentId) || undefined,
                timestamp: new Date(event.timestamp || Date.now()),
                errorType,
                errorName,
                exceptionCategory: typeof event.exceptionCategory === 'string' ? event.exceptionCategory : undefined,
                source: typeof event.source === 'string' ? event.source : undefined,
                isHandled: typeof event.handled === 'boolean' ? event.handled : undefined,
                message: errorMessage,
                stack: event.stack,
                // SDKs that batch small artifacts (Unity) send the screen with the error.
                screenName: normalizedScreenFromEvent(event) || currentScreen || undefined,
            });
        } else if (type === 'anr' || type === 'long_task' || type === 'ui_freeze') {
            const durationMs = Math.max(0, Math.round(Number(event.durationMs) || 0));
            const threadState = typeof event.threadState === 'string' ? event.threadState : '';
            const isWebLongTask =
                deviceInfo?.platform === 'web' &&
                (type === 'long_task' || threadState === 'main_thread_long_task');

            if (isWebLongTask) {
                continue;
            }

            const stackTrace = resolveAnrStackTrace({
                threadState: event.threadState,
                stack: event.stack,
            });
            anrEvents.push({
                incidentId: normalizeStabilityIncidentId(event.incidentId) || undefined,
                timestamp: new Date(event.timestamp || Date.now()),
                durationMs: durationMs || 5000,
                threadState: stackTrace || event.threadState || 'blocked',
                stackTrace: stackTrace || undefined,
                rawThreadState: typeof event.threadState === 'string' ? event.threadState : undefined,
                screenName: normalizedScreenFromEvent(event) || currentScreen || undefined,
            });
        } else if (['keyboard_typing', 'keyboard_show', 'keyboard_hide', 'input', 'text_input'].includes(type)) {
            inputCount++;
        } else if (type === 'custom') {
            customEventCount++;
        } else if (type === 'app_startup') {
            // Extract app startup time
            const durationMs = Number(event.durationMs ?? event.duration ?? event.payload?.durationMs);
            if (Number.isFinite(durationMs) && durationMs > 0) {
                // Store in updates - will be applied to session_metrics
                appStartupTimeMs = Math.round(durationMs);
                log.info({ appStartupTimeMs, platform: event.platform }, 'Captured app startup time');
            }
        } else if (type === 'app_foreground') {
            const totalBackgroundSeconds = extractCumulativeBackgroundSeconds(event);
            if (totalBackgroundSeconds !== null) {
                const cappedBackgroundSeconds = capBackgroundSecondsToElapsed(
                    totalBackgroundSeconds,
                    session.startedAt,
                    eventAt,
                );
                observedBackgroundTimeSeconds = Math.max(
                    observedBackgroundTimeSeconds ?? 0,
                    cappedBackgroundSeconds,
                );
            } else {
                const durationBackgroundSeconds = extractBackgroundDurationSeconds(event);
                if (durationBackgroundSeconds !== null) {
                    const cumulativeBackgroundSeconds = (observedBackgroundTimeSeconds ?? 0) + durationBackgroundSeconds;
                    const cappedBackgroundSeconds = capBackgroundSecondsToElapsed(
                        cumulativeBackgroundSeconds,
                        session.startedAt,
                        eventAt,
                    );
                    observedBackgroundTimeSeconds = Math.max(
                        observedBackgroundTimeSeconds ?? 0,
                        cappedBackgroundSeconds,
                    );
                }
            }
        } else if (type === 'user_identity_changed') {
            const identityChange = extractSessionIdentityChange(event);
            if (identityChange.type === 'clear') {
                await db.update(sessions)
                    .set({ userDisplayId: null, anonymousDisplayId: null, updatedAt: new Date() })
                    .where(eq(sessions.id, job.sessionId));
                log.info('Session identity cleared from user_identity_changed event');
            } else if (identityChange.type === 'anonymous') {
                await db.update(sessions)
                    .set({ anonymousDisplayId: identityChange.anonymousDisplayId, userDisplayId: null, updatedAt: new Date() })
                    .where(eq(sessions.id, job.sessionId));
                log.info({ anonymousId: identityChange.anonymousDisplayId }, 'Session anonymousId updated from user_identity_changed event');
                // Device-first ledger key: a user/anon id only keys the visitor when no device id exists.
                if (!session.deviceId) await assignSessionVisitorById(job.sessionId, projectId);
            } else if (identityChange.type === 'user') {
                await db.update(sessions)
                    .set({ userDisplayId: identityChange.userDisplayId, anonymousDisplayId: null, updatedAt: new Date() })
                    .where(eq(sessions.id, job.sessionId));
                log.info({ userId: identityChange.userDisplayId }, 'Session userId updated from user_identity_changed event');
                if (!session.deviceId) await assignSessionVisitorById(job.sessionId, projectId);
            }
        }
    }

    if (latestSdkPauseTransition && sessionAcceptsSdkPauseTransition(session)) {
        const applied = await applySdkPauseTransition(job.sessionId, latestSdkPauseTransition);
        log.info({
            applied,
            pauseId: latestSdkPauseTransition.pauseId,
            paused: latestSdkPauseTransition.paused,
        }, 'Applied SDK pause state from durable events artifact');
    }

    // Update session metrics
    const existingMetrics = metrics || { touchCount: 0, scrollCount: 0, gestureCount: 0, inputCount: 0, rageTapCount: 0, deadTapCount: 0, apiTotalCount: 0, apiSuccessCount: 0, apiErrorCount: 0, errorCount: 0, customEventCount: 0, apiAvgResponseMs: 0, screensVisited: [] };

    const artifactFrustrationCounts = {
        rageTapCount,
        deadTapCount,
    };
    const canonicalMobileFrustrationCounts = options.recomputeMobileFrustrationCounts === false
        ? null
        : (
            shouldTrustClientFrustrationCountsForPlatform(session.platform)
                ? null
                : await recomputeCanonicalMobileFrustrationCounts({
                    sessionId: job.sessionId,
                    projectId,
                    currentArtifactId: job.artifactId,
                    currentEvents: eventsData,
                    log,
                })
        );
    const mergedFrustrationCounts = canonicalMobileFrustrationCounts
        ?? mergeEventArtifactFrustrationCounts(existingMetrics, artifactFrustrationCounts);

    const updates: any = {
        touchCount: (existingMetrics.touchCount || 0) + touchCount,
        scrollCount: (existingMetrics.scrollCount || 0) + scrollCount,
        gestureCount: (existingMetrics.gestureCount || 0) + gestureCount,
        inputCount: (existingMetrics.inputCount || 0) + inputCount,
        rageTapCount: mergedFrustrationCounts.rageTapCount,
        deadTapCount: mergedFrustrationCounts.deadTapCount,
        apiTotalCount: (existingMetrics.apiTotalCount || 0) + networkTotalCount,
        apiSuccessCount: (existingMetrics.apiSuccessCount || 0) + networkSuccessCount,
        apiErrorCount: (existingMetrics.apiErrorCount || 0) + networkErrorCount,
        errorCount: (existingMetrics.errorCount || 0) + errorCount,
        customEventCount: (existingMetrics.customEventCount || 0) + customEventCount,
    };
    if (canonicalMobileFrustrationCounts) {
        updates.frustrationCountsVersion = MOBILE_FRUSTRATION_COUNTS_VERSION;
    }

    if (networkDurationCount > 0) {
        const currentTotalCalls = existingMetrics.apiTotalCount || 0;
        const currentAvg = existingMetrics.apiAvgResponseMs || 0;
        const currentTotalDuration = currentAvg * currentTotalCalls;
        const newTotalDuration = currentTotalDuration + networkTotalDuration;
        const newTotalCalls = currentTotalCalls + networkDurationCount;
        updates.apiAvgResponseMs = newTotalDuration / newTotalCalls;
    }



    // Store app startup time if captured
    if (appStartupTimeMs !== null) {
        updates.appStartupTimeMs = appStartupTimeMs;
    }

    const normalizedScreenPath = normalizeScreenPath(screenPath, { maxLength: MAX_SCREEN_PATH_LENGTH });
    if (normalizedScreenPath.length > 0) {
        const existingScreens = (existingMetrics.screensVisited as string[]) || [];
        updates.screensVisited = mergeScreenPaths(existingScreens, normalizedScreenPath, MAX_SCREEN_PATH_LENGTH);
    }

    // Compute UX score
    let uxScore = 100;
    uxScore -= Math.min(updates.rageTapCount * 15, 45);
    uxScore -= Math.min(updates.deadTapCount * 8, 24);
    uxScore -= Math.min(updates.errorCount * 10, 30);
    uxScore -= Math.min(updates.apiErrorCount * 5, 20);
    uxScore += Math.min((updates.touchCount || 0) + (updates.scrollCount || 0), 10);
    uxScore = Math.max(0, Math.min(100, Math.round(uxScore)));

    const interactionScore = Math.min(100, updates.touchCount * 2 + updates.scrollCount * 2 + updates.gestureCount * 3);
    const screensForScore = (updates.screensVisited as string[]) || (existingMetrics.screensVisited as string[]) || [];
    const explorationScore = Math.min(100, getUniqueScreenCount(screensForScore) * 20);

    updates.uxScore = uxScore;
    updates.interactionScore = interactionScore;
    updates.explorationScore = explorationScore;

    // Track artifact size
    updates.eventsSizeBytes = (existingMetrics.eventsSizeBytes || 0) + data.length;

    await db.update(sessionMetrics).set(updates).where(eq(sessionMetrics.sessionId, job.sessionId));

    await writeApiEndpointEventsToClickHouse({
        artifactId: job.artifactId,
        rows: clickHouseApiEndpointRows,
    });

    // Batch upsert screen touch heatmap data
    if (Object.keys(screenHeatmapData).length > 0) {
        const sessionDate = new Date().toISOString().split('T')[0];
        const clickHouseHeatmapRows = [];
        for (const [screenName, heatmapStats] of Object.entries(screenHeatmapData)) {
            if (heatmapStats.totalTouches > 0 || heatmapStats.totalRageTaps > 0) {
                clickHouseHeatmapRows.push(...buildClickHouseScreenHeatmapDailyRollupRows({
                    projectId,
                    date: sessionDate,
                    screenName,
                    touchBuckets: heatmapStats.touchBuckets,
                    rageTapBuckets: heatmapStats.rageTapBuckets,
                    screenFirstSeenMs: heatmapStats.firstSeenMs,
                    pageWidth: heatmapStats.pageWidth,
                    pageHeight: heatmapStats.pageHeight,
                    viewportWidth: heatmapStats.viewportWidth,
                    viewportHeight: heatmapStats.viewportHeight,
                    source: 'event_artifact',
                }));
            }
        }
        await writeScreenHeatmapDailyRollupsToClickHouse({
            artifactId: job.artifactId,
            rows: clickHouseHeatmapRows,
        });
        log.debug({ screenCount: Object.keys(screenHeatmapData).length }, 'Screen touch heatmap data saved');
    }

    // Batch insert errors into errors table
    if (errorEvents.length > 0) {
        for (const errorEvent of errorEvents) {
            // Create fingerprint for grouping similar errors
            const canonicalErrorName = errorEvent.exceptionCategory || errorEvent.errorName;
            const fingerprintData = `${projectId}:${canonicalErrorName}:${errorEvent.message} `;
            const fingerprint = createHash('sha256').update(fingerprintData).digest('hex').slice(0, 64);

            const [insertedError] = await db.insert(errors).values({
                sessionId: job.sessionId,
                projectId,
                incidentId: errorEvent.incidentId,
                timestamp: errorEvent.timestamp,
                errorType: errorEvent.errorType,
                errorName: errorEvent.errorName,
                exceptionCategory: errorEvent.exceptionCategory,
                source: errorEvent.source,
                isHandled: errorEvent.isHandled,
                message: errorEvent.message,
                stack: errorEvent.stack,
                screenName: errorEvent.screenName || undefined,
                deviceModel: deviceInfo?.model ?? 'unknown',
                osVersion: deviceInfo?.systemVersion || deviceInfo?.osVersion || 'unknown',
                appVersion: deviceInfo?.appVersion ?? 'unknown',
                fingerprint,
                status: 'open',
            }).onConflictDoNothing().returning({ id: errors.id });
            if (!insertedError) continue;

            // Track as an issue for the Issues Feed
            trackErrorAsIssue({
                projectId,
                errorName: canonicalErrorName,
                message: errorEvent.message,
                errorType: errorEvent.errorType,
                isHandled: errorEvent.isHandled,
                stack: errorEvent.stack,
                screenName: errorEvent.screenName,
                timestamp: errorEvent.timestamp,
                sessionId: job.sessionId,
                deviceModel: deviceInfo?.model,
                osVersion: deviceInfo?.systemVersion || deviceInfo?.osVersion,
                appVersion: deviceInfo?.appVersion,
                fingerprint,
                userId: await resolveIssueUserId(projectId, session),
            }).catch(() => { }); // Fire and forget
        }
        log.debug({ errorCount: errorEvents.length }, 'Error events saved to errors table');
    }

    // Batch insert ANRs into anrs table
    if (anrEvents.length > 0) {
        let insertedAnrCount = 0;
        for (const anrEvent of anrEvents) {
            const deviceMetadata = mergeAnrDeviceMetadata({
                platform: deviceInfo?.platform || session.platform,
                model: deviceInfo?.model || session.deviceModel,
                deviceModel: deviceInfo?.model || session.deviceModel,
                osVersion: deviceInfo?.systemVersion || deviceInfo?.osVersion || session.osVersion,
                appVersion: deviceInfo?.appVersion || session.appVersion,
                sdkVersion: deviceInfo?.sdkVersion || session.sdkVersion,
                screenName: anrEvent.screenName,
            }, anrEvent.stackTrace || anrEvent.threadState || null, anrEvent.rawThreadState);
            const persisted = await persistAnrOccurrence({
                sessionId: job.sessionId,
                projectId,
                incidentId: anrEvent.incidentId,
                timestamp: anrEvent.timestamp,
                durationMs: anrEvent.durationMs,
                threadState: anrEvent.threadState || null,
                deviceMetadata,
                status: 'open',
                occurrenceCount: 1,
            });
            if (!persisted.inserted) continue;
            insertedAnrCount += 1;

            trackANRAsIssue({
                projectId,
                durationMs: anrEvent.durationMs,
                stackTrace: anrEvent.stackTrace || anrEvent.threadState,
                timestamp: anrEvent.timestamp,
                sessionId: job.sessionId,
                deviceModel: deviceInfo?.model,
                osVersion: deviceInfo?.systemVersion || deviceInfo?.osVersion,
                appVersion: deviceInfo?.appVersion,
                userId: await resolveIssueUserId(projectId, session),
            }).catch(() => { }); // Fire and forget
        }

        // Update ANR count in session metrics
        await db.update(sessionMetrics)
            .set({ anrCount: sql`COALESCE(${sessionMetrics.anrCount}, 0) + ${insertedAnrCount}` })
            .where(eq(sessionMetrics.sessionId, job.sessionId));

        log.debug({ anrCount: insertedAnrCount, receivedAnrCount: anrEvents.length }, 'ANR events saved to anrs table');
    }

    // Process custom events and metadata
    const customEventsForStorage: any[] = [];
    const gameplayMarkersForStorage: any[] = [];
    const metadataUpdates: Record<string, any> = {};

    for (const event of eventsData) {
        const type = (event.type || '').toLowerCase();
        const eventName = (event.name || '').toLowerCase();

        if (type === 'session_start') {
            Object.assign(metadataUpdates, buildWebAttributionMetadata(event));
        }

        // Native SDK sends metadata as: {type: "custom", name: "$user_property", payload: "{...}"}
        // Also handle if sent directly as type: "$user_property"
        if (type === '$user_property' || eventName === '$user_property') {
            let props = event.properties || event.payload || {};
            // Native SDK sends payload as JSON string — parse it
            if (typeof props === 'string') {
                try { props = JSON.parse(props); } catch { props = {}; }
            }
            if (props.key && props.value !== undefined) {
                metadataUpdates[props.key] = props.value;
            } else {
                // Filter out internal fields before merging
                const rest = { ...props };
                delete rest.key;
                delete rest.value;
                Object.assign(metadataUpdates, rest);
            }
        }
        else if (isGameplayMarkerEvent(event)) {
            gameplayMarkersForStorage.push(event);
        }
        else if (type === 'custom' || (![
            'navigation', 'screen_view', 'motion', 'scroll_motion', 'pan_motion',
            'touch', 'tap', 'scroll', 'gesture', 'rage_tap', 'dead_tap',
            'api_call', 'network_request', 'error', 'anr',
            'keyboard_typing', 'keyboard_show', 'keyboard_hide', 'input', 'text_input',
            'app_startup', 'user_identity_changed', 'app_foreground', 'app_background', 'session_start'
        ].includes(type) && !type.startsWith('$') && !eventName.startsWith('$'))) {
            customEventsForStorage.push(event);
        }
    }

    if (customEventsForStorage.length > 0 || gameplayMarkersForStorage.length > 0 || Object.keys(metadataUpdates).length > 0) {
        try {
            const updates: any = {};

            if (customEventsForStorage.length > 0 || gameplayMarkersForStorage.length > 0) {
                // Gameplay markers keep headroom past the custom-event cap: a long
                // session's periodic events must not hide where play started or ended.
                updates.events = sql`
                    CASE 
                        WHEN jsonb_typeof(${sessions.events}) = 'array' THEN
                            (CASE WHEN jsonb_array_length(${sessions.events}) < ${SESSION_CUSTOM_EVENT_CAP}
                                THEN ${sessions.events} || ${JSON.stringify(customEventsForStorage)}::jsonb
                                ELSE ${sessions.events}
                            END)
                            || (CASE WHEN jsonb_array_length(${sessions.events}) < ${SESSION_GAMEPLAY_MARKER_CAP}
                                THEN ${JSON.stringify(gameplayMarkersForStorage)}::jsonb
                                ELSE '[]'::jsonb
                            END)
                        ELSE ${sessions.events}
                    END
                `;
            }

            if (Object.keys(metadataUpdates).length > 0) {
                updates.metadata = sql`${sessions.metadata} || ${JSON.stringify(metadataUpdates)}::jsonb`;
                const webReferralForColumn = normalizeMetadataString(metadataUpdates.webReferral, 255);
                if (webReferralForColumn) {
                    updates.webReferral = webReferralForColumn;
                }
            }

            if (Object.keys(updates).length > 0) {
                updates.updatedAt = new Date();
            }

            await db.update(sessions)
                .set(updates)
                .where(eq(sessions.id, job.sessionId));

            log.debug({
                customEventsCount: customEventsForStorage.length,
                metadataKeysCount: Object.keys(metadataUpdates).length
            }, 'Updated session custom events and metadata');
        } catch (err) {
            log.error({ err }, 'Failed to update session custom events and metadata');
        }
    }

    if (observedBackgroundTimeSeconds !== null) {
        const mergedBackgroundSeconds = sql<number>`
            GREATEST(COALESCE(${sessions.backgroundTimeSeconds}, 0), ${observedBackgroundTimeSeconds})
        `;
        const elapsedSeconds = sql<number>`
            ROUND(EXTRACT(EPOCH FROM (${sessions.endedAt} - ${sessions.startedAt})))::int
        `;

        await db.update(sessions)
            .set({
                backgroundTimeSeconds: mergedBackgroundSeconds,
                durationSeconds: sql`
                    CASE
                        WHEN ${sessions.endedAt} IS NOT NULL THEN
                            GREATEST(1, ${elapsedSeconds} - ${mergedBackgroundSeconds})
                        ELSE ${sessions.durationSeconds}
                    END
                `,
                updatedAt: new Date(),
            })
            .where(eq(sessions.id, job.sessionId));
    }

    if (earliestClientEventAt || latestClientEventAt) {
        await db.update(recordingArtifacts)
            .set({
                startTime: earliestClientEventAt?.getTime() ?? null,
                endTime: latestClientEventAt?.getTime() ?? null,
            })
            .where(eq(recordingArtifacts.id, job.artifactId));
    }

    log.debug({
        eventsCount: networkRollup?.eventCount ?? eventsData.length,
        nativeNetworkRollup: Boolean(networkRollup),
        touchCount,
        rageTapCount,
    }, 'Events artifact processed');
}
