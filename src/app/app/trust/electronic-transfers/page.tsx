// SecurCase Trust — Form 9A electronic transfers (By-Law 9 Slice 3,
// Preview). Signed requisition before authorization; dual enterer !=
// authorizer; single authorizer must be a licensee; non-licensee
// authorize hard-disabled (enter-only under SigningAuthority) until
// Gate G1; structured bank confirmation + next-banking-day review
// with Day+1 authorizer / Day+2 Owner in-app escalation (email
// disabled, no provider). System never moves money.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { guardPage, requireOrgPermission } from "@/lib/access";
import { PageHeader, Callout, Card, EmptyState, Field, Pill } from "@/components/ui/primitives";
import { ActionForm, FormFieldError } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { fmtCents, listFinancialAccounts } from "@/lib/services/trust-ledger";
import { listTrustOverview } from "@/lib/services/trust";
import {
  DISABLED_SLICE3_PATHS, SLICE3_AGGREGATE_CAP_LABEL, SLICE3_BETA_WORDING,
  SLICE3_CONSOLIDATION_LABEL, SLICE3_EMAIL_LABEL, SLICE3_EXPIRY_LABEL,
  SLICE3_MIGRATION_PENDING_LABEL, SLICE3_NEVER_MOVES_MONEY,
  SLICE3_BANKING_CLOCK_LABEL, SLICE3_NON_LICENSEE_LABEL,
  SLICE3_PREVIEW_SYNTHETIC_LABEL, SLICE3_SIGNED_MONTH_LABEL,
  SLICE3_SIGNATURE_LABEL, SOURCE_DOC_TYPES, confirmationMismatches,
  getSlice3Overview, missingRequiredDocs, signingAuthorityStatus,
  torontoDateString, type Slice3State,
} from "@/lib/services/trust-slice3";
import {
  addSourceDocAction, authorizeForm9aAction, confirmationAction,
  createForm9aAction, enterForm9aAction, executeForm9aAction,
  failExecutionAction, grantAuthorityAction, rejectForm9aAction,
  reviewForm9aAction, revokeAuthorityAction, signForm9aAction,
} from "./actions";

export const dynamic = "force-dynamic";

const inputCls = "h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]";
const statusTone = (s: string) =>
  s === "reviewed" ? "teal" : s === "rejected" ? "red" : s === "draft" ? "info" : "amber";

