// SecurCase client portal — intake / case start (spec §3).
// Pipeline: draft → submitted → in_review → accepted → onboarding →
// engagement → retainer → matter_created, plus declined. The
// client-facing stage is a DERIVED label (pure function, no second
// stored field); the internal stage is never rendered to a client.
//
// Accept requires conflict passed + lawyer role. Engagement is an
// audited acceptance CLICK, not an e-signature. The retainer
// requirement creates a Retainer row with NO trust transaction — the
// Received trust transaction lands only when the client pays through
// the portal (webhook-confirmed, §8.5). Matter creation calls the
// existing createMatter (its conflict gate is the second guard) and
// moves IntakeDocuments onto the matter as client-visible Documents.
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { writeAuditEvent } from "../audit";
import { ValidationError, requireOrgPermission, type Actor, type Db, assertMatterNotQuarantined } from "../access";
import { PermissionDeniedError } from "../permissions";
import { runConflictCheck } from "./clients";
import { createMatter, addParticipant } from "./matters";
import { notifyFirmRoles, notifyIntakeReviewers, notifyUser } from "./notifications";
import { MAX_FILE_BYTES } from "./documents";
import { BASIC_SCREENING_LABEL, ScanQuarantineError, isDownloadBlockedScanStatus, scanFields, screenUpload } from "./scan";
import { holdsBlocking } from "./holds";
import { assertConflictGateForClient } from "./conflict-engine";

export const INTAKE_STAGES = [
  "draft", "submitted", "in_review", "accepted", "declined",
  "onboarding", "engagement", "retainer", "matter_created",
] as const;

/** Client-facing stage label — the ONLY stage text a client ever sees. */
export function clientStageLabel(status: string): string {
  switch (status) {
    case "submitted": return "Received";
    case "in_review": return "Under review";
    case "accepted": return "Accepted";
    case "declined": return "Not accepted";
    case "onboarding": case "engagement": case "retainer": return "Setting up your case";
    case "matter_created": return "Case open";
    case "draft": return "Draft";
    default: return "Received";
  }
}

export function intakeNextStep(status: string, declineReason?: string | null): string {
  switch (status) {
    case "submitted": return "We're checking for conflicts — this usually takes a few days.";
    case "in_review": return "We're checking for conflicts and reading your request.";
    case "accepted": return "Your case was accepted — we're setting it up.";
    case "declined": return declineReason ? `We can't take this case. Reason: ${declineReason}` : "We can't take this case.";
    case "onboarding": case "engagement": case "retainer": return "Your case was accepted — we're setting it up.";
    case "matter_created": return "Your case is open — you can see it in My Cases.";
    case "draft": return "Finish and submit your request when you're ready.";
    default: return "The firm is reviewing your request.";
  }
}

export interface IntakeParty { name: string; role: string }
export interface IntakeKeyDate { label: string; date: string }

/** Serialise stored parties / key dates back to the "name | role" and
 *  "label | date" lines the intake forms accept, so a draft can be
 *  pre-filled for editing (detail page + /app/intake resume). */
export function formatIntakeParties(parties: unknown): string {
  if (!Array.isArray(parties)) return "";
  return parties.map((p) => {
    const row = p as { name?: unknown; role?: unknown };
    const name = typeof row.name === "string" ? row.name : "";
    const role = typeof row.role === "string" ? row.role : "";
    return role ? `${name} | ${role}` : name;
  }).filter(Boolean).join("\n");
}

export function formatIntakeKeyDates(keyDates: unknown): string {
  if (!Array.isArray(keyDates)) return "";
  return keyDates.map((d) => {
    const row = d as { label?: unknown; date?: unknown };
    const label = typeof row.label === "string" ? row.label : "";
    const date = typeof row.date === "string" ? row.date : "";
    return date ? `${label} | ${date}` : label;
  }).filter(Boolean).join("\n");
}

export interface IntakeInput {
  classification?: string;
  title: string;
  description: string;
  parties?: IntakeParty[];
  keyDates?: IntakeKeyDate[];
}

function validateIntake(input: IntakeInput): void {
  const title = input.title.trim();
  if (!title) throw new ValidationError("Give your case a short title.", { title: "Give your case a short title." });
  if (title.length > 120) throw new ValidationError("The title needs to be 120 characters or fewer.", { title: "The title needs to be 120 characters or fewer." });
  if (input.description.trim().length < 20) {
    throw new ValidationError("Tell us a little more about your case — at least 20 characters, so the firm can triage it.", {
      description: "Tell us a little more about your case — at least 20 characters.",
    });
  }
}

