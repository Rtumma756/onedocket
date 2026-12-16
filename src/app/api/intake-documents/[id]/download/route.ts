// SecurCase — intake document download. Bytes come from Postgres
// (bytea). The permission check is the service's, not the UI's: the
// owning client may read their own intake's documents (including the
// engagement letter the firm shared); a firm user in the same org with
// intake.read may read any of the firm's intakes' documents. Anyone
// else gets 404. Same MFA gates as the matter-document download
// route: an MFA-pending session, or a firm user who has not enrolled
// in MFA, may not reach document bytes at all.
import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/session";
import { isFirmUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { downloadIntakeDocument } from "@/lib/services/intake";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getCurrentSession();
  if (!ctx) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  if (ctx.mfaPending) return NextResponse.json({ error: "Finish MFA first." }, { status: 403 });
  if (isFirmUser(ctx.user.roles) && !ctx.user.mfaEnabled) {
    return NextResponse.json({ error: "MFA enrolment is required before downloading documents." }, { status: 403 });
  }
  const { id } = await params;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  let result;
  try {
    result = await downloadIntakeDocument(getDb(), actor, id);
  } catch (e) {
    if (e instanceof Error && e.name === "ScanQuarantineError") {
      return NextResponse.json({ error: e.message }, { status: 403 });
    }
    return NextResponse.json({ error: "Could not load that document." }, { status: 500 });
  }
  if (!result || !result.document.content) {
    return NextResponse.json({ error: "That document does not exist or you cannot see it." }, { status: 404 });
  }
  const body = new Uint8Array(result.document.content);
  return new NextResponse(body as BodyInit, {
    headers: {
      "Content-Type": result.document.mimeType ?? "application/octet-stream",
      "Content-Disposition": `attachment; filename="${encodeURIComponent(result.document.name)}"`,
      "Content-Length": String(body.byteLength),
    },
  });
}
