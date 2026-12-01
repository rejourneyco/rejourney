SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "research_extraction_jobs" ADD COLUMN IF NOT EXISTS "processing_started_at" timestamp;
