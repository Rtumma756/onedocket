// Administration — legal holds, retention & quarantine (client).
// Premium shell pattern shared with API admin: cards, pills, one notice
// banner, 390px-safe (stacked forms, wrapping rows, no fixed widths).
"use client";

import { useState, type FormEvent } from "react";
import { Button, Callout, Card, EmptyState, Field, Input, Pill } from "@/components/ui/primitives";
import { BASIC_SCREENING_LABEL, RETENTION_ENTITY_TYPES, RETENTION_REPORT_ONLY_LABEL } from "@/lib/screening-labels";
import {
  createPolicyAction, placeHoldAction, policyStatusAction, purgeQuarantineAction,
  releaseHoldAction, releaseQuarantineAction, sweepAction, type HoldsActionState,
} from "./actions";

export interface HoldRow {
  id: string; name: string; reason: string; status: string;
  scopeLabel: string; placedAt: string; placedBy: string; releasedAt: string | null;
}
export interface PolicyRow {
  id: string; name: string; entityType: string; retainDays: number; action: string; status: string;
}
export interface QuarantineUiRow {
  kind: string; id: string; name: string; matterReference: string | null;
  scanStatus: string; scanDetail: string | null; scannedAt: string | null; sizeBytes: number | null;
}

const selectCls = "h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px] text-[#1a2233]";

