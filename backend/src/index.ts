/**
 * Rejourney Backend API Server
 * 
 * Copyright (c) 2026 Rejourney
 * 
 * Licensed under the Server Side Public License 1.0 (the "License");
 * you may not use this file except in compliance with the License.
 * See LICENSE-SSPL for full terms.
 */

import { createRequire } from 'module';
import type { Server } from 'node:http';
import express, { Request, Response } from 'express';
import compression from 'compression';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { v4 as uuidv4 } from 'uuid';

import { config, isDevelopment } from './config.js';
import { logger } from './logger.js';
import { getSafeRequestLogPath, serializeRequestForLogs } from './utils/httpLogging.js';
import pg from 'pg';
import { pool } from './db/client.js';
import { flushDeviceUsageDailyRollups } from './services/clickhouseProductRollupsSink.js';
import { getRedis, getRedisDiagnosticsForLog, closeRedis, initRedis } from './db/redis.js';
import routes from './routes/index.js';
import { csrfProtection, originValidation, errorHandler, notFoundHandler } from './middleware/index.js';
import { startStatsAggregationJob, stopStatsAggregationJob } from './jobs/statsAggregator.js';
import stripeWebhooksRoutes from './routes/stripeWebhooks.js';
import { mountMcpOAuth } from './routes/mcp.js';
import { startMcpHousekeeping, stopMcpHousekeeping } from './services/mcpHousekeeping.js';
import { isOriginAllowedByList, splitOriginList } from './utils/domain.js';
import { CORS_ALLOWED_HEADERS } from './config/cors.js';
import { configuredSecretMatches } from './utils/secureCompare.js';

// Use createRequire for CJS modules
const require = createRequire(import.meta.url);
const pinoHttp = require('pino-http');

const app = express();
let isShuttingDown = false;
let server: Server | undefined;

function isPublicBrowserSdkCorsPath(path: string): boolean {
    return path === '/api/sdk/config' || path.startsWith('/api/ingest');
}

function isCorsOriginAllowed(origin: string | undefined, path: string): boolean {
    // Allow requests with no origin (like mobile apps or curl)
    if (!origin) return true;

    // Browser SDK calls carry customer-site origins. Let those requests reach
    // route auth so project webAllowedDomains can make the real decision.
    if (isPublicBrowserSdkCorsPath(path)) return true;

    const allowedDashboardOrigins = [
        ...splitOriginList(config.PUBLIC_DASHBOARD_URL),
        ...splitOriginList(config.DASHBOARD_ORIGIN),
        ...splitOriginList(config.ADDITIONAL_DASHBOARD_ORIGINS),
    ];

    if (isOriginAllowedByList(origin, allowedDashboardOrigins)) return true;

    // In development, allow all
    return isDevelopment;
}

app.set('trust proxy', 1);
// Disable X-Powered-By header (security best practice)
app.disable('x-powered-by');

app.use(helmet({
    contentSecurityPolicy: isDevelopment ? false : undefined,
}));

// Gzip JSON responses larger than ~1KB. Replay payloads (/core, /timeline,
// /hierarchy) routinely return 1–50MB of event data — gzip typically gets
// 10–20× compression on the repetitive rrweb event shape, dropping a 50MB
// response to ~3MB. Threshold of 1KB skips small JSON where compression
// overhead would exceed the savings.
app.use(compression({
    threshold: 1024,
    // level 6 is the gzip default — good ratio/speed balance. Bumping to 9
    // gives ~5% better ratio at ~3× CPU cost; not worth it for hot paths.
    level: 6,
    // Skip if the client sends `x-no-compression: true` (useful for debugging
    // or for clients that already handle compression at a different layer).
    filter: (req, res) => {
        if (req.headers['x-no-compression']) return false;
        return compression.filter(req, res);
    },
}));

app.use(cors((req, callback) => {
    const origin = req.header('Origin');
    callback(null, {
        origin: isCorsOriginAllowed(origin, req.path),
        credentials: true,
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        allowedHeaders: CORS_ALLOWED_HEADERS,
    });
}));


// Stripe webhooks (must be before body parsing middleware to preserve raw body)
app.use('/api/webhooks', stripeWebhooksRoutes);

app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));
app.use(cookieParser());

