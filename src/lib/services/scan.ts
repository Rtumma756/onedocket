// SecurCase Phase 1 Slice C (5) — upload screening.
//
// HONESTY LABEL (verbatim, everywhere this surfaces in UI/audit):
// "Basic screening only — not antivirus". This is magic-byte sniffing,
// declared-MIME/extension mismatch checks, the EICAR test signature and
// executable/script content flags. It does NOT detect real malware and
// must never be described as antivirus. `simulated` is false because the
// checks really run on the bytes; the engine is 'basic-screening'.
//
// Optional SCAN_SERVICE_URL adapter: when configured, the bytes are
// POSTed to that service (raw body, X-File-Name / Content-Type headers)
// and it must answer JSON { verdict: "clean" | "infected" | "error" }.
// Fail-closed: a configured scanner that errors, times out or answers
// nonsense quarantines the upload — a broken scanner never silently
// downgrades to "clean". When SCAN_SERVICE_URL is unset, basic
// screening is the only check and is labelled as such.
//
// Statuses: clean | quarantined | error. Pre-existing rows keep
// 'legacy_unscanned' (download allowed, labelled in UI); new uploads are
// screened BEFORE they become visible, so 'pending' should not persist.
import { writeAuditEvent } from "../audit";
import { ValidationError, type Actor, type Db, assertMatterNotQuarantined } from "../access";
import { PermissionDeniedError } from "../permissions";

import { BASIC_SCREENING_LABEL } from "../screening-labels";
export { BASIC_SCREENING_LABEL } from "../screening-labels";
export const SCAN_ENGINE_BASIC = "basic-screening";
export const SCAN_ENGINE_EXTERNAL = "external-scanner";

export type ScanStatus = "clean" | "quarantined" | "error" | "legacy_unscanned" | "pending";

export interface ScanResult {
  status: "clean" | "quarantined" | "error";
  /** Stored in scanProvider. */
  engine: string;
  simulated: false;
  label: string;
  detail: string;
  findings: string[];
  detectedType: string;
  scannedAt: Date;
}

/** Thrown by download paths for a quarantined/error version. Routes map
 *  it to HTTP 403 with the honest reason — never a silent 404, so the
 *  uploader/firm can see why the file is blocked. */
export class ScanQuarantineError extends Error {
  public readonly statusCode = 403;
  public readonly scanStatus: string;
  constructor(scanStatus: string, detail?: string | null) {
    super(
      `This file is quarantined by upload screening (${BASIC_SCREENING_LABEL}) and cannot be downloaded` +
        (detail ? `: ${detail}` : ".") +
        " A Firm Owner can review and release it from Administration → Legal holds & quarantine.",
    );
    this.name = "ScanQuarantineError";
    this.scanStatus = scanStatus;
  }
}

export function isDownloadBlockedScanStatus(status: string | null | undefined): boolean {
  return status === "quarantined" || status === "error" || status === "pending" || status === "flagged";
}

export function scanStatusLabel(status: string | null | undefined): string {
  switch (status) {
    case "clean": return `Screened clean — ${BASIC_SCREENING_LABEL}`;
    case "quarantined": return `Quarantined — ${BASIC_SCREENING_LABEL}`;
    case "error": return `Screening error, quarantined — ${BASIC_SCREENING_LABEL}`;
    case "legacy_unscanned": return `Legacy file, never screened — ${BASIC_SCREENING_LABEL}`;
    case "pending": return `Screening pending — ${BASIC_SCREENING_LABEL}`;
    default: return `Not screened — ${BASIC_SCREENING_LABEL}`;
  }
}

// EICAR anti-malware test string, assembled from parts so this source
// file itself does not trip other scanners. It is a harmless industry
// test signature, not malware.
export const EICAR_TEST_STRING =
  "X5O!P%@AP[4\\PZX54(P^)7CC)7}" + "$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";

type Family =
  | "pdf" | "png" | "jpeg" | "gif" | "zip" | "ole2" | "rtf" | "text"
  | "pe-executable" | "elf-executable" | "script" | "unknown-binary";

function startsWith(bytes: Buffer, sig: number[] | string): boolean {
  const s = typeof sig === "string" ? Buffer.from(sig, "latin1") : Buffer.from(sig);
  return bytes.length >= s.length && bytes.subarray(0, s.length).equals(s);
}

