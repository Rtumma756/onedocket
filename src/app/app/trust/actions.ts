// SecurCase Trust — server actions (By-Law 9 Slice 1).
"use server";

import { revalidatePath } from "next/cache";
import { getActor, toActionState, db, formStr, formOpt, parseMoney, type ActionState } from "@/lib/action-helpers";
import { ValidationError } from "@/lib/access";
import {
  approveTrustWithdrawal, recordTrustReceipt, rejectTrustWithdrawal, requestTrustWithdrawal,
} from "@/lib/services/trust";
import {
  acknowledgeQuarantine, assignQuarantine, attestLegacyAccount, cancelTrustDisbursement,
  closeFinancialAccount, createFinancialAccount, ledgerAvailable, markReceiptDeposited,
  parseCentsInput, postTrustReceipt, requestTrustDisbursement, setLicenseProfile,
  setOrgTrustSettings,
} from "@/lib/services/trust-ledger";

function back() {
  revalidatePath("/app/trust");
  revalidatePath("/app/retainer");
}

function centsField(fd: FormData, name = "amount"): bigint {
  const cents = parseCentsInput(formStr(fd, name));
  if (cents == null || cents <= 0n) {
    throw new ValidationError("Enter an amount like 1250.50 — dollars and cents, greater than zero.", {
      [name]: "Enter dollars and cents, e.g. 1250.50.",
    });
  }
  return cents;
}

function dateField(fd: FormData, name: string): Date | undefined {
  const v = formOpt(fd, name);
  if (!v) return undefined;
  const d = new Date(`${v}T12:00:00.000Z`);
  if (Number.isNaN(d.getTime())) throw new ValidationError("Enter a valid date.", { [name]: "Valid date required." });
  return d;
}

export async function postTrustReceiptAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await postTrustReceipt(db(), actor, {
      financialAccountId: formStr(fd, "financialAccountId"),
      matterId: formStr(fd, "matterId"),
      amountCents: centsField(fd),
      method: formStr(fd, "method"),
      documentNumber: formOpt(fd, "documentNumber"),
      payerName: formStr(fd, "payerName"),
      payerType: formStr(fd, "payerType"),
      purposeCode: formStr(fd, "purposeCode"),
      purposeDetail: formOpt(fd, "purposeDetail"),
      receivedAt: dateField(fd, "receivedAt"),
      depositedAt: dateField(fd, "depositedAt"),
      attestationLegalFunds: fd.get("attestation") === "on",
    });
    back();
    return { ok: true, message: "Trust receipt posted to the ledger — journal and client ledger updated." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function requestTrustDisbursementAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await requestTrustDisbursement(db(), actor, {
      financialAccountId: formStr(fd, "financialAccountId"),
      matterId: formStr(fd, "matterId"),
      amountCents: centsField(fd),
      method: formStr(fd, "method") || "cheque",
      documentNumber: formOpt(fd, "documentNumber"),
      payeeName: formStr(fd, "payeeName"),
      payeeType: formStr(fd, "payeeType"),
      purposeCode: formStr(fd, "purposeCode"),
      purposeDetail: formOpt(fd, "purposeDetail"),
      invoiceId: formOpt(fd, "invoiceId"),
    });
    back();
    return { ok: true, message: "Withdrawal requested and reserved — a second licensee must approve it before money moves." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function createFinancialAccountAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await createFinancialAccount(db(), actor, {
      kind: formStr(fd, "kind"),
      institutionName: formStr(fd, "institutionName"),
      accountDesignation: formStr(fd, "accountDesignation"),
      accountNumberLast4: formOpt(fd, "accountNumberLast4"),
      interestDirection: formOpt(fd, "interestDirection"),
      clientId: formOpt(fd, "clientId"),
    });
    back();
    return { ok: true, message: "Account added to the registry." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function attestLegacyAccountAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await attestLegacyAccount(db(), actor, {
      accountId: formStr(fd, "accountId"),
      institutionName: formStr(fd, "institutionName"),
      accountDesignation: formStr(fd, "accountDesignation"),
      accountNumberLast4: formOpt(fd, "accountNumberLast4"),
    });
    back();
    return { ok: true, message: "Legacy account attested." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function closeFinancialAccountAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await closeFinancialAccount(db(), actor, formStr(fd, "accountId"));
    back();
    return { ok: true, message: "Account closed." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function setLicenseProfileAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await setLicenseProfile(db(), actor, {
      userId: formStr(fd, "userId"),
      isLicensee: fd.get("isLicensee") === "on",
      licenseeType: formStr(fd, "licenseeType") || "lawyer",
      licenceNumber: formOpt(fd, "licenceNumber"),
    });
    back();
    return { ok: true, message: "Licence profile saved." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function setFiscalAnchorAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await setOrgTrustSettings(db(), actor, {
      fiscalYearEndMonth: Number(formStr(fd, "fiscalYearEndMonth")),
      fiscalYearEndDay: Number(formStr(fd, "fiscalYearEndDay")),
    });
    back();
    return { ok: true, message: "Fiscal year-end anchor saved." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function assignQuarantineAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await assignQuarantine(db(), actor, {
      quarantineId: formStr(fd, "quarantineId"),
      matterId: formStr(fd, "matterId"),
      financialAccountId: formStr(fd, "financialAccountId"),
    });
    back();
    return { ok: true, message: "Legacy record assigned and posted to the client ledger." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function acknowledgeQuarantineAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await acknowledgeQuarantine(db(), actor, formStr(fd, "reason"));
    back();
    return { ok: true, message: "Unallocated acknowledgement signed — go-live gate open." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function markDepositedAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await markReceiptDeposited(db(), actor, formStr(fd, "entryId"), dateField(fd, "depositedAt") ?? new Date());
    back();
    return { ok: true, message: "Deposit recorded." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function cancelWithdrawalAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await cancelTrustDisbursement(db(), actor, formStr(fd, "requestId"), formOpt(fd, "reason"));
    back();
    return { ok: true, message: "Withdrawal request cancelled — reservation released." };
  } catch (e) {
    return toActionState(e);
  }
}

// ---------- legacy whole-dollar actions (migration-pending databases) ----------

export async function recordTrustReceiptAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const type = formStr(fd, "type");
    await recordTrustReceipt(db(), actor, {
      matterId: formStr(fd, "matterId"),
      type: type as "Received" | "Replenished",
      amount: parseMoney(fd.get("amount")) ?? 0,
      note: formOpt(fd, "note"),
    });
    back();
    return { ok: true, message: "Trust receipt recorded — the balance is derived from the ledger." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function requestTrustWithdrawalAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await requestTrustWithdrawal(db(), actor, {
      matterId: formStr(fd, "matterId"),
      amount: parseMoney(fd.get("amount")) ?? 0,
      note: formOpt(fd, "note"),
    });
    back();
    return { ok: true, message: "Withdrawal requested — a second person must approve it before any money moves." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function approveTrustWithdrawalAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const requireLicensee = await ledgerAvailable(db());
    await approveTrustWithdrawal(db(), actor, formStr(fd, "requestId"), { requireLicensee });
    back();
    return { ok: true, message: "Withdrawal approved — the trust transaction is recorded in the ledger." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function rejectTrustWithdrawalAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await rejectTrustWithdrawal(db(), actor, formStr(fd, "requestId"));
    back();
    return { ok: true, message: "Withdrawal request declined — no money moved." };
  } catch (e) {
    return toActionState(e);
  }
}