async function Content() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  requireOrgPermission(actor, "trust", "read");
  const db = getDb();
  const [overview, trustOverview, accounts] = await Promise.all([
    getSlice3Overview(db, actor),
    listTrustOverview(db, actor).catch(() => null),
    listFinancialAccounts(db, actor).catch(() => []),
  ]);
  const trustAccounts = accounts.filter((a) => a.kind !== "general" && a.status === "active");
  const matters = trustOverview?.perMatter ?? [];
  const canWrite = hasPermission(ctx.user.roles, "trust", "write");
  const canApprove = hasPermission(ctx.user.roles, "trust", "approve");
  const isOwner = ctx.user.roles.includes("Firm Owner");
  // Approver picker (backdate) + grant picker: firm user names/ids
  // only, for users who can already see this trust page.
  const firmUsers = (isOwner || canWrite)
    ? await db.user.findMany({
        where: { organizationId: actor.organizationId, status: "active" },
        select: { id: true, name: true }, orderBy: { name: "asc" },
      }).catch(() => [])
    : [];
  const stateLike = { sourceDocuments: overview.sourceDocuments } as Slice3State;
  const overdue = overview.reviewTasks.filter((t) => t.escalationLevel > 0);

  return (
    <div>
      <PageHeader
        title={<>Electronic transfers — Form 9A <Pill tone="amber">Beta</Pill></>}
        subtitle={<>Signed requisition → entry → licensee authorization → bank execution (external) → structured confirmation → next-banking-day review.</>}
      />
      <div className="mb-4 grid gap-3">
        <Callout tone="amber"><strong>{SLICE3_BETA_WORDING}</strong></Callout>
        <Callout tone="amber">{SLICE3_CONSOLIDATION_LABEL} {SLICE3_NEVER_MOVES_MONEY} {SLICE3_SIGNATURE_LABEL}</Callout>
        {!overview.persisted && (
          <Callout tone="amber">{SLICE3_MIGRATION_PENDING_LABEL} {SLICE3_PREVIEW_SYNTHETIC_LABEL}</Callout>
        )}
        <Callout tone="amber">{SLICE3_NON_LICENSEE_LABEL} {SLICE3_EMAIL_LABEL}</Callout>
        <Callout tone="amber">{SLICE3_BANKING_CLOCK_LABEL} {SLICE3_SIGNED_MONTH_LABEL} Escalation sweeps run when this page loads and at confirmation upload (no cron/email provider).</Callout>
        {overdue.length > 0 && (
          <Callout tone="amber">
            {overdue.length} confirmation review(s) overdue — escalated in-app
            (Day+1 authorizer, Day+2 Firm Owner). {SLICE3_EMAIL_LABEL}
          </Callout>
        )}
      </div>
      <p className="mb-6 text-[14px]"><Link href="/app/trust">← Trust &amp; Retainers</Link></p>

      <Card className="mb-6">
        <h2>Unavailable paths (labelled, hard-disabled)</h2>
        <ul className="mt-2 grid gap-2 text-[14px] sm:grid-cols-2">
          {DISABLED_SLICE3_PATHS.map((p) => (
            <li key={p.key} className="rounded-[8px] border border-[#d9dee6] px-3 py-2">
              <Pill tone="info">Unavailable</Pill> {p.label}
            </li>
          ))}
        </ul>
        <p className="mt-3 text-[13px] text-[#5b6577]">
          Read-only API: <span className="font-mono">GET /api/v1/trust/electronic-transfers</span> and{" "}
          <span className="font-mono">GET /api/v1/trust/events</span> (scope trust:read). No API write path
          exists for disbursements or authorization. Webhook payloads carry ids/amounts only — never client
          identity. trust.reconciliation.signed arrives with Slice 4.
        </p>
      </Card>

      {canWrite && (
        <Card className="mb-6">
          <h2>Step 1 — Create a Form 9A requisition (draft)</h2>
          <p className="mb-3 text-[13px] text-[#5b6577]">
            Step 2: sign it. Step 3: enter at the bank, then a licensee authorizes. An unsigned
            requisition can never be authorized.
          </p>
          <ActionForm action={createForm9aAction} submitLabel="Create draft requisition">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <Field label="Matter (client)" htmlFor="f9-matter">
                <select name="matterClient" id="f9-matter" required className={inputCls}>
                  {matters.map((m) => (
                    <option key={m.matterId} value={`${m.matterId}|${m.clientId}`}>
                      {m.title} ({m.reference}) — {m.clientName}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Debit trust account" htmlFor="f9-account">
                <select name="debitAccountId" id="f9-account" required className={inputCls}>
                  {trustAccounts.map((a) => (
                    <option key={a.id} value={a.id}>{a.accountDesignation} — {a.institutionName}</option>
                  ))}
                </select>
              </Field>
              <Field label="Amount ($)" htmlFor="f9-amount">
                <input name="amount" id="f9-amount" inputMode="decimal" required placeholder="1250.50" className={inputCls} />
                <FormFieldError name="amount" />
              </Field>
              <Field label="Method" htmlFor="f9-method">
                <select name="method" id="f9-method" className={inputCls}>
                  <option value="wire">Wire (Form 9A)</option>
                  <option value="e_transfer">E-transfer (Form 9A)</option>
                  {DISABLED_SLICE3_PATHS.map((p) => (
                    <option key={p.key} value={p.key} disabled>{p.label}</option>
                  ))}
                </select>
              </Field>
              <Field label="Control mode" htmlFor="f9-mode">
                <select name="mode" id="f9-mode" className={inputCls}>
                  <option value="dual">Dual — enterer and authorizer are different people</option>
                  <option value="single_licensee">Single — authorizer must be a licensee</option>
                </select>
              </Field>
              <Field label="Purpose" htmlFor="f9-purpose">
                <select name="purposeCode" id="f9-purpose" className={inputCls}>
                  <option value="client_payment">Client payment</option>
                  <option value="on_behalf_disbursement">On-behalf disbursement</option>
                  <option value="fees">Fees</option>
                  <option value="disbursement_reimbursement">Disbursement reimbursement</option>
                  <option value="other_with_reason">Other (reason in detail)</option>
                </select>
              </Field>
              <Field label="Credit institution" htmlFor="f9-inst">
                <input name="creditInstitution" id="f9-inst" required className={inputCls} />
                <FormFieldError name="creditInstitution" />
              </Field>
              <Field label="Credit account (last 4 only)" htmlFor="f9-masked" hint="Last 4 digits only, e.g. ••4821 — never the full account number.">
                <input name="creditAccountMasked" id="f9-masked" required placeholder="••4821" autoComplete="off" className={inputCls} />
                <FormFieldError name="creditAccountMasked" />
              </Field>
              <Field label="Credit account holder" htmlFor="f9-holder">
                <input name="creditAccountHolder" id="f9-holder" required className={inputCls} />
                <FormFieldError name="creditAccountHolder" />
              </Field>
              <Field label="Purpose detail" htmlFor="f9-detail">
                <input name="purposeDetail" id="f9-detail" className={inputCls} />
              </Field>
            </div>
          </ActionForm>
        </Card>
      )}

      <Card className="mb-6">
        <h2>Requisitions</h2>
        {overview.requisitions.length === 0 ? (
          <EmptyState title="No Form 9A requisitions yet" body="Create a draft above. It must be signed before entry or authorization." />
        ) : (
          <div className="mt-3 grid gap-4">
            {overview.requisitions.map((r) => {
              const missing = missingRequiredDocs(stateLike, r.id);
              const docs = overview.sourceDocuments.filter((d) => d.requisitionId === r.id);
              const confirmation = overview.confirmations.find((c) => c.requisitionId === r.id);
              const task = overview.reviewTasks.find((t) => t.requisitionId === r.id);
              return (
                <section key={r.id} className="rounded-[10px] border border-[#d9dee6] p-4" aria-label={`Requisition ${r.number}`}>
                  <div className="flex flex-wrap items-center gap-2">
                    <strong>{r.number}</strong>
                    <Pill tone={statusTone(r.status) as never}>{r.status.replace(/_/g, " ")}</Pill>
                    <span>{fmtCents(BigInt(r.amountCents))}</span>
                    <span className="text-[13px] text-[#5b6577]">
                      {r.method} · {r.mode === "dual" ? "dual control" : "single licensee"} · reservation {r.reservationStatus}
                      {r.reviewDueAt ? ` · review due ${torontoDateString(new Date(r.reviewDueAt))} (Toronto)` : ""}
                    </span>
                    {task && task.escalationLevel > 0 && (
                      <Pill tone="red">review overdue — escalated to {task.escalationLevel === 2 ? "Firm Owner" : "authorizer"}</Pill>
                    )}
                  </div>
                  <p className="mt-1 text-[13px] text-[#5b6577]">
                    To {r.creditAccountHolder} at {r.creditInstitution} ({r.creditAccountMasked}) · purpose {r.purposeCode.replace(/_/g, " ")}
                    {missing.length > 0 && r.status !== "reviewed" && r.status !== "rejected"
                      ? ` · source documents missing: ${missing.join(", ")} (authorization blocked)`
                      : ""}
                  </p>
                  {docs.length > 0 && (
                    <p className="text-[13px] text-[#5b6577]">
  <span className="break-all">Source docs: {docs.map((d) => `${d.docType} (${d.reference})`).join(" · ")}</span>
                    </p>
                  )}
                  {confirmation && (
                    <p className="break-all text-[13px] text-[#5b6577]">
                      Confirmation {confirmation.documentReference}: {fmtCents(BigInt(confirmation.amountCents))}
                      {(() => {
                        const debitMasked = trustAccounts.find((a) => a.id === r.debitAccountId)?.accountNumberMasked ?? null;
                        const kinds = confirmationMismatches(r, {
                          documentReference: confirmation.documentReference,
                          debitAccountMasked: confirmation.debitAccountMasked,
                          destinationInstitution: confirmation.destinationInstitution,
                          destinationAccountMasked: confirmation.destinationAccountMasked,
                          amountCents: BigInt(confirmation.amountCents),
                          bankExecutedAt: new Date(confirmation.bankExecutedAt),
                          expectedDebitAccountMasked: debitMasked,
                        });
                        return kinds.length === 0
                          ? ` — amount, destination${debitMasked ? " and debit account" : ""} match requisition${debitMasked ? "" : " (debit account masked number not captured on the account record — debit compare unverifiable)"}`
                          : ` — CONFIRMATION MISMATCH: ${kinds.join(", ")}`;
                      })()}
                      {confirmation.reviewedAt
                        ? ` · reviewed ${confirmation.reviewedAt.slice(0, 10)} · annotated ${confirmation.annotationClient} / ${confirmation.annotationSubject} / ${confirmation.annotationFileNumber}`
                        : " · awaiting licensee review"}
                    </p>
                  )}
                  {r.rejectedReason && <p className="text-[13px]">Rejected: {r.rejectedReason}</p>}
                  <details className="mt-2 text-[13px] text-[#5b6577]">
                    <summary>Audit history</summary>
                    <ul className="break-all">{r.history.map((h, i) => <li key={i}>{h.at.slice(0, 16).replace("T", " ")} — {h.action}{h.detail ? `: ${h.detail}` : ""}</li>)}</ul>
                  </details>

                  <div className="mt-3 grid gap-3 lg:grid-cols-2">
                    {canWrite && r.status === "draft" && (
                      <ActionForm action={signForm9aAction} submitLabel="Sign requisition">
                        <input type="hidden" name="requisitionId" value={r.id} />
                        <Field label="Signature attestation" htmlFor={`sign-${r.id}`}>
                          <input name="signature" id={`sign-${r.id}`} required placeholder="Type your full name" className={inputCls} />
                        </Field>
                      </ActionForm>
                    )}
                    {canWrite && ["draft", "signed", "entered"].includes(r.status) && (
                      <ActionForm action={addSourceDocAction} submitLabel="Attach source document">
                        <input type="hidden" name="requisitionId" value={r.id} />
                        <Field label="Document type (#8)" htmlFor={`doc-type-${r.id}`}>
                          <select name="docType" id={`doc-type-${r.id}`} className={inputCls}>
                            {SOURCE_DOC_TYPES.map((t) => <option key={t} value={t}>{t.replace(/_/g, " ")}</option>)}
                          </select>
                        </Field>
                        <Field label="Document reference" htmlFor={`doc-ref-${r.id}`}>
                          <input name="reference" id={`doc-ref-${r.id}`} required placeholder="Vault / file reference" className={inputCls} />
                        </Field>
                      </ActionForm>
                    )}
                    {canWrite && r.status === "signed" && (
                      <ActionForm action={enterForm9aAction} submitLabel="Record bank entry">
                        <input type="hidden" name="requisitionId" value={r.id} />
                        <Field label="Bank entry reference" htmlFor={`enter-${r.id}`}>
                          <input name="entryReference" id={`enter-${r.id}`} required className={inputCls} />
                        </Field>
                        <p className="text-[13px] text-[#5b6577]">Non-licensees enter only under an active bonded SigningAuthority, inside both caps.</p>
                      </ActionForm>
                    )}
                    {canApprove && r.status === "entered" && (
                      <ActionForm action={authorizeForm9aAction} submitLabel="Authorize (licensee)">
                        <input type="hidden" name="requisitionId" value={r.id} />
                        <Field label="Authorizer signature attestation" htmlFor={`auth-${r.id}`}>
                          <input name="signature" id={`auth-${r.id}`} required placeholder="Type your full name" className={inputCls} />
                        </Field>
                        <p className="text-[13px] text-[#5b6577]">{SLICE3_NON_LICENSEE_LABEL}</p>
                      </ActionForm>
                    )}
                    {canWrite && r.status === "authorized" && (
                      <ActionForm action={executeForm9aAction} submitLabel="Record bank execution">
                        <input type="hidden" name="requisitionId" value={r.id} />
                        <Field label="Bank reference" htmlFor={`exec-${r.id}`}>
                          <input name="bankReference" id={`exec-${r.id}`} required className={inputCls} />
                        </Field>
                        <Field label="Value date (optional, never future)" htmlFor={`vd-${r.id}`}>
                          <input name="valueDate" id={`vd-${r.id}`} type="date" className={inputCls} />
                        </Field>
                        <Field label="Backdate reason (required if value date is >5 banking days ago)" htmlFor={`bd-reason-${r.id}`}>
                          <input name="backdateReason" id={`bd-reason-${r.id}`} className={inputCls} />
                        </Field>
                        <Field label="Backdate approver — different licensee with trust-approve role (required if >5 banking days; never yourself)" htmlFor={`bd-approver-${r.id}`}>
                          <select name="backdateApprovedById" id={`bd-approver-${r.id}`} className={inputCls} defaultValue="">
                            <option value="">No backdate approval</option>
                            {firmUsers.filter((u) => u.id !== actor.userId).map((u) => (
                              <option key={u.id} value={u.id}>{u.name}</option>
                            ))}
                          </select>
                        </Field>
                        <p className="text-[13px] text-[#5b6577]">{SLICE3_NEVER_MOVES_MONEY} {SLICE3_SIGNED_MONTH_LABEL}</p>
                      </ActionForm>
                    )}
                    {canWrite && ["authorized", "executed"].includes(r.status) && (
                      <ActionForm action={failExecutionAction} submitLabel="Record bank execution failure">
                        <input type="hidden" name="requisitionId" value={r.id} />
                        <Field label="Failure evidence" htmlFor={`fail-${r.id}`}>
                          <input name="evidence" id={`fail-${r.id}`} required placeholder="Bank message / reference" className={inputCls} />
                        </Field>
                      </ActionForm>
                    )}
                    {canWrite && r.status === "executed" && (
                      <ActionForm action={confirmationAction} submitLabel="Record bank confirmation">
                        <input type="hidden" name="requisitionId" value={r.id} />
                        <Field label="Confirmation document reference" htmlFor={`conf-doc-${r.id}`}>
                          <input name="documentReference" id={`conf-doc-${r.id}`} required className={inputCls} />
                        </Field>
                        <Field label="Amount ($)" htmlFor={`conf-amt-${r.id}`}>
                          <input name="amount" id={`conf-amt-${r.id}`} inputMode="decimal" required className={inputCls} />
                        </Field>
                        <Field label="Debit account (masked)" htmlFor={`conf-debit-${r.id}`}>
                          <input name="debitAccountMasked" id={`conf-debit-${r.id}`} required placeholder="••4821" autoComplete="off" className={inputCls} />
                          <FormFieldError name="debitAccountMasked" />
                        </Field>
                        <Field label="Destination institution" htmlFor={`conf-inst-${r.id}`}>
                          <input name="destinationInstitution" id={`conf-inst-${r.id}`} required className={inputCls} />
                        </Field>
                        <Field label="Destination account (masked)" htmlFor={`conf-dest-${r.id}`}>
                          <input name="destinationAccountMasked" id={`conf-dest-${r.id}`} required placeholder="••4821" autoComplete="off" className={inputCls} />
                          <FormFieldError name="destinationAccountMasked" />
                        </Field>
                        <Field label="Bank executed date" htmlFor={`conf-date-${r.id}`}>
                          <input name="bankExecutedAt" id={`conf-date-${r.id}`} type="date" className={inputCls} />
                        </Field>
                      </ActionForm>
                    )}
                    {canApprove && r.status === "confirmation_received" && (
                      <ActionForm action={reviewForm9aAction} submitLabel="Sign confirmation review">
                        <input type="hidden" name="requisitionId" value={r.id} />
                        <p className="text-[13px] text-[#5b6577]">No self-review: the authorizer and the confirmation uploader cannot sign this review — a different licensee must.</p>
                        <label className="flex items-start gap-2 text-[14px]">
                          <input type="checkbox" name="compared" className="mt-1" />
                          I compared the bank confirmation (amount, destination, debit account) to the signed Form 9A requisition.
                        </label>
                        <Field label="Annotation — client" htmlFor={`ann-client-${r.id}`}>
                          <input name="annotationClient" id={`ann-client-${r.id}`} required className={inputCls} />
                        </Field>
                        <Field label="Annotation — subject matter" htmlFor={`ann-subject-${r.id}`}>
                          <input name="annotationSubject" id={`ann-subject-${r.id}`} required className={inputCls} />
                        </Field>
                        <Field label="Annotation — file number" htmlFor={`ann-file-${r.id}`}>
                          <input name="annotationFileNumber" id={`ann-file-${r.id}`} required className={inputCls} />
                        </Field>
                        <Field label="Reviewer signature (sign + date)" htmlFor={`rev-sig-${r.id}`}>
                          <input name="reviewerSignature" id={`rev-sig-${r.id}`} required placeholder="Type your full name" className={inputCls} />
                        </Field>
                      </ActionForm>
                    )}
                    {canApprove && ["draft", "signed", "entered", "authorized"].includes(r.status) && (
                      <ActionForm action={rejectForm9aAction} submitLabel="Reject requisition">
                        <input type="hidden" name="requisitionId" value={r.id} />
                        <Field label="Rejection reason" htmlFor={`rej-${r.id}`}>
                          <input name="reason" id={`rej-${r.id}`} required className={inputCls} />
                        </Field>
                      </ActionForm>
                    )}
                  </div>
                </section>
              );
            })}
          </div>
        )}
      </Card>

      <Card className="mb-6">
        <h2>SigningAuthority (non-licensee, enter-only)</h2>
        <p className="mb-3 text-[13px] text-[#5b6577]">
          {SLICE3_NON_LICENSEE_LABEL} {SLICE3_AGGREGATE_CAP_LABEL} {SLICE3_EXPIRY_LABEL}
          Every use is audit-logged and raises an in-app Owner alert. Expired or revoked authority hard-blocks entry.
        </p>
        {overview.authorities.length === 0 ? (
          <EmptyState title="No SigningAuthority records" body="The Firm Owner grants one below, with bonding and an authority document reference." />
        ) : (
          <ul className="grid gap-3">
            {overview.authorities.map((a) => {
              const status = signingAuthorityStatus(a);
              return (
              <li key={a.id} className="rounded-[10px] border border-[#d9dee6] p-4 text-[14px]">
                <strong className="break-all">{a.id}</strong>{" "}
                <Pill tone={status === "active" ? "teal" : status === "revoked" || status === "expired" ? "red" : "amber"}>
                  {status === "active" ? "active / enter-only" : status === "not_yet_effective" ? "not yet effective / enter-only" : `${status} / enter-only`}
                </Pill>
                <div className="text-[#5b6577]">
                  Per-transaction cap {fmtCents(BigInt(a.perTransactionCapCents))} · aggregate cap{" "}
                  {fmtCents(BigInt(a.aggregateCapCents))} per calendar month (firm policy) · bonded{" "}
                  {fmtCents(BigInt(a.bondedAmountCents))} with {a.bondingInsurer} ({a.bondingPolicyRef}) ·
                  authority doc {a.authorityDocumentReference} · {a.effectiveFrom.slice(0, 10)} → {a.effectiveTo.slice(0, 10)} ·
                  uses {a.uses.length}
                  {a.revokedAt ? ` · revoked ${a.revokedAt.slice(0, 10)}: ${a.revokeReason}` : ""}
                </div>
                {isOwner && !a.revokedAt && (
                  <ActionForm action={revokeAuthorityAction} submitLabel="Revoke authority">
                    <input type="hidden" name="authorityId" value={a.id} />
                    <Field label="Revoke reason" htmlFor={`revoke-${a.id}`}>
                      <input name="reason" id={`revoke-${a.id}`} required className={inputCls} />
                    </Field>
                  </ActionForm>
                )}
              </li>
              );
            })}
          </ul>
        )}
        {isOwner && (
          <div className="mt-4">
            <h3>Grant SigningAuthority</h3>
            <ActionForm action={grantAuthorityAction} submitLabel="Grant authority (enter-only)">
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <Field label="User" htmlFor="sa-user">
                  <select name="userId" id="sa-user" required className={inputCls}>
                    {firmUsers.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                  </select>
                </Field>
                <Field label="Per-transaction cap ($)" htmlFor="sa-pertxn">
                  <input name="perTransactionCap" id="sa-pertxn" inputMode="decimal" required className={inputCls} />
                </Field>
                <Field label="Aggregate cap / calendar month ($)" htmlFor="sa-agg">
                  <input name="aggregateCap" id="sa-agg" inputMode="decimal" required className={inputCls} />
                </Field>
                <Field label="Bonding insurer" htmlFor="sa-insurer">
                  <input name="bondingInsurer" id="sa-insurer" required className={inputCls} />
                </Field>
                <Field label="Bonding policy reference" htmlFor="sa-policy">
                  <input name="bondingPolicyRef" id="sa-policy" required className={inputCls} />
                </Field>
                <Field label="Bonded amount ($)" htmlFor="sa-bonded">
                  <input name="bondedAmount" id="sa-bonded" inputMode="decimal" required className={inputCls} />
                </Field>
                <Field label="Authority document reference" htmlFor="sa-doc">
                  <input name="authorityDocumentReference" id="sa-doc" required className={inputCls} />
                </Field>
                <Field label="Effective from" htmlFor="sa-from">
                  <input name="effectiveFrom" id="sa-from" type="date" className={inputCls} />
                </Field>
                <Field label="Expires (≤ 12 months)" htmlFor="sa-to">
                  <input name="effectiveTo" id="sa-to" type="date" required className={inputCls} />
                </Field>
              </div>
            </ActionForm>
          </div>
        )}
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <h2>Alerts (in-app)</h2>
          <p className="mb-2 text-[13px] text-[#5b6577]">{SLICE3_EMAIL_LABEL}</p>
          {overview.alerts.length === 0 ? (
            <EmptyState title="No alerts" body="Authority use, execution failures, mismatches and overdue reviews alert here." />
          ) : (
            <ul className="grid gap-2 text-[14px]">
              {overview.alerts.map((a) => (
                <li key={a.id} className="rounded-[8px] border border-[#d9dee6] px-3 py-2">
                  <Pill tone="amber">{a.forRole}</Pill> {a.message}
                  <div className="text-[12px] text-[#5b6577]">{a.createdAt.slice(0, 16).replace("T", " ")} · email disabled (no provider)</div>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card>
          <h2>Trust events</h2>
          <p className="mb-2 text-[13px] text-[#5b6577]">
            Payloads carry ids/amounts only — never client identity.{" "}
            {overview.persisted
              ? "Delivered through the HMAC-signed webhook outbox."
              : "Preview-synthetic mode: log-only signed-payload preview, no real webhook fan-out."}
          </p>
          {overview.events.length === 0 ? (
            <EmptyState title="No trust events yet" body="Executed disbursements, alerts, receipts and transfers emit trust.* events." />
          ) : (
            <ul className="grid gap-2 text-[13px]">
              {overview.events.map((e) => (
                <li key={e.id} className="rounded-[8px] border border-[#d9dee6] px-3 py-2">
                  <span className="font-mono">{e.type}</span> · {e.delivery.replace(/_/g, " ")}
                  <div className="break-all font-mono text-[12px] text-[#5b6577]">{JSON.stringify(e.payload)}</div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </div>
  );
}

export default function ElectronicTransfersPage() {
  return guardPage(Content);
}
