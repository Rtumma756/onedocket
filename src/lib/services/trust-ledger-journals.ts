// Split from trust-ledger.ts for deploy-upload size limits (the Vercel
// connector passes file contents as a CLI argument). Behaviour unchanged;
// trust-ledger.ts re-exports everything here so imports stay stable.
import type { Prisma } from "@prisma/client";
import { writeAuditEvent } from "../audit";
import {
  matterWriteAccessFor, requireOrgPermission, ValidationError, visibleMattersWhere,
  type Actor, type Db,
} from "../access";
import { canApproveTrustWithdrawal, hasPermission, PermissionDeniedError } from "../permissions";
import {
  EXTERNAL_ROLES, LEDGER_MIGRATION_PENDING_LABEL, addBusinessDays, assertAvailable,
  centsToDollars, derivedBalanceCents, expireStaleReservations, fmtCents, inTx,
  ledgerAvailable, lockScopes, requireFirmTrustRead, requireLicensee,
  resolveTrustAccount, signedCents, sumActiveReservations
} from "./trust-ledger";

// ---------- journals (#1, #2) + client ledger (#3) ----------

export interface JournalRow {
  id: string;
  valueDate: Date;
  createdAt: Date;
  direction: string;
  entryKind: string;
  method: string;
  documentNumber: string | null;
  counterpartyName: string;
  counterpartyType: string;
  purposeCode: string;
  purposeDetail: string | null;
  clientId: string | null;
  clientName: string | null;
  matterId: string | null;
  matterTitle: string | null;
  matterReference: string | null;
  financialAccountId: string;
  accountDesignation: string;
  amountCents: bigint;
  runningBalanceCents: bigint;
  legacyIncomplete: boolean;
  accountLevel: boolean;
  depositedAt: Date | null;
  undepositedOverdue: boolean;
  reversalOfId: string | null;
  postedByName: string | null;
}

export async function visibleMatterIdSet(db: Db, actor: Actor): Promise<Set<string>> {
  const matters = await db.matter.findMany({
    where: visibleMattersWhere(actor), select: { id: true },
  });
  return new Set(matters.map((m) => m.id));
}

export function isFirmWide(actor: Actor): boolean {
  return actor.roles.includes("Firm Owner") || actor.roles.includes("Managing Partner");
}

async function toJournalRows(
  db: Db, actor: Actor,
  entries: Awaited<ReturnType<typeof fetchEntries>>,
): Promise<JournalRow[]> {
  const deposited = new Map<string, Date>();
  if (entries.length) {
    const events = await db.trustEntryLifecycleEvent.findMany({
      where: { entryId: { in: entries.map((e) => e.id) }, eventType: "deposited" },
      select: { entryId: true, at: true },
    });
    for (const ev of events) deposited.set(ev.entryId, ev.at);
  }
  let running = 0n;
  return entries.map((e) => {
    running += signedCents(e);
    const depositedAt = deposited.get(e.id) ?? null;
    const undepositedOverdue = e.direction === "receipt" && !depositedAt && e.receivedAt != null &&
      addBusinessDays(e.receivedAt, 1).getTime() < Date.now() && !e.legacyIncomplete;
    void actor;
    return {
      id: e.id, valueDate: e.valueDate, createdAt: e.createdAt,
      direction: e.direction, entryKind: e.entryKind, method: e.method,
      documentNumber: e.documentNumber, counterpartyName: e.counterpartyName,
      counterpartyType: e.counterpartyType, purposeCode: e.purposeCode,
      purposeDetail: e.purposeDetail, clientId: e.clientId,
      clientName: e.client?.name ?? (e.accountLevel ? "Law Foundation of Ontario (mixed trust interest)" : null),
      matterId: e.matterId, matterTitle: e.matter?.title ?? null,
      matterReference: e.matter?.reference ?? null,
      financialAccountId: e.financialAccountId,
      accountDesignation: e.financialAccount.accountDesignation,
      amountCents: e.amountCents, runningBalanceCents: running,
      legacyIncomplete: e.legacyIncomplete, accountLevel: e.accountLevel,
      depositedAt, undepositedOverdue, reversalOfId: e.reversalOfId,
      postedByName: e.postedBy?.name ?? null,
    };
  });
}

