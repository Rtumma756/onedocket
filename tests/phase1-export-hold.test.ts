// SecurCase Phase 1 Slice C (19 + 5) — scanning, legal hold/retention,
// firm export, backup/restore drill. Unit tests always run; integration
// tests run against REAL local Postgres (TEST_DATABASE_URL, scratch —
// never production) and are skipped when it is not set.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import {
  BASIC_SCREENING_LABEL, EICAR_TEST_STRING, basicScreen, listQuarantine,
  releaseQuarantine, screenUpload,
} from "../src/lib/services/scan";
import { downloadDocumentVersion, uploadDocument } from "../src/lib/services/documents";
import { addIntakeDocument, downloadIntakeDocument, uploadEngagementLetter } from "../src/lib/services/intake";
import {
  assertTrustRecordDeletable, createRetentionPolicy, holdMatches, placeHold,
  purgeDocumentVersion, releaseHold, retentionSweep,
} from "../src/lib/services/holds";
import {
  buildStoredZip, collectFirmExport, downloadFirmExport, paginateAudit,
  parseStoredZip, requestFirmExport, scrubSecrets, verifyExportPackage,
} from "../src/lib/services/export";
import { restoreDrillFromPackage } from "../src/lib/services/restore";

// ---------- Unit ----------

describe("phase1 scan — basic screening (unit)", () => {
  it("EICAR signature is quarantined, labelled basic screening only", () => {
    const r = basicScreen(Buffer.from(EICAR_TEST_STRING), { name: "test.txt", mimeType: "text/plain" });
    expect(r.status).toBe("quarantined");
    expect(r.engine).toBe("basic-screening");
    expect(r.simulated).toBe(false);
    expect(r.label).toBe("Basic screening only — not antivirus");
    expect(r.findings.join(" ")).toMatch(/EICAR/);
  });

  it("MIME/extension mismatch is quarantined (text claiming to be PDF)", () => {
    const r = basicScreen(Buffer.from("just some text"), { name: "claim.pdf", mimeType: "application/pdf" });
    expect(r.status).toBe("quarantined");
    expect(r.findings.join(" ")).toMatch(/mismatch/i);
  });

  it("clean text and real PDF header pass, labelled basic", () => {
    const txt = basicScreen(Buffer.from("hello firm"), { name: "note.txt", mimeType: "text/plain" });
    expect(txt.status).toBe("clean");
    expect(txt.detail).toContain(BASIC_SCREENING_LABEL);
    const pdf = basicScreen(Buffer.from("%PDF-1.7\nbody"), { name: "claim.pdf", mimeType: "application/pdf" });
    expect(pdf.status).toBe("clean");
    expect(pdf.detectedType).toBe("pdf");
  });

  it("executable and script content are flagged in a document upload", () => {
    expect(basicScreen(Buffer.from("MZ\x90\x00binary"), { name: "doc.pdf", mimeType: "application/pdf" }).status)
      .toBe("quarantined");
    expect(basicScreen(Buffer.from("#!/bin/sh\nrm -rf /"), { name: "note.txt", mimeType: "text/plain" }).status)
      .toBe("quarantined");
    expect(basicScreen(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]), { name: "x.docx", mimeType: "application/octet-stream" }).status)
      .toBe("quarantined");
  });

  it("external scanner adapter: fail-closed on error, verdicts honoured", async () => {
    const env = { SCAN_SERVICE_URL: "https://scanner.example/scan" };
    const bytes = Buffer.from("clean text");
    const input = { name: "a.txt", mimeType: "text/plain" };
    const down = await screenUpload(bytes, input, {
      env, fetchFn: async () => { throw new Error("connection refused"); },
    });
    expect(down.status).toBe("error"); // quarantined fail-closed, never clean
    expect(down.detail).toMatch(/fail-closed/);
    const infected = await screenUpload(bytes, input, {
      env, fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ verdict: "infected" }) }),
    });
    expect(infected.status).toBe("quarantined");
    expect(infected.engine).toBe("external-scanner");
    const clean = await screenUpload(bytes, input, {
      env, fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ verdict: "clean" }) }),
    });
    expect(clean.status).toBe("clean");
    // No scanner configured: basic screening only, honestly labelled.
    const basic = await screenUpload(bytes, input, { env: {} });
    expect(basic.engine).toBe("basic-screening");
    expect(basic.label).toBe(BASIC_SCREENING_LABEL);
  });
});

