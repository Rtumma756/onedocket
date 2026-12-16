// Trusted client-IP extraction for rate-limit / lockout buckets
// (QA MED-3).
//
// Deployment target is Vercel. Per Vercel's request-header docs:
//   - `x-real-ip` is set by Vercel to the connecting client's IP and
//     cannot be spoofed by the client (Vercel overwrites it).
//   - `x-forwarded-for` is APPENDED to by each proxy hop: Vercel adds
//     the real client IP as the LAST entry. Earlier entries are
//     whatever the client (or an upstream proxy) claimed, so the
//     FIRST entry is client-controllable — keying a lockout on it let
//     an attacker rotate a spoofed first entry to reset the bucket.
//
// Rule: prefer `x-real-ip`; otherwise take the LAST non-empty
// `x-forwarded-for` entry (the one the platform appended). Never the
// first. Returns undefined when neither header carries a value
// (callers bucket that as "unknown", shared — fail-closed for
// lockouts, never a fresh bucket per request).
export function trustedClientIp(headers: {
  get(name: string): string | null;
}): string | undefined {
  const realIp = headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const entries = forwarded.split(",").map((e) => e.trim()).filter(Boolean);
    if (entries.length) return entries[entries.length - 1];
  }
  return undefined;
}
