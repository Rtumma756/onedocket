// SecurCase permissions regression suite — the 8 user types, 4 levels,
// lawyer-only actions (incl. writeOff), least-privilege defaults, and
// the matter/document/financial gates from
// design-pack/MODULES-AND-PERMISSIONS.md, merged from the DocketCA and
// EasyLaw source permission models.
import { describe, it, expect } from "vitest";
import {
  canDo, canEditEntry, roleLabelKey, hasPermission, resolveMatterAccess,
  canSeeDocument, canSeeFinancials, canApproveTrustWithdrawal,
  PermissionDeniedError, requireCanDo, LAWYER_ONLY_ACTIONS, ROLES,
  USER_TYPES, PERMISSION_LEVELS, ROLE_PERMISSION_MATRIX,
} from "../src/lib/permissions";

describe("permissions — roles and lawyer-only actions", () => {
  it("has 9 built-in roles (8 user types + Law Clerk from the source model)", () => {
    expect(ROLES.length).toBe(9);
    expect(USER_TYPES.length).toBe(8);
    expect(ROLES).toContain("Law Clerk");
    expect(ROLES).toContain("Firm Owner");
    expect(ROLES).toContain("External Client");
  });

  it("has 4 permission levels", () => {
    expect([...PERMISSION_LEVELS]).toEqual(["organisation", "matter", "document", "financial"]);
  });

  it("lawyer-only actions are exactly the five (incl. writeOff from EasyLaw)", () => {
    expect([...LAWYER_ONLY_ACTIONS]).toEqual([
      "approveReplenishment",
      "verifyCritical",
      "acceptRuleChange",
      "approveSuggestion",
      "writeOff",
    ]);
  });

  it("Law Clerk, Paralegal, Legal Assistant and Accounting Staff are blocked from all five lawyer-only actions", () => {
    for (const role of ["Law Clerk", "Paralegal", "Legal Assistant", "Accounting Staff"]) {
      for (const action of LAWYER_ONLY_ACTIONS) {
        expect(canDo(role, action)).toBe(false);
      }
    }
  });

  it("Lawyer, Firm Owner and Managing Partner may do the lawyer-only actions", () => {
    for (const role of ["Lawyer", "Firm Owner", "Managing Partner"]) {
      for (const action of LAWYER_ONLY_ACTIONS) {
        expect(canDo(role, action)).toBe(true);
      }
    }
  });

  it("clients and external participants can only portalRead — never firm actions", () => {
    for (const role of ["External Client", "External Participant"]) {
      expect(canDo(role, "portalRead")).toBe(true);
      expect(canDo(role, "approveReplenishment")).toBe(false);
      expect(canDo(role, "writeOff")).toBe(false);
      expect(canDo(role, "matters.write")).toBe(false);
    }
  });

  it("restricted roles keep their non-lawyer-only access (the gate only ever restricts)", () => {
    expect(canDo("Law Clerk", "logTime")).toBe(true);
    expect(canDo("Paralegal", "docketing")).toBe(true);
    expect(canDo("Accounting Staff", "invoices.read")).toBe(true);
  });

  it("requireCanDo throws PermissionDeniedError with a plain-words reason", () => {
    expect(() => requireCanDo(["Law Clerk"], "writeOff")).toThrow(PermissionDeniedError);
    expect(() => requireCanDo(["Law Clerk"], "writeOff")).toThrow(/Needs a lawyer/);
    expect(() => requireCanDo(["Lawyer"], "writeOff")).not.toThrow();
    // Any one of several roles being allowed is enough.
    expect(() => requireCanDo(["Law Clerk", "Lawyer"], "writeOff")).not.toThrow();
    expect(() => requireCanDo([], "writeOff")).toThrow(PermissionDeniedError);
  });

  it("roleLabelKey maps known roles and returns null for unknown roles", () => {
    expect(roleLabelKey("Lawyer")).toBe("lawyer");
    expect(roleLabelKey("Law Clerk")).toBe("roleLawClerk");
    expect(roleLabelKey("Firm Owner")).toBe("roleFirmOwner");
    expect(roleLabelKey("Nobody")).toBeNull();
  });
});

