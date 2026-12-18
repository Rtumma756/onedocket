// SecurCase Phase 1 Slice C (19) — firm export & logical backup.
//
// The export is a single stored (uncompressed) ZIP built by hand — no
// new dependency, free tier. It contains a JSON manifest (counts,
// sha256 per file, completeness statement, excluded-secrets list),
// JSON + CSV per entity, and document bytes as separate entries.
//
// Secrets are NEVER exported: password hashes, MFA secrets, token
// hashes, API key hashes, webhook secrets, encrypted calendar tokens
// and email payloads are excluded by explicit field selection plus a
// recursive scrub of audit JSON. The manifest lists what was excluded.
//
// Quarantined bytes (QA MED-2): document/intake versions whose scan
// status blocks download (quarantined/error/pending/flagged) are
// EXCLUDED from the package by default — metadata stays, bytes do
// not, and the manifest lists every withheld entry with its reason.
// A Firm Owner may explicitly opt in (includeQuarantined) for a
// forensic copy; those bytes are segregated under quarantine/ with
// a QUARANTINE-WARNING.txt and labelled in the manifest, never mixed
// into files/ unmarked.
//
// Honest limits, labelled in UI/manifest: packages over ~40 MB fail
// with split-export guidance (free-tier limit); the package is
// generated when downloaded (the ExportJob records the request,
// manifest, size and checksum of the last generation); this is an
// application-level export snapshot, NOT a managed PITR backup.
// Provider (hosting/database) backup settings cannot be verified from
// this repo — they are unevidenced until someone with provider access
// checks them. Do not claim provider backup.
import { createHash } from "node:crypto";
import { writeAuditEvent } from "../audit";
import { ValidationError, type Actor, type Db } from "../access";
import { BASIC_SCREENING_LABEL, isDownloadBlockedScanStatus } from "./scan";
import { holdMatches, parseHoldScope, requireFirmOwner } from "./holds";
import { ledgerAvailable, slice2Available } from "./trust-ledger";

export const EXPORT_MAX_BYTES = 40 * 1024 * 1024; // ~40 MB free-tier guard
import { BACKUP_HONESTY_LABEL } from "../screening-labels";
export { BACKUP_HONESTY_LABEL } from "../screening-labels";
export const EXCLUDED_SECRETS = [
  "users.passwordHash", "users.mfaSecret", "sessions.tokenHash",
  "mfa_backup_codes.codeHash", "verification_tokens.tokenHash",
  "api_credentials.keyHash", "webhook_subscriptions.secretEncrypted",
  "calendar_connections.encryptedTokens", "connect_webhook_subscriptions.clientStateHash",
  "connect_oauth_states.stateHash", "connect_oauth_states.codeVerifierEncrypted",
  "email_deliveries.payload", "web_authn_credentials.publicKey",
] as const;

const SECRET_KEYS = new Set([
  "passwordHash", "mfaSecret", "tokenHash", "codeHash", "keyHash",
  "secretEncrypted", "encryptedTokens", "clientStateHash", "stateHash",
  "codeVerifierEncrypted", "publicKey", "payload",
]);

/** Recursively drop secret-bearing keys (audit before/after JSON etc.). */
export function scrubSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrubSecrets);
  if (value && typeof value === "object" && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEYS.has(k)) continue;
      out[k] = scrubSecrets(v);
    }
    return out;
  }
  return value;
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

// ---------- Stored ZIP writer/reader (no compression, CRC32) ----------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const b of data) crc = CRC_TABLE[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipEntry { name: string; data: Buffer }

