/**
 * Artifact BullMQ Queues
 *
 * Queues backed by the existing Redis Sentinel cluster:
 *   rj-ingest-artifacts  — events, crashes, anrs   (was polled from ingest_jobs)
 *   rj-replay-artifacts  — screenshots, hierarchy, rrweb  (was polled from ingest_jobs)
 *   rj-artifact-flush    — Redis-buffered uploads waiting to be written to S3
 *   rj-session-effects   — debounced per-session reconcile/cache effects
 *   rj-session-event-rollup — per-session event metrics rollup
 *
 * Using jobId = `artifact-{artifactId}` gives natural deduplication:
 * BullMQ will not enqueue a second job for the same artifact while the first
 * is still waiting/active (returns null from queue.add when deduplicated).
 *
 * Connection notes:
 *   - BullMQ requires maxRetriesPerRequest: null on its ioredis connections.
 *   - We create dedicated IORedis instances (separate from getRedis()) because
 *     BullMQ internally needs a subscriber connection plus a command connection
 *     and those must not be shared with the app's general Redis client.
 */

import { recoverQueueWorker } from './recoverQueueWorker.js';
import { getRedis } from '../db/redis.js';
import { createRequire } from 'module';
import type { Job, Queue, Worker } from 'bullmq';
import { config } from '../config.js';
import { logger } from '../logger.js';

export type { Job };

// Use createRequire for ioredis CJS module (same pattern as redis.ts)
const require = createRequire(import.meta.url);
const IORedis = require('ioredis');

// ─── Job data shape ───────────────────────────────────────────────────────────

export type ArtifactJobData = {
    artifactId: string;
    sessionId: string;
    projectId: string;
    kind: string;
    s3ObjectKey: string;
    endpointId: string | null;
};

export type ArtifactFlushJobData = {
    artifactId: string;
};

export type SessionEffectsJobData = {
    sessionId: string;
};

export type SessionEventRollupJobData = {
    sessionId: string;
};

// ─── Queue names ──────────────────────────────────────────────────────────────

export const INGEST_QUEUE_NAME = 'rj-ingest-artifacts';
export const REPLAY_QUEUE_NAME = 'rj-replay-artifacts';
export const FLUSH_QUEUE_NAME = 'rj-artifact-flush';
export const SESSION_EFFECTS_QUEUE_NAME = 'rj-session-effects';
export const SESSION_EVENT_ROLLUP_QUEUE_NAME = 'rj-session-event-rollup';

const REPLAY_KINDS = new Set(['screenshots', 'hierarchy', 'rrweb']);

// ─── Connection factory ───────────────────────────────────────────────────────

/**
 * Creates a fresh IORedis connection suitable for BullMQ.
 * BullMQ requires maxRetriesPerRequest: null — it manages its own retry loop.
 * Called once per queue / worker instance; BullMQ internally creates two
 * connections per Worker (commands + blocking subscribe).
 */
export function createBullMQRedisConnection(
    options: { commandTimeout?: number; enableOfflineQueue?: boolean } = {},
) {
    if (config.REDIS_SENTINEL_HOST) {
        return new IORedis({
            sentinels: [{ host: config.REDIS_SENTINEL_HOST, port: config.REDIS_SENTINEL_PORT ?? 26379 }],
            name: config.REDIS_MASTER_NAME ?? 'mymaster',
            password: config.REDIS_PASSWORD ?? undefined,
            sentinelPassword: config.REDIS_PASSWORD ?? undefined,
            role: 'master',
            maxRetriesPerRequest: null,
            enableReadyCheck: false,
            ...options,
        });
    }
    return new IORedis(config.REDIS_URL, {
        maxRetriesPerRequest: null,
        enableReadyCheck: false,
        ...options,
        password: config.REDIS_PASSWORD ?? undefined,
    });
}

// ─── Queue singletons ─────────────────────────────────────────────────────────

let _ingestQueue: Queue<ArtifactJobData> | null = null;
let _replayQueue: Queue<ArtifactJobData> | null = null;
let _flushQueue: Queue<ArtifactFlushJobData> | null = null;
let _sessionEffectsQueue: Queue<SessionEffectsJobData> | null = null;
let _sessionEventRollupQueue: Queue<SessionEventRollupJobData> | null = null;

const DEFAULT_JOB_OPTIONS = {
    attempts: 5,
    backoff: { type: 'exponential' as const, delay: 1000 },
    removeOnComplete: { age: 3600 },        // keep completed jobs 1 h for observability
    removeOnFail: { age: 7 * 24 * 3600 },   // keep failed jobs 7 days (DLQ window)
};

const FLUSH_JOB_OPTIONS = {
    ...DEFAULT_JOB_OPTIONS,
    attempts: 8,
    backoff: { type: 'exponential' as const, delay: 500 },
};

const SESSION_EFFECTS_JOB_OPTIONS = {
    ...DEFAULT_JOB_OPTIONS,
    attempts: 5,
    backoff: { type: 'exponential' as const, delay: 1000 },
};

