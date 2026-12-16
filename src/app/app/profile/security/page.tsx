// Security — passkeys + active sessions (Phase 1 Slice D).
// Premium shell primitives, 390px-safe: stacked cards, wrapping rows,
// no fixed-width tables. Honest labels: a passkey is bound to this
// site's domain; Preview and production domains are separate, so a
// passkey made on one will not work on the other.
import Link from "next/link";
import { headers } from "next/headers";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage } from "@/lib/access";
import { isFirmUser } from "@/lib/auth";
import { PageHeader, Card, Pill } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { listCredentials, listSessions, resolveRpConfig } from "@/lib/services/passkeys";
import { SecurityClient } from "./security-client";

export const dynamic = "force-dynamic";

async function SecurityContent() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const db = getDb();
  const [credentials, sessions] = await Promise.all([
    listCredentials(db, ctx.user.id),
    listSessions(db, ctx.user.id, ctx.sessionId),
  ]);
  const h = await headers();
  const rp = resolveRpConfig({
    host: h.get("x-forwarded-host") ?? h.get("host"),
    proto: h.get("x-forwarded-proto")?.split(",")[0],
  });
  const firm = isFirmUser(ctx.user.roles);

  return (
    <div className="mx-auto w-full max-w-[760px]">
      <PageHeader
        eyebrow="Profile"
        title="Security"
        subtitle={<>Passkeys and signed-in sessions for {ctx.user.email}.</>}
      />

      <Card className="mb-6">
        <h2>How sign-in works here</h2>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-[15px] text-[#344054]">
          <li>
            <strong>Passkey</strong> — passwordless, and it counts as MFA: your device confirms
            it&apos;s you with Face ID, fingerprint or PIN.
          </li>
          <li>
            <strong>Password + authenticator</strong> — unchanged
            {firm ? "; firm accounts must keep an authenticator set up as the recovery path." : "."}
          </li>
          <li>
            A passkey is bound to this site&apos;s domain (<span className="font-mono">{rp.rpID}</span>).
            Preview and production are different domains — a passkey created on one will not work
            on the other; create one on each site you use.
            {!rp.configured && (
              <> This domain was taken from the address you opened (no fixed domain is configured yet),
              so treat passkeys made here as tied to this exact address.</>
            )}
          </li>
        </ul>
        <p className="mt-3 text-[15px]">
          Authenticator (TOTP):{" "}
          {ctx.user.mfaEnabled ? <Pill tone="green">On</Pill> : <Pill tone="amber">Not set up</Pill>}
          {!ctx.user.mfaEnabled && (
            <>
              {" "}<Link href="/auth/mfa/setup">Set up an authenticator</Link>
              {firm ? " — required before you can add a passkey." : " — optional for client accounts."}
            </>
          )}
        </p>
      </Card>

      <SecurityClient
        credentials={credentials.map((c) => ({
          ...c,
          createdAt: c.createdAt.toISOString(),
          lastUsedAt: c.lastUsedAt?.toISOString() ?? null,
        }))}
        sessions={sessions.map((s) => ({
          ...s,
          createdAt: s.createdAt.toISOString(),
          lastSeenAt: s.lastSeenAt.toISOString(),
          expiresAt: s.expiresAt.toISOString(),
        }))}
        canAddPasskey={!firm || ctx.user.mfaEnabled}
        rpID={rp.rpID}
      />

      <p className="mt-4 text-[13px] text-[#5b6577]">
        <Link href="/app/profile">← Back to profile</Link>
      </p>
    </div>
  );
}

export default async function SecurityPage() {
  return guardPage(SecurityContent);
}
