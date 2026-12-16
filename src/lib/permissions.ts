// SecurCase permission model — merged from DocketCA permissions.js and
// EasyLaw permissions.js (near-identical; EasyLaw adds `writeOff` as a
// fifth lawyer-only action) and extended to the 8 user types + 4 levels
// from design-pack/MODULES-AND-PERMISSIONS.md.
//
// These helpers are SERVER-SIDE policy. Client-side gates are UX hints
// only — every mutation path must call these (or hasPermission) before
// touching the database. Least-privilege defaults: a new user sees
// NOTHING until assigned (no role = no access; no matter assignment = no
// matter access).
//
// Roles (built-ins seeded per organisation):
//   Firm Owner, Managing Partner, Lawyer, Paralegal, Legal Assistant,
//   Accounting Staff, Law Clerk, External Client, External Participant.
// "Law Clerk" is carried from the source model: it is the role the
// lawyer-only gate was written against (a licensed Paralegal is a
// different role in Ontario), and the seed firm has a Law Clerk user.
//
// Lawyer-only actions (source model, unchanged):
//   approveReplenishment — a replenishment request needs lawyer approval.
//   verifyCritical       — verifying a critical date is the second-person
//                          check; a clerk may verify non-critical dates.
//   acceptRuleChange     — rule sets are lawyer-reviewed.
//   approveSuggestion    — "Nothing is billable until a lawyer approves it."
//                          (Rejecting a suggestion is allowed.)
//   writeOff             — writing off an invoice is lawyer-only (EasyLaw).

export const LAWYER_ONLY_ACTIONS = [
  "approveReplenishment",
  "verifyCritical",
  "acceptRuleChange",
  "approveSuggestion",
  "writeOff",
] as const;

export type LawyerOnlyAction = (typeof LAWYER_ONLY_ACTIONS)[number];

export const ROLES = [
  "Firm Owner",
  "Managing Partner",
  "Lawyer",
  "Paralegal",
  "Legal Assistant",
  "Accounting Staff",
  "Law Clerk",
  "External Client",
  "External Participant",
] as const;

export type RoleName = (typeof ROLES)[number];

// The 8 user types from MODULES-AND-PERMISSIONS.md §2 (Law Clerk is the
// 9th built-in role, carried from the source model — see header).
export const USER_TYPES = [
  "Firm Owner",
  "Managing Partner",
  "Lawyer",
  "Paralegal",
  "Legal Assistant",
  "Accounting Staff",
  "External Client",
  "External Participant",
] as const;

export const PERMISSION_LEVELS = ["organisation", "matter", "document", "financial"] as const;
export type PermissionLevel = (typeof PERMISSION_LEVELS)[number];

// Lawyer-only gate: the Law Clerk can do docketing work; the five
// lawyer-only actions are blocked. Everyone else in the firm keeps the
// access the source apps had — the gate only ever restricts the roles
// listed in RESTRICTED_ROLES, so no existing flow breaks for other roles.
const RESTRICTED_ROLES: RoleName[] = ["Law Clerk", "Paralegal", "Legal Assistant", "Accounting Staff"];

export function canDo(role: string, action: string): boolean {
  if ((RESTRICTED_ROLES as string[]).includes(role) && (LAWYER_ONLY_ACTIONS as readonly string[]).includes(action)) {
    return false;
  }
  // Clients and external participants never perform firm actions.
  if ((role === "External Client" || role === "External Participant") && action !== "portalRead") {
    return false;
  }
  return true;
}

// Editing/deleting a logged time entry: the lawyer can edit/delete any
// entry; anyone else can only touch their own. (Not a LAWYER_ONLY_ACTION:
// the owner check comes first — the gate below never decides it alone —
// and a denied attempt gets the same "Needs a lawyer" block + audit entry
// as a lawyer-only block.)
export function canEditEntry(role: string, entryOwnerId: string, currentUserId: string): boolean {
  if (role === "Lawyer" || role === "Firm Owner" || role === "Managing Partner") return true;
  return entryOwnerId === currentUserId;
}

export function roleLabelKey(role: string): string | null {
  return (
    {
      Lawyer: "lawyer",
      Associate: "roleAssociate",
      Paralegal: "paralegal",
      Admin: "admin",
      "Law Clerk": "roleLawClerk",
      "Firm Owner": "roleFirmOwner",
      "Managing Partner": "roleManagingPartner",
      "Legal Assistant": "roleLegalAssistant",
      "Accounting Staff": "roleAccountingStaff",
      "External Client": "roleExternalClient",
      "External Participant": "roleExternalParticipant",
    } as Record<string, string>
  )[role] || null;
}

// ---------- Role × resource permission matrix (seeded into Permission rows) ----------
// Each entry is { resource, action, level }. The Firm Owner holds every
// permission; other roles hold only what their work needs. A role NOT
// listed for a resource/action has NO access — least privilege by default.