function dosDateTime(d: Date): { time: number; date: number } {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

export function buildStoredZip(entries: ZipEntry[], when = new Date()): Buffer {
  const { time, date } = dosDateTime(when);
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, entry.data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + entry.data.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

/** Parse a stored ZIP, verifying CRC32 + sizes. Throws on anything
 *  corrupt, compressed, duplicated or path-traversing. */
export function parseStoredZip(buffer: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let pos = 0;
  while (pos + 4 <= buffer.length) {
    const sig = buffer.readUInt32LE(pos);
    if (sig === 0x02014b50 || sig === 0x06054b50) break; // central directory / end
    if (sig !== 0x04034b50) throw new ValidationError("Corrupt package: bad ZIP signature.");
    if (pos + 30 > buffer.length) throw new ValidationError("Corrupt package: truncated ZIP entry.");
    const method = buffer.readUInt16LE(pos + 8);
    const crc = buffer.readUInt32LE(pos + 14);
    const size = buffer.readUInt32LE(pos + 18);
    const nameLen = buffer.readUInt16LE(pos + 26);
    const extraLen = buffer.readUInt16LE(pos + 28);
    const nameStart = pos + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const dataEnd = dataStart + size;
    if (dataEnd > buffer.length) throw new ValidationError("Corrupt package: truncated file data.");
    const name = buffer.subarray(nameStart, nameStart + nameLen).toString("utf8");
    if (method !== 0) throw new ValidationError(`Unsupported package: entry "${name}" is compressed.`);
    if (name.includes("..") || name.startsWith("/") || name.includes("\\")) {
      throw new ValidationError(`Refusing package: unsafe entry name "${name}".`);
    }
    if (out.has(name)) throw new ValidationError(`Refusing package: duplicate entry "${name}".`);
    const data = Buffer.from(buffer.subarray(dataStart, dataEnd));
    if (crc32(data) !== crc) throw new ValidationError(`Corrupt package: CRC mismatch for "${name}".`);
    out.set(name, data);
    pos = dataEnd;
  }
  if (out.size === 0) throw new ValidationError("Corrupt package: no files found.");
  return out;
}

// ---------- CSV / JSON helpers ----------

export function toCsv(rows: Record<string, unknown>[], columns: string[]): string {
  const q = (v: unknown): string => {
    const s = v == null ? "" : v instanceof Date ? v.toISOString()
      : typeof v === "object" ? JSON.stringify(v) : String(v);
    return `"${s.replace(/"/g, '""')}"`;
  };
  return [columns.join(","), ...rows.map((r) => columns.map((c) => q(r[c])).join(","))].join("\n");
}

function jsonEntry(name: string, value: unknown): ZipEntry {
  return { name, data: Buffer.from(JSON.stringify(scrubSecrets(value), null, 2), "utf8") };
}

function safeFileName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "file";
}

/** Cursor-paginate audit events beyond any single-query cap (the old
 *  audit CSV route stopped at 10,000 rows). Generic over the page
 *  fetcher so the pagination logic is unit-testable. */
export async function paginateAudit<T extends { id: string }>(
  fetchPage: (cursorId: string | null, take: number) => Promise<T[]>,
  pageSize = 1000,
): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | null = null;
  for (;;) {
    const page = await fetchPage(cursor, pageSize);
    all.push(...page);
    if (page.length < pageSize) break;
    cursor = page[page.length - 1].id;
  }
  return all;
}

// ---------- Package collection ----------

export interface QuarantinedExportEntry {
  kind: "document_version" | "intake_document";
  id: string;
  documentId?: string;
  version?: number;
  name: string;
  scanStatus: string;
  scanDetail: string | null;
  sizeBytes: number | null;
  /** Why the bytes are not in files/ (withheld) or where they are
   *  segregated (included by explicit owner opt-in). */
  reason: string;
  fileEntry: string | null;
}

export interface ExportManifest {
  formatVersion: 1;
  kind: "firm_export";
  organization: { id: string; name: string };
  generatedAt: string;
  generatedBy: string;
  counts: Record<string, number>;
  files: { path: string; sizeBytes: number; sha256: string }[];
  completeness: string;
  excludedSecrets: string[];
  legalHolds: { active: number; released: number };
  scanLabel: string;
  backupLabel: string;
  sizeLimitBytes: number;
  trustProductionPackage: { included: string[]; note: string };
  /** QA MED-2: quarantined bytes are withheld by default and listed
   *  here; `included` is true only on explicit Firm Owner opt-in, in
   *  which case entries live under quarantine/, labelled. */
  quarantined: {
    included: boolean;
    withheld: QuarantinedExportEntry[];
    includedEntries: QuarantinedExportEntry[];
    note: string;
  };
}

export interface FirmExportPackage {
  manifest: ExportManifest;
  entries: ZipEntry[];
  zip: Buffer;
  checksum: string;
  rowCount: number;
}

export class ExportTooLargeError extends ValidationError {
  constructor(bytes: number) {
    super(
      `This firm's export would be about ${(bytes / 1024 / 1024).toFixed(1)} MB, over the ` +
      `${Math.round(EXPORT_MAX_BYTES / 1024 / 1024)} MB free-tier package limit. ` +
      `Split the export: archive or purge old document versions first (respecting legal holds), ` +
      `or export in parts by matter in a later round. Nothing was exported.`,
    );
    this.name = "ExportTooLargeError";
  }
}

