// POST /api/payments/webhook — Stripe webhook (§8.5). Signature
// verification FIRST on the raw body; an unverifiable request is
// refused with 400 and nothing is written. No auth cookie
// (provider-signed). Idempotent: a replayed success is a no-op 200.
import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { handlePaymentWebhook, verifyStripeSignature, type WebhookEvent } from "@/lib/services/payments";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const rawBody = await req.text();
  const signature = req.headers.get("stripe-signature");
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!verifyStripeSignature(rawBody, signature, secret)) {
    console.warn("[payments webhook] signature verification failed — refusing");
    return NextResponse.json({ error: "Invalid signature." }, { status: 400 });
  }
  let event: { type?: string; data?: { object?: Record<string, unknown> } };
  try {
    event = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid body." }, { status: 400 });
  }
  const obj = event.data?.object ?? {};
  const providerRef = typeof obj.id === "string" ? obj.id : "";
  if (!providerRef) return NextResponse.json({ error: "No payment reference." }, { status: 400 });
  const succeeded = event.type === "checkout.session.completed" || event.type === "payment_intent.succeeded";
  const failed = event.type === "checkout.session.expired" || event.type === "payment_intent.payment_failed";
  if (!succeeded && !failed) return NextResponse.json({ received: true });
  const amount = typeof obj.amount_total === "number" ? Math.round(obj.amount_total / 100) : 0;
  const webhookEvent: WebhookEvent = {
    providerRef,
    status: succeeded ? "succeeded" : "failed",
    amount,
    method: "card",
    failureReason: failed ? "Your payment didn't go through — no money was taken. Try again or contact your lawyer." : null,
  };
  try {
    const result = await handlePaymentWebhook(getDb(), "", webhookEvent);
    if (!result.ok && result.error === "unknown_payment") {
      return NextResponse.json({ error: "Unknown payment." }, { status: 400 });
    }
    if (!result.ok && result.retryable) {
      // e.g. conflict quarantine: nothing was written and the
      // payment is NOT failed — 503 asks the provider to redeliver
      // the same event after lawyer clearance.
      return NextResponse.json({ error: "Payment held for lawyer conflict clearance — please retry." }, { status: 503 });
    }
    return NextResponse.json({ received: true, duplicate: result.duplicate ?? false });
  } catch {
    return NextResponse.json({ error: "Webhook handling failed." }, { status: 500 });
  }
}
