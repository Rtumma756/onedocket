// SecurCase Phase 1 Slice B — email delivery adapter.
//
// Honest-fallback contract (SPEC-PHASE1.md): email is sent ONLY when
// RESEND_API_KEY and MAIL_FROM are both configured, via the Resend
// HTTP API. Otherwise every attempt is recorded in EmailDelivery as
// `no_provider` and callers render the on-screen fallback — a send is
// never faked. Links are absolute only when APP_ORIGIN is configured;
// without it the body carries the relative path, labelled as such.
//
// Bodies are link-only and privilege-safe: no matter titles, client
// names, document names, or internal classifications ever leave by
// email. The recipient signs in to see detail.
//
// Every attempt is an EmailDelivery row (queued | sent | failed |
// dead | no_provider | expired) with a unique (organizationId,
// dedupeKey), so re-queuing the same logical email never
// double-sends. Failures retry on drain with backoff; after
// EMAIL_MAX_ATTEMPTS the row is `dead` — visible, never silently
// dropped. A `no_provider` row is retried by drain once a provider
// is configured — but only while it is still fresh (QA MED-1):
// every template has a TTL matching the link it carries
// (password_reset 1h, verify_email 24h, staff_invite 7d,
// deadline_reminder until due date + 1 day). A queued/no_provider/
// failed row past its TTL is marked `expired` and is NEVER sent —
// a provider appearing days later must not burst out dead reset
// links. Once a row is sent, expired or dead its payload (which
// carries the live token link) is redacted; only metadata remains.
import type { Db } from "../access";

export interface SendMailInput {
  to: string;
  template: string;
  data: Record<string, string>;
  recipientUserId?: string | null;
  dedupeKey?: string | null;
  entityType?: string | null;
  entityId?: string | null;
}

export type MailFetch = (url: string, init: {
  method: string;
  headers: Record<string, string>;
  body: string;
}) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export const EMAIL_MAX_ATTEMPTS = 5;
/** Retry delays after attempts 1..4 (the 5th failure is dead). */
export const EMAIL_RETRY_DELAYS_MS = [60_000, 300_000, 1_800_000, 7_200_000] as const;