export async function collectFirmExport(
  db: Db, actor: Actor,
  opts: { now?: Date; maxBytes?: number; includeQuarantined?: boolean } = {},
): Promise<FirmExportPackage> {
  requireFirmOwner(actor, "export firm data");
  const orgId = actor.organizationId;
  const now = opts.now ?? new Date();
  const maxBytes = opts.maxBytes ?? EXPORT_MAX_BYTES;
  const includeQuarantined = opts.includeQuarantined === true;
  const blockedStatuses = ["quarantined", "error", "pending", "flagged"];

  const org = await db.organization.findUnique({ where: { id: orgId } });
  if (!org) throw new ValidationError("Your firm record does not exist.");

  // Size guard before loading bytes into memory. Withheld
  // quarantined bytes do not count against the package limit.
  const [versionBytes, intakeBytes] = await Promise.all([
    db.documentVersion.aggregate({
      where: {
        document: { matter: { organizationId: orgId } },
        ...(includeQuarantined ? {} : { scanStatus: { notIn: blockedStatuses } }),
      },
      _sum: { sizeBytes: true },
    }),
    db.intakeDocument.aggregate({
      where: {
        intakeRequest: { organizationId: orgId },
        ...(includeQuarantined ? {} : { scanStatus: { notIn: blockedStatuses } }),
      },
      _sum: { sizeBytes: true },
    }),
  ]);
  const docBytes = (versionBytes._sum.sizeBytes ?? 0) + (intakeBytes._sum.sizeBytes ?? 0);
  if (docBytes > maxBytes) throw new ExportTooLargeError(docBytes);

  const holds = await db.legalHold.findMany({ where: { organizationId: orgId }, orderBy: { placedAt: "asc" } });
  const activeHolds = holds.filter((h) => h.status === "active");
  const holdNamesFor = (target: { matterId?: string; clientId?: string; documentId?: string }) =>
    activeHolds.filter((h) => holdMatches(h, target)).map((h) => h.name);

  const [users, clients, matters, docket, tasks, documents, versions, intakeDocs,
    trustAccounts, trustTxs, invoices, payments, retainers, timeEntries, expenses,
    communications, retentionPolicies, emailDeliveries] = await Promise.all([
    db.user.findMany({
      where: { organizationId: orgId },
      select: {
        id: true, name: true, email: true, status: true, emailVerifiedAt: true,
        mfaEnabled: true, createdAt: true, updatedAt: true,
        userRoles: { select: { role: { select: { name: true } } } },
      },
      orderBy: { createdAt: "asc" },
    }),
    db.client.findMany({
      where: { organizationId: orgId }, include: { contacts: true }, orderBy: { createdAt: "asc" },
    }),
    db.matter.findMany({
      where: { organizationId: orgId },
      include: { participants: true, courtCases: true },
      orderBy: { createdAt: "asc" },
    }),
    db.docketEntry.findMany({ where: { matter: { organizationId: orgId } }, orderBy: { dueAt: "asc" } }),
    db.task.findMany({ where: { organizationId: orgId }, orderBy: { createdAt: "asc" } }),
    db.document.findMany({ where: { matter: { organizationId: orgId } }, orderBy: { createdAt: "asc" } }),
    db.documentVersion.findMany({
      where: { document: { matter: { organizationId: orgId } } },
      orderBy: [{ documentId: "asc" }, { version: "asc" }],
    }),
    db.intakeDocument.findMany({
      where: { intakeRequest: { organizationId: orgId } },
      include: { intakeRequest: { select: { id: true, clientId: true, status: true, title: true } } },
      orderBy: { uploadedAt: "asc" },
    }),
    db.trustAccount.findMany({ where: { organizationId: orgId } }),
    db.trustTransaction.findMany({
      where: { trustAccount: { organizationId: orgId } }, orderBy: { at: "asc" },
    }),
    db.invoice.findMany({
      where: { matter: { organizationId: orgId } }, include: { items: true }, orderBy: { createdAt: "asc" },
    }),
    db.payment.findMany({ where: { invoice: { matter: { organizationId: orgId } } }, orderBy: { receivedAt: "asc" } }),
    db.retainer.findMany({ where: { matter: { organizationId: orgId } } }),
    db.timeEntry.findMany({ where: { matter: { organizationId: orgId } }, orderBy: { date: "asc" } }),
    db.expenseEntry.findMany({ where: { matter: { organizationId: orgId } }, orderBy: { date: "asc" } }),
    db.communication.findMany({ where: { matter: { organizationId: orgId } }, orderBy: { createdAt: "asc" } }),
    db.retentionPolicy.findMany({ where: { organizationId: orgId } }),
    // Metadata only — payloads are excluded secrets (may carry links/tokens).
    db.emailDelivery.findMany({
      where: { organizationId: orgId },
      select: {
        id: true, recipientEmail: true, template: true, subject: true, status: true,
        provider: true, attempts: true, sentAt: true, entityType: true, entityId: true, createdAt: true,
      },
      orderBy: { createdAt: "asc" },
    }),
  ]);

  const audit = await paginateAudit(async (cursorId, take) =>
    db.auditEvent.findMany({
      where: { organizationId: orgId },
      orderBy: [{ at: "asc" }, { id: "asc" }],
      take,
      ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
    }), 1000);

  const matterClient = new Map(matters.map((m) => [m.id, m.clientId]));
  const docMeta = new Map(documents.map((d) => [d.id, d]));

  const entries: ZipEntry[] = [];
  const counts: Record<string, number> = {};
  const addJson = (name: string, rows: unknown[], countKey: string) => {
    entries.push(jsonEntry(name, rows));
    counts[countKey] = rows.length;
  };
  const addCsv = (name: string, rows: Record<string, unknown>[], cols: string[]) => {
    entries.push({ name, data: Buffer.from(toCsv(rows, cols), "utf8") });
  };

  entries.push(jsonEntry("organization.json", {
    id: org.id, name: org.name, province: org.province, timezone: org.timezone,
    createdAt: org.createdAt, slug: org.slug,
  }));
  counts.organization = 1;

  const userRows = users.map((u) => ({
    id: u.id, name: u.name, email: u.email, status: u.status,
    emailVerifiedAt: u.emailVerifiedAt, mfaEnabled: u.mfaEnabled,
    roles: u.userRoles.map((r) => r.role.name), createdAt: u.createdAt, updatedAt: u.updatedAt,
  }));
  addJson("users.json", userRows, "users");

  const clientRows = clients.map((c) => ({
    ...c, legalHoldStatus: holdNamesFor({ clientId: c.id }).length ? "held" : "none",
    activeLegalHolds: holdNamesFor({ clientId: c.id }),
  }));
  addJson("clients.json", clientRows, "clients");
  addCsv("clients.csv", clientRows as unknown as Record<string, unknown>[],
    ["id", "type", "name", "email", "phone", "conflictCheckStatus", "source", "legalHoldStatus", "createdAt"]);

  const matterRows = matters.map((m) => ({
    ...m,
    legalHoldStatus: holdNamesFor({ matterId: m.id, clientId: m.clientId }).length ? "held" : "none",
    activeLegalHolds: holdNamesFor({ matterId: m.id, clientId: m.clientId }),
  }));
  addJson("matters.json", matterRows, "matters");
  addCsv("matters.csv", matterRows as unknown as Record<string, unknown>[],
    ["id", "reference", "clientId", "title", "classification", "status", "stage", "legalHoldStatus", "openedAt", "closedAt"]);

  addJson("docket_entries.json", docket, "docketEntries");
  addCsv("docket_entries.csv", docket as unknown as Record<string, unknown>[],
    ["id", "matterId", "type", "title", "dueAt", "status", "critical", "clientVisible"]);
  addJson("tasks.json", tasks, "tasks");
  addCsv("tasks.csv", tasks as unknown as Record<string, unknown>[],
    ["id", "matterId", "assigneeId", "title", "dueAt", "priority", "status"]);

  // QA MED-2: quarantined/download-blocked bytes are withheld by
  // default (metadata + manifest entry only, fileEntry null so a
  // restore drill recreates the version without bytes and keeps its
  // quarantined scan status). Explicit owner opt-in segregates them
  // under quarantine/ with a warning file.
  const quarantinedWithheld: QuarantinedExportEntry[] = [];
  const quarantinedIncluded: QuarantinedExportEntry[] = [];
  const withheldReason = (scanStatus: string) =>
    `Bytes withheld: scan status "${scanStatus}" blocks download (${BASIC_SCREENING_LABEL}); ` +
    "excluded from the export by default. A Firm Owner can release it from quarantine, " +
    "or explicitly include quarantined files in a new export.";
  const includedReason = (scanStatus: string) =>
    `QUARANTINED bytes included by explicit Firm Owner opt-in; scan status "${scanStatus}" ` +
    `(${BASIC_SCREENING_LABEL}). Segregated under quarantine/ — do not open without review.`;

  const documentRows = documents.map((d) => ({
    ...d,
    legalHoldStatus: holdNamesFor({ documentId: d.id, matterId: d.matterId, clientId: matterClient.get(d.matterId) }).length ? "held" : "none",
    activeLegalHolds: holdNamesFor({ documentId: d.id, matterId: d.matterId, clientId: matterClient.get(d.matterId) }),
    versions: versions.filter((v) => v.documentId === d.id).map((v) => {
      const blocked = v.content != null && isDownloadBlockedScanStatus(v.scanStatus);
      const withheld = blocked && !includeQuarantined;
      return {
        id: v.id, version: v.version, sizeBytes: v.sizeBytes, mimeType: v.mimeType,
        hash: v.hash, uploadedById: v.uploadedById, uploadedAt: v.uploadedAt,
        scanStatus: v.scanStatus, scanDetail: v.scanDetail, scanProvider: v.scanProvider,
        scannedAt: v.scannedAt, scanLabel: BASIC_SCREENING_LABEL,
        bytesWithheld: withheld,
        ...(withheld ? { withheldReason: withheldReason(v.scanStatus) } : {}),
        ...(blocked && includeQuarantined ? { quarantinedIncluded: true } : {}),
        fileEntry: v.content == null || withheld
          ? null
          : blocked
            ? `quarantine/documents/${d.id}/v${v.version}-QUARANTINED-${safeFileName(d.name)}`
            : `files/documents/${d.id}/v${v.version}-${safeFileName(d.name)}`,
      };
    }),
  }));
  addJson("documents.json", documentRows, "documents");
  counts.documentVersions = versions.length;
  for (const v of versions) {
    if (v.content == null) continue;
    const doc = docMeta.get(v.documentId);
    const name = doc?.name ?? "document";
    if (isDownloadBlockedScanStatus(v.scanStatus)) {
      const entry: QuarantinedExportEntry = {
        kind: "document_version", id: v.id, documentId: v.documentId, version: v.version,
        name, scanStatus: v.scanStatus, scanDetail: v.scanDetail, sizeBytes: v.sizeBytes,
        reason: includeQuarantined ? includedReason(v.scanStatus) : withheldReason(v.scanStatus),
        fileEntry: includeQuarantined
          ? `quarantine/documents/${v.documentId}/v${v.version}-QUARANTINED-${safeFileName(name)}`
          : null,
      };
      if (includeQuarantined) {
        quarantinedIncluded.push(entry);
        entries.push({ name: entry.fileEntry!, data: Buffer.from(v.content) });
      } else {
        quarantinedWithheld.push(entry);
      }
      continue;
    }
    entries.push({
      name: `files/documents/${v.documentId}/v${v.version}-${safeFileName(name)}`,
      data: Buffer.from(v.content),
    });
  }

  const intakeRows = intakeDocs.map((d) => {
    const blocked = d.content != null && isDownloadBlockedScanStatus(d.scanStatus);
    const withheld = blocked && !includeQuarantined;
    return {
      id: d.id, intakeRequestId: d.intakeRequestId, name: d.name, mimeType: d.mimeType,
      sizeBytes: d.sizeBytes, hash: d.hash, uploadedAt: d.uploadedAt,
      scanStatus: d.scanStatus, scanDetail: d.scanDetail, scanProvider: d.scanProvider,
      scannedAt: d.scannedAt, scanLabel: BASIC_SCREENING_LABEL,
      intake: d.intakeRequest,
      bytesWithheld: withheld,
      ...(withheld ? { withheldReason: withheldReason(d.scanStatus) } : {}),
      ...(blocked && includeQuarantined ? { quarantinedIncluded: true } : {}),
      fileEntry: d.content == null || withheld
        ? null
        : blocked
          ? `quarantine/intake/${d.id}-QUARANTINED-${safeFileName(d.name)}`
          : `files/intake/${d.id}-${safeFileName(d.name)}`,
    };
  });
  addJson("intake_documents.json", intakeRows, "intakeDocuments");
  for (const d of intakeDocs) {
    if (d.content == null) continue;
    if (isDownloadBlockedScanStatus(d.scanStatus)) {
      const entry: QuarantinedExportEntry = {
        kind: "intake_document", id: d.id, name: d.name,
        scanStatus: d.scanStatus, scanDetail: d.scanDetail, sizeBytes: d.sizeBytes,
        reason: includeQuarantined ? includedReason(d.scanStatus) : withheldReason(d.scanStatus),
        fileEntry: includeQuarantined
          ? `quarantine/intake/${d.id}-QUARANTINED-${safeFileName(d.name)}`
          : null,
      };
      if (includeQuarantined) {
        quarantinedIncluded.push(entry);
        entries.push({ name: entry.fileEntry!, data: Buffer.from(d.content) });
      } else {
        quarantinedWithheld.push(entry);
      }
      continue;
    }
    entries.push({ name: `files/intake/${d.id}-${safeFileName(d.name)}`, data: Buffer.from(d.content) });
  }
  counts.quarantinedWithheld = quarantinedWithheld.length;
  counts.quarantinedIncluded = quarantinedIncluded.length;
  if (quarantinedIncluded.length) {
    entries.push({
      name: "quarantine/QUARANTINE-WARNING.txt",
      data: Buffer.from(
        "WARNING — QUARANTINED FILES\n\n" +
        "This folder contains files that upload screening quarantined " +
        `(${BASIC_SCREENING_LABEL}). They were included only because a Firm Owner ` +
        "explicitly opted in when requesting this export. Do not open them without " +
        "review; they may be malicious or mislabelled. See manifest.json " +
        "(quarantined.includedEntries) for the list and reasons.\n",
        "utf8",
      ),
    });
  }

  addJson("trust_accounts.json", trustAccounts, "trustAccounts");
  // By-Law 9 Slice 1: ledger core export (cents as strings). Guarded
  // so exports keep working before the migration reaches a database.
  if (await ledgerAvailable(db)) {
    const [financialAccounts, ledgerEntries, withdrawalRequests, quarantine] = await Promise.all([
      db.financialAccount.findMany({ where: { organizationId: orgId }, orderBy: { createdAt: "asc" } }),
      db.trustLedgerEntry.findMany({ where: { organizationId: orgId }, orderBy: [{ valueDate: "asc" }, { createdAt: "asc" }] }),
      db.trustWithdrawalRequest.findMany({ where: { organizationId: orgId }, orderBy: { createdAt: "asc" } }),
      db.trustMigrationQuarantine.findMany({ where: { organizationId: orgId }, orderBy: { createdAt: "asc" } }),
    ]);
    addJson("financial_accounts.json", financialAccounts, "financialAccounts");
    const entryRows = ledgerEntries.map((e) => ({ ...e, amountCents: e.amountCents.toString() }));
    addJson("trust_ledger_entries.json", entryRows, "trustLedgerEntries");
    addCsv("trust_ledger_entries.csv", entryRows as unknown as Record<string, unknown>[],
      ["id", "financialAccountId", "clientId", "matterId", "direction", "entryKind", "amountCents",
       "method", "documentNumber", "counterpartyName", "purposeCode", "valueDate", "legacyIncomplete"]);
    addJson("trust_withdrawal_requests.json",
      withdrawalRequests.map((r) => ({ ...r, amountCents: r.amountCents.toString() })), "trustWithdrawalRequests");
    addJson("trust_migration_quarantine.json",
      quarantine.map((q) => ({ ...q, amountCents: q.amountCents.toString() })), "trustMigrationQuarantine");
    // Slice 2 books, guarded the same way.
    if (await slice2Available(db)) {
      const [cashReceipts, transfers, generalEntries, referralFees] = await Promise.all([
        db.cashReceipt.findMany({ where: { organizationId: orgId }, orderBy: [{ date: "asc" }, { createdAt: "asc" }] }),
        db.trustTransfer.findMany({ where: { organizationId: orgId }, orderBy: { createdAt: "asc" } }),
        db.generalLedgerEntry.findMany({ where: { organizationId: orgId }, orderBy: [{ valueDate: "asc" }, { createdAt: "asc" }] }),
        db.referralFeeEntry.findMany({ where: { organizationId: orgId }, orderBy: [{ date: "asc" }, { createdAt: "asc" }] }),
      ]);
      addJson("cash_receipts.json",
        cashReceipts.map((r) => ({ ...r, amountCents: r.amountCents.toString() })), "cashReceipts");
      addJson("trust_transfers.json",
        transfers.map((r) => ({ ...r, amountCents: r.amountCents.toString() })), "trustTransfers");
      addJson("general_ledger_entries.json",
        generalEntries.map((r) => ({ ...r, amountCents: r.amountCents.toString() })), "generalLedgerEntries");
      addJson("referral_fee_entries.json",
        referralFees.map((r) => ({ ...r, amountCents: r.amountCents.toString() })), "referralFeeEntries");
    }
  }
  addJson("trust_transactions.json", trustTxs, "trustTransactions");
  addCsv("trust_transactions.csv", trustTxs as unknown as Record<string, unknown>[],
    ["id", "trustAccountId", "matterId", "clientId", "type", "amount", "reference", "at"]);
  addJson("invoices.json", invoices, "invoices");
  addCsv("invoices.csv", invoices as unknown as Record<string, unknown>[],
    ["id", "matterId", "clientId", "number", "issuedAt", "dueAt", "status"]);
  addJson("payments.json", payments, "payments");
  addCsv("payments.csv", payments as unknown as Record<string, unknown>[],
    ["id", "invoiceId", "amount", "method", "receivedAt", "trustTransactionId"]);
  addJson("retainers.json", retainers, "retainers");
  addJson("time_entries.json", timeEntries, "timeEntries");
  addJson("expense_entries.json", expenses, "expenseEntries");
  addJson("communications.json", communications, "communications");
  addJson("legal_holds.json", holds.map((h) => ({ ...h, scopeParsed: parseHoldScope(h) })), "legalHolds");
  addJson("retention_policies.json", retentionPolicies, "retentionPolicies");
  addJson("email_deliveries.json", emailDeliveries, "emailDeliveries");

  const auditRows = audit.map((a) => ({
    id: a.id, at: a.at, actorId: a.actorId, action: a.action,
    entityType: a.entityType, entityId: a.entityId,
    before: scrubSecrets(a.before), after: scrubSecrets(a.after),
  }));
  addJson("audit_events.json", auditRows, "auditEvents");
  addCsv("audit_events.csv", auditRows as unknown as Record<string, unknown>[],
    ["id", "at", "actorId", "action", "entityType", "entityId", "before", "after"]);

  const manifest: ExportManifest = {
    formatVersion: 1,
    kind: "firm_export",
    organization: { id: org.id, name: org.name },
    generatedAt: now.toISOString(),
    generatedBy: actor.userId,
    counts,
    files: entries.map((e) => ({ path: e.name, sizeBytes: e.data.length, sha256: sha256Hex(e.data) })),
    completeness:
      "Complete firm export for the entities listed in counts, generated from live data at generatedAt. " +
      "Document bytes are included for every stored version EXCEPT quarantined/download-blocked " +
      (quarantinedWithheld.length
        ? `versions, whose bytes are withheld (${quarantinedWithheld.length} withheld — see quarantined.withheld). `
        : quarantinedIncluded.length
          ? `versions, which a Firm Owner explicitly opted to include segregated under quarantine/ ` +
            `(${quarantinedIncluded.length} included — see quarantined.includedEntries and quarantine/QUARANTINE-WARNING.txt). `
          : "versions (none were quarantined in this export). ") +
      "Not included: secrets (see excludedSecrets), " +
      "sessions, API keys/webhook subscriptions, calendar connections, deadline-rule catalogue rows " +
      "(ruleVersion strings on docket entries are preserved), and email payloads. " +
      BACKUP_HONESTY_LABEL,
    quarantined: {
      included: includeQuarantined,
      withheld: quarantinedWithheld,
      includedEntries: quarantinedIncluded,
      note: includeQuarantined
        ? `Quarantined bytes were included by explicit Firm Owner opt-in, segregated under quarantine/ ` +
          `with QUARANTINE-WARNING.txt (${BASIC_SCREENING_LABEL}).`
        : `Quarantined/download-blocked bytes are excluded by default; metadata is in ` +
          `documents.json/intake_documents.json with bytesWithheld and the reason (${BASIC_SCREENING_LABEL}).`,
    },
    excludedSecrets: [...EXCLUDED_SECRETS],
    legalHolds: { active: activeHolds.length, released: holds.length - activeHolds.length },
    scanLabel: BASIC_SCREENING_LABEL,
    backupLabel: BACKUP_HONESTY_LABEL,
    sizeLimitBytes: maxBytes,
    // By-Law 9 compatibility (Phase 2): trust accounts/transactions,
    // retainers, invoices/payments and the full audit log are already
    // first-class entries with hashes, so an LSO production package can
    // be cut from this manifest later without a format change.
    trustProductionPackage: {
      included: ["trust_accounts.json", "trust_transactions.json", "trust_transactions.csv",
        "retainers.json", "invoices.json", "payments.json", "audit_events.json", "audit_events.csv"],
      note: "Trust records and audit are included now; a Phase 2 LSO production package can reuse this manifest. Retention classes support 10 years + current year (retainDays >= 3650) with no schema change.",
    },
  };
  entries.unshift(jsonEntry("manifest.json", manifest));

  const zip = buildStoredZip(entries, now);
  if (zip.length > maxBytes) throw new ExportTooLargeError(zip.length);
  const rowCount = Object.values(counts).reduce((n, c) => n + c, 0);
  return { manifest, entries, zip, checksum: sha256Hex(zip), rowCount };
}

