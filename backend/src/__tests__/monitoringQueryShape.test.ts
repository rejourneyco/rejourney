import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));

function readWorkspaceFile(relativePathFromTestFile: string): string {
    return readFileSync(resolve(TEST_DIR, relativePathFromTestFile), 'utf8');
}

describe('monitoring query shape', () => {
    it('uses BullMQ queue counts instead of full-table ingest_jobs scan', () => {
        const source = readWorkspaceFile('../services/monitoring.ts');

        // Must use BullMQ queue count helpers — not a full-table ingest_jobs query
        expect(source).toContain('getIngestQueueCounts');
        expect(source).toContain('getReplayQueueCounts');
        expect(source).toContain('await readStaleReplaySample(');
        const replay = readWorkspaceFile('../services/staleReplaySample.ts');
        // Matches the partial pending-artifact index. Keep the diagnostic bounded.
        expect(replay).toContain("WHERE status = 'pending'");
        expect(replay).toContain("AND upload_completed_at IS NULL");
        expect(replay).toContain("SET LOCAL statement_timeout = '5s'");
        expect(source).not.toContain("AS stale_count");
        // Must NOT query ingest_jobs for job counts (causes full-table seq scan)
        expect(source).not.toContain("FROM ingest_jobs");
        expect(source).not.toContain("COUNT(*) FILTER (WHERE status = 'pending')");
    });

    it('declares the monitoring-focused indexes in schema', () => {
        const schema = readWorkspaceFile('../db/schema.ts');

        expect(schema).toContain("index('recording_artifacts_created_at_idx')");
        expect(schema).toContain("index('recording_artifacts_upload_completed_at_idx')");
        expect(schema).toContain("index('recording_artifacts_pending_stalled_idx')");
        expect(schema).toContain("index('recording_artifacts_kind_ready_covering_idx')");
        expect(schema).toContain("index('recording_artifacts_failed_recent_idx')");
        // Dropped by 20261031210000_index_diet: redundant with the indexes above.
        expect(schema).not.toContain("index('recording_artifacts_created_status_endpoint_idx')");
        expect(schema).not.toContain("index('recording_artifacts_session_ready_endpoint_idx')");
    });

    // Moved to the infra repo (__tests__/infraContract.test.ts) with the k8s manifests.
});