export function sniffFamily(bytes: Buffer): Family {
  if (startsWith(bytes, "%PDF-")) return "pdf";
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "jpeg";
  if (startsWith(bytes, "GIF87a") || startsWith(bytes, "GIF89a")) return "gif";
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]) || startsWith(bytes, [0x50, 0x4b, 0x05, 0x06])) return "zip";
  if (startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return "ole2";
  if (startsWith(bytes, "{\\rtf")) return "rtf";
  if (startsWith(bytes, "MZ")) return "pe-executable";
  if (startsWith(bytes, [0x7f, 0x45, 0x4c, 0x46])) return "elf-executable";
  if (startsWith(bytes, "#!")) return "script";
  // Mach-O (32/64, both endian) — executable content in a doc upload.
  if (
    startsWith(bytes, [0xfe, 0xed, 0xfa, 0xce]) || startsWith(bytes, [0xfe, 0xed, 0xfa, 0xcf]) ||
    startsWith(bytes, [0xce, 0xfa, 0xed, 0xfe]) || startsWith(bytes, [0xcf, 0xfa, 0xed, 0xfe])
  ) return "elf-executable";
  if (looksLikeText(bytes)) return "text";
  return "unknown-binary";
}

function looksLikeText(bytes: Buffer): boolean {
  const sample = bytes.subarray(0, Math.min(bytes.length, 8192));
  if (sample.length === 0) return false;
  let printable = 0;
  for (const b of sample) {
    if (b === 0) return false;
    if (b === 9 || b === 10 || b === 13 || (b >= 32 && b !== 127)) printable++;
    else if (b >= 128) printable++; // UTF-8 continuation/lead bytes
  }
  return printable / sample.length > 0.95;
}

const EXT_FAMILY: Record<string, Family> = {
  pdf: "pdf", png: "png", jpg: "jpeg", jpeg: "jpeg", gif: "gif",
  zip: "zip", docx: "zip", xlsx: "zip", pptx: "zip", odt: "zip", ods: "zip",
  doc: "ole2", xls: "ole2", ppt: "ole2", rtf: "rtf",
  txt: "text", md: "text", csv: "text", json: "text", log: "text",
};
const MIME_FAMILY: Record<string, Family> = {
  "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpeg", "image/gif": "gif",
  "application/zip": "zip",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "zip",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "zip",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "zip",
  "application/msword": "ole2", "application/vnd.ms-excel": "ole2",
  "application/vnd.ms-powerpoint": "ole2", "application/rtf": "rtf", "text/rtf": "rtf",
  "text/plain": "text", "text/csv": "text", "text/markdown": "text", "application/json": "text",
};
const DANGEROUS_EXT = new Set([
  "exe", "dll", "com", "scr", "msi", "bat", "cmd", "ps1", "vbs", "js", "jse",
  "wsf", "wsh", "sh", "bash", "zsh", "jar", "app", "dmg", "deb", "rpm", "elf", "bin.run",
]);
const SCRIPT_CONTENT = /<\s*script[\s>]|<\?php|<%\s*@|powershell\s+-|Invoke-Expression/i;

export function fileExtension(name: string): string {
  const m = /\.([A-Za-z0-9]{1,10})$/.exec(name.trim());
  return m ? m[1].toLowerCase() : "";
}

/** Pure basic screening of the bytes (no I/O) — unit-testable. */
export function basicScreen(bytes: Buffer, input: { name: string; mimeType?: string | null }): ScanResult {
  const findings: string[] = [];
  const ext = fileExtension(input.name);
  const mime = (input.mimeType ?? "").split(";")[0].trim().toLowerCase();
  const detected = sniffFamily(bytes);

  if (bytes.includes(Buffer.from(EICAR_TEST_STRING, "latin1"))) {
    findings.push("EICAR anti-malware test signature detected");
  }
  if (detected === "pe-executable") findings.push("Windows executable (PE/MZ) content in a document upload");
  if (detected === "elf-executable") findings.push("Executable binary (ELF/Mach-O) content in a document upload");
  if (detected === "script") findings.push("Script content (shebang) in a document upload");
  if (ext && DANGEROUS_EXT.has(ext)) findings.push(`Executable/script file extension ".${ext}" is not accepted as a document`);
  if (detected === "text" && SCRIPT_CONTENT.test(bytes.subarray(0, 65536).toString("utf8"))) {
    findings.push("Active script content embedded in a text upload");
  }

  // Declared type vs sniffed type. Only families we can positively
  // identify participate; an unrecognised binary declared as a known
  // document type is a mismatch (e.g. text bytes claiming to be PDF).
  const declared = (ext && EXT_FAMILY[ext]) || MIME_FAMILY[mime] || null;
  if (declared && detected !== declared) {
    // RTF/plain-text interchange and zip-container office docs are the
    // same family by construction above; anything else is a mismatch.
    findings.push(
      `Declared type mismatch: file is named/typed as ${declared} but its contents look like ${detected}`,
    );
  }
  if (!declared && detected === "unknown-binary" && mime && mime !== "application/octet-stream") {
    findings.push(`Declared type mismatch: contents are unrecognised binary, not ${mime}`);
  }

  const quarantined = findings.length > 0;
  return {
    status: quarantined ? "quarantined" : "clean",
    engine: SCAN_ENGINE_BASIC,
    simulated: false,
    label: BASIC_SCREENING_LABEL,
    detail: quarantined
      ? `${findings.join("; ")}. ${BASIC_SCREENING_LABEL}.`
      : `No screening findings (detected: ${detected}). ${BASIC_SCREENING_LABEL}.`,
    findings,
    detectedType: detected,
    scannedAt: new Date(),
  };
}

