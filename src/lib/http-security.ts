// Audit fix 2026-12-21 — shared HTTP security policy (pure, testable).
// Used by next.config.ts (response headers) and src/proxy.ts
// (CSRF/origin + declared body-size guard on mutating API routes).

export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  // Next.js hydration injects inline scripts/styles; no nonce
  // infrastructure exists yet, so 'unsafe-inline' stays (documented
  // residual). Everything else is locked to same-origin.
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");

export const SECURITY_HEADERS: { key: string; value: string }[] = [
  { key: "Content-Security-Policy", value: CONTENT_SECURITY_POLICY },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
  },
  { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
];

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// Provider-signed webhooks and the Bearer-key v1 API are not
// cookie-authenticated, so browser CSRF does not apply to them; they
// keep their own signature/key checks. Cron routes are GET + secret.
const CSRF_EXEMPT_PREFIXES = [
  "/api/payments/webhook",
  "/api/calendar-connect/webhooks/",
  "/api/v1/",
];

export function isCsrfExemptPath(pathname: string): boolean {
  return CSRF_EXEMPT_PREFIXES.some((p) => pathname === p || pathname.startsWith(p));
}

/**
 * Cross-site request check for cookie-authenticated mutating API
 * calls. Browsers always send Origin on POST/PUT/PATCH/DELETE fetch
 * and form submissions, and Sec-Fetch-Site where supported. A
 * request with neither header is a non-browser client (no ambient
 * cookie authority to abuse cross-site) and is allowed; auth still
 * applies in the route handler.
 */
export function isCrossSiteRequest(input: {
  method: string;
  pathname: string;
  origin: string | null;
  host: string | null;
  secFetchSite: string | null;
}): boolean {
  if (!MUTATING.has(input.method.toUpperCase())) return false;
  if (!input.pathname.startsWith("/api/")) return false;
  if (isCsrfExemptPath(input.pathname)) return false;
  if (input.secFetchSite === "cross-site") return true;
  if (input.origin) {
    if (!input.host) return true;
    try {
      return new URL(input.origin).host !== input.host;
    } catch {
      return true;
    }
  }
  return false;
}

// Declared-body caps (Content-Length). Chunked bodies without a
// declared length are not measured here — route-level zod schemas
// still bound parsed fields (documented residual).
export function bodyCapBytes(pathname: string): number {
  if (pathname.startsWith("/api/auth/")) return 64 * 1024;
  if (isCsrfExemptPath(pathname)) return 2 * 1024 * 1024;
  return 1024 * 1024;
}

export function exceedsBodyCap(pathname: string, contentLength: string | null): boolean {
  if (!contentLength) return false;
  const n = Number(contentLength);
  if (!Number.isFinite(n) || n < 0) return true;
  return n > bodyCapBytes(pathname);
}
