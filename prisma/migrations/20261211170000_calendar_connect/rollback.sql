-- Reversible rollback for SecurCase Connect (additive migration).
DROP TABLE IF EXISTS "connect_oauth_states";
DROP TABLE IF EXISTS "connect_webhook_subscriptions";
DROP TABLE IF EXISTS "connect_sync_jobs";
DROP TABLE IF EXISTS "connect_event_mappings";
DROP TABLE IF EXISTS "connect_calendars";
DROP TABLE IF EXISTS "calendar_connections";