export type ScanFetch = (url: string, init: {
  method: string; headers: Record<string, string>; body: Buffer; signal: AbortSignal;
}) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

/** Screen an upload: basic screening always; external scanner adapter
 *  when SCAN_SERVICE_URL is configured (fail-closed quarantine). */
export async function screenUpload(
  bytes: Buffer,
  input: { name: string; mimeType?: string | null },
  opts: { env?: Record<string, string | undefined>; fetchFn?: ScanFetch; timeoutMs?: number } = {},
): Promise<ScanResult> {
  const basic = basicScreen(bytes, input);
  const url = (opts.env ?? process.env).SCAN_SERVICE_URL?.trim();
  if (!url) return basic;
  // A basic-screening quarantine stands even if the external scanner
  // would pass it — the stricter verdict wins.
  if (basic.status === "quarantined") return basic;
  const fetchFn: ScanFetch = opts.fetchFn ?? ((u, init) => fetch(u, init as RequestInit));
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": input.mimeType || "application/octet-stream",
        "X-File-Name": encodeURIComponent(input.name),
      },
      body: bytes,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    });
    const body = (await res.json().catch(() => null)) as { verdict?: unknown; detail?: unknown } | null;
    const verdict = typeof body?.verdict === "string" ? body.verdict.toLowerCase() : "";
    if (!res.ok || !["clean", "infected", "error"].includes(verdict)) {
      throw new Error(`scanner answered HTTP ${res.status} with no usable verdict`);
    }
    if (verdict === "clean") {
      return {
        ...basic, engine: SCAN_ENGINE_EXTERNAL,
        detail: `External scanner verdict: clean. Basic screening also ran. ${BASIC_SCREENING_LABEL} applies to the basic checks.`,
        scannedAt: new Date(),
      };
    }
    return {
      ...basic,
      status: verdict === "infected" ? "quarantined" : "error",
      engine: SCAN_ENGINE_EXTERNAL,
      findings: [...basic.findings, `External scanner verdict: ${verdict}`],
      detail: `External scanner verdict: ${verdict}${typeof body?.detail === "string" ? ` — ${body.detail}` : ""}. File quarantined.`,
      scannedAt: new Date(),
    };
  } catch (e) {
    // Fail-closed: configured scanner unreachable/erroring quarantines.
    return {
      ...basic,
      status: "error",
      engine: SCAN_ENGINE_EXTERNAL,
      findings: [...basic.findings, "External scanner error (fail-closed quarantine)"],
      detail: `External scanner (SCAN_SERVICE_URL) failed: ${(e as Error).message}. ` +
        `Quarantined fail-closed — the file is NOT cleared. ${BASIC_SCREENING_LABEL}.`,
      scannedAt: new Date(),
    };
  }
}

/** Fields to persist on DocumentVersion / IntakeDocument. */
export function scanFields(result: ScanResult) {
  return {
    scanStatus: result.status,
    scanDetail: result.detail,
    scanProvider: result.engine,
    scannedAt: result.scannedAt,
  };
}

// ---------- Quarantine queue (Firm Owner only) ----------

function requireFirmOwner(actor: Actor): void {
  if (!actor.roles.includes("Firm Owner")) {
    throw new PermissionDeniedError("admin.write", "Only the Firm Owner can review quarantined files.");
  }
}

export interface QuarantineRow {
  kind: "document-version" | "intake-document";
  id: string;
  documentId: string | null;
  name: string;
  matterReference: string | null;
  scanStatus: string;
  scanDetail: string | null;
  scanProvider: string | null;
  scannedAt: Date | null;
  sizeBytes: number | null;
  mimeType: string | null;
  label: string;
}

