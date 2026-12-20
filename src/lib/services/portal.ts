// SecurCase Phase 4e — Client portal service.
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
import { trustRowsForMatters } from "./trust-ledger";
import { writeAuditEvent } from "../audit";
import {
  matterAccessFor, matterWriteAccessFor, requireOrgPermission, visibleMattersWhere, type Actor, type Db,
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
  const matter = await db.matter.findUnique({ where: { id: matterId }, select: { organizationId: true } });
  const [retainer, tx] = await Promise.all([
    db.retainer.findFirst({ where: { matterId }, select: { id: true, amount: true, thresholdAlertAt: true } }),
    matter ? trustRowsForMatters(db, matter.organizationId, [matterId]) : Promise.resolve([]),
  ]);
  const s = retainerSummary(tx);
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

// ---------- Client portal — self-registration extension (spec §5–§9) ----------

import { createHash } from "node:crypto";
import { MAX_FILE_BYTES, isInternalClassification, resolveClientVisible } from "./documents";
import { BASIC_SCREENING_LABEL, scanFields, screenUpload } from "./scan";
import { notifyUser } from "./notifications";
import { listMyIntakes, clientStageLabel } from "./intake";
import { listMyRequests, isOverdue } from "./requests";
import { unreadMessageCount } from "./messages";
import { unreadNotificationCount } from "./notifications";

export { clientStageLabel };

/** Is this user pending (registered, not yet accepted)? The waiting
 *  room is the only render for them (§2.6). */
export async function isPendingUser(db: Db, userId: string): Promise<boolean> {
  const u = await db.user.findUnique({ where: { id: userId }, select: { status: true } });
  return u?.status === "pending";
}

/** Waiting-room + dashboard read: the client's intakes with
 *  client-facing stages, unread counts, Next Best Action — one read,
 *  matter-scoped, no firm data for pending users. */
export async function getPortalDashboard(db: Db, actor: Actor) {
  requireClientActor(actor);
  const user = await db.user.findUnique({
    where: { id: actor.userId },
    select: { status: true, emailVerifiedAt: true, name: true, email: true },
  });
  const pending = user?.status === "pending";
  const intakes = await listMyIntakes(db, actor);
  const matters = pending ? [] : await listPortalMatters(db, actor);
  const unreadNotifications = await unreadNotificationCount(db, actor);
  let unreadMessages = 0;
  for (const m of matters) unreadMessages += await unreadMessageCount(db, actor, m.id);
  return {
    pending,
    userName: user?.name ?? "",
    userEmail: user?.email ?? "",
    emailVerified: user?.emailVerifiedAt != null,
    intakes,
    matters,
    unreadNotifications,
    unreadMessages,
  };
}

/** Client upload (§5.2): client actor + matter access, then the
 *  existing upload rules — folder "Client uploads", classification
 *  from the linked request or "Disclosure", clientVisible = true.
 *  Internal classifications are refused outright (G4). The upload
 *  is written directly here (not via uploadDocument) because that
 *  service requires documents.write, which no client role holds —
 *  the same 10 MB limit, immutable versions and sha256 apply. */
export async function uploadClientDocument(
  db: Db, actor: Actor,
  input: { matterId: string; documentId?: string; name: string; classification?: string; requestId?: string; bytes: Buffer; mimeType: string },
) {
  requireClientActor(actor);
  const access = await matterWriteAccessFor(db, actor, input.matterId);
  if (access.matter.status === "closed") throw new Error("This case is closed — uploads are closed too.");
  const classification = input.classification || "Disclosure";
  if (isInternalClassification(classification)) {
    throw new Error(`"${classification}" documents are internal by definition and can never be uploaded by a client.`);
  }
  if (input.bytes.length === 0) throw new Error("The file is empty.");
  if (input.bytes.length > MAX_FILE_BYTES) {
    throw new Error(`That file is ${(input.bytes.length / 1024 / 1024).toFixed(1)} MB — the limit is 10 MB per version.`);
  }
  const name = input.name.trim();
  if (!name) throw new Error("The document needs a name.");
  const scan = await screenUpload(input.bytes, { name: input.name, mimeType: input.mimeType });
  const clientVisible = scan.status === "clean" ? resolveClientVisible(classification, true) : false;
  const hash = createHash("sha256").update(input.bytes).digest("hex");
  let documentId = input.documentId;
  let versionNumber = 1;
  if (documentId) {
    const existing = await db.document.findFirst({ where: { id: documentId, matterId: access.matter.id } });
    if (!existing) throw new Error("That document does not exist on this case.");
    if (!existing.clientVisible) throw new Error("That document is not shared with you.");
    const last = await db.documentVersion.findFirst({ where: { documentId }, orderBy: { version: "desc" } });
    versionNumber = (last?.version ?? 0) + 1;
  } else {
    const created = await db.document.create({
      data: {
        matterId: access.matter.id, folder: "Client uploads", classification,
        name, clientVisible, uploadedById: actor.userId,
      },
    });
    documentId = created.id;
  }
  const version = await db.documentVersion.create({
    data: {
      documentId: documentId as string, version: versionNumber,
      content: input.bytes as unknown as Uint8Array<ArrayBuffer>,
      sizeBytes: input.bytes.length, mimeType: input.mimeType, hash, uploadedById: actor.userId,
      ...scanFields(scan),
    },
  });
  const docRow = await db.document.findUnique({ where: { id: documentId as string }, select: { currentVersionId: true } });
  if (scan.status === "clean" || !docRow?.currentVersionId) {
    await db.document.update({ where: { id: documentId as string }, data: { currentVersionId: version.id } });
  }
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "document.client_upload",
    entityType: "Document", entityId: documentId,
    after: { matterId: access.matter.id, name, version: versionNumber, sizeBytes: input.bytes.length, hash, clientVisible, scanStatus: scan.status, scanEngine: scan.engine, scanLabel: BASIC_SCREENING_LABEL, scanFindings: scan.findings },
  });
  const matterRow = await db.matter.findUnique({ where: { id: access.matter.id }, select: { responsibleLawyerId: true } });
  const lawyerId = matterRow?.responsibleLawyerId ?? null;
  if (lawyerId) {
    await notifyUser(db, {
      userId: lawyerId, actorUserId: actor.userId, matterId: access.matter.id,
      type: "document.uploaded", title: scan.status === "clean" ? `${actor.userId === lawyerId ? "A client" : "Your client"} uploaded: ${name}` : `Client upload quarantined by screening: ${name}`,
      actionRef: `document:${documentId}`,
    });
  }
  return { documentId: documentId as string, version };
}

