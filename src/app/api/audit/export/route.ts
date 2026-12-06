import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { auditEventsToCsv } from "@/lib/audit";
import { getCurrentSession } from "@/lib/session";
import { hasPermission } from "@/lib/permissions";

// GET /api/audit/export — CSV export of the organisation's audit log.
// Firm Owner and Managing Partner only. The export is a view over the
// append-only log; it never edits it.
export async function GET() {
  const ctx = await getCurrentSession();
  if (!ctx) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  if (!hasPermission(ctx.user.roles, "admin", "read") && !ctx.user.roles.includes("Managing Partner")) {
    return NextResponse.json({ error: "Only the Firm Owner or Managing Partner can export the audit log." }, { status: 403 });
  }
  try {
    const db = getDb();
    const rows = await db.auditEvent.findMany({
      where: { organizationId: ctx.user.organizationId },
      orderBy: { at: "asc" },
      take: 10000,
    });
    const csv = auditEventsToCsv(rows);
    return new NextResponse(csv, {
      headers: {
        "Content-Type": "text/csv",
        "Content-Disposition": `attachment; filename="onedocket-audit-${new Date().toISOString().slice(0, 10)}.csv"`,
      },
    });
  } catch (e) {
    if ((e as Error).name === "DatabaseNotConfiguredError") {
      return NextResponse.json({ error: "Database not connected." }, { status: 503 });
    }
    return NextResponse.json({ error: "Export failed." }, { status: 500 });
  }
}