async function clientRecordForUser(db: Db, actor: Actor) {
  const client = await db.client.findFirst({
    where: { organizationId: actor.organizationId, userId: actor.userId },
  });
  if (!client) throw new ValidationError("We couldn't find your client record. Contact the firm.");
  return client;
}

export function isLawyerActor(actor: Actor): boolean {
  return actor.roles.some((r) => ["Lawyer", "Firm Owner", "Managing Partner"].includes(r));
}

function requireLawyerActor(actor: Actor): void {
  if (!isLawyerActor(actor)) throw new PermissionDeniedError("intake.approve", "Only a lawyer can do that.");
}

/** Conflict-quarantine freeze for intake writes (QA fix round 3):
 *  pre-matter intake (matterId null) is the documented exemption;
 *  the moment intakeRequest.matterId names a quarantined matter,
 *  EVERY intake write refuses before writing — edit/save/submit/
 *  documents/accept/decline/onboarding/engagement/conflict check/
 *  retainer/matter creation — whatever the intake status says. */
async function assertIntakeNotQuarantined(
  db: Db, actor: Actor, intake: { matterId?: string | null },
): Promise<void> {
  await assertMatterNotQuarantined(db, actor.organizationId, intake.matterId);
}

/** Client: save a draft intake (visible only to its owner).
 *  Pre-matter intake is an intentional conflict-quarantine
 *  exemption (see access.ts): no matter exists yet. Every intake
 *  write is guarded via intakeRequest.matterId once a matter is
 *  linked (assertIntakeNotQuarantined, fix round 3). */
export async function saveIntakeDraft(db: Db, actor: Actor, input: IntakeInput, intakeId?: string) {
  const client = await clientRecordForUser(db, actor);
  const data = {
    classification: input.classification?.trim() || null,
    title: input.title.trim().slice(0, 120),
    description: input.description.trim(),
    parties: (input.parties ?? []) as unknown as object,
    keyDates: (input.keyDates ?? []) as unknown as object,
  };
  if (intakeId) {
    const existing = await db.intakeRequest.findFirst({ where: { id: intakeId, userId: actor.userId, organizationId: actor.organizationId } });
    if (!existing) throw new ValidationError("That request does not exist.");
    await assertIntakeNotQuarantined(db, actor, existing);
    if (existing.status !== "draft") throw new ValidationError("A draft can only be edited before it is submitted.");
    return db.intakeRequest.update({ where: { id: existing.id }, data });
  }
  // No id: resume the client's open draft instead of silently creating
  // a second one (DEFECT 2 — the orphan draft). A client holds at most
  // one draft at a time; a new request starts only once the draft is
  // submitted (or the firm declines it, which is a different status).
  const openDraft = await db.intakeRequest.findFirst({
    where: { userId: actor.userId, organizationId: actor.organizationId, status: "draft" },
    orderBy: { createdAt: "asc" },
  });
  if (openDraft) {
    await assertIntakeNotQuarantined(db, actor, openDraft);
    return db.intakeRequest.update({ where: { id: openDraft.id }, data });
  }
  return db.intakeRequest.create({
    data: { organizationId: actor.organizationId, clientId: client.id, userId: actor.userId, status: "draft", ...data },
  });
}

/** Client: submit an intake (new, or submit a saved draft). */
export async function submitIntake(db: Db, actor: Actor, input: IntakeInput, intakeId?: string) {
  validateIntake(input);
  const client = await clientRecordForUser(db, actor);
  const data = {
    classification: input.classification?.trim() || null,
    title: input.title.trim().slice(0, 120),
    description: input.description.trim(),
    parties: (input.parties ?? []) as unknown as object,
    keyDates: (input.keyDates ?? []) as unknown as object,
    status: "submitted",
    submittedAt: new Date(),
  };
  let intake;
  if (intakeId) {
    const existing = await db.intakeRequest.findFirst({ where: { id: intakeId, userId: actor.userId, organizationId: actor.organizationId } });
    if (!existing) throw new ValidationError("That request does not exist.");
    await assertIntakeNotQuarantined(db, actor, existing);
    if (!["draft", "submitted", "in_review"].includes(existing.status)) {
      throw new ValidationError("This request can no longer be edited — submit a new request instead.");
    }
    intake = await db.intakeRequest.update({ where: { id: existing.id }, data });
  } else {
    // No id: submit the client's open draft instead of silently
    // creating a second intake (DEFECT 2 — /app/intake used to create
    // a new intake every time, orphaning the registration draft).
    // A fresh intake is created only when the client has no draft.
    const openDraft = await db.intakeRequest.findFirst({
      where: { userId: actor.userId, organizationId: actor.organizationId, status: "draft" },
      orderBy: { createdAt: "asc" },
    });
    if (openDraft) {
      await assertIntakeNotQuarantined(db, actor, openDraft);
      intake = await db.intakeRequest.update({ where: { id: openDraft.id }, data });
    } else {
      intake = await db.intakeRequest.create({
        data: { organizationId: actor.organizationId, clientId: client.id, userId: actor.userId, ...data },
      });
    }
  }
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "intake.submit",
    entityType: "IntakeRequest", entityId: intake.id, after: { title: intake.title, status: "submitted" },
  });
  await notifyIntakeReviewers(db, actor.organizationId, {
    actorUserId: actor.userId, type: "intake.submitted",
    title: `New case request: ${intake.title}`, actionRef: `intake:${intake.id}`,
  });
  return intake;
}

