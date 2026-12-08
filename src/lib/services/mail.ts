// OneDocket client portal — email adapter (spec §2.5, §9.3).
// One Integration row (provider = "email") + one adapter, so the
// provider can be swapped without touching callers. Recommended
// provider: Resend free tier — the firm decision is which provider
// and which sender domain; the code must not hard-code either.
//
// Until a provider is connected, sendMail is a no-op returning
// { sent: false, reason: "no_provider" } — never a thrown error and
// never a fake success. Callers render the honest fallback ("Email
// verification isn't set up yet…") instead of pretending an email
// was sent.
import type { Db } from "../access";

export interface SendMailInput {
  to: string;
  template: string;
  data: Record<string, string>;
}

export async function mailProviderConnected(db: Db, organizationId: string): Promise<boolean> {
  const row = await db.integration.findFirst({
    where: { organizationId, provider: "email" },
    select: { status: true },
  });
  return row?.status === "connected";
}

export async function sendMail(
  db: Db,
  organizationId: string,
  input: SendMailInput,
): Promise<{ sent: boolean; reason?: string }> {
  const connected = await mailProviderConnected(db, organizationId);
  if (!connected) return { sent: false, reason: "no_provider" };
  // No provider implementation is wired yet: the Integration row says
  // "connected" only when the firm has configured one. Until the
  // Resend (or other) sender is implemented, refuse honestly rather
  // than claiming a send. This branch is reached only if the row was
  // flipped without a sender — a configuration error, not a send.
  void input;
  return { sent: false, reason: "no_sender_configured" };
}
