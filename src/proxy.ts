// SecurCase Phase 4e — external-user route guard (Next.js 16
// "proxy", the successor to the deprecated middleware convention —
// the proxy runs in the Node.js runtime, so it may use Prisma and
// node:crypto, which the Edge runtime forbids).
//
// The portal service enforces separation at the DATA layer (a client
// can only ever read their own matters, shared documents and own
// figures). This proxy closes the remaining hole: the FIRM
// pages themselves. A firm matter-detail page renders internal notes,
// time-entry detail and every document on the matter — data a client
// must never see even on their OWN matter (AUDIT.md §5.4) — so an
// external user (External Client or External Participant) may only
// reach the portal routes under /app. Anything else redirects them
// to /app/my-cases. Firm users pass through untouched.
//
// Fail-open by design: if the session cannot be resolved (no cookie,
// no database, any error), the request passes through and the page's
// own requireSession() handles it (redirect to sign-in). The proxy
// never locks anyone out and never decides auth — it only routes
// external users who are already signed in.
//
// Only GET requests are redirected: server actions (e.g. the
// sign-out form, which POSTs to the current page) must reach their
// handler. API routes are outside the matcher and enforce their own
// service-level gates (e.g. the document download route).
import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, getSessionContext } from "./lib/auth";
import { getDb } from "./lib/db";
import { isPendingExternalAllowedPath } from "./lib/portal-access";

// Portal routes an external user may open. Everything else under
// /app redirects to /app/my-cases.
const PORTAL_PREFIXES = [
  "/app/my-cases",
  "/app/my-documents",
  "/app/billing",
  "/app/appointments",
  "/app/retainer",
  "/app/profile",
  "/app/messages",
  "/app/my-tasks",
  "/app/intake",
  "/app/search",
];

const EXTERNAL_ROLES = ["External Client", "External Participant"];

function isPortalPath(pathname: string): boolean {
  return PORTAL_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

export async function proxy(req: NextRequest): Promise<NextResponse> {
  if (req.method !== "GET") return NextResponse.next();
  const { pathname } = req.nextUrl;
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  if (!token) return NextResponse.next();
  let roles: string[];
  let status: string | undefined;
  try {
    const ctx = await getSessionContext(getDb(), token);
    if (!ctx) return NextResponse.next();
    roles = ctx.user.roles;
    status = ctx.user.status;
  } catch {
    // No database, or the session cannot be resolved: fail open and
    // let the page's own session gate decide.
    return NextResponse.next();
  }
  if (!roles.some((r) => EXTERNAL_ROLES.includes(r))) return NextResponse.next();
  // R11 — a pending external user (self-registered, not yet accepted)
  // sees only the waiting room: My Cases, /app/intake and /app/profile.
  // Every other /app route redirects them to /app/my-cases. The portal
  // pages themselves show only empty states, so this is a conformance
  // fix (the UAT contract), not a leak fix.
  if (status === "pending" && !isPendingExternalAllowedPath(pathname)) {
    return NextResponse.redirect(new URL("/app/my-cases", req.url));
  }
  if (isPortalPath(pathname)) return NextResponse.next();
  // /app itself is the firm home — a client belongs on My Cases.
  return NextResponse.redirect(new URL("/app/my-cases", req.url));
}

export const config = {
  matcher: ["/app/:path*"],
};
