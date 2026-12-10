import { ApiError } from '../middleware/errorHandler.js';

export const IMMUTABLE_INGEST_SESSION_STATUSES = ['failed', 'deleted'] as const;

/** Minimal session row shape for ingest immutability checks */
export type SessionIngestGuardRow = {
    status: string;
    recordingDeleted?: boolean | null;
    isReplayExpired?: boolean | null;
};

/**
 * When true, the session must not accept new ingest work (presigns, relay bytes,
 * fault rows, or mutating /session/end). Hard stops only: terminal status or
 * retention-purged recording. `ready` is reopenable.
 */
export function isSessionIngestImmutable(session: SessionIngestGuardRow): boolean {
    if (IMMUTABLE_INGEST_SESSION_STATUSES.some((status) => session.status === status)) {
        return true;
    }
    if (session.recordingDeleted || session.isReplayExpired) {
        return true;
    }
    return false;
}

export function assertSessionAcceptsNewIngestWork(session: SessionIngestGuardRow): void {
    if (!isSessionIngestImmutable(session)) {
        return;
    }
    throw ApiError.conflict('Session is closed to ingest; no new uploads or mutations are accepted.');
}