async function fetchEntries(db: Db, where: Prisma.TrustLedgerEntryWhereInput) {
  return db.trustLedgerEntry.findMany({
    where,
    include: {
      client: { select: { name: true } },
      matter: { select: { title: true, reference: true } },
      financialAccount: { select: { accountDesignation: true } },
      postedBy: { select: { name: true } },
    },
    orderBy: [{ valueDate: "asc" }, { createdAt: "asc" }],
  });
}

/** Book of original entry for one direction, chronological with a
 *  running balance. Matter-scoped viewers see only their matters and
 *  the running balance is over those rows (labelled in the UI);
 *  Firm Owner / Managing Partner see the firm-wide journal.
 *  Account-level rows (Law Foundation interest) are firm records:
 *  visible to trust.read firm roles, never to external clients. */
export async function listJournal(
  db: Db, actor: Actor,
  input: { direction: "receipt" | "disbursement"; financialAccountId?: string },
): Promise<JournalRow[]> {
  requireFirmTrustRead(actor);
  if (!(await ledgerAvailable(db))) return [];
  await expireStaleReservations(db, actor.organizationId);
  const visible = await visibleMatterIdSet(db, actor);
  const entries = await fetchEntries(db, {
    organizationId: actor.organizationId, direction: input.direction,
    ...(input.financialAccountId ? { financialAccountId: input.financialAccountId } : {}),
  });
  const scoped = isFirmWide(actor)
    ? entries
    : entries.filter((e) => e.accountLevel || (e.matterId != null && visible.has(e.matterId)));
  return toJournalRows(db, actor, scoped);
}

export interface ClientLedger {
  clientId: string;
  clientName: string;
  rows: JournalRow[];
  balanceCents: bigint;
  reservedCents: bigint;
  availableCents: bigint;
  perMatter: { matterId: string; title: string; reference: string; balanceCents: bigint }[];
}

/** Per-client trust ledger across matters/accounts with running
 *  unexpended balance (#3). External clients may read only their own
 *  ledger (G4); firm viewers only matters they can see. */
export async function listClientLedger(db: Db, actor: Actor, clientId: string): Promise<ClientLedger> {
  requireOrgPermission(actor, "trust", "read");
  if (!(await ledgerAvailable(db))) throw new ValidationError(LEDGER_MIGRATION_PENDING_LABEL);
  const client = await db.client.findFirst({
    where: { id: clientId, organizationId: actor.organizationId },
    select: { id: true, name: true, userId: true },
  });
  if (!client) throw new ValidationError("That client is not in your firm.");
  if (actor.roles.some((r) => EXTERNAL_ROLES.includes(r)) && client.userId !== actor.userId) {
    throw new PermissionDeniedError("trust.read", "Clients see only their own trust ledger.");
  }
  const visible = await visibleMatterIdSet(db, actor);
  const matters = await db.matter.findMany({
    where: { organizationId: actor.organizationId, clientId },
    select: { id: true, title: true, reference: true },
  });
  const visibleMatters = isFirmWide(actor) || client.userId === actor.userId
    ? matters
    : matters.filter((m) => visible.has(m.id));
  if (!isFirmWide(actor) && client.userId !== actor.userId && visibleMatters.length === 0) {
    throw new PermissionDeniedError("trust.read", "You are not assigned to any matter for this client.");
  }
  const matterIds = new Set(visibleMatters.map((m) => m.id));
  const entries = await fetchEntries(db, { organizationId: actor.organizationId, clientId });
  const scoped = entries.filter((e) => e.matterId != null && matterIds.has(e.matterId));
  const rows = await toJournalRows(db, actor, scoped);
  const balanceCents = derivedBalanceCents(scoped);
  const reservedCents = await sumActiveReservations(db, actor.organizationId, { clientId });
  return {
    clientId: client.id, clientName: client.name, rows, balanceCents,
    reservedCents, availableCents: balanceCents - reservedCents,
    perMatter: visibleMatters.map((m) => ({
      matterId: m.id, title: m.title, reference: m.reference,
      balanceCents: derivedBalanceCents(scoped.filter((e) => e.matterId === m.id)),
    })),
  };
}

