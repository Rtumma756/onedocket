// Pure label constants shared by server services and client UI.
// (Client components must not import the server services themselves.)
export const BASIC_SCREENING_LABEL = "Basic screening only — not antivirus";
export const RETENTION_REPORT_ONLY_LABEL =
  "Report only — Phase 1 never auto-deletes. Disposition is a human decision after review.";
export const RETENTION_ENTITY_TYPES = ["Document", "Matter", "Client", "Communication", "TrustTransaction", "TrustLedgerEntry"] as const;
export const BACKUP_HONESTY_LABEL =
  "Application-level export snapshot — not a managed point-in-time (PITR) backup. " +
  "Provider backup/PITR settings are unevidenced from this app and need provider access to verify.";
export const RESTORE_DRILL_LABEL =
  "Restore drill — synthetic organisation only. Never overwrites an existing firm; restored users cannot sign in.";
