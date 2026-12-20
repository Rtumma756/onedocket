// SecurCase Phase 1 Slice C (19) — restore drill.
//
// Imports a firm-export package into a NEW synthetic organisation,
// verifying the manifest sha256 for every file first and refusing
// corrupt/tampered packages. It NEVER overwrites an existing
// organisation and restored users cannot sign in (no password hash is
// exported, so a non-hash placeholder is stored and emails are
// suffixed). This proves the export is restorable; it is labelled
// synthetic-only in the UI and recorded as BackupRun
// kind='restore_drill'. It is not a provider PITR restore — provider
// backup settings remain unevidenced (see export.ts).
//
// Conflict gate (QA flag, 2026-12-20): a package carries NO
// lawyer-cleared conflict case for the new firm, so the mandatory
// conflict gate applies to restore/import exactly as to intake.
// Imported conflictCheckStatus is NEVER trusted verbatim (a package
// claiming "passed" proves nothing in this firm): every imported
// client restarts at "not_run" with no checked-at timestamp, and
// every imported matter that was not already closed lands in
// conflict quarantine — blocked, never auto-cleared. Release is
// only through reopenMatter after a lawyer records clearance in
// Conflicts for this firm. Closed matters stay closed and their
// reopen is gated the same way (client not passed).
import { randomUUID } from "node:crypto";
import { writeAuditEvent } from "../audit";
import { ValidationError, type Actor, type Db } from "../access";
import { requireFirmOwner } from "./holds";
import { ledgerAvailable } from "./trust-ledger";
import {
  BACKUP_HONESTY_LABEL, collectFirmExport, sha256Hex, verifyExportPackage,
} from "./export";

import {
  CONFLICT_QUARANTINE_LABEL, CONFLICT_QUARANTINE_STATUS, RESTORE_DRILL_LABEL,
} from "../screening-labels";
export { RESTORE_DRILL_LABEL } from "../screening-labels";

/** Imported clients never inherit a conflict clearance: whatever the
 *  package claims, the check has not run in THIS firm. */
export function restoreClientConflictFields(importedStatus: unknown): {
  conflictCheckStatus: "not_run"; conflictCheckedAt: null; reset: boolean;
} {
  return {
    conflictCheckStatus: "not_run",
    conflictCheckedAt: null,
    reset: typeof importedStatus === "string" && importedStatus !== "not_run",
  };
}

/** Imported matters without a lawyer-cleared case in this firm are
 *  quarantined (blocked) unless already closed. Never auto-cleared,
 *  never imported as open/reopened. */
export function restoreMatterConflictFields(
  importedStatus: unknown, importedNotes: string | null,
): { status: string; notes: string | null; quarantined: boolean } {
  if (importedStatus === "closed") {
    return { status: "closed", notes: importedNotes, quarantined: false };
  }
  const note = `[${CONFLICT_QUARANTINE_LABEL}]`;
  return {
    status: CONFLICT_QUARANTINE_STATUS,
    notes: importedNotes ? `${importedNotes}\n\n${note}` : note,
    quarantined: true,
  };
}

type Row = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const reqStr = (v: unknown, field: string): string => {
  const s = str(v);
  if (!s) throw new ValidationError(`Refusing package: missing ${field}.`);
  return s;
};
const date = (v: unknown): Date | null => (typeof v === "string" ? new Date(v) : null);
const num = (v: unknown): number | null => (typeof v === "number" ? v : null);

function parseRows(files: Map<string, Buffer>, name: string): Row[] {
  const raw = files.get(name);
  if (!raw) return [];
  const parsed = JSON.parse(raw.toString("utf8")) as unknown;
  if (!Array.isArray(parsed)) throw new ValidationError(`Refusing package: ${name} is not a list.`);
  return parsed as Row[];
}