/** A client download writes portal.document.view (mirrors
 *  portal.matter.view). The "New" badge is derived from these events:
 *  a shared document is New until the client downloads it. */
export async function recordPortalDocumentView(db: Db, actor: Actor, documentId: string): Promise<void> {
  requireClientActor(actor);
  const doc = await db.document.findFirst({ where: { id: documentId }, select: { matterId: true, clientVisible: true } });
  if (!doc || !doc.clientVisible) return;
  try {
    await matterAccessFor(db, actor, doc.matterId);
  } catch {
    return;
  }
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "portal.document.view",
    entityType: "Document", entityId: documentId, after: { portal: true },
  });
}

/** "New" document ids for the client (shared, never downloaded). */
export async function newPortalDocumentIds(db: Db, actor: Actor): Promise<Set<string>> {
  requireClientActor(actor);
  const ids = await visibleMatterIds(db, actor);
  const docs = await db.document.findMany({
    where: { matterId: { in: ids }, clientVisible: true }, select: { id: true },
  });
  const viewed = await db.auditEvent.findMany({
    where: { organizationId: actor.organizationId, actorId: actor.userId, action: "portal.document.view" },
    select: { entityId: true },
  });
  const viewedIds = new Set(viewed.map((v) => v.entityId));
  return new Set(docs.filter((d) => !viewedIds.has(d.id)).map((d) => d.id));
}