/** Verify a package against its manifest (hashes + counts of files). */
export function verifyExportPackage(zip: Buffer): { manifest: ExportManifest; files: Map<string, Buffer> } {
  const files = parseStoredZip(zip);
  const manifestRaw = files.get("manifest.json");
  if (!manifestRaw) throw new ValidationError("Refusing package: manifest.json is missing.");
  let manifest: ExportManifest;
  try {
    manifest = JSON.parse(manifestRaw.toString("utf8")) as ExportManifest;
  } catch {
    throw new ValidationError("Refusing package: manifest.json is not valid JSON.");
  }
  if (manifest.formatVersion !== 1 || manifest.kind !== "firm_export" || !manifest.organization?.id) {
    throw new ValidationError("Refusing package: not a SecurCase firm export (formatVersion/kind mismatch).");
  }
  for (const f of manifest.files) {
    const data = files.get(f.path);
    if (!data) throw new ValidationError(`Refusing package: manifest file "${f.path}" is missing.`);
    if (data.length !== f.sizeBytes || sha256Hex(data) !== f.sha256) {
      throw new ValidationError(`Refusing package: "${f.path}" does not match its manifest sha256 (tampered or corrupt).`);
    }
  }
  return { manifest, files };
}

// ---------- ExportJob lifecycle ----------