app.use((req, res, next) => {
    req.headers['x-request-id'] = req.headers['x-request-id'] || uuidv4();
    res.setHeader('X-Request-ID', req.headers['x-request-id'] as string);
    next();
});

app.use(pinoHttp({
    logger,
    serializers: { req: serializeRequestForLogs },
    genReqId: (req: Request) => req.headers['x-request-id'] as string,
    customLogLevel: (_req: Request, res: Response, error: Error | undefined) => {
        if (error || res.statusCode >= 500) return 'error';
        if (res.statusCode >= 400) return 'warn';
        return 'info';
    },
    customSuccessMessage: (req: Request, res: Response) => {
        return `${req.method} ${getSafeRequestLogPath(req)} ${res.statusCode}`;
    },
    customErrorMessage: (req: Request, res: Response) => {
        return `${req.method} ${getSafeRequestLogPath(req)} ${res.statusCode}`;
    },
    autoLogging: {
        ignore: (req: Request) => ['/health', '/health/live', '/health/ready', '/ready'].includes(getSafeRequestLogPath(req)),
    },
}));

app.use(originValidation);
app.use(csrfProtection);

// MCP sign-in (OAuth authorization server) at /oauth, only when MCP_ENABLED=true.
// Its paths are exempt from the browser CSRF and origin checks above: AI
// clients call the token endpoint directly, and the consent step is protected
// by the provider's own interaction cookie plus the dashboard session.
if (config.RJ_API_ROLE !== 'ingest') mountMcpOAuth(app);

// =============================================================================
// Health Check Endpoints
// =============================================================================

/**
 * Liveness probe - indicates the service is running
 * Kubernetes uses this to know when to restart the container
 */
