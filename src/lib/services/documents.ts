// SecurCase Phase 4b — Documents service.
// Storage: file bytes live in Postgres (DocumentVersion.content, bytea)
// — no paid service, bytes persist across redeploys. 10 MB per version.
//
// Gate G4 (data layer, not UI): classifications "Internal note",
// "Draft" and "Privileged strategy" are NEVER client-visible. The flag
// is forced to false at write time, and any later attempt to flip it
// is refused. The client portal (4e) can only ever query
// clientVisible=true rows; this service is the enforcement point.
import { createHash } from "node:crypto";
import { writeAuditEvent } from "../audit";
import { matterAccessFor, matterWriteAccessFor, requireOrgPermission, ValidationError, visibleMattersWhere, type Actor, type Db } from "../access";
import { canSeeDocument, resolveMatterAccess, type MatterAccess } from "../permissions";
import { notifyUser } from "./notifications";
import { emitOutboxEvent } from "./api-platform";
import { BASIC_SCREENING_LABEL, ScanQuarantineError, isDownloadBlockedScanStatus, scanFields, screenUpload } from "./scan";
import { escapeLikePattern } from "../utils";

export { ScanQuarantineError } from "./scan";

export const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB per version
export const DOCUMENT_FOLDERS = ["General", "Pleadings", "Disclosure", "Correspondence", "Evidence", "Internal"] as const;
export const DOCUMENT_CLASSIFICATIONS = [
  "Pleading",
  "Agreement",
  "Disclosure",
  "Correspondence",
  "Evidence",
  "Internal note",
  "Draft",
  "Privileged strategy",
  "Other",
] as const;

/** Classifications that are internal by definition — never client-visible. */
export const INTERNAL_CLASSIFICATIONS = ["Internal note", "Draft", "Privileged strategy"] as const;

export function isInternalClassification(classification: string | null | undefined): boolean {
  return classification != null && (INTERNAL_CLASSIFICATIONS as readonly string[]).includes(classification);
}

/** G4 enforcement: internal classifications can never be client-visible. */
export function resolveClientVisible(classification: string | null | undefined, requested: boolean): boolean {
  if (isInternalClassification(classification)) return false;
  return requested;
}

export interface UploadInput {
  matterId: string;
  documentId?: string; // when set, adds a new version to an existing document
  name: string;
  folder?: string;
  classification?: string;
  clientVisible?: boolean;
  bytes: Buffer;
  mimeType: string;
}

