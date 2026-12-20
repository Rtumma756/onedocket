// SecurCase conflict engine (Preview, Beta). The system flags
// possible matches with explainable reasons; a lawyer dispositions
// every match and records the clearance decision. Paralegal/staff
// request review only; clients have no access. Intake-to-matter is
// hard-blocked until lawyer clearance. Preview-synthetic store, no
// migration, no email (no provider), synthetic identities only.
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage, fmtDateLong } from "@/lib/access";
import { PermissionDeniedError } from "@/lib/permissions";
import { PageHeader, Callout, Card, EmptyState, Field, Input, Pill, StatCard, Textarea } from "@/components/ui/primitives";
import { ActionForm } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import {
  CONFLICT_BETA_LABEL, CONFLICT_DOB_LABEL, CONFLICT_MANDATORY_LABEL,
  CONFLICT_MIGRATION_PENDING_LABEL, CONFLICT_STORE_LABEL, getConflictOverview,
  type ConflictCase,
} from "@/lib/services/conflict-engine";
import {
  addPartyAction, createCaseAction, decideAction, dispositionAction,
  openMatterAction, reopenAction, requestReviewAction, searchAction,
} from "./actions";

export const dynamic = "force-dynamic";
const selectCls = "h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]";

function statusPill(c: ConflictCase) {
  switch (c.status) {
    case "awaiting_review": return <Pill tone="amber">Awaiting lawyer review — gate closed</Pill>;
    case "cleared": return <Pill tone="green">Cleared by lawyer — gate open</Pill>;
    case "confirmed_conflict": return <Pill tone="red">Conflict confirmed — no matter</Pill>;
    case "matter_opened": return <Pill tone="teal">Matter opened {c.matterStub?.reference}</Pill>;
  }
}
function bandPill(band: string, score: number) {
  const tone = band === "exact" ? "red" : band === "strong" ? "amber" : "info";
  return <Pill tone={tone as "red" | "amber" | "info"}>{band} · {score}%</Pill>;
}

