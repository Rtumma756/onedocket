// GET /api/v1/matters — Bearer API key, scope matters:read.
// Scoped to what the key's creator may see (visibleMattersWhere).
import { NextResponse } from "next/server";
import { withApiKey } from "@/lib/api-v1";
import { listApiMatters, parsePageParams } from "@/lib/services/api-platform";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return withApiKey(req, "matters:read", async (db, auth) => {
    const url = new URL(req.url);
    const result = await listApiMatters(db, auth, parsePageParams(url.searchParams), {
      status: url.searchParams.get("status"),
    });
    return NextResponse.json(result);
  });
}