export function emailRetryDelayMs(attempt: number): number {
  return EMAIL_RETRY_DELAYS_MS[Math.min(Math.max(attempt, 1), EMAIL_RETRY_DELAYS_MS.length) - 1];
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** How long a queued email stays sendable, per template — matched to
 *  the lifetime of the link it carries (registration.ts issues
 *  password_reset tokens for 1h and verify_email for 24h; staff
 *  invites are 7-day single-use links). deadline_reminder is special:
 *  it expires after its due date + 1 day (see emailExpiresAt), so it
 *  has no fixed TTL here. Unknown templates get the invite-length
 *  default rather than living forever. */
export const EMAIL_TEMPLATE_TTL_MS: Record<string, number> = {
  password_reset: HOUR_MS,
  verify_email: DAY_MS,
  staff_invite: 7 * DAY_MS,
  notification: 7 * DAY_MS,
};
export const EMAIL_DEFAULT_TTL_MS = 7 * DAY_MS;

/** Expiry instant for a fresh email of this template. For
 *  deadline_reminder with a due date (YYYY-MM-DD): the end of
 *  due+1 day, i.e. start-of-due-date + 2 days — a reminder sent the
 *  day after the deadline is still useful, one sent later is noise.
 *  Floor of 24h from queueing so a freshly generated overdue
 *  escalation (due date already past) can still send today, while a
 *  reminder queued before the deadline and left unsent still
 *  expires at due+1. Without a due date, 48h from queueing. */
export function emailExpiryFor(
  template: string,
  data: Record<string, string>,
  queuedAt: Date,
): Date {
  if (template === "deadline_reminder") {
    const due = data.dueDate ? Date.parse(`${data.dueDate}T00:00:00.000Z`) : NaN;
    if (!Number.isNaN(due)) {
      return new Date(Math.max(due + 2 * DAY_MS, queuedAt.getTime() + DAY_MS));
    }
    return new Date(queuedAt.getTime() + 2 * DAY_MS);
  }
  return new Date(queuedAt.getTime() + (EMAIL_TEMPLATE_TTL_MS[template] ?? EMAIL_DEFAULT_TTL_MS));
}

/** Expiry instant for a stored row. New rows carry payload.expiresAt;
 *  legacy rows (queued before MED-1) fall back to createdAt + TTL,
 *  with the reminder due date recovered from the rendered body. */
export function emailExpiresAt(row: {
  template: string;
  createdAt: Date;
  payload: unknown;
}): Date {
  const p = (row.payload ?? {}) as { expiresAt?: unknown; text?: unknown; dueDate?: unknown };
  if (typeof p.expiresAt === "string") {
    const t = Date.parse(p.expiresAt);
    if (!Number.isNaN(t)) return new Date(t);
  }
  if (row.template === "deadline_reminder") {
    const dueDate = typeof p.dueDate === "string"
      ? p.dueDate
      : typeof p.text === "string"
        ? /Due date: (\d{4}-\d{2}-\d{2})/.exec(p.text)?.[1]
        : undefined;
    return emailExpiryFor(row.template, dueDate ? { dueDate } : {}, row.createdAt);
  }
  return emailExpiryFor(row.template, {}, row.createdAt);
}

/** Payload replacement once a row is sent/expired/dead: the rendered
 *  body (with its live token link) is purged, metadata is kept. */
export function redactedEmailPayload(template: string, reason: "sent" | "expired" | "dead"): {
  redacted: true; reason: string; template: string;
} {
  return { redacted: true, reason, template };
}

function payloadIsRedacted(payload: unknown): boolean {
  return Boolean(payload && typeof payload === "object" && (payload as { redacted?: unknown }).redacted === true);
}

export interface MailConfig {
  apiKey: string | null;
  from: string | null;
  origin: string | null;
  configured: boolean;
  /** Why email cannot send, when it cannot. */
  reason: "no_provider" | "no_sender_configured" | null;
}

export function mailConfig(env: Record<string, string | undefined> = process.env): MailConfig {
  const apiKey = env.RESEND_API_KEY?.trim() || null;
  const from = env.MAIL_FROM?.trim() || null;
  const origin = env.APP_ORIGIN?.trim().replace(/\/+$/, "") || null;
  if (!apiKey) return { apiKey, from, origin, configured: false, reason: "no_provider" };
  if (!from) return { apiKey, from, origin, configured: false, reason: "no_sender_configured" };
  return { apiKey, from, origin, configured: true, reason: null };
}

export function mailConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return mailConfig(env).configured;
}

/** True only when a real send can happen (env provider configured).
 *  An Integration row alone never claims email is available. */
export async function mailProviderConnected(_db: Db, _organizationId: string): Promise<boolean> {
  return mailConfigured();
}

/** Absolute link when APP_ORIGIN is set; otherwise the relative path,
 *  labelled so nobody mistakes it for a clickable absolute URL. */
export function mailLink(path: string, env: Record<string, string | undefined> = process.env): string {
  const { origin } = mailConfig(env);
  const p = path.startsWith("/") ? path : `/${path}`;
  return origin ? `${origin}${p}` : `${p} (relative link — APP_ORIGIN is not configured; open this path on the SecurCase site)`;
}

export interface RenderedMail {
  subject: string;
  text: string;
}

const TEMPLATE_PATHS: Record<string, (data: Record<string, string>) => string> = {
  verify_email: (d) => `/auth/verify?token=${encodeURIComponent(d.token ?? "")}`,
  password_reset: (d) => `/auth/reset?token=${encodeURIComponent(d.token ?? "")}`,
  staff_invite: (d) => d.linkPath || `/auth/invite?token=${encodeURIComponent(d.token ?? "")}`,
  deadline_reminder: (d) => d.linkPath || "/app/docket",
  notification: (d) => d.linkPath || "/app/profile",
};

const TEMPLATE_COPY: Record<string, { subject: string; intro: string }> = {
  verify_email: {
    subject: "Verify your email — SecurCase",
    intro: "Confirm this email address for your SecurCase account using the link below. The link expires in 24 hours.",
  },
  password_reset: {
    subject: "Reset your password — SecurCase",
    intro: "A password reset was requested for your SecurCase account. Use the link below within 1 hour. If you did not ask for this, ignore this email.",
  },
  staff_invite: {
    subject: "You have been invited to SecurCase",
    intro: "You have been invited to join a firm on SecurCase. Use the link below to set up your account.",
  },
  deadline_reminder: {
    subject: "Deadline reminder — SecurCase",
    intro: "A confirmed deadline needs your attention. Sign in to SecurCase to see the details.",
  },
  notification: {
    subject: "New notification — SecurCase",
    intro: "You have a new notification in SecurCase. Sign in to see it.",
  },
};

