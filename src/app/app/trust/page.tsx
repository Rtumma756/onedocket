// SecurCase Trust — By-Law 9 Slices 1-2 (ledger core; cash book,
// transfers, general/fees, referral journal, interest, reversal).
// Journals, client ledger, accounts registry, reservations and the
// quarantine gate render from TrustLedgerEntry rows when the Slice 1
// migration is applied; before that the legacy whole-dollar view
// renders with an honest migration-pending banner (expand-contract).
// Every figure is derived — no stored balance anywhere on this page.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { fmtDateLong, guardPage, orgTimezone, requireOrgPermission } from "@/lib/access";
import { fmtMoney } from "@/lib/utils";
import { PageHeader, Button, Callout, Card, EmptyState, Field, Pill, StatCard } from "@/components/ui/primitives";
import { ActionForm, FormFieldError } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { BYLAW9_G1_WORDING, listPendingWithdrawals, listTrustOverview } from "@/lib/services/trust";
import {
  CASH_CAP_LABEL, CASH_EXCEPTION_LABELS, DISABLED_DISBURSEMENT_METHOD_LABELS,
  DISABLED_RECEIPT_METHOD_LABELS, fmtCents, getLicenseProfile, getOrgTrustSettings,
  lawFoundationPayableCents, ledgerAvailable, LEDGER_MIGRATION_PENDING_LABEL,
  listCashBook, listClientLedger, listFeesBook, listFinancialAccounts,
  listGeneralJournal, listJournal, listLawFoundationRequests, listQuarantine,
  listReferralFees, listTransfers, quarantineGate, slice2Available,
  SLICE2_MIGRATION_PENDING_LABEL, TRUST_RBAC_NOTE, type GeneralJournalRow, type JournalRow,
} from "@/lib/services/trust-ledger";
import {
  acknowledgeQuarantineAction, assignQuarantineAction, attestLegacyAccountAction,
  cancelTrustTransferAction, cancelWithdrawalAction, closeFinancialAccountAction,
  createFinancialAccountAction, createReferralFeeAction, decideLawFoundationAction,
  markDepositedAction, postAccountInterestAction, postClientSpecificInterestAction,
  postGeneralEntryAction, postTrustReceiptAction, recordTrustReceiptAction,
  requestLawFoundationAction, requestTrustDisbursementAction, requestTrustTransferAction,
  requestTrustWithdrawalAction, reverseGeneralEntryAction, reverseTrustEntryAction,
  setFiscalAnchorAction, setLicenseProfileAction,
} from "./actions";
import { PendingWithdrawals } from "./pending-withdrawals";
import { Slice2Decisions } from "./slice2-decisions";

export const dynamic = "force-dynamic";

const inputCls = "h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]";
const purposeLabel = (code: string) => code.replace(/_/g, " ");

// Ledger value dates are wall dates: legacy rows store UTC midnight and
// date-field entries store UTC noon. Rendering those in the org zone
// shifts legacy rows a day earlier than the CSV (which prints the UTC
// date). Date-only encodings render in UTC; true instants (approvals,
// deposits recorded "now") render in the org zone.
function fmtTrustDate(d: Date, tz: string): string {
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  const dateOnly = (mins === 0 || mins === 720) && d.getUTCSeconds() === 0;
  return fmtDateLong(d, dateOnly ? "UTC" : tz);
}

