// SecurCase Trust — Form 9A electronic transfers server actions (Slice 3).
"use server";

import { revalidatePath } from "next/cache";
import { getActor, toActionState, db, formStr, formOpt, type ActionState } from "@/lib/action-helpers";
import { ValidationError } from "@/lib/access";
import { parseCentsInput } from "@/lib/services/trust-ledger";
import {
  addForm9aSourceDoc, authorizeForm9a, createForm9a, enterForm9a, executeForm9a,
  failForm9aExecution, grantAuthority, recordForm9aConfirmation, rejectForm9a,
  reviewForm9a, revokeAuthority, signForm9a, torontoDateString,
} from "@/lib/services/trust-slice3";

function back() {
  revalidatePath("/app/trust/electronic-transfers");
  revalidatePath("/app/trust");
}
function cents(fd: FormData, name = "amount"): bigint {
  const v = parseCentsInput(formStr(fd, name));
  if (v == null || v <= 0n) {
    throw new ValidationError("Enter an amount like 1250.50 — dollars and cents, greater than zero.", { [name]: "Dollars and cents, e.g. 1250.50." });
  }
  return v;
}
function dateOpt(fd: FormData, name: string): Date | undefined {
  const v = formOpt(fd, name);
  if (!v) return undefined;
  const d = new Date(`${v}T12:00:00.000Z`);
  if (Number.isNaN(d.getTime())) throw new ValidationError("Enter a valid date.", { [name]: "Valid date required." });
  return d;
}
async function run(fn: () => Promise<string>): Promise<ActionState> {
  try {
    const message = await fn();
    back();
    return { ok: true, message };
  } catch (e) {
    return toActionState(e);
  }
}

export async function createForm9aAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return run(async () => {
    const actor = await getActor();
    const matterClient = formStr(fd, "matterClient").split("|");
    const r = await createForm9a(db(), actor, {
      mode: formStr(fd, "mode") === "single_licensee" ? "single_licensee" : "dual",
      method: formStr(fd, "method"),
      amountCents: cents(fd),
      debitAccountId: formStr(fd, "debitAccountId"),
      creditInstitution: formStr(fd, "creditInstitution"),
      creditAccountMasked: formStr(fd, "creditAccountMasked"),
      creditAccountHolder: formStr(fd, "creditAccountHolder"),
      matterId: matterClient[0], clientId: matterClient[1],
      purposeCode: formStr(fd, "purposeCode"),
      purposeDetail: formOpt(fd, "purposeDetail"),
      idempotencyKey: formOpt(fd, "idempotencyKey"),
    });
    return `Form 9A requisition ${r.number} created as a draft. Sign it before entry/authorization.`;
  });
}

export async function signForm9aAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return run(async () => {
    const actor = await getActor();
    const r = await signForm9a(db(), actor, formStr(fd, "requisitionId"), formStr(fd, "signature"));
    return `${r.number} signed (typed attestation, not a qualified e-signature).`;
  });
}

export async function addSourceDocAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return run(async () => {
    const actor = await getActor();
    await addForm9aSourceDoc(db(), actor, {
      requisitionId: formStr(fd, "requisitionId"),
      docType: formStr(fd, "docType"),
      reference: formStr(fd, "reference"),
    });
    return "Typed source document attached (#8 completeness).";
  });
}

export async function enterForm9aAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return run(async () => {
    const actor = await getActor();
    const r = await enterForm9a(db(), actor, formStr(fd, "requisitionId"), formStr(fd, "entryReference"));
    return `${r.number} entered. ${r.mode === "dual" ? "A different licensee must authorize (dual control)." : "A licensee must authorize (single control)."}`;
  });
}

export async function authorizeForm9aAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return run(async () => {
    const actor = await getActor();
    const r = await authorizeForm9a(db(), actor, formStr(fd, "requisitionId"), formStr(fd, "signature"));
    return `${r.number} authorized and funds reserved. Execute at the bank — SecurCase never moves money.`;
  });
}

