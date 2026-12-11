import { describe, expect, it } from "vitest";
import {
  appOrigin, assertSafeCaldavHref, assertSafeExternalUrl, coerceSyncMode,
  connectEnabled, cronAuthorized, externalSafeEvent, guardProtectedChange,
  isBusyBlock, isProtectedActivity, modeAllowed, providerAccountKey,
  providerAccountKeyMatches, providerConfigured, safeCalendarFetch, sha256,
} from "@/lib/connect-host";
import { oauthConfigFor } from "@/lib/calendar-connect";

const KEY = { CALENDAR_CONNECT_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" };

describe("SyncBridge host guards", () => {
  it("SSRF: rejects private/loopback/http/credential URLs", () => {
    for (const bad of [
      "http://example.com/cal.ics", "https://localhost/cal.ics", "https://127.0.0.1/x",
      "https://10.0.0.5/x", "https://192.168.1.1/x", "https://172.16.0.1/x",
      "https://169.254.169.254/latest/meta-data", "https://user:pass@example.com/x",
      "https://foo.internal/x", "https://100.64.1.1/x", "https://[::1]/x",
      "https://2130706433/x",
    ]) expect(() => assertSafeExternalUrl(bad), bad).toThrow();
    expect(assertSafeExternalUrl("https://calendar.google.com/calendar/ical/x/basic.ics").hostname).toBe("calendar.google.com");
    // webcal:// upgraded to https (QA D-16)
    expect(assertSafeExternalUrl("webcal://example.com/feed.ics").toString()).toBe("https://example.com/feed.ics");
  });

  it("SSRF fetch: redirect to a private host is refused; size cap enforced (D-11)", async () => {
    const redirecting = (async () =>
      new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest/meta-data" } })) as typeof fetch;
    await expect(safeCalendarFetch("https://example.com/feed.ics", {}, { fetchFn: redirecting }))
      .rejects.toThrow(/not allowed/);
    const huge = (async () => new Response("x".repeat(2048))) as typeof fetch;
    await expect(safeCalendarFetch("https://example.com/feed.ics", {}, { fetchFn: huge, maxBytes: 1024 }))
      .rejects.toThrow(/too large/);
    const ok = (async () => new Response("BEGIN:VCALENDAR")) as typeof fetch;
    const res = await safeCalendarFetch("https://example.com/feed.ics", {}, { fetchFn: ok });
    expect(await res.text()).toContain("VCALENDAR");
  });

  it("CalDAV hrefs: foreign host refused, same host allowed (D-11)", () => {
    expect(assertSafeCaldavHref("/calendars/me/", "https://caldav.example.com").hostname).toBe("caldav.example.com");
    expect(() => assertSafeCaldavHref("https://evil.example.net/cal/", "https://caldav.example.com")).toThrow(/different host/);
    expect(() => assertSafeCaldavHref("http://caldav.example.com/cal/", "https://caldav.example.com")).toThrow();
  });

  it("confidentiality: matter details stripped by default, shared only on authorization", () => {
    const safe = externalSafeEvent({ title: "Smith custody hearing prep", description: "strategy", matterReference: "OD-2026-0001" });
    expect(safe.title).not.toContain("Smith");
    expect(safe.description).toBeNull();
    const shared = externalSafeEvent({ title: "Hearing", matterReference: "OD-2026-0001", shareMatterDetails: true });
    expect(shared.title).toContain("OD-2026-0001");
  });

  it("protected records: external change parked, never applied", () => {
    const r = guardProtectedChange({ protectedRecord: true }, { startsAt: "2027-01-01T00:00:00Z" });
    expect(r.applied).toBe(false);
    expect(r.pendingExternalChange?.startsAt).toBe("2027-01-01T00:00:00Z");
    expect(guardProtectedChange({ protectedRecord: false }, {}).applied).toBe(true);
    expect(isProtectedActivity({ category: "court" })).toBe(true);
    expect(isProtectedActivity({ category: "meeting", docketEntryId: "d1" })).toBe(true);
    expect(isProtectedActivity({ category: "meeting" })).toBe(false);
  });

  it("env names: single CALENDAR_CONNECT_* set, legacy alias, encryption gate (D-3/D-12)", () => {
    expect(providerConfigured("microsoft", { ...KEY })).toBe(false);
    expect(providerConfigured("microsoft", {
      ...KEY, CALENDAR_CONNECT_MICROSOFT_CLIENT_ID: "id", CALENDAR_CONNECT_MICROSOFT_CLIENT_SECRET: "s",
    })).toBe(true);
    expect(providerConfigured("microsoft", { ...KEY, MICROSOFT_CLIENT_ID: "id", MICROSOFT_CLIENT_SECRET: "s" })).toBe(true);
    // ICS/CalDAV need the encryption key before they show connectable.
    expect(providerConfigured("ics", {})).toBe(false);
    expect(providerConfigured("caldav", {})).toBe(false);
    expect(providerConfigured("ics", { ...KEY })).toBe(true);
    expect(providerConfigured("caldav", { ...KEY })).toBe(true);
    expect(providerConfigured("nope", { ...KEY })).toBe(false);
  });

  it("flag values consistent with core: true|1|yes|on (D-16)", () => {
    for (const v of ["true", "1", "yes", "on", " TRUE "]) {
      expect(connectEnabled({ CALENDAR_CONNECT_ENABLED: v }), v).toBe(true);
    }
    for (const v of ["false", "0", "", undefined]) {
      expect(connectEnabled({ CALENDAR_CONNECT_ENABLED: v }), String(v)).toBe(false);
    }
  });

  it("origin: CALENDAR_CONNECT_ORIGIN wins, BASE_URL legacy alias (D-3)", () => {
    const req = new Request("https://req.example.com/api/calendar-connect/connections");
    expect(appOrigin(req, { CALENDAR_CONNECT_ORIGIN: "https://app.example.com/" })).toBe("https://app.example.com");
    expect(appOrigin(req, { CALENDAR_CONNECT_BASE_URL: "https://base.example.com" })).toBe("https://base.example.com");
    expect(appOrigin(req, {})).toBe("https://req.example.com");
  });

  it("cron secret required: unset refuses everything (D-2)", () => {
    expect(cronAuthorized("Bearer anything", {})).toBe(false);
    expect(cronAuthorized(null, { CRON_SECRET: "s3cret" })).toBe(false);
    expect(cronAuthorized("Bearer wrong", { CRON_SECRET: "s3cret" })).toBe(false);
    expect(cronAuthorized("Bearer s3cret", { CRON_SECRET: "s3cret" })).toBe(true);
  });

  it("provider modes: Zoom conferencing-only, ICS import-only (D-7)", () => {
    expect(modeAllowed("zoom", "two_way")).toBe(false);
    expect(modeAllowed("zoom", "export_only")).toBe(false);
    expect(modeAllowed("zoom", "availability_only")).toBe(true);
    expect(modeAllowed("ics", "two_way")).toBe(false);
    expect(modeAllowed("google", "two_way")).toBe(true);
    expect(coerceSyncMode("zoom", "two_way")).toBe("availability_only");
    expect(coerceSyncMode("ics", "export_only")).toBe("import_only");
  });

  it("busy blocks: availability-only and private+busyOnlyPrivate (D-9)", () => {
    expect(isBusyBlock({ syncMode: "availability_only", busyOnlyPrivate: false }, { visibility: "default" })).toBe(true);
    expect(isBusyBlock({ syncMode: "two_way", busyOnlyPrivate: true }, { visibility: "private" })).toBe(true);
    expect(isBusyBlock({ syncMode: "two_way", busyOnlyPrivate: true }, { visibility: "default" })).toBe(false);
    expect(isBusyBlock({ syncMode: "two_way", busyOnlyPrivate: false }, { visibility: "private" })).toBe(false);
  });

  it("OAuth scopes are least-privilege and match docs (D-3)", () => {
    const google = oauthConfigFor("google", {}).scopes;
    expect(google).toContain("https://www.googleapis.com/auth/calendar.events");
    expect(google).toContain("https://www.googleapis.com/auth/calendar.readonly");
    expect(google).not.toContain("https://www.googleapis.com/auth/calendar");
    const zoom = oauthConfigFor("zoom", {}).scopes;
    expect(zoom).toContain("meeting:write:meeting");
    expect(zoom).not.toContain("meeting:write");
    expect(zoom).not.toContain("user:read");
  });

  it("ICS account key is a sha256 hash, never the feed URL (D-12 residual)", () => {
    const url = "https://calendar.example.com/private/secret-token-123/basic.ics";
    const key = providerAccountKey("ics", url);
    expect(key).toBe(`sha256:${sha256(url)}`);
    expect(key).not.toContain("secret-token-123");
    expect(key).not.toContain("calendar.example.com");
    // Duplicate guard still fires on the hash…
    expect(providerAccountKeyMatches("ics", key, url)).toBe(true);
    expect(providerAccountKeyMatches("ics", key, "https://calendar.example.com/other.ics")).toBe(false);
    // …and on a legacy plaintext row stored before hashing.
    expect(providerAccountKeyMatches("ics", url, url)).toBe(true);
    expect(providerAccountKeyMatches("ics", null, url)).toBe(false);
    // CalDAV key carries no secret and is stored as-is.
    const caldav = "https://dav.example.com/|rakesh";
    expect(providerAccountKey("caldav", caldav)).toBe(caldav);
    expect(providerAccountKeyMatches("caldav", caldav, caldav)).toBe(true);
  });
});