async function ConflictsContent() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  if (ctx.user.roles.includes("External Client") || ctx.user.roles.includes("External Participant")) {
    throw new PermissionDeniedError("conflicts.read", "Conflict records are firm-internal.");
  }
  const overview = await getConflictOverview(getDb(), actor);
  const awaiting = overview.cases.filter((c) => c.status === "awaiting_review").length;
  const cleared = overview.cases.filter((c) => c.status === "cleared" || c.status === "matter_opened").length;
  const confirmed = overview.cases.filter((c) => c.status === "confirmed_conflict").length;

  return (
    <div className="min-w-0">
      <PageHeader
        eyebrow="Conflicts · Beta · Preview"
        title="Conflict engine"
        subtitle={<>{CONFLICT_BETA_LABEL}</>}
        actions={<Pill tone="amber">Beta</Pill>}
      />
      <Callout tone="amber">
        <p className="font-semibold">Preview-synthetic records — read before use</p>
        <p className="mt-1">{CONFLICT_STORE_LABEL}</p>
        <p className="mt-1">
          No autonomous clearance: even a search with zero matches stays
          “awaiting lawyer review” until a lawyer records the decision.
          Opening a matter here creates a synthetic Preview matter stub only.
        </p>
        <p className="mt-1">{CONFLICT_MANDATORY_LABEL}</p>
        <p className="mt-1">{CONFLICT_DOB_LABEL}</p>
        <p className="mt-1">{CONFLICT_MIGRATION_PENDING_LABEL}</p>
      </Callout>

      <div className="mt-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard figure={String(overview.parties.length)} caption="Party / org identities on file (synthetic)" />
        <StatCard figure={String(awaiting)} caption="Intakes awaiting lawyer review" />
        <StatCard figure={String(cleared)} caption="Cleared / matter opened" />
        <StatCard figure={String(confirmed)} caption="Confirmed conflicts" />
      </div>
      <p className="mt-3 break-words text-[13px] text-[#5b6577]">
        Audit hash chain: {overview.chain.ok
          ? `verified (${overview.chain.events} append-only events, anchor count/head hash match)`
          : overview.chain.truncated
            ? `TRUNCATED — anchor expects ${overview.chain.expectedEvents} events, found ${overview.chain.events}`
            : `BROKEN at event ${overview.chain.brokenAtSeq}`} ·
        Reconstruction from audit: {overview.reconstruction.complete
          ? "complete (100%)"
          : `incomplete — ${overview.reconstruction.mismatches.length} mismatch(es)`} ·
        You are {overview.isLawyer ? "a lawyer (can clear)" : "staff (request review only — cannot clear)"}.
      </p>

      <div className="mt-6 grid gap-6 xl:grid-cols-2">
        <Card>
          <h2 className="text-[18px] font-semibold">1 · Search for conflicts</h2>
          <p className="mt-1 text-[13px] text-[#5b6577]">
            Exact, alias, nickname, spelling-variant and phonetic matches are
            flagged with reasons. A distinctive organisation name that sounds
            like one on file flags medium for a lawyer to decide. A search
            never clears anything.
          </p>
          <ActionForm action={searchAction} submitLabel="Run conflict search">
            <Field label="Name to search" htmlFor="search-name">
              <Input id="search-name" name="name" required placeholder="e.g. Bob Tremblay" />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Role in the intake" htmlFor="search-role">
                <Input id="search-role" name="role" placeholder="e.g. opposing party" />
              </Field>
              <Field label="Date of birth (synthetic, optional)" htmlFor="search-dob">
                <Input id="search-dob" name="dob" placeholder="YYYY-MM-DD" />
              </Field>
            </div>
            <Field label="Organisation identifier (synthetic, optional)" htmlFor="search-org">
              <Input id="search-org" name="orgIdentifier" placeholder="e.g. SYN-CORP-1001" />
            </Field>
          </ActionForm>
        </Card>

        <Card>
          <h2 className="text-[18px] font-semibold">2 · Add a party / organisation identity</h2>
          <p className="mt-1 text-[13px] text-[#5b6577]">
            Shared firm identity with aliases. Resubmitting the same party
            merges instead of duplicating. Synthetic data only.
          </p>
          <ActionForm action={addPartyAction} submitLabel="Add party identity">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Kind" htmlFor="party-kind">
                <select id="party-kind" name="kind" className={selectCls} defaultValue="person">
                  <option value="person">Person</option>
                  <option value="organization">Organisation</option>
                </select>
              </Field>
              <Field label="Relationship" htmlFor="party-rel">
                <select id="party-rel" name="relationship" className={selectCls} defaultValue="related">
                  <option value="client">Client</option>
                  <option value="former_client">Former client</option>
                  <option value="opposing">Opposing party</option>
                  <option value="related">Related party</option>
                  <option value="witness">Witness</option>
                  <option value="other">Other</option>
                </select>
              </Field>
            </div>
            <Field label="Full name" htmlFor="party-name">
              <Input id="party-name" name="displayName" required placeholder="e.g. Robert J. Tremblay" />
            </Field>
            <Field label="Aliases (comma-separated)" htmlFor="party-aliases">
              <Input id="party-aliases" name="aliases" placeholder="Bob Tremblay, R. Tremblay" />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Date of birth (synthetic)" htmlFor="party-dob">
                <Input id="party-dob" name="dob" placeholder="YYYY-MM-DD" />
              </Field>
              <Field label="Org identifier (synthetic)" htmlFor="party-org">
                <Input id="party-org" name="orgIdentifier" placeholder="SYN-CORP-…" />
              </Field>
            </div>
            <Field label="Matter references (comma-separated)" htmlFor="party-matters">
              <Input id="party-matters" name="matterRefs" placeholder="SYN-2025-001" />
            </Field>
          </ActionForm>
        </Card>
      </div>

      <Card className="mt-6">
        <h2 className="text-[18px] font-semibold">3 · Open an intake conflict case</h2>
        <p className="mt-1 text-[13px] text-[#5b6577]">
          Searches the prospective client and every party immediately. The
          case always starts “awaiting lawyer review” and the matter gate
          stays hard-closed until a lawyer clears it. Resubmitting the same
          intake returns the existing case — no duplicates.
        </p>
        <ActionForm action={createCaseAction} submitLabel="Open intake & run search">
          <div className="grid gap-3 md:grid-cols-2">
            <Field label="Intake title" htmlFor="case-title">
              <Input id="case-title" name="title" required placeholder="e.g. Synthetic intake — Smith v. Jones" />
            </Field>
            <Field label="Prospective client" htmlFor="case-client">
              <Input id="case-client" name="prospectiveClientName" required placeholder="Full name" />
            </Field>
          </div>
          <Field label="Other parties (one per line — name | role)" htmlFor="case-parties">
            <Textarea id="case-parties" name="parties" rows={3} placeholder={"Opposing Party | opposing party\nWitness Name | witness"} />
          </Field>
        </ActionForm>
      </Card>

      <h2 className="mt-8 text-[20px] font-semibold">Intake cases & clearance history</h2>
      {overview.cases.length === 0 ? (
        <div className="mt-3">
          <EmptyState title="No intake cases yet" body="Open an intake above — the search runs immediately and a lawyer decides." />
        </div>
      ) : (
        <div className="mt-3 grid gap-4">
          {overview.cases.map((c) => (
            <Card key={c.id}>
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="break-words text-[17px] font-semibold">{c.title}</h3>
                  <p className="mt-0.5 break-words text-[13px] text-[#5b6577]">
                    Prospective client: {c.prospectiveClientName}
                    {c.parties.length ? ` · Parties: ${c.parties.map((p) => `${p.name} (${p.role})`).join(", ")}` : ""}
                    {" "}· Searched {fmtDateLong(c.searchRunAt)}
                  </p>
                </div>
                {statusPill(c)}
              </div>
              <p className="mt-2 text-[14px]">{c.searchSummary}</p>

              {c.matches.length > 0 && (
                <ul className="mt-3 grid gap-3">
                  {c.matches.map((m) => (
                    <li key={m.id} className="min-w-0 rounded-[14px] border border-[#d9dee6] bg-[#f8fafc] p-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="break-words font-semibold">{m.partyName}</span>
                        {bandPill(m.band, m.score)}
                        <span className="text-[13px] text-[#5b6577]">
                          flagged for “{m.queryName}” ({m.queryRole})
                        </span>
                      </div>
                      <ul className="mt-1 list-disc pl-5 text-[13px] text-[#3d4b63]">
                        {m.reasons.map((r, i) => <li key={i} className="break-words">{r}</li>)}
                      </ul>
                      {m.disposition ? (
                        <p className="mt-2 break-words text-[13px]">
                          Lawyer disposition: <strong>{m.disposition.status.replace("_", " ")}</strong>
                          {" "}— {m.disposition.note} ({fmtDateLong(m.disposition.at)})
                        </p>
                      ) : overview.isLawyer && c.status === "awaiting_review" ? (
                        <ActionForm action={dispositionAction} submitLabel="Record disposition" buttonVariant="secondary">
                          <input type="hidden" name="caseId" value={c.id} />
                          <input type="hidden" name="matchId" value={m.id} />
                          <div className="grid gap-3 sm:grid-cols-[180px_1fr]">
                            <Field label="Disposition" htmlFor={`disp-${m.id}`}>
                              <select id={`disp-${m.id}`} name="status" className={selectCls} defaultValue="dismissed">
                                <option value="dismissed">Dismissed — not a conflict</option>
                                <option value="confirmed">Confirmed — same party</option>
                                <option value="needs_info">Needs more information</option>
                              </select>
                            </Field>
                            <Field label="Why (required)" htmlFor={`disp-note-${m.id}`}>
                              <Input id={`disp-note-${m.id}`} name="note" required placeholder="Reason recorded in clearance history" />
                            </Field>
                          </div>
                        </ActionForm>
                      ) : (
                        <p className="mt-2 text-[13px] text-[#8a5a00]">Awaiting lawyer disposition.</p>
                      )}
                    </li>
                  ))}
                </ul>
              )}

              {c.reviewRequests.length > 0 && (
                <p className="mt-3 break-words text-[13px] text-[#5b6577]">
                  Review requested by {c.reviewRequests.map((r) => `${r.byRoles.join("/")} (${fmtDateLong(r.at)})`).join(", ")}.
                </p>
              )}
              {c.decision && (
                <p className="mt-2 break-words text-[14px]">
                  Lawyer decision: <strong>{c.decision.decision.replace("_", " ")}</strong>
                  {" "}— {c.decision.rationale}
                  {c.decision.conditions ? ` Conditions: ${c.decision.conditions}.` : ""}
                  {" "}({fmtDateLong(c.decision.at)})
                </p>
              )}

              <div className="mt-4 grid gap-4 lg:grid-cols-2">
                {c.status === "awaiting_review" && (
                  <>
                    <div>
                      <h4 className="text-[14px] font-semibold">Request lawyer review (staff)</h4>
                      <ActionForm action={requestReviewAction} submitLabel="Request review" buttonVariant="secondary">
                        <input type="hidden" name="caseId" value={c.id} />
                        <Field label="Note" htmlFor={`req-${c.id}`}>
                          <Input id={`req-${c.id}`} name="note" placeholder="Please review this conflict check" />
                        </Field>
                      </ActionForm>
                    </div>
                    {overview.isLawyer ? (
                    <div>
                      <h4 className="text-[14px] font-semibold">Lawyer decision</h4>
                      <ActionForm action={decideAction} submitLabel="Record lawyer decision">
                        <input type="hidden" name="caseId" value={c.id} />
                        <Field label="Decision" htmlFor={`dec-${c.id}`}>
                          <select id={`dec-${c.id}`} name="decision" className={selectCls} defaultValue="cleared">
                            <option value="cleared">Cleared — open the matter gate</option>
                            <option value="confirmed_conflict">Confirmed conflict — no matter</option>
                          </select>
                        </Field>
                        <Field label="Rationale (required, recorded)" htmlFor={`rat-${c.id}`}>
                          <Textarea id={`rat-${c.id}`} name="rationale" rows={2} required placeholder="Why this decision, in plain words" />
                        </Field>
                        <Field label="Conditions (optional)" htmlFor={`cond-${c.id}`}>
                          <Input id={`cond-${c.id}`} name="conditions" placeholder="e.g. information barrier" />
                        </Field>
                      </ActionForm>
                    </div>
                    ) : (
                      <div>
                        <h4 className="text-[14px] font-semibold">Lawyer decision</h4>
                        <p className="mt-1 text-[13px] text-[#5b6577]">
                          Lawyer only — your role cannot clear or confirm a
                          conflict. Request a review and a lawyer records
                          the decision here.
                        </p>
                      </div>
                    )}
                  </>
                )}
                {overview.isLawyer && (c.status === "cleared" || c.status === "confirmed_conflict") && (
                  <div>
                    <h4 className="text-[14px] font-semibold">Reopen (lawyer, new information)</h4>
                    <ActionForm action={reopenAction} submitLabel="Reopen case" buttonVariant="secondary">
                      <input type="hidden" name="caseId" value={c.id} />
                      <Field label="Reason" htmlFor={`reopen-${c.id}`}>
                        <Input id={`reopen-${c.id}`} name="reason" required placeholder="New information…" />
                      </Field>
                    </ActionForm>
                  </div>
                )}
                <div>
                  <h4 className="text-[14px] font-semibold">Intake-to-matter gate</h4>
                  <p className="mt-1 text-[13px] text-[#5b6577]">
                    {c.status === "cleared"
                      ? "Cleared by a lawyer — the gate is open."
                      : c.status === "matter_opened"
                        ? `Opened as ${c.matterStub?.reference} (synthetic Preview stub).`
                        : "Hard-closed until a lawyer clears this case. Trying now will be refused and audited."}
                  </p>
                  {c.status !== "matter_opened" && (
                    <ActionForm action={openMatterAction} submitLabel="Open matter from this intake">
                      <input type="hidden" name="caseId" value={c.id} />
                    </ActionForm>
                  )}
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}

      <h2 className="mt-8 text-[20px] font-semibold">Party / organisation identities</h2>
      {overview.parties.length === 0 ? (
        <div className="mt-3">
          <EmptyState title="No identities yet" body="Add parties above so future intakes can be searched against them." />
        </div>
      ) : (
        <Card className="mt-3 overflow-x-auto">
          {/* No min-width: at 390px the table must wrap inside the
              card, not extend past the right edge behind an
              internal horizontal scroll (live UAT 2026-12-20). */}
          <table className="w-full table-fixed border-collapse text-[13px] sm:text-[14px]">
            <colgroup>
              <col className="w-[26%]" /><col className="w-[22%]" />
              <col className="w-[16%]" /><col className="w-[20%]" />
              <col className="w-[16%]" />
            </colgroup>
            <thead>
              <tr className="border-b border-[#d9dee6] text-left text-[12px] text-[#8a94a6]">
                <th className="break-words py-2 pr-2 font-medium">Name</th>
                <th className="break-words py-2 pr-2 font-medium">Aliases</th>
                <th className="break-words py-2 pr-2 font-medium">Relationship</th>
                <th className="break-words py-2 pr-2 font-medium">Identifiers (synthetic)</th>
                <th className="break-words py-2 font-medium">Matters</th>
              </tr>
            </thead>
            <tbody>
              {overview.parties.map((p) => (
                <tr key={p.id} className="border-b border-[#d9dee6] last:border-0">
                  <td className="break-words py-2.5 pr-2 font-semibold">{p.displayName}</td>
                  <td className="break-words py-2.5 pr-2">{p.aliases.join(", ") || "—"}</td>
                  <td className="break-words py-2.5 pr-2">{p.relationship.replace("_", " ")}</td>
                  <td className="break-words py-2.5 pr-2">{p.dob ?? p.orgIdentifier ?? "—"}</td>
                  <td className="break-words py-2.5">{p.matterRefs.join(", ") || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      <h2 className="mt-8 text-[20px] font-semibold">Audit history (append-only, hash-chained)</h2>
      <Card className="mt-3">
        {overview.auditTail.length === 0 ? (
          <p className="text-[14px] text-[#5b6577]">No audit events yet.</p>
        ) : (
          <ul className="grid gap-2 text-[13px]">
            {overview.auditTail.map((e) => (
              <li key={e.seq} className="min-w-0 break-words border-b border-[#eef1f6] pb-2 last:border-0">
                <span className="font-semibold">#{e.seq} {e.action}</span>
                {" "}· {e.actorRoles.join("/") || "seed"} · {fmtDateLong(e.at)}
                {" "}· <span className="font-mono text-[11px] text-[#8a94a6]">{e.hash.slice(0, 12)}…</span>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-3 text-[13px] text-[#5b6577]">
          Every party, search, review request, disposition, decision, blocked
          gate attempt and matter opening is appended with a SHA-256 hash of
          the previous event — editing history breaks the chain.
        </p>
      </Card>
    </div>
  );
}

export default async function ConflictsPage() {
  return guardPage(ConflictsContent);
}