/** Render a template. Link-only, privilege-safe: only the recipient's
 *  own name and a due date (when supplied) appear — never matter,
 *  client, or document detail. Unknown templates get generic copy. */
export function renderMail(
  template: string,
  data: Record<string, string>,
  env: Record<string, string | undefined> = process.env,
): RenderedMail {
  const copy = TEMPLATE_COPY[template] ?? {
    subject: "SecurCase",
    intro: "You have an update in SecurCase. Sign in to see it.",
  };
  const path = (TEMPLATE_PATHS[template] ?? (() => data.linkPath || "/app"))(data);
  const lines = [
    data.name ? `Hello ${data.name},` : "Hello,",
    "",
    copy.intro,
  ];
  if (template === "deadline_reminder" && data.dueDate) {
    lines.push("", `Due date: ${data.dueDate}`);
  }
  lines.push("", mailLink(path, env), "", "— SecurCase (Beta)");
  return { subject: copy.subject, text: lines.join("\n") };
}

interface DeliveryRow {
  id: string;
  organizationId: string;
  recipientEmail: string;
  template: string;
  subject: string;
  status: string;
  payload: unknown;
  dedupeKey: string | null;
  attempts: number;
  createdAt: Date;
}

function payloadText(row: DeliveryRow): string {
  const p = row.payload as { text?: unknown } | null;
  return typeof p?.text === "string" ? p.text : "";
}

/** Record (or return the existing deduped) EmailDelivery row.
 *  Status starts `queued` when a provider is configured, else
 *  `no_provider` — the attempt is on record either way. */
export async function queueEmail(
  db: Db,
  organizationId: string,
  input: SendMailInput,
  env: Record<string, string | undefined> = process.env,
) {
  if (input.dedupeKey) {
    const existing = await db.emailDelivery.findFirst({
      where: { organizationId, dedupeKey: input.dedupeKey },
    });
    if (existing) return existing;
  }
  const config = mailConfig(env);
  const rendered = renderMail(input.template, input.data, env);
  try {
    return await db.emailDelivery.create({
      data: {
        organizationId,
        recipientUserId: input.recipientUserId ?? null,
        recipientEmail: input.to,
        template: input.template,
        subject: rendered.subject,
        status: config.configured ? "queued" : "no_provider",
        provider: config.configured ? "resend" : null,
        // The rendered body is stored so drain can retry the exact
        // email. It is link-only (see renderMail); for verify/reset
        // that link carries the single-use token, so this table must
        // be treated as sensitive like VerificationToken. expiresAt
        // bounds how long the row may be sent (MED-1); the payload
        // is redacted once the row is sent/expired/dead.
        payload: {
          text: rendered.text,
          expiresAt: emailExpiryFor(input.template, input.data, new Date()).toISOString(),
          ...(input.data.dueDate ? { dueDate: input.data.dueDate } : {}),
        },
        dedupeKey: input.dedupeKey ?? null,
        lastError: config.configured ? null : config.reason,
        entityType: input.entityType ?? null,
        entityId: input.entityId ?? null,
      },
    });
  } catch (e) {
    // Unique (organizationId, dedupeKey) race: the other writer won.
    if (input.dedupeKey) {
      const existing = await db.emailDelivery.findFirst({
        where: { organizationId, dedupeKey: input.dedupeKey },
      });
      if (existing) return existing;
    }
    throw e;
  }
}

/** Mark a stale row expired and purge its payload token. Metadata
 *  (template, recipient, attempts, timestamps) is kept. */
export async function expireEmailDelivery(
  db: Db,
  row: DeliveryRow,
  now: Date = new Date(),
): Promise<void> {
  await db.emailDelivery.update({
    where: { id: row.id },
    data: {
      status: "expired",
      payload: redactedEmailPayload(row.template, "expired"),
      nextAttemptAt: null,
      lastError: `expired_before_send: ${row.template} email passed its send window (${emailExpiresAt(row).toISOString()}) and was not sent`,
    },
  });
  void now;
}

