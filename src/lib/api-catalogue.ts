// SecurCase Phase 1 Slice A — API scope + webhook event catalogue.
// Shared by the server service (api-platform.ts) and the admin UI
// (client component), so it must stay free of server-only imports.
export const API_SCOPES = [
  "matters:read",
  "clients:read",
  "documents:read",
  "webhooks:manage",
  "trust:read",
] as const;
export type ApiScope = (typeof API_SCOPES)[number];

export const WEBHOOK_EVENT_TYPES = [
  "matter.created",
  "document.uploaded",
  "webhook.test",
  // By-Law 9 Slice 3 trust events: payloads carry ids/amounts only,
  // never client identity. trust.reconciliation.signed is reserved
  // for Slice 4 (monthly package signing) — type only, not emitted
  // until that slice lands.
  "trust.receipt.posted",
  "trust.disbursement.posted",
  "trust.transfer.posted",
  "trust.alert.raised",
  "trust.reconciliation.signed",
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];
