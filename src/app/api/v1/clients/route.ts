// GET /api/v1/clients — Bearer API key, scope clients:read.
import { NextResponse } from "next/server";
import { withApiKey } from "@/lib/api-v1";
import { listApiClients, parsePageParams } from "@/lib/services/api-platform";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return withApiKey(req, "clients:read", async (db, auth) => {
    const url = new URL(req.url);
    const result = await listApiClients(db, auth, parsePageParams(url.searchParams));
    return NextResponse.json(result);
  });
}
