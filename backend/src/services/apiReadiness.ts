type Checks = { database: boolean; redis: boolean; s3: boolean | 'unknown' };
type Probe = () => Promise<boolean>;
type Dependencies = { database: Probe; redis: Probe; s3: Probe };
type Failed = (name: keyof Checks, reason: unknown) => void;

// Kubernetes gives both API roles and uploads four seconds. Leave time to
// send the response. A deadline alone does not cancel an in-flight read.
// Share it until it really finishes, even if we've already timed out.
export function boundedProbe<T>(
    probe: () => Promise<T>, name: keyof Checks, budgetMs = 3500, failed?: Failed,
): () => Promise<T> {
    let active: Promise<T> | undefined;
    return () => {
        if (active) return active;
        active = new Promise<T>((resolve, reject) => {
            let timedOut = false;
            const timer = setTimeout(() => {
                timedOut = true;
                const error = new Error(`${name} readiness probe timed out`);
                reject(error);
                failed?.(name, error);
            }, budgetMs);
            const finish = () => {
                clearTimeout(timer);
                active = undefined;
            };
            Promise.resolve().then(probe).then(value => {
                finish();
                resolve(value);
            }, (error: unknown) => {
                finish();
                reject(error);
                if (!timedOut) failed?.(name, error);
            });
        });
        return active;
    };
}

export function createApiReadiness(deps: Dependencies, failed: Failed) {
    const database = boundedProbe(deps.database, 'database', 3500, failed);
    const redis = boundedProbe(deps.redis, 'redis', 3500, failed);
    const s3 = boundedProbe(deps.s3, 's3', 250, failed);
    return async (): Promise<Checks> => {
        const [dbResult, redisResult, s3Result] = await Promise.allSettled([database(), redis(), s3()]);
        return {
            database: dbResult.status === 'fulfilled' && dbResult.value,
            redis: redisResult.status === 'fulfilled' && redisResult.value,
            s3: s3Result.status === 'fulfilled' ? s3Result.value : 'unknown',
        };
    };
}