describe("phase1 export — zip, pagination, scrub (unit)", () => {
  it("stored ZIP round-trips and CRC tampering is refused", () => {
    const zip = buildStoredZip([
      { name: "a.json", data: Buffer.from('{"x":1}') },
      { name: "files/doc.txt", data: Buffer.from("hello") },
    ]);
    const parsed = parseStoredZip(zip);
    expect(parsed.get("a.json")?.toString()).toBe('{"x":1}');
    expect(parsed.get("files/doc.txt")?.toString()).toBe("hello");
    const tampered = Buffer.from(zip);
    const idx = tampered.indexOf("hello");
    tampered[idx] = 0x48;
    expect(() => parseStoredZip(tampered)).toThrow(/CRC/);
  });

  it("audit pagination walks beyond the old 10k cap", async () => {
    const total = 25_001;
    const rows = Array.from({ length: total }, (_, i) => ({ id: String(i).padStart(8, "0") }));
    let calls = 0;
    const all = await paginateAudit(async (cursor, take) => {
      calls++;
      const start = cursor ? Number(cursor) + 1 : 0;
      return rows.slice(start, start + take);
    }, 1000);
    expect(all.length).toBe(total);
    expect(calls).toBe(26);
  });

  it("secret keys are scrubbed recursively", () => {
    const scrubbed = scrubSecrets({
      name: "x", passwordHash: "p", nested: [{ mfaSecret: "m", keep: 1, payload: { token: "t" } }],
    }) as Record<string, unknown>;
    expect(JSON.stringify(scrubbed)).not.toContain("passwordHash");
    expect(JSON.stringify(scrubbed)).not.toContain("mfaSecret");
    expect(JSON.stringify(scrubbed)).toContain("keep");
  });

  it("hold scope matching: org/matter/client/document", () => {
    const base = { status: "active" };
    expect(holdMatches({ ...base, matterId: null, scope: { type: "org" } }, { matterId: "m1" })).toBe(true);
    expect(holdMatches({ ...base, matterId: "m1", scope: { type: "matter" } }, { matterId: "m2" })).toBe(false);
    expect(holdMatches({ ...base, matterId: null, scope: { type: "client", clientId: "c1" } }, { clientId: "c1" })).toBe(true);
    expect(holdMatches({ ...base, matterId: "m1", scope: { type: "document", documentId: "d1" } }, { matterId: "m1", documentId: "d2" })).toBe(false);
    expect(holdMatches({ status: "released", matterId: null, scope: { type: "org" } }, {})).toBe(false);
  });
});

// ---------- Integration (real Postgres, scratch DB) ----------

const TEST_DB = process.env.TEST_DATABASE_URL;
const db = TEST_DB ? new PrismaClient({ datasources: { db: { url: TEST_DB } } }) : null;

