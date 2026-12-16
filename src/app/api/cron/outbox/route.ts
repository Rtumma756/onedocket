// GET /api/cron/outbox — daily outbox/webhook drain (Vercel cron,
// free tier). CRON_SECRET is REQUIRED: unset means refuse, never run
// unauthenticated. Retry backoff times are honoured on drain, so with
// a daily schedule a 1-minute retry may wait until the next drain —
// the admin UI labels this degraded delay; "Drain now" is immediate.
import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { drainOutbox } from "@/lib/services/api-platform";
import { drainEmailQueue } from "@/lib/services/mail";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

function cronAuthorized(authHeader: string | null): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const a = Buffer.from(authHeader ?? "");
  const b = Buffer.from(`Bearer ${secret}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function GET(req: Request) {
  if (!cronAuthorized(req.headers.get("authorization"))) {
    return NextResponse.json(
      { error: process.env.CRON_SECRET ? "unauthorized" : "CRON_SECRET is not set; refusing to run" },
      { status: 401 },
    );
  }
  if (!isDatabaseConfigured()) {
    return NextResponse.json({ error: "Database not connected." }, { status: 503 });
  }
  const db = getDb();
  const result = await drainOutbox(db, { limit: 50 });
  const email = await drainEmailQueue(db, { limit: 50 });
  return NextResponse.json({ ok: true, ...result, email });
}
