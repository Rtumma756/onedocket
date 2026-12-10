import { PrismaClient } from "@prisma/client";

async function main(): Promise<void> {
  const db = new PrismaClient();
  const users = await db.user.findMany({
    where: { email: { in: ["roy@harbourlaw.example", "mei.chen@example.ca", "harpreet.singh@example.ca", "nair@harbourlaw.example", "singh@harbourlaw.example"] } },
    select: { email: true, name: true, mfaEnabled: true, mfaSecret: true, status: true },
  });
  for (const u of users) console.log("USER", u.email, "|", u.name, "| mfaEnabled:", u.mfaEnabled, "| mfaSecret:", u.mfaSecret ? "SET" : "null", "| status:", u.status);
  console.log("DOCS total:", await db.document.count());
  console.log("DOCS clientVisible:", await db.document.count({ where: { clientVisible: true } }));
  console.log("CALENDAR activities:", await db.calendarActivity.count());
  const qa4d = await db.calendarActivity.findMany({ where: { title: { contains: "QA4D" } }, select: { title: true } });
  console.log("QA4D leftovers:", JSON.stringify(qa4d.map((a) => a.title)));
  const backupCodes = await db.mfaBackupCode.count({ where: { user: { email: "roy@harbourlaw.example" } } });
  console.log("Roy backup codes:", backupCodes);
  await db.$disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