/** Client: edit an intake while it is submitted / in_review. */
export async function editIntake(db: Db, actor: Actor, intakeId: string, input: IntakeInput) {
  validateIntake(input);
  const existing = await db.intakeRequest.findFirst({ where: { id: intakeId, userId: actor.userId, organizationId: actor.organizationId } });
  if (!existing) throw new ValidationError("That request does not exist.");
  await assertIntakeNotQuarantined(db, actor, existing);
  if (!["submitted", "in_review"].includes(existing.status)) {
    throw new ValidationError("This request can no longer be edited — submit a new request instead.");
  }
  const updated = await db.intakeRequest.update({
    where: { id: existing.id },
    data: {
      classification: input.classification?.trim() || null,
      title: input.title.trim().slice(0, 120),
      description: input.description.trim(),
      parties: (input.parties ?? []) as unknown as object,
      keyDates: (input.keyDates ?? []) as unknown as object,
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "intake.edit",
    entityType: "IntakeRequest", entityId: updated.id, after: { editedAfterSubmit: true },
  });
  return updated;
}

/** Client: attach a file to an intake (held as IntakeDocument until
 *  acceptance — no matter exists yet, so no Document row is created). */
export async function addIntakeDocument(
  db: Db, actor: Actor, intakeId: string, file: { name: string; mimeType: string; bytes: Buffer },
) {
  const intake = await db.intakeRequest.findFirst({ where: { id: intakeId, userId: actor.userId, organizationId: actor.organizationId } });
  if (!intake) throw new ValidationError("That request does not exist.");
  await assertIntakeNotQuarantined(db, actor, intake);
  if (!["draft", "submitted", "in_review"].includes(intake.status)) {
    throw new ValidationError("Documents can only be added while the request is open.");
  }
  if (file.bytes.length === 0) throw new ValidationError("The file is empty.");
  if (file.bytes.length > MAX_FILE_BYTES) throw new ValidationError("That file is over the 10 MB limit.");
  const hash = createHash("sha256").update(file.bytes).digest("hex");
  // Screen before the firm can open it (Basic screening only — not antivirus).
  const scan = await screenUpload(file.bytes, { name: file.name, mimeType: file.mimeType });
  const doc = await db.intakeDocument.create({
    data: {
      intakeRequestId: intake.id, name: file.name.trim(), mimeType: file.mimeType,
      sizeBytes: file.bytes.length, content: file.bytes as unknown as Uint8Array<ArrayBuffer>, hash,
      ...scanFields(scan),
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "intake.document_upload",
    entityType: "IntakeDocument", entityId: doc.id,
    after: { intakeId: intake.id, name: doc.name, scanStatus: scan.status, scanEngine: scan.engine, scanLabel: BASIC_SCREENING_LABEL, scanFindings: scan.findings },
  });
  return doc;
}

export interface IntakeRow {
  id: string;
  title: string;
  classification: string | null;
  status: string;
  clientStage: string;
  nextStep: string;
  declineReason: string | null;
  submittedAt: Date | null;
  createdAt: Date;
  clientName: string;
  clientEmail: string | null;
  // Firm-only: the conflict result never travels to a client row.
  conflictCheckStatus?: string;
  matterId: string | null;
  retainerAmount: number | null;
}

function toRow(i: {
  id: string; title: string; classification: string | null; status: string;
  declineReason: string | null; submittedAt: Date | null; createdAt: Date;
  matterId: string | null; retainerAmount: number | null;
  client: { name: string; email: string | null; conflictCheckStatus: string };
}, opts?: { hideConflict?: boolean }): IntakeRow {
  return {
    id: i.id, title: i.title, classification: i.classification, status: i.status,
    clientStage: clientStageLabel(i.status), nextStep: intakeNextStep(i.status, i.declineReason),
    declineReason: i.declineReason, submittedAt: i.submittedAt, createdAt: i.createdAt,
    clientName: i.client.name, clientEmail: i.client.email,
    ...(opts?.hideConflict ? {} : { conflictCheckStatus: i.client.conflictCheckStatus }),
    matterId: i.matterId,
    retainerAmount: i.retainerAmount,
  };
}

export async function listMyIntakes(db: Db, actor: Actor): Promise<IntakeRow[]> {
  const rows = await db.intakeRequest.findMany({
    where: { userId: actor.userId, organizationId: actor.organizationId },
    include: { client: { select: { name: true, email: true, conflictCheckStatus: true } } },
    orderBy: { createdAt: "desc" },
  });
  return rows.map((r) => toRow(r, { hideConflict: true }));
}

export async function listFirmIntakes(db: Db, actor: Actor, statusFilter?: string): Promise<IntakeRow[]> {
  requireOrgPermission(actor, "intake", "read");
  // A draft is client-side only — the firm queue never shows it
  // (UAT I3), unless the firm explicitly filters for drafts.
  const rows = await db.intakeRequest.findMany({
    where: { organizationId: actor.organizationId, ...(statusFilter ? { status: statusFilter } : { status: { not: "draft" } }) },
    include: { client: { select: { name: true, email: true, conflictCheckStatus: true } } },
    orderBy: { createdAt: "desc" },
  });
  return rows.map((r) => toRow(r));
}

/** Client-scoped read: own intake only, with the client-facing stage.
 *  A client asking for another client's intake gets null (404).
 *  The client record is NOT included: its conflict status is
 *  firm-internal (G4) and the client already knows their own name. */
export async function getMyIntake(db: Db, actor: Actor, intakeId: string) {
  const row = await db.intakeRequest.findFirst({
    where: { id: intakeId, userId: actor.userId, organizationId: actor.organizationId },
    include: {
      documents: { select: { id: true, name: true, sizeBytes: true, mimeType: true, uploadedAt: true, scanStatus: true, scanDetail: true } },
      matter: { select: { id: true, reference: true, title: true } },
    },
  });
  if (!row) return null;
  return { ...row, clientStage: clientStageLabel(row.status), nextStep: intakeNextStep(row.status, row.declineReason) };
}

/** Client: the client's open draft, if any (oldest first — at most one
 *  draft survives: save/submit without an id resumes it). Full row so
 *  the /app/intake form can pre-fill it. Null when there is no draft. */
export async function getMyDraftIntake(db: Db, actor: Actor) {
  const draft = await db.intakeRequest.findFirst({
    where: { userId: actor.userId, organizationId: actor.organizationId, status: "draft" },
    orderBy: { createdAt: "asc" },
  });
  if (!draft) return null;
  return getMyIntake(db, actor, draft.id);
}

/** Firm-scoped read: full detail (story, parties, conflict result).
 *  Never returns a row from another organisation. */
export async function getFirmIntake(db: Db, actor: Actor, intakeId: string) {
  requireOrgPermission(actor, "intake", "read");
  const row = await db.intakeRequest.findFirst({
    where: { id: intakeId, organizationId: actor.organizationId },
    include: {
      client: true,
      user: { select: { id: true, name: true, email: true, status: true, emailVerifiedAt: true } },
      documents: { select: { id: true, name: true, sizeBytes: true, mimeType: true, uploadedAt: true, scanStatus: true, scanDetail: true } },
      matter: { select: { id: true, reference: true, title: true } },
    },
  });
  if (!row) return null;
  const conflictEvents = await db.auditEvent.findMany({
    where: { organizationId: actor.organizationId, action: "client.conflict_check", entityType: "Client", entityId: row.clientId },
    orderBy: { at: "desc" }, take: 1,
  });
  return { ...row, conflictMatches: (conflictEvents[0]?.after as { matches?: unknown } | null)?.matches ?? null };
}

// ---------- Firm actions ----------

export async function runIntakeConflictCheck(db: Db, actor: Actor, intakeId: string) {
  requireOrgPermission(actor, "clients", "write");
  const intake = await db.intakeRequest.findFirst({ where: { id: intakeId, organizationId: actor.organizationId } });
  if (!intake) throw new ValidationError("That request does not exist in your firm.");
  await assertIntakeNotQuarantined(db, actor, intake);
  const result = await runConflictCheck(db, actor, intake.clientId);
  await db.intakeRequest.update({
    where: { id: intake.id },
    data: { status: intake.status === "submitted" ? "in_review" : intake.status },
  });
  return result;
}

export async function acceptIntake(
  db: Db, actor: Actor, intakeId: string,
  input: { identityVerifiedBy: "in_person" | "phone" | "verified_email"; linkExistingClient?: boolean },
) {
  requireLawyerActor(actor);
  requireOrgPermission(actor, "intake", "approve");
  const intake = await db.intakeRequest.findFirst({
    where: { id: intakeId, organizationId: actor.organizationId },
    include: { client: true, user: true },
  });
  if (!intake) throw new ValidationError("That request does not exist in your firm.");
  await assertIntakeNotQuarantined(db, actor, intake);
  if (intake.client.conflictCheckStatus !== "passed") {
    throw new ValidationError(
      "The conflict check for this client has not passed. Run the conflict check and clear any flag before accepting.",
    );
  }
  // Conflict-engine gate (Preview): unresolved engine case for this
  // client hard-blocks acceptance too — no bypass around clearance.
  await assertConflictGateForClient(db, actor, intake.client.name);
  if (!["submitted", "in_review"].includes(intake.status)) {
    throw new ValidationError("Only a submitted request can be accepted.");
  }
  // Duplicate-email merge (D-R7): if the portal user's email matches
  // an existing firm-created Client, the lawyer chooses Link or
  // Create new. Link attaches the portal user to the existing row.
  let clientId = intake.clientId;
  if (input.linkExistingClient) {
    const existing = await db.client.findFirst({
      where: { organizationId: actor.organizationId, email: intake.user.email, id: { not: intake.clientId } },
    });
    if (existing) {
      await db.client.update({ where: { id: existing.id }, data: { userId: intake.userId } });
      await db.intakeRequest.update({ where: { id: intake.id }, data: { clientId: existing.id } });
      clientId = existing.id;
      await writeAuditEvent(db, {
        organizationId: actor.organizationId, actorId: actor.userId, action: "portal.register.link",
        entityType: "Client", entityId: existing.id, after: { userId: intake.userId, email: intake.user.email },
      });
    }
  } else if (intake.client.source === "self_registered") {
    await writeAuditEvent(db, {
      organizationId: actor.organizationId, actorId: actor.userId, action: "portal.register.new_client",
      entityType: "Client", entityId: intake.clientId, after: { userId: intake.userId },
    });
  }
  const updated = await db.intakeRequest.update({
    where: { id: intake.id },
    data: {
      status: "accepted", decidedById: actor.userId, decidedAt: new Date(),
      identityVerifiedBy: input.identityVerifiedBy, identityVerifiedAt: new Date(),
    },
  });
  if (intake.user.status === "pending") {
    await db.user.update({ where: { id: intake.userId }, data: { status: "active" } });
  }
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "intake.accept",
    entityType: "IntakeRequest", entityId: intake.id,
    after: { identityVerifiedBy: input.identityVerifiedBy, clientId },
  });
  await notifyUser(db, {
    userId: intake.userId, actorUserId: actor.userId, type: "intake.decided",
    title: "Your case request was accepted", actionRef: `intake:${intake.id}`,
  });
  return updated;
}

