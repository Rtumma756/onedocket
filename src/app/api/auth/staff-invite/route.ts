import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { lookupStaffInvite, acceptStaffInvite } from "@/lib/services/staff-invites";

export async function GET(req: NextRequest) {
  if (!isDatabaseConfigured()) return NextResponse.json({ ok: false, error: "Database not connected." }, { status: 503 });
  const token = req.nextUrl.searchParams.get("token") ?? "";
  try {
    const result = await lookupStaffInvite(getDb(), token);
    return NextResponse.json(result, { status: result.ok ? 200 : 400 });
  } catch {
    return NextResponse.json({ ok: false, error: "Something went wrong. Try again." }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  if (!isDatabaseConfigured()) return NextResponse.json({ error: "Database not connected." }, { status: 503 });
  const body = await req.json().catch(() => null);
  const parsed = z.object({ token: z.string().min(1), password: z.string().min(10) }).safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: "Your password needs at least 10 characters." }, { status: 400 });
  try {
    const result = await acceptStaffInvite(getDb(), parsed.data.token, parsed.data.password);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: 400 });
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ error: "Something went wrong. Try again." }, { status: 500 });
  }
}
