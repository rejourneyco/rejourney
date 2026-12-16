import { pool } from '../db/client.js';
import { getRedis } from '../db/redis.js';
import { boundedProbe } from './apiReadiness.js';

// The upload server checks its actual pool. pool.query handles release on
// success and error. Keep at most one probe waiting on each dependency.
const database = boundedProbe(() => pool.query('SELECT 1'), 'database');
const redis = boundedProbe(async () => {
    if (await getRedis().ping() !== 'PONG') throw new Error('Redis did not respond to ping');
}, 'redis');

export async function checkUploadDependencies(): Promise<void> {
    await Promise.all([database(), redis()]);
}
