-- Repeated issue occurrences check whether this user was already counted.
-- Anonymous sessions already have a separate session_id index.
SET lock_timeout = '1min';
SET statement_timeout = '30min';
SELECT 'DROP INDEX CONCURRENTLY public.issue_events_issue_user_idx;'
FROM pg_index
WHERE indexrelid = to_regclass('public.issue_events_issue_user_idx')
  AND NOT indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_events_issue_user_idx
    ON public.issue_events (issue_id, user_id)
    WHERE user_id IS NOT NULL;