describe.skipIf(!TEST_DB)("phase1 export/hold — integration (real Postgres)", () => {
  const suffix = randomUUID().slice(0, 8);
  const SECRETS = [
    `SECRET_PW_HASH_${suffix}`, `SECRET_MFA_${suffix}`, `SECRET_API_KEY_HASH_${suffix}`,
    `SECRET_WEBHOOK_${suffix}`, `SECRET_CALENDAR_${suffix}`, `SECRET_EMAIL_PAYLOAD_${suffix}`,
  ];
  let orgA = "", orgB = "", ownerA = "", lawyerA = "", clientUserA = "", ownerB = "";
  let clientA = "", matterA = "", intakeId = "";
  const actor = (userId: string, organizationId: string, roles: string[]) => ({ userId, organizationId, roles });
  const owner = () => actor(ownerA, orgA, ["Firm Owner"]);
  const lawyer = () => actor(lawyerA, orgA, ["Lawyer"]);

  beforeAll(async () => {
    const env = { ...process.env, DATABASE_URL: TEST_DB as string };
    execSync("npx prisma migrate deploy", { cwd: process.cwd(), env, stdio: "pipe" });

    const mkUser = async (orgId: string, roleName: string, label: string, extra: object = {}) => {
      const role = await db!.role.create({ data: { organizationId: orgId, name: roleName, builtIn: true } });
      const user = await db!.user.create({
        data: {
          organizationId: orgId, name: `${label} ${suffix}`,
          email: `${label}-${suffix}@phase1c.example`, passwordHash: "x", status: "active", ...extra,
        },
      });
      await db!.userRole.create({ data: { userId: user.id, roleId: role.id } });
      return user.id;
    };

    const a = await db!.organization.create({ data: { name: `Phase1C A ${suffix}` } });
    const b = await db!.organization.create({ data: { name: `Phase1C B ${suffix}` } });
    orgA = a.id; orgB = b.id;
    ownerA = await mkUser(orgA, "Firm Owner", "owner-a", {
      passwordHash: SECRETS[0], mfaSecret: SECRETS[1], mfaEnabled: true,
    });
    lawyerA = await mkUser(orgA, "Lawyer", "lawyer-a");
    clientUserA = await mkUser(orgA, "External Client", "client-a");
    ownerB = await mkUser(orgB, "Firm Owner", "owner-b");

    const client = await db!.client.create({
      data: { organizationId: orgA, type: "individual", name: `Client Alpha ${suffix}`, userId: clientUserA },
    });
    clientA = client.id;
    const matter = await db!.matter.create({
      data: {
        organizationId: orgA, reference: `OD-C-${suffix}`, clientId: clientA,
        title: `Alpha Matter ${suffix}`, responsibleLawyerId: lawyerA, status: "open",
      },
    });
    matterA = matter.id;
    await db!.client.create({ data: { organizationId: orgB, type: "individual", name: `Client Beta ${suffix}` } });

    // Trust + billing rows (export/restore + By-Law 9 compatibility).
    const trust = await db!.trustAccount.create({ data: { organizationId: orgA, name: "Trust" } });
    await db!.trustTransaction.create({
      data: { trustAccountId: trust.id, matterId: matterA, clientId: clientA, type: "Received", amount: 5000, createdById: ownerA },
    });
    const invoice = await db!.invoice.create({
      data: { matterId: matterA, clientId: clientA, number: `INV-C-${suffix}`, status: "Sent" },
    });
    await db!.invoiceItem.create({ data: { invoiceId: invoice.id, description: "Fees", amount: 1000 } });
    await db!.payment.create({ data: { invoiceId: invoice.id, amount: 1000, method: "E-transfer", receivedAt: new Date() } });

    // Planted secrets that must never appear in an export package.
    await db!.apiCredential.create({
      data: {
        organizationId: orgA, createdById: ownerA, name: "k", prefix: "sc_live_x",
        keyHash: SECRETS[2], scopes: ["matters:read"],
      },
    });
    await db!.webhookSubscription.create({
      data: {
        organizationId: orgA, createdById: ownerA, name: "w", url: "https://example.com/hook",
        eventTypes: ["matter.created"], secretEncrypted: SECRETS[3],
      },
    });
    await db!.calendarConnection.create({
      data: {
        organizationId: orgA, userId: ownerA, provider: "ics", status: "connected",
        encryptedTokens: SECRETS[4],
      },
    });
    await db!.emailDelivery.create({
      data: {
        organizationId: orgA, recipientEmail: "x@example.com", template: "notification",
        subject: "hi", status: "no_provider", payload: { token: SECRETS[5] },
      },
    });

    const intake = await db!.intakeRequest.create({
      data: {
        organizationId: orgA, clientId: clientA, userId: clientUserA,
        title: "Intake alpha", description: "x".repeat(30), status: "accepted",
      },
    });
    intakeId = intake.id;
  }, 300_000);

  afterAll(async () => { await db?.$disconnect(); });

  it("EICAR upload quarantined, download blocked 403-style, owner release audited", async () => {
    const up = await uploadDocument(db!, owner(), {
      matterId: matterA, name: "eicar.txt", classification: "Disclosure", clientVisible: true,
      bytes: Buffer.from(EICAR_TEST_STRING), mimeType: "text/plain",
    });
    expect(up.version.scanStatus).toBe("quarantined");
    expect(up.version.scanProvider).toBe("basic-screening");
    expect(up.version.scanDetail).toContain(BASIC_SCREENING_LABEL);
    const doc = await db!.document.findUniqueOrThrow({ where: { id: up.documentId } });
    expect(doc.clientVisible).toBe(false); // never client-visible while quarantined
    await expect(downloadDocumentVersion(db!, lawyer(), up.documentId))
      .rejects.toThrow(/quarantined.*Basic screening only — not antivirus/s);
    await expect(downloadDocumentVersion(db!, owner(), up.documentId)).rejects.toThrow(/quarantined/);
    // Lawyer cannot release; owner can, audited.
    await expect(releaseQuarantine(db!, lawyer(), "document-version", up.version.id))
      .rejects.toThrow(/Firm Owner/);
    const queue = await listQuarantine(db!, owner());
    expect(queue.some((q) => q.id === up.version.id)).toBe(true);
    await releaseQuarantine(db!, owner(), "document-version", up.version.id, "EICAR test file, reviewed");
    const audit = await db!.auditEvent.findFirst({
      where: { organizationId: orgA, action: "document.quarantine_release", entityId: up.documentId },
    });
    expect(audit).not.toBeNull();
    expect(JSON.stringify(audit!.after)).toContain(BASIC_SCREENING_LABEL);
    const dl = await downloadDocumentVersion(db!, lawyer(), up.documentId);
    expect(dl?.version.scanStatus).toBe("clean");
  });

  it("MIME mismatch quarantined; clean text/pdf pass; legacy row downloads labelled", async () => {
    const bad = await uploadDocument(db!, owner(), {
      matterId: matterA, name: "fake.pdf", bytes: Buffer.from("not a pdf"), mimeType: "application/pdf",
    });
    expect(bad.version.scanStatus).toBe("quarantined");
    const txt = await uploadDocument(db!, owner(), {
      matterId: matterA, name: "note.txt", bytes: Buffer.from("clean note"), mimeType: "text/plain",
    });
    expect(txt.version.scanStatus).toBe("clean");
    const pdf = await uploadDocument(db!, owner(), {
      matterId: matterA, name: "claim.pdf", bytes: Buffer.from("%PDF-1.7\nbody"), mimeType: "application/pdf",
    });
    expect(pdf.version.scanStatus).toBe("clean");
    // Legacy unscanned row (pre-Slice-C): download allowed, labelled.
    const legacyDoc = await db!.document.create({
      data: { matterId: matterA, name: "legacy.txt", uploadedById: ownerA },
    });
    const legacyVersion = await db!.documentVersion.create({
      data: {
        documentId: legacyDoc.id, version: 1, content: Buffer.from("old file") as never,
        sizeBytes: 8, mimeType: "text/plain", uploadedById: ownerA,
      },
    });
    expect(legacyVersion.scanStatus).toBe("legacy_unscanned");
    await db!.document.update({ where: { id: legacyDoc.id }, data: { currentVersionId: legacyVersion.id } });
    const dl = await downloadDocumentVersion(db!, owner(), legacyDoc.id);
    expect(dl?.version.scanStatus).toBe("legacy_unscanned");
    expect(dl?.version.scanLabel).toBe(BASIC_SCREENING_LABEL);
  });

  it("intake + engagement letter screening: quarantined blocked, letter not designated", async () => {
    const clientActor = actor(clientUserA, orgA, ["External Client"]);
    const openIntake = await db!.intakeRequest.create({
      data: {
        organizationId: orgA, clientId: clientA, userId: clientUserA,
        title: "Intake open", description: "x".repeat(30), status: "submitted",
      },
    });
    const doc = await addIntakeDocument(db!, clientActor, openIntake.id, {
      name: "evil.txt", mimeType: "text/plain", bytes: Buffer.from(EICAR_TEST_STRING),
    });
    expect(doc.scanStatus).toBe("quarantined");
    await expect(downloadIntakeDocument(db!, owner(), doc.id)).rejects.toThrow(/quarantined/);
    const { intake, document: letter } = await uploadEngagementLetter(db!, lawyer(), intakeId, {
      name: "letter.pdf", mimeType: "application/pdf", bytes: Buffer.from("not a pdf"),
    });
    expect(letter.scanStatus).toBe("quarantined");
    expect(intake.engagementDocumentId).not.toBe(letter.id);
  });

  it("legal hold blocks purge + sweep skips held; release audited; trust class >=10y", async () => {
    const up = await uploadDocument(db!, owner(), {
      matterId: matterA, name: "held.txt", bytes: Buffer.from("held content"), mimeType: "text/plain",
    });
    // Backdate so a 1-day Document policy would catch it.
    await db!.document.update({
      where: { id: up.documentId }, data: { updatedAt: new Date(Date.now() - 30 * 86_400_000) },
    });
    await createRetentionPolicy(db!, owner(), {
      name: `Docs 1d ${suffix}`, entityType: "Document", retainDays: 1, action: "delete",
    });
    // By-Law 9 compatibility: trust class with 10y+ period, no schema change.
    const trustPolicy = await createRetentionPolicy(db!, owner(), {
      name: `Trust 10y ${suffix}`, entityType: "TrustTransaction", retainDays: 3650 + 365, action: "review",
    });
    expect(trustPolicy.retainDays).toBeGreaterThanOrEqual(3650);

    const hold = await placeHold(db!, owner(), {
      name: `Hold ${suffix}`, reason: "Litigation", scopeType: "matter", matterId: matterA,
    });
    await expect(purgeDocumentVersion(db!, owner(), up.version.id)).rejects.toThrow(/legal hold/i);
    await expect(assertTrustRecordDeletable(db!, owner(), { matterId: matterA, clientId: clientA }))
      .rejects.toThrow(/legal hold/i);
    const sweep = await retentionSweep(db!, owner());
    expect(sweep.label).toMatch(/Report only/);
    expect(sweep.skippedHeld.some((c) => c.entityId === up.documentId)).toBe(true);
    expect(sweep.candidates.some((c) => c.entityId === up.documentId)).toBe(false);
    // Sweep never deletes, even with action=delete on the policy.
    expect(await db!.documentVersion.findUnique({ where: { id: up.version.id } })).not.toBeNull();

    await releaseHold(db!, owner(), hold.id);
    const releaseAudit = await db!.auditEvent.findFirst({
      where: { organizationId: orgA, action: "legal_hold.release", entityId: hold.id },
    });
    expect(releaseAudit).not.toBeNull();
    await purgeDocumentVersion(db!, owner(), up.version.id);
    expect(await db!.documentVersion.findUnique({ where: { id: up.version.id } })).toBeNull();
  });

  it("firm export: manifest hashes verify, secrets absent, tenant isolation", async () => {
    await expect(requestFirmExport(db!, lawyer())).rejects.toThrow(/Firm Owner/);
    const { job, manifest } = await requestFirmExport(db!, owner());
    expect(job.status).toBe("completed");
    expect(manifest).not.toBeNull();
    expect(manifest!.counts.clients).toBe(1);
    expect(manifest!.counts.trustTransactions).toBe(1);
    expect(manifest!.trustProductionPackage.included).toContain("trust_transactions.json");
    expect(manifest!.excludedSecrets.join(" ")).toContain("passwordHash");

    const { zip } = await downloadFirmExport(db!, owner(), job.id);
    const verified = verifyExportPackage(zip);
    expect(verified.manifest.organization.id).toBe(orgA);
    const whole = zip.toString("latin1");
    for (const secret of SECRETS) {
      expect(whole).not.toContain(secret);
    }
    expect(whole).toContain(`Alpha Matter ${suffix}`);
    expect(whole).not.toContain(`Client Beta ${suffix}`);

    // Cross-tenant: firm B's export contains none of firm A's records,
    // and B cannot download A's job.
    const pkgB = await collectFirmExport(db!, actor(ownerB, orgB, ["Firm Owner"]));
    expect(pkgB.zip.toString("latin1")).not.toContain(`Alpha Matter ${suffix}`);
    await expect(downloadFirmExport(db!, actor(ownerB, orgB, ["Firm Owner"]), job.id))
      .rejects.toThrow(/does not exist/);
    const backup = await db!.backupRun.findFirst({
      where: { organizationId: orgA, kind: "export_snapshot", status: "completed" },
    });
    expect(backup?.checksum).toBeTruthy();
  });

  // QA MED-2 (probe P08): quarantined bytes (intake evil.txt EICAR +
  // quarantined engagement letter from earlier tests) must not ride
  // along in the default export; owner opt-in segregates+labels them.
  it("export withholds quarantined bytes by default; owner opt-in segregates under quarantine/", async () => {
    const pkg = await collectFirmExport(db!, owner());
    // The only EICAR bytes in the default package are the document
    // the owner RELEASED from quarantine earlier (now clean); the
    // still-quarantined intake copy must be absent.
    const eicarEntries = pkg.entries
      .filter((e) => e.data.includes(Buffer.from(EICAR_TEST_STRING, "latin1")))
      .map((e) => e.name);
    expect(eicarEntries).toHaveLength(1);
    expect(eicarEntries[0]).toMatch(/^files\/documents\/.+\/v1-eicar\.txt$/);
    expect(pkg.manifest.quarantined.included).toBe(false);
    expect(pkg.manifest.quarantined.withheld.length).toBeGreaterThanOrEqual(2);
    const withheldNames = pkg.manifest.quarantined.withheld.map((w) => w.name);
    expect(withheldNames).toContain("evil.txt");
    expect(withheldNames).toContain("letter.pdf");
    for (const w of pkg.manifest.quarantined.withheld) {
      expect(w.reason).toMatch(/Bytes withheld/);
      expect(w.fileEntry).toBeNull();
      expect(w.scanStatus).toBe("quarantined");
    }
    expect(pkg.manifest.counts.quarantinedWithheld).toBe(pkg.manifest.quarantined.withheld.length);
    expect(pkg.manifest.counts.quarantinedIncluded).toBe(0);
    expect(pkg.manifest.completeness).toMatch(/withheld/);
    // No quarantined entry hides under files/; metadata marks withheld.
    expect(pkg.entries.some((e) => e.name.includes("evil.txt"))).toBe(false);
    const intakeJson = JSON.parse(
      pkg.entries.find((e) => e.name === "intake_documents.json")!.data.toString("utf8"),
    ) as { name: string; bytesWithheld: boolean; fileEntry: string | null; withheldReason?: string }[];
    const evil = intakeJson.find((d) => d.name === "evil.txt")!;
    expect(evil.bytesWithheld).toBe(true);
    expect(evil.fileEntry).toBeNull();
    expect(evil.withheldReason).toMatch(/Bytes withheld/);
    // Package still verifies against its manifest.
    expect(verifyExportPackage(pkg.zip).manifest.quarantined.withheld.length)
      .toBe(pkg.manifest.quarantined.withheld.length);

    // Explicit Firm Owner opt-in: segregated, labelled, warned.
    const pkgQ = await collectFirmExport(db!, owner(), { includeQuarantined: true });
    const eicarQ = pkgQ.entries
      .filter((e) => e.data.includes(Buffer.from(EICAR_TEST_STRING, "latin1")))
      .map((e) => e.name);
    expect(eicarQ.some((n) => /^quarantine\/intake\/.+-QUARANTINED-evil\.txt$/.test(n))).toBe(true);
    expect(pkgQ.manifest.quarantined.included).toBe(true);
    expect(pkgQ.manifest.quarantined.withheld).toEqual([]);
    expect(pkgQ.manifest.quarantined.includedEntries.length).toBeGreaterThanOrEqual(2);
    for (const inc of pkgQ.manifest.quarantined.includedEntries) {
      expect(inc.fileEntry).toMatch(/^quarantine\//);
      expect(inc.fileEntry).toContain("QUARANTINED-");
      expect(inc.reason).toMatch(/explicit Firm Owner opt-in/);
    }
    expect(pkgQ.entries.some((e) => e.name === "quarantine/QUARANTINE-WARNING.txt")).toBe(true);
    expect(pkgQ.entries.some((e) => e.name.startsWith("files/") && e.name.includes("evil.txt"))).toBe(false);
    expect(verifyExportPackage(pkgQ.zip).manifest.quarantined.included).toBe(true);

    // Opt-in is owner-only and carries from request to download.
    await expect(requestFirmExport(db!, lawyer(), { includeQuarantined: true }))
      .rejects.toThrow(/Firm Owner/);
    const { job } = await requestFirmExport(db!, owner(), { includeQuarantined: true });
    const { zip, manifest } = await downloadFirmExport(db!, owner(), job.id);
    expect(manifest.quarantined.included).toBe(true);
    const downloaded = [...parseStoredZip(zip).entries()]
      .filter(([, data]) => data.includes(Buffer.from(EICAR_TEST_STRING, "latin1")))
      .map(([name]) => name);
    expect(downloaded.some((n) => n.startsWith("quarantine/"))).toBe(true);
    const audit = await db!.auditEvent.findFirst({
      where: { organizationId: orgA, action: "export.download", entityId: job.id },
      orderBy: { at: "desc" },
    });
    expect(JSON.stringify(audit!.after)).toContain('"includeQuarantined":true');
  });

  it("restore drill into new synthetic org; tampered package refused", async () => {
    const pkg = await collectFirmExport(db!, owner());
    const before = await db!.matter.count({ where: { organizationId: orgA } });
    const result = await restoreDrillFromPackage(db!, owner(), pkg.zip);
    expect(result.verified).toBe(true);
    expect(result.newOrganizationId).not.toBe(orgA);
    expect(result.counts.clients).toBe(pkg.manifest.counts.clients);
    expect(result.counts.matters).toBe(pkg.manifest.counts.matters);
    expect(result.counts.documents).toBe(pkg.manifest.counts.documents);
    expect(result.counts.trustTransactions).toBe(pkg.manifest.counts.trustTransactions);
    expect(result.counts.auditEvents).toBe(pkg.manifest.counts.auditEvents);
    // Source firm untouched; restored users cannot sign in.
    expect(await db!.matter.count({ where: { organizationId: orgA } })).toBe(before);
    const restoredUser = await db!.user.findFirst({ where: { organizationId: result.newOrganizationId } });
    expect(restoredUser?.passwordHash).toBe("RESTORE_DRILL_NO_LOGIN");
    expect(restoredUser?.status).toBe("suspended");
    const run = await db!.backupRun.findUniqueOrThrow({ where: { id: result.backupRunId } });
    expect(run.kind).toBe("restore_drill");
    expect(run.status).toBe("completed");

    // Tamper: rebuild the ZIP with altered clients.json — manifest
    // sha256 no longer matches, drill must refuse before writing.
    const files = parseStoredZip(pkg.zip);
    const entries = [...files.entries()].map(([name, data]) => ({
      name,
      data: name === "clients.json"
        ? Buffer.from(data.toString("utf8").replace("Client Alpha", "Client Omega"))
        : data,
    }));
    const tampered = buildStoredZip(entries);
    await expect(restoreDrillFromPackage(db!, owner(), tampered)).rejects.toThrow(/sha256|tampered/);
    const failedRun = await db!.backupRun.findFirst({
      where: { organizationId: orgA, kind: "restore_drill", status: "failed" },
      orderBy: { createdAt: "desc" },
    });
    expect(failedRun).not.toBeNull();
  });
});