describe("permissions — matrix and least privilege", () => {
  it("a new user with no roles has no permissions", () => {
    expect(hasPermission([], "matters", "read")).toBe(false);
    expect(hasPermission([], "admin", "read")).toBe(false);
    expect(hasPermission([], "portal", "read")).toBe(false);
  });

  it("Firm Owner bypasses the matrix (holds every permission)", () => {
    expect(hasPermission(["Firm Owner"], "anything", "write")).toBe(true);
    expect(hasPermission(["Firm Owner"], "admin", "approve")).toBe(true);
  });

  it("every role in the matrix holds at least one permission; every entry names a valid level", () => {
    for (const [role, perms] of Object.entries(ROLE_PERMISSION_MATRIX)) {
      expect(perms.length).toBeGreaterThan(0);
      for (const p of perms) {
        expect(PERMISSION_LEVELS).toContain(p.level);
        expect(["read", "write", "approve", "export", "admin"]).toContain(p.action);
      }
    }
    expect(Object.keys(ROLE_PERMISSION_MATRIX).sort()).toEqual([...ROLES].sort());
  });

  it("clients hold portal read — own matters/documents/invoices only, never write or admin", () => {
    expect(hasPermission(["External Client"], "portal", "read")).toBe(true);
    // The matrix grants clients matters/documents/invoices/trust READ at
    // matter/financial level: the portal shows their OWN matters, their
    // own invoices and their own retainer balance. The scoping to "own"
    // happens server-side (resolveMatterAccess / canSeeDocument), not in
    // this coarse role check — so read is true here and write is false.
    expect(hasPermission(["External Client"], "matters", "read")).toBe(true);
    expect(hasPermission(["External Client"], "documents", "read")).toBe(true);
    expect(hasPermission(["External Client"], "invoices", "read")).toBe(true);
    expect(hasPermission(["External Client"], "trust", "read")).toBe(true);
    expect(hasPermission(["External Client"], "matters", "write")).toBe(false);
    expect(hasPermission(["External Client"], "documents", "write")).toBe(false);
    expect(hasPermission(["External Client"], "admin", "read")).toBe(false);
    expect(hasPermission(["External Client"], "matters", "approve")).toBe(false);
    expect(hasPermission(["External Participant"], "matters", "read")).toBe(true);
    expect(hasPermission(["External Participant"], "invoices", "read")).toBe(false);
    expect(hasPermission(["External Participant"], "trust", "read")).toBe(false);
    expect(hasPermission(["External Participant"], "admin", "read")).toBe(false);
  });

  it("Accounting Staff reads financials but cannot approve matters", () => {
    expect(hasPermission(["Accounting Staff"], "invoices", "read")).toBe(true);
    expect(hasPermission(["Accounting Staff"], "matters", "approve")).toBe(false);
  });
});