const SESSION_EVENT_ROLLUP_JOB_OPTIONS = {
    ...DEFAULT_JOB_OPTIONS,
    attempts: 5,
    backoff: { type: 'exponential' as const, delay: 1000 },
};

export function getIngestQueue(): Queue<ArtifactJobData> {
    if (!_ingestQueue) {
        // Dynamic import so the module can be loaded in environments without bullmq
        const { Queue: BullQueue } = require('bullmq');
        _ingestQueue = new BullQueue(INGEST_QUEUE_NAME, {
            connection: createBullMQRedisConnection(),
            defaultJobOptions: DEFAULT_JOB_OPTIONS,
        });
    }
    return _ingestQueue!;
}

export function getReplayQueue(): Queue<ArtifactJobData> {
    if (!_replayQueue) {
        const { Queue: BullQueue } = require('bullmq');
        _replayQueue = new BullQueue(REPLAY_QUEUE_NAME, {
            connection: createBullMQRedisConnection(),
            defaultJobOptions: DEFAULT_JOB_OPTIONS,
        });
    }
    return _replayQueue!;
}

export function getFlushQueue(): Queue<ArtifactFlushJobData> {
    if (!_flushQueue) {
        const { Queue: BullQueue } = require('bullmq');
        _flushQueue = new BullQueue(FLUSH_QUEUE_NAME, {
            connection: createBullMQRedisConnection(),
            defaultJobOptions: FLUSH_JOB_OPTIONS,
        });
    }
    return _flushQueue!;
}

export function getSessionEffectsQueue(): Queue<SessionEffectsJobData> {
    if (!_sessionEffectsQueue) {
        const { Queue: BullQueue } = require('bullmq');
        _sessionEffectsQueue = new BullQueue(SESSION_EFFECTS_QUEUE_NAME, {
            connection: createBullMQRedisConnection(),
            defaultJobOptions: SESSION_EFFECTS_JOB_OPTIONS,
        });
    }
    return _sessionEffectsQueue!;
}

export function getSessionEventRollupQueue(): Queue<SessionEventRollupJobData> {
    if (!_sessionEventRollupQueue) {
        const { Queue: BullQueue } = require('bullmq');
        _sessionEventRollupQueue = new BullQueue(SESSION_EVENT_ROLLUP_QUEUE_NAME, {
            connection: createBullMQRedisConnection(),
            defaultJobOptions: SESSION_EVENT_ROLLUP_JOB_OPTIONS,
        });
    }
    return _sessionEventRollupQueue!;
}

export function getQueueForKind(kind: string): Queue<ArtifactJobData> {
    if (REPLAY_KINDS.has(kind)) return getReplayQueue();
    return getIngestQueue();
}

// ─── Enqueue ──────────────────────────────────────────────────────────────────

/**
 * Enqueue an artifact job.
 *
 * Uses `jobId = artifact-{artifactId}` for deduplication — BullMQ will not
 * add a duplicate if a job with that ID already exists in waiting/active state.
 * Returns true if a new job was added, false if a live job already existed.
 */
export async function enqueueArtifactJob(data: ArtifactJobData): Promise<boolean> {
    const queue = getQueueForKind(data.kind);
    const jobId = `artifact-${data.artifactId}`;

    // Check for an existing live job so we can log accurately
    const existing = await queue.getJob(jobId);
    if (existing) {
        const state = await existing.getState();
        if (state !== 'completed' && state !== 'failed' && state !== 'unknown') {
            logger.debug({
                artifactId: data.artifactId,
                kind: data.kind,
                sessionId: data.sessionId,
                existingState: state,
            }, 'artifact.bullmq_job_already_exists');
            return false;
        }
        // Stale completed/failed entry — remove it so we can add fresh
        await existing.remove().catch(() => {/* ignore races */});
    }

    await queue.add(data.kind, data, { jobId });
    return true;
}

export async function ensureArtifactFlushJob(artifactId: string): Promise<boolean> {
    const queue = getFlushQueue();
    const jobId = `flush-${artifactId}`;

    const existing = await queue.getJob(jobId);
    if (existing) {
        const state = await existing.getState();
        if (state !== 'completed' && state !== 'failed' && state !== 'unknown') {
            logger.debug({
                artifactId,
                existingState: state,
            }, 'artifact.flush_job_already_exists');
            return false;
        }
        await existing.remove().catch(() => {/* ignore races */});
    }

    await queue.add('flush', { artifactId }, { jobId, attempts: 8, backoff: { type: 'exponential', delay: 500 } });
    return true;
}

// ─── Remove ───────────────────────────────────────────────────────────────────

/**
 * Remove a waiting/delayed artifact job (e.g. when the upload was interrupted
 * or the artifact is being abandoned).  Active jobs are left alone — the worker
 * will fail them naturally and BullMQ will handle retry/failure.
 */
export async function removeArtifactJobIfQueued(artifactId: string, kind: string): Promise<void> {
    try {
        const queue = getQueueForKind(kind);
        const job = await queue.getJob(`artifact-${artifactId}`);
        if (!job) return;
        const state = await job.getState();
        if (state === 'waiting' || state === 'delayed') {
            await job.remove();
            logger.debug({ artifactId, kind }, 'artifact.bullmq_job_removed');
        }
    } catch (err) {
        logger.warn({ err, artifactId, kind }, 'artifact.bullmq_job_remove_failed');
    }
}

