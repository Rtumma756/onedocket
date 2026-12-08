// OneDocket Phase 4e — Client portal service.
//
// The portal is the ONLY way a client-role user reads firm data, and
// every function here enforces separation at the DATA layer — never
// in the UI:
//
//   - requireClientActor: only "External Client" users may call the
//     portal at all. A firm user gets a permission error (they have
//     the firm app); an External Participant has no portal access.
//   - Every query starts from visibleMattersWhere(actor): a client
//     sees a matter only when they are a MatterParticipant on it
//     (the seed links each demo client to exactly their own matter).
//     Another client's matter is invisible — list queries omit it,
//     single-matter reads throw, exactly like the firm BUG-8 gate.
//   - Documents: clientVisible=true ONLY, on visible matters. Gate G4
//     (documents.ts) already forces the flag false for Internal note /
//     Draft / Privileged strategy at write time; this service never
//     reads a row with the flag false, so an internal document cannot
//     leak even if a flag were flipped by hand.
//   - Docket entries: clientVisible=true AND applicable to the
//     matter's classification (isApplicableDocketEntry — the same
//     read-time filter the firm pages use). A limitation period or a
//     stale civil-procedure row on a non-litigation matter never
//     reaches a client.
//   - Calendar activities have no clientVisible flag (no schema
//     change in 4e), so the portal filters by category: only "court"
//     and "meeting" activities are client-facing. "internal" and
//     "drafting" work blocks never appear. (A dedicated flag would be
//     a follow-up if the firm wants finer control.)
//   - Invoices: Sent / Paid only. A draft invoice is internal work
//     and is never listed; totals are DERIVED from items, paid from
//     payments — never stored.
//   - Retainer figures: DERIVED from the trust ledger
//     (retainerSummary), never stored — the same engine as the firm
//     pages, scoped to the client's own matters.
//   - Notes are NEVER returned: neither the matter's internal notes
//     field nor MatterNote rows (internal or client audience) are part
//     of any portal shape. Time-entry detail is never returned either
//     — only what an invoice shows.
//   - Audit: opening a matter detail writes a `portal.matter.view`
//     event, so the firm can see what the client saw. List loads are
//     not audited (same rule as the firm lists).
//
// Never a source of legal advice: the portal reports status, dates,
// documents and figures from the file. It never advises, never
// interprets the law, and every page carries the plain-words note
// that the firm — not the portal — answers legal questions.
import { retainerSummary } from "../engines/finance";
import { writeAuditEvent } from "../audit";
import {
  matterAccessFor, requireOrgPermission, visibleMattersWhere, type Actor, type Db,
} from "../access";
import { PermissionDeniedError } from "../permissions";
import { filterApplicableDocketEntries } from "./docket";
import { taskProgress } from "./outline";

/** Client-role users only. Firm users have the firm app; external
 *  participants have no portal access (the matrix grants portal.read
 *  to External Client only). */
export function isClientActor(roles: string[]): boolean {
  return roles.includes("External Client");
}

export function requireClientActor(actor: Actor): void {
  if (!isClientActor(actor.roles)) {
    throw new PermissionDeniedError("portal.read", "The client portal is for clients only.");
  }
  requireOrgPermission(actor, "portal", "read");
}

async function visibleMatterIds(db: Db, actor: Actor): Promise<string[]> {
  const matters = await db.matter.findMany({ where: visibleMattersWhere(actor), select: { id: true } });
  return matters.map((m) => m.id);
}

/** Retainer balance for one matter, derived from the trust ledger. */
async function matterRetainer(db: Db, matterId: string) {
  const [retainer, tx] = await Promise.all([
    db.retainer.findFirst({ where: { matterId }, select: { id: true, amount: true, thresholdAlertAt: true } }),
    db.trustTransaction.findMany({ where: { matterId }, select: { type: true, amount: true } }),
  ]);
  const s = retainerSummary(tx.map((t) => ({ type: t.type, amount: t.amount })));
  return {
    retainerId: retainer?.id ?? null,
    initialAmount: retainer?.amount ?? null,
    thresholdAlertAt: retainer?.thresholdAlertAt ?? null,
    received: s.received,
    used: s.used,
    balance: s.balance,
    belowThreshold: retainer?.thresholdAlertAt != null && s.balance < retainer.thresholdAlertAt,
  };
}

