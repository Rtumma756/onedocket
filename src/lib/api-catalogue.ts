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
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];
