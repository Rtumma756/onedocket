// GET /api/cron/reminders — daily deadline-reminder scheduler +
// email queue drain (Vercel cron, free tier). CRON_SECRET is
// REQUIRED: unset means refuse, never run unauthenticated.
// Granularity is daily: reminders and email retries are processed
// once a day on this drain, not in real time — the UI labels this.
import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { runDeadlineReminders } from "@/lib/services/reminders";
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
  const reminders = await runDeadlineReminders(db);
  const email = await drainEmailQueue(db, { limit: 50 });
  return NextResponse.json({ ok: true, reminders, email });
}