export interface PendingDisbursementRow {
  requestId: string;
  matterId: string;
  matterTitle: string;
  matterReference: string;
  clientName: string;
  accountDesignation: string;
  amountCents: bigint;
  method: string;
  payeeName: string;
  purposeCode: string;
  purposeDetail: string | null;
  requestedById: string;
  requestedByName: string | null;
  requestedAt: Date;
  expiresAt: Date;
  legacyIncomplete: boolean;
}

export async function listPendingDisbursements(db: Db, actor: Actor): Promise<PendingDisbursementRow[]> {
  requireFirmTrustRead(actor);
  if (!(await ledgerAvailable(db))) return [];
  await expireStaleReservations(db, actor.organizationId);
  const visible = await visibleMatterIdSet(db, actor);
  const requests = await db.trustWithdrawalRequest.findMany({
    where: { organizationId: actor.organizationId, status: "pending" },
    include: {
      matter: { select: { title: true, reference: true } },
      client: { select: { name: true } },
      financialAccount: { select: { accountDesignation: true } },
      requestedBy: { select: { name: true } },
    },
    orderBy: { createdAt: "desc" },
  });
  return requests
    .filter((r) => isFirmWide(actor) || visible.has(r.matterId))
    .map((r) => ({
      requestId: r.id, matterId: r.matterId, matterTitle: r.matter.title,
      matterReference: r.matter.reference, clientName: r.client.name,
      accountDesignation: r.financialAccount.accountDesignation,
      amountCents: r.amountCents, method: r.method, payeeName: r.payeeName,
      purposeCode: r.purposeCode, purposeDetail: r.purposeDetail,
      requestedById: r.requestedById, requestedByName: r.requestedBy?.name ?? null,
      requestedAt: r.createdAt, expiresAt: r.expiresAt, legacyIncomplete: r.legacyIncomplete,
    }));
}

// ---------- quarantine single gate (P0-5) ----------

export interface QuarantineGate {
  open: boolean;
  quarantinedCount: number;
  quarantinedCents: bigint;
  acknowledged: boolean;
  label: string;
}

export async function quarantineGate(db: Db, organizationId: string): Promise<QuarantineGate> {
  if (!(await ledgerAvailable(db))) {
    return { open: false, quarantinedCount: 0, quarantinedCents: 0n, acknowledged: false, label: LEDGER_MIGRATION_PENDING_LABEL };
  }
  const rows = await db.trustMigrationQuarantine.findMany({
    where: { organizationId, status: "quarantined" },
    select: { amountCents: true, direction: true },
  });
  const cents = rows.reduce((s, r) => s + (r.direction === "receipt" ? r.amountCents : -r.amountCents), 0n);
  if (rows.length === 0) {
    return { open: true, quarantinedCount: 0, quarantinedCents: 0n, acknowledged: false, label: "No quarantined legacy records — go-live gate open." };
  }
  const ack = await db.trustQuarantineAcknowledgement.findFirst({
    where: { organizationId }, orderBy: { createdAt: "desc" },
  });
  const acknowledged = ack != null && ack.quarantinedCount >= rows.length;
  return {
    open: acknowledged, quarantinedCount: rows.length, quarantinedCents: cents, acknowledged,
    label: acknowledged
      ? `${rows.length} quarantined legacy record(s) covered by a signed unallocated acknowledgement — go-live gate open.`
      : `${rows.length} legacy record(s) (${fmtCents(cents)} net) could not be tied to a client/matter. Assign them, or the Firm Owner (as licensee) signs an unallocated acknowledgement — one gate, no other path.`,
  };
}

export async function listQuarantine(db: Db, actor: Actor) {
  requireFirmTrustRead(actor);
  if (!(await ledgerAvailable(db))) return [];
  return db.trustMigrationQuarantine.findMany({
    where: { organizationId: actor.organizationId, status: "quarantined" },
    include: { legacyTrustTransaction: { select: { type: true, amount: true, note: true, at: true } } },
    orderBy: { createdAt: "asc" },
  });
}

