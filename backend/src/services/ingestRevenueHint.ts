import { pool } from '../db/client.js';
import { getRedis } from '../db/redis.js';

const CACHE_MS = 120_000;
const MAX_PROJECTS = 512;

async function loadNames(projectId: string): Promise<string[]> {
    const request = {
        text: `SELECT c.custom_event_config->>'revenueEventName' AS purchase,
                      c.custom_event_config->>'refundEventName' AS refund
               FROM project_revenue_connections c
               JOIN project_revenue_source_settings settings
                 ON settings.project_id = c.project_id AND settings.active_provider = c.provider
               WHERE c.project_id = $1 AND c.provider = 'custom_events'
                 AND c.status = 'connected' LIMIT 1`,
        values: [projectId],
        query_timeout: 2_000,
    };
    const { rows } = await pool.query<{ purchase: string | null; refund: string | null }>(request);
    if (!rows[0]?.purchase?.trim()) return [];
    return [rows[0].purchase, rows[0].refund].map(name => name?.trim() || '')
        .filter(name => name.length > 0 && Buffer.byteLength(name) <= 128);
}

// A cold or failed lookup costs only the scheduling hint. Never make an
// upload wait for configuration. Bound both cold lookups and negative entries.
export function createRevenueNameCache(load = loadNames, now = Date.now) {
    const cache = new Map<string, { names: string[]; until: number }>();
    let nextLookup = 0;
    let pending = 0;
    return (projectId: string): string[] | undefined => {
        if (!projectId || process.env.RJ_REVENUE_ROLLUP_HINTS === 'false') return;
        const time = now();
        const hit = cache.get(projectId);
        if (hit && hit.until > time) return hit.names.length ? hit.names : undefined;
        if (pending >= 2 || time < nextLookup) return;
        nextLookup = time + 250;
        pending++;
        cache.delete(projectId);
        if (cache.size >= MAX_PROJECTS) cache.delete(cache.keys().next().value!);
        const entry = { names: [] as string[], until: time + CACHE_MS };
        cache.set(projectId, entry);
        void load(projectId).then(names => {
            entry.names = names;
        }).catch(() => {
            entry.until = now() + 15_000;
        }).finally(() => { pending--; });
        return;
    };
}

export const revenueNamesForUpload = createRevenueNameCache();

// Even if a client puts a configured name in every upload, move at most
// one job per two seconds globally and one per ten seconds per project.
// Both keys use the same Redis Cluster hash tag. Never alter the job data.
const CLAIM = `
if redis.call('EXISTS', KEYS[1], KEYS[2]) > 0 then return 0 end
redis.call('SET', KEYS[1], '1', 'EX', 2)
redis.call('SET', KEYS[2], '1', 'EX', 10)
return 1`;

export async function claimRevenueRollupSlot(projectId: string): Promise<boolean> {
    if (!projectId || process.env.RJ_REVENUE_ROLLUP_HINTS === 'false') return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const redis = getRedis();
        return await Promise.race([
            redis.eval(CLAIM, 2, 'rj:{revenue-rollup}:global', `rj:{revenue-rollup}:project:${projectId}`)
                .then((result: unknown) => result === 1),
            new Promise<boolean>(resolve => {
                timer = setTimeout(() => resolve(false), 120);
                timer.unref();
            }),
        ]);
    } catch {
        return false;
    } finally {
        if (timer) clearTimeout(timer);
    }
}
