// OneDocket — portal route allowlists (pure, no Next.js imports, so
// the rules are unit-testable). The proxy (src/proxy.ts) enforces
// them; the pages enforce their own service-level gates as well.
//
// R11: a pending external user (self-registered, not yet accepted —
// spec §2.6) sees ONLY the waiting room. They may open My Cases (the
// waiting room + intake tracker), /app/intake (submit / track their
// request — E2 runs while pending) and /app/profile (the waiting
// room links to it, R10). Every other /app route redirects them to
// /app/my-cases. Active external users keep the wider portal list.
export const PENDING_EXTERNAL_ALLOWED_PREFIXES = [
  "/app/my-cases",
  "/app/intake",
  "/app/profile",
] as const;

export function isPendingExternalAllowedPath(pathname: string): boolean {
  return PENDING_EXTERNAL_ALLOWED_PREFIXES.some(
    (p) => pathname === p || pathname.startsWith(`${p}/`),
  );
}