export interface PortalMatterRow {
  id: string;
  reference: string;
  title: string;
  status: string;
  stage: string | null;
  classification: string | null;
  court: string | null;
  clientName: string;
  responsibleLawyerName: string | null;
  progress: { done: number; total: number; pct: number | null };
  nextDeadline: { title: string; dueAt: Date; critical: boolean } | null;
  retainerBalance: number;
}

/** The client's own matters — nothing else. A client with no matters
 *  gets an empty list, never another client's rows. */
export async function listPortalMatters(db: Db, actor: Actor): Promise<PortalMatterRow[]> {
  requireClientActor(actor);
  const matters = await db.matter.findMany({
    where: visibleMattersWhere(actor),
    include: {
      client: { select: { name: true } },
      responsibleLawyer: { select: { name: true } },
      tasks: { select: { status: true } },
      docketEntries: {
        where: { clientVisible: true, status: { not: "completed" } },
        include: { rule: { select: { firmRule: true } } },
        orderBy: { dueAt: "asc" },
      },
    },
    orderBy: { reference: "asc" },
  });
  return Promise.all(
    matters.map(async (m) => {
      const applicable = filterApplicableDocketEntries(m.docketEntries, m.classification);
      const next = applicable[0] ?? null;
      const retainer = await matterRetainer(db, m.id);
      return {
        id: m.id,
        reference: m.reference,
        title: m.title,
        status: m.status,
        stage: m.stage,
        classification: m.classification,
        court: m.court,
        clientName: m.client.name,
        responsibleLawyerName: m.responsibleLawyer?.name ?? null,
        progress: taskProgress(m.tasks),
        nextDeadline: next ? { title: next.title, dueAt: next.dueAt, critical: next.critical } : null,
        retainerBalance: retainer.balance,
      };
    }),
  );
}

export interface PortalDeadline {
  id: string;
  title: string;
  dueAt: Date;
  status: string;
  critical: boolean;
  ruleVersion: string | null;
}

export interface PortalDocumentRow {
  id: string;
  name: string;
  folder: string;
  classification: string | null;
  matterId: string;
  matterReference: string;
  matterTitle: string;
  createdAt: Date;
}

export interface PortalInvoiceRow {
  id: string;
  number: string;
  matterId: string;
  matterReference: string;
  matterTitle: string;
  status: string;
  issuedAt: Date | null;
  dueAt: Date | null;
  total: number;
  paid: number;
  outstanding: number;
}

export interface PortalMatterDetail {
  id: string;
  reference: string;
  title: string;
  status: string;
  stage: string | null;
  classification: string | null;
  court: string | null;
  fileNumber: string | null;
  feeArrangement: string;
  openedAt: Date;
  clientName: string;
  responsibleLawyerName: string | null;
  progress: { done: number; total: number; pct: number | null };
  deadlines: PortalDeadline[];
  documents: PortalDocumentRow[];
  retainer: Awaited<ReturnType<typeof matterRetainer>>;
  invoices: PortalInvoiceRow[];
  upcomingActivities: { id: string; title: string; startsAt: Date; endsAt: Date; allDay: boolean; category: string }[];
}

/** One matter for the portal. Throws PermissionDeniedError when the
 *  matter is outside the client's visible set — the page turns that
 *  into a 404, never a partial page. */
