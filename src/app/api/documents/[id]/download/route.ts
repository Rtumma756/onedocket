// SecurCase Phase 4b — Document download. Bytes come from Postgres
// (bytea); the permission check is the service's, not the UI's — a
// client role only ever receives clientVisible documents (Gate G4).
// MFA gates (same as /api/audit/export): MFA-pending sessions and firm
// users who have not enrolled in MFA are rejected before any bytes are
// served — a password alone must never exfiltrate documents.
import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/session";
import { isFirmUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { downloadDocumentVersion } from "@/lib/services/documents";

export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getCurrentSession();
  if (!ctx) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  // BUG 4 (4b fix round) — same two MFA gates as the audit export route
  // (4a BUG 7 fix): a session that has not completed MFA verification, and
  // a firm user who has not enrolled in MFA, may not reach document bytes
  // at all. mfaPending alone is not enough: signIn() marks an unenrolled
  // user's session verified immediately, so pre-enrolment mfaPending is
  // false and only the enrolment gate below stops the download.
  if (ctx.mfaPending) return NextResponse.json({ error: "Finish MFA first." }, { status: 403 });
  if (isFirmUser(ctx.user.roles) && !ctx.user.mfaEnabled) {
    return NextResponse.json({ error: "MFA enrolment is required before downloading documents." }, { status: 403 });
  }
  const { id } = await params;
  const url = new URL(req.url);
  const versionParam = url.searchParams.get("version");
  const version = versionParam ? parseInt(versionParam, 10) : undefined;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  let result;
  try {
    result = await downloadDocumentVersion(getDb(), actor, id, Number.isFinite(version) ? version : undefined);
  } catch (e) {
    if (e instanceof Error && e.name === "ScanQuarantineError") {
      return NextResponse.json({ error: e.message }, { status: 403 });
    }
    return NextResponse.json({ error: "Could not load that document." }, { status: 500 });
  }
  if (!result) return NextResponse.json({ error: "That document does not exist or you cannot see it." }, { status: 404 });
  if (ctx.user.roles.includes("External Client")) {
    try {
      const { recordPortalDocumentView } = await import("@/lib/services/portal");
      await recordPortalDocumentView(getDb(), actor, id);
    } catch {
      // View audit must never break a download.
    }
  }
  const body = new Uint8Array(result.version.content);
  return new NextResponse(body as BodyInit, {
    headers: {
      "Content-Type": result.version.mimeType ?? "application/octet-stream",
      "Content-Disposition": `attachment; filename="${encodeURIComponent(result.document.name)}"`,
      "Content-Length": String(body.byteLength),
    },
  });
}