export async function rejectForm9aAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return run(async () => {
    const actor = await getActor();
    const r = await rejectForm9a(db(), actor, formStr(fd, "requisitionId"), formStr(fd, "reason"));
    return `${r.number} rejected; any reservation was released.`;
  });
}

export async function executeForm9aAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return run(async () => {
    const actor = await getActor();
    const r = await executeForm9a(db(), actor, formStr(fd, "requisitionId"), {
      bankReference: formStr(fd, "bankReference"),
      valueDate: dateOpt(fd, "valueDate"),
      backdateReason: formOpt(fd, "backdateReason"),
      backdateApprovedById: formOpt(fd, "backdateApprovedById"),
    });
    return `${r.number} recorded as executed at the bank. Confirmation review is due by close of the next banking day (${r.reviewDueAt ? torontoDateString(new Date(r.reviewDueAt)) : ""} Toronto).`;
  });
}

export async function failExecutionAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return run(async () => {
    const actor = await getActor();
    const r = await failForm9aExecution(db(), actor, formStr(fd, "requisitionId"), formStr(fd, "evidence"));
    return `${r.number} bank execution failure recorded; reservation released and authorizer/Owner alerted in-app.`;
  });
}

export async function confirmationAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return run(async () => {
    const actor = await getActor();
    const c = await recordForm9aConfirmation(db(), actor, formStr(fd, "requisitionId"), {
      documentReference: formStr(fd, "documentReference"),
      debitAccountMasked: formStr(fd, "debitAccountMasked"),
      destinationInstitution: formStr(fd, "destinationInstitution"),
      destinationAccountMasked: formStr(fd, "destinationAccountMasked"),
      amountCents: cents(fd),
      bankExecutedAt: dateOpt(fd, "bankExecutedAt") ?? new Date(),
    });
    return c.amountMatchesRequisition
      ? "Structured bank confirmation recorded (amount/destination/debit compared to the requisition); next-banking-day review task created. A late upload already past due alerts the authorizer/Owner at once."
      : "Bank confirmation recorded — MISMATCH vs the requisition (amount, destination or debit account). Authorizer alerted; review carefully.";
  });
}

export async function reviewForm9aAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return run(async () => {
    const actor = await getActor();
    const r = await reviewForm9a(db(), actor, formStr(fd, "requisitionId"), {
      comparedToRequisition: fd.get("compared") === "on",
      annotationClient: formStr(fd, "annotationClient"),
      annotationSubject: formStr(fd, "annotationSubject"),
      annotationFileNumber: formStr(fd, "annotationFileNumber"),
      reviewerSignature: formStr(fd, "reviewerSignature"),
    });
    return `${r.number} confirmation reviewed, annotated, signed and dated.`;
  });
}

export async function grantAuthorityAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return run(async () => {
    const actor = await getActor();
    const from = dateOpt(fd, "effectiveFrom") ?? new Date();
    const to = dateOpt(fd, "effectiveTo");
    if (!to) throw new ValidationError("Choose an expiry date (maximum 12 months, firm policy).", { effectiveTo: "Expiry required." });
    await grantAuthority(db(), actor, {
      userId: formStr(fd, "userId"),
      perTransactionCapCents: cents(fd, "perTransactionCap"),
      aggregateCapCents: cents(fd, "aggregateCap"),
      bondingInsurer: formStr(fd, "bondingInsurer"),
      bondingPolicyRef: formStr(fd, "bondingPolicyRef"),
      bondedAmountCents: cents(fd, "bondedAmount"),
      authorityDocumentReference: formStr(fd, "authorityDocumentReference"),
      effectiveFrom: from, effectiveTo: to,
    });
    return "SigningAuthority granted (enter-only; non-licensee authorization stays hard-disabled until Gate G1).";
  });
}

export async function revokeAuthorityAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return run(async () => {
    const actor = await getActor();
    await revokeAuthority(db(), actor, formStr(fd, "authorityId"), formStr(fd, "reason"));
    return "SigningAuthority revoked — further entry under it is hard-blocked.";
  });
}
