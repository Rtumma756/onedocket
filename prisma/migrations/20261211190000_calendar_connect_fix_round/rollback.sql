-- Reversible rollback for the fix-round columns (data in them is lost).
DROP INDEX IF EXISTS "connect_sync_jobs_dedupeKey_key";
ALTER TABLE "connect_sync_jobs" DROP COLUMN IF EXISTS "dedupeKey";
ALTER TABLE "connect_calendars" DROP COLUMN IF EXISTS "syncCursor";
