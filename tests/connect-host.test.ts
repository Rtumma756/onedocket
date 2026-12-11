import { describe, expect, it } from "vitest";
import { assertSafeExternalUrl, externalSafeEvent, guardProtectedChange, providerConfigured } from "@/lib/connect-host";

describe("SyncBridge host guards", () => {
  it("SSRF: rejects private/loopback/http/credential URLs", () => {
    for (const bad of [
      "http://example.com/cal.ics", "https://localhost/cal.ics", "https://127.0.0.1/x",
      "https://10.0.0.5/x", "https://192.168.1.1/x", "https://172.16.0.1/x",
      "https://169.254.169.254/latest/meta-data", "https://user:pass@example.com/x",
      "https://foo.internal/x",
    ]) expect(() => assertSafeExternalUrl(bad), bad).toThrow();
    expect(assertSafeExternalUrl("https://calendar.google.com/calendar/ical/x/basic.ics").hostname).toBe("calendar.google.com");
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
  });

  it("providers without credentials are not configured; ICS/CalDAV need none", () => {
    delete process.env.MICROSOFT_CLIENT_ID; delete process.env.MICROSOFT_CLIENT_SECRET;
    expect(providerConfigured("microsoft")).toBe(false);
    expect(providerConfigured("ics")).toBe(true);
    expect(providerConfigured("caldav")).toBe(true);
  });
});