/** Scrub a terminal row's payload if it still carries the body
 *  (legacy rows sent/dead before MED-1). Returns whether the row is
 *  now redacted (already-redacted counts as done). */
async function scrubTerminalPayload(db: Db, row: DeliveryRow): Promise<boolean> {
  if (payloadIsRedacted(row.payload)) return true;
  const reason = row.status === "sent" ? "sent" : row.status === "expired" ? "expired" : "dead";
  return db.emailDelivery.update({
    where: { id: row.id },
    data: { payload: redactedEmailPayload(row.template, reason) },
  }).then(() => true).catch(() => false);
}

/** Bulk-expire stale pending rows (QA LOW-4): one updateMany per
 *  template instead of a row-at-a-time expiry, so a backlog of stale
 *  rows is swept cheaply and never consumes the drain's send budget.
 *  The status guard keeps a row concurrently sent/expired by another
 *  drain from being clobbered. Returns rows actually expired. */
async function expireEmailDeliveriesBulk(
  db: Db,
  rows: { id: string; template: string }[],
): Promise<number> {
  const byTemplate = new Map<string, string[]>();
  for (const row of rows) {
    const ids = byTemplate.get(row.template) ?? [];
    ids.push(row.id);
    byTemplate.set(row.template, ids);
  }
  let expired = 0;
  for (const [template, ids] of byTemplate) {
    const res = await db.emailDelivery.updateMany({
      where: { id: { in: ids }, status: { in: ["queued", "no_provider", "failed"] } },
      data: {
        status: "expired",
        payload: redactedEmailPayload(template, "expired"),
        nextAttemptAt: null,
        lastError: `expired_before_send: ${template} email passed its send window and was not sent`,
      },
    });
    expired += res.count;
  }
  return expired;
}

/** Scrub EVERY terminal row still carrying a payload body (QA
 *  LOW-3). The old drain took the oldest `limit` terminal rows and
 *  skipped already-redacted ones in memory, so once `limit` redacted
 *  rows sat at the head of the queue a legacy token-bearing row
 *  behind them was never reached — starvation forever. The query now
 *  filters to unredacted payloads only and batches loop until none
 *  remain. Raw SQL because a Prisma JSON-path filter cannot express
 *  "redacted is not true" for rows where the key is absent (the
 *  path evaluates to SQL NULL and NOT NULL is NULL, excluding
 *  exactly the legacy rows); jsonb containment has no such hole:
 *  {text:…} does not contain {redacted:true}, {redacted:true,…}
 *  does. A no-progress batch (updates failing) breaks the loop
 *  rather than spinning. Returns rows scrubbed. */
async function scrubLegacyTerminalPayloads(db: Db): Promise<number> {
  const BATCH = 500;
  let scrubbed = 0;
  for (;;) {
    const rows = await db.$queryRaw<{ id: string; template: string; status: string }[]>`
      SELECT "id", "template", "status" FROM "email_deliveries"
      WHERE "status" IN ('sent', 'dead', 'expired')
        AND NOT ("payload" @> '{"redacted": true}'::jsonb)
      ORDER BY "createdAt" ASC, "id" ASC
      LIMIT ${BATCH}`;
    if (!rows.length) break;
    // One updateMany per (status, template): the redacted payload
    // records both. Status guard avoids clobbering a row whose
    // status changed under us.
    const groups = new Map<string, { status: string; template: string; ids: string[] }>();
    for (const row of rows) {
      const k = `${row.status}|${row.template}`;
      const g = groups.get(k) ?? { status: row.status, template: row.template, ids: [] };
      g.ids.push(row.id);
      groups.set(k, g);
    }
    let progressed = 0;
    for (const g of groups.values()) {
      const reason = g.status === "sent" ? "sent" : g.status === "expired" ? "expired" : "dead";
      const res = await db.emailDelivery.updateMany({
        where: { id: { in: g.ids }, status: g.status },
        data: { payload: redactedEmailPayload(g.template, reason) },
      }).catch(() => ({ count: 0 }));
      progressed += res.count;
    }
    scrubbed += progressed;
    if (progressed === 0 || rows.length < BATCH) break;
  }
  return scrubbed;
}