export async function assignQuarantine(
  db: Db, actor: Actor,
  input: { quarantineId: string; matterId: string; financialAccountId: string },
) {
  requireOrgPermission(actor, "trust", "write");
  const access = await matterWriteAccessFor(db, actor, input.matterId);
  return inTx(db, async (tx) => {
    const row = await tx.trustMigrationQuarantine.findFirst({
      where: { id: input.quarantineId, organizationId: actor.organizationId, status: "quarantined" },
      include: { legacyTrustTransaction: true },
    });
    if (!row) throw new ValidationError("That quarantined record does not exist in your firm.");
    const account = await resolveTrustAccount(tx, actor, input.financialAccountId);
    await lockScopes(tx, actor.organizationId, { accountId: account.id, clientId: access.matter.clientId });
    if (row.direction === "disbursement") {
      await assertAvailable(tx, actor.organizationId, {
        accountId: account.id, clientId: access.matter.clientId,
        matterId: access.matter.id, amountCents: row.amountCents,
      });
    }
    const entry = await tx.trustLedgerEntry.create({
      data: {
        organizationId: actor.organizationId, financialAccountId: account.id,
        clientId: access.matter.clientId, matterId: access.matter.id,
        direction: row.direction, entryKind: row.direction,
        amountCents: row.amountCents, method: "legacy_unknown",
        counterpartyName: "Legacy — not captured", counterpartyType: "other",
        purposeCode: "legacy_unknown", purposeDetail: row.legacyTrustTransaction.note,
        receivedAt: row.direction === "receipt" ? row.legacyTrustTransaction.at : null,
        valueDate: row.legacyTrustTransaction.at,
        legacyTrustTransactionId: row.legacyTrustTransactionId,
        legacyIncomplete: true, postedById: actor.userId,
      },
    });
    await tx.trustMigrationQuarantine.update({
      where: { id: row.id },
      data: {
        status: "assigned", assignedClientId: access.matter.clientId,
        assignedMatterId: access.matter.id, assignedFinancialAccountId: account.id,
        assignedById: actor.userId, assignedAt: new Date(), postedEntryId: entry.id,
      },
    });
    await writeAuditEvent(tx, {
      organizationId: actor.organizationId, actorId: actor.userId,
      action: "trust.quarantine.assigned", entityType: "TrustMigrationQuarantine", entityId: row.id,
      after: { matterId: access.matter.id, amountCents: row.amountCents.toString(), entryId: entry.id },
    });
    return entry;
  });
}