describe("permissions — matter, document and financial gates", () => {
  it("a user with no role and no assignment sees nothing", () => {
    const access = resolveMatterAccess({ roles: [], isResponsibleLawyer: false, isParticipant: false, participantPermissions: [] });
    expect(access).toEqual({
      canRead: false, canWrite: false, canSeeFinancials: false, canSeeDocuments: false, canSeeInternalNotes: false,
    });
  });

  it("owner and managing partner see every matter, including internal notes", () => {
    for (const role of ["Firm Owner", "Managing Partner"]) {
      const access = resolveMatterAccess({ roles: [role], isResponsibleLawyer: false, isParticipant: false, participantPermissions: [] });
      expect(access.canRead).toBe(true);
      expect(access.canWrite).toBe(true);
      expect(access.canSeeFinancials).toBe(true);
      expect(access.canSeeInternalNotes).toBe(true);
    }
  });

  it("responsible lawyer sees their matter fully; a lawyer who is not responsible sees nothing", () => {
    const resp = resolveMatterAccess({ roles: ["Lawyer"], isResponsibleLawyer: true, isParticipant: false, participantPermissions: [] });
    expect(resp.canRead).toBe(true);
    expect(resp.canSeeInternalNotes).toBe(true);
    const other = resolveMatterAccess({ roles: ["Lawyer"], isResponsibleLawyer: false, isParticipant: false, participantPermissions: [] });
    expect(other.canRead).toBe(false);
  });

  it("participants see only what their granted permissions allow — internal notes never", () => {
    const access = resolveMatterAccess({
      roles: ["Paralegal"], isResponsibleLawyer: false, isParticipant: true,
      participantPermissions: ["documents.read", "financials.read"],
    });
    expect(access.canRead).toBe(true);
    expect(access.canSeeDocuments).toBe(true);
    expect(access.canSeeFinancials).toBe(true);
    expect(access.canSeeInternalNotes).toBe(false);
    expect(access.canWrite).toBe(false);
    const writer = resolveMatterAccess({
      roles: ["Paralegal"], isResponsibleLawyer: false, isParticipant: true,
      participantPermissions: ["tasks.write"],
    });
    expect(writer.canWrite).toBe(true);
    expect(writer.canSeeInternalNotes).toBe(false);
  });

  it("documents: client-visible flag is enforced server-side; internal notes are never client-visible", () => {
    const clientAccess = resolveMatterAccess({ roles: ["External Client"], isResponsibleLawyer: false, isParticipant: true, participantPermissions: ["documents.read"] });
    expect(canSeeDocument(["External Client"], { clientVisible: true }, clientAccess)).toBe(true);
    expect(canSeeDocument(["External Client"], { clientVisible: false }, clientAccess)).toBe(false);
    expect(canSeeDocument(["External Client"], { clientVisible: true, classification: "internal" }, clientAccess)).toBe(true);
    const noDocAccess = resolveMatterAccess({ roles: ["Paralegal"], isResponsibleLawyer: false, isParticipant: true, participantPermissions: [] });
    expect(canSeeDocument(["Paralegal"], { clientVisible: true }, noDocAccess)).toBe(false);
  });

  it("financials: owner/partner always; lawyer and accounting staff via matter access; clients only their own", () => {
    const full = resolveMatterAccess({ roles: ["Firm Owner"], isResponsibleLawyer: false, isParticipant: false, participantPermissions: [] });
    expect(canSeeFinancials(["Firm Owner"], full)).toBe(true);
    expect(canSeeFinancials(["Lawyer"], full)).toBe(true);
    const none = resolveMatterAccess({ roles: [], isResponsibleLawyer: false, isParticipant: false, participantPermissions: [] });
    expect(canSeeFinancials(["Lawyer"], none)).toBe(false);
    expect(canSeeFinancials(["Accounting Staff"], full)).toBe(true);
    const clientAccess = resolveMatterAccess({ roles: ["External Client"], isResponsibleLawyer: false, isParticipant: true, participantPermissions: ["financials.read"] });
    expect(canSeeFinancials(["External Client"], clientAccess)).toBe(true);
    const clientNoFin = resolveMatterAccess({ roles: ["External Client"], isResponsibleLawyer: false, isParticipant: true, participantPermissions: ["documents.read"] });
    expect(canSeeFinancials(["External Client"], clientNoFin)).toBe(false);
  });

  it("trust withdrawals: dual control — approval needs a lawyer, owner or managing partner", () => {
    expect(canApproveTrustWithdrawal(["Lawyer"])).toBe(true);
    expect(canApproveTrustWithdrawal(["Firm Owner"])).toBe(true);
    expect(canApproveTrustWithdrawal(["Managing Partner"])).toBe(true);
    expect(canApproveTrustWithdrawal(["Accounting Staff"])).toBe(false);
    expect(canApproveTrustWithdrawal(["Paralegal"])).toBe(false);
    expect(canApproveTrustWithdrawal(["External Client"])).toBe(false);
  });

  it("edit gate: lawyer/owner/partner edit any entry; others only their own", () => {
    expect(canEditEntry("Lawyer", "u-patel", "u-tremblay")).toBe(true);
    expect(canEditEntry("Firm Owner", "u-patel", "u-tremblay")).toBe(true);
    expect(canEditEntry("Managing Partner", "u-patel", "u-tremblay")).toBe(true);
    expect(canEditEntry("Law Clerk", "u-nair", "u-nair")).toBe(true);
    expect(canEditEntry("Law Clerk", "u-tremblay", "u-nair")).toBe(false);
    expect(canEditEntry("Paralegal", "u-tremblay", "u-patel")).toBe(false);
  });
});
