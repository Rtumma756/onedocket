// SecurCase Trust — By-Law 9 Slice 1 ledger core.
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
  DISABLED_METHOD_LABELS, fmtCents, getLicenseProfile, getOrgTrustSettings,
  ledgerAvailable, LEDGER_MIGRATION_PENDING_LABEL, listClientLedger,
  listFinancialAccounts, listJournal, listQuarantine, quarantineGate,
  TRUST_RBAC_NOTE, type JournalRow,
} from "@/lib/services/trust-ledger";
import {
  acknowledgeQuarantineAction, assignQuarantineAction, attestLegacyAccountAction,
  cancelWithdrawalAction, closeFinancialAccountAction, createFinancialAccountAction,
  markDepositedAction, postTrustReceiptAction, recordTrustReceiptAction,
  requestTrustDisbursementAction, requestTrustWithdrawalAction, setFiscalAnchorAction,
  setLicenseProfileAction,
} from "./actions";
import { PendingWithdrawals } from "./pending-withdrawals";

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
  const [overview, pending, available] = await Promise.all([
    listTrustOverview(db, actor),
    listPendingWithdrawals(db, actor),
    ledgerAvailable(db),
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

  return (
    <div className="trust-print">
      {header}{stats}
      <nav className="mb-6 flex flex-wrap gap-2 text-[14px]" aria-label="Trust sections">
        {[["#accounts", "Accounts"], ["#receipts-journal", "Receipts journal"], ["#disbursements-journal", "Disbursements journal"],
          ["#client-ledger", "Client ledger"], ["#record", "Record"], ["#quarantine", "Legacy quarantine"], ["#admin", "Licence & fiscal"]].map(([href, label]) => (
          <a key={href} href={href} className="rounded-full border border-[#d9dee6] bg-white px-3 py-1.5 font-medium">{label}</a>
        ))}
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
              Cheque and EFT receipts are enabled. {Object.values(DISABLED_METHOD_LABELS).slice(0, 3).join(" ")}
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
                  {Object.entries(DISABLED_METHOD_LABELS).map(([v, label]) => (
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
              Cheque disbursements only in Slice 1 — electronic transfers arrive with Form 9A in Slice 3.
              The amount is reserved immediately; a second licensee approves. Overdrawing the client,
              matter, or account balance is blocked.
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
                  {Object.entries(DISABLED_METHOD_LABELS).map(([v, label]) => (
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
                  <option value="firm_general">Firm general account (fees)</option>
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
                  <option value="law_foundation_interest">Law Foundation interest</option>
                  <option value="unclaimed_remittance">Unclaimed funds remittance</option>
                  <option value="other_with_reason">Other (reason required)</option>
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
