// Administration — firm export & backup proof (client).
"use client";

import { useState } from "react";
import { Button, Callout, Card, EmptyState, Pill } from "@/components/ui/primitives";
import { BACKUP_HONESTY_LABEL, RESTORE_DRILL_LABEL } from "@/lib/screening-labels";
import { requestExportAction, restoreDrillAction } from "./actions";
type ActionState = { ok: boolean; error?: string; message?: string };

export interface ExportJobRow {
  id: string; status: string; sizeBytes: number | null; rowCount: number | null;
  error: string | null; createdAt: string; expiresAt: string | null;
  manifest: {
    generatedAt: string; counts: Record<string, number>;
    files: { path: string; sizeBytes: number; sha256: string }[];
    completeness: string; excludedSecrets: string[];
    quarantined?: {
      included: boolean;
      withheld: { name: string; scanStatus: string; reason: string }[];
      includedEntries: { name: string; scanStatus: string; fileEntry: string | null }[];
      note: string;
    };
  } | null;
}
export interface BackupRow {
  id: string; kind: string; status: string; sizeBytes: number | null;
  checksum: string | null; error: string | null; createdAt: string; storageRef: string | null;
}

function statusPill(status: string) {
  switch (status) {
    case "completed": return <Pill tone="green">Completed</Pill>;
    case "failed": return <Pill tone="red">Failed</Pill>;
    case "running": case "queued": return <Pill tone="info">{status}</Pill>;
    case "expired": return <Pill tone="amber">Expired</Pill>;
    default: return <Pill tone="info">{status}</Pill>;
  }
}

