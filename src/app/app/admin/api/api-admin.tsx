// Administration — API keys & webhooks (client).
// One shared notice banner (same pattern as staff-roles): the creating
// form revalidates the page, so a one-time secret rendered inside the
// form could unmount before it is copied. Actions are called directly
// from this component, which never unmounts, and the secret is shown
// in the banner until dismissed.
"use client";

import { useState, type FormEvent } from "react";
import { Button, Callout, Card, EmptyState, Field, Input, Pill } from "@/components/ui/primitives";
import { API_SCOPES, WEBHOOK_EVENT_TYPES } from "@/lib/api-catalogue";
import type {
  ApiCredentialRow, WebhookDeliveryRow, WebhookSubscriptionRow,
} from "@/lib/services/api-platform";
import {
  createApiKeyAction, createWebhookAction, deleteWebhookAction,
  drainOutboxAction, replayDeliveryAction, revokeApiKeyAction,
  rotateApiKeyAction, setWebhookStatusAction, testWebhookAction,
  type ApiActionState,
} from "./actions";

function fmt(d: Date | string | null): string {
  if (!d) return "—";
  return new Date(d).toLocaleString("en-CA", { dateStyle: "medium", timeStyle: "short" });
}

function statusPill(status: string) {
  switch (status) {
    case "active": return <Pill tone="green">Active</Pill>;
    case "revoked": return <Pill tone="red">Revoked</Pill>;
    case "disabled": return <Pill tone="amber">Disabled</Pill>;
    case "delivered": return <Pill tone="green">Delivered</Pill>;
    case "pending": return <Pill tone="info">Pending</Pill>;
    case "failed": return <Pill tone="amber">Failed — will retry</Pill>;
    case "dead_letter": return <Pill tone="red">Dead letter</Pill>;
    default: return <Pill tone="info">{status}</Pill>;
  }
}

