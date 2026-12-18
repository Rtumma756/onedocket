// OneDocket seed loader — loads the canonical seed (prisma/seed-data.ts)
// into Postgres via Prisma, then RE-ASSERTS the reconciliation figures
// from the database itself (not from the in-memory seed object).
// Run: npm run db:seed   (DATABASE_URL must point at the target database)
// Idempotent: wipes the seed organisation and reloads it.
//
// Demo sign-in: every seed user gets the password from SEED_USER_PASSWORD
// (default "onedocket-demo-2026" — DEMO ONLY, change before any real use).
// Seed users are created WITHOUT MFA enrolled: firm users are forced to
// enrol MFA on first sign-in (see the app shell), which is the required
// behaviour, not a gap.
import { PrismaClient } from "@prisma/client";
import { createHash } from "node:crypto";
import { hashPassword } from "../src/lib/auth.js";
import { ROLE_PERMISSION_MATRIX } from "../src/lib/permissions.js";
import { buildCanonicalSeed, EXPECTED_SEED, SEED_ORG, seedUuid } from "./seed-data.js";
import { RULE_SETS } from "../src/lib/engines/rules.js";
import { matterFinance, firmTotals, retainerSummary } from "../src/lib/engines/finance.js";
import { writeAuditEvent } from "../src/lib/audit.js";

const db = new PrismaClient();
const SEED_PASSWORD = process.env.SEED_USER_PASSWORD || "onedocket-demo-2026";

function assertEq(name: string, got: number, want: number): void {
  if (got !== want) throw new Error(`SEED RECONCILIATION FAILED: ${name}: got ${got}, want ${want}`);
  console.log(`  ok ${name}: ${got}`);
}