function JournalTable({ rows, direction, tz }: { rows: JournalRow[]; direction: string; tz: string }) {
  if (rows.length === 0) {
    return <EmptyState title={`No ${direction} entries yet`} body="Entries appear here in chronological order with a running balance." />;
  }
  return (
    <div className="overflow-x-auto">
      <table className="od-responsive mt-4 w-full border-collapse text-[15px]">
        <thead>
          <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
            <th className="py-2 pr-2 font-medium">Date</th>
            <th className="py-2 pr-2 font-medium">{direction === "receipt" ? "Payer" : "Payee"}</th>
            <th className="py-2 pr-2 font-medium">Client / matter</th>
            <th className="py-2 pr-2 font-medium">Method</th>
            <th className="py-2 pr-2 font-medium">Purpose</th>
            <th className="py-2 pr-2 font-medium">Amount</th>
            <th className="py-2 font-medium">Running balance</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="border-b border-[#d9dee6] last:border-0">
              <td data-label="Date" className="py-3 pr-2">{fmtTrustDate(r.valueDate, tz)}</td>
              <td data-label={direction === "receipt" ? "Payer" : "Payee"} className="py-3 pr-2 font-semibold">
                {r.counterpartyName}
                <div className="text-[13px] font-normal text-[#5b6577]">{purposeLabel(r.counterpartyType)}</div>
              </td>
              <td data-label="Client / matter" className="py-3 pr-2">
                {r.clientName ?? "—"}
                {r.matterTitle && <div className="text-[13px] text-[#5b6577]">{r.matterTitle} · <span className="font-mono">{r.matterReference}</span></div>}
                {r.accountLevel && <Pill tone="info">Account-level</Pill>}
              </td>
              <td data-label="Method" className="py-3 pr-2">
                {purposeLabel(r.method)}
                {r.documentNumber && <div className="text-[13px] text-[#5b6577]">#{r.documentNumber}</div>}
                {direction === "receipt" && (
                  <div className="text-[13px] text-[#5b6577]">
                    {r.depositedAt ? `Deposited ${fmtTrustDate(r.depositedAt, tz)}` : r.undepositedOverdue ? "Not deposited — past next banking day" : "Deposit pending"}
                  </div>
                )}
              </td>
              <td data-label="Purpose" className="py-3 pr-2">
                {purposeLabel(r.purposeCode)}
                {r.purposeDetail && <div className="text-[13px] text-[#5b6577]">{r.purposeDetail}</div>}
                {r.legacyIncomplete && <Pill tone="amber">Legacy — fields not captured</Pill>}
                {r.entryKind === "reversal" && <Pill tone="red">Reversal</Pill>}
                {r.reversalOfId && <Pill tone="info">Linked original entry</Pill>}
              </td>
              <td data-label="Amount" className="py-3 pr-2 font-semibold">{fmtCents(r.amountCents)}</td>
              <td data-label="Running balance" className="py-3">{fmtCents(r.runningBalanceCents)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}


function GeneralTable({ rows, tz }: { rows: GeneralJournalRow[]; tz: string }) {
  return (
    <div className="overflow-x-auto">
      <table className="od-responsive mt-2 w-full border-collapse text-[15px]">
        <thead>
          <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
            <th className="py-2 pr-2 font-medium">Date</th>
            <th className="py-2 pr-2 font-medium">Counterparty</th>
            <th className="py-2 pr-2 font-medium">Client / matter</th>
            <th className="py-2 pr-2 font-medium">Method</th>
            <th className="py-2 pr-2 font-medium">Purpose</th>
            <th className="py-2 pr-2 font-medium">Amount</th>
            <th className="py-2 font-medium">Running balance</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="border-b border-[#d9dee6] last:border-0">
              <td data-label="Date" className="py-3 pr-2">{fmtTrustDate(r.valueDate, tz)}</td>
              <td data-label="Counterparty" className="py-3 pr-2 font-semibold">
                {r.counterpartyName}
                <div className="text-[13px] font-normal text-[#5b6577]">{purposeLabel(r.counterpartyType)} · {r.accountDesignation}</div>
              </td>
              <td data-label="Client / matter" className="py-3 pr-2">
                {r.clientName ?? "—"}
                {r.matterTitle && <div className="text-[13px] text-[#5b6577]">{r.matterTitle} · <span className="font-mono">{r.matterReference}</span></div>}
              </td>
              <td data-label="Method" className="py-3 pr-2">
                {purposeLabel(r.method)}
                {r.documentNumber && <div className="text-[13px] text-[#5b6577]">#{r.documentNumber}</div>}
              </td>
              <td data-label="Purpose" className="py-3 pr-2">
                {purposeLabel(r.purposeCode)}
                {r.purposeDetail && <div className="text-[13px] text-[#5b6577]">{r.purposeDetail}</div>}
                {r.trustEntryId && <Pill tone="info">Linked trust entry</Pill>}
                {r.entryKind === "reversal" && <Pill tone="red">Reversal</Pill>}
              </td>
              <td data-label="Amount" className="py-3 pr-2 font-semibold">{fmtCents(r.amountCents)}</td>
              <td data-label="Running balance" className="py-3">{fmtCents(r.runningBalanceCents)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

async function TrustPageContent({ searchParams }: { searchParams: Promise<{ clientId?: string; accountId?: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  requireOrgPermission(actor, "trust", "read");
  const db = getDb();
  const sp = await searchParams;
  const tz = await orgTimezone(db, ctx.user.organizationId);
  const [overview, pending, available, slice2] = await Promise.all([
    listTrustOverview(db, actor),
    listPendingWithdrawals(db, actor),
    ledgerAvailable(db),
    slice2Available(db),
  ]);
  const matters = overview.perMatter;
  const canWrite = hasPermission(ctx.user.roles, "trust", "write");
  const canApprove = hasPermission(ctx.user.roles, "trust", "approve");
  const isOwner = ctx.user.roles.includes("Firm Owner");

  const header = (
    <>
      <PageHeader title={<>Trust &amp; Retainers <Pill tone="amber">Beta</Pill></>}
        subtitle={<>Trust money is held separately from fees. Every balance is derived from the ledger — never a stored figure.</>} />
      <div className="mb-4">
        <Callout tone="amber"><strong>{BYLAW9_G1_WORDING}</strong></Callout>
      </div>
      {!available && (
        <div className="mb-4">
          <Callout tone="amber">{LEDGER_MIGRATION_PENDING_LABEL}</Callout>
        </div>
      )}
      {available && !slice2 && (
        <div className="mb-4">
          <Callout tone="amber">{SLICE2_MIGRATION_PENDING_LABEL}</Callout>
        </div>
      )}
    </>
  );

  const stats = (
    <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      <StatCard figure={fmtMoney(overview.balance)} caption="Trust balance on your matters — separate, never fees" action={<span><Pill tone="teal">Trust — separate</Pill></span>} />
      <StatCard figure={fmtMoney(overview.received)} caption="Trust received on your matters" />
      <StatCard figure={fmtMoney(overview.used)} caption="Trust used on your matters" />
      <StatCard figure={String(pending.length)} caption="Withdrawals waiting for a second approver" action={<Link href="/app/retainer">Retainers →</Link>} />
    </div>
  );

  const pendingCard = (
    <PendingWithdrawals
      pending={pending.map((p) => ({
        requestId: p.requestId, matterTitle: p.matterTitle, matterReference: p.matterReference,
        amount: p.amount, amountCents: p.amountCents, note: p.note, requestedById: p.requestedById,
        requestedByName: p.requestedByName, requestedAtLabel: fmtDateLong(p.requestedAt, tz),
        payeeName: p.payeeName, purposeCode: p.purposeCode,
      }))}
      canApprove={canApprove}
      currentUserId={ctx.user.id}
    />
  );

  if (!available) {
    // Legacy whole-dollar view until the migration is approved/applied.
    return (
      <div className="trust-print">
        {header}{stats}{pendingCard}
        <Card className="mb-6">
          <h2>Trust by matter</h2>
          {matters.length === 0 ? (
            <EmptyState title="No trust balances yet" body="Record a trust receipt against a matter to open its trust balance." />
          ) : (
            <table className="od-responsive mt-4 w-full border-collapse text-[15px]">
              <thead><tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                <th className="py-2 pr-2 font-medium">Matter</th><th className="py-2 pr-2 font-medium">Received</th>
                <th className="py-2 pr-2 font-medium">Used</th><th className="py-2 pr-2 font-medium">Balance</th>
                <th className="py-2 font-medium">Retainer alert</th></tr></thead>
              <tbody>
                {matters.map((m) => (
                  <tr key={m.matterId} className="border-b border-[#d9dee6] last:border-0">
                    <td data-label="Matter" className="py-3 pr-2 font-semibold">
                      <Link href={`/app/matters/${m.matterId}`}>{m.title}</Link>
                      <div className="text-[13px] font-normal text-[#5b6577]">{m.clientName} · <span className="font-mono">{m.reference}</span></div>
                    </td>
                    <td data-label="Received" className="py-3 pr-2">{fmtMoney(m.received)}</td>
                    <td data-label="Used" className="py-3 pr-2">{fmtMoney(m.used)}</td>
                    <td data-label="Balance" className="py-3 pr-2 font-semibold">{fmtMoney(m.balance)}</td>
                    <td data-label="Retainer alert" className="py-3">
                      {m.thresholdAlertAt == null ? <span className="text-[#5b6577]">No threshold set</span>
                        : m.belowThreshold ? <Pill tone="amber">Below {fmtMoney(m.thresholdAlertAt)} — replenish</Pill>
                        : <span className="text-[#5b6577]">Alert below {fmtMoney(m.thresholdAlertAt)}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
        {canWrite && (
          <div className="grid gap-6 lg:grid-cols-2">
            <Card>
              <h2>Record a trust receipt</h2>
              <p className="mb-3 text-[13px] text-[#5b6577]">Legacy whole-dollar form until the ledger migration is applied.</p>
              <ActionForm action={recordTrustReceiptAction} submitLabel="Record receipt">
                <Field label="Matter" htmlFor="receipt-matter">
                  <select name="matterId" id="receipt-matter" required className={inputCls}>
                    {matters.map((m) => <option key={m.matterId} value={m.matterId}>{m.title} ({m.reference})</option>)}
                  </select>
                </Field>
                <Field label="Type" htmlFor="receipt-type">
                  <select name="type" id="receipt-type" className={inputCls}>
                    <option value="Received">Received — new money into trust</option>
                    <option value="Replenished">Replenished — topping the retainer up</option>
                  </select>
                </Field>
                <Field label="Amount ($)" htmlFor="receipt-amount">
                  <input name="amount" id="receipt-amount" inputMode="decimal" required placeholder="5000" className={inputCls} />
                  <FormFieldError name="amount" />
                </Field>
                <Field label="Note" htmlFor="receipt-note">
                  <input name="note" id="receipt-note" placeholder="Retainer on account" className={inputCls} />
                </Field>
              </ActionForm>
            </Card>
            <Card>
              <h2>Request a trust withdrawal</h2>
              <p className="mb-3 text-[13px] text-[#5b6577]">Nothing moves until a second person approves it (dual control).</p>
              <ActionForm action={requestTrustWithdrawalAction} submitLabel="Request withdrawal">
                <Field label="Matter" htmlFor="withdraw-matter">
                  <select name="matterId" id="withdraw-matter" required className={inputCls}>
                    {matters.map((m) => <option key={m.matterId} value={m.matterId}>{m.title} ({m.reference}) — balance {fmtMoney(m.balance)}</option>)}
                  </select>
                </Field>
                <Field label="Amount ($)" htmlFor="withdraw-amount">
                  <input name="amount" id="withdraw-amount" inputMode="decimal" required placeholder="500" className={inputCls} />
                  <FormFieldError name="amount" />
                </Field>
                <Field label="Note" htmlFor="withdraw-note">
                  <input name="note" id="withdraw-note" placeholder="Applied to invoice — fees" className={inputCls} />
                </Field>
              </ActionForm>
            </Card>
          </div>
        )}
      </div>
    );
  }

  // ---- Ledger view ----
  const trustAccounts = (await listFinancialAccounts(db, actor)).filter((a) => a.kind !== "general");
  const allAccounts = await listFinancialAccounts(db, actor);
  const accountId = sp.accountId && trustAccounts.some((a) => a.id === sp.accountId) ? sp.accountId : undefined;
  const [receiptsJournal, disbursementsJournal, gate, quarantine, settings, myProfile] = await Promise.all([
    listJournal(db, actor, { direction: "receipt", financialAccountId: accountId }),
    listJournal(db, actor, { direction: "disbursement", financialAccountId: accountId }),
    quarantineGate(db, actor.organizationId),
    listQuarantine(db, actor),
    getOrgTrustSettings(db, actor.organizationId),
    getLicenseProfile(db, actor.userId),
  ]);
  const clients = [...new Map(matters.map((m) => [m.clientId, m.clientName])).entries()]
    .map(([id, name]) => ({ id, name }));
  const selectedClientId = sp.clientId && clients.some((c) => c.id === sp.clientId) ? sp.clientId : clients[0]?.id;
  const clientLedger = selectedClientId ? await listClientLedger(db, actor, selectedClientId).catch(() => null) : null;
  const invoices = await db.invoice.findMany({
    where: { matterId: { in: matters.map((m) => m.matterId) }, status: { not: "draft" } },
    select: { id: true, number: true, matterId: true },
    orderBy: { createdAt: "desc" }, take: 50,
  });
  const firmUsers = isOwner
    ? await db.user.findMany({
        where: { organizationId: actor.organizationId, status: "active" },
        select: { id: true, name: true, licenseProfile: { select: { isLicensee: true, licenceNumber: true } } },
        orderBy: { name: "asc" },
      })
    : [];
  const undeposited = receiptsJournal.filter((r) => !r.depositedAt && !r.legacyIncomplete);
  const generalAccounts = allAccounts.filter((a) => a.kind === "general" && a.status === "active");
  const [cashBook, transfers, generalReceipts, generalDisbursements, feesBook, referralFees, lfRequests] =
    slice2
      ? await Promise.all([
          listCashBook(db, actor), listTransfers(db, actor),
          listGeneralJournal(db, actor, { direction: "receipt" }),
          listGeneralJournal(db, actor, { direction: "disbursement" }),
          listFeesBook(db, actor), listReferralFees(db, actor),
          listLawFoundationRequests(db, actor),
        ])
      : [[], [], [], [], await listFeesBook(db, actor), [], []];
  const licensees = await db.user.findMany({
    where: { organizationId: actor.organizationId, status: "active", licenseProfile: { isLicensee: true } },
    select: {
      id: true, name: true, licenseProfile: { select: { licenseeType: true } },
      userRoles: { select: { role: { select: { name: true } } } },
    },
    orderBy: { name: "asc" },
  }).catch(() => []);
  // Approvers must be recorded licensees who also hold a trust-approve
  // role (Lawyer / Managing Partner / Firm Owner) — M2/H2, G1 confirm.
  const approverLicensees = licensees.filter((u) =>
    u.userRoles.some((r) => ["Lawyer", "Managing Partner", "Firm Owner"].includes(r.role.name)));
  const mixedAccounts = trustAccounts.filter((a) => a.kind === "trust_mixed" && a.status === "active");
  const lfPayable = new Map<string, bigint>();
  for (const a of mixedAccounts) {
    lfPayable.set(a.id, await lawFoundationPayableCents(db, actor.organizationId, a.id));
  }
  const feesExceptionCash = cashBook.filter((r) => r.exceptionCode === "fees_disbursements_expenses" && r.reversedCents < r.amountCents);
  const inadvertentCorrections = disbursementsJournal.filter((r) => r.purposeCode === "inadvertent_deposit_correction");
  const allJournalRows = [...receiptsJournal, ...disbursementsJournal]
    .sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime()).slice(0, 100);

  return (
    <div className="trust-print">
      {header}{stats}
      <nav className="mb-6 flex flex-wrap gap-2 text-[14px]" aria-label="Trust sections">
        {[["#accounts", "Accounts"], ["#receipts-journal", "Receipts journal"], ["#disbursements-journal", "Disbursements journal"],
          ["#client-ledger", "Client ledger"], ["#record", "Record"], ["#cash-book", "Cash book"], ["#transfers", "Transfers"],
          ["#general", "General journals"], ["#fees-book", "Fees book"], ["#referral", "Referral fees"],
          ["#interest", "Interest"], ["#reverse", "Reverse entry"], ["#quarantine", "Legacy quarantine"], ["#admin", "Licence & fiscal"]].map(([href, label]) => (
          <a key={href} href={href} className="rounded-full border border-[#d9dee6] bg-white px-3 py-1.5 font-medium">{label}</a>
        ))}
        <Link href="/app/trust/electronic-transfers" className="rounded-full border border-[#1d4ed8] bg-white px-3 py-1.5 font-semibold text-[#1d4ed8]">Electronic transfers — Form 9A (Beta)</Link>
      </nav>
      {pendingCard}
      {undeposited.length > 0 && (
        <div className="mb-4">
          <Callout tone="amber">
            {undeposited.length} receipt(s) not yet marked deposited
            {undeposited.some((r) => r.undepositedOverdue) ? " — at least one is past the next banking day." : "."}
          </Callout>
        </div>
      )}

      <Card className="mb-6" >
        <div id="accounts" />
        <h2>Trust accounts registry</h2>
        <p className="mb-3 text-[13px] text-[#5b6577]">
          Every entry names its account. Mixed-trust interest is directed to the Law Foundation of Ontario.
          Full account numbers are never stored — last 4 digits only. {TRUST_RBAC_NOTE}
        </p>
        {allAccounts.length === 0 ? (
          <EmptyState title="No accounts registered" body="The Firm Owner registers the firm's trust and general accounts here." />
        ) : (
          <table className="od-responsive mt-4 w-full border-collapse text-[15px]">
            <thead><tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
              <th className="py-2 pr-2 font-medium">Account</th><th className="py-2 pr-2 font-medium">Kind</th>
              <th className="py-2 pr-2 font-medium">Balance (derived)</th><th className="py-2 pr-2 font-medium">Reserved</th>
              <th className="py-2 font-medium">Available</th></tr></thead>
            <tbody>
              {allAccounts.map((a) => (
                <tr key={a.id} className="border-b border-[#d9dee6] last:border-0">
                  <td data-label="Account" className="py-3 pr-2 font-semibold">
                    {a.accountDesignation} {a.accountNumberMasked ?? ""}
                    <div className="text-[13px] font-normal text-[#5b6577]">{a.institutionName} · {a.status}
                      {a.kind !== "general" && !a.legacyAttestedAt && " · legacy attestation pending"}</div>
                    <div className="text-[13px] font-normal text-[#5b6577]">{a.authorizationLabel}</div>
                  </td>
                  <td data-label="Kind" className="py-3 pr-2">{purposeLabel(a.kind)}</td>
                  <td data-label="Balance" className="py-3 pr-2 font-semibold">{fmtCents(a.balanceCents)}</td>
                  <td data-label="Reserved" className="py-3 pr-2">{fmtCents(a.reservedCents)}</td>
                  <td data-label="Available" className="py-3">{fmtCents(a.availableCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {isOwner && (
          <div className="mt-6 grid gap-6 lg:grid-cols-2">
            <div>
              <h3 className="mb-2 font-semibold">Register an account</h3>
              <ActionForm action={createFinancialAccountAction} submitLabel="Register account">
                <Field label="Kind" htmlFor="acct-kind">
                  <select name="kind" id="acct-kind" className={inputCls}>
                    <option value="trust_mixed">Mixed trust</option>
                    <option value="trust_client_specific">Client-specific trust</option>
                    <option value="general">General (operating)</option>
                  </select>
                </Field>
                <Field label="Institution" htmlFor="acct-inst">
                  <input name="institutionName" id="acct-inst" required placeholder="Bank name" className={inputCls} />
                  <FormFieldError name="institutionName" />
                </Field>
                <Field label="Account designation" htmlFor="acct-desig" hint="Trust designations must contain the word trust.">
                  <input name="accountDesignation" id="acct-desig" required placeholder="Firm Name Trust Account" className={inputCls} />
                  <FormFieldError name="accountDesignation" />
                </Field>
                <Field label="Last 4 digits (optional)" htmlFor="acct-last4">
                  <input name="accountNumberLast4" id="acct-last4" inputMode="numeric" maxLength={4} placeholder="4821" className={inputCls} />
                  <FormFieldError name="accountNumberLast4" />
                </Field>
                <Field label="Client (client-specific only)" htmlFor="acct-client">
                  <select name="clientId" id="acct-client" className={inputCls}>
                    <option value="">—</option>
                    {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </Field>
              </ActionForm>
            </div>
            <div>
              <h3 className="mb-2 font-semibold">Attest a legacy account</h3>
              <ActionForm action={attestLegacyAccountAction} submitLabel="Attest account">
                <Field label="Account" htmlFor="attest-acct">
                  <select name="accountId" id="attest-acct" required className={inputCls}>
                    {allAccounts.map((a) => <option key={a.id} value={a.id}>{a.accountDesignation}</option>)}
                  </select>
                </Field>
                <Field label="Institution" htmlFor="attest-inst">
                  <input name="institutionName" id="attest-inst" required className={inputCls} />
                </Field>
                <Field label="Account designation" htmlFor="attest-desig">
                  <input name="accountDesignation" id="attest-desig" required className={inputCls} />
                </Field>
                <Field label="Last 4 digits (optional)" htmlFor="attest-last4">
                  <input name="accountNumberLast4" id="attest-last4" inputMode="numeric" maxLength={4} className={inputCls} />
                </Field>
              </ActionForm>
              <h3 className="mb-2 mt-6 font-semibold">Close an account ($0 balance required)</h3>
              <ActionForm action={closeFinancialAccountAction} submitLabel="Close account" buttonVariant="secondary">
                <Field label="Account" htmlFor="close-acct">
                  <select name="accountId" id="close-acct" required className={inputCls}>
                    {allAccounts.filter((a) => a.status === "active").map((a) => <option key={a.id} value={a.id}>{a.accountDesignation}</option>)}
                  </select>
                </Field>
              </ActionForm>
            </div>
          </div>
        )}
      </Card>

      <Card className="mb-6">
        <div id="receipts-journal" />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2>Trust receipts journal</h2>
          <span className="flex gap-2 text-[14px]">
            <a className="font-semibold text-[#1d4ed8]" href="/app/trust/export?type=receipts">CSV</a>
            <a className="font-semibold text-[#1d4ed8]" href="#receipts-journal" onClick={undefined}>Print: use browser print</a>
          </span>
        </div>
        <JournalTable rows={receiptsJournal} direction="receipt" tz={tz} />
        {undeposited.length > 0 && canWrite && (
          <div className="mt-4">
            <h3 className="mb-2 font-semibold">Mark a receipt deposited</h3>
            <ActionForm action={markDepositedAction} submitLabel="Mark deposited" buttonVariant="secondary">
              <Field label="Receipt" htmlFor="dep-entry">
                <select name="entryId" id="dep-entry" required className={inputCls}>
                  {undeposited.map((r) => (
                    <option key={r.id} value={r.id}>{fmtTrustDate(r.valueDate, tz)} — {r.counterpartyName} — {fmtCents(r.amountCents)}</option>
                  ))}
                </select>
              </Field>
              <Field label="Deposited date" htmlFor="dep-date">
                <input name="depositedAt" id="dep-date" type="date" className={inputCls} />
              </Field>
            </ActionForm>
          </div>
        )}
      </Card>

      <Card className="mb-6">
        <div id="disbursements-journal" />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2>Trust disbursements journal</h2>
          <a className="text-[14px] font-semibold text-[#1d4ed8]" href="/app/trust/export?type=disbursements">CSV</a>
        </div>
        <JournalTable rows={disbursementsJournal} direction="disbursement" tz={tz} />
      </Card>

      <Card className="mb-6">
        <div id="client-ledger" />
        <h2>Client trust ledger</h2>
        <form method="get" className="mt-3 flex flex-wrap items-end gap-3">
          <Field label="Client" htmlFor="ledger-client">
            <select name="clientId" id="ledger-client" defaultValue={selectedClientId ?? ""} className={inputCls}>
              {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </Field>
          <Button type="submit" variant="secondary">Show ledger</Button>
          {selectedClientId && (
            <a className="pb-2 text-[14px] font-semibold text-[#1d4ed8]" href={`/app/trust/export?type=client&clientId=${selectedClientId}`}>CSV</a>
          )}
        </form>
        {clientLedger ? (
          <>
            <p className="mt-2 text-[15px]">
              <strong>{clientLedger.clientName}</strong> — unexpended balance <strong>{fmtCents(clientLedger.balanceCents)}</strong>
              {clientLedger.reservedCents > 0n && <> · reserved {fmtCents(clientLedger.reservedCents)} · available {fmtCents(clientLedger.availableCents)}</>}
            </p>
            {clientLedger.perMatter.length > 1 && (
              <p className="mt-1 text-[13px] text-[#5b6577]">
                By matter: {clientLedger.perMatter.map((m) => `${m.title} (${m.reference}) ${fmtCents(m.balanceCents)}`).join(" · ")}
              </p>
            )}
            <JournalTable rows={clientLedger.rows} direction="receipt" tz={tz} />
          </>
        ) : (
          <EmptyState title="No client ledger to show" body="Record a trust receipt against a matter first." />
        )}
      </Card>

      {canWrite && (
        <div id="record" className="mb-6 grid gap-6 lg:grid-cols-2">
          <Card>
            <h2>Record a trust receipt</h2>
            <p className="mb-3 text-[13px] text-[#5b6577]">
              Cheque, EFT and cash receipts are enabled{slice2 ? "" : " once the Slice 2 migration is applied"}.
              Cash needs the duplicate-receipt signatures below. {CASH_CAP_LABEL}
            </p>
            <ActionForm action={postTrustReceiptAction} submitLabel="Post receipt">
              <Field label="Trust account" htmlFor="r-account">
                <select name="financialAccountId" id="r-account" required className={inputCls}>
                  {trustAccounts.filter((a) => a.status === "active").map((a) => <option key={a.id} value={a.id}>{a.accountDesignation}</option>)}
                </select>
              </Field>
              <Field label="Matter" htmlFor="r-matter">
                <select name="matterId" id="r-matter" required className={inputCls}>
                  {matters.map((m) => <option key={m.matterId} value={m.matterId}>{m.title} ({m.reference}) — {m.clientName}</option>)}
                </select>
              </Field>
              <Field label="Amount (CAD)" htmlFor="r-amount" hint="Dollars and cents, e.g. 1250.50">
                <input name="amount" id="r-amount" inputMode="decimal" required placeholder="5000.00" className={inputCls} />
                <FormFieldError name="amount" />
              </Field>
              <Field label="Method" htmlFor="r-method">
                <select name="method" id="r-method" className={inputCls}>
                  <option value="cheque">Cheque</option>
                  <option value="eft">EFT</option>
                  <option value="cash" disabled={!slice2}>
                    {slice2 ? "Cash (cash book + duplicate signatures)" : "Cash — Slice 2 migration pending"}
                  </option>
                  {Object.entries(DISABLED_RECEIPT_METHOD_LABELS).map(([v, label]) => (
                    <option key={v} value={v} disabled>{label}</option>
                  ))}
                </select>
                <FormFieldError name="method" />
              </Field>
              <Field label="Cheque / confirmation number" htmlFor="r-doc">
                <input name="documentNumber" id="r-doc" className={inputCls} />
                <FormFieldError name="documentNumber" />
              </Field>
              <Field label="Payer" htmlFor="r-payer">
                <input name="payerName" id="r-payer" required placeholder="Who paid" className={inputCls} />
                <FormFieldError name="payerName" />
              </Field>
              <Field label="Payer type" htmlFor="r-payer-type">
                <select name="payerType" id="r-payer-type" className={inputCls}>
                  <option value="client">Client</option>
                  <option value="third_party">Third party</option>
                  <option value="licensee">Licensee</option>
                  <option value="bank">Bank</option>
                  <option value="other">Other</option>
                </select>
              </Field>
              <Field label="Purpose" htmlFor="r-purpose">
                <select name="purposeCode" id="r-purpose" className={inputCls}>
                  <option value="retainer">Retainer</option>
                  <option value="settlement_funds">Settlement funds</option>
                  <option value="disbursement_funds">Disbursement funds</option>
                  <option value="interest">Interest (client-specific account)</option>
                  <option value="other_receipt">Other receipt</option>
                </select>
              </Field>
              <Field label="Purpose detail" htmlFor="r-detail">
                <input name="purposeDetail" id="r-detail" className={inputCls} />
              </Field>
              <fieldset className="mb-4 rounded-[8px] border border-[#d9dee6] p-3">
                <legend className="px-1 text-[13px] font-semibold">Cash only — duplicate cash receipt (s.19)</legend>
                <Field label="Payer signature (typed attestation)" htmlFor="r-payer-sig">
                  <input name="payerSignature" id="r-payer-sig" placeholder="Payer typed name / signature attestation" className={inputCls} />
                </Field>
                <Field label="Or: payer signature unobtainable despite reasonable efforts — reason" htmlFor="r-payer-sig-reason">
                  <input name="payerSignatureUnobtainableReason" id="r-payer-sig-reason" className={inputCls} />
                </Field>
                <Field label="Recipient signature (typed attestation, always required)" htmlFor="r-recipient-sig">
                  <input name="recipientSignature" id="r-recipient-sig" placeholder="Recipient typed name / signature attestation" className={inputCls} />
                  <FormFieldError name="recipientSignature" />
                </Field>
                <Field label="Cash exception (only if over the $7,500 cap)" htmlFor="r-cash-exception">
                  <select name="cashExceptionCode" id="r-cash-exception" className={inputCls}>
                    <option value="">No exception — cap applies</option>
                    {Object.entries(CASH_EXCEPTION_LABELS).map(([v, label]) => (
                      <option key={v} value={v}>{label}</option>
                    ))}
                  </select>
                </Field>
                <Field label="Exception evidence note" htmlFor="r-cash-evidence">
                  <input name="cashExceptionEvidence" id="r-cash-evidence" className={inputCls} />
                  <FormFieldError name="exceptionEvidenceNote" />
                </Field>
                <Field label="Exception approved by (second licensee with trust-approve role: Lawyer / Managing Partner / Firm Owner — G1 confirm)" htmlFor="r-cash-approver">
                  <select name="cashExceptionApprovedById" id="r-cash-approver" className={inputCls}>
                    <option value="">—</option>
                    {approverLicensees.map((u) => (
                      <option key={u.id} value={u.id}>{u.name} ({u.licenseProfile?.licenseeType ?? "licensee"})</option>
                    ))}
                  </select>
                </Field>
                <p className="text-[13px] text-[#5b6577]">
                  Typed attestations are stored as evidence — not a qualified e-signature. The duplicate is issued to the payer and recorded in the cash book.
                </p>
              </fieldset>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Received date" htmlFor="r-received">
                  <input name="receivedAt" id="r-received" type="date" className={inputCls} />
                </Field>
                <Field label="Deposited date (if deposited)" htmlFor="r-deposited">
                  <input name="depositedAt" id="r-deposited" type="date" className={inputCls} />
                </Field>
              </div>
              <label className="mb-4 flex items-start gap-2 text-[14px]">
                <input type="checkbox" name="attestation" required className="mt-1 h-4 w-4" />
                <span>These funds are held in trust in connection with legal services for this client.</span>
              </label>
              <FormFieldError name="attestation" />
            </ActionForm>
          </Card>

          <Card>
            <h2>Request a trust withdrawal</h2>
            <p className="mb-3 text-[13px] text-[#5b6577]">
              Cheque disbursements, plus cash only to refund fees-exception cash. Electronic transfers
              run through the Form 9A page (Slice 3, Beta — signed requisition, dual/single licensee control). The amount is reserved immediately; a second licensee
              approves. Overdrawing the client, matter, or account balance is blocked. Fees,
              disbursement reimbursement and inadvertent correction paid to the firm create a linked
              general-account receipt.
            </p>
            <ActionForm action={requestTrustDisbursementAction} submitLabel="Request withdrawal">
              <Field label="Trust account" htmlFor="w-account">
                <select name="financialAccountId" id="w-account" required className={inputCls}>
                  {trustAccounts.filter((a) => a.status === "active").map((a) => <option key={a.id} value={a.id}>{a.accountDesignation} — available {fmtCents(a.availableCents)}</option>)}
                </select>
              </Field>
              <Field label="Matter" htmlFor="w-matter">
                <select name="matterId" id="w-matter" required className={inputCls}>
                  {matters.map((m) => <option key={m.matterId} value={m.matterId}>{m.title} ({m.reference}) — balance {fmtMoney(m.balance)}</option>)}
                </select>
              </Field>
              <Field label="Amount (CAD)" htmlFor="w-amount" hint="Dollars and cents, e.g. 500.25">
                <input name="amount" id="w-amount" inputMode="decimal" required placeholder="500.00" className={inputCls} />
                <FormFieldError name="amount" />
              </Field>
              <Field label="Method" htmlFor="w-method">
                <select name="method" id="w-method" className={inputCls}>
                  <option value="cheque">Cheque</option>
                  <option value="cash" disabled={!slice2}>
                    {slice2 ? "Cash — fees-exception refund only" : "Cash — Slice 2 migration pending"}
                  </option>
                  {Object.entries(DISABLED_DISBURSEMENT_METHOD_LABELS).filter(([v]) => v !== "cash").map(([v, label]) => (
                    <option key={v} value={v} disabled>{label}</option>
                  ))}
                </select>
              </Field>
              <Field label="Cheque number (if known)" htmlFor="w-doc">
                <input name="documentNumber" id="w-doc" className={inputCls} />
              </Field>
              <Field label="Payee" htmlFor="w-payee">
                <input name="payeeName" id="w-payee" required placeholder="Who is being paid" className={inputCls} />
                <FormFieldError name="payeeName" />
              </Field>
              <Field label="Payee type" htmlFor="w-payee-type">
                <select name="payeeType" id="w-payee-type" className={inputCls}>
                  <option value="client">Client</option>
                  <option value="third_party">Third party</option>
                  <option value="firm_general">Firm general account (fees / reimbursement / inadvertent correction only)</option>
                  <option value="licensee">Licensee</option>
                  <option value="law_foundation">Law Foundation of Ontario</option>
                  <option value="other">Other</option>
                </select>
              </Field>
              <Field label="Permitted purpose" htmlFor="w-purpose">
                <select name="purposeCode" id="w-purpose" className={inputCls}>
                  <option value="client_payment">Payment to client</option>
                  <option value="on_behalf_disbursement">Disbursement on behalf of client</option>
                  <option value="fees">Fees (issued invoice required)</option>
                  <option value="disbursement_reimbursement">Disbursement reimbursement</option>
                  <option value="inadvertent_deposit_correction">Inadvertent deposit correction</option>
                  <option value="cash_refund_fees_exception">Cash refund — fees-exception cash only</option>
                  <option value="unclaimed_remittance">Unclaimed funds remittance</option>
                  <option value="other_with_reason">Other (reason + licensee approver required)</option>
                  <option value="law_foundation_interest" disabled>Law Foundation interest — use the Interest section</option>
                  <option value="transfer_same_client" disabled>Transfer — use the Transfers section</option>
                </select>
              </Field>
              <Field label="Invoice (fees only)" htmlFor="w-invoice">
                <select name="invoiceId" id="w-invoice" className={inputCls}>
                  <option value="">—</option>
                  {invoices.map((i) => <option key={i.id} value={i.id}>{i.number}</option>)}
                </select>
                <FormFieldError name="invoiceId" />
              </Field>
              <Field label="Purpose detail / reason" htmlFor="w-detail">
                <input name="purposeDetail" id="w-detail" className={inputCls} />
                <FormFieldError name="purposeDetail" />
              </Field>
              <Field label="General account (trust-to-general: fees / reimbursement / correction to firm)" htmlFor="w-general">
                <select name="generalAccountId" id="w-general" className={inputCls}>
                  <option value="">—</option>
                  {generalAccounts.map((a) => <option key={a.id} value={a.id}>{a.accountDesignation}</option>)}
                </select>
                <FormFieldError name="generalAccountId" />
              </Field>
              <Field label="Original cash receipt (cash refund only)" htmlFor="w-cash-refund">
                <select name="cashRefundOfEntryId" id="w-cash-refund" className={inputCls}>
                  <option value="">—</option>
                  {feesExceptionCash.map((r) => (
                    <option key={r.id} value={r.ledgerEntryId}>
                      {fmtTrustDate(r.date, tz)} — {r.payerName} — {fmtCents(r.amountCents)} — {r.matterTitle}
                    </option>
                  ))}
                </select>
              </Field>
            </ActionForm>
            {pending.length > 0 && (
              <div className="mt-6">
                <h3 className="mb-2 font-semibold">Cancel a pending request (releases its reservation)</h3>
                <ActionForm action={cancelWithdrawalAction} submitLabel="Cancel request" buttonVariant="secondary">
                  <Field label="Request" htmlFor="c-request">
                    <select name="requestId" id="c-request" required className={inputCls}>
                      {pending.map((p) => (
                        <option key={p.requestId} value={p.requestId}>{p.matterTitle} — {fmtMoney(p.amount)} — {p.payeeName ?? "payee not captured"}</option>
                      ))}
                    </select>
                  </Field>
                  <Field label="Reason" htmlFor="c-reason">
                    <input name="reason" id="c-reason" className={inputCls} />
                  </Field>
                </ActionForm>
              </div>
            )}
          </Card>
        </div>
      )}

      <Card className="mb-6">
        <div id="cash-book" />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2>Cash book</h2>
          {slice2 && <a className="text-[14px] font-semibold text-[#1d4ed8]" href="/app/trust/export?type=cash">CSV</a>}
        </div>
        <p className="mt-1 text-[13px] text-[#5b6577]">
          Duplicate cash receipts (s.19): date, payer, amount, client and file, both signatures.
          {` ${CASH_CAP_LABEL}`} Print: use browser print.
        </p>
        {!slice2 ? (
          <EmptyState title="Cash book activates with the Slice 2 migration" body={SLICE2_MIGRATION_PENDING_LABEL} />
        ) : cashBook.length === 0 ? (
          <EmptyState title="No cash receipts yet" body="Cash receipts recorded above appear here with their duplicate-receipt evidence." />
        ) : (
          <div className="overflow-x-auto">
            <table className="od-responsive mt-4 w-full border-collapse text-[15px]">
              <thead><tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                <th className="py-2 pr-2 font-medium">Date</th><th className="py-2 pr-2 font-medium">Payer</th>
                <th className="py-2 pr-2 font-medium">Client / file</th><th className="py-2 pr-2 font-medium">Signatures</th>
                <th className="py-2 pr-2 font-medium">Amount</th><th className="py-2 font-medium">Cumulative on file</th></tr></thead>
              <tbody>
                {cashBook.map((r) => (
                  <tr key={r.id} className="border-b border-[#d9dee6] last:border-0">
                    <td data-label="Date" className="py-3 pr-2">{fmtTrustDate(r.date, tz)}</td>
                    <td data-label="Payer" className="py-3 pr-2 font-semibold">{r.payerName}
                      {r.exceptionCode && <div className="text-[13px] font-normal text-[#5b6577]">Exception: {purposeLabel(r.exceptionCode)}</div>}
                      {r.reversed && <Pill tone="red">Reversed</Pill>}
                    </td>
                    <td data-label="Client / file" className="py-3 pr-2">{r.clientName}
                      <div className="text-[13px] text-[#5b6577]">{r.matterTitle} · <span className="font-mono">{r.matterReference}</span>{r.fileNumber ? ` · file ${r.fileNumber}` : ""}</div>
                    </td>
                    <td data-label="Signatures" className="py-3 pr-2">
                      <div className="text-[13px]">Payer: {r.payerSignatureUnobtainable ? `unobtainable — ${r.payerSignature}` : r.payerSignature}</div>
                      <div className="text-[13px]">Recipient: {r.recipientSignatureAttestation}</div>
                      <div className="text-[13px] text-[#5b6577]">Duplicate issued {fmtTrustDate(r.duplicateIssuedAt, tz)}</div>
                    </td>
                    <td data-label="Amount" className="py-3 pr-2 font-semibold">{fmtCents(r.amountCents)}</td>
                    <td data-label="Cumulative on file" className="py-3">{fmtCents(r.cumulativeFileCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card className="mb-6">
        <div id="transfers" />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2>Trust transfers</h2>
          {slice2 && <a className="text-[14px] font-semibold text-[#1d4ed8]" href="/app/trust/export?type=transfers">CSV</a>}
        </div>
        <p className="mt-1 text-[13px] text-[#5b6577]">
          Paired transfer-out / transfer-in entries, purpose on every row, reserved while pending,
          second licensee approves. Same-client matter/account moves and client-to-client moves both record here.
        </p>
        {!slice2 ? (
          <EmptyState title="Transfers activate with the Slice 2 migration" body={SLICE2_MIGRATION_PENDING_LABEL} />
        ) : (
          <>
            <h3 className="mb-2 mt-4 font-semibold">Transfers waiting for approval</h3>
            <Slice2Decisions
              kind="transfer"
              canApprove={canApprove}
              currentUserId={ctx.user.id}
              emptyLabel="No transfers waiting for approval."
              items={transfers.filter((t) => t.status === "pending").map((t) => ({
                id: t.id,
                label: `${fmtCents(t.amountCents)} — ${t.fromMatterTitle} (${t.fromMatterReference}) → ${t.toMatterTitle} (${t.toMatterReference})`,
                detail: `Purpose: ${t.purpose} · Requested by ${t.requestedByName ?? "someone in the firm"}`,
                requestedById: t.requestedById,
              }))}
            />
            {transfers.length > 0 && (
              <div className="overflow-x-auto">
                <table className="od-responsive mt-4 w-full border-collapse text-[15px]">
                  <thead><tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                    <th className="py-2 pr-2 font-medium">Date</th><th className="py-2 pr-2 font-medium">From</th>
                    <th className="py-2 pr-2 font-medium">To</th><th className="py-2 pr-2 font-medium">Purpose</th>
                    <th className="py-2 pr-2 font-medium">Amount</th><th className="py-2 font-medium">Status</th></tr></thead>
                  <tbody>
                    {transfers.map((t) => (
                      <tr key={t.id} className="border-b border-[#d9dee6] last:border-0">
                        <td data-label="Date" className="py-3 pr-2">{fmtTrustDate(t.decidedAt ?? t.createdAt, tz)}</td>
                        <td data-label="From" className="py-3 pr-2">{t.fromClientName}
                          <div className="text-[13px] text-[#5b6577]">{t.fromMatterTitle} · {t.fromAccountDesignation}</div></td>
                        <td data-label="To" className="py-3 pr-2">{t.toClientName}
                          <div className="text-[13px] text-[#5b6577]">{t.toMatterTitle} · {t.toAccountDesignation}</div></td>
                        <td data-label="Purpose" className="py-3 pr-2">{t.purpose}</td>
                        <td data-label="Amount" className="py-3 pr-2 font-semibold">{fmtCents(t.amountCents)}</td>
                        <td data-label="Status" className="py-3"><Pill tone={t.status === "approved" ? "teal" : "amber"}>{t.status}</Pill></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {canWrite && (
              <div className="mt-6 grid gap-6 lg:grid-cols-2">
                <div>
                  <h3 className="mb-2 font-semibold">Request a transfer</h3>
                  <ActionForm action={requestTrustTransferAction} submitLabel="Request transfer">
                    <Field label="From trust account" htmlFor="t-from-account">
                      <select name="fromFinancialAccountId" id="t-from-account" required className={inputCls}>
                        {trustAccounts.filter((a) => a.status === "active").map((a) => <option key={a.id} value={a.id}>{a.accountDesignation} — available {fmtCents(a.availableCents)}</option>)}
                      </select>
                    </Field>
                    <Field label="From matter" htmlFor="t-from-matter">
                      <select name="fromMatterId" id="t-from-matter" required className={inputCls}>
                        {matters.map((m) => <option key={m.matterId} value={m.matterId}>{m.title} ({m.reference}) — {m.clientName} — balance {fmtMoney(m.balance)}</option>)}
                      </select>
                    </Field>
                    <Field label="To trust account" htmlFor="t-to-account">
                      <select name="toFinancialAccountId" id="t-to-account" required className={inputCls}>
                        {trustAccounts.filter((a) => a.status === "active").map((a) => <option key={a.id} value={a.id}>{a.accountDesignation}</option>)}
                      </select>
                    </Field>
                    <Field label="To matter" htmlFor="t-to-matter">
                      <select name="toMatterId" id="t-to-matter" required className={inputCls}>
                        {matters.map((m) => <option key={m.matterId} value={m.matterId}>{m.title} ({m.reference}) — {m.clientName}</option>)}
                      </select>
                    </Field>
                    <Field label="Amount (CAD)" htmlFor="t-amount" hint="Dollars and cents, e.g. 1000.00">
                      <input name="amount" id="t-amount" inputMode="decimal" required placeholder="1000.00" className={inputCls} />
                      <FormFieldError name="amount" />
                    </Field>
                    <Field label="Purpose (required)" htmlFor="t-purpose">
                      <input name="purpose" id="t-purpose" required placeholder="Why this money moves" className={inputCls} />
                      <FormFieldError name="purpose" />
                    </Field>
                  </ActionForm>
                </div>
                {transfers.some((t) => t.status === "pending") && (
                  <div>
                    <h3 className="mb-2 font-semibold">Cancel a pending transfer (releases its reservation)</h3>
                    <ActionForm action={cancelTrustTransferAction} submitLabel="Cancel transfer" buttonVariant="secondary">
                      <Field label="Transfer" htmlFor="t-cancel">
                        <select name="transferId" id="t-cancel" required className={inputCls}>
                          {transfers.filter((t) => t.status === "pending").map((t) => (
                            <option key={t.id} value={t.id}>{fmtCents(t.amountCents)} — {t.fromMatterTitle} → {t.toMatterTitle}</option>
                          ))}
                        </select>
                      </Field>
                      <Field label="Reason" htmlFor="t-cancel-reason">
                        <input name="reason" id="t-cancel-reason" className={inputCls} />
                      </Field>
                    </ActionForm>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </Card>

      <Card className="mb-6">
        <div id="general" />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2>General account journals</h2>
          {slice2 && (
            <span className="flex gap-2 text-[14px]">
              <a className="font-semibold text-[#1d4ed8]" href="/app/trust/export?type=general-receipts">Receipts CSV</a>
              <a className="font-semibold text-[#1d4ed8]" href="/app/trust/export?type=general-disbursements">Disbursements CSV</a>
            </span>
          )}
        </div>
        <p className="mt-1 text-[13px] text-[#5b6577]">
          The firm operating account, kept separate from trust. Trust-to-general appears here as a linked
          receipt only for fees, disbursement reimbursement or inadvertent correction. Card processing
          fees are general-account entries only — never charged to trust or a client. Card method stays
          disabled until the card-payment workflow is built.
        </p>
        {!slice2 ? (
          <EmptyState title="General journals activate with the Slice 2 migration" body={SLICE2_MIGRATION_PENDING_LABEL} />
        ) : (
          <>
            {generalAccounts.length === 0 && (
              <div className="mt-3"><Callout tone="amber">No general account registered yet — the Firm Owner registers one in the accounts registry above. Trust-to-general is blocked until then.</Callout></div>
            )}
            <h3 className="mb-1 mt-4 font-semibold">General receipts journal</h3>
            {generalReceipts.length === 0
              ? <p className="text-[15px] text-[#5b6577]">No general receipts yet.</p>
              : <GeneralTable rows={generalReceipts} tz={tz} />}
            <h3 className="mb-1 mt-6 font-semibold">General disbursements journal</h3>
            {generalDisbursements.length === 0
              ? <p className="text-[15px] text-[#5b6577]">No general disbursements yet.</p>
              : <GeneralTable rows={generalDisbursements} tz={tz} />}
            {canWrite && generalAccounts.length > 0 && (
              <div className="mt-6 grid gap-6 lg:grid-cols-2">
                <div>
                  <h3 className="mb-2 font-semibold">Record a general entry</h3>
                  <ActionForm action={postGeneralEntryAction} submitLabel="Post general entry">
                    <Field label="General account" htmlFor="g-account">
                      <select name="financialAccountId" id="g-account" required className={inputCls}>
                        {generalAccounts.map((a) => <option key={a.id} value={a.id}>{a.accountDesignation} — balance {fmtCents(a.balanceCents)}</option>)}
                      </select>
                    </Field>
                    <Field label="Direction" htmlFor="g-direction">
                      <select name="direction" id="g-direction" className={inputCls}>
                        <option value="receipt">Receipt</option>
                        <option value="disbursement">Disbursement</option>
                      </select>
                    </Field>
                    <Field label="Amount (CAD)" htmlFor="g-amount">
                      <input name="amount" id="g-amount" inputMode="decimal" required placeholder="250.00" className={inputCls} />
                      <FormFieldError name="amount" />
                    </Field>
                    <Field label="Method" htmlFor="g-method">
                      <select name="method" id="g-method" className={inputCls}>
                        <option value="eft">EFT</option>
                        <option value="cheque">Cheque</option>
                        <option value="cash">Cash</option>
                        <option value="other">Other</option>
                        <option value="card" disabled>Card — disabled until the card-payment workflow is built</option>
                        <option value="wire" disabled>Wire — disabled here; use Form 9A page (Slice 3 Beta)</option>
                        <option value="e_transfer" disabled>E-transfer — disabled here; use Form 9A page (Slice 3 Beta)</option>
                      </select>
                      <FormFieldError name="method" />
                    </Field>
                    <Field label="Cheque / confirmation number" htmlFor="g-doc">
                      <input name="documentNumber" id="g-doc" className={inputCls} />
                    </Field>
                    <Field label="Counterparty" htmlFor="g-counterparty">
                      <input name="counterpartyName" id="g-counterparty" required className={inputCls} />
                    </Field>
                    <Field label="Counterparty type" htmlFor="g-counterparty-type">
                      <select name="counterpartyType" id="g-counterparty-type" className={inputCls}>
                        <option value="client">Client</option>
                        <option value="third_party">Third party</option>
                        <option value="bank">Bank / processor</option>
                        <option value="licensee">Licensee</option>
                        <option value="trust">Trust account (inadvertent correction reversal only)</option>
                        <option value="other">Other</option>
                      </select>
                    </Field>
                    <Field label="Purpose" htmlFor="g-purpose">
                      <select name="purposeCode" id="g-purpose" className={inputCls}>
                        <optgroup label="Receipts">
                          <option value="fees_received">Fees received</option>
                          <option value="disbursement_reimbursement_received">Disbursement reimbursement received</option>
                          <option value="inadvertent_correction_received" disabled>Inadvertent correction received — created automatically by the trust correction approval</option>
                          <option value="referral_fee_received">Referral fee received</option>
                          <option value="other_general_receipt">Other general receipt (detail required)</option>
                        </optgroup>
                        <optgroup label="Disbursements">
                          <option value="operating_expense">Operating expense</option>
                          <option value="card_processing_fee">Card processing fee (general only)</option>
                          <option value="referral_fee_paid">Referral fee paid</option>
                          <option value="inadvertent_correction_reversal">Inadvertent correction reversal to trust (licensee)</option>
                          <option value="other_general_disbursement">Other general disbursement (detail required)</option>
                        </optgroup>
                      </select>
                    </Field>
                    <Field label="Purpose detail" htmlFor="g-detail">
                      <input name="purposeDetail" id="g-detail" className={inputCls} />
                      <FormFieldError name="purposeDetail" />
                    </Field>
                    <Field label="Original inadvertent correction (reversal to trust only)" htmlFor="g-trust-entry">
                      <select name="trustEntryId" id="g-trust-entry" className={inputCls}>
                        <option value="">—</option>
                        {inadvertentCorrections.map((r) => (
                          <option key={r.id} value={r.id}>
                            {fmtTrustDate(r.valueDate, tz)} — {fmtCents(r.amountCents)} — {r.clientName ?? ""} {r.matterTitle ?? ""}
                          </option>
                        ))}
                      </select>
                    </Field>
                    <Field label="Reversal approved by (second licensee with trust-approve role, not the poster)" htmlFor="g-approved-by">
                      <select name="approvedById" id="g-approved-by" className={inputCls}>
                        <option value="">—</option>
                        {approverLicensees.map((u) => (
                          <option key={u.id} value={u.id}>{u.name} ({u.licenseProfile?.licenseeType ?? "licensee"})</option>
                        ))}
                      </select>
                    </Field>
                    <p className="mb-3 text-[13px] text-[#5b6577]">
                      Inadvertent-correction reversal to trust: name the original correction and a second
                      licensee approver. The general disbursement and the trust credit post together,
                      linked to the original; cumulative reversals can never exceed the original correction.
                      Firm money otherwise never goes into trust (no firm float).
                    </p>
                    <Field label="Matter (optional)" htmlFor="g-matter">
                      <select name="matterId" id="g-matter" className={inputCls}>
                        <option value="">—</option>
                        {matters.map((m) => <option key={m.matterId} value={m.matterId}>{m.title} ({m.reference}) — {m.clientName}</option>)}
                      </select>
                    </Field>
                    <Field label="Date" htmlFor="g-date">
                      <input name="valueDate" id="g-date" type="date" className={inputCls} />
                    </Field>
                  </ActionForm>
                </div>
                {(generalReceipts.length > 0 || generalDisbursements.length > 0) && (
                  <div>
                    <h3 className="mb-2 font-semibold">Reverse a general entry</h3>
                    <p className="mb-3 text-[13px] text-[#5b6577]">Licensee only; a disbursement needs a second licensee. Leave amount blank to reverse the full unreversed amount.</p>
                    <ActionForm action={reverseGeneralEntryAction} submitLabel="Reverse general entry" buttonVariant="secondary">
                      <Field label="Entry" htmlFor="g-reverse-entry">
                        <select name="entryId" id="g-reverse-entry" required className={inputCls}>
                          {[...generalReceipts, ...generalDisbursements].map((r) => (
                            <option key={r.id} value={r.id}>{fmtTrustDate(r.valueDate, tz)} — {r.direction} — {r.counterpartyName} — {fmtCents(r.amountCents)}</option>
                          ))}
                        </select>
                      </Field>
                      <Field label="Amount (blank = full unreversed)" htmlFor="g-reverse-amount">
                        <input name="amount" id="g-reverse-amount" inputMode="decimal" placeholder="250.00" className={inputCls} />
                      </Field>
                      <Field label="Reason (required)" htmlFor="g-reverse-reason">
                        <input name="reason" id="g-reverse-reason" required className={inputCls} />
                      </Field>
                    </ActionForm>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </Card>

      <Card className="mb-6">
        <div id="fees-book" />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2>Fees book</h2>
          <a className="text-[14px] font-semibold text-[#1d4ed8]" href="/app/trust/export?type=fees">CSV</a>
        </div>
        <p className="mt-1 text-[13px] text-[#5b6577]">
          Chronological billings from invoices. Paid nets recorded payments and fees taken from trust.
        </p>
        {feesBook.length === 0 ? (
          <EmptyState title="No invoices yet" body="Issued invoices appear here in chronological order with billed, paid and outstanding in exact cents." />
        ) : (
          <div className="overflow-x-auto">
            <table className="od-responsive mt-4 w-full border-collapse text-[15px]">
              <thead><tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                <th className="py-2 pr-2 font-medium">Issued</th><th className="py-2 pr-2 font-medium">Invoice</th>
                <th className="py-2 pr-2 font-medium">Client / matter</th><th className="py-2 pr-2 font-medium">Billed</th>
                <th className="py-2 pr-2 font-medium">Paid</th><th className="py-2 font-medium">Outstanding</th></tr></thead>
              <tbody>
                {feesBook.map((r) => (
                  <tr key={r.invoiceId} className="border-b border-[#d9dee6] last:border-0">
                    <td data-label="Issued" className="py-3 pr-2">{r.issuedAt ? fmtTrustDate(r.issuedAt, tz) : "Draft — not issued"}</td>
                    <td data-label="Invoice" className="py-3 pr-2 font-semibold">{r.number}
                      <div className="text-[13px] font-normal text-[#5b6577]">{r.status}</div></td>
                    <td data-label="Client / matter" className="py-3 pr-2">{r.clientName}
                      <div className="text-[13px] text-[#5b6577]">{r.matterTitle} · <span className="font-mono">{r.matterReference}</span></div></td>
                    <td data-label="Billed" className="py-3 pr-2">{fmtCents(r.totalCents)}</td>
                    <td data-label="Paid" className="py-3 pr-2">{fmtCents(r.paidCents)}</td>
                    <td data-label="Outstanding" className="py-3 font-semibold">{fmtCents(r.outstandingCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card className="mb-6">
        <div id="referral" />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2>Referral fee journal</h2>
          {slice2 && <a className="text-[14px] font-semibold text-[#1d4ed8]" href="/app/trust/export?type=referral">CSV</a>}
        </div>
        <p className="mt-1 text-[13px] text-[#5b6577]">
          Referral fees between licensees, with client disclosure evidence on every row.
        </p>
        {!slice2 ? (
          <EmptyState title="Referral journal activates with the Slice 2 migration" body={SLICE2_MIGRATION_PENDING_LABEL} />
        ) : (
          <>
            {referralFees.length === 0 ? (
              <p className="mt-3 text-[15px] text-[#5b6577]">No referral fees recorded yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="od-responsive mt-4 w-full border-collapse text-[15px]">
                  <thead><tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                    <th className="py-2 pr-2 font-medium">Date</th><th className="py-2 pr-2 font-medium">From → to licensee</th>
                    <th className="py-2 pr-2 font-medium">Client / matter</th><th className="py-2 pr-2 font-medium">Amount</th>
                    <th className="py-2 font-medium">Disclosure evidence</th></tr></thead>
                  <tbody>
                    {referralFees.map((r) => (
                      <tr key={r.id} className="border-b border-[#d9dee6] last:border-0">
                        <td data-label="Date" className="py-3 pr-2">{fmtTrustDate(r.date, tz)}</td>
                        <td data-label="From → to licensee" className="py-3 pr-2">{r.fromLicenseeName} → {r.toLicenseeName}
                          <div className="text-[13px] text-[#5b6577]">{r.direction}</div></td>
                        <td data-label="Client / matter" className="py-3 pr-2">{r.clientName}
                          <div className="text-[13px] text-[#5b6577]">{r.matterTitle} · <span className="font-mono">{r.matterReference}</span></div></td>
                        <td data-label="Amount" className="py-3 pr-2 font-semibold">{fmtCents(r.amountCents)}</td>
                        <td data-label="Disclosure evidence" className="py-3">{r.disclosureEvidenceNote}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {canWrite && (
              <div className="mt-6 max-w-xl">
                <h3 className="mb-2 font-semibold">Record a referral fee</h3>
                <ActionForm action={createReferralFeeAction} submitLabel="Record referral fee">
                  <Field label="Direction" htmlFor="ref-direction">
                    <select name="direction" id="ref-direction" className={inputCls}>
                      <option value="paid">Paid by the firm</option>
                      <option value="received">Received by the firm</option>
                    </select>
                  </Field>
                  <Field label="From licensee" htmlFor="ref-from">
                    <input name="fromLicenseeName" id="ref-from" required className={inputCls} />
                  </Field>
                  <Field label="To licensee" htmlFor="ref-to">
                    <input name="toLicenseeName" id="ref-to" required className={inputCls} />
                  </Field>
                  <Field label="Matter" htmlFor="ref-matter">
                    <select name="matterId" id="ref-matter" required className={inputCls}>
                      {matters.map((m) => <option key={m.matterId} value={m.matterId}>{m.title} ({m.reference}) — {m.clientName}</option>)}
                    </select>
                  </Field>
                  <Field label="Amount (CAD)" htmlFor="ref-amount">
                    <input name="amount" id="ref-amount" inputMode="decimal" required placeholder="250.00" className={inputCls} />
                    <FormFieldError name="amount" />
                  </Field>
                  <Field label="Date" htmlFor="ref-date">
                    <input name="date" id="ref-date" type="date" className={inputCls} />
                  </Field>
                  <Field label="Client disclosure evidence (required)" htmlFor="ref-disclosure">
                    <input name="disclosureEvidenceNote" id="ref-disclosure" required placeholder="How/when the client was told, where it is filed" className={inputCls} />
                    <FormFieldError name="disclosureEvidenceNote" />
                  </Field>
                </ActionForm>
              </div>
            )}
          </>
        )}
      </Card>

      <Card className="mb-6">
        <div id="interest" />
        <h2>Trust interest</h2>
        <p className="mt-1 text-[13px] text-[#5b6577]">
          Mixed-trust interest is payable to the Law Foundation of Ontario (directed by the institution);
          client-specific interest is credited to the client. Both show in the journals and client ledger.
        </p>
        {mixedAccounts.map((a) => (
          <p key={a.id} className="mt-2 text-[15px]">
            <strong>{a.accountDesignation}</strong> — Law Foundation interest payable{" "}
            <strong>{fmtCents(lfPayable.get(a.id) ?? 0n)}</strong>
          </p>
        ))}
        {!slice2 ? (
          <div className="mt-3"><Callout tone="amber">{SLICE2_MIGRATION_PENDING_LABEL}</Callout></div>
        ) : (
          <>
            <h3 className="mb-2 mt-4 font-semibold">Law Foundation payments waiting for approval</h3>
            <Slice2Decisions
              kind="law_foundation"
              canApprove={canApprove}
              currentUserId={ctx.user.id}
              emptyLabel="No Law Foundation interest payments waiting for approval."
              items={lfRequests.filter((r) => r.status === "pending").map((r) => ({
                id: r.id,
                label: `${fmtCents(r.amountCents)} — ${r.accountDesignation}`,
                detail: `Payable on this account: ${fmtCents(r.payableCents)} · Requested by ${r.requestedByName ?? "someone in the firm"}`,
                requestedById: r.requestedById,
              }))}
            />
            {canWrite && (
              <div className="mt-6 grid gap-6 lg:grid-cols-3">
                <div>
                  <h3 className="mb-2 font-semibold">Record mixed-trust interest</h3>
                  <ActionForm action={postAccountInterestAction} submitLabel="Record interest payable">
                    <Field label="Mixed trust account" htmlFor="int-mixed-account">
                      <select name="financialAccountId" id="int-mixed-account" required className={inputCls}>
                        {mixedAccounts.map((a) => <option key={a.id} value={a.id}>{a.accountDesignation}</option>)}
                      </select>
                    </Field>
                    <Field label="Amount (CAD)" htmlFor="int-mixed-amount">
                      <input name="amount" id="int-mixed-amount" inputMode="decimal" required placeholder="123.45" className={inputCls} />
                      <FormFieldError name="amount" />
                    </Field>
                    <Field label="Value date" htmlFor="int-mixed-date">
                      <input name="valueDate" id="int-mixed-date" type="date" className={inputCls} />
                    </Field>
                    <Field label="Bank reference" htmlFor="int-mixed-doc">
                      <input name="documentNumber" id="int-mixed-doc" className={inputCls} />
                    </Field>
                  </ActionForm>
                </div>
                <div>
                  <h3 className="mb-2 font-semibold">Request Law Foundation payment</h3>
                  <ActionForm action={requestLawFoundationAction} submitLabel="Request payment">
                    <Field label="Mixed trust account" htmlFor="lf-account">
                      <select name="financialAccountId" id="lf-account" required className={inputCls}>
                        {mixedAccounts.map((a) => (
                          <option key={a.id} value={a.id}>{a.accountDesignation} — payable {fmtCents(lfPayable.get(a.id) ?? 0n)}</option>
                        ))}
                      </select>
                    </Field>
                    <Field label="Amount (CAD)" htmlFor="lf-amount">
                      <input name="amount" id="lf-amount" inputMode="decimal" required placeholder="100.00" className={inputCls} />
                      <FormFieldError name="amount" />
                    </Field>
                    <Field label="Method" htmlFor="lf-method">
                      <select name="method" id="lf-method" className={inputCls}>
                        <option value="cheque">Cheque</option>
                        <option value="wire" disabled>Wire — disabled here; use Form 9A electronic transfers page (Slice 3 Beta)</option>
                        <option value="e_transfer" disabled>E-transfer — disabled here; use Form 9A electronic transfers page (Slice 3 Beta)</option>
                      </select>
                    </Field>
                    <Field label="Cheque number (if known)" htmlFor="lf-doc">
                      <input name="documentNumber" id="lf-doc" className={inputCls} />
                    </Field>
                    <Field label="Purpose detail" htmlFor="lf-detail">
                      <input name="purposeDetail" id="lf-detail" placeholder="Mixed trust interest remitted to the Law Foundation of Ontario" className={inputCls} />
                    </Field>
                  </ActionForm>
                  {lfRequests.some((r) => r.status === "pending") && (
                    <div className="mt-4">
                      <h4 className="mb-2 font-semibold">Cancel a pending request</h4>
                      <ActionForm action={decideLawFoundationAction} submitLabel="Cancel request" buttonVariant="secondary">
                        <input type="hidden" name="status" value="cancelled" />
                        <Field label="Request" htmlFor="lf-cancel">
                          <select name="requestId" id="lf-cancel" required className={inputCls}>
                            {lfRequests.filter((r) => r.status === "pending").map((r) => (
                              <option key={r.id} value={r.id}>{fmtCents(r.amountCents)} — {r.accountDesignation}</option>
                            ))}
                          </select>
                        </Field>
                      </ActionForm>
                    </div>
                  )}
                </div>
                <div>
                  <h3 className="mb-2 font-semibold">Credit client-specific interest</h3>
                  <ActionForm action={postClientSpecificInterestAction} submitLabel="Credit interest to client">
                    <Field label="Client-specific trust account" htmlFor="int-client-account">
                      <select name="financialAccountId" id="int-client-account" required className={inputCls}>
                        {trustAccounts.filter((a) => a.kind === "trust_client_specific" && a.status === "active")
                          .map((a) => <option key={a.id} value={a.id}>{a.accountDesignation}</option>)}
                      </select>
                    </Field>
                    <Field label="Matter" htmlFor="int-client-matter">
                      <select name="matterId" id="int-client-matter" required className={inputCls}>
                        {matters.map((m) => <option key={m.matterId} value={m.matterId}>{m.title} ({m.reference}) — {m.clientName}</option>)}
                      </select>
                    </Field>
                    <Field label="Amount (CAD)" htmlFor="int-client-amount">
                      <input name="amount" id="int-client-amount" inputMode="decimal" required placeholder="7.89" className={inputCls} />
                      <FormFieldError name="amount" />
                    </Field>
                    <Field label="Bank" htmlFor="int-client-bank">
                      <input name="bankName" id="int-client-bank" required className={inputCls} />
                    </Field>
                    <Field label="Value date" htmlFor="int-client-date">
                      <input name="valueDate" id="int-client-date" type="date" className={inputCls} />
                    </Field>
                  </ActionForm>
                </div>
              </div>
            )}
          </>
        )}
      </Card>

      <Card className="mb-6">
        <div id="reverse" />
        <h2>Reverse a posted trust entry</h2>
        <p className="mt-1 text-[13px] text-[#5b6577]">
          Corrections are reversing entries with a reason — posted entries never change. A disbursement
          reversal needs a second licensee. Partial reversals are allowed up to the unreversed amount;
          journals show the original and the reversal, balances stay derived.
        </p>
        {canApprove && allJournalRows.length > 0 ? (
          <div className="mt-4 max-w-xl">
            <ActionForm action={reverseTrustEntryAction} submitLabel="Reverse entry" buttonVariant="secondary">
              <Field label="Entry" htmlFor="rev-entry">
                <select name="entryId" id="rev-entry" required className={inputCls}>
                  {allJournalRows.map((r) => (
                    <option key={r.id} value={r.id}>
                      {fmtTrustDate(r.valueDate, tz)} — {r.direction} — {r.counterpartyName} — {fmtCents(r.amountCents)} — {purposeLabel(r.purposeCode)}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Amount (blank = full unreversed)" htmlFor="rev-amount">
                <input name="amount" id="rev-amount" inputMode="decimal" placeholder="100.00" className={inputCls} />
                <FormFieldError name="amount" />
              </Field>
              <Field label="Reason (required)" htmlFor="rev-reason">
                <input name="reason" id="rev-reason" required className={inputCls} />
              </Field>
            </ActionForm>
          </div>
        ) : (
          <p className="mt-3 text-[15px] text-[#5b6577]">
            {allJournalRows.length === 0 ? "No posted entries yet." : "Reversing an entry needs a recorded licensee approver."}
          </p>
        )}
      </Card>

      <Card className="mb-6">
        <div id="quarantine" />
        <h2>Legacy quarantine — go-live gate</h2>
        <p className="mt-1 text-[15px]">{gate.label}</p>
        {quarantine.length > 0 && (
          <table className="od-responsive mt-4 w-full border-collapse text-[15px]">
            <thead><tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
              <th className="py-2 pr-2 font-medium">Legacy record</th><th className="py-2 pr-2 font-medium">Reason</th>
              <th className="py-2 font-medium">Amount</th></tr></thead>
            <tbody>
              {quarantine.map((q) => (
                <tr key={q.id} className="border-b border-[#d9dee6] last:border-0">
                  <td data-label="Legacy record" className="py-3 pr-2">
                    {q.legacyTrustTransaction.type} · {fmtDateLong(q.legacyTrustTransaction.at, tz)}
                    {q.legacyTrustTransaction.note && <div className="text-[13px] text-[#5b6577]">{q.legacyTrustTransaction.note}</div>}
                  </td>
                  <td data-label="Reason" className="py-3 pr-2">{purposeLabel(q.reason)}</td>
                  <td data-label="Amount" className="py-3 font-semibold">{fmtCents(q.amountCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {quarantine.length > 0 && canWrite && (
          <div className="mt-6 grid gap-6 lg:grid-cols-2">
            <div>
              <h3 className="mb-2 font-semibold">Assign a quarantined record</h3>
              <ActionForm action={assignQuarantineAction} submitLabel="Assign record">
                <Field label="Record" htmlFor="q-record">
                  <select name="quarantineId" id="q-record" required className={inputCls}>
                    {quarantine.map((q) => (
                      <option key={q.id} value={q.id}>{q.direction} {fmtCents(q.amountCents)} — {purposeLabel(q.reason)}</option>
                    ))}
                  </select>
                </Field>
                <Field label="Matter" htmlFor="q-matter">
                  <select name="matterId" id="q-matter" required className={inputCls}>
                    {matters.map((m) => <option key={m.matterId} value={m.matterId}>{m.title} ({m.reference}) — {m.clientName}</option>)}
                  </select>
                </Field>
                <Field label="Trust account" htmlFor="q-account">
                  <select name="financialAccountId" id="q-account" required className={inputCls}>
                    {trustAccounts.map((a) => <option key={a.id} value={a.id}>{a.accountDesignation}</option>)}
                  </select>
                </Field>
              </ActionForm>
            </div>
            {isOwner && (
              <div>
                <h3 className="mb-2 font-semibold">Sign unallocated acknowledgement</h3>
                <p className="mb-3 text-[13px] text-[#5b6577]">Firm Owner as recorded licensee only. This is the single alternative to assigning every record.</p>
                <ActionForm action={acknowledgeQuarantineAction} submitLabel="Sign acknowledgement" buttonVariant="secondary">
                  <Field label="Reason" htmlFor="q-reason">
                    <input name="reason" id="q-reason" required className={inputCls} />
                  </Field>
                </ActionForm>
              </div>
            )}
          </div>
        )}
      </Card>

      <Card className="mb-6">
        <div id="admin" />
        <h2>Licence &amp; fiscal anchor</h2>
        <p className="mt-1 text-[15px]">
          Your licence record: {myProfile?.isLicensee
            ? <>licensee ({myProfile.licenseeType}, {myProfile.licenceNumber})</>
            : "not recorded as a licensee — you cannot approve trust disbursements."}
        </p>
        <p className="mt-1 text-[13px] text-[#5b6577]">
          Retention clock anchor (trust-local fallback): fiscal year-end {settings.fiscalYearEndMonth}/{settings.fiscalYearEndDay}.
          Trust journals and client ledgers are TRUST_10Y records; nothing is auto-deleted.
        </p>
        {isOwner && (
          <div className="mt-6 grid gap-6 lg:grid-cols-2">
            <div>
              <h3 className="mb-2 font-semibold">Record a licence profile</h3>
              <ActionForm action={setLicenseProfileAction} submitLabel="Save licence profile">
                <Field label="User" htmlFor="lic-user">
                  <select name="userId" id="lic-user" required className={inputCls}>
                    {firmUsers.map((u) => (
                      <option key={u.id} value={u.id}>{u.name}{u.licenseProfile?.isLicensee ? ` — licensee ${u.licenseProfile.licenceNumber ?? ""}` : ""}</option>
                    ))}
                  </select>
                </Field>
                <label className="mb-4 flex items-start gap-2 text-[14px]">
                  <input type="checkbox" name="isLicensee" className="mt-1 h-4 w-4" />
                  <span>This person is a licensee (lawyer or paralegal)</span>
                </label>
                <Field label="Licensee type" htmlFor="lic-type">
                  <select name="licenseeType" id="lic-type" className={inputCls}>
                    <option value="lawyer">Lawyer</option>
                    <option value="paralegal">Paralegal</option>
                  </select>
                </Field>
                <Field label="Licence number" htmlFor="lic-number">
                  <input name="licenceNumber" id="lic-number" className={inputCls} />
                  <FormFieldError name="licenceNumber" />
                </Field>
              </ActionForm>
            </div>
            <div>
              <h3 className="mb-2 font-semibold">Fiscal year-end anchor</h3>
              <ActionForm action={setFiscalAnchorAction} submitLabel="Save anchor" buttonVariant="secondary">
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="Month" htmlFor="fy-month">
                    <input name="fiscalYearEndMonth" id="fy-month" type="number" min={1} max={12} defaultValue={settings.fiscalYearEndMonth} className={inputCls} />
                  </Field>
                  <Field label="Day" htmlFor="fy-day">
                    <input name="fiscalYearEndDay" id="fy-day" type="number" min={1} max={31} defaultValue={settings.fiscalYearEndDay} className={inputCls} />
                  </Field>
                </div>
              </ActionForm>
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}

export default async function TrustPage({ searchParams }: { searchParams: Promise<{ clientId?: string; accountId?: string }> }) {
  return guardPage(() => TrustPageContent({ searchParams }));
}