export function ApiAdmin({
  credentials, subscriptions, deliveries,
}: {
  credentials: ApiCredentialRow[];
  subscriptions: WebhookSubscriptionRow[];
  deliveries: WebhookDeliveryRow[];
}) {
  const [notice, setNotice] = useState<ApiActionState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function run(key: string, fn: (fd: FormData) => Promise<ApiActionState>, fd: FormData) {
    setBusy(key);
    try {
      setNotice(await fn(fd));
    } finally {
      setBusy(null);
    }
  }
  const submit = (key: string, fn: (fd: FormData) => Promise<ApiActionState>) =>
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      await run(key, fn, new FormData(e.currentTarget));
    };
  const act = (key: string, fn: (fd: FormData) => Promise<ApiActionState>, fields: Record<string, string>) =>
    async () => {
      const fd = new FormData();
      for (const [k, v] of Object.entries(fields)) fd.set(k, v);
      await run(key, fn, fd);
    };

  return (
    <div className="space-y-6">
      {notice && (notice.ok || notice.error) && (
        <Callout tone={notice.error ? "amber" : "green"}>
          <p>{notice.error ?? notice.message}</p>
          {notice.secret && (
            <div className="mt-2">
              <p className="text-[13px] font-semibold">{notice.secretLabel}</p>
              <code className="mt-1 block break-all rounded-[8px] bg-white px-3 py-2 text-[13px] text-[#1a2233]">
                {notice.secret}
              </code>
              <p className="mt-1 text-[13px]">Copy it now — it cannot be shown again. Only its hash is stored.</p>
              <Button variant="secondary" className="mt-2" onClick={() => setNotice(null)}>
                I have copied it
              </Button>
            </div>
          )}
        </Callout>
      )}

      <Callout tone="info">
        <p>
          <strong>How keys work:</strong> a key acts as the person who created it — it can only
          read what that person can read, further limited by its scopes. These are not sandbox
          keys; they read real firm data within those limits. Rate limit: 120 requests/minute/key.
        </p>
        <p className="mt-1">
          <strong>Webhook retries:</strong> failed deliveries retry after 1m / 5m / 30m / 2h / 12h,
          honoured when the outbox drains. The automatic drain runs <strong>once a day</strong> on
          the free tier, so a retry can wait until the next daily drain — use “Drain now” or
          “Replay” for immediate delivery.
        </p>
      </Callout>

      <Card>
        <h2 className="mb-1 text-[17px] font-semibold text-[#1a2233]">API keys</h2>
        <p className="mb-4 text-[13px] text-[#5b6577]">
          Use as <code>Authorization: Bearer &lt;key&gt;</code> against <code>/api/v1/matters</code> and{" "}
          <code>/api/v1/clients</code>. Mutating calls require an <code>Idempotency-Key</code> header.
        </p>
        <form onSubmit={submit("create-key", (fd) => createApiKeyAction({ ok: false }, fd))} className="mb-5">
          <Field label="Key name" htmlFor="key-name">
            <Input id="key-name" name="name" required placeholder="e.g. Accounting sync" />
          </Field>
          <fieldset className="mb-4">
            <legend className="mb-1 text-[15px] font-semibold text-[#1a2233]">Scopes</legend>
            <div className="flex flex-wrap gap-3">
              {API_SCOPES.map((scope) => (
                <label key={scope} className="flex items-center gap-1.5 text-[14px] text-[#1a2233]">
                  <input type="checkbox" name="scopes" value={scope} className="h-4 w-4" />
                  {scope}
                </label>
              ))}
            </div>
            <p className="mt-1 text-[13px] text-[#5b6577]">
              documents:read is reserved for document endpoints in a later round — no document
              bytes are exposed by the API yet.
            </p>
          </fieldset>
          <Button type="submit" disabled={busy === "create-key"}>
            {busy === "create-key" ? "Creating…" : "Create key"}
          </Button>
        </form>
        {credentials.length === 0 ? (
          <EmptyState title="No API keys yet" body="Create a key above to let an integration read matters or clients." />
        ) : (
          <ul className="divide-y divide-[#eef1f6]">
            {credentials.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <p className="text-[15px] font-medium text-[#1a2233]">
                    {c.name} <code className="text-[13px] text-[#5b6577]">{c.prefix}…</code>
                  </p>
                  <p className="text-[13px] text-[#5b6577]">
                    {c.scopes.join(", ") || "no scopes"} · created {fmt(c.createdAt)} · last used {fmt(c.lastUsedAt)}
                  </p>
                </div>
                {statusPill(c.status)}
                {c.status === "active" && (
                  <>
                    <Button variant="secondary" disabled={busy === `rotate:${c.id}`}
                      onClick={act(`rotate:${c.id}`, (fd) => rotateApiKeyAction({ ok: false }, fd), { credentialId: c.id })}>
                      Rotate
                    </Button>
                    <Button variant="danger" disabled={busy === `revoke:${c.id}`}
                      onClick={act(`revoke:${c.id}`, (fd) => revokeApiKeyAction({ ok: false }, fd), { credentialId: c.id })}>
                      Revoke
                    </Button>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <h2 className="mb-1 text-[17px] font-semibold text-[#1a2233]">Webhooks</h2>
        <p className="mb-4 text-[13px] text-[#5b6577]">
          Signed with HMAC-SHA256 (<code>SecurCase-Signature</code>, <code>SecurCase-Timestamp</code>,{" "}
          <code>SecurCase-Event-Id</code>). Payloads carry ids and titles only — never document
          content or internal notes. HTTPS endpoints only; private/loopback targets are blocked.
        </p>
        <form onSubmit={submit("create-webhook", (fd) => createWebhookAction({ ok: false }, fd))} className="mb-5">
          <Field label="Webhook name" htmlFor="wh-name">
            <Input id="wh-name" name="name" required placeholder="e.g. CRM sync" />
          </Field>
          <Field label="Endpoint URL (https)" htmlFor="wh-url">
            <Input id="wh-url" name="url" required type="url" placeholder="https://example.com/securcase-webhook" />
          </Field>
          <fieldset className="mb-4">
            <legend className="mb-1 text-[15px] font-semibold text-[#1a2233]">Events</legend>
            <div className="flex flex-wrap gap-3">
              {WEBHOOK_EVENT_TYPES.filter((t) => t !== "webhook.test").map((t) => (
                <label key={t} className="flex items-center gap-1.5 text-[14px] text-[#1a2233]">
                  <input type="checkbox" name="eventTypes" value={t} className="h-4 w-4" />
                  {t}
                </label>
              ))}
            </div>
          </fieldset>
          <Button type="submit" disabled={busy === "create-webhook"}>
            {busy === "create-webhook" ? "Creating…" : "Create webhook"}
          </Button>
        </form>
        {subscriptions.length === 0 ? (
          <EmptyState title="No webhooks yet" body="Create a webhook above to receive matter.created and document.uploaded events." />
        ) : (
          <ul className="divide-y divide-[#eef1f6]">
            {subscriptions.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <p className="text-[15px] font-medium text-[#1a2233]">{s.name}</p>
                  <p className="break-all text-[13px] text-[#5b6577]">
                    {s.url} · {s.eventTypes.join(", ")} · last delivered {fmt(s.lastDeliveryAt)}
                  </p>
                </div>
                {statusPill(s.status)}
                <Button variant="secondary" disabled={busy === `test:${s.id}`}
                  onClick={act(`test:${s.id}`, (fd) => testWebhookAction({ ok: false }, fd), { subscriptionId: s.id })}>
                  Send test
                </Button>
                <Button variant="secondary" disabled={busy === `status:${s.id}`}
                  onClick={act(`status:${s.id}`, (fd) => setWebhookStatusAction({ ok: false }, fd),
                    { subscriptionId: s.id, status: s.status === "active" ? "disabled" : "active" })}>
                  {s.status === "active" ? "Disable" : "Enable"}
                </Button>
                <Button variant="danger" disabled={busy === `delete:${s.id}`}
                  onClick={act(`delete:${s.id}`, (fd) => deleteWebhookAction({ ok: false }, fd), { subscriptionId: s.id })}>
                  Delete
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-[17px] font-semibold text-[#1a2233]">Deliveries</h2>
            <p className="text-[13px] text-[#5b6577]">Most recent 50. Dead-lettered deliveries are kept, never silently dropped.</p>
          </div>
          <Button variant="secondary" disabled={busy === "drain"}
            onClick={act("drain", (fd) => drainOutboxAction({ ok: false }, fd), {})}>
            {busy === "drain" ? "Draining…" : "Drain now"}
          </Button>
        </div>
        {deliveries.length === 0 ? (
          <EmptyState title="No deliveries yet" body="Deliveries appear when a subscribed event happens, or send a test webhook above." />
        ) : (
          <ul className="divide-y divide-[#eef1f6]">
            {deliveries.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <p className="text-[15px] font-medium text-[#1a2233]">{d.eventType}</p>
                  <p className="text-[13px] text-[#5b6577]">
                    {fmt(d.createdAt)} · attempts {d.attemptCount}
                    {d.lastStatusCode ? ` · HTTP ${d.lastStatusCode}` : ""}
                    {d.nextAttemptAt && d.status !== "delivered" ? ` · next retry ${fmt(d.nextAttemptAt)}` : ""}
                    {d.lastError ? ` · ${d.lastError}` : ""}
                  </p>
                </div>
                {statusPill(d.status)}
                {d.status !== "delivered" && (
                  <Button variant="secondary" disabled={busy === `replay:${d.id}`}
                    onClick={act(`replay:${d.id}`, (fd) => replayDeliveryAction({ ok: false }, fd), { deliveryId: d.id })}>
                    Replay
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