export async function declineIntake(db: Db, actor: Actor, intakeId: string, reason: string) {
  requireLawyerActor(actor);
  requireOrgPermission(actor, "intake", "approve");
  const clean = reason.trim();
  if (!clean) throw new ValidationError("Tell the client why in plain words — the reason is shown to them.");
  const intake = await db.intakeRequest.findFirst({ where: { id: intakeId, organizationId: actor.organizationId } });
  if (!intake) throw new ValidationError("That request does not exist in your firm.");
  await assertIntakeNotQuarantined(db, actor, intake);
  if (!["submitted", "in_review"].includes(intake.status)) {
    throw new ValidationError("Only a submitted request can be declined.");
  }
  const updated = await db.intakeRequest.update({
    where: { id: intake.id },
    data: { status: "declined", declineReason: clean, decidedById: actor.userId, decidedAt: new Date() },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "intake.decline",
    entityType: "IntakeRequest", entityId: intake.id, after: { reason: clean },
  });
  await notifyUser(db, {
    userId: intake.userId, actorUserId: actor.userId, type: "intake.decided",
    title: "Your case request was not accepted", actionRef: `intake:${intake.id}`,
  });
  return updated;
}

export async function completeOnboardingStep(
  db: Db, actor: Actor, intakeId: string,
  input: { key: string; value: boolean | string; responsibleLawyerId?: string; feeArrangement?: string },
) {
  requireLawyerActor(actor);
  const intake = await db.intakeRequest.findFirst({ where: { id: intakeId, organizationId: actor.organizationId } });
  if (!intake) throw new ValidationError("That request does not exist in your firm.");
  await assertIntakeNotQuarantined(db, actor, intake);
  if (!["accepted", "onboarding", "engagement", "retainer"].includes(intake.status)) {
    throw new ValidationError("Onboarding can only happen on an accepted request.");
  }
  const checklist = { ...(intake.onboardingChecklist as Record<string, unknown>), [input.key]: input.value };
  if (input.responsibleLawyerId) checklist.responsibleLawyerId = input.responsibleLawyerId;
  if (input.feeArrangement) checklist.feeArrangement = input.feeArrangement;
  const updated = await db.intakeRequest.update({
    where: { id: intake.id },
    data: { onboardingChecklist: checklist as unknown as Prisma.InputJsonValue, status: "onboarding" },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "intake.onboarding",
    entityType: "IntakeRequest", entityId: intake.id, after: { key: input.key, value: input.value },
  });
  return updated;
}

