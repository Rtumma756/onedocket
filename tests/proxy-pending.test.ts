// R11 — pending external users see only the waiting room (spec §2.6,
// UAT R11). Pure allowlist predicate from src/lib/portal-access.ts;
// the proxy (src/proxy.ts) enforces it and the live probe verifies
// the redirects end to end.
import { describe, it, expect } from "vitest";
import { isPendingExternalAllowedPath } from "../src/lib/portal-access";

describe("R11: pending-user portal allowlist", () => {
  it("allows the waiting room, intake and profile", () => {
    for (const p of ["/app/my-cases", "/app/my-cases/abc", "/app/intake", "/app/intake/abc", "/app/profile"]) {
      expect(isPendingExternalAllowedPath(p)).toBe(true);
    }
  });

  it("blocks the UAT-listed routes and the other portal routes", () => {
    for (const p of [
      "/app/matters", "/app/trust", "/app/documents",
      "/app/my-documents", "/app/billing", "/app/messages",
      "/app/my-tasks", "/app/appointments", "/app/retainer", "/app",
    ]) {
      expect(isPendingExternalAllowedPath(p)).toBe(false);
    }
  });
});