// ─── Health / counts ──────────────────────────────────────────────────────────

export type BullQueueCounts = {
    waiting: number;
    active: number;
    failed: number;
    delayed: number;
};

// A terminal upload can still have an accepted body or a worker in flight.
// Check all three keys in one round trip on the rare offline retry path.
export async function hasEventUploadWork(artifactId: string): Promise<boolean> {
    // Use BullMQ's default prefix like our queues, without opening two
    // long-lived queue connections on an API pod just to generate keys.
    const { QueueKeys } = require('bullmq') as typeof import('bullmq');
    const keys = new QueueKeys();
    const count = await getRedis().exists(
        `artifact:buf:${artifactId}`,
        keys.toKey(FLUSH_QUEUE_NAME, `flush-${artifactId}`),
        keys.toKey(INGEST_QUEUE_NAME, `artifact-${artifactId}`),
    );
    return count !== 0;
}

export async function getIngestQueueCounts(): Promise<BullQueueCounts> {
    const q = getIngestQueue();
    const counts = await q.getJobCounts('waiting', 'active', 'failed', 'delayed');
    return {
        waiting: counts.waiting ?? 0,
        active: counts.active ?? 0,
        failed: counts.failed ?? 0,
        delayed: counts.delayed ?? 0,
    };
}

export async function getReplayQueueCounts(): Promise<BullQueueCounts> {
    const q = getReplayQueue();
    const counts = await q.getJobCounts('waiting', 'active', 'failed', 'delayed');
    return {
        waiting: counts.waiting ?? 0,
        active: counts.active ?? 0,
        failed: counts.failed ?? 0,
        delayed: counts.delayed ?? 0,
    };
}

export async function getFlushQueueCounts(): Promise<BullQueueCounts> {
    const q = getFlushQueue();
    const counts = await q.getJobCounts('waiting', 'active', 'failed', 'delayed');
    return {
        waiting: counts.waiting ?? 0,
        active: counts.active ?? 0,
        failed: counts.failed ?? 0,
        delayed: counts.delayed ?? 0,
    };
}

export async function getSessionEffectsQueueCounts(): Promise<BullQueueCounts> {
    const q = getSessionEffectsQueue();
    const counts = await q.getJobCounts('waiting', 'active', 'failed', 'delayed');
    return {
        waiting: counts.waiting ?? 0,
        active: counts.active ?? 0,
        failed: counts.failed ?? 0,
        delayed: counts.delayed ?? 0,
    };
}

export async function getSessionEventRollupQueueCounts(): Promise<BullQueueCounts> {
    const q = getSessionEventRollupQueue();
    const counts = await q.getJobCounts('waiting', 'active', 'failed', 'delayed');
    return {
        waiting: counts.waiting ?? 0,
        active: counts.active ?? 0,
        failed: counts.failed ?? 0,
        delayed: counts.delayed ?? 0,
    };
}

// ─── Worker factory ───────────────────────────────────────────────────────────

export type ArtifactWorkerProcessor<T = ArtifactJobData> = (job: Job<T>) => Promise<void>;

export function createArtifactBullWorker<T = ArtifactJobData>(
    queueName: string,
    processor: ArtifactWorkerProcessor<T>,
    concurrency: number,
): Worker<T> {
    const { Worker: BullWorker } = require('bullmq');
    const worker: Worker<T> = new BullWorker(
        queueName,
        processor,
        {
            connection: createBullMQRedisConnection(),
            concurrency,
            // Mark a job stalled if the worker hasn't sent a keepalive within 30s.
            // Stalled jobs are automatically moved back to waiting so another worker picks them up.
            stalledInterval: 30_000,
            maxStalledCount: 3,
        },
    );

    // Redis memory rejection can stop any fetch loop, including flush,
    // event rollup and the single revenue refresh consumer.
    // Replay runs in a dedicated process. A blocked replay consumer can be
    // replaced without interrupting uploads or the event processing queues.
    recoverQueueWorker(worker, undefined, queueName === REPLAY_QUEUE_NAME ? getRedis : undefined);

    worker.on('error', (err: Error) => {
        logger.error({ err, queueName }, 'bullmq.worker_error');
    });

    worker.on('failed', (job: Job<T> | undefined, err: Error) => {
        const data = job?.data as Partial<ArtifactJobData> | undefined;
        logger.warn(
            {
                event: 'artifact.bullmq_job_failed',
                jobId: job?.id,
                artifactId: data?.artifactId,
                sessionId: data?.sessionId,
                kind: data?.kind,
                attemptsMade: job?.attemptsMade,
                errMsg: err?.message?.slice(0, 400),
                queueName,
            },
            'artifact.bullmq_job_failed',
        );
    });

    worker.on('stalled', (jobId: string) => {
        logger.warn({ jobId, queueName }, 'artifact.bullmq_job_stalled');
    });

    return worker;
}