export function HoldsAdmin({
  holds, policies, quarantine, matters, clients,
}: {
  holds: HoldRow[]; policies: PolicyRow[]; quarantine: QuarantineUiRow[];
  matters: { id: string; label: string }[]; clients: { id: string; name: string }[];
}) {
  const [notice, setNotice] = useState<HoldsActionState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [scopeType, setScopeType] = useState("matter");

  async function run(key: string, fn: (fd: FormData) => Promise<HoldsActionState>, fd: FormData) {
    setBusy(key);
    try { setNotice(await fn(fd)); } finally { setBusy(null); }
  }
  const submit = (key: string, fn: (fd: FormData) => Promise<HoldsActionState>) =>
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      await run(key, fn, new FormData(e.currentTarget));
    };
  const act = (key: string, fn: (fd: FormData) => Promise<HoldsActionState>, fields: Record<string, string>) =>
    async () => {
      const fd = new FormData();
      for (const [k, v] of Object.entries(fields)) fd.set(k, v);
      await run(key, fn, fd);
    };

  return (
    <div className="space-y-6">
      {notice && (notice.ok || notice.error) && (
        <Callout tone={notice.error ? "amber" : "green"}>
          <p>{notice.error ?? notice.message}</p>
        </Callout>
      )}

      <Callout tone="info">
        <p>
          <strong>Legal holds</strong> block purge/deletion of in-scope records — including trust
          records on a held matter or client. <strong>Retention:</strong> {RETENTION_REPORT_ONLY_LABEL}{" "}
          Policies support per-record-class periods of 10 years + current year (retain 3650+ days).
        </p>
        <p className="mt-1">
          <strong>Upload screening:</strong> {BASIC_SCREENING_LABEL}. Quarantined files cannot be
          downloaded or shared with clients until you release them here.
        </p>
      </Callout>

      <Card>
        <h2 className="mb-1 text-[17px] font-semibold text-[#1a2233]">Quarantine queue ({quarantine.length})</h2>
        <p className="mb-4 text-[13px] text-[#5b6577]">{BASIC_SCREENING_LABEL}. Release only after review; every release/purge is audit-logged.</p>
        {quarantine.length === 0 ? (
          <EmptyState title="Nothing quarantined" body="Files screening blocks will appear here for Firm Owner review." />
        ) : (
          <ul className="divide-y divide-[#eef1f6]">
            {quarantine.map((q) => (
              <li key={`${q.kind}:${q.id}`} className="py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-[#1a2233]">{q.name}</span>
                  <Pill tone="red">{q.scanStatus}</Pill>
                  {q.matterReference && <Pill tone="info">{q.matterReference}</Pill>}
                </div>
                <p className="mt-1 text-[13px] text-[#5b6577]">
                  {q.scanDetail ?? "No detail recorded."}
                  {q.sizeBytes != null ? ` · ${(q.sizeBytes / 1024).toFixed(1)} KB` : ""}
                  {q.scannedAt ? ` · screened ${q.scannedAt}` : ""}
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button variant="secondary" disabled={busy === `rel:${q.id}`}
                    onClick={act(`rel:${q.id}`, (fd) => releaseQuarantineAction({ ok: false }, fd), { kind: q.kind, id: q.id })}>
                    Release after review
                  </Button>
                  <Button variant="danger" disabled={busy === `purge:${q.id}`}
                    onClick={act(`purge:${q.id}`, (fd) => purgeQuarantineAction({ ok: false }, fd), { kind: q.kind, id: q.id })}>
                    Purge file
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <h2 className="mb-4 text-[17px] font-semibold text-[#1a2233]">Legal holds</h2>
        <form onSubmit={submit("place-hold", (fd) => placeHoldAction({ ok: false }, fd))} className="mb-5">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Hold name" htmlFor="hold-name">
              <Input id="hold-name" name="name" required placeholder="e.g. Smith litigation hold" />
            </Field>
            <Field label="Scope" htmlFor="hold-scope">
              <select id="hold-scope" name="scopeType" className={selectCls}
                value={scopeType} onChange={(e) => setScopeType(e.target.value)}>
                <option value="matter">One matter</option>
                <option value="client">One client (all their matters)</option>
                <option value="org">Whole firm</option>
                <option value="document">One document (by ID)</option>
              </select>
            </Field>
          </div>
          {scopeType === "matter" && (
            <Field label="Matter" htmlFor="hold-matter">
              <select id="hold-matter" name="matterId" required className={selectCls}>
                <option value="">Choose a matter…</option>
                {matters.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
              </select>
            </Field>
          )}
          {scopeType === "client" && (
            <Field label="Client" htmlFor="hold-client">
              <select id="hold-client" name="clientId" required className={selectCls}>
                <option value="">Choose a client…</option>
                {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </Field>
          )}
          {scopeType === "document" && (
            <Field label="Document ID" htmlFor="hold-document">
              <Input id="hold-document" name="documentId" required placeholder="Document UUID" />
            </Field>
          )}
          <Field label="Reason" htmlFor="hold-reason">
            <Input id="hold-reason" name="reason" required placeholder="Why is this hold in place?" />
          </Field>
          <Button type="submit" disabled={busy === "place-hold"}>Place legal hold</Button>
        </form>
        {holds.length === 0 ? (
          <EmptyState title="No legal holds" body="Place a hold to block purge/deletion of in-scope records." />
        ) : (
          <ul className="divide-y divide-[#eef1f6]">
            {holds.map((h) => (
              <li key={h.id} className="flex flex-wrap items-start justify-between gap-3 py-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-[#1a2233]">{h.name}</span>
                    {h.status === "active" ? <Pill tone="amber">Active</Pill> : <Pill tone="info">Released</Pill>}
                    <Pill tone="info">{h.scopeLabel}</Pill>
                  </div>
                  <p className="mt-1 text-[13px] text-[#5b6577]">
                    {h.reason} · placed {h.placedAt} by {h.placedBy}
                    {h.releasedAt ? ` · released ${h.releasedAt}` : ""}
                  </p>
                </div>
                {h.status === "active" && (
                  <Button variant="secondary" disabled={busy === `release:${h.id}`}
                    onClick={act(`release:${h.id}`, (fd) => releaseHoldAction({ ok: false }, fd), { holdId: h.id })}>
                    Release hold
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <h2 className="mb-1 text-[17px] font-semibold text-[#1a2233]">Retention policies</h2>
        <p className="mb-4 text-[13px] text-[#5b6577]">{RETENTION_REPORT_ONLY_LABEL}</p>
        <form onSubmit={submit("create-policy", (fd) => createPolicyAction({ ok: false }, fd))} className="mb-5">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Policy name" htmlFor="policy-name">
              <Input id="policy-name" name="name" required placeholder="e.g. Trust records 10y+current" />
            </Field>
            <Field label="Record class" htmlFor="policy-entity">
              <select id="policy-entity" name="entityType" className={selectCls}>
                {RETENTION_ENTITY_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
            </Field>
            <Field label="Retain (days)" htmlFor="policy-days" hint="3650 = 10 years. Trust classes: 10 years + current year.">
              <Input id="policy-days" name="retainDays" type="number" min="1" required placeholder="3650" />
            </Field>
            <Field label="Requested action" htmlFor="policy-action" hint="Recorded only — Phase 1 sweeps never execute it.">
              <select id="policy-action" name="action" className={selectCls}>
                <option value="review">Review</option>
                <option value="archive">Archive</option>
                <option value="delete">Delete</option>
              </select>
            </Field>
          </div>
          <Button type="submit" disabled={busy === "create-policy"}>Create policy</Button>
        </form>
        {policies.length === 0 ? (
          <EmptyState title="No retention policies" body="Create one to run report-only disposition sweeps." />
        ) : (
          <ul className="divide-y divide-[#eef1f6]">
            {policies.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div>
                  <span className="font-semibold text-[#1a2233]">{p.name}</span>{" "}
                  {p.status === "active" ? <Pill tone="green">Active</Pill> : <Pill tone="info">Disabled</Pill>}
                  <p className="mt-1 text-[13px] text-[#5b6577]">
                    {p.entityType} · retain {p.retainDays} days · requested action: {p.action} (report only)
                  </p>
                </div>
                <Button variant="secondary" disabled={busy === `policy:${p.id}`}
                  onClick={act(`policy:${p.id}`, (fd) => policyStatusAction({ ok: false }, fd),
                    { policyId: p.id, status: p.status === "active" ? "disabled" : "active" })}>
                  {p.status === "active" ? "Disable" : "Enable"}
                </Button>
              </li>
            ))}
          </ul>
        )}
        <div className="mt-5">
          <Button disabled={busy === "sweep"}
            onClick={act("sweep", (fd) => sweepAction({ ok: false }, fd), {})}>
            Run retention sweep (report only)
          </Button>
        </div>
        {notice?.sweep && (
          <div className="mt-4 space-y-3">
            <p className="text-[13px] text-[#5b6577]">{notice.sweep.label}</p>
            <div>
              <h3 className="text-[15px] font-semibold text-[#1a2233]">
                Disposition candidates ({notice.sweep.candidates.length})
              </h3>
              {notice.sweep.candidates.length === 0
                ? <p className="text-[13px] text-[#5b6577]">None past retention.</p>
                : (
                  <ul className="mt-1 space-y-1 text-[13px] text-[#1a2233]">
                    {notice.sweep.candidates.slice(0, 50).map((c) => (
                      <li key={`${c.entityType}:${c.entityId}`}>{c.entityType}: {c.label} — {c.ageDays} days old ({c.policyName})</li>
                    ))}
                  </ul>
                )}
            </div>
            <div>
              <h3 className="text-[15px] font-semibold text-[#1a2233]">
                Skipped under legal hold ({notice.sweep.skippedHeld.length})
              </h3>
              {notice.sweep.skippedHeld.length === 0
                ? <p className="text-[13px] text-[#5b6577]">None held.</p>
                : (
                  <ul className="mt-1 space-y-1 text-[13px] text-[#1a2233]">
                    {notice.sweep.skippedHeld.slice(0, 50).map((c) => (
                      <li key={`${c.entityType}:${c.entityId}`}>{c.entityType}: {c.label} — held by “{c.heldBy}”</li>
                    ))}
                  </ul>
                )}
            </div>
            {notice.sweep.truncated && (
              <p className="text-[13px] text-[#8a5a00]">Report truncated at 500 records per policy — narrow the policy to see the rest.</p>
            )}
          </div>
        )}
      </Card>
    </div>
  );
}