/** Next Best Action (§7.1) — derived, never stored. Priority:
 *  (1) oldest overdue request, (2) oldest open request,
 *  (3) unread lawyer message, (4) next shared deadline, else
 *  "No action needed right now…". Never shows internal work. */
export async function nextBestAction(db: Db, actor: Actor, matterId: string): Promise<{ text: string; href: string } | null> {
  requireClientActor(actor);
  const access = await matterAccessFor(db, actor, matterId);
  const requests = await listMyRequests(db, actor);
  const mine = requests.filter((r) => r.matterId === access.matter.id);
  const overdue = mine.filter((r) => r.overdue).sort((a, b) => (a.dueAt?.getTime() ?? 0) - (b.dueAt?.getTime() ?? 0))[0];
  if (overdue) {
    return {
      text: `${overdue.title} — overdue since ${overdue.dueAt ? overdue.dueAt.toISOString().slice(0, 10) : ""}`,
      href: `/app/my-tasks`,
    };
  }
  const open = mine.filter((r) => r.status === "open").sort((a, b) => (a.dueAt?.getTime() ?? Infinity) - (b.dueAt?.getTime() ?? Infinity))[0];
  if (open) {
    return {
      text: `${open.title}${open.dueAt ? ` — due ${open.dueAt.toISOString().slice(0, 10)}` : ""}`,
      href: `/app/my-tasks`,
    };
  }
  const unread = await unreadMessageCount(db, actor, access.matter.id);
  if (unread > 0) {
    return { text: "New message from your lawyer", href: `/app/messages/${access.matter.id}` };
  }
  const detail = await getPortalMatter(db, actor, access.matter.id).catch(() => null);
  const next = detail?.deadlines?.[0];
  if (next) {
    return { text: `${next.title} due ${next.dueAt.toISOString().slice(0, 10)}`, href: `/app/my-cases/${access.matter.id}` };
  }
  return { text: "No action needed right now — your lawyer will update you when there is news.", href: `/app/my-cases/${access.matter.id}` };
}

export interface UpdateFeedEntry {
  kind: "message" | "document" | "request" | "stage" | "invoice";
  text: string;
  at: Date;
  href: string;
}

/** Updates feed (§7.1) — built ONLY from client-safe records
 *  (sent client-audience messages, shared documents, requests,
 *  matter stage, issued invoices) through fixed templates. It never
 *  queries an audit row. */
export async function listUpdatesFeed(db: Db, actor: Actor, matterId: string): Promise<UpdateFeedEntry[]> {
  requireClientActor(actor);
  const access = await matterAccessFor(db, actor, matterId);
  const [messages, documents, requests, invoices, matter] = await Promise.all([
    db.communication.findMany({
      where: { matterId: access.matter.id, channel: "portal message", audience: "client", status: "sent", hiddenAt: null },
      orderBy: { createdAt: "desc" }, take: 20,
    }),
    db.document.findMany({
      where: { matterId: access.matter.id, clientVisible: true },
      orderBy: { createdAt: "desc" }, take: 20,
    }),
    db.clientRequest.findMany({
      where: { matterId: access.matter.id, assigneeId: actor.userId },
      orderBy: { createdAt: "desc" }, take: 20,
    }),
    db.invoice.findMany({
      where: { matterId: access.matter.id, status: { in: ["Sent", "Paid"] } },
      include: { items: { select: { amount: true } } },
      orderBy: { issuedAt: "desc" }, take: 10,
    }),
    db.matter.findUnique({ where: { id: access.matter.id }, select: { stage: true, updatedAt: true } }),
  ]);
  const entries: UpdateFeedEntry[] = [];
  for (const m of messages) {
    entries.push({
      kind: "message",
      text: m.kind === "update" ? `Update from your lawyer: ${m.body.slice(0, 120)}` : "Your lawyer sent a message",
      at: m.createdAt, href: `/app/messages/${access.matter.id}`,
    });
  }
  for (const d of documents) {
    entries.push({ kind: "document", text: `Document shared: ${d.name}`, at: d.createdAt, href: `/app/my-documents` });
  }
  for (const r of requests) {
    entries.push({
      kind: "request",
      text: r.status === "completed" ? `Requirement completed: ${r.title}` : `Your lawyer asked for: ${r.title}`,
      at: r.completedAt ?? r.createdAt, href: `/app/my-tasks`,
    });
  }
  for (const inv of invoices) {
    const total = inv.items.reduce((a, i) => a + i.amount, 0);
    entries.push({
      kind: "invoice",
      text: `Invoice ${inv.number} issued — $${total.toLocaleString()}${inv.dueAt ? ` due ${inv.dueAt.toISOString().slice(0, 10)}` : ""}`,
      at: inv.issuedAt ?? inv.createdAt, href: `/app/billing`,
    });
  }
  if (matter?.stage) {
    entries.push({ kind: "stage", text: `Your case moved to: ${matter.stage}`, at: matter.updatedAt, href: `/app/my-cases/${access.matter.id}` });
  }
  entries.sort((a, b) => b.at.getTime() - a.at.getTime());
  return entries.slice(0, 20);
}

