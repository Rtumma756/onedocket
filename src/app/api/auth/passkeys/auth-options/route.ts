// POST { email? } — passkey sign-in options (public). Always
// discoverable-credential options with an identical shape, whether
// the email is unknown or has no passkeys — no enumeration.
import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { authenticationOptions } from "@/lib/services/passkeys";
import { errorResponse, rpFromRequest } from "../_shared";

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    const options = await authenticationOptions(getDb(), rpFromRequest(req), {
      email: typeof body?.email === "string" ? body.email : undefined,
    });
    return NextResponse.json(options);
  } catch (e) {
    return errorResponse(e, "Passkey sign-in is unavailable right now. Use your password.");
  }
}