async function main(): Promise<void> {
  const seed = buildCanonicalSeed();
  console.log(`Seeding ${SEED_ORG.name} (${SEED_ORG.id})...`);

  // The seed does a lot of work inside one transaction; the default
  // 5 s interactive-transaction timeout is marginal under load (it
  // tripped at 5031 ms during the 4b build), so allow 60 s.
  await db.$transaction(async (tx) => {
    // Wipe the seed org's data WITHOUT deleting the org row and WITHOUT
    // touching audit_events: the audit log is append-only (a DB trigger
    // rejects UPDATE/DELETE on audit_events, and the org FK is Restrict),
    // so the org can never be cascade-deleted and old seed.load events
    // simply accumulate — each re-seed adds one more, which is correct
    // history. Order respects Restrict FKs: matters first (their cascade
    // clears docket/time/invoices/documents/tasks/retainers), then the
    // trust ledger (Restrict on the trust account), then clients
    // (Restrict on matters/retainers — both already gone), users, roles.
    // Client-portal tables (self-registration build): clear before the
    // client/matter wipes below (PortalPayment.clientId is Restrict).
    await tx.portalPayment.deleteMany({ where: { matter: { organizationId: SEED_ORG.id } } });
    await tx.clientRequest.deleteMany({ where: { organizationId: SEED_ORG.id } });
    await tx.intakeRequest.deleteMany({ where: { organizationId: SEED_ORG.id } });
    await tx.messageRead.deleteMany({ where: { user: { organizationId: SEED_ORG.id } } });
    await tx.verificationToken.deleteMany({ where: { user: { organizationId: SEED_ORG.id } } });
    await tx.registrationAttempt.deleteMany({});
    await tx.calendarActivity.deleteMany({ where: { organizationId: SEED_ORG.id } });
    // By-Law 9 ledger (synthetic demo org only): entries are
    // append-only, so the wipe sets the purge GUC the trigger checks.
    // Guarded by to_regclass so seeding an unmigrated database works.
    const ledgerRows = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT to_regclass('public.trust_ledger_entries') IS NOT NULL AS ok`;
    const ledgerReady = ledgerRows[0]?.ok === true;
    if (ledgerReady) {
      await tx.$executeRaw`SELECT set_config('app.allow_trust_purge', 'on', true)`;
      // Slice 2 books (guarded: absent until that migration applies).
      const slice2Rows = await tx.$queryRaw<{ ok: boolean }[]>`
        SELECT to_regclass('public.cash_receipts') IS NOT NULL AS ok`;
      if (slice2Rows[0]?.ok === true) {
        await tx.trustDisbursementMeta.deleteMany({ where: { organizationId: SEED_ORG.id } });
        await tx.cashReceipt.deleteMany({ where: { organizationId: SEED_ORG.id } });
        await tx.referralFeeEntry.deleteMany({ where: { organizationId: SEED_ORG.id } });
        await tx.generalLedgerEntry.deleteMany({
          where: { organizationId: SEED_ORG.id, reversalOfId: { not: null } },
        });
        await tx.generalLedgerEntry.deleteMany({ where: { organizationId: SEED_ORG.id } });
        await tx.trustTransfer.deleteMany({ where: { organizationId: SEED_ORG.id } });
        await tx.trustAccountLevelRequest.deleteMany({ where: { organizationId: SEED_ORG.id } });
      }
      await tx.trustEntryLifecycleEvent.deleteMany({ where: { organizationId: SEED_ORG.id } });
      await tx.trustReservation.deleteMany({ where: { organizationId: SEED_ORG.id } });
      await tx.trustWithdrawalRequest.deleteMany({ where: { organizationId: SEED_ORG.id } });
      await tx.trustLedgerEntry.deleteMany({ where: { organizationId: SEED_ORG.id } });
      await tx.trustMigrationQuarantine.deleteMany({ where: { organizationId: SEED_ORG.id } });
      await tx.trustQuarantineAcknowledgement.deleteMany({ where: { organizationId: SEED_ORG.id } });
      await tx.clientSpecificTrustAccount.deleteMany({ where: { organizationId: SEED_ORG.id } });
      await tx.financialAccount.deleteMany({ where: { organizationId: SEED_ORG.id } });
      await tx.userLicenseProfile.deleteMany({ where: { organizationId: SEED_ORG.id } });
      await tx.orgTrustSettings.deleteMany({ where: { organizationId: SEED_ORG.id } });
    }
    await tx.matter.deleteMany({ where: { organizationId: SEED_ORG.id } });
    await tx.trustTransaction.deleteMany({ where: { trustAccount: { organizationId: SEED_ORG.id } } });
    await tx.trustAccount.deleteMany({ where: { organizationId: SEED_ORG.id } });
    await tx.client.deleteMany({ where: { organizationId: SEED_ORG.id } });
    // Users are never hard-deleted (their audit rows reference them and
    // the audit log is append-only — a delete would UPDATE audit_events
    // to null the actor, which the trigger blocks). Clear their sessions
    // and backup codes, drop the roles (their userRoles cascade), and
    // upsert the users below with fresh roles.
    const seedUserIds = seed.users.map((u) => u.id);
    await tx.session.deleteMany({ where: { userId: { in: seedUserIds } } });
    await tx.mfaBackupCode.deleteMany({ where: { userId: { in: seedUserIds } } });
    await tx.role.deleteMany({ where: { organizationId: SEED_ORG.id } });
    await tx.integration.deleteMany({ where: { organizationId: SEED_ORG.id } });
    await tx.deadlineRule.deleteMany({ where: { organizationId: null } });

    const org = await tx.organization.upsert({
      where: { id: SEED_ORG.id },
      create: { id: SEED_ORG.id, name: SEED_ORG.name, province: SEED_ORG.province, timezone: SEED_ORG.timezone, slug: "harbour-law" },
      update: { name: SEED_ORG.name, province: SEED_ORG.province, timezone: SEED_ORG.timezone, slug: "harbour-law" },
    });

    // Roles + permissions from the matrix.
    const roleIds: Record<string, string> = {};
    for (const [roleName, perms] of Object.entries(ROLE_PERMISSION_MATRIX)) {
      const role = await tx.role.create({
        data: { organizationId: org.id, name: roleName, scope: "organization", builtIn: true },
      });
      roleIds[roleName] = role.id;
      if (perms.length) {
        await tx.permission.createMany({
          data: perms.map((p) => ({ roleId: role.id, resource: p.resource, action: p.action, level: p.level })),
        });
      }
    }

    // Users + their roles. Upsert, never delete: the audit log references
    // these users and is append-only. Re-enrolment state is reset
    // (mfaEnabled false, secret cleared) so the demo sign-in flow is
    // identical on every re-seed.
    const passwordHash = hashPassword(SEED_PASSWORD);
    for (const u of seed.users) {
      await tx.user.upsert({
        where: { id: u.id },
        create: {
          id: u.id, organizationId: org.id, name: u.name, email: u.email,
          passwordHash, status: "active", mfaEnabled: false,
          userRoles: { create: [{ roleId: roleIds[u.role] }] },
        },
        update: {
          organizationId: org.id, name: u.name, email: u.email,
          passwordHash, status: "active", mfaEnabled: false, mfaSecret: null,
          userRoles: { create: [{ roleId: roleIds[u.role] }] },
        },
      });
    }

    // Deadline rules (global demo rule sets, version 2026.1 — DEMO, not
    // lawyer-verified).
    for (const rs of Object.values(RULE_SETS)) {
      for (const line of rs.lines) {
        await tx.deadlineRule.create({
          data: {
            organizationId: null, jurisdiction: rs.id, ruleSource: rs.citation,
            version: rs.version, trigger: "trigger", countingMethod: "Rule 3.01",
            lineId: line.id, lineName: line.name, days: line.days,
            citation: `${rs.citation}, ${line.citation}`, serviceMethod: line.serviceMethod,
            critical: line.critical, firmRule: line.firmRule ?? false,
            effectiveFrom: new Date(rs.effectiveFrom), lastVerified: new Date(rs.lastVerified),
            demo: true,
          },
        });
      }
      await tx.deadlineRule.create({
        data: {
          organizationId: null, jurisdiction: rs.id, ruleSource: rs.limitation.citation,
          version: rs.version, trigger: "discovery", countingMethod: "Limitation",
          lineId: `${rs.id}-limitation`, lineName: rs.limitation.name,
          days: rs.limitation.days ?? null, years: rs.limitation.years || null,
          citation: rs.limitation.citation, serviceMethod: "—",
          critical: true, firmRule: false,
          effectiveFrom: new Date(rs.effectiveFrom), lastVerified: new Date(rs.lastVerified),
          demo: true,
        },
      });
    }

    // Clients + contacts.
    for (const c of seed.clients) {
      await tx.client.create({
        data: { id: c.id, organizationId: org.id, type: c.type, name: c.name, email: c.email, phone: c.phone, conflictCheckStatus: c.conflictCheckStatus },
      });
    }
    for (const ct of seed.contacts) {
      await tx.contact.create({ data: { id: ct.id, clientId: ct.clientId, name: ct.name, role: ct.role, email: ct.email, phone: ct.phone } });
    }

    // Trust account (one per firm in the seed). Balances are derived.
    const trustAccount = await tx.trustAccount.create({
      data: { organizationId: org.id, name: "Trust", bankRef: "DEMO — no real bank account" },
    });
    // By-Law 9 Slice 1 registry (synthetic demo values, labelled).
    let financialAccountId: string | null = null;
    if (ledgerReady) {
      const fa = await tx.financialAccount.create({
        data: {
          organizationId: org.id, kind: "trust_mixed",
          institutionName: "Demo Bank — synthetic, no real account",
          accountDesignation: "Harbour Law Trust Account",
          accountNumberMasked: "••0001", interestDirection: "law_foundation",
          legacyTrustAccountId: trustAccount.id, legacyAttestedAt: new Date(),
        },
      });
      financialAccountId = fa.id;
      await tx.financialAccount.create({
        data: {
          organizationId: org.id, kind: "general",
          institutionName: "Demo Bank — synthetic, no real account",
          accountDesignation: "Harbour Law General Account",
          accountNumberMasked: "••0002", interestDirection: "client",
          retentionClass: "TRUST_6Y",
        },
      });
      await tx.orgTrustSettings.create({
        data: { organizationId: org.id, fiscalYearEndMonth: 12, fiscalYearEndDay: 31 },
      });
      for (const u of seed.users) {
        const isLicensee = u.role === "Firm Owner" || u.role === "Lawyer";
        await tx.userLicenseProfile.create({
          data: {
            userId: u.id, organizationId: org.id, isLicensee,
            licenseeType: isLicensee ? "lawyer" : "none",
            licenceNumber: isLicensee ? `DEMO-${u.initials}-0000` : null,
            verifiedAt: isLicensee ? new Date() : null,
          },
        });
      }
    }

    // Matters + participants.
    for (const m of seed.matters) {
      await tx.matter.create({
        data: {
          id: m.id, organizationId: org.id, reference: m.reference, clientId: m.clientId,
          title: m.title, classification: m.classification, jurisdiction: m.jurisdiction,
          court: m.court, fileNumber: m.fileNumber, responsibleLawyerId: m.responsibleLawyerId,
          stage: m.stage, status: m.status, feeArrangement: m.feeArrangement,
          budget: m.budget, fixedFee: m.fixedFee, hourlyRate: m.hourlyRate,
          triggerEvent: m.triggerEvent, triggerDate: new Date(m.triggerDate), triggerTime: m.triggerTime,
          notes: m.notes,
          participants: {
            create: [
              { userId: m.responsibleLawyerId, role: "responsible lawyer", permissions: ["matters.read", "matters.write", "documents.read", "documents.write", "financials.read", "tasks.write", "docket.write"] },
              // Phase 4c fix round: A. Anand (Lawyer, unenrolled demo
              // user) is an additional PARTICIPANT on the Chen matter
              // only — not responsible lawyer, no new matter, no
              // figure changes. The permissions are what a lawyer
              // participant needs to see the matter, its documents and
              // financials and to work its tasks and docket.
              ...(m.id === seedUuid("m-chen")
                ? [{ userId: seedUuid("u-anand"), role: "participant", permissions: ["matters.read", "documents.read", "financials.read", "tasks.write", "docket.write"] }]
                : []),
              // Phase 4e: the CLIENT user for this matter. The
              // participant grant is what the portal reads through:
              // matters.read (see the matter), documents.read (shared
              // documents only — Gate G4 still filters by the
              // clientVisible flag), financials.read (own retainer +
              // invoices). No write grants: a client never writes to
              // the firm record. Mei Chen owns the Chen matter,
              // Harpreet Singh owns the Singh matter; each sees only
              // their own.
              ...(m.id === seedUuid("m-chen")
                ? [{ userId: seedUuid("u-meichen"), role: "client", permissions: ["matters.read", "documents.read", "financials.read"] }]
                : m.id === seedUuid("m-singh")
                  ? [{ userId: seedUuid("u-hsingh"), role: "client", permissions: ["matters.read", "documents.read", "financials.read"] }]
                  : []),
            ],
          },
          retainers: {
            create: (() => {
              const received = seed.trustTx.filter((t) => t.matterId === m.id && t.type === "Received").reduce((a, t) => a + t.amount, 0);
              if (!received) return [];
              return [{ clientId: m.clientId, amount: received, thresholdAlertAt: Math.round(received * 0.25) }];
            })(),
          },
        },
      });
    }

    // Phase 4e — seeded documents (one version each; bytes are the
    // seed text). currentVersionId is set after the version row
    // exists, so the portal download serves these bytes.
    for (const d of seed.documents) {
      const bytes = Buffer.from(d.content, "utf8");
      const doc = await tx.document.create({
        data: {
          id: d.id, matterId: d.matterId, folder: d.folder,
          classification: d.classification, name: d.name,
          clientVisible: d.clientVisible, uploadedById: seedUuid("u-tremblay"),
        },
      });
      const version = await tx.documentVersion.create({
        data: {
          documentId: doc.id, version: 1,
          content: bytes as unknown as Uint8Array<ArrayBuffer>,
          sizeBytes: bytes.length, mimeType: d.mimeType,
          hash: createHash("sha256").update(bytes).digest("hex"),
          uploadedById: seedUuid("u-tremblay"),
        },
      });
      await tx.document.update({ where: { id: doc.id }, data: { currentVersionId: version.id } });
    }

    // Docket entries (charts + limitations + manual).
    const ruleRows = await tx.deadlineRule.findMany();
    const ruleByLine = new Map(ruleRows.map((r) => [`${r.jurisdiction}:${r.version}:${r.lineId}`, r.id]));
    for (const dl of seed.deadlines) {
      const matter = seed.matters.find((m) => m.id === dl.matterId) as { jurisdiction: string };
      const ruleId = dl.lineId ? ruleByLine.get(`${matter.jurisdiction}:2026.1:${dl.lineId}`) ?? null : null;
      await tx.docketEntry.create({
        data: {
          id: dl.id, matterId: dl.matterId, type: dl.source === "manual" ? "manual" : dl.source === "limitation" ? "limitation" : "procedural",
          title: dl.title, dueAt: new Date(dl.date), ruleId, ruleVersion: dl.ruleVersion,
          source: dl.source, calculation: dl.calculation as never, status: dl.status,
          clientVisible: dl.clientVisible, critical: dl.critical,
          discoveryDate: dl.discoveryDate ? new Date(dl.discoveryDate) : null,
        },
      });
    }

    // Phase 4d — seeded calendar activities (time blocks; no figure
    // impact — they never touch the finance or trust engines).
    for (const a of seed.calendarActivities) {
      await tx.calendarActivity.create({
        data: {
          id: a.id, organizationId: org.id, matterId: a.matterId,
          title: a.title, startsAt: new Date(a.startsAt), endsAt: new Date(a.endsAt),
          timezone: SEED_ORG.timezone, allDay: a.allDay, category: a.category,
          description: a.description, status: "scheduled",
          assigneeId: a.assigneeId, recurrenceRule: a.recurrenceRule,
        },
      });
    }

    // Time entries.
    for (const e of seed.timeEntries) {
      await tx.timeEntry.create({
        data: {
          id: e.id, matterId: e.matterId, userId: e.owner ?? null,
          date: new Date(e.date), hours: e.hours, activity: e.category,
          rate: e.rate ?? null, rateSource: e.rateSource ?? null,
          billable: e.status !== "Non-billable",
          status: e.status === "Billable" ? "billed" : "draft",
          billableStatus: e.status, billing: e.billing ?? "Unbilled",
          description: e.item ?? "", byArrangement: e.byArrangement ?? null,
          startMin: e.startMin ?? null, endMin: e.endMin ?? null,
        },
      });
    }

    // Expense entries.
    for (const ex of seed.expenseEntries) {
      await tx.expenseEntry.create({
        data: { id: ex.id, matterId: ex.matterId, date: new Date(ex.date), item: ex.item, amount: ex.amount, status: ex.status },
      });
    }

    // Invoices + items (total is derived from items — verified below).
    for (const inv of seed.invoices) {
      await tx.invoice.create({
        data: {
          id: inv.id, matterId: inv.matterId, clientId: seed.matters.find((m) => m.id === inv.matterId)?.clientId as string,
          number: inv.number, issuedAt: new Date(inv.date), dueAt: new Date(inv.dueDate), status: inv.status,
          items: {
            create: inv.lines.map((l) => ({
              timeEntryId: l.timeEntryId ?? null, expenseEntryId: l.expenseEntryId ?? null,
              description: l.description, amount: l.amount,
            })),
          },
        },
      });
    }

    // Payments.
    for (const p of seed.payments) {
      await tx.payment.create({
        data: { id: p.id, invoiceId: p.invoiceId, amount: p.amount, method: p.method, receivedAt: new Date(p.date) },
      });
    }

    // Trust transactions — the ledger. No balance is stored anywhere.
    for (const t of seed.trustTx) {
      await tx.trustTransaction.create({
        data: {
          id: t.id, trustAccountId: trustAccount.id, matterId: t.matterId, clientId: t.clientId,
          type: t.type, amount: t.amount, note: t.note, createdById: t.createdById, at: new Date(t.date),
        },
      });
    }

    // By-Law 9 ledger entries mirroring the seed trust rows (cents).
    if (ledgerReady && financialAccountId) {
      const clientName = new Map(seed.clients.map((c) => [c.id, c.name]));
      let chequeNo = 1000;
      for (const t of seed.trustTx) {
        const receipt = t.type === "Received" || t.type === "Replenished";
        await tx.trustLedgerEntry.create({
          data: {
            organizationId: org.id, financialAccountId,
            clientId: t.clientId, matterId: t.matterId,
            direction: receipt ? "receipt" : "disbursement",
            entryKind: receipt ? "receipt" : "disbursement",
            amountCents: BigInt(t.amount) * 100n,
            method: "cheque", documentNumber: String(chequeNo++),
            counterpartyName: receipt ? (clientName.get(t.clientId) ?? "Client") : "Harbour Law General Account",
            counterpartyType: receipt ? "client" : "firm_general",
            purposeCode: receipt ? "retainer" : "fees",
            purposeDetail: t.note, receivedAt: receipt ? new Date(t.date) : null,
            valueDate: new Date(t.date), legacyTrustTransactionId: t.id,
            attestationLegalFunds: receipt, postedById: t.createdById,
          },
        });
      }
    }

    // Audit the seed load itself.
    await writeAuditEvent(tx, {
      organizationId: org.id, actorId: null, action: "seed.load",
      entityType: "Organization", entityId: org.id,
      after: { matters: seed.matters.length, users: seed.users.length, note: "Canonical seed loaded (demo data)" },
    });
  }, { timeout: 60_000 });

  // ---- Re-assert from the DATABASE (not the in-memory seed object) ----
  console.log("Reconciling from the database...");
  const matters = await db.matter.findMany({ where: { organizationId: SEED_ORG.id } });
  const entries = await db.timeEntry.findMany({ where: { matter: { organizationId: SEED_ORG.id } } });
  const invoices = await db.invoice.findMany({ where: { matter: { organizationId: SEED_ORG.id } }, include: { items: true } });
  const payments = await db.payment.findMany({ where: { invoice: { matter: { organizationId: SEED_ORG.id } } } });
  const trustTx = await db.trustTransaction.findMany({ where: { trustAccount: { organizationId: SEED_ORG.id } } });

  const engineEntries = entries.map((e) => ({
    matterId: e.matterId, date: e.date.toISOString().slice(0, 10), category: e.activity,
    hours: Number(e.hours), status: e.billableStatus as "Billable" | "Unbilled" | "Non-billable",
    billing: e.billing, owner: e.userId ?? undefined,
    rate: e.rate ?? undefined, rateSource: e.rateSource ?? undefined,
  }));
  const engineInvoices = invoices.map((i) => ({
    matterId: i.matterId, total: i.items.reduce((a, it) => a + it.amount, 0), status: i.status,
  }));
  const enginePayments = payments.map((p) => ({ amount: p.amount }));
  const engineTrust = trustTx.map((t) => ({ matterId: t.matterId as string, type: t.type, amount: t.amount }));

  // Invoice totals must equal their items (derived, never stored).
  for (const inv of invoices) {
    const sum = inv.items.reduce((a, it) => a + it.amount, 0);
    const seedInv = seed.invoices.find((s) => s.id === inv.id);
    assertEq(`invoice ${inv.number} items sum to its total`, sum, seedInv?.total ?? -1);
  }

  const totals = firmTotals(
    matters.map((m) => ({ id: m.id, budget: m.budget, feeArrangement: m.feeArrangement })),
    engineEntries, engineInvoices, enginePayments, engineTrust,
  );
  assertEq("matters", matters.length, EXPECTED_SEED.matters);
  assertEq("billed", totals.billed, EXPECTED_SEED.billed);
  assertEq("unbilled", totals.unbilled, EXPECTED_SEED.unbilled);
  assertEq("total work value (billed + unbilled)", totals.totalWorkValue, EXPECTED_SEED.totalWorkValue);
  assertEq("collected", totals.collected, EXPECTED_SEED.collected);
  assertEq("outstanding", totals.outstanding, EXPECTED_SEED.outstanding);
  assertEq("invoiced (collected + outstanding)", totals.invoiced, EXPECTED_SEED.invoiced);
  assertEq("invoiced = billed", totals.invoiced, totals.billed);
  assertEq("trust received", totals.trust.received, EXPECTED_SEED.trustReceived);
  assertEq("trust used", totals.trust.used, EXPECTED_SEED.trustUsed);
  assertEq("trust balance (received − used)", totals.trust.balance, EXPECTED_SEED.trustBalance);
  assertEq("recorded hours", totals.recordedHours, EXPECTED_SEED.recordedHours);
  assertEq("non-billable hours", totals.nonBillHours, EXPECTED_SEED.nonBillHours);
  assertEq("utilisation %", totals.utilization, EXPECTED_SEED.utilization);

  for (const [matterId, want] of Object.entries(EXPECTED_SEED.perMatter)) {
    const m = matters.find((x) => x.id === matterId) as { budget: number; feeArrangement: string };
    const f = matterFinance(
      { id: matterId, budget: m.budget, feeArrangement: m.feeArrangement },
      engineEntries, engineInvoices, engineTrust,
    );
    assertEq(`${matterId} billed`, f.billed, want.billed);
    assertEq(`${matterId} unbilled`, f.unbilled, want.unbilled);
    assertEq(`${matterId} trust balance`, f.trust.balance, want.trust);
    assertEq(`${matterId} recorded hours`, f.hours, want.hours);
    void retainerSummary;
  }

  console.log("Seed reconciles. Demo sign-in: any seed user (firm users @harbourlaw.example; client users mei.chen@example.ca and harpreet.singh@example.ca)");
  console.log(`Demo password: ${SEED_PASSWORD === "onedocket-demo-2026" ? "onedocket-demo-2026 (default — DEMO ONLY)" : "(from SEED_USER_PASSWORD)"}`);
  console.log("Firm users must enrol MFA on first sign-in.");
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await db.$disconnect();
  });