/** Client profile read: own contact details + preferences. */
export async function getClientProfile(db: Db, actor: Actor) {
  requireClientActor(actor);
  const user = await db.user.findUnique({
    where: { id: actor.userId },
    select: { id: true, name: true, email: true, status: true, emailVerifiedAt: true, mfaEnabled: true, notificationPrefs: true },
  });
  const client = await db.client.findFirst({
    where: { userId: actor.userId, organizationId: actor.organizationId },
    select: { id: true, phone: true, type: true },
  });
  return { user, client };
}

/** Client edits their own contact details (name/phone). Email change
 *  triggers re-verification (emailVerifiedAt cleared). */
export async function updateClientProfile(
  db: Db, actor: Actor, input: { name: string; phone?: string; email?: string },
) {
  requireClientActor(actor);
  const name = input.name.trim();
  if (!name) throw new Error("Enter your name.");
  const user = await db.user.findUnique({ where: { id: actor.userId } });
  if (!user) throw new Error("We couldn't find your account.");
  const emailChanged = input.email && input.email.trim().toLowerCase() !== user.email;
  await db.user.update({
    where: { id: actor.userId },
    data: {
      name,
      ...(emailChanged ? { email: input.email!.trim().toLowerCase(), emailVerifiedAt: null } : {}),
    },
  });
  await db.client.updateMany({
    where: { userId: actor.userId, organizationId: actor.organizationId },
    data: { name, phone: input.phone?.trim() || null, ...(emailChanged ? { email: input.email!.trim().toLowerCase() } : {}) },
  });
  return { emailChanged: Boolean(emailChanged) };
}

/** Sign out everywhere: destroys all the user's sessions except the
 *  current one (spec §9.4). */
export async function signOutEverywhere(db: Db, actor: Actor, currentTokenHash: string): Promise<number> {
  requireClientActor(actor);
  const result = await db.session.deleteMany({
    where: { userId: actor.userId, tokenHash: { not: currentTokenHash } },
  });
  return result.count;
}

/** Retainer requirement visible to the client for one matter: the
 *  Retainer row, or the intake's stored requirement before the row
 *  exists (E6: "Retainer required: $2,500" + Pay action). */
export async function clientRetainerRequirement(db: Db, actor: Actor, matterId: string): Promise<number | null> {
  requireClientActor(actor);
  const access = await matterAccessFor(db, actor, matterId);
  const retainer = await db.retainer.findFirst({ where: { matterId: access.matter.id }, select: { amount: true } });
  if (retainer) return retainer.amount;
  const intake = await db.intakeRequest.findFirst({
    where: { matterId: access.matter.id, userId: actor.userId },
    select: { retainerAmount: true },
  });
  return intake?.retainerAmount ?? null;
}