/** Attempt one delivery row now. Never throws for a provider failure;
 *  the outcome is written back to the row. A row past its template
 *  TTL is expired, never sent (MED-1) — checked before the provider,
 *  so stale token links are purged even while no provider exists. */
export async function attemptEmailDelivery(
  db: Db,
  row: DeliveryRow,
  opts: { env?: Record<string, string | undefined>; fetchFn?: MailFetch; now?: Date } = {},
): Promise<{ sent: boolean; reason?: string; status: string }> {
  const env = opts.env ?? process.env;
  const config = mailConfig(env);
  const now = opts.now ?? new Date();
  if (row.status === "sent") {
    await scrubTerminalPayload(db, row);
    return { sent: true, status: "sent" };
  }
  if (row.status === "dead" || row.status === "expired") {
    await scrubTerminalPayload(db, row);
    return { sent: false, reason: row.status, status: row.status };
  }
  if (emailExpiresAt(row).getTime() <= now.getTime()) {
    await expireEmailDelivery(db, row, now);
    return { sent: false, reason: "expired", status: "expired" };
  }
  if (!config.configured) {
    await db.emailDelivery.update({
      where: { id: row.id },
      data: { status: "no_provider", provider: null, lastError: config.reason },
    });
    return { sent: false, reason: config.reason ?? "no_provider", status: "no_provider" };
  }
  const fetchFn: MailFetch = opts.fetchFn ?? ((url, init) => fetch(url, init) as ReturnType<MailFetch>);
  const attempts = row.attempts + 1;
  try {
    const res = await fetchFn("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
        // Resend idempotency: a retry of the same row never double-sends.
        "Idempotency-Key": row.dedupeKey ?? row.id,
      },
      body: JSON.stringify({
        from: config.from,
        to: [row.recipientEmail],
        subject: row.subject,
        text: payloadText(row),
      }),
    });
    const body = (await res.json().catch(() => null)) as { id?: unknown; message?: unknown } | null;
    if (!res.ok) {
      throw new Error(`Resend HTTP ${res.status}${typeof body?.message === "string" ? `: ${body.message}` : ""}`);
    }
    await db.emailDelivery.update({
      where: { id: row.id },
      data: {
        status: "sent",
        provider: "resend",
        providerRef: typeof body?.id === "string" ? body.id : null,
        attempts,
        sentAt: now,
        nextAttemptAt: null,
        lastError: null,
        // Purge the rendered body/token link; keep metadata (MED-1).
        payload: redactedEmailPayload(row.template, "sent"),
      },
    });
    return { sent: true, status: "sent" };
  } catch (e) {
    const message = (e instanceof Error ? e.message : String(e)).slice(0, 500);
    const dead = attempts >= EMAIL_MAX_ATTEMPTS;
    await db.emailDelivery.update({
      where: { id: row.id },
      data: {
        status: dead ? "dead" : "failed",
        provider: "resend",
        attempts,
        lastError: message,
        nextAttemptAt: dead ? null : new Date(now.getTime() + emailRetryDelayMs(attempts)),
        // Dead rows purge the payload token; failed rows keep the
        // body so the retry sends the exact email (MED-1).
        ...(dead ? { payload: redactedEmailPayload(row.template, "dead") } : {}),
      },
    });
    return { sent: false, reason: dead ? "dead" : "send_failed", status: dead ? "dead" : "failed" };
  }
}

/** Queue-or-send: record the attempt, send immediately when a
 *  provider is configured. Return shape is unchanged for existing
 *  callers ({ sent, reason? }) — no_provider is honest, never faked. */
export async function sendMail(
  db: Db,
  organizationId: string,
  input: SendMailInput,
  opts: { env?: Record<string, string | undefined>; fetchFn?: MailFetch } = {},
): Promise<{ sent: boolean; reason?: string }> {
  const env = opts.env ?? process.env;
  let row;
  try {
    row = await queueEmail(db, organizationId, input, env);
  } catch {
    // Recording failed (e.g. unknown organisation). Without a provider
    // the honest answer is still no_provider; with one, refuse rather
    // than send unrecorded.
    const config = mailConfig(env);
    return config.configured
      ? { sent: false, reason: "send_failed" }
      : { sent: false, reason: config.reason ?? "no_provider" };
  }
  if (row.status === "sent") return { sent: true };
  const result = await attemptEmailDelivery(db, row, { env, fetchFn: opts.fetchFn });
  return result.sent ? { sent: true } : { sent: false, reason: result.reason };
}

