// SecurCase Phase 4b — shared server-side access helpers for the 4b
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
import { CONFLICT_QUARANTINE_LABEL, CONFLICT_QUARANTINE_STATUS } from "./screening-labels";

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

/** Conflict-quarantine write guard (QA HIGH, 2026-12-20): a restored/
 *  imported matter with no lawyer-cleared conflict case in this firm
 *  is frozen — readable and labelled, but NO matter-linked write may
 *  land on it (tasks, documents, billing/time, docket, calendar,
 *  trust, requests, messages/portal, participants, …) until a lawyer
 *  records the clearance and the matter is released through
 *  reopenMatter. The system never clears an intake by itself.
 *  Every matter-linked write service must resolve the matter through
 *  `matterWriteAccessFor` (or call `assertMatterNotQuarantined` when
 *  it resolves the matter some other way). Read paths keep using
 *  `matterAccessFor` so the quarantined matter stays visible.
 *
 *  INTENTIONAL EXEMPTIONS (QA fix round 2, 2026-12-20 — documented
 *  and regression-tested, not oversights). These stay writable on a
 *  quarantined matter because they protect records, evidence the
 *  freeze itself, or are not matter-linked business writes:
 *   - legal holds: placeHold / releaseHold (preservation; purge
 *     stays guarded);
 *   - expireStaleReservations: time-based lazy expiry, so a frozen
 *     matter's reservation is never trapped past its 5-day expiry
 *     (manual failure-evidence release IS guarded);
 *   - audit + read receipts: writeAuditEvent, message read receipts
 *     (getThread), portal document-view audit, notification read;
 *   - clearance administration: conflict-case create/review/
 *     disposition/decide/reopen and reopenMatter itself — the only
 *     release path, lawyer-only, never autonomous;
 *   - pre-matter intake: intake with no matterId yet (draft/submit/
 *     edit/documents/accept/decline/onboarding/engagement/conflict
 *     check, scan release, purge) — every one of those writes is
 *     guarded via intakeRequest.matterId the moment it names a
 *     quarantined matter (fix round 3);
 *   - account-level trust: account-level interest/Law Foundation
 *     entries only (matterId null, mixed-trust accounts only —
 *     client-specific interest is matter-linked and guarded).
 *     Financial-account admin is NOT exempt when the account links
 *     a quarantined matter: create (input matterId), close and
 *     legacy attestation (client-specific links) all refuse.
 *  Everything else matter-linked refuses with zero business writes. */
export function assertNotQuarantined(matter: { status: string }): void {
  if (matter.status === CONFLICT_QUARANTINE_STATUS) {
    throw new ValidationError(CONFLICT_QUARANTINE_LABEL);
  }
}

/** Guard by matter id for write paths that fetch a linked row first
 *  (task, request, message, …) instead of resolving matter access.
 *  A null/undefined matterId is a firm-level row — not quarantined.
 *  A missing matter is left to the caller's own not-found handling. */
export async function assertMatterNotQuarantined(
  db: Db, organizationId: string, matterId: string | null | undefined,
): Promise<void> {
  if (!matterId) return;
  const matter = await db.matter.findFirst({
    where: { id: matterId, organizationId },
    select: { status: true },
  });
  if (matter) assertNotQuarantined(matter);
}

/** Is this calendar-connect mapping (or an inbound event naming an
 *  internal activity) tied to a conflict-quarantined matter?
 *  Resolves the matter through the mapping AND through the internal
 *  activity, org-scoped and visibility-independent (QA fix rounds
 *  2–3): mappings created before matter association (or by import)
 *  can carry matterId null while the activity they move/delete is
 *  matter-linked, and losing sight of a quarantined matter must
 *  never unfreeze it. Shared by connect-sync, the connect event
 *  routes (PATCH/DELETE) and associateMatter — every connect write
 *  resolves quarantine through here before writing. */
export async function mappingFrozenByQuarantine(
  db: Db, organizationId: string,
  mapping: { matterId?: string | null; internalEventId?: string | null } | null,
  internalEventId?: string | null,
): Promise<boolean> {
  const matterIds = new Set<string>();
  if (mapping?.matterId) matterIds.add(mapping.matterId);
  const activityId = mapping?.internalEventId ?? internalEventId ?? null;
  if (activityId) {
    const activity = await db.calendarActivity.findFirst({
      where: { id: activityId, organizationId },
      select: { matterId: true },
    });
    if (activity?.matterId) matterIds.add(activity.matterId);
  }
  if (!matterIds.size) return false;
  const frozen = await db.matter.findFirst({
    where: { id: { in: [...matterIds] }, organizationId, status: CONFLICT_QUARANTINE_STATUS },
    select: { id: true },
  });
  return Boolean(frozen);
}

/** Write form of `matterAccessFor`: same access resolution, plus the
 *  conflict-quarantine freeze. Use in every matter-linked mutation. */
export async function matterWriteAccessFor(db: Db, actor: Actor, matterId: string) {
  const access = await matterAccessFor(db, actor, matterId);
  assertNotQuarantined(access.matter);
  return access;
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

/** Plain-words date for app screens: "Dec 18, 2026".
 *
 * BUG-A2 (Dec 7, 2026): the server runs in UTC, so a true instant
 * (an audit event, a createdAt, a confirmation) recorded on a Toronto
 * evening rendered a day ahead ("Dec 8" for a Dec 7, 9:58 p.m. ask).
 * Pass the organisation's timezone for TRUE INSTANTS and the date
 * renders in that zone.
 *
 * Do NOT pass a zone for WALL DATES (due dates, trigger dates, time
 * entries, invoice due dates): those are stored as UTC midnight from
 * a "YYYY-MM-DD" input, and rendering one in America/Toronto would
 * show the day BEFORE the date on file. The default (no zone) keeps
 * the UTC rendering those callers depend on. */
export function fmtDateLong(d: Date | string | null | undefined, timeZone?: string): string {
  if (!d) return "—";
  const dt = typeof d === "string" ? new Date(d) : d;
  return timeZone
    ? dt.toLocaleDateString("en-CA", { year: "numeric", month: "short", day: "numeric", timeZone })
    : dt.toLocaleDateString("en-CA", { year: "numeric", month: "short", day: "numeric" });
}

/** An organisation's timezone for rendering true instants (see
 *  fmtDateLong). Falls back to America/Toronto — the demo org's zone
 *  and the fallback every page already used inline. */
export async function orgTimezone(db: Db, organizationId: string): Promise<string> {
  const org = await db.organization.findUnique({ where: { id: organizationId }, select: { timezone: true } });
  return org?.timezone ?? "America/Toronto";
}