export function ExportAdmin({ jobs, backups }: { jobs: ExportJobRow[]; backups: BackupRow[] }) {
  const [notice, setNotice] = useState<ActionState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [openManifest, setOpenManifest] = useState<string | null>(null);
  const [includeQuarantined, setIncludeQuarantined] = useState(false);

  async function run(key: string, fn: (fd: FormData) => Promise<ActionState>) {
    setBusy(key);
    try { setNotice(await fn(new FormData())); } finally { setBusy(null); }
  }

  return (
    <div className="space-y-6">
      {notice && (notice.ok || notice.error) && (
        <Callout tone={notice.error ? "amber" : "green"}><p>{notice.error ?? notice.message}</p></Callout>
      )}

      <Callout tone="amber">
        <p><strong>Honest backup status:</strong> {BACKUP_HONESTY_LABEL}</p>
        <p className="mt-1">
          The firm export below is the backup proof available on the free tier: a complete,
          hash-manifested package you can download and restore-drill. Provider backup/PITR
          settings still need someone with provider access to verify — decision/access needed.
        </p>
      </Callout>

      <Card>
        <h2 className="mb-1 text-[17px] font-semibold text-[#1a2233]">Firm export</h2>
        <p className="mb-4 text-[13px] text-[#5b6577]">
          One ZIP: manifest with sha256 per file, JSON + CSV per entity (clients, matters, docket,
          tasks, documents, trust, invoices/payments, full audit log) and document bytes.
          Secrets (password/MFA/token/key hashes, webhook and calendar secrets, email payloads)
          are never included. Quarantined file bytes are excluded by default and listed in the
          manifest as withheld. Packages over ~40 MB fail with split-export guidance (free-tier limit).
          Download generates the package from live data; jobs expire after 7 days.
        </p>
        <label className="mb-4 flex items-start gap-2 text-[13px] text-[#5b6577]">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={includeQuarantined}
            onChange={(e) => setIncludeQuarantined(e.target.checked)}
          />
          <span>
            Include quarantined files (Firm Owner opt-in). Their bytes are segregated under
            quarantine/ with a warning file and labelled in the manifest — only do this for a
            forensic copy, and do not open them without review.
          </span>
        </label>
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy === "export"} onClick={() => run("export", (fd) => {
            if (includeQuarantined) fd.set("includeQuarantined", "on");
            return requestExportAction({ ok: false }, fd);
          })}>
            Request firm export
          </Button>
          <Button variant="secondary" disabled={busy === "drill"} onClick={() => run("drill", (fd) => restoreDrillAction({ ok: false }, fd))}>
            Run restore drill
          </Button>
        </div>
        <p className="mt-2 text-[13px] text-[#5b6577]">{RESTORE_DRILL_LABEL}</p>

        {jobs.length === 0 ? (
          <div className="mt-5"><EmptyState title="No exports yet" body="Request a firm export to generate the first package." /></div>
        ) : (
          <ul className="mt-5 divide-y divide-[#eef1f6]">
            {jobs.map((j) => (
              <li key={j.id} className="py-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-[#1a2233]">Firm export</span>
                      {statusPill(j.status)}
                    </div>
                    <p className="mt-1 text-[13px] text-[#5b6577]">
                      {j.createdAt}
                      {j.rowCount != null ? ` · ${j.rowCount} records` : ""}
                      {j.sizeBytes != null ? ` · ${(j.sizeBytes / 1024).toFixed(1)} KB` : ""}
                      {j.expiresAt ? ` · expires ${j.expiresAt}` : ""}
                    </p>
                    {j.error && <p className="mt-1 text-[13px] text-[#b42318]">{j.error}</p>}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {j.manifest && (
                      <Button variant="ghost" onClick={() => setOpenManifest(openManifest === j.id ? null : j.id)}>
                        {openManifest === j.id ? "Hide manifest" : "View manifest"}
                      </Button>
                    )}
                    {j.status === "completed" && (
                      <a href={`/api/admin/export/${j.id}/download`}>
                        <Button variant="secondary">Download ZIP</Button>
                      </a>
                    )}
                  </div>
                </div>
                {openManifest === j.id && j.manifest && (
                  <div className="mt-3 rounded-[8px] bg-[#f2f4f7] p-3 text-[13px] text-[#1a2233]">
                    <p><strong>Generated:</strong> {j.manifest.generatedAt}</p>
                    <p className="mt-1"><strong>Counts:</strong>{" "}
                      {Object.entries(j.manifest.counts).map(([k, v]) => `${k} ${v}`).join(" · ")}
                    </p>
                    <p className="mt-1"><strong>Completeness:</strong> {j.manifest.completeness}</p>
                    <p className="mt-1"><strong>Excluded secrets:</strong> {j.manifest.excludedSecrets.join(", ")}</p>
                    {j.manifest.quarantined && (
                      <p className="mt-1">
                        <strong>Quarantined:</strong>{" "}
                        {j.manifest.quarantined.included
                          ? `${j.manifest.quarantined.includedEntries.length} file(s) included under quarantine/ by owner opt-in`
                          : `${j.manifest.quarantined.withheld.length} file(s) withheld (bytes excluded)`}
                        {j.manifest.quarantined.withheld.length > 0 &&
                          ` — ${j.manifest.quarantined.withheld.map((w) => `${w.name} (${w.scanStatus})`).join(", ")}`}
                      </p>
                    )}
                    <ul className="mt-2 max-h-48 space-y-0.5 overflow-auto font-mono text-[12px]">
                      {j.manifest.files.map((f) => (
                        <li key={f.path} className="break-all">{f.path} · {f.sizeBytes} B · sha256 {f.sha256.slice(0, 16)}…</li>
                      ))}
                    </ul>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <h2 className="mb-1 text-[17px] font-semibold text-[#1a2233]">Backup &amp; restore-drill history</h2>
        <p className="mb-4 text-[13px] text-[#5b6577]">{BACKUP_HONESTY_LABEL}</p>
        {backups.length === 0 ? (
          <EmptyState title="No backup runs recorded" body="Export snapshots and restore drills will be recorded here with checksums." />
        ) : (
          <ul className="divide-y divide-[#eef1f6]">
            {backups.map((b) => (
              <li key={b.id} className="py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-[#1a2233]">
                    {b.kind === "restore_drill" ? "Restore drill" : "Export snapshot"}
                  </span>
                  {statusPill(b.status)}
                </div>
                <p className="mt-1 break-all text-[13px] text-[#5b6577]">
                  {b.createdAt}
                  {b.sizeBytes != null ? ` · ${(b.sizeBytes / 1024).toFixed(1)} KB` : ""}
                  {b.checksum ? ` · sha256 ${b.checksum.slice(0, 16)}…` : ""}
                  {b.storageRef ? ` · ${b.storageRef}` : ""}
                </p>
                {b.error && <p className="mt-1 text-[13px] text-[#b42318]">{b.error}</p>}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