export async function listQuarantine(db: Db, actor: Actor): Promise<QuarantineRow[]> {
  requireFirmOwner(actor);
  const [versions, intakeDocs] = await Promise.all([
    db.documentVersion.findMany({
      where: {
        scanStatus: { in: ["quarantined", "error", "flagged"] },
        document: { matter: { organizationId: actor.organizationId } },
      },
      include: { document: { select: { id: true, name: true, matter: { select: { reference: true } } } } },
      orderBy: { scannedAt: "desc" },
      take: 200,
    }),
    db.intakeDocument.findMany({
      where: {
        scanStatus: { in: ["quarantined", "error", "flagged"] },
        intakeRequest: { organizationId: actor.organizationId },
      },
      orderBy: { scannedAt: "desc" },
      take: 200,
    }),
  ]);
  const rows: QuarantineRow[] = [
    ...versions.map((v) => ({
      kind: "document-version" as const, id: v.id, documentId: v.documentId,
      name: v.document.name, matterReference: v.document.matter.reference,
      scanStatus: v.scanStatus, scanDetail: v.scanDetail, scanProvider: v.scanProvider,
      scannedAt: v.scannedAt, sizeBytes: v.sizeBytes, mimeType: v.mimeType,
      label: BASIC_SCREENING_LABEL,
    })),
    ...intakeDocs.map((d) => ({
      kind: "intake-document" as const, id: d.id, documentId: null,
      name: d.name, matterReference: null,
      scanStatus: d.scanStatus, scanDetail: d.scanDetail, scanProvider: d.scanProvider,
      scannedAt: d.scannedAt, sizeBytes: d.sizeBytes, mimeType: d.mimeType,
      label: BASIC_SCREENING_LABEL,
    })),
  ];
  return rows.sort((a, b) => (b.scannedAt?.getTime() ?? 0) - (a.scannedAt?.getTime() ?? 0));
}

/** Firm Owner releases a quarantined file after review. The release is
 *  audit-logged with the original findings; the status becomes
 *  'clean' with the release recorded in scanDetail (never silently
 *  rewritten as if screening had passed). */
export async function releaseQuarantine(
  db: Db, actor: Actor, kind: "document-version" | "intake-document", id: string, note?: string,
) {
  requireFirmOwner(actor);
  const releaseDetail = (prev: string | null) =>
    `Released from quarantine by Firm Owner${note ? `: ${note}` : ""}. Original findings: ${prev ?? "none recorded"}. ${BASIC_SCREENING_LABEL}.`;
  if (kind === "document-version") {
    const row = await db.documentVersion.findFirst({
      where: { id, document: { matter: { organizationId: actor.organizationId } } },
      include: { document: { select: { id: true, name: true, matterId: true } } },
    });
    if (!row) throw new ValidationError("That quarantined file does not exist in your firm.");
    // Upload-screening release is still a matter-linked write: frozen
    // while the matter itself is in conflict quarantine.
    await assertMatterNotQuarantined(db, actor.organizationId, row.document.matterId);
    if (!isDownloadBlockedScanStatus(row.scanStatus)) throw new ValidationError("That file is not quarantined.");
    const updated = await db.documentVersion.update({
      where: { id: row.id },
      data: { scanStatus: "clean", scanDetail: releaseDetail(row.scanDetail), scannedAt: new Date() },
    });
    await writeAuditEvent(db, {
      organizationId: actor.organizationId, actorId: actor.userId,
      action: "document.quarantine_release", entityType: "Document", entityId: row.documentId,
      before: { scanStatus: row.scanStatus, scanDetail: row.scanDetail, label: BASIC_SCREENING_LABEL },
      after: { scanStatus: "clean", releasedBy: actor.userId, note: note ?? null, label: BASIC_SCREENING_LABEL },
    });
    return updated;
  }
  const row = await db.intakeDocument.findFirst({
    where: { id, intakeRequest: { organizationId: actor.organizationId } },
    include: { intakeRequest: { select: { matterId: true } } },
  });
  if (!row) throw new ValidationError("That quarantined file does not exist in your firm.");
  // QA fix round 2: once the intake names a matter, releasing its
  // document is a matter-linked write — frozen while that matter is
  // in conflict quarantine. Pre-matter intake (matterId null) is an
  // intentional exemption (see access.ts).
  await assertMatterNotQuarantined(db, actor.organizationId, row.intakeRequest.matterId);
  if (!isDownloadBlockedScanStatus(row.scanStatus)) throw new ValidationError("That file is not quarantined.");
  const updated = await db.intakeDocument.update({
    where: { id: row.id },
    data: { scanStatus: "clean", scanDetail: releaseDetail(row.scanDetail), scannedAt: new Date() },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "document.quarantine_release", entityType: "IntakeDocument", entityId: row.id,
    before: { scanStatus: row.scanStatus, scanDetail: row.scanDetail, label: BASIC_SCREENING_LABEL },
    after: { scanStatus: "clean", releasedBy: actor.userId, note: note ?? null, label: BASIC_SCREENING_LABEL },
  });
  return updated;
}
