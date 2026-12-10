// READ-ONLY inspection of Roy's live MFA factor state on the hosted DB.
// Prints metadata only: never prints mfaSecret, codeHash, tokens, or passwords.
import fs from "node:fs";
import { PrismaClient } from "@prisma/client";

const envText = fs.readFileSync(new URL("../.env", import.meta.url), "utf8");
const match = envText.match(/^DATABASE_URL=(.*)$/m);
if (!match) throw new Error("DATABASE_URL not found in .env");
process.env.DATABASE_URL = match[1].trim().replace(/^"(.*)"$/, "$1");

async function main(): Promise<void> {
  const db = new PrismaClient();
  const roy = await db.user.findUnique({
    where: { email: "roy@harbourlaw.example" },
    select: { id: true, email: true, status: true, mfaEnabled: true, mfaSecret: true, createdAt: true, updatedAt: true },
  });
  if (!roy) throw new Error("Roy not found");
  console.log("USER", roy.email, "| status:", roy.status, "| mfaEnabled:", roy.mfaEnabled, "| mfaSecret:", roy.mfaSecret ? "SET" : "null", "| createdAt:", roy.createdAt.toISOString(), "| updatedAt:", roy.updatedAt.toISOString());

  const codes = await db.mfaBackupCode.findMany({
    where: { userId: roy.id },
    select: { usedAt: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  const used = codes.filter((c) => c.usedAt !== null).length;
  console.log("BACKUP CODES total:", codes.length, "| used:", used, "| unused:", codes.length - used);
  if (codes.length > 0) {
    console.log("BACKUP CODES createdAt first:", codes[0].createdAt.toISOString(), "| last:", codes[codes.length - 1].createdAt.toISOString());
    const usedAt = codes.filter((c) => c.usedAt !== null).map((c) => c.usedAt!.toISOString());
    console.log("BACKUP CODES usedAt:", usedAt.length ? usedAt.join(", ") : "none");
  }

  const sessions = await db.session.findMany({
    where: { userId: roy.id },
    select: { createdAt: true },
    orderBy: { createdAt: "desc" },
    take: 5,
  });
  console.log("SESSIONS count(checked latest 5):", sessions.length, sessions.map((s) => s.createdAt.toISOString()).join(", "));

  const events = await db.auditEvent.findMany({
    where: { actorId: roy.id },
    select: { action: true, at: true },
    orderBy: { at: "desc" },
    take: 30,
  });
  console.log("AUDIT EVENTS (Roy as actor, latest 30):");
  for (const e of events) console.log(" ", e.at.toISOString(), e.action);

  await db.$disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
