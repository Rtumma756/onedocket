// @vitest-environment jsdom
// SecurCase Dec 10 UAT fix round — regression tests for the three
// findings from the live-browser UAT on production (Dec 10, 11:28–
// 11:32 p.m. EST): the dashboard greeting truncating the name, the
// role-revoke confirmation never appearing, and the audit export
// route admitting Managing Partner while the page gate is Firm
// Owner only. No database: the revoke test renders the real
// <StaffRoles> in jsdom with the server actions mocked; the other
// two pin the fixed source and the permission matrix.
import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { join } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { hasPermission } from "../src/lib/permissions";
import { StaffRoles } from "../src/app/app/admin/staff-roles";

// Tell React 19 the test environment supports act(...).
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../src/app/app/admin/actions", () => ({
  assignRoleAction: vi.fn(async () => ({ ok: true, message: "Role assigned." })),
  revokeRoleAction: vi.fn(async () => ({ ok: true, message: "Role revoked." })),
}));

const ROLES = [
  { id: "r-owner", name: "Firm Owner" },
  { id: "r-lawyer", name: "Lawyer" },
  { id: "r-para", name: "Paralegal" },
];

const USERS = [
  { id: "u-whitfield", name: "A. Whitfield", email: "whitfield@harbourlaw.example", status: "active", roles: [{ id: "r-owner", name: "Firm Owner" }], createdAt: new Date("2026-01-01") },
  { id: "u-patel", name: "J. Patel", email: "patel@harbourlaw.example", status: "active", roles: [{ id: "r-lawyer", name: "Lawyer" }], createdAt: new Date("2026-01-01") },
];

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) {
    act(() => { root!.unmount(); });
    root = null;
  }
  container?.remove();
  container = null;
  vi.clearAllMocks();
});

function renderStaffRoles() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<StaffRoles users={USERS} roles={ROLES} ownerCount={1} />);
  });
  return container;
}

function removeButton() {
  const btns = Array.from(container!.querySelectorAll("button"));
  const btn = btns.find((b) => b.textContent === "× Remove");
  expect(btn).toBeDefined();
  return btn!;
}

describe("dashboard greeting — full display name (Dec 10 UAT)", () => {
  it("renders the full stored name, never the first token", () => {
    const src = readFileSync(join(process.cwd(), "src", "app", "app", "page.tsx"), "utf-8");
    // "A. Whitfield" split on " " is "A." — with the appended period
    // the greeting read "Welcome back, A..". The full name is shown.
    expect(src).toContain("Welcome back, {user.name}.");
    expect(src).not.toContain('user.name.split(" ")[0]');
  });

  it("no first-token truncation pattern survives anywhere in src", () => {
    // Cheap sweep: the dashboard was the only occurrence, and the
    // client portal never had one — keep it that way.
    const hits = execSync('grep -rn \'split(" ")[0]\' src/ || true', { encoding: "utf-8" }).trim();
    expect(hits).toBe("");
  });
});

describe("admin revoke confirmation — one banner, most recent action (LOW-1)", () => {
  it("revokeRoleAction reports 'Role revoked.'", () => {
    const src = readFileSync(join(process.cwd(), "src", "app", "app", "admin", "actions.ts"), "utf-8");
    expect(src).toContain('"Role revoked."');
    expect(src).not.toContain('"Role removed."');
  });

  it("a revoke shows 'Role revoked.' in the shared banner", async () => {
    renderStaffRoles();
    expect(container!.textContent).not.toContain("Role revoked.");
    await act(async () => { removeButton().click(); });
    expect(container!.textContent).toContain("Role revoked.");
  });

  it("a revoke after an assign replaces the stale 'Role assigned.' status", async () => {
    renderStaffRoles();
    const form = container!.querySelector("form")!;
    await act(async () => { form.requestSubmit(); });
    expect(container!.textContent).toContain("Role assigned.");
    // The revoke unmounts its own pill, but the banner lives in the
    // surviving parent — it must switch to the revoke message.
    await act(async () => { removeButton().click(); });
    expect(container!.textContent).toContain("Role revoked.");
    expect(container!.textContent).not.toContain("Role assigned.");
  });
});

describe("audit export gate — Firm Owner only, same as the page (LOW-2)", () => {
  it("a Managing Partner holds no admin.read, so the narrowed gate excludes them", () => {
    expect(hasPermission(["Managing Partner"], "admin", "read")).toBe(false);
    expect(hasPermission(["Firm Owner"], "admin", "read")).toBe(true);
  });

  it("the export route carries no Managing Partner carve-out", () => {
    const src = readFileSync(join(process.cwd(), "src", "app", "api", "audit", "export", "route.ts"), "utf-8");
    expect(src).not.toContain("Managing Partner");
    expect(src).toContain("Only the Firm Owner can export the audit log.");
    expect(src).toContain('hasPermission(ctx.user.roles, "admin", "read")');
  });
});
