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
// Restore/import conflict quarantine (QA flag, 2026-12-20): an imported
// package carries no lawyer-cleared conflict case for the NEW firm, so
// imported clients restart at conflictCheckStatus "not_run" and every
// imported matter that was not already closed lands in this status —
// never auto-cleared, never open. Release requires a lawyer-cleared
// conflict case in the new firm (matters.ts reopenMatter gate).
export const CONFLICT_QUARANTINE_STATUS = "conflict_quarantine";
export const CONFLICT_QUARANTINE_LABEL =
  "Conflict quarantine (restore/import): no lawyer-cleared conflict case exists for this client in this firm yet. " +
  "Run the conflict check in Conflicts and have a lawyer record the clearance decision before this matter can open. " +
  "The system never clears an intake by itself.";
