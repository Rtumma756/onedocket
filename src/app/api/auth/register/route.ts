import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { hashIp, registerClient, resolveFirmBySlug } from "@/lib/services/registration";
import { ValidationError } from "@/lib/access";
import { trustedClientIp } from "@/lib/client-ip";

/** R3 — slug check for the registration form: GET ?slug=<slug> (or
 *  ?firm=) returns only { valid: boolean } — never a firm name, so an
 *  unknown slug cannot be used to enumerate firms. The page shows the
 *  plain invalid-link page when valid is false. */
export async function GET(req: NextRequest) {
  const slug = req.nextUrl.searchParams.get("slug") ?? req.nextUrl.searchParams.get("firm");
  try {
    const firm = await resolveFirmBySlug(getDb(), slug);
    return NextResponse.json({ valid: firm !== null });
  } catch (e) {
    if ((e as Error).name === "DatabaseNotConfiguredError") {
      return NextResponse.json({ error: "Database not connected." }, { status: 503 });
    }
    return NextResponse.json({ error: "Something went wrong. Try again." }, { status: 500 });
  }
}

const Body = z.object({
  slug: z.string().min(1),
  name: z.string().min(1),
  email: z.string().email(),
  phone: z.string().optional(),
  type: z.enum(["individual", "business"]),
  businessName: z.string().optional(),
  password: z.string().min(10),
  intakeClassification: z.string().optional(),
  intakeTitle: z.string().optional(),
  intakeDescription: z.string().optional(),
});

export async function POST(req: NextRequest) {  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Check the form and try again." }, { status: 400 });
  const ip = trustedClientIp(req.headers) ?? "unknown";
  try {
    const d = parsed.data;
    await registerClient(getDb(), {
      slug: d.slug, name: d.name, email: d.email, phone: d.phone, type: d.type,
      businessName: d.businessName, password: d.password,
      intakeDraft: d.intakeTitle ? { classification: d.intakeClassification, title: d.intakeTitle, description: d.intakeDescription } : undefined,
      ipHash: hashIp(ip),
    });
    // Enumeration-safe: the same response whether an account was
    // created or the email was already registered.
    return NextResponse.json({ ok: true });
  } catch (e) {
    if (e instanceof ValidationError) return NextResponse.json({ error: e.message }, { status: 400 });
    if ((e as Error).name === "DatabaseNotConfiguredError") return NextResponse.json({ error: "Database not connected." }, { status: 503 });
    return NextResponse.json({ error: "Something went wrong. Try again." }, { status: 500 });
  }
}
