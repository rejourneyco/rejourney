// Keep the first write immediate. While that project is busy, let concurrent
// captures share the next atomic increment. A stuck write must not hold later
// counts indefinitely. Never replay an increment after an uncertain commit.
const MAX_BATCH = 32;
const MAX_WAIT_MS = 50;

interface PendingCounts {
    timer: ReturnType<typeof setTimeout>;
    callers: Array<{ resolve: () => void; reject: (error: unknown) => void }>;
}

interface CounterState {
    active: number;
    pending?: PendingCounts;
}

export function createCapturedSessionCounter(
    periodForTeam: (teamId: string) => Promise<string>,
    increment: (projectId: string, teamId: string, period: string, count: number) => Promise<void>,
) {
    const writes = new Map<string, CounterState>();
    const outstanding = new Set<Promise<void>>();

    async function add(projectId: string, teamId: string, count: number): Promise<void> {
        // Resolve billing boundaries independently even during a burst.
        const period = await periodForTeam(teamId);
        if (count !== 1) return increment(projectId, teamId, period, count);

        const key = JSON.stringify([projectId, teamId, period]);
        const state: CounterState = writes.get(key) ?? { active: 0 };

        async function write(total: number): Promise<void> {
            state.active++;
            try {
                await increment(projectId, teamId, period, total);
            } finally {
                state.active--;
                if (!state.active) {
                    if (state.pending) flush();
                    else writes.delete(key);
                }
            }
        }

        function flush(): void {
            const batch = state.pending;
            if (!batch) return;
            state.pending = undefined;
            clearTimeout(batch.timer);
            write(batch.callers.length).then(
                () => batch.callers.forEach(c => c.resolve()),
                (error: unknown) => batch.callers.forEach(c => c.reject(error)),
            );
        }

        if (!state.active) {
            writes.set(key, state);
            return write(1);
        }

        return new Promise<void>((resolve, reject) => {
            const batch = state.pending ??= { timer: setTimeout(flush, MAX_WAIT_MS), callers: [] };
            batch.callers.push({ resolve, reject });
            if (batch.callers.length >= MAX_BATCH) flush();
        });
    }

    return {
        count(projectId: string, teamId: string, capturedSessions = 1): Promise<void> {
            const result = add(projectId, teamId, capturedSessions);
            outstanding.add(result);
            const done = () => { outstanding.delete(result); };
            void result.then(done, done);
            return result;
        },

        // Presign handlers log failures asynchronously. Keep the database and
        // cache open until those callers finish, including in-flight lookups.
        async drain(): Promise<void> {
            while (outstanding.size) await Promise.allSettled(outstanding);
        },
    };
}
