// OneDocket Phase 4b — Document download. Bytes come from Postgres
// (bytea); the permission check is the service's, not the UI's — a
// client role only ever receives clientVisible documents (Gate G4).
import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/session";
import { getDb } from "@/lib/db";
import { downloadDocumentVersion } from "@/lib/services/documents";

export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getCurrentSession();
  if (!ctx) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  if (ctx.mfaPending) return NextResponse.json({ error: "Finish MFA first." }, { status: 403 });
  const { id } = await params;
  const url = new URL(req.url);
  const versionParam = url.searchParams.get("version");
  const version = versionParam ? parseInt(versionParam, 10) : undefined;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  let result;
  try {
    result = await downloadDocumentVersion(getDb(), actor, id, Number.isFinite(version) ? version : undefined);
  } catch {
    return NextResponse.json({ error: "Could not load that document." }, { status: 500 });
  }
  if (!result) return NextResponse.json({ error: "That document does not exist or you cannot see it." }, { status: 404 });
  const body = new Uint8Array(result.version.content);
  return new NextResponse(body as BodyInit, {
    headers: {
      "Content-Type": result.version.mimeType ?? "application/octet-stream",
      "Content-Disposition": `attachment; filename="${encodeURIComponent(result.document.name)}"`,
      "Content-Length": String(body.byteLength),
    },
  });
}
