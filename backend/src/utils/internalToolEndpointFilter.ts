import { type SQL, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { isStaticAssetEndpointPath } from './apiEndpointNormalization.js';

const DEFAULT_REJOURNEY_API_HOSTS = ['api.rejourney.co'];
const INTERNAL_ENDPOINT_PREFIXES = ['/api/ingest', '/upload/artifacts'];

function toPathOnly(endpoint: string): string {
    const trimmed = endpoint.trim().toLowerCase();
    if (!trimmed) return '';

    const withoutMethod = trimmed.replace(/^(get|post|put|patch|delete|options|head)\s+/, '');

    try {
        return new URL(withoutMethod).pathname.toLowerCase();
    } catch {
        return withoutMethod.split('?')[0];
    }
}

function isInternalRejourneyPath(path: string): boolean {
    return INTERNAL_ENDPOINT_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

function parseExtraApiHosts(): string[] {
    const raw = process.env.RJ_INTERNAL_API_HOSTS?.trim();
    if (!raw) return [];
    return raw
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
}

/** Hostnames used by the ReJourney backend (ingest, device auth, etc.). */
export function isRejourneyConfiguredApiHost(host: string): boolean {
    const h = host.toLowerCase().replace(/\.$/, '');
    if (!h) return false;
    if (DEFAULT_REJOURNEY_API_HOSTS.includes(h)) return true;
    return parseExtraApiHosts().includes(h);
}

/**
 * Rollup row key is usually `METHOD /path` (pathname only). We can only reliably
 * exclude ReJourney storage URLs (`rejourney` in the string). We do **not** exclude
 * `/api/ingest` here — a customer app may use the same path on their own origin.
 */
export function shouldExcludeFromEndpointProductAnalytics(endpoint: string): boolean {
    const lowered = endpoint.toLowerCase();
    if (lowered.includes('rejourney')) return true;
    const path = toPathOnly(endpoint);
    return isInternalRejourneyPath(path) || isStaticAssetEndpointPath(path);
}

/**
 * Ingest-time exclusion: uses `urlHost` / parsed URL host so `/api/ingest` on
 * `api.rejourney.co` is dropped, but `/api/ingest` on the customer API is kept.
 */
type NetworkEndpoint = {
    method?: string;
    url?: string;
    endpoint?: string;
    urlHost?: string | null;
};

/** Returns the ClickHouse path for a product request, or null for excluded traffic. */
export function getNetworkEventAnalyticsPath(event: NetworkEndpoint): string | null {
    const rawUrl = String(event.url || event.endpoint || '');
    const method = String(event.method || 'GET').toUpperCase();
    if (`${method} ${rawUrl}`.toLowerCase().includes('rejourney')) return null;

    let parsed: URL | undefined;
    if (rawUrl && !rawUrl.startsWith('/')) {
        try {
            parsed = new URL(rawUrl);
        } catch {
            // Older clients can supply relative URLs and arbitrary endpoint labels.
        }
    }
    const host = String(event.urlHost || '').toLowerCase().trim() || parsed?.host.toLowerCase() || '';
    const path = parsed?.pathname ?? rawUrl;
    const pathNorm = path.split('?')[0].toLowerCase();
    const isIngestPath = pathNorm === '/api/ingest' || pathNorm.startsWith('/api/ingest/');
    const isUploadRelayPath = pathNorm === '/upload/artifacts' || pathNorm.startsWith('/upload/artifacts/');
    if (isStaticAssetEndpointPath(pathNorm) || isUploadRelayPath) return null;
    if (isIngestPath && (!host || isRejourneyConfiguredApiHost(host))) return null;

    return path;
}

export function shouldExcludeNetworkEventFromProductAnalytics(event: NetworkEndpoint): boolean {
    return getNetworkEventAnalyticsPath(event) === null;
}

/**
 * SQL predicate for rollup rows: only paths containing `rejourney` (storage, etc.).
 * Path-only `/api/ingest/*` rows cannot be attributed to ReJourney vs customer in SQL.
 */
export function excludeInternalToolEndpointTraffic(endpointColumn: AnyPgColumn): SQL {
    return sql`(
        lower(${endpointColumn}) NOT LIKE '%rejourney%'
        AND lower(${endpointColumn}) NOT LIKE '%/api/ingest%'
        AND lower(${endpointColumn}) NOT LIKE '%/upload/artifacts%'
    )`;
}