export async function uploadDocument(db: Db, actor: Actor, input: UploadInput) {
  requireOrgPermission(actor, "documents", "write");
  const access = await matterWriteAccessFor(db, actor, input.matterId);
  if (!access.canSeeDocuments) throw new ValidationError("You do not have document access on this matter.");
  if (input.bytes.length === 0) throw new ValidationError("The file is empty.", { file: "The file is empty." });
  if (input.bytes.length > MAX_FILE_BYTES) {
    throw new ValidationError(
      `That file is ${(input.bytes.length / 1024 / 1024).toFixed(1)} MB — the limit is 10 MB per version. Split the file or store very large bundles outside SecurCase.`,
      { file: "File is over the 10 MB limit." },
    );
  }
  const name = input.name.trim();
  if (!name) throw new ValidationError("The document needs a name.", { name: "The document needs a name." });
  const classification = input.classification || null;
  // Phase 1 Slice C (5): screen BEFORE the version becomes visible.
  // Basic screening only — not antivirus (see scan.ts). A quarantined
  // version is stored for Firm Owner review but is never client-visible
  // and its download is blocked until released.
  const scan = await screenUpload(input.bytes, { name: input.name, mimeType: input.mimeType });
  const clientVisible = scan.status === "clean"
    ? resolveClientVisible(classification, input.clientVisible ?? false)
    : false;
  const hash = createHash("sha256").update(input.bytes).digest("hex");

  let documentId = input.documentId;
  let versionNumber = 1;
  if (documentId) {
    const existing = await db.document.findFirst({ where: { id: documentId, matterId: access.matter.id } });
    if (!existing) throw new ValidationError("That document does not exist on this matter.");
    const last = await db.documentVersion.findFirst({ where: { documentId }, orderBy: { version: "desc" } });
    versionNumber = (last?.version ?? 0) + 1;
  } else {
    const created = await db.document.create({
      data: {
        matterId: access.matter.id,
        folder: input.folder || "General",
        classification,
        name,
        clientVisible,
        uploadedById: actor.userId,
      },
    });
    documentId = created.id;
  }
  const version = await db.documentVersion.create({
    data: {
      documentId: documentId as string,
      version: versionNumber,
      content: input.bytes as unknown as Uint8Array<ArrayBuffer>,
      sizeBytes: input.bytes.length,
      mimeType: input.mimeType,
      hash,
      uploadedById: actor.userId,
      // Screened above, before visibility. Pre-existing rows remain
      // 'legacy_unscanned' (labelled, download allowed).
      ...scanFields(scan),
    },
  });
  // A quarantined new version does not displace a clean current version.
  const docRow = await db.document.findUnique({ where: { id: documentId as string }, select: { currentVersionId: true } });
  if (scan.status === "clean" || !docRow?.currentVersionId) {
    await db.document.update({ where: { id: documentId as string }, data: { currentVersionId: version.id } });
  }
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "document.upload", entityType: "Document", entityId: documentId,
    after: { matterId: access.matter.id, name, version: versionNumber, sizeBytes: input.bytes.length, hash, clientVisible, scanStatus: scan.status, scanEngine: scan.engine, scanLabel: BASIC_SCREENING_LABEL, scanFindings: scan.findings },
  });
  // Phase 1 Slice A: webhook outbox event. Privilege-safe: ids and
  // version only; the document name is included only for non-internal
  // classifications, and content/classification never leave the firm.
  try {
    await emitOutboxEvent(db, {
      organizationId: actor.organizationId, type: "document.uploaded",
      entityType: "Document", entityId: documentId as string,
      data: {
        documentId: documentId as string, matterId: access.matter.id,
        version: versionNumber,
        ...(isInternalClassification(classification) ? {} : { name }),
      },
    });
  } catch (e) {
    console.error("[documents] outbox emit failed for document.uploaded", documentId, e);
  }
  return { documentId: documentId as string, version };
}

export async function setDocumentClientVisible(db: Db, actor: Actor, documentId: string, clientVisible: boolean) {
  requireOrgPermission(actor, "documents", "write");
  const doc = await db.document.findFirst({
    where: { id: documentId, matter: { organizationId: actor.organizationId } },
    include: { matter: true },
  });
  if (!doc) throw new ValidationError("That document does not exist in your firm.");
  const access = await matterWriteAccessFor(db, actor, doc.matterId);
  if (!access.canSeeDocuments) throw new ValidationError("You do not have document access on this matter.");
  // A quarantined current version can never be shared with the client.
  if (clientVisible && doc.currentVersionId) {
    const current = await db.documentVersion.findFirst({ where: { id: doc.currentVersionId }, select: { scanStatus: true } });
    if (current && isDownloadBlockedScanStatus(current.scanStatus)) {
      throw new ValidationError(`This document is quarantined by upload screening (${BASIC_SCREENING_LABEL}) and cannot be shared until a Firm Owner releases it.`);
    }
  }
  // G4: an internal document can never be made client-visible.
  if (clientVisible && isInternalClassification(doc.classification)) {
    throw new ValidationError(`"${doc.classification}" documents are internal by definition and can never be shared with the client.`);
  }
  const updated = await db.document.update({ where: { id: doc.id }, data: { clientVisible } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "document.share", entityType: "Document", entityId: doc.id,
    before: { clientVisible: doc.clientVisible }, after: { clientVisible },
  });
  // Client portal (§5.1): sharing a document notifies the client.
  if (clientVisible) {
    const participant = await db.matterParticipant.findFirst({
      where: { matterId: doc.matterId, role: "client" }, select: { userId: true },
    });
    if (participant?.userId) {
      await notifyUser(db, {
        userId: participant.userId, actorUserId: actor.userId, matterId: doc.matterId,
        type: "document.shared", title: `New document: ${doc.name}`, actionRef: `document:${doc.id}`,
      });
    }
  }
  return updated;
}

