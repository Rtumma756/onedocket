import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { auditEventsToCsv } from "@/lib/audit";
import { getCurrentSession } from "@/lib/session";
import { isFirmUser } from "@/lib/auth";
import { hasPermission } from "@/lib/permissions";

// GET /api/audit/export — CSV export of the organisation's audit log.
// Firm Owner only — the same gate as the audit log page and the
// listAuditEvents service (requireAdmin: admin.read, which only the
// Firm Owner holds). The export is a view over the append-only log;
// it never edits it.
// MFA step-up (same gates as requireSession() enforces for pages): a
// session that has not completed MFA verification, and a firm user who
// has not enrolled in MFA, may not reach the export at all.
export async function GET() {
  const ctx = await getCurrentSession();
  if (!ctx) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  if (ctx.mfaPending) {
    return NextResponse.json({ error: "Complete MFA verification before exporting the audit log." }, { status: 403 });
  }
  if (isFirmUser(ctx.user.roles) && !ctx.user.mfaEnabled) {
    return NextResponse.json({ error: "MFA enrolment is required before exporting the audit log." }, { status: 403 });
  }
  if (!hasPermission(ctx.user.roles, "admin", "read")) {
    return NextResponse.json({ error: "Only the Firm Owner can export the audit log." }, { status: 403 });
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
        "Content-Disposition": `attachment; filename="securcase-audit-${new Date().toISOString().slice(0, 10)}.csv"`,
      },
    });
  } catch (e) {
    if ((e as Error).name === "DatabaseNotConfiguredError") {
      return NextResponse.json({ error: "Database not connected." }, { status: 503 });
    }
    return NextResponse.json({ error: "Export failed." }, { status: 500 });
  }
}