app.get('/health', (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.get('/health/live', (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

/**
 * Ingest-specific health check for Uptime Kuma HTTP monitor
 * Returns 200 if ingest is functional (DB + Redis)
 */
app.get('/health/ingest', async (_req, res) => {
    try {
        await pool.query('SELECT 1');

        const redisClient = getRedis();
        await redisClient.ping();

        res.json({
            status: 'ok',
            service: 'ingest',
            timestamp: new Date().toISOString(),
        });
    } catch (error) {
        logger.warn(
            {
                error,
                event: 'api.health_ingest_failed',
                ...getRedisDiagnosticsForLog(),
            },
            'api.health_ingest_failed',
        );
        res.status(503).json({
            status: 'error',
            service: 'ingest',
            error: String(error),
            timestamp: new Date().toISOString(),
        });
    }
});

/**
 * Ingest queue health check for Uptime Kuma HTTP JSON monitor
 * Returns 200 if queue is healthy, 503 if backlogged/critical
 * Use with Uptime Kuma JSON Query: $.status == "healthy"
 * 
 * Thresholds:
 * - healthy: < 500 pending jobs, oldest job < 5 min
 * - degraded: < 2000 pending jobs, oldest job < 15 min  
 * - critical: >= 2000 pending jobs OR oldest job >= 15 min
 */
app.get('/health/queue', async (_req, res) => {
    try {
        const { checkQueueHealth } = await import('./services/monitoring.js');
        const queueHealth = await checkQueueHealth();

        const statusCode = queueHealth.status === 'critical' ? 503 : 200;

        res.status(statusCode).json({
            status: queueHealth.status,
            service: 'ingest-queue',
            pendingJobs: queueHealth.pendingJobs,
            processingJobs: queueHealth.processingJobs,
            dlqJobs: queueHealth.dlqJobs,
            sessionEffectsWaiting: queueHealth.sessionEffectsWaiting,
            sessionEffectsActive: queueHealth.sessionEffectsActive,
            sessionEffectsFailed: queueHealth.sessionEffectsFailed,
            sessionEventRollupWaiting: queueHealth.sessionEventRollupWaiting,
            sessionEventRollupActive: queueHealth.sessionEventRollupActive,
            sessionEventRollupFailed: queueHealth.sessionEventRollupFailed,
            oldestPendingSeconds: queueHealth.oldestPendingAge,
            timestamp: new Date().toISOString(),
        });
    } catch (error) {
        logger.warn(
            {
                error,
                event: 'api.health_queue_failed',
                ...getRedisDiagnosticsForLog(),
            },
            'api.health_queue_failed',
        );
        res.status(503).json({
            status: 'error',
            service: 'ingest-queue',
            error: String(error),
            timestamp: new Date().toISOString(),
        });
    }
});

/**
 * Readiness probe - indicates the service can handle requests
 * Kubernetes uses this to know when to route traffic to the container
 * Checks all critical dependencies: database, Redis, and S3
 */
app.get('/health/ready', async (_req, res) => {
    if (isShuttingDown) {
        res.status(503).json({
            status: 'draining',
            checks: {
                shutdown: true,
            },
            timestamp: new Date().toISOString(),
        });
        return;
    }

    const checks: Record<string, boolean | string> = {};
    let allHealthy = true;

    // Check database using a fresh Client (NOT the main pool) so a hung connect
    // can never exhaust pool slots. connectionTimeoutMillis kills it at the TCP
    // level so there is no leaked background promise.
    try {
        const healthClient = new pg.Client({
            connectionString: config.DATABASE_URL,
            connectionTimeoutMillis: 2000,
        });
        await healthClient.connect();
        try { await healthClient.query('SELECT 1'); } finally { await healthClient.end().catch(() => {}); }
        checks.database = true;
    } catch (error) {
        checks.database = false;
        allHealthy = false;
        logger.warn({ error }, 'Database health check failed');
    }

    // Check Redis — ioredis call_timeout cuts it at the client level, no leaked promise
    try {
        await getRedis().ping();
        checks.redis = true;
    } catch (error) {
        checks.redis = false;
        allHealthy = false;
        logger.warn(
            {
                error,
                event: 'api.health_ready_redis_failed',
                ...getRedisDiagnosticsForLog(),
            },
            'api.health_ready_redis_failed',
        );
    }

    // Check S3 (optional, don't fail readiness if S3 check fails)
    try {
        const { checkS3Connection } = await import('./db/s3.js');
        const s3Healthy = await checkS3Connection();
        checks.s3 = s3Healthy;
        if (!s3Healthy) {
            logger.warn('S3 health check returned unhealthy');
        }
    } catch (error) {
        checks.s3 = 'unknown';
        logger.warn({ error }, 'S3 health check failed (non-critical)');
    }

    const status = allHealthy ? 'ready' : 'degraded';
    res.status(allHealthy ? 200 : 503).json({
        status,
        checks,
        timestamp: new Date().toISOString(),
    });
});

/**
 * Debug health endpoint - detailed internal metrics
 * IMPORTANT: This endpoint should only be accessible internally
 * Use in k8s: restrict via NetworkPolicy or internal-only service
 */
app.get('/health/debug', async (req, res) => {
    const debugToken = req.headers['x-debug-token'];
    // Require a strong configured token for every caller. Source-IP trust is not
    // sufficient here because proxy headers and compromised in-cluster workloads
    // must not turn missing configuration into public debug access.
    if (!configuredSecretMatches(debugToken, process.env.DEBUG_HEALTH_TOKEN)) {
        res.status(403).json({ error: 'Forbidden' });
        return;
    }

    const metrics: Record<string, any> = {
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        memory: process.memoryUsage(),
    };

    // Database pool stats
    try {
        metrics.database = {
            totalConnections: pool.totalCount,
            idleConnections: pool.idleCount,
            waitingClients: pool.waitingCount,
        };
    } catch (error) {
        metrics.database = { error: String(error) };
    }

    // Redis health
    try {
        const redisClient = getRedis();
        const pingStart = Date.now();
        await redisClient.ping();
        metrics.redis = {
            status: 'connected',
            pingMs: Date.now() - pingStart,
        };
    } catch (error) {
        metrics.redis = { status: 'error', error: String(error) };
    }

    // Queue health
    try {
        const { checkQueueHealth } = await import('./services/monitoring.js');
        metrics.queue = await checkQueueHealth();
    } catch (error) {
        metrics.queue = { error: String(error) };
    }

    // SMTP health (verify transporter)
    try {
        const { getTransporter } = await import('./services/email.js');
        if (config.SMTP_HOST) {
            const transporter = getTransporter();
            if (transporter) {
                await transporter.verify();
                metrics.smtp = { status: 'connected', host: config.SMTP_HOST };
            } else {
                metrics.smtp = { status: 'not_configured' };
            }
        } else {
            metrics.smtp = { status: 'not_configured' };
        }
    } catch (error) {
        metrics.smtp = { status: 'error', error: String(error) };
    }

    // Worker statuses from Redis
    try {
        const redisClient = getRedis();
        const workerKeys = [
            'alerts:worker:last_run',
            'ingestWorker:last_run',
            'retentionWorker:last_run',
            'statsAggregator:last_run',
        ];

        metrics.workers = {};
        for (const key of workerKeys) {
            const lastRun = await redisClient.get(key);
            const workerName = key.split(':')[0];
            metrics.workers[workerName] = {
                lastRun: lastRun || null,
                stale: lastRun ? (Date.now() - new Date(lastRun).getTime()) > 30 * 60 * 1000 : true,
            };
        }
    } catch (error) {
        metrics.workers = { error: String(error) };
    }

    res.json(metrics);
});

// Legacy /ready endpoint for backwards compatibility
app.get('/ready', async (_req, res) => {
    try {
        await pool.query('SELECT 1');
        const redisClient = getRedis();
        await redisClient.ping();

        res.json({
            status: 'ready',
            database: 'connected',
            redis: 'connected',
            timestamp: new Date().toISOString(),
        });
    } catch (error) {
        res.status(503).json({
            status: 'not ready',
            error: String(error),
            timestamp: new Date().toISOString(),
        });
    }
});

app.use('/api', routes);
app.use(notFoundHandler);
app.use(errorHandler);

function closeHttpServer(activeServer: Server): Promise<void> {
    return new Promise((resolve, reject) => {
        activeServer.close((error?: Error) => {
            if (error) {
                reject(error);
                return;
            }
            resolve();
        });
        activeServer.closeIdleConnections?.();
    });
}

async function shutdown(signal: string) {
    if (isShuttingDown) return;
    isShuttingDown = true;

    logger.info({ signal }, 'Shutting down gracefully...');
    const forceExitTimer = setTimeout(() => {
        logger.error({ signal }, 'Graceful shutdown timed out; forcing exit');
        process.exit(1);
    }, 25_000);

    try {
        stopStatsAggregationJob();
        stopMcpHousekeeping();
        clearInterval(apiHeartbeatInterval);
        clearTimeout(initialApiHeartbeatTimeout);
        if (server) {
            await closeHttpServer(server);
        }
        await flushDeviceUsageDailyRollups();
        await closeRedis();
        await pool.end();
        clearTimeout(forceExitTimer);
        logger.info('Shutdown complete');
        process.exit(0);
    } catch (err) {
        clearTimeout(forceExitTimer);
        logger.error({ err, signal }, 'Graceful shutdown failed');
        process.exit(1);
    }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

const PORT = config.PORT;

// Initialize Redis connection on startup
initRedis().catch((err: unknown) => {
    logger.error({ err }, 'Failed to initialize Redis connection');
});

// Start API monitoring heartbeat
let lastApiHeartbeatAt = 0;
const API_HEARTBEAT_INTERVAL_MS = 60_000; // 1 minute

async function sendApiHeartbeat(): Promise<void> {
    const now = Date.now();
    if (now - lastApiHeartbeatAt < API_HEARTBEAT_INTERVAL_MS) return;
    lastApiHeartbeatAt = now;

    try {
        const { pingWorker } = await import('./services/monitoring.js');
        await pingWorker('api', 'up');
    } catch (err) {
        // Don't let monitoring failures affect API operation
        logger.debug({ err }, 'Failed to send API heartbeat');
    }
}

// Send heartbeat every minute
const apiHeartbeatInterval = setInterval(sendApiHeartbeat, API_HEARTBEAT_INTERVAL_MS);
// Send initial heartbeat after 10 seconds
const initialApiHeartbeatTimeout = setTimeout(sendApiHeartbeat, 10_000);

server = app.listen(PORT, () => {
    logger.info({ port: PORT, env: config.NODE_ENV }, '🚀 Rejourney API server started');
    // Ingest-role pods handle the highest request volume and never serve the
    // dashboard job. Dashboard replicas still coordinate through the Redis lease.
    if (config.RJ_API_ROLE !== 'ingest') {
        startStatsAggregationJob();
        startMcpHousekeeping();
    }
});

export default app;
