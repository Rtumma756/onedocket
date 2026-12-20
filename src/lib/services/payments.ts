// SecurCase client portal — payments (spec §8).
// Adapter interface behind the Integration row (provider = "stripe").
// No provider is connected today (no Stripe onboarding — a firm
// decision): Pay ships DISABLED with the exact plain words
// "Online payment isn't set up yet — contact your lawyer to pay."
// There is no mock payment, no test card form, no live charge.
//
// What IS built: the PortalPayment attempt log, the webhook handler
// (signature verification FIRST, idempotent success, one transaction;
// trust receipt only on webhook-confirmed success; trust vs operating
// never mixed), and the stubbed-provider path the tests exercise.
// The webhook handler is provider-agnostic once the signature is
// verified: the route verifies the Stripe signature (HMAC-SHA256 over
// timestamp.payload, Stripe's scheme) and passes the verified event
// in. With no webhook secret configured, every webhook is refused.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { writeAuditEvent } from "../audit";
import { ValidationError, matterAccessFor, matterWriteAccessFor, type Actor, type Db } from "../access";
import { CONFLICT_QUARANTINE_LABEL, CONFLICT_QUARANTINE_STATUS } from "../screening-labels";
import { recordPayment } from "./billing";
import { recordTrustReceipt } from "./trust";
import { ledgerAvailable } from "./trust-ledger";
import { notifyUser, notifyFirmRoles } from "./notifications";
import { requireClientActor } from "./portal";

export const PAY_DISABLED_MESSAGE = "Online payment isn't set up yet — contact your lawyer to pay.";

export async function stripeConnected(db: Db, organizationId: string): Promise<boolean> {
  const row = await db.integration.findFirst({
    where: { organizationId, provider: "stripe" },
    select: { status: true },
  });
  return row?.status === "connected";
}

/** Verify a Stripe webhook signature (HMAC-SHA256, v1 scheme).
 *  Returns false when no secret is configured — an unverifiable
 *  request is refused with 400 and nothing is written. */
