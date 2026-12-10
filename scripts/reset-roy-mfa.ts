import { PrismaClient } from "@prisma/client";

async function main(): Promise<void> {
  const db = new PrismaClient();
  const roy = await db.user.findUnique({ where: { email: "roy@harbourlaw.example" }, select: { id: true, email: true, mfaEnabled: true, mfaSecret: true } });
  if (!roy) throw new Error("Roy not found");
  console.log("BEFORE", roy.email, "| mfaEnabled:", roy.mfaEnabled, "| mfaSecret:", roy.mfaSecret ? "SET" : "null");
  await db.mfaBackupCode.deleteMany({ where: { userId: roy.id } });
  await db.session.deleteMany({ where: { userId: roy.id } });
  await db.user.update({ where: { id: roy.id }, data: { mfaEnabled: false, mfaSecret: null } });
  const after = await db.user.findUnique({ where: { id: roy.id }, select: { email: true, mfaEnabled: true, mfaSecret: true } });
  console.log("AFTER", after?.email, "| mfaEnabled:", after?.mfaEnabled, "| mfaSecret:", after?.mfaSecret ? "SET" : "null");
  console.log("Roy backup codes now:", await db.mfaBackupCode.count({ where: { userId: roy.id } }));
  await db.$disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