export async function acknowledgeQuarantine(db: Db, actor: Actor, reason: string) {
  if (!actor.roles.includes("Firm Owner")) {
    throw new PermissionDeniedError("trust.admin", "Only the Firm Owner signs the unallocated acknowledgement.");
  }
  await requireLicensee(db, actor, "trust.quarantine.acknowledge");
  if (!reason?.trim()) throw new ValidationError("Enter the reason for leaving these records unallocated.");
  const rows = await db.trustMigrationQuarantine.findMany({
    where: { organizationId: actor.organizationId, status: "quarantined" },
    select: { amountCents: true, direction: true },
  });
  if (rows.length === 0) throw new ValidationError("There are no quarantined records to acknowledge.");
  const cents = rows.reduce((s, r) => s + (r.direction === "receipt" ? r.amountCents : -r.amountCents), 0n);
  const ack = await db.trustQuarantineAcknowledgement.create({
    data: {
      organizationId: actor.organizationId, acknowledgedById: actor.userId,
      reason: reason.trim(), quarantinedCount: rows.length, quarantinedCents: cents,
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "trust.quarantine.acknowledged", entityType: "TrustQuarantineAcknowledgement", entityId: ack.id,
    after: { quarantinedCount: rows.length, quarantinedCents: cents.toString(), reason: reason.trim() },
  });
  return ack;
}

// ---------- CSV production (Slice 1: CSV + print; PDF is Slice 4) ----------

export function csvCell(v: string | number | bigint | null | undefined): string {
  const s = v == null ? "" : String(v);
  return `"${s.replace(/"/g, '""')}"`;
}

export function journalToCsv(rows: JournalRow[], direction: string): string {
  const header = [
    "date", "account", "client", "matter", "matter_reference", "method", "document_number",
    direction === "receipt" ? "payer" : "payee", "purpose", "purpose_detail",
    "amount_cents", "amount_cad", "running_balance_cents", "legacy_incomplete", "entry_id",
  ];
  const lines = rows.map((r) => [
    r.valueDate.toISOString().slice(0, 10), r.accountDesignation, r.clientName, r.matterTitle,
    r.matterReference, r.method, r.documentNumber, r.counterpartyName, r.purposeCode,
    r.purposeDetail, r.amountCents.toString(), (Number(r.amountCents) / 100).toFixed(2),
    r.runningBalanceCents.toString(), r.legacyIncomplete ? "yes" : "no", r.id,
  ].map(csvCell).join(","));
  return [header.join(","), ...lines].join("\n") + "\n";
}

export function clientLedgerToCsv(ledger: ClientLedger): string {
  const header = [
    "date", "account", "matter", "matter_reference", "direction", "method", "document_number",
    "counterparty", "purpose", "amount_cents", "running_unexpended_cents", "legacy_incomplete", "entry_id",
  ];
  const lines = ledger.rows.map((r) => [
    r.valueDate.toISOString().slice(0, 10), r.accountDesignation, r.matterTitle, r.matterReference,
    r.direction, r.method, r.documentNumber, r.counterpartyName, r.purposeCode,
    r.amountCents.toString(), r.runningBalanceCents.toString(),
    r.legacyIncomplete ? "yes" : "no", r.id,
  ].map(csvCell).join(","));
  return [header.join(","), ...lines].join("\n") + "\n";
}

export function requireTrustExport(actor: Actor): void {
  if (!hasPermission(actor.roles, "trust", "export") && !actor.roles.includes("Firm Owner")) {
    throw new PermissionDeniedError("trust.export", "Your role does not allow exporting trust records.");
  }
  if (actor.roles.some((r) => EXTERNAL_ROLES.includes(r))) {
    throw new PermissionDeniedError("trust.export", "Trust exports are firm records.");
  }
}

// ---------- legacy-shaped rows for existing surfaces ----------

/** Trust rows in the legacy {matterId,type,amount-dollars} shape the
 *  finance engine consumes, sourced from the ledger when migrated and
 *  from legacy TrustTransaction rows before that. Amounts keep cents
 *  as fractional dollars; whole-dollar history stays exact. */
export async function trustRowsForMatters(
  db: Db, organizationId: string, matterIds?: string[],
): Promise<{ matterId: string; type: string; amount: number }[]> {
  if (await ledgerAvailable(db)) {
    const [entries, legacy, quarantine] = await Promise.all([
      db.trustLedgerEntry.findMany({
        where: { organizationId, matterId: matterIds ? { in: matterIds } : { not: null } },
        select: { matterId: true, direction: true, amountCents: true, legacyTrustTransactionId: true },
      }),
      db.trustTransaction.findMany({
        where: {
          trustAccount: { organizationId },
          ...(matterIds ? { matterId: { in: matterIds } } : { matterId: { not: null } }),
        },
        select: { id: true, matterId: true, type: true, amount: true },
      }),
      db.trustMigrationQuarantine.findMany({
        where: { organizationId, status: "quarantined" },
        select: { legacyTrustTransactionId: true },
      }),
    ]);
    const converted = new Set(entries.map((e) => e.legacyTrustTransactionId).filter(Boolean));
    const quarantined = new Set(quarantine.map((q) => q.legacyTrustTransactionId));
    // Expand-phase dual read: legacy rows written after the migration
    // by seed/restore/direct paths (no ledger entry yet) still count;
    // converted and quarantined rows never double-count.
    const legacyRows = legacy
      .filter((t) => t.matterId != null && !converted.has(t.id) && !quarantined.has(t.id))
      .map((t) => ({ matterId: t.matterId as string, type: t.type, amount: t.amount }));
    return [
      ...entries
        .filter((e) => e.matterId != null)
        .map((e) => ({
          matterId: e.matterId as string,
          type: e.direction === "receipt" ? "Received" : "Used",
          amount: centsToDollars(e.amountCents),
        })),
      ...legacyRows,
    ];
  }
  const tx = await db.trustTransaction.findMany({
    where: {
      trustAccount: { organizationId },
      ...(matterIds ? { matterId: { in: matterIds } } : {}),
    },
    select: { matterId: true, type: true, amount: true },
  });
  return tx
    .filter((t) => t.matterId != null)
    .map((t) => ({ matterId: t.matterId as string, type: t.type, amount: t.amount }));
}