export interface RolePermission {
  resource: string;
  action: string;
  level: PermissionLevel;
}

const READ = (resource: string, level: PermissionLevel = "organisation"): RolePermission => ({ resource, action: "read", level });
const WRITE = (resource: string, level: PermissionLevel = "organisation"): RolePermission => ({ resource, action: "write", level });
const APPROVE = (resource: string, level: PermissionLevel = "organisation"): RolePermission => ({ resource, action: "approve", level });
const EXPORT = (resource: string, level: PermissionLevel = "organisation"): RolePermission => ({ resource, action: "export", level });
const ADMIN = (resource: string, level: PermissionLevel = "organisation"): RolePermission => ({ resource, action: "admin", level });

export const ROLE_PERMISSION_MATRIX: Record<RoleName, RolePermission[]> = {
  "Firm Owner": [
    READ("matters"), WRITE("matters"), APPROVE("matters"),
    READ("documents", "document"), WRITE("documents", "document"),
    READ("docket"), WRITE("docket"), APPROVE("docket"),
    READ("time"), WRITE("time"),
    READ("invoices", "financial"), WRITE("invoices", "financial"), APPROVE("invoices", "financial"),
    READ("trust", "financial"), WRITE("trust", "financial"), APPROVE("trust", "financial"), EXPORT("trust", "financial"), ADMIN("trust", "financial"),
    READ("reports"), WRITE("reports"),
    READ("clients"), WRITE("clients"),
    READ("admin"), WRITE("admin"), APPROVE("admin"),
    READ("portal"),
    READ("messages"), WRITE("messages"), APPROVE("messages"),
    READ("requests"), WRITE("requests"),
    READ("intake"), WRITE("intake"), APPROVE("intake"),
    READ("payments", "financial"), WRITE("payments", "financial"),
  ],
  "Managing Partner": [
    READ("matters"), WRITE("matters"),
    READ("documents", "document"), WRITE("documents", "document"),
    READ("docket"), WRITE("docket"), APPROVE("docket"),
    READ("time"), WRITE("time"),
    READ("invoices", "financial"), WRITE("invoices", "financial"), APPROVE("invoices", "financial"),
    READ("trust", "financial"), APPROVE("trust", "financial"), EXPORT("trust", "financial"),
    READ("reports"),
    READ("clients"), WRITE("clients"),
    READ("portal"),
    READ("messages"), WRITE("messages"), APPROVE("messages"),
    READ("requests"), WRITE("requests"),
    READ("intake"), WRITE("intake"), APPROVE("intake"),
    READ("payments", "financial"), WRITE("payments", "financial"),
  ],
  Lawyer: [
    READ("matters"), WRITE("matters"),
    READ("documents", "document"), WRITE("documents", "document"),
    READ("docket"), WRITE("docket"), APPROVE("docket"),
    READ("time"), WRITE("time"),
    READ("invoices", "financial"), WRITE("invoices", "financial"), APPROVE("invoices", "financial"),
    READ("trust", "financial"), APPROVE("trust", "financial"), EXPORT("trust", "financial"),
    READ("reports"),
    READ("clients"), WRITE("clients"),
    READ("portal"),
    READ("messages"), WRITE("messages"), APPROVE("messages"),
    READ("requests"), WRITE("requests"),
    READ("intake"), WRITE("intake"), APPROVE("intake"),
    READ("payments", "financial"),
  ],
  Paralegal: [
    READ("matters", "matter"),
    READ("documents", "document"), WRITE("documents", "document"),
    READ("docket", "matter"), WRITE("docket", "matter"),
    READ("time"), WRITE("time"),
    READ("clients", "matter"),
    READ("messages"),
    READ("requests"), WRITE("requests"),
    READ("intake"),
  ],
  "Legal Assistant": [
    READ("matters", "matter"),
    READ("documents", "document"),
    READ("docket", "matter"),
    READ("time"), WRITE("time"),
    READ("messages"),
    READ("requests"),
    READ("intake"),
  ],
  "Accounting Staff": [
    READ("matters", "matter"),
    READ("invoices", "financial"), WRITE("invoices", "financial"),
    READ("trust", "financial"), WRITE("trust", "financial"), EXPORT("trust", "financial"),
    READ("reports"),
    READ("clients", "matter"),
    READ("intake"),
    READ("payments", "financial"), WRITE("payments", "financial"),
  ],
  "Law Clerk": [
    READ("trust", "financial"), WRITE("trust", "financial"),
    READ("matters", "matter"),
    READ("documents", "document"),
    READ("docket", "matter"), WRITE("docket", "matter"),
    READ("time"), WRITE("time"),
    READ("messages"),
    READ("requests"),
    READ("intake"),
  ],
  "External Client": [
    READ("matters", "matter"),
    READ("documents", "document"),
    READ("invoices", "financial"),
    READ("trust", "financial"),
    READ("portal"),
    READ("messages"), WRITE("messages"),
    READ("requests"), WRITE("requests"),
    READ("intake"), WRITE("intake"),
    WRITE("payments", "financial"),
  ],
  "External Participant": [
    READ("matters", "matter"),
    READ("documents", "document"),
  ],
};