export function verifyStripeSignature(rawBody: string, signatureHeader: string | null, secret: string | undefined): boolean {
  if (!secret || !signatureHeader) return false;
  const parts = Object.fromEntries(
    signatureHeader.split(",").map((p) => {
      const [k, v] = p.split("=");
      return [k, v];
    }),
  );
  const ts = parts.t;
  const sig = parts.v1;
  if (!ts || !sig) return false;
  const age = Math.abs(Date.now() / 1000 - Number(ts));
  if (!Number.isFinite(age) || age > 300) return false; // 5-minute replay window
  const expected = createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex");
  try {
    const a = Buffer.from(expected, "hex");
    const b = Buffer.from(sig, "hex");
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export interface PaymentIntentInput {
  invoiceId?: string | null;
  matterId: string;
  amount: number;
  kind: "invoice" | "retainer";
}

/** Create a PortalPayment attempt (initiated) and — when a provider
 *  is connected — a provider Checkout Session. With no provider this
 *  throws the plain-words disabled error: the UI never offers a pay
 *  action, and the service is the second guard. */
export async function createPortalPaymentIntent(
  db: Db, actor: Actor, input: PaymentIntentInput,
): Promise<{ portalPaymentId: string; provider: string; checkoutUrl: string | null }> {
  requireClientActor(actor);
  const access = await matterWriteAccessFor(db, actor, input.matterId);
  const matter = await db.matter.findUnique({ where: { id: access.matter.id }, include: { client: true } });
  if (!matter) throw new ValidationError("That case does not exist.");
  if (!(input.amount > 0) || !Number.isInteger(input.amount)) {
    throw new ValidationError("Enter a whole-dollar amount greater than zero.");
  }
  if (input.kind === "invoice" && !input.invoiceId) throw new ValidationError("Choose an invoice to pay.");
  if (input.kind === "retainer" && input.invoiceId) {
    throw new ValidationError("A payment is for an invoice or a retainer — never both.");
  }
  if (input.kind === "invoice") {
    const invoice = await db.invoice.findFirst({
      where: { id: input.invoiceId as string, matterId: access.matter.id },
      include: { items: true, payments: true },
    });
    if (!invoice) throw new ValidationError("That invoice does not exist for this case.");
    if (invoice.status === "draft") throw new ValidationError("A draft invoice cannot be paid.");
    const total = invoice.items.reduce((a, i) => a + i.amount, 0);
    const paid = invoice.payments.reduce((a, p) => a + p.amount, 0);
    if (paid + input.amount > total) {
      throw new ValidationError(
        `That payment ($${input.amount}) is more than the $${total - paid} outstanding on this invoice.`,
      );
    }
  }
  if (input.kind === "retainer") {
    const retainer = await db.retainer.findFirst({ where: { matterId: access.matter.id } });
    if (!retainer) throw new ValidationError("The firm has not set a retainer for this case yet.");
  }
  const connected = await stripeConnected(db, actor.organizationId);
  if (!connected) throw new ValidationError(PAY_DISABLED_MESSAGE);
  // Provider connected but no Checkout implementation is wired yet:
  // the attempt is logged and the caller is told plainly. (Stripe
  // Checkout creation lands with the onboarding decision; the ledger
  // path below is already complete and tested via the webhook.)
  const portalPayment = await db.portalPayment.create({
    data: {
      invoiceId: input.kind === "invoice" ? (input.invoiceId as string) : null,
      matterId: access.matter.id, clientId: matter.clientId,
      amount: Math.round(input.amount), provider: "stripe", status: "initiated",
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "payment.portal.initiated",
    entityType: "PortalPayment", entityId: portalPayment.id,
    after: { matterId: access.matter.id, amount: portalPayment.amount, kind: input.kind },
  });
  return { portalPaymentId: portalPayment.id, provider: "stripe", checkoutUrl: null };
}

export interface WebhookEvent {
  providerRef: string;
  status: "succeeded" | "failed";
  amount: number;
  method?: string | null;
  failureReason?: string | null;
}

/** The webhook handler (§8.5). Runs in ONE database transaction:
 *  idempotent success (a replayed event is a no-op 200), Payment via
 *  recordPayment semantics for invoices, TrustTransaction via
 *  recordTrustReceipt ONLY on confirmed success for retainers — never
 *  at intent or Checkout Session creation. Trust vs operating are
 *  never mixed: the branch is decided by whether invoiceId is set.
 *  The firm actor for the ledger calls is the matter's responsible
 *  lawyer (or a Firm Owner in the org) — the webhook itself is
 *  provider-signed, not a user session. */
export async function handlePaymentWebhook(
  db: PrismaClient, organizationId: string, event: WebhookEvent,
): Promise<{ ok: boolean; duplicate?: boolean; error?: string; retryable?: boolean }> {
  const portalPayment = await db.portalPayment.findUnique({
    where: { providerRef: event.providerRef },
    include: { matter: { select: { organizationId: true } } },
  });
  if (!portalPayment) return { ok: false, error: "unknown_payment" };
  // The webhook carries no organisation; the matter is the source of
  // truth for the audit org (the route passes "" — never trust it).
  organizationId = portalPayment.matter.organizationId;
  if (portalPayment.status === "succeeded" && event.status === "succeeded") {
    return { ok: true, duplicate: true }; // replayed webhook: no-op
  }
  if (portalPayment.status === "failed" && event.status === "failed") {
    return { ok: true, duplicate: true };
  }
  if (event.status === "failed") {
    await db.portalPayment.update({
      where: { id: portalPayment.id },
      data: { status: "failed", failureReason: event.failureReason ?? "Your payment didn't go through — no money was taken.", completedAt: new Date() },
    });
    await writeAuditEvent(db, {
      organizationId, actorId: null, action: "payment.portal.failed",
      entityType: "PortalPayment", entityId: portalPayment.id,
      after: { amount: portalPayment.amount, providerRef: event.providerRef },
    });
    const matter = await db.matter.findUnique({ where: { id: portalPayment.matterId }, select: { clientId: true } });
    void matter;
    return { ok: true };
  }
  // Success — one transaction, ledger first, then the attempt row.
  const matter = await db.matter.findUnique({
    where: { id: portalPayment.matterId },
    select: { id: true, reference: true, responsibleLawyerId: true, clientId: true, status: true },
  });
  if (!matter) return { ok: false, error: "unknown_matter" };
  // Conflict quarantine (QA fix round 2): the money succeeded at the
  // provider but must not land on a frozen matter. This is neither
  // a failed payment nor "already paid" — leave the attempt row
  // untouched (zero business writes) and report retryable so the
  // provider redelivers; the same event posts once a lawyer clears
  // the matter. Marking it failed would misstate the payment.
  if (matter.status === CONFLICT_QUARANTINE_STATUS) {
    return { ok: false, error: "conflict_quarantine", retryable: true };
  }
  const firmActor = await firmActorForWebhook(db, organizationId, matter.responsibleLawyerId);
  if (!firmActor) return { ok: false, error: "no_firm_actor" };
  try {
    await db.$transaction(async (tx) => {
      if (portalPayment.invoiceId) {
        // Invoice payment: a Payment row, never a TrustTransaction.
        await recordPayment(tx, firmActor, {
          invoiceId: portalPayment.invoiceId,
          amount: portalPayment.amount,
          method: event.method ?? "card",
          receivedAt: new Date().toISOString().slice(0, 10),
        });
      } else {
        // Retainer payment: a TrustTransaction, never a Payment row.
        // First retainer money is Received; later money is Replenished.
        // By-Law 9 Slice 1: prior trust money may live in the ledger
        // (migrated) or legacy rows (pre-migration) — count both.
        const priorLegacy = await tx.trustTransaction.count({ where: { matterId: matter.id } });
        const priorLedger = (await ledgerAvailable(tx))
          ? await tx.trustLedgerEntry.count({ where: { matterId: matter.id, direction: "receipt" } })
          : 0;
        const prior = priorLegacy + priorLedger;
        await recordTrustReceipt(tx, firmActor, {
          matterId: matter.id,
          type: prior === 0 ? "Received" : "Replenished",
          amount: portalPayment.amount,
          note: "Retainer payment via the client portal",
        });
      }
      await tx.portalPayment.update({
        where: { id: portalPayment.id },
        data: { status: "succeeded", method: event.method ?? "card", completedAt: new Date() },
      });
      await writeAuditEvent(tx, {
        organizationId, actorId: null, action: "payment.portal.success",
        entityType: "PortalPayment", entityId: portalPayment.id,
        after: {
          invoiceId: portalPayment.invoiceId, matterId: matter.id,
          amount: portalPayment.amount, method: event.method ?? "card", providerRef: event.providerRef,
        },
      });
    });
  } catch (e) {
    // Quarantine race (matter frozen between the pre-check and the
    // ledger write): same retryable contract as the pre-check —
    // never mark the attempt failed / "already paid".
    if (e instanceof Error && e.message === CONFLICT_QUARANTINE_LABEL) {
      return { ok: false, error: "conflict_quarantine", retryable: true };
    }
    // Overpayment race (invoice became Paid between the amount screen
    // and the webhook): mark the attempt failed, move no money.
    await db.portalPayment.update({
      where: { id: portalPayment.id },
      data: { status: "failed", failureReason: "That invoice is already paid.", completedAt: new Date() },
    });
    return { ok: false, error: (e as Error).message };
  }
  // Notifications (outside the ledger transaction).
  const clientUser = await db.client.findUnique({ where: { id: portalPayment.clientId }, select: { userId: true } });
  if (clientUser?.userId) {
    await notifyUser(db, {
      userId: clientUser.userId, matterId: matter.id, type: "payment.succeeded",
      title: `Payment received: $${portalPayment.amount}${portalPayment.invoiceId ? " on your invoice" : " toward your retainer"}`,
      actionRef: `payment:${portalPayment.id}`,
    });
  }
  await notifyFirmRoles(db, organizationId, ["Lawyer", "Accounting Staff"], {
    matterId: matter.id, type: "payment.received",
    title: `Payment received: $${portalPayment.amount} on ${matter.reference}`,
    actionRef: `payment:${portalPayment.id}`,
  });
  return { ok: true };
}

/** Firm actor for webhook ledger writes: the Firm Owner first —
 *  recordPayment needs invoices.write and recordTrustReceipt needs
 *  trust.write, and only the Owner (and Managing Partner for
 *  invoices) hold both; a plain Lawyer holds neither write grant.
 *  Falls back to the responsible lawyer when no owner exists. */
async function firmActorForWebhook(
  db: Db, organizationId: string, responsibleLawyerId: string | null,
): Promise<Actor | null> {
  const owner = await db.user.findFirst({
    where: { organizationId, status: "active", userRoles: { some: { role: { name: "Firm Owner" } } } },
    select: { id: true },
  });
  if (owner) return { userId: owner.id, organizationId, roles: ["Firm Owner"] };
  if (responsibleLawyerId) {
    const lawyer = await db.user.findFirst({
      where: { id: responsibleLawyerId, organizationId, status: "active" },
      include: { userRoles: { include: { role: true } } },
    });
    if (lawyer) {
      return { userId: lawyer.id, organizationId, roles: lawyer.userRoles.map((ur) => ur.role.name) };
    }
  }
  return null;
}

/** Client-scoped read of one PortalPayment (for the success page).
 *  Null when the payment is not the client's own. */
export async function getPortalPaymentForClient(db: Db, actor: Actor, portalPaymentId: string) {
  requireClientActor(actor);
  const row = await db.portalPayment.findFirst({
    where: { id: portalPaymentId },
    include: { invoice: { select: { number: true } }, matter: { select: { reference: true, title: true } } },
  });
  if (!row) return null;
  try {
    await matterAccessFor(db, actor, row.matterId);
  } catch {
    return null;
  }
  return row;
}

/** Payments listed on an invoice detail (client view): date, amount,
 *  method, receipt reference. Portal payments only — firm-side
 *  payments are already in the invoice's paid total. */
export async function listPortalPaymentsForInvoice(db: Db, actor: Actor, invoiceId: string) {
  requireClientActor(actor);
  const invoice = await db.invoice.findFirst({ where: { id: invoiceId }, select: { matterId: true } });
  if (!invoice) return [];
  try {
    await matterAccessFor(db, actor, invoice.matterId);
  } catch {
    return [];
  }
  return db.portalPayment.findMany({
    where: { invoiceId, status: "succeeded" },
    orderBy: { createdAt: "desc" },
  });
}