/** Firm (lawyer-only): upload the engagement letter for an accepted
 *  intake. There is no matter yet, so the letter is stored as an
 *  IntakeDocument and designated by IntakeRequest.engagementDocumentId
 *  (a plain UUID — no FK — so it may reference the intake document).
 *  The client reads it from their intake page and clicks to accept;
 *  at matter creation it moves onto the matter as a client-visible
 *  Document (classified "Agreement"). Re-upload replaces the
 *  designation; after the client has accepted, the letter is part of
 *  the audited record and can no longer be swapped. */
export async function uploadEngagementLetter(
  db: Db, actor: Actor, intakeId: string, file: { name: string; mimeType: string; bytes: Buffer },
) {
  requireLawyerActor(actor);
  const intake = await db.intakeRequest.findFirst({ where: { id: intakeId, organizationId: actor.organizationId } });
  if (!intake) throw new ValidationError("That request does not exist in your firm.");
  await assertIntakeNotQuarantined(db, actor, intake);
  if (!["accepted", "onboarding"].includes(intake.status)) {
    throw new ValidationError("The engagement letter can only be uploaded while the case is being set up — before the client accepts it.");
  }
  if (file.bytes.length === 0) throw new ValidationError("The file is empty.");
  if (file.bytes.length > MAX_FILE_BYTES) throw new ValidationError("That file is over the 10 MB limit.");
  const hash = createHash("sha256").update(file.bytes).digest("hex");
  const scan = await screenUpload(file.bytes, { name: file.name, mimeType: file.mimeType });
  const doc = await db.intakeDocument.create({
    data: {
      intakeRequestId: intake.id, name: file.name.trim(), mimeType: file.mimeType,
      sizeBytes: file.bytes.length, content: file.bytes as unknown as Uint8Array<ArrayBuffer>, hash,
      ...scanFields(scan),
    },
  });
  // A quarantined letter is NOT designated — the client must never be
  // asked to accept a file screening blocked. Any previous clean
  // designation stands until a Firm Owner releases this one and the
  // firm re-uploads/re-designates.
  const updated = scan.status === "clean"
    ? await db.intakeRequest.update({ where: { id: intake.id }, data: { engagementDocumentId: doc.id } })
    : intake;
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "intake.engagement_letter",
    entityType: "IntakeRequest", entityId: intake.id,
    after: { documentId: doc.id, name: doc.name, designated: scan.status === "clean", scanStatus: scan.status, scanEngine: scan.engine, scanLabel: BASIC_SCREENING_LABEL, scanFindings: scan.findings },
  });
  return { intake: updated, document: doc };
}