export async function requestFirmExport(
  db: Db, actor: Actor, opts: { includeQuarantined?: boolean } = {},
) {
  requireFirmOwner(actor, "export firm data");
  const includeQuarantined = opts.includeQuarantined === true;
  const job = await db.exportJob.create({
    data: {
      organizationId: actor.organizationId, requestedById: actor.userId,
      kind: "firm_export", format: "zip", status: "running",
      filters: { includeQuarantined }, expiresAt: new Date(Date.now() + 7 * 86_400_000),
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "export.request", entityType: "ExportJob", entityId: job.id,
    after: { kind: "firm_export", format: "zip", includeQuarantined, backupLabel: BACKUP_HONESTY_LABEL },
  });
  try {
    const pkg = await collectFirmExport(db, actor, { includeQuarantined });
    const completed = await db.exportJob.update({
      where: { id: job.id },
      data: {
        status: "completed", sizeBytes: pkg.zip.length, rowCount: pkg.rowCount,
        resultRef: `sha256:${pkg.checksum}`,
        filters: { manifest: pkg.manifest, generatedOnDownload: true, includeQuarantined } as unknown as object,
        completedAt: new Date(),
      },
    });
    // Logical backup record: the export snapshot IS the backup proof
    // available on free tier — labelled, never claimed as PITR.
    await db.backupRun.create({
      data: {
        organizationId: actor.organizationId, requestedById: actor.userId,
        kind: "export_snapshot", status: "completed", storageRef: `exportJob:${job.id}`,
        sizeBytes: pkg.zip.length, checksum: pkg.checksum,
        startedAt: job.createdAt, completedAt: new Date(),
      },
    });
    await writeAuditEvent(db, {
      organizationId: actor.organizationId, actorId: actor.userId,
      action: "export.complete", entityType: "ExportJob", entityId: job.id,
      after: {
        sizeBytes: pkg.zip.length, rowCount: pkg.rowCount, checksum: pkg.checksum,
        counts: pkg.manifest.counts, includeQuarantined,
        quarantinedWithheld: pkg.manifest.quarantined.withheld.length,
        quarantinedIncluded: pkg.manifest.quarantined.includedEntries.length,
        backupLabel: BACKUP_HONESTY_LABEL,
      },
    });
    return { job: completed, manifest: pkg.manifest };
  } catch (e) {
    const message = e instanceof Error ? e.message : "Export failed.";
    const failed = await db.exportJob.update({
      where: { id: job.id }, data: { status: "failed", error: message, completedAt: new Date() },
    });
    await db.backupRun.create({
      data: {
        organizationId: actor.organizationId, requestedById: actor.userId,
        kind: "export_snapshot", status: "failed", storageRef: `exportJob:${job.id}`,
        error: message, startedAt: job.createdAt, completedAt: new Date(),
      },
    }).catch(() => undefined);
    await writeAuditEvent(db, {
      organizationId: actor.organizationId, actorId: actor.userId,
      action: "export.failed", entityType: "ExportJob", entityId: job.id,
      after: { error: message },
    });
    return { job: failed, manifest: null };
  }
}

export async function listExportJobs(db: Db, actor: Actor) {
  requireFirmOwner(actor, "view firm exports");
  const [jobs, backups] = await Promise.all([
    db.exportJob.findMany({
      where: { organizationId: actor.organizationId }, orderBy: { createdAt: "desc" }, take: 50,
    }),
    db.backupRun.findMany({
      where: { organizationId: actor.organizationId }, orderBy: { createdAt: "desc" }, take: 50,
    }),
  ]);
  return { jobs, backups };
}

/** Generate the package for a completed job at download time (labelled
 *  in UI: bytes reflect live data at download; checksum/size recorded). */
export async function downloadFirmExport(db: Db, actor: Actor, jobId: string) {
  requireFirmOwner(actor, "download a firm export");
  const job = await db.exportJob.findFirst({ where: { id: jobId, organizationId: actor.organizationId } });
  if (!job) throw new ValidationError("That export does not exist in your firm.");
  if (job.status !== "completed") throw new ValidationError(`That export is ${job.status} — it cannot be downloaded.`);
  if (job.expiresAt && job.expiresAt.getTime() < Date.now()) {
    await db.exportJob.update({ where: { id: job.id }, data: { status: "expired" } });
    throw new ValidationError("That export has expired — request a fresh one.");
  }
  // The owner's quarantined opt-in is fixed at request time and
  // carried on the job; download regenerates with the same choice.
  const includeQuarantined =
    ((job.filters ?? {}) as { includeQuarantined?: unknown }).includeQuarantined === true;
  const pkg = await collectFirmExport(db, actor, { includeQuarantined });
  await db.exportJob.update({
    where: { id: job.id },
    data: {
      sizeBytes: pkg.zip.length, rowCount: pkg.rowCount, resultRef: `sha256:${pkg.checksum}`,
      filters: { manifest: pkg.manifest, generatedOnDownload: true, includeQuarantined } as unknown as object,
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "export.download", entityType: "ExportJob", entityId: job.id,
    after: {
      sizeBytes: pkg.zip.length, checksum: pkg.checksum, generatedAt: pkg.manifest.generatedAt,
      includeQuarantined,
      quarantinedWithheld: pkg.manifest.quarantined.withheld.length,
      quarantinedIncluded: pkg.manifest.quarantined.includedEntries.length,
    },
  });
  return {
    zip: pkg.zip, manifest: pkg.manifest,
    filename: `securcase-firm-export-${pkg.manifest.generatedAt.slice(0, 10)}.zip`,
  };
}