export async function updateDocumentClassification(db: Db, actor: Actor, documentId: string, classification: string) {
  requireOrgPermission(actor, "documents", "write");
  const doc = await db.document.findFirst({
    where: { id: documentId, matter: { organizationId: actor.organizationId } },
  });
  if (!doc) throw new ValidationError("That document does not exist in your firm.");
  await matterWriteAccessFor(db, actor, doc.matterId);
  // Reclassifying to an internal class also clears client visibility (G4).
  const clientVisible = resolveClientVisible(classification, doc.clientVisible);
  const updated = await db.document.update({ where: { id: doc.id }, data: { classification, clientVisible } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "document.classify", entityType: "Document", entityId: doc.id,
    before: { classification: doc.classification, clientVisible: doc.clientVisible },
    after: { classification, clientVisible },
  });
  return updated;
}

/** Download a version's bytes — permission-checked here, not by the route.
 *  Returns null when the actor may not see the document (G4: a client
 *  role only ever receives clientVisible rows). */
export async function downloadDocumentVersion(
  db: Db, actor: Actor, documentId: string, version?: number,
): Promise<{ document: { id: string; name: string }; version: { version: number; content: Buffer; mimeType: string | null; sizeBytes: number | null; scanStatus: string; scanLabel: string } } | null> {
  requireOrgPermission(actor, "documents", "read");
  const doc = await db.document.findFirst({
    where: { id: documentId, matter: { organizationId: actor.organizationId } },
    include: { matter: true },
  });
  if (!doc) return null;
  let access;
  try {
    access = await matterAccessFor(db, actor, doc.matterId);
  } catch {
    // Not assigned to the matter (or outside the firm): the document
    // is invisible, not an error — the caller gets a 404.
    return null;
  }
  const visible = canSeeDocument(actor.roles, { clientVisible: doc.clientVisible, classification: doc.classification }, access);
  if (!visible) return null;
  const row = version
    ? await db.documentVersion.findFirst({ where: { documentId: doc.id, version } })
    : await db.documentVersion.findFirst({ where: { id: doc.currentVersionId ?? undefined } });
  if (!row || row.content == null) return null;
  // Quarantined/error/pending versions are download-blocked for
  // everyone (403 with the honest reason); the Firm Owner reviews and
  // releases from the quarantine queue. Legacy unscanned rows stay
  // downloadable, labelled — existing files are not broken.
  if (isDownloadBlockedScanStatus(row.scanStatus)) {
    throw new ScanQuarantineError(row.scanStatus, row.scanDetail);
  }
  return {
    document: { id: doc.id, name: doc.name },
    version: { version: row.version, content: Buffer.from(row.content), mimeType: row.mimeType, sizeBytes: row.sizeBytes, scanStatus: row.scanStatus, scanLabel: BASIC_SCREENING_LABEL },
  };
}

