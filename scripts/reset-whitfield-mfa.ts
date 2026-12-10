import { PrismaClient } from "@prisma/client";

// Reset Whitfield (Firm Owner, demo account) MFA so the live-browser UAT can
// enrol fresh. Whitfield's MFA enrolment recorded in
// qa-evidence-deploy-2026-12-09/state.json no longer verifies against the
// hosted DB (a TOTP code and a backup code were both rejected on 2026-12-09),
// so the stale enrolment must be cleared before a fresh one can be made.
// Adapted from scripts/reset-roy-mfa.ts (same pattern used for Roy, Dec 7).
// Touches ONLY whitfield@harbourlaw.example.

async function main(): Promise<void> {
  const db = new PrismaClient();
  const user = await db.user.findUnique({ where: { email: "whitfield@harbourlaw.example" }, select: { id: true, email: true, mfaEnabled: true, mfaSecret: true } });
  if (!user) throw new Error("Whitfield not found");
  console.log("BEFORE", user.email, "| mfaEnabled:", user.mfaEnabled, "| mfaSecret:", user.mfaSecret ? "SET" : "null");
  await db.mfaBackupCode.deleteMany({ where: { userId: user.id } });
  await db.session.deleteMany({ where: { userId: user.id } });
  await db.user.update({ where: { id: user.id }, data: { mfaEnabled: false, mfaSecret: null } });
  const after = await db.user.findUnique({ where: { id: user.id }, select: { email: true, mfaEnabled: true, mfaSecret: true } });
  console.log("AFTER", after?.email, "| mfaEnabled:", after?.mfaEnabled, "| mfaSecret:", after?.mfaSecret ? "SET" : "null");
  console.log("Whitfield backup codes now:", await db.mfaBackupCode.count({ where: { userId: user.id } }));
  await db.$disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
