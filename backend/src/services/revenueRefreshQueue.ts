import { Queue, type Job } from 'bullmq';

import { customEventImportLockKey } from './customEventRevenueWindows.js';
import { logger } from '../logger.js';
import { createBullMQRedisConnection } from './artifactBullQueue.js';

export const REVENUE_REFRESH_QUEUE = 'rj-revenue-events-refresh';
export const REVENUE_REFRESH_INTERVAL_SECONDS = 60;
export type RevenueRefreshJob = { projectId: string };

let queue: Queue<RevenueRefreshJob> | undefined;

function getQueue(): Queue<RevenueRefreshJob> {
    if (!queue) {
        queue = new Queue(REVENUE_REFRESH_QUEUE, {
            connection: createBullMQRedisConnection({ commandTimeout: 800, enableOfflineQueue: false }),
            defaultJobOptions: {
                removeOnComplete: { age: 3 * REVENUE_REFRESH_INTERVAL_SECONDS, count: 2000 },
                removeOnFail: { age: 7 * 24 * 3600, count: 2000 },
            },
        });
        queue.on('error', (err) => logger.warn({ err }, 'Revenue refresh queue unavailable'));
    }
    return queue;
}

async function isPending(job: Job<RevenueRefreshJob> | undefined): Promise<boolean> {
    if (!job) return false;
    const state = await job.getState();
    return state === 'active' || state === 'waiting' || state === 'delayed';
}

async function enqueueOrFindPending(projectId: string, schedule: boolean): Promise<boolean> {
    const queue = getQueue();
    // The importer can outlive both minute buckets, including when a
    // scheduled reconciliation is already processing this project. Check
    // the same lease using the queue's bounded connection.
    if (await (await queue.client).exists(customEventImportLockKey(projectId))) return true;
    const bucket = Math.floor(Date.now() / (REVENUE_REFRESH_INTERVAL_SECONDS * 1000));
    const jobId = `recent-revenue-${projectId}-${bucket}`;
    // A refresh across a minute boundary is still the work this viewer is waiting for.
    if (await isPending(await queue.getJob(`recent-revenue-${projectId}-${bucket - 1}`))) return true;
    const job = schedule
        ? await queue.add('recent-custom-revenue', { projectId }, { jobId })
        : await queue.getJob(jobId);
    return isPending(job);
}

export async function getRecentRevenueRefreshPending(projectId: string, schedule: boolean): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            enqueueOrFindPending(projectId, schedule),
            new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), 850); }),
        ]);
    } catch (err) {
        logger.debug({ err, projectId }, 'Unable to check recent revenue refresh');
        return false;
    } finally {
        if (timer) clearTimeout(timer);
    }
}
