#!/usr/bin/env node
// Tremblay synthetic MFA enrolment PREP check (2026-12-20).
// Read-only: never enrols, never resets, never prints a secret.
// Enrolment itself is a shared-DB write done via the browser
// setup flow only after separate approval — see
// docs/TREMBLAY-MFA-ENROLMENT-PREP-2026-12-20.md.
import fs from "node:fs";

const SECRET_FILE =
  process.env.TREMBLAY_MFA_FILE ??
  `${process.env.HOME}/workspace/onedocket/qa-evidence-deploy-2026-12-09/tremblay-mfa-enrolled.json`;

console.log("Tremblay MFA prep (read-only, no enrolment, no DB write)");
console.log("account: tremblay@harbourlaw.example (A. Tremblay, Lawyer, synthetic)");
if (fs.existsSync(SECRET_FILE)) {
  const mode = (fs.statSync(SECRET_FILE).mode & 0o777).toString(8);
  console.log(`secret file: exists, mode ${mode}${mode === "600" ? "" : " — WARNING: chmod 600 required"}`);
} else {
  console.log("secret file: not present yet (expected before enrolment)");
}
if (!process.env.DATABASE_URL) {
  console.log("DATABASE_URL not in env: skipping mfaEnabled booleans (no DB read attempted).");
  process.exit(0);
}
const { PrismaClient } = await import("@prisma/client");
const db = new PrismaClient();
try {
  for (const email of [
    "tremblay@harbourlaw.example",
    "whitfield@harbourlaw.example",
    "patel@harbourlaw.example",
  ]) {
    const user = await db.user.findUnique({
      where: { email },
      select: { email: true, mfaEnabled: true },
    });
    console.log(user ? `${user.email}: mfaEnabled=${user.mfaEnabled}` : `${email}: NOT FOUND`);
  }
} finally {
  await db.$disconnect();
}