/** Download an intake document's bytes. The owning client may read
 *  their own intake's documents (including the engagement letter the
 *  firm shared); a firm user in the same org may read any of the
 *  firm's intakes' documents. Anyone else gets null (404). */
export async function downloadIntakeDocument(db: Db, actor: Actor, documentId: string) {
  const doc = await db.intakeDocument.findFirst({
    where: { id: documentId },
    include: { intakeRequest: { select: { id: true, userId: true, organizationId: true } } },
  });
  if (!doc) return null;
  const isOwner = doc.intakeRequest.userId === actor.userId
    && doc.intakeRequest.organizationId === actor.organizationId;
  if (!isOwner) {
    if (doc.intakeRequest.organizationId !== actor.organizationId) return null;
    // External roles never read another client's intake documents —
    // the firm branch is for firm users only (an External Client holds
    // intake.read for their own intake actions, which must not become
    // a cross-client read).
    if (actor.roles.some((r) => ["External Client", "External Participant"].includes(r))) return null;
    try {
      requireOrgPermission(actor, "intake", "read");
    } catch {
      return null;
    }
  }
  if (isDownloadBlockedScanStatus(doc.scanStatus)) {
    throw new ScanQuarantineError(doc.scanStatus, doc.scanDetail);
  }
  return { intake: doc.intakeRequest, document: doc };
}