/** Drain email rows. Sendable rows (queued, failed-and-due, and
 *  no_provider once a provider is configured) are attempted; rows
 *  past their template TTL are expired and NEVER sent, provider or
 *  not (MED-1) — including failed rows still in backoff and
 *  no_provider rows while no provider exists, so stale token links
 *  are purged instead of bursting out later. Terminal rows whose
 *  payload still carries a body (legacy sent/dead) are scrubbed.
 *  Called from the daily cron; backoff times are honoured on drain,
 *  so with daily cron a retry may wait until the next drain —
 *  labelled in the UI.
 *
 *  QA LOW-4: `limit` is the SEND budget only. Pending rows are
 *  scanned oldest-first in batches; stale rows are bulk-expired as
 *  the scan passes them and not-yet-sendable rows (backoff, no
 *  provider) are skipped — neither consumes the budget, and the
 *  scan keeps going until `limit` sendable rows are collected or
 *  the queue is exhausted. A fresh row queued behind any number of
 *  stale rows therefore sends in the same drain instead of waiting
 *  (with daily cron, possibly past its own TTL). QA LOW-3: the
 *  legacy-payload scrub filters unredacted rows in the query and
 *  loops until none remain (see scrubLegacyTerminalPayloads). */
export async function drainEmailQueue(
  db: Db,
  opts: { limit?: number; env?: Record<string, string | undefined>; fetchFn?: MailFetch; now?: Date } = {},
): Promise<{
  attempted: number; sent: number; failed: number; dead: number;
  noProvider: number; expired: number; scrubbed: number;
}> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  const config = mailConfig(env);
  const limit = opts.limit ?? 50;
  const out = { attempted: 0, sent: 0, failed: 0, dead: 0, noProvider: 0, expired: 0, scrubbed: 0 };
  if (limit <= 0) return out;

  const SCAN_BATCH = 500;
  const sendable: Awaited<ReturnType<typeof db.emailDelivery.findMany>> = [];
  // Keyset pagination on (createdAt, id): rows expire (leave the
  // pending set) as the scan passes them, so an offset or a Prisma
  // cursor record would drift; the keyset position does not.
  let after: { createdAt: Date; id: string } | undefined;
  while (sendable.length < limit) {
    const rows = await db.emailDelivery.findMany({
      where: {
        status: { in: ["queued", "no_provider", "failed"] },
        ...(after
          ? {
              OR: [
                { createdAt: { gt: after.createdAt } },
                { createdAt: after.createdAt, id: { gt: after.id } },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: SCAN_BATCH,
    });
    if (!rows.length) break;
    after = { createdAt: rows[rows.length - 1].createdAt, id: rows[rows.length - 1].id };
    const stale: { id: string; template: string }[] = [];
    for (const row of rows) {
      if (emailExpiresAt(row).getTime() <= now.getTime()) {
        stale.push({ id: row.id, template: row.template });
        continue;
      }
      // Not sendable yet: failed rows wait out their backoff;
      // no_provider rows wait for a provider to exist. Skipped
      // without consuming the send budget; a later drain (or the
      // provider appearing) picks them up.
      if (row.status === "failed" && row.nextAttemptAt && row.nextAttemptAt.getTime() > now.getTime()) continue;
      if (row.status === "no_provider" && !config.configured) continue;
      if (sendable.length < limit) sendable.push(row);
    }
    if (stale.length) out.expired += await expireEmailDeliveriesBulk(db, stale);
    if (rows.length < SCAN_BATCH) break;
  }

  for (const row of sendable) {
    out.attempted++;
    const r = await attemptEmailDelivery(db, row, { env, fetchFn: opts.fetchFn, now });
    if (r.status === "sent") out.sent++;
    else if (r.status === "dead") out.dead++;
    else if (r.status === "no_provider") out.noProvider++;
    else if (r.status === "expired") out.expired++;
    else out.failed++;
  }
  // Legacy terminal rows: purge any payload body still stored,
  // however many already-redacted rows precede them (LOW-3).
  out.scrubbed = await scrubLegacyTerminalPayloads(db);
  return out;
}
