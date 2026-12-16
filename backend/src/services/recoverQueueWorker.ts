import type { Worker } from 'bullmq';
import { logger } from '../logger.js';

// A worker can still run its stalled-job timer after Redis rejects its fetch loop.
// Only probe Redis after an OOM or when BullMQ has stopped its main loop.
export function recoverQueueWorker<T>(worker: Worker<T>, restart: () => void = () => process.kill(process.pid, 'SIGTERM')) {
    let timer: NodeJS.Timeout | undefined;
    let generation = 0;
    const clear = () => {
        generation++;
        clearTimeout(timer);
        timer = undefined;
    };
    function schedule() {
        if (timer || worker.closing) return;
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
        }, 120_000);
        timer.unref();
    }
    // A final in-flight "active" event can clear an OOM timer after run()
    // has already exited. Check the local loop flag without polling Redis.
    const checkLoop = setInterval(() => {
        if (!worker.closing && !worker.isPaused() && !worker.isRunning()) schedule();
    }, 120_000);
    checkLoop.unref();
    const stop = () => {
        clearInterval(checkLoop);
        clear();
    };
    worker.on('error', err => {
        if (/\bOOM\b/.test(err.message)) schedule();
    });
    worker.on('active', clear);
    worker.on('closing', stop);
    worker.on('closed', stop);
}