export async function getPortalMatter(db: Db, actor: Actor, matterId: string): Promise<PortalMatterDetail> {
  requireClientActor(actor);
  const access = await matterAccessFor(db, actor, matterId);
  const [matter, deadlines, documents, retainer, invoices, activities] = await Promise.all([
    db.matter.findUniqueOrThrow({
      where: { id: access.matter.id },
      include: {
        client: { select: { name: true } },
        responsibleLawyer: { select: { name: true } },
        tasks: { select: { status: true } },
      },
    }),
    db.docketEntry.findMany({
      where: { matterId: access.matter.id, clientVisible: true },
      include: { rule: { select: { firmRule: true } } },
      orderBy: { dueAt: "asc" },
    }),
    db.document.findMany({
      where: { matterId: access.matter.id, clientVisible: true },
      include: { matter: { select: { reference: true, title: true } } },
      orderBy: { createdAt: "desc" },
    }),
    matterRetainer(db, access.matter.id),
    db.invoice.findMany({
      where: { matterId: access.matter.id, status: { in: ["Sent", "Paid"] } },
      include: {
        items: { select: { amount: true } },
        payments: { select: { amount: true } },
        matter: { select: { reference: true, title: true } },
      },
      orderBy: { issuedAt: "desc" },
    }),
    db.calendarActivity.findMany({
      where: {
        matterId: access.matter.id,
        category: { in: ["court", "meeting"] },
        status: "scheduled",
        startsAt: { gte: new Date(new Date().toISOString().slice(0, 10)) },
      },
      orderBy: { startsAt: "asc" },
    }),
  ]);
  const applicable = filterApplicableDocketEntries(deadlines, matter.classification);
  const detail: PortalMatterDetail = {
    id: matter.id,
    reference: matter.reference,
    title: matter.title,
    status: matter.status,
    stage: matter.stage,
    classification: matter.classification,
    court: matter.court,
    fileNumber: matter.fileNumber,
    feeArrangement: matter.feeArrangement,
    openedAt: matter.openedAt,
    clientName: matter.client.name,
    responsibleLawyerName: matter.responsibleLawyer?.name ?? null,
    progress: taskProgress(matter.tasks),
    deadlines: applicable.map((d) => ({
      id: d.id, title: d.title, dueAt: d.dueAt, status: d.status, critical: d.critical, ruleVersion: d.ruleVersion,
    })),
    documents: documents.map((d) => ({
      id: d.id, name: d.name, folder: d.folder, classification: d.classification,
      matterId: d.matterId, matterReference: d.matter.reference, matterTitle: d.matter.title, createdAt: d.createdAt,
    })),
    retainer,
    invoices: invoices.map((inv) => {
      const total = inv.items.reduce((a, it) => a + it.amount, 0);
      const paid = inv.payments.reduce((a, p) => a + p.amount, 0);
      return {
        id: inv.id, number: inv.number, matterId: inv.matterId,
        matterReference: inv.matter.reference, matterTitle: inv.matter.title,
        status: inv.status, issuedAt: inv.issuedAt, dueAt: inv.dueAt,
        total, paid, outstanding: total - paid,
      };
    }),
    upcomingActivities: activities.map((a) => ({
      id: a.id, title: a.title, startsAt: a.startsAt, endsAt: a.endsAt, allDay: a.allDay, category: a.category,
    })),
  };
  // Audit the access: the firm can see that the client opened this
  // matter (and when). The event carries no figures — the figures live
  // on the matter's own records.
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "portal.matter.view", entityType: "Matter", entityId: matter.id,
    after: { portal: true, reference: matter.reference },
  });
  return detail;
}

/** Page-load form of getPortalMatter: null when the matter is
 *  invisible to the client (or not a client at all). */
export async function getPortalMatterOrNull(
  db: Db, actor: Actor, matterId: string,
): Promise<PortalMatterDetail | null> {
  try {
    return await getPortalMatter(db, actor, matterId);
  } catch (e) {
    if (e instanceof PermissionDeniedError) return null;
    throw e;
  }
}

/** Every document the firm has shared with this client, across their
 *  own matters. Internal documents never appear: the query itself
 *  requires clientVisible=true. */
