// Firm export download — Firm Owner + MFA gated (same gates as audit
// export / document download). The package is generated from live data
// at download time; the job records size/checksum and the download is
// audit-logged in the service.
import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/session";
import { isFirmUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { downloadFirmExport } from "@/lib/services/export";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getCurrentSession();
  if (!ctx) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  if (ctx.mfaPending) return NextResponse.json({ error: "Complete MFA verification before downloading a firm export." }, { status: 403 });
  if (isFirmUser(ctx.user.roles) && !ctx.user.mfaEnabled) {
    return NextResponse.json({ error: "MFA enrolment is required before downloading a firm export." }, { status: 403 });
  }
  if (!ctx.user.roles.includes("Firm Owner")) {
    return NextResponse.json({ error: "Only the Firm Owner can download a firm export." }, { status: 403 });
  }
  const { id } = await params;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  try {
    const { zip, filename } = await downloadFirmExport(getDb(), actor, id);
    return new NextResponse(new Uint8Array(zip) as BodyInit, {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": String(zip.byteLength),
      },
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Export download failed.";
    const status = e instanceof Error && e.name === "ValidationError" ? 422 : 500;
    return NextResponse.json({ error: message }, { status });
  }
}
