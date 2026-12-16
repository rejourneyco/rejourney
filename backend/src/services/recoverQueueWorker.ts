import type { Worker } from 'bullmq';
import { logger } from '../logger.js';

const PROBE_INTERVAL_MS = 120_000;
const CLAIM_IDLE_RESTART = `
-- Only restart if an old waiting job has no consumer. Inspect and claim
-- the restart permit together so a second replica cannot act on stale data.
if redis.call('LLEN', KEYS[2]) > 0
   or redis.call('HEXISTS', KEYS[3], 'paused') == 1
   or redis.call('EXISTS', KEYS[4]) == 1 then return 0 end
local id = redis.call('LINDEX', KEYS[1], -1)
if not id then
    local due = redis.call('ZRANGEBYSCORE', KEYS[8], '-inf', ARGV[3], 'LIMIT', 0, 1)
    id = due[1]
end
if not id then return 0 end
local created = tonumber(redis.call('HGET', ARGV[1] .. id, 'timestamp'))
if not created or created > tonumber(ARGV[2]) then return 0 end
if redis.call('ZCOUNT', KEYS[5], ARGV[2], '+inf') > 0
   or redis.call('ZCOUNT', KEYS[6], ARGV[2], '+inf') > 0 then return 0 end
return redis.call('SET', KEYS[7], '1', 'EX', 45, 'NX') and 1 or 0
`;

type Observer = { eval: (script: string, n: number, ...args: string[]) => Promise<unknown> };

// Replay can remain inside a disconnected blocking read while isRunning()
// stays true. Its observer uses an independent, time-bounded Redis client.
export function recoverQueueWorker<T>(
    worker: Worker<T>,
    restart: () => void = () => process.kill(process.pid, 'SIGTERM'),
    observeIdle?: () => Observer,
) {
    let timer: NodeJS.Timeout | undefined;
    let generation = 0;
    let lastActive = Date.now();
    let checking = false;
    let stopped = false;
    const clear = () => {
        generation++;
        clearTimeout(timer);
        timer = undefined;
    };
    function schedule() {
        if (stopped || timer || worker.closing) return;
        const attempt = generation;
        const current = () => attempt === generation && !worker.closing && !worker.isPaused();
        timer = setTimeout(async () => {
            try {
                if (!current()) return;
                const redis = await worker.client;
                const [waiting, due, paused] = await Promise.all([
                    redis.llen(worker.keys.wait),
                    redis.zcount(worker.keys.delayed, '-inf', Date.now() * 4096 + 4095),
                    redis.hexists(worker.keys.meta, 'paused'),
                ]);
                if (!current() || paused || (!waiting && !due)) return;
                // SET also confirms Redis can accept writes. Stagger recovery across
                // replicas and use the worker's normal graceful shutdown handlers.
                const permit = await redis.set(worker.toKey('oom-recovery'), '1', 'EX', 45, 'NX');
                if (permit && current()) {
                    clear();
                    logger.warn({ queueName: worker.name }, 'Restarting idle worker after Redis memory rejection');
                    restart();
                }
            } catch {
                // Redis may still be full or failing over. Retry without restarting.
            } finally {
                if (attempt === generation) {
                    timer = undefined;
                    schedule();
                }
            }
        }, PROBE_INTERVAL_MS);
        timer.unref();
    }
    const checkLoop = setInterval(async () => {
        if (stopped || worker.closing || worker.isPaused()) return;
        // A final active event may have disarmed recovery after run() exited.
        if (!observeIdle && !worker.isRunning()) return schedule();
        const cutoff = Date.now() - PROBE_INTERVAL_MS;
        if (!observeIdle || checking || timer || lastActive > cutoff) return;
        const attempt = generation;
        checking = true;
        try {
            const keys = worker.keys;
            const permit = await observeIdle().eval(
                CLAIM_IDLE_RESTART, 8, keys.wait, keys.active, keys.meta, keys.limiter,
                keys.completed, keys.failed, worker.toKey('oom-recovery'), keys.delayed,
                worker.toKey(''), String(cutoff), String(cutoff * 4096 + 4095),
            );
            if (permit === 1 && attempt === generation && !worker.closing && !worker.isPaused()) {
                stop();
                logger.warn({ queueName: worker.name }, 'Restarting idle worker with an unclaimed backlog');
                restart();
            }
        } catch {
            // An unreachable primary cannot confirm idleness or grant a permit.
        } finally {
            checking = false;
        }
    }, PROBE_INTERVAL_MS);
    checkLoop.unref();
    const stop = () => {
        stopped = true;
        clearInterval(checkLoop);
        clear();
    };
    worker.on('error', err => {
        // The dedicated observer also covers OOM and stopped loops without
        // awaiting a possibly disconnected BullMQ command connection.
        if (!observeIdle && /\bOOM\b/.test(err.message)) schedule();
    });
    worker.on('active', () => {
        if (observeIdle) lastActive = Date.now();
        clear();
    });
    worker.on('closing', stop);
    worker.on('closed', stop);
}
