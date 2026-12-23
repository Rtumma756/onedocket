// Audit fix 2026-12-21 — security headers, CSRF/origin, body caps,
// honest-label guards. Pure/unit only; no DB, no network.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  SECURITY_HEADERS, bodyCapBytes, exceedsBodyCap, isCrossSiteRequest,
} from "../src/lib/http-security";
import nextConfig from "../next.config";

const root = path.resolve(__dirname, "..");
const read = (p: string) => readFileSync(path.join(root, p), "utf-8");

describe("security headers", () => {
  it("next.config serves the full header set on every path", async () => {
    const rules = await nextConfig.headers!();
    expect(rules).toHaveLength(1);
    expect(rules[0].source).toBe("/:path*");
    const map = Object.fromEntries(rules[0].headers.map((h) => [h.key, h.value]));
    expect(map["X-Frame-Options"]).toBe("DENY");
    expect(map["X-Content-Type-Options"]).toBe("nosniff");
    expect(map["Referrer-Policy"]).toContain("strict-origin");
    expect(map["Strict-Transport-Security"]).toContain("max-age=31536000");
    expect(map["Permissions-Policy"]).toContain("camera=()");
    expect(map["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
    expect(map["Content-Security-Policy"]).toContain("object-src 'none'");
    expect(map["Content-Security-Policy"]).toContain("base-uri 'self'");
    expect(map["Content-Security-Policy"]).toContain("form-action 'self'");
    expect(SECURITY_HEADERS.length).toBeGreaterThanOrEqual(8);
  });
});

describe("CSRF / origin guard", () => {
  const base = { method: "POST", pathname: "/api/auth/signin", origin: null, host: "securcase.example", secFetchSite: null };
  it("refuses cross-site Origin on cookie-authenticated mutating API", () => {
    expect(isCrossSiteRequest({ ...base, origin: "https://evil.example" })).toBe(true);
    expect(isCrossSiteRequest({ ...base, secFetchSite: "cross-site" })).toBe(true);
    expect(isCrossSiteRequest({ ...base, origin: "not a url" })).toBe(true);
  });
  it("allows same-origin and non-browser (no Origin) requests", () => {
    expect(isCrossSiteRequest({ ...base, origin: "https://securcase.example" })).toBe(false);
    expect(isCrossSiteRequest(base)).toBe(false);
    expect(isCrossSiteRequest({ ...base, secFetchSite: "same-origin" })).toBe(false);
  });
  it("exempts provider webhooks and Bearer-key v1, and ignores GET/pages", () => {
    expect(isCrossSiteRequest({ ...base, pathname: "/api/payments/webhook", origin: "https://evil.example" })).toBe(false);
    expect(isCrossSiteRequest({ ...base, pathname: "/api/calendar-connect/webhooks/google", origin: "https://evil.example" })).toBe(false);
    expect(isCrossSiteRequest({ ...base, pathname: "/api/v1/webhook-deliveries/x/replay", origin: "https://evil.example" })).toBe(false);
    expect(isCrossSiteRequest({ ...base, method: "GET", origin: "https://evil.example" })).toBe(false);
    expect(isCrossSiteRequest({ ...base, pathname: "/app/trust", origin: "https://evil.example" })).toBe(false);
  });
  it("proxy wires the guard before handlers and covers /api", () => {
    const proxy = read("src/proxy.ts");
    expect(proxy).toContain('"/api/:path*"');
    expect(proxy).toContain("isCrossSiteRequest");
    expect(proxy).toContain("exceedsBodyCap");
    expect(proxy).toContain("status: 403");
    expect(proxy).toContain("status: 413");
  });
});

describe("body caps", () => {
  it("caps auth tighter than general API, webhooks widest", () => {
    expect(bodyCapBytes("/api/auth/signin")).toBe(64 * 1024);
    expect(bodyCapBytes("/api/calendar-connect/events")).toBe(1024 * 1024);
    expect(bodyCapBytes("/api/payments/webhook")).toBe(2 * 1024 * 1024);
    expect(exceedsBodyCap("/api/auth/signin", String(64 * 1024 + 1))).toBe(true);
    expect(exceedsBodyCap("/api/auth/signin", "1024")).toBe(false);
    expect(exceedsBodyCap("/api/auth/signin", null)).toBe(false);
    expect(exceedsBodyCap("/api/auth/signin", "garbage")).toBe(true);
  });
});

describe("honest labels preserved (Beta / G1 / Ana / gates)", () => {
  it("homepage keeps Beta + Ana high-level + one-more-round, no compliance claim", () => {
    const home = read("src/app/page.tsx");
    expect(home).toContain("Beta");
    expect(home).toContain("high-level validation by Ana, Ontario lawyer");
    expect(home).toContain("One more review round pending");
    expect(home.toLowerCase()).not.toContain("lso-compliant");
    expect(home.toLowerCase()).not.toContain("fully validated");
  });
  it("trust page keeps Beta pill and G1 wording; demo trust figure unchanged", () => {
    const trust = read("src/app/app/trust/page.tsx");
    expect(trust).toContain("BYLAW9_G1_WORDING");
    expect(read("src/lib/firm.ts")).toContain("balance: 13900");
  });
  it("email/backup honesty labels intact", () => {
    expect(read("src/app/app/admin/actions.ts")).toContain("No email was sent");
    expect(read("src/lib/screening-labels.ts")).toContain("not a managed point-in-time (PITR) backup");
  });
});

describe("touch targets / overflow guards", () => {
  it("inputs and nav links meet 44px; body clips horizontal overflow", () => {
    expect(read("src/components/ui/primitives.tsx")).toContain("min-h-[44px] w-full");
    const nav = read("src/components/ui/app-nav.tsx");
    expect(nav.match(/min-h-\[44px\]/g)?.length).toBeGreaterThanOrEqual(2);
    expect(read("src/app/globals.css")).toContain("overflow-x: clip");
  });
  it("clear-session cookie carries Secure in production like the session cookie", () => {
    const auth = read("src/lib/auth.ts");
    const clear = auth.slice(auth.indexOf("export function clearSessionCookie"));
    expect(clear).toContain("Secure");
    expect(clear).toContain("HttpOnly");
    expect(clear).toContain("SameSite=Lax");
  });
});
