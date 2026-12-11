-- SyncBridge fix round (QA D-1/D-2/D-4): per-calendar sync cursors and
-- durable job dedup. Additive only; safe to apply after
-- 20261211170000_calendar_connect. Not applied by this change.
ALTER TABLE "connect_calendars" ADD COLUMN "syncCursor" TEXT;
ALTER TABLE "connect_sync_jobs" ADD COLUMN "dedupeKey" TEXT;
CREATE UNIQUE INDEX "connect_sync_jobs_dedupeKey_key" ON "connect_sync_jobs"("dedupeKey");