export interface RestoreDrillResult {
  backupRunId: string;
  newOrganizationId: string;
  newOrganizationName: string;
  counts: Record<string, number>;
  durationMs: number;
  verified: true;
  label: string;
  checksum: string;
  conflictQuarantine: {
    label: string;
    quarantinedMatters: number;
    clientsConflictReset: number;
  };
}

export async function restoreDrillFromPackage(
  db: Db, actor: Actor, zip: Buffer,
): Promise<RestoreDrillResult> {
  requireFirmOwner(actor, "run a restore drill");
  const startedAt = new Date();
  const checksum = sha256Hex(zip);
  const run = await db.backupRun.create({
    data: {
      organizationId: actor.organizationId, requestedById: actor.userId,
      kind: "restore_drill", status: "running", sizeBytes: zip.length,
      checksum, startedAt,
    },
  });
  try {
    const { manifest, files } = verifyExportPackage(zip);
    const users = parseRows(files, "users.json");
    const clients = parseRows(files, "clients.json");
    const matters = parseRows(files, "matters.json");
    const docket = parseRows(files, "docket_entries.json");
    const tasks = parseRows(files, "tasks.json");
    const documents = parseRows(files, "documents.json");
    const trustAccounts = parseRows(files, "trust_accounts.json");
    const trustTxs = parseRows(files, "trust_transactions.json");
    const invoices = parseRows(files, "invoices.json");
    const payments = parseRows(files, "payments.json");
    const retainers = parseRows(files, "retainers.json");
    const timeEntries = parseRows(files, "time_entries.json");
    const expenses = parseRows(files, "expense_entries.json");
    const communications = parseRows(files, "communications.json");
    const holds = parseRows(files, "legal_holds.json");
    const policies = parseRows(files, "retention_policies.json");
    const audit = parseRows(files, "audit_events.json");

    // Manifest counts must match the payload — a package whose counts
    // lie is refused before anything is written.
    const expectCount = (key: string, rows: Row[]) => {
      if (manifest.counts[key] !== undefined && manifest.counts[key] !== rows.length) {
        throw new ValidationError(
          `Refusing package: manifest count for ${key} is ${manifest.counts[key]} but the file holds ${rows.length}.`,
        );
      }
    };
    expectCount("users", users); expectCount("clients", clients);
    expectCount("matters", matters); expectCount("documents", documents);
    expectCount("trustTransactions", trustTxs); expectCount("invoices", invoices);
    expectCount("auditEvents", audit);

    const suffix = randomUUID().slice(0, 8);
    const org = await db.organization.create({
      data: {
        name: `${manifest.organization.name} (restore drill ${startedAt.toISOString().slice(0, 10)} ${suffix})`,
        slug: null,
        province: "ON", timezone: "America/Toronto",
      },
    });

    const userMap = new Map<string, string>();
    const roleMap = new Map<string, string>();
    for (const u of users) {
      const email = reqStr(u.email, "user email");
      const [local, domain] = email.split("@");
      const created = await db.user.create({
        data: {
          organizationId: org.id,
          name: reqStr(u.name, "user name"),
          email: `${local}+restore-${suffix}@${domain ?? "restore.invalid"}`,
          // No password hash is ever exported; this placeholder is not
          // a valid hash, so restored users cannot sign in.
          passwordHash: "RESTORE_DRILL_NO_LOGIN",
          status: "suspended",
          mfaEnabled: false, mfaSecret: null,
        },
      });
      userMap.set(reqStr(u.id, "user id"), created.id);
      for (const roleName of Array.isArray(u.roles) ? (u.roles as string[]) : []) {
        if (!roleMap.has(roleName)) {
          const role = await db.role.create({
            data: { organizationId: org.id, name: roleName, builtIn: true },
          });
          roleMap.set(roleName, role.id);
        }
        await db.userRole.create({ data: { userId: created.id, roleId: roleMap.get(roleName)! } });
      }
    }
    const mapUser = (v: unknown) => (str(v) ? userMap.get(str(v)!) ?? null : null);

    const clientMap = new Map<string, string>();
    let clientsConflictReset = 0;
    for (const c of clients) {
      const conflict = restoreClientConflictFields(c.conflictCheckStatus);
      if (conflict.reset) clientsConflictReset++;
      const created = await db.client.create({
        data: {
          organizationId: org.id, type: reqStr(c.type, "client type"),
          name: reqStr(c.name, "client name"), email: str(c.email), phone: str(c.phone),
          // Mandatory gate: imported clearance is never trusted.
          conflictCheckStatus: conflict.conflictCheckStatus,
          conflictCheckedAt: conflict.conflictCheckedAt,
          userId: mapUser(c.userId), source: str(c.source) ?? "firm_created",
        },
      });
      clientMap.set(reqStr(c.id, "client id"), created.id);
      for (const contact of Array.isArray(c.contacts) ? (c.contacts as Row[]) : []) {
        await db.contact.create({
          data: {
            clientId: created.id, name: reqStr(contact.name, "contact name"),
            role: str(contact.role), email: str(contact.email), phone: str(contact.phone),
          },
        });
      }
    }

    const matterMap = new Map<string, string>();
    let quarantinedMatters = 0;
    for (const m of matters) {
      const clientId = clientMap.get(reqStr(m.clientId, "matter clientId"));
      if (!clientId) throw new ValidationError("Refusing package: matter references an unknown client.");
      const conflict = restoreMatterConflictFields(m.status, str(m.notes));
      if (conflict.quarantined) quarantinedMatters++;
      const created = await db.matter.create({
        data: {
          organizationId: org.id, reference: reqStr(m.reference, "matter reference"),
          clientId, title: reqStr(m.title, "matter title"),
          classification: str(m.classification), jurisdiction: str(m.jurisdiction) ?? "ON",
          court: str(m.court), fileNumber: str(m.fileNumber),
          responsibleLawyerId: mapUser(m.responsibleLawyerId),
          stage: str(m.stage),
          // Mandatory gate: quarantined unless already closed.
          status: conflict.status,
          feeArrangement: str(m.feeArrangement) ?? "Hourly",
          budget: num(m.budget) ?? 0, fixedFee: num(m.fixedFee) ?? 0,
          hourlyRate: num(m.hourlyRate), triggerEvent: str(m.triggerEvent),
          triggerDate: date(m.triggerDate), triggerTime: str(m.triggerTime),
          notes: conflict.notes, openedAt: date(m.openedAt) ?? startedAt,
          closedAt: conflict.quarantined ? null : date(m.closedAt),
        },
      });
      matterMap.set(reqStr(m.id, "matter id"), created.id);
      for (const p of Array.isArray(m.participants) ? (m.participants as Row[]) : []) {
        await db.matterParticipant.create({
          data: {
            matterId: created.id, userId: mapUser(p.userId), contactId: null,
            role: reqStr(p.role, "participant role"),
            permissions: (Array.isArray(p.permissions) ? p.permissions : []) as object,
          },
        });
      }
      for (const cc of Array.isArray(m.courtCases) ? (m.courtCases as Row[]) : []) {
        await db.courtCase.create({
          data: {
            matterId: created.id, court: reqStr(cc.court, "court"),
            fileNumber: str(cc.fileNumber), parties: str(cc.parties),
            status: str(cc.status) ?? "open",
          },
        });
      }
    }
    const mapMatter = (v: unknown) => (str(v) ? matterMap.get(str(v)!) ?? null : null);

    for (const d of docket) {
      const matterId = mapMatter(d.matterId);
      if (!matterId) continue;
      await db.docketEntry.create({
        data: {
          matterId, type: reqStr(d.type, "docket type"), title: reqStr(d.title, "docket title"),
          dueAt: date(d.dueAt) ?? startedAt,
          // Deadline-rule catalogue rows are not in the package; the
          // ruleVersion string is preserved (manifest completeness).
          ruleId: null, ruleVersion: str(d.ruleVersion),
          source: str(d.source) ?? "manual", assumptions: str(d.assumptions),
          calculation: (d.calculation ?? undefined) as object | undefined,
          status: str(d.status) ?? "suggested",
          clientVisible: d.clientVisible === true, critical: d.critical === true,
          confirmedById: mapUser(d.confirmedById), confirmedAt: date(d.confirmedAt),
          discoveryDate: date(d.discoveryDate),
        },
      });
    }
    for (const t of tasks) {
      await db.task.create({
        data: {
          organizationId: org.id, matterId: mapMatter(t.matterId),
          assigneeId: mapUser(t.assigneeId), title: reqStr(t.title, "task title"),
          dueAt: date(t.dueAt), priority: str(t.priority) ?? "Medium",
          status: str(t.status) ?? "Open", recurringRule: str(t.recurringRule),
        },
      });
    }

    const documentMap = new Map<string, string>();
    let versionCount = 0;
    for (const doc of documents) {
      const matterId = mapMatter(doc.matterId);
      if (!matterId) continue;
      const created = await db.document.create({
        data: {
          matterId, folder: str(doc.folder) ?? "General",
          classification: str(doc.classification), name: reqStr(doc.name, "document name"),
          clientVisible: doc.clientVisible === true, uploadedById: mapUser(doc.uploadedById),
        },
      });
      documentMap.set(reqStr(doc.id, "document id"), created.id);
      let currentVersionId: string | null = null;
      for (const v of Array.isArray(doc.versions) ? (doc.versions as Row[]) : []) {
        const entry = str(v.fileEntry);
        const bytes = entry ? files.get(entry) : undefined;
        if (entry && !bytes) {
          throw new ValidationError(`Refusing package: document file "${entry}" is missing.`);
        }
        if (bytes && str(v.hash) && sha256Hex(bytes) !== str(v.hash)) {
          throw new ValidationError(`Refusing package: document "${doc.name}" v${v.version} hash mismatch.`);
        }
        const version = await db.documentVersion.create({
          data: {
            documentId: created.id, version: num(v.version) ?? 1,
            content: bytes ? (bytes as unknown as Uint8Array<ArrayBuffer>) : null,
            sizeBytes: num(v.sizeBytes), mimeType: str(v.mimeType), hash: str(v.hash),
            uploadedById: mapUser(v.uploadedById), uploadedAt: date(v.uploadedAt) ?? startedAt,
            scanStatus: str(v.scanStatus) ?? "legacy_unscanned",
            scanDetail: str(v.scanDetail), scanProvider: str(v.scanProvider),
            scannedAt: date(v.scannedAt),
          },
        });
        versionCount++;
        if (str(doc.currentVersionId) === str(v.id)) currentVersionId = version.id;
      }
      if (currentVersionId) {
        await db.document.update({ where: { id: created.id }, data: { currentVersionId } });
      }
    }

    const trustAccountMap = new Map<string, string>();
    for (const a of trustAccounts) {
      const created = await db.trustAccount.create({
        data: { organizationId: org.id, bankRef: str(a.bankRef), name: str(a.name) ?? "Trust" },
      });
      trustAccountMap.set(reqStr(a.id, "trust account id"), created.id);
    }
    const trustTxMap = new Map<string, string>();
    for (const t of trustTxs) {
      const trustAccountId = trustAccountMap.get(reqStr(t.trustAccountId, "trust tx account"));
      if (!trustAccountId) continue;
      const created = await db.trustTransaction.create({
        data: {
          trustAccountId, matterId: mapMatter(t.matterId),
          clientId: str(t.clientId) ? clientMap.get(str(t.clientId)!) ?? null : null,
          type: reqStr(t.type, "trust tx type"), amount: num(t.amount) ?? 0,
          reference: str(t.reference), note: str(t.note),
          createdById: mapUser(t.createdById), at: date(t.at) ?? startedAt,
        },
      });
      trustTxMap.set(reqStr(t.id, "trust tx id"), created.id);
    }
    // By-Law 9 Slice 1: mirror restored legacy rows into the ledger
    // (flagged legacyIncomplete) so restored balances derive in cents.
    // Exported ledger entries, when present, are the richer record;
    // mirroring legacy rows keeps older packages restorable too.
    if (await ledgerAvailable(db)) {
      const exportedEntries = parseRows(files, "trust_ledger_entries.json");
      const financialByLegacy = new Map<string, string>();
      for (const [legacyId, newId] of trustAccountMap) {
        const fa = await db.financialAccount.create({
          data: {
            organizationId: org.id, kind: "trust_mixed",
            institutionName: "Legacy — institution not captured (attestation required)",
            accountDesignation: "Trust (restored — attestation required)",
            interestDirection: "law_foundation", legacyTrustAccountId: newId,
          },
        });
        financialByLegacy.set(legacyId, fa.id);
      }
      if (exportedEntries.length) {
        for (const e of exportedEntries) {
          const matterId = mapMatter(e.matterId);
          const clientId = str(e.clientId) ? clientMap.get(str(e.clientId)!) ?? null : null;
          const accountLevel = e.accountLevel === true;
          if (!accountLevel && (!matterId || !clientId)) continue;
          const faId = [...financialByLegacy.values()][0];
          if (!faId) continue;
          await db.trustLedgerEntry.create({
            data: {
              organizationId: org.id, financialAccountId: faId,
              clientId, matterId, accountLevel,
              accountLevelReason: str(e.accountLevelReason),
              direction: reqStr(e.direction, "ledger direction"),
              entryKind: reqStr(e.entryKind, "ledger kind"),
              amountCents: BigInt(str(e.amountCents) ?? "0"),
              method: str(e.method) ?? "legacy_unknown",
              documentNumber: str(e.documentNumber),
              counterpartyName: str(e.counterpartyName) ?? "Legacy — not captured",
              counterpartyType: str(e.counterpartyType) ?? "other",
              purposeCode: str(e.purposeCode) ?? "legacy_unknown",
              purposeDetail: str(e.purposeDetail),
              receivedAt: date(e.receivedAt), valueDate: date(e.valueDate) ?? startedAt,
              legacyIncomplete: e.legacyIncomplete === true,
              attestationLegalFunds: e.attestationLegalFunds === true,
              postedById: mapUser(e.postedById),
            },
          });
        }
      } else {
        for (const t of trustTxs) {
          const matterId = mapMatter(t.matterId);
          const clientId = str(t.clientId) ? clientMap.get(str(t.clientId)!) ?? null : null;
          const faId = financialByLegacy.get(reqStr(t.trustAccountId, "trust tx account"));
          if (!matterId || !clientId || !faId) continue;
          const receipt = t.type === "Received" || t.type === "Replenished";
          await db.trustLedgerEntry.create({
            data: {
              organizationId: org.id, financialAccountId: faId, clientId, matterId,
              direction: receipt ? "receipt" : "disbursement",
              entryKind: receipt ? "receipt" : "disbursement",
              amountCents: BigInt(Math.round(num(t.amount) ?? 0)) * 100n,
              method: "legacy_unknown", counterpartyName: "Legacy — not captured",
              counterpartyType: "other", purposeCode: "legacy_unknown",
              purposeDetail: str(t.note), receivedAt: receipt ? date(t.at) : null,
              valueDate: date(t.at) ?? startedAt, legacyIncomplete: true,
              postedById: mapUser(t.createdById),
            },
          });
        }
      }
    }
    for (const r of retainers) {
      const matterId = mapMatter(r.matterId);
      const clientId = str(r.clientId) ? clientMap.get(str(r.clientId)!) : undefined;
      if (!matterId || !clientId) continue;
      await db.retainer.create({
        data: { matterId, clientId, amount: num(r.amount) ?? 0, thresholdAlertAt: num(r.thresholdAlertAt) },
      });
    }
    const invoiceMap = new Map<string, string>();
    for (const inv of invoices) {
      const matterId = mapMatter(inv.matterId);
      const clientId = str(inv.clientId) ? clientMap.get(str(inv.clientId)!) : undefined;
      if (!matterId || !clientId) continue;
      const created = await db.invoice.create({
        data: {
          matterId, clientId, number: reqStr(inv.number, "invoice number"),
          issuedAt: date(inv.issuedAt), dueAt: date(inv.dueAt),
          status: str(inv.status) ?? "draft",
        },
      });
      invoiceMap.set(reqStr(inv.id, "invoice id"), created.id);
      for (const item of Array.isArray(inv.items) ? (inv.items as Row[]) : []) {
        await db.invoiceItem.create({
          data: {
            invoiceId: created.id, description: reqStr(item.description, "invoice item"),
            amount: num(item.amount) ?? 0,
          },
        });
      }
    }
    for (const p of payments) {
      const invoiceId = str(p.invoiceId) ? invoiceMap.get(str(p.invoiceId)!) : undefined;
      if (!invoiceId) continue;
      await db.payment.create({
        data: {
          invoiceId, amount: num(p.amount) ?? 0, method: str(p.method),
          receivedAt: date(p.receivedAt) ?? startedAt,
          trustTransactionId: str(p.trustTransactionId) ? trustTxMap.get(str(p.trustTransactionId)!) ?? null : null,
        },
      });
    }
    for (const t of timeEntries) {
      const matterId = mapMatter(t.matterId);
      if (!matterId) continue;
      await db.timeEntry.create({
        data: {
          matterId, userId: mapUser(t.userId), date: date(t.date) ?? startedAt,
          hours: (typeof t.hours === "string" || typeof t.hours === "number" ? t.hours : 0) as never,
          activity: str(t.activity) ?? "Admin", rate: num(t.rate),
          rateSource: str(t.rateSource), billable: t.billable !== false,
          status: str(t.status) ?? "draft", billableStatus: str(t.billableStatus) ?? "Billable",
          billing: str(t.billing) ?? "Unbilled", description: str(t.description) ?? "",
          byArrangement: str(t.byArrangement), startMin: num(t.startMin), endMin: num(t.endMin),
        },
      });
    }
    for (const e of expenses) {
      const matterId = mapMatter(e.matterId);
      if (!matterId) continue;
      await db.expenseEntry.create({
        data: {
          matterId, type: str(e.type) ?? "disbursement",
          item: reqStr(e.item, "expense item"), amount: num(e.amount) ?? 0,
          receiptRef: str(e.receiptRef), status: str(e.status) ?? "Unbilled",
          date: date(e.date) ?? startedAt,
        },
      });
    }
    for (const c of communications) {
      const matterId = mapMatter(c.matterId);
      if (!matterId) continue;
      await db.communication.create({
        data: {
          matterId, channel: str(c.channel) ?? "note", authorId: mapUser(c.authorId),
          audience: str(c.audience) ?? "internal", body: str(c.body) ?? "",
          status: str(c.status) ?? "draft", kind: str(c.kind),
        },
      });
    }
    for (const h of holds) {
      const placedById = mapUser(h.placedById);
      if (!placedById) continue;
      const scope = (h.scope ?? {}) as Row;
      const remappedScope: Row = { ...scope };
      if (str(scope.clientId)) remappedScope.clientId = clientMap.get(str(scope.clientId)!) ?? null;
      if (str(scope.documentId)) remappedScope.documentId = documentMap.get(str(scope.documentId)!) ?? null;
      await db.legalHold.create({
        data: {
          organizationId: org.id, matterId: mapMatter(h.matterId),
          name: reqStr(h.name, "hold name"), reason: reqStr(h.reason, "hold reason"),
          scope: remappedScope as object, status: str(h.status) ?? "active",
          placedById, placedAt: date(h.placedAt) ?? startedAt,
          releasedById: mapUser(h.releasedById), releasedAt: date(h.releasedAt),
        },
      });
    }
    for (const p of policies) {
      await db.retentionPolicy.create({
        data: {
          organizationId: org.id, createdById: mapUser(p.createdById),
          name: reqStr(p.name, "policy name"), entityType: reqStr(p.entityType, "policy entity"),
          retainDays: num(p.retainDays) ?? 3650, action: str(p.action) ?? "review",
          status: str(p.status) ?? "active",
        },
      });
    }
    // Audit history lands in the synthetic org with mapped actors.
    // Insert-only: the append-only trigger is respected.
    for (const a of audit) {
      await db.auditEvent.create({
        data: {
          organizationId: org.id, actorId: mapUser(a.actorId),
          action: reqStr(a.action, "audit action"),
          entityType: reqStr(a.entityType, "audit entity type"),
          entityId: str(a.entityId),
          before: (a.before ?? undefined) as object | undefined,
          after: (a.after ?? undefined) as object | undefined,
          at: date(a.at) ?? startedAt,
        },
      });
    }

    const counts: Record<string, number> = {
      users: userMap.size, clients: clientMap.size, matters: matterMap.size,
      documents: documentMap.size, documentVersions: versionCount,
      docketEntries: docket.length, tasks: tasks.length,
      trustAccounts: trustAccountMap.size, trustTransactions: trustTxMap.size,
      invoices: invoiceMap.size, payments: payments.length,
      legalHolds: holds.length, retentionPolicies: policies.length,
      auditEvents: audit.length,
    };
    const completedAt = new Date();
    const durationMs = completedAt.getTime() - startedAt.getTime();
    await db.backupRun.update({
      where: { id: run.id },
      data: {
        status: "completed", storageRef: `restoreDrillOrg:${org.id}`,
        completedAt, retentionUntil: null,
      },
    });
    await writeAuditEvent(db, {
      organizationId: actor.organizationId, actorId: actor.userId,
      action: "backup.restore_drill", entityType: "BackupRun", entityId: run.id,
      after: {
        label: RESTORE_DRILL_LABEL, backupLabel: BACKUP_HONESTY_LABEL,
        sourceOrganizationId: manifest.organization.id, newOrganizationId: org.id,
        counts, durationMs, verified: true, checksum,
        conflictQuarantine: {
          label: CONFLICT_QUARANTINE_LABEL, quarantinedMatters, clientsConflictReset,
        },
      },
    });
    return {
      backupRunId: run.id, newOrganizationId: org.id, newOrganizationName: org.name,
      counts, durationMs, verified: true, label: RESTORE_DRILL_LABEL, checksum,
      conflictQuarantine: {
        label: CONFLICT_QUARANTINE_LABEL, quarantinedMatters, clientsConflictReset,
      },
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : "Restore drill failed.";
    await db.backupRun.update({
      where: { id: run.id },
      data: { status: "failed", error: message, completedAt: new Date() },
    }).catch(() => undefined);
    await writeAuditEvent(db, {
      organizationId: actor.organizationId, actorId: actor.userId,
      action: "backup.restore_drill_failed", entityType: "BackupRun", entityId: run.id,
      after: { label: RESTORE_DRILL_LABEL, error: message, checksum },
    }).catch(() => undefined);
    throw e;
  }
}

/** Drill from the firm's own current export (regenerated, then imported
 *  into a new synthetic organisation). */
export async function restoreDrillFromCurrentExport(db: Db, actor: Actor) {
  requireFirmOwner(actor, "run a restore drill");
  const pkg = await collectFirmExport(db, actor);
  return restoreDrillFromPackage(db, actor, pkg.zip);
}