/** Client clicks "I accept the engagement" — an audited acceptance
 *  record (document id + version), NOT a cryptographic e-signature.
 *  The letter is the IntakeDocument the firm designated on this
 *  intake (uploaded before any matter exists) — never a Document
 *  from another matter, never an internal document. */
export async function acceptEngagement(db: Db, actor: Actor, intakeId: string, documentId: string) {
  const intake = await db.intakeRequest.findFirst({
    where: { id: intakeId, userId: actor.userId, organizationId: actor.organizationId },
  });
  if (!intake) throw new ValidationError("That request does not exist.");
  await assertIntakeNotQuarantined(db, actor, intake);
  if (!["accepted", "onboarding", "engagement"].includes(intake.status)) {
    throw new ValidationError("The engagement can only be accepted while your case is being set up.");
  }
  const doc = await db.intakeDocument.findFirst({
    where: { id: documentId, intakeRequestId: intake.id },
  });
  // The letter must be the one the firm designated for this intake.
  if (!doc || intake.engagementDocumentId !== doc.id) {
    throw new ValidationError("That engagement letter does not exist.");
  }
  if (isDownloadBlockedScanStatus(doc.scanStatus)) {
    throw new ValidationError(`That engagement letter is quarantined by upload screening (${BASIC_SCREENING_LABEL}) and cannot be accepted until a Firm Owner releases it.`);
  }
  const updated = await db.intakeRequest.update({
    where: { id: intake.id },
    data: { status: "engagement", engagementDocumentId: doc.id },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "intake.engagement_accept",
    entityType: "IntakeRequest", entityId: intake.id,
    after: { documentId: doc.id, version: 1 },
  });
  return updated;
}

/** Set the retainer requirement. Creates the Retainer row but NO
 *  trust transaction — the money lands only when the client pays
 *  through the portal (webhook-confirmed, §8.5). This deliberately
 *  differs from firm-side createRetainer, which deposits in the same
 *  step. */
export async function setRetainerRequirement(db: Db, actor: Actor, intakeId: string, amount: number) {
  requireLawyerActor(actor);
  if (!(amount > 0)) throw new ValidationError("Enter a retainer amount greater than zero.");
  const intake = await db.intakeRequest.findFirst({
    where: { id: intakeId, organizationId: actor.organizationId },
    include: { matter: true },
  });
  if (!intake) throw new ValidationError("That request does not exist in your firm.");
  await assertIntakeNotQuarantined(db, actor, intake);
  // I16 — the retainer step stays locked until the client accepts the
  // engagement; the pipeline order is engagement (E5) before retainer (E6).
  if (!["engagement", "retainer"].includes(intake.status)) {
    throw new ValidationError("Set the retainer only after the client accepts the engagement.");
  }
  if (!intake.matterId) {
    // No matter yet (the usual order: retainer requirement is set
    // before matter creation, E6 before E7). The amount is stored on
    // the intake and the Retainer row is created at matter creation
    // (createMatterFromIntake) — still with NO trust transaction.
    const updated = await db.intakeRequest.update({
      where: { id: intake.id }, data: { status: "retainer", retainerAmount: Math.round(amount) },
    });
    await writeAuditEvent(db, {
      organizationId: actor.organizationId, actorId: actor.userId, action: "intake.retainer_requirement",
      entityType: "IntakeRequest", entityId: intake.id,
      after: { amount: Math.round(amount), trustTransaction: null, retainerPendingMatter: true },
    });
    return { intake: updated, retainer: null };
  }
  const existing = await db.retainer.findFirst({ where: { matterId: intake.matterId } });
  if (existing) throw new ValidationError("This matter already has a retainer.");
  const retainer = await db.retainer.create({
    data: { matterId: intake.matterId, clientId: intake.clientId, amount: Math.round(amount) },
  });
  const updated = await db.intakeRequest.update({
    where: { id: intake.id }, data: { status: "retainer", retainerAmount: Math.round(amount) },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "intake.retainer_requirement",
    entityType: "IntakeRequest", entityId: intake.id,
    after: { retainerId: retainer.id, amount: retainer.amount, trustTransaction: null },
  });
  return { intake: updated, retainer };
}

/** Create the matter from an accepted intake: calls the existing
 *  createMatter (conflict gate enforced there too), adds the client
 *  as a MatterParticipant (seed shape), moves intake documents onto
 *  the matter as client-visible Documents, and flips the stage. */