export async function addEvidenceRecord(
  db: Db, actor: Actor,
  input: { matterId: string; documentId?: string; exhibitRef: string; indexedTerms: string[] },
) {
  requireOrgPermission(actor, "documents", "write");
  const access = await matterWriteAccessFor(db, actor, input.matterId);
  if (!access.canSeeDocuments) throw new ValidationError("You do not have document access on this matter.");
  const exhibitRef = input.exhibitRef.trim();
  if (!exhibitRef) throw new ValidationError("Enter an exhibit reference (e.g. Exhibit A).", { exhibitRef: "Enter an exhibit reference." });
  if (input.documentId) {
    const doc = await db.document.findFirst({ where: { id: input.documentId, matterId: access.matter.id } });
    if (!doc) throw new ValidationError("That document does not exist on this matter.");
  }
  const record = await db.evidenceRecord.create({
    data: {
      matterId: access.matter.id,
      documentId: input.documentId || null,
      exhibitRef,
      indexedTerms: input.indexedTerms.map((t) => t.trim()).filter(Boolean),
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "evidence.create", entityType: "EvidenceRecord", entityId: record.id,
    after: { matterId: access.matter.id, exhibitRef, documentId: input.documentId ?? null },
  });
  return record;
}


// ---------- Permission-filtered document listing (Phase 1 Slice B) ----------
// The documents list page previously queried by visibleMattersWhere
// alone, so a matter participant WITHOUT documents.read still saw
// document names/classifications (metadata leak), and an external
// user could see non-client-visible metadata. Listing now applies
// canSeeDocument per document, exactly like download does, plus the
// G4 hard rule: internal classifications are never visible to an
// external role even if clientVisible was somehow set.

export const EXTERNAL_ROLES = ["External Client", "External Participant"] as const;

export function isExternalActor(actor: Actor): boolean {
  return actor.roles.some((r) => (EXTERNAL_ROLES as readonly string[]).includes(r));
}

/** Matter access for the actor across a set of matters, in one query. */
export async function matterAccessMap(
  db: Db,
  actor: Actor,
  matters: { id: string; responsibleLawyerId: string | null }[],
): Promise<Map<string, MatterAccess>> {
  const ids = [...new Set(matters.map((m) => m.id))];
  const participants = ids.length
    ? await db.matterParticipant.findMany({
        where: { matterId: { in: ids }, userId: actor.userId },
        select: { matterId: true, permissions: true },
      })
    : [];
  const permsByMatter = new Map(
    participants.map((p) => [p.matterId, Array.isArray(p.permissions) ? (p.permissions as string[]) : []]),
  );
  const out = new Map<string, MatterAccess>();
  for (const m of matters) {
    out.set(m.id, resolveMatterAccess({
      roles: actor.roles,
      isResponsibleLawyer: m.responsibleLawyerId === actor.userId,
      isParticipant: permsByMatter.has(m.id),
      participantPermissions: permsByMatter.get(m.id) ?? [],
    }));
  }
  return out;
}

/** The one document-visibility predicate for lists and search. */
export function actorCanSeeDocument(
  actor: Actor,
  doc: { clientVisible: boolean; classification?: string | null },
  access: MatterAccess,
): boolean {
  // G4 hard rule, independent of the clientVisible flag.
  if (isExternalActor(actor) && isInternalClassification(doc.classification)) return false;
  return canSeeDocument(actor.roles, doc, access);
}

export interface ListDocumentsFilters {
  q?: string;
  matterId?: string;
  folder?: string;
}

export async function listDocuments(db: Db, actor: Actor, filters: ListDocumentsFilters = {}) {
  const where: Record<string, unknown> = { matter: visibleMattersWhere(actor) };
  if (filters.matterId) where.matterId = filters.matterId;
  if (filters.folder && filters.folder !== "all") where.folder = filters.folder;
  const q = filters.q?.trim() ? escapeLikePattern(filters.q.trim()) : undefined;
  if (q) {
    where.OR = [
      { name: { contains: q, mode: "insensitive" as const } },
      { classification: { contains: q, mode: "insensitive" as const } },
      { evidenceRecords: { some: { exhibitRef: { contains: q, mode: "insensitive" as const } } } },
    ];
  }
  const docs = await db.document.findMany({
    where,
    include: {
      matter: { select: { id: true, reference: true, title: true, responsibleLawyerId: true } },
      versions: { orderBy: { version: "desc" }, take: 1 },
      _count: { select: { versions: true, evidenceRecords: true } },
    },
    orderBy: { updatedAt: "desc" },
  });
  const access = await matterAccessMap(db, actor, docs.map((d) => d.matter));
  return docs.filter((d) => {
    const a = access.get(d.matterId);
    return a != null && actorCanSeeDocument(actor, d, a);
  });
}