export function hasPermission(
  roles: string[],
  resource: string,
  action: string,
  level?: PermissionLevel,
): boolean {
  if (roles.includes("Firm Owner")) return true;
  for (const role of roles) {
    const perms = ROLE_PERMISSION_MATRIX[role as RoleName] || [];
    if (perms.some((p) => p.resource === resource && p.action === action && (!level || p.level === level))) {
      return true;
    }
  }
  return false;
}

// ---------- Matter-level access ----------
// Org-level roles (owner / managing partner) see every matter in their
// organisation. Everyone else sees a matter only if they are the
// responsible lawyer or a MatterParticipant on it — and then only what
// their participant permissions grant. A new user sees nothing until
// assigned: no role and no assignment = no matter access.
export interface MatterAccessInput {
  roles: string[];
  isResponsibleLawyer: boolean;
  isParticipant: boolean;
  participantPermissions: string[];
}

export interface MatterAccess {
  canRead: boolean;
  canWrite: boolean;
  canSeeFinancials: boolean;
  canSeeDocuments: boolean;
  canSeeInternalNotes: boolean;
}

export function resolveMatterAccess(input: MatterAccessInput): MatterAccess {
  const none: MatterAccess = {
    canRead: false,
    canWrite: false,
    canSeeFinancials: false,
    canSeeDocuments: false,
    canSeeInternalNotes: false,
  };
  const { roles, isResponsibleLawyer, isParticipant, participantPermissions } = input;
  if (roles.includes("Firm Owner") || roles.includes("Managing Partner")) {
    return { canRead: true, canWrite: true, canSeeFinancials: true, canSeeDocuments: true, canSeeInternalNotes: true };
  }
  if (roles.includes("Lawyer") && isResponsibleLawyer) {
    return { canRead: true, canWrite: true, canSeeFinancials: true, canSeeDocuments: true, canSeeInternalNotes: true };
  }
  if (!isParticipant) return none;
  const has = (p: string): boolean => participantPermissions.includes(p);
  return {
    canRead: true,
    canWrite: has("matters.write") || has("tasks.write") || has("documents.write"),
    canSeeFinancials: has("financials.read"),
    canSeeDocuments: has("documents.read"),
    // Internal notes are lawyer-internal only — never granted to a
    // participant permission. A participant sees shared documents only.
    canSeeInternalNotes: false,
  };
}

// ---------- Document-level access ----------
// Client-visible flag is per document, enforced server-side on every
// query — never a client-side filter. Internal notes / confidential
// drafts / privileged strategy are never client-visible.
export function canSeeDocument(
  roles: string[],
  doc: { clientVisible: boolean; classification?: string | null },
  matterAccess: MatterAccess,
): boolean {
  if (!matterAccess.canSeeDocuments && !roles.includes("External Client")) return false;
  if (roles.includes("External Client") || roles.includes("External Participant")) {
    return doc.clientVisible === true;
  }
  return matterAccess.canSeeDocuments;
}

// ---------- Financial-level access ----------
// Trust withdrawals: accounting staff + lawyer approval (dual control).
// The permission check is the first half; the approval workflow (4b)
// is the second. Invoices: issuing requires the approval workflow.
// Clients see their own invoices, payments and retainer balance — never
// other clients', never firm-wide figures.
export function canSeeFinancials(roles: string[], matterAccess: MatterAccess): boolean {
  if (roles.includes("Firm Owner") || roles.includes("Managing Partner")) return true;
  if (roles.includes("Lawyer") || roles.includes("Accounting Staff")) return matterAccess.canRead;
  if (roles.includes("External Client")) return matterAccess.canSeeFinancials;
  return matterAccess.canSeeFinancials;
}

export function canApproveTrustWithdrawal(roles: string[]): boolean {
  // Dual control: the withdrawal itself is created by accounting staff or
  // a lawyer; approval requires a lawyer (or owner / managing partner).
  return roles.includes("Lawyer") || roles.includes("Firm Owner") || roles.includes("Managing Partner");
}

export class PermissionDeniedError extends Error {
  constructor(
    public readonly action: string,
    public readonly reason: string = "Needs a lawyer — this action requires a role you do not hold.",
  ) {
    super(`Permission denied: ${action} — ${reason}`);
    this.name = "PermissionDeniedError";
  }
}

/** Throw unless the caller's roles may perform the action. Use on every mutation path. */
export function requireCanDo(roles: string[], action: string): void {
  // A caller with several roles may act if ANY of their roles may.
  if (roles.some((r) => canDo(r, action))) return;
  throw new PermissionDeniedError(action);
}
