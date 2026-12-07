// OneDocket Phase 4b — shared server-side access helpers for the 4b
// modules (Matters, Clients, Docket, Documents, Tasks, Time & Billing).
//
// Every page and server action in 4b goes through here:
//   - Actor: the signed-in user's id, organisation and roles.
//   - hasOrgPermission: the role × resource matrix (permissions.ts).
//   - matter scoping: Firm Owner / Managing Partner see every matter in
//     their organisation; a Lawyer sees matters they are responsible for
//     or participate in; everyone else sees only matters they participate
//     in. A new user sees nothing until assigned (least privilege).
//   - matterReference: the next firm-namespaced reference (OD-YYYY-NNNN).
// All queries in the 4b services are organisation-scoped through these
// helpers — firm-to-firm isolation is enforced here, never in the UI.
import type { Prisma, PrismaClient } from "@prisma/client";
import { forbidden } from "next/navigation";
import { hasPermission, resolveMatterAccess, type MatterAccess } from "./permissions";
import { PermissionDeniedError } from "./permissions";

export interface Actor {
  userId: string;
  organizationId: string;
  roles: string[];
}

export type Db = PrismaClient | Prisma.TransactionClient;

export class ValidationError extends Error {
  public readonly fieldErrors: Record<string, string>;
  constructor(message: string, fieldErrors: Record<string, string> = {}) {
    super(message);
    this.name = "ValidationError";
    this.fieldErrors = fieldErrors;
  }
}

export function requireOrgPermission(actor: Actor, resource: string, action: string): void {
  if (!hasPermission(actor.roles, resource, action)) {
    throw new PermissionDeniedError(`${resource}.${action}`, "Your role does not allow this action.");
  }
}

/** Page-load guard (BUG-3, Phase 4c fix round): a permission denial
 *  thrown while a page loads used to surface as a generic HTTP 500,
 *  because nothing mapped PermissionDeniedError to a status. Wrap the
 *  page loader in this — a denial becomes Next's `forbidden()` (HTTP
 *  403 + the plain-words page in src/app/forbidden.tsx) and every
 *  other error still propagates untouched. The SERVICE layer still
 *  throws PermissionDeniedError (tests depend on it) — only the page
 *  boundary translates it. */
export async function guardPage<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (e) {
    if (e instanceof PermissionDeniedError) forbidden();
    throw e;
  }
}

/** Prisma `where` that restricts matters to the ones the actor may see. */
export function visibleMattersWhere(actor: Actor): Prisma.MatterWhereInput {
  const base: Prisma.MatterWhereInput = { organizationId: actor.organizationId };
  if (actor.roles.includes("Firm Owner") || actor.roles.includes("Managing Partner")) return base;
  return {
    ...base,
    OR: [
      { responsibleLawyerId: actor.userId },
      { participants: { some: { userId: actor.userId } } },
    ],
  };
}

/** Resolve an actor's access to one matter (throws when the matter is
 *  outside their organisation or invisible to them). */
export async function matterAccessFor(db: Db, actor: Actor, matterId: string): Promise<MatterAccess & { matter: { id: string; organizationId: string; clientId: string; status: string; title: string; reference: string } }> {
  const matter = await db.matter.findFirst({
    where: { id: matterId, organizationId: actor.organizationId },
    select: { id: true, organizationId: true, clientId: true, status: true, title: true, reference: true, responsibleLawyerId: true },
  });
  if (!matter) throw new PermissionDeniedError("matters.read", "That matter does not exist in your firm.");
  const participant = await db.matterParticipant.findFirst({
    where: { matterId: matter.id, userId: actor.userId },
    select: { permissions: true },
  });
  const access = resolveMatterAccess({
    roles: actor.roles,
    isResponsibleLawyer: matter.responsibleLawyerId === actor.userId,
    isParticipant: participant != null,
    participantPermissions: Array.isArray(participant?.permissions) ? (participant.permissions as string[]) : [],
  });
  if (!access.canRead) throw new PermissionDeniedError("matters.read", "You are not assigned to this matter.");
  return { ...access, matter };
}

/** Page-load form of `matterAccessFor`: returns the access when the
 *  actor may see the matter, `null` when the matter does not exist in
 *  their organisation or is invisible to them. Detail pages turn the
 *  null into a 404 — an unassigned user gets "not found", never a
 *  partial page and never a redirect loop, exactly like the filtered
 *  lists (which simply omit the matter) and the service layer (which
 *  throws). Firm Owner / Managing Partner keep firm-wide access:
 *  `resolveMatterAccess` grants them `canRead` on every matter. */
export async function matterAccessOrNull(
  db: Db,
  actor: Actor,
  matterId: string,
): Promise<(MatterAccess & { matter: { id: string; organizationId: string; clientId: string; status: string; title: string; reference: string } }) | null> {
  try {
    return await matterAccessFor(db, actor, matterId);
  } catch (e) {
    if (e instanceof PermissionDeniedError) return null;
    throw e;
  }
}

/** Next firm-namespaced matter reference, OD-YYYY-NNNN, unique per
 *  organisation. Numbers never restart across years; the sequence is
 *  per-organisation, so two firms never collide. */
export async function nextMatterReference(db: Db, organizationId: string): Promise<string> {
  const year = new Date().getFullYear();
  const prefix = `OD-${year}-`;
  const last = await db.matter.findFirst({
    where: { organizationId, reference: { startsWith: prefix } },
    orderBy: { reference: "desc" },
    select: { reference: true },
  });
  const next = last ? parseInt(last.reference.slice(prefix.length), 10) + 1 : 1;
  return `${prefix}${String(next).padStart(4, "0")}`;
}

/** Next invoice number for an organisation, INV-YYYY-NNN. */
export async function nextInvoiceNumber(db: Db, organizationId: string): Promise<string> {
  const year = new Date().getFullYear();
  const prefix = `INV-${year}-`;
  const last = await db.invoice.findFirst({
    where: { matter: { organizationId }, number: { startsWith: prefix } },
    orderBy: { number: "desc" },
    select: { number: true },
  });
  const next = last ? parseInt(last.number.slice(prefix.length), 10) + 1 : 1;
  return `${prefix}${String(next).padStart(3, "0")}`;
}

export function todayISO(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Plain-words date for app screens: "Dec 18, 2026". */
export function fmtDateLong(d: Date | string | null | undefined): string {
  if (!d) return "—";
  const dt = typeof d === "string" ? new Date(d) : d;
  return dt.toLocaleDateString("en-CA", { year: "numeric", month: "short", day: "numeric" });
}
