-- Serve the shared dashboard device-to-user lookup from a narrow, time-bounded index.
-- Avoid blocking normal ingestion and leave the active sessions' touch fields unindexed.
SET lock_timeout = '5min';
SET statement_timeout = '30min';
CREATE INDEX CONCURRENTLY IF NOT EXISTS sessions_dashboard_device_users_idx
    ON public.sessions (project_id, started_at, device_id, user_display_id)
    WHERE nullif(trim(device_id), '') IS NOT NULL
      AND nullif(trim(user_display_id), '') IS NOT NULL;
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_index
        WHERE indexrelid = to_regclass('public.sessions_dashboard_device_users_idx')
          AND indisvalid AND indisready
    ) THEN
        RAISE EXCEPTION 'Dashboard device index is invalid or missing';
    END IF;
END $$;