export async function createMatterFromIntake(db: Db, actor: Actor, intakeId: string) {
  requireLawyerActor(actor);
  const intake = await db.intakeRequest.findFirst({
    where: { id: intakeId, organizationId: actor.organizationId },
    include: { documents: true },
  });
  if (!intake) throw new ValidationError("That request does not exist in your firm.");
  await assertIntakeNotQuarantined(db, actor, intake);
  // E5/E7 — matter creation gates on the engagement acceptance: the
  // journey cannot complete without the client's audited click.
  if (!["engagement", "retainer"].includes(intake.status)) {
    throw new ValidationError("Create the matter only after the client accepts the engagement.");
  }
  if (intake.matterId) throw new ValidationError("The matter for this request already exists.");
  const checklist = intake.onboardingChecklist as Record<string, unknown>;
  const responsibleLawyerId =
    typeof checklist.responsibleLawyerId === "string" ? checklist.responsibleLawyerId : actor.userId;
  const feeArrangement =
    typeof checklist.feeArrangement === "string" ? checklist.feeArrangement : "Hourly";
  const matter = await createMatter(db, actor, {
    clientId: intake.clientId,
    title: intake.title,
    classification: intake.classification ?? undefined,
    responsibleLawyerId,
    stage: "Intake — accepted",
    feeArrangement,
  });
  await addParticipant(db, actor, matter.id, {
    userId: intake.userId, role: "client", permissions: ["matters.read", "documents.read", "financials.read"],
  });
  // Retainer requirement set before matter creation (E6): create the
  // Retainer row now that the matter exists — still NO trust
  // transaction (the money lands only on webhook-confirmed payment).
  if (intake.retainerAmount && intake.retainerAmount > 0) {
    const existingRetainer = await db.retainer.findFirst({ where: { matterId: matter.id } });
    if (!existingRetainer) {
      await db.retainer.create({
        data: { matterId: matter.id, clientId: intake.clientId, amount: Math.round(intake.retainerAmount) },
      });
    }
  }
  // Move intake documents onto the matter (one copy — the
  // IntakeDocument rows are deleted after the move).
  for (const idoc of intake.documents) {
    if (!idoc.content) continue;
    const hash = idoc.hash ?? createHash("sha256").update(Buffer.from(idoc.content)).digest("hex");
    const doc = await db.document.create({
      data: {
        matterId: matter.id, folder: "Client uploads",
        // The engagement letter keeps its meaning on the matter.
        classification: idoc.id === intake.engagementDocumentId ? "Agreement" : "Disclosure",
        name: idoc.name, clientVisible: !isDownloadBlockedScanStatus(idoc.scanStatus), uploadedById: intake.userId,
      },
    });
    const version = await db.documentVersion.create({
      data: {
        documentId: doc.id, version: 1, content: idoc.content,
        sizeBytes: idoc.sizeBytes, mimeType: idoc.mimeType, hash, uploadedById: intake.userId,
        scanStatus: idoc.scanStatus, scanDetail: idoc.scanDetail, scanProvider: idoc.scanProvider, scannedAt: idoc.scannedAt,
      },
    });
    await db.document.update({ where: { id: doc.id }, data: { currentVersionId: version.id } });
    await writeAuditEvent(db, {
      organizationId: actor.organizationId, actorId: actor.userId, action: "document.intake_attached",
      entityType: "Document", entityId: doc.id, after: { matterId: matter.id, name: idoc.name, intakeId: intake.id },
    });
  }
  // Legal hold: if an active hold covers this client/firm, the
  // original intake documents are KEPT (the move copied them); deleting
  // originals under a hold is blocked.
  const blocking = await holdsBlocking(db, actor.organizationId, { clientId: intake.clientId, matterId: matter.id });
  if (blocking.length === 0) {
    await db.intakeDocument.deleteMany({ where: { intakeRequestId: intake.id } });
  } else {
    await writeAuditEvent(db, {
      organizationId: actor.organizationId, actorId: actor.userId, action: "intake.documents_kept_under_hold",
      entityType: "IntakeRequest", entityId: intake.id,
      after: { hold: blocking[0].name, keptIntakeDocuments: intake.documents.length },
    });
  }
  const updated = await db.intakeRequest.update({
    where: { id: intake.id }, data: { status: "matter_created", matterId: matter.id },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "intake.matter_created",
    entityType: "IntakeRequest", entityId: intake.id, after: { matterId: matter.id, reference: matter.reference },
  });
  await notifyUser(db, {
    userId: intake.userId, actorUserId: actor.userId, type: "case.updated",
    title: `Your case is open: ${matter.reference}`, actionRef: `matter:${matter.id}`,
  });
  return { intake: updated, matter };
}