export async function listPortalDocuments(db: Db, actor: Actor): Promise<PortalDocumentRow[]> {
  requireClientActor(actor);
  const ids = await visibleMatterIds(db, actor);
  const docs = await db.document.findMany({
    where: { matterId: { in: ids }, clientVisible: true },
    include: { matter: { select: { reference: true, title: true } } },
    orderBy: { createdAt: "desc" },
  });
  return docs.map((d) => ({
    id: d.id, name: d.name, folder: d.folder, classification: d.classification,
    matterId: d.matterId, matterReference: d.matter.reference, matterTitle: d.matter.title, createdAt: d.createdAt,
  }));
}

/** The client's own invoices — Sent / Paid only. Draft invoices are
 *  internal and never listed. Totals are derived from items. */
export async function listPortalInvoices(db: Db, actor: Actor): Promise<PortalInvoiceRow[]> {
  requireClientActor(actor);
  const ids = await visibleMatterIds(db, actor);
  const invoices = await db.invoice.findMany({
    where: { matterId: { in: ids }, status: { in: ["Sent", "Paid"] } },
    include: {
      items: { select: { amount: true } },
      payments: { select: { amount: true } },
      matter: { select: { reference: true, title: true } },
    },
    orderBy: { issuedAt: "desc" },
  });
  return invoices.map((inv) => {
    const total = inv.items.reduce((a, it) => a + it.amount, 0);
    const paid = inv.payments.reduce((a, p) => a + p.amount, 0);
    return {
      id: inv.id, number: inv.number, matterId: inv.matterId,
      matterReference: inv.matter.reference, matterTitle: inv.matter.title,
      status: inv.status, issuedAt: inv.issuedAt, dueAt: inv.dueAt,
      total, paid, outstanding: total - paid,
    };
  });
}

export interface PortalAppointment {
  kind: "deadline" | "activity";
  id: string;
  title: string;
  at: Date;
  endsAt: Date | null;
  allDay: boolean;
  matterReference: string;
  matterTitle: string;
  status: string;
  critical: boolean;
  category: string | null;
}

/** Upcoming client-facing dates across the client's own matters:
 *  shared deadlines (not completed, applicable) plus court/meeting
 *  activities that are still scheduled. Internal work blocks and
 *  other clients' dates never appear. */
export async function listPortalAppointments(db: Db, actor: Actor): Promise<PortalAppointment[]> {
  requireClientActor(actor);
  const ids = await visibleMatterIds(db, actor);
  const [entries, activities, matters] = await Promise.all([
    db.docketEntry.findMany({
      where: { matterId: { in: ids }, clientVisible: true, status: { not: "completed" } },
      include: { rule: { select: { firmRule: true } }, matter: { select: { reference: true, title: true, classification: true } } },
      orderBy: { dueAt: "asc" },
    }),
    db.calendarActivity.findMany({
      where: {
        matterId: { in: ids }, category: { in: ["court", "meeting"] }, status: "scheduled",
        startsAt: { gte: new Date(new Date().toISOString().slice(0, 10)) },
      },
      include: { matter: { select: { reference: true, title: true } } },
      orderBy: { startsAt: "asc" },
    }),
    db.matter.findMany({ where: { id: { in: ids } }, select: { id: true, classification: true } }),
  ]);
  const classificationByMatter = new Map(matters.map((m) => [m.id, m.classification]));
  const out: PortalAppointment[] = [];
  for (const e of entries) {
    if (!filterApplicableDocketEntries([e], classificationByMatter.get(e.matterId)).length) continue;
    out.push({
      kind: "deadline", id: e.id, title: e.title, at: e.dueAt, endsAt: null, allDay: false,
      matterReference: e.matter.reference, matterTitle: e.matter.title,
      status: e.status, critical: e.critical, category: null,
    });
  }
  for (const a of activities) {
    out.push({
      kind: "activity", id: a.id, title: a.title, at: a.startsAt, endsAt: a.endsAt, allDay: a.allDay,
      matterReference: a.matter?.reference ?? "", matterTitle: a.matter?.title ?? "",
      status: a.status, critical: false, category: a.category,
    });
  }
  out.sort((x, y) => x.at.getTime() - y.at.getTime());
  return out;
}
