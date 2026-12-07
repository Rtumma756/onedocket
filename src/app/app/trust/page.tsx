// OneDocket Phase 4c — Trust & Retainers (W1 dashboard pattern:
// header card, four figures, then the per-matter ledger and the
// transaction list. Every figure is DERIVED from TrustTransaction
// rows — there is no stored balance anywhere on this page.)
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { fmtDateLong, requireOrgPermission } from "@/lib/access";
import { fmtMoneyWhole } from "@/lib/utils";
import { Button, Callout, Card, EmptyState, Field, Pill, StatCard } from "@/components/ui/primitives";
import { ActionForm, FormFieldError } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { listPendingWithdrawals, listTrustOverview, TRUST_NOT_VALIDATED } from "@/lib/services/trust";
import {
  approveTrustWithdrawalAction, recordTrustReceiptAction, rejectTrustWithdrawalAction,
  requestTrustWithdrawalAction,
} from "./actions";

export const dynamic = "force-dynamic";

function typePill(type: string) {
  if (type === "Received") return <Pill tone="green">Received</Pill>;
  if (type === "Replenished") return <Pill tone="teal">Replenished</Pill>;
  return <Pill tone="amber">Used</Pill>;
}

export default async function TrustPage() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  requireOrgPermission(actor, "trust", "read");
  const db = getDb();
  const [overview, pending] = await Promise.all([
    listTrustOverview(db, actor),
    listPendingWithdrawals(db, actor),
  ]);
  const matters = overview.perMatter;
  const canWrite = hasPermission(ctx.user.roles, "trust", "write");
  const canApprove = hasPermission(ctx.user.roles, "trust", "approve");

  return (
    <div>
      <div className="mb-3">
        <h1>Trust &amp; Retainers</h1>
        <p className="text-[#5b6577]">
          Trust money is held separately from fees. Every balance below is derived from the trust ledger — received
          minus used — never a stored figure.
        </p>
      </div>

      <div className="mb-4">
        <Callout tone="amber">
          <strong>{TRUST_NOT_VALIDATED}.</strong> This ledger records trust receipts and withdrawals, but no Ontario
          lawyer has reviewed it for legal-accounting rules. Do not rely on it as a production trust account until
          that review happens.
        </Callout>
      </div>

      <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard figure={fmtMoneyWhole(overview.balance)} caption="Trust balance — separate, never fees" action={<span><Pill tone="teal">Trust — separate</Pill></span>} />
        <StatCard figure={fmtMoneyWhole(overview.received)} caption="Trust received on your matters" />
        <StatCard figure={fmtMoneyWhole(overview.used)} caption="Trust used on your matters" />
        <StatCard figure={String(pending.length)} caption="Withdrawals waiting for a second approver" action={<Link href="/app/retainer">Retainers →</Link>} />
      </div>

      {pending.length > 0 && (
        <Card className="mb-6">
          <h2>Withdrawals waiting for approval</h2>
          <p className="text-[13px] text-[#5b6577]">
            Dual control: the person who requested a withdrawal cannot approve it — a second person must.
          </p>
          <ul className="mt-3 divide-y divide-[#d9dee6]">
            {pending.map((p) => (
              <li key={p.requestId} className="flex flex-wrap items-start justify-between gap-3 py-3">
                <div>
                  <div className="font-semibold">
                    {fmtMoneyWhole(p.amount)} — {p.matterTitle} <span className="font-mono text-[13px] font-normal">({p.matterReference})</span>
                  </div>
                  <div className="text-[13px] text-[#5b6577]">
                    Requested by {p.requestedByName ?? "someone in the firm"} · {fmtDateLong(p.requestedAt)}
                    {p.note ? ` · ${p.note}` : ""}
                  </div>
                </div>
                {canApprove && p.requestedById !== ctx.user.id ? (
                  <div className="flex gap-2">
                    <ActionForm action={approveTrustWithdrawalAction} submitLabel="Approve">
                      <input type="hidden" name="requestId" value={p.requestId} />
                    </ActionForm>
                    <ActionForm action={rejectTrustWithdrawalAction} submitLabel="Decline">
                      <input type="hidden" name="requestId" value={p.requestId} />
                    </ActionForm>
                  </div>
                ) : (
                  <Pill tone="amber">Waiting for a second approver</Pill>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card className="mb-6">
        <h2>Trust by matter</h2>
        {matters.length === 0 ? (
          <EmptyState title="No trust balances yet" body="Record a trust receipt against a matter to open its trust balance." />
        ) : (
          <table className="od-responsive mt-4 w-full border-collapse text-[15px]">
            <thead>
              <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                <th className="py-2 pr-2 font-medium">Matter</th>
                <th className="py-2 pr-2 font-medium">Received</th>
                <th className="py-2 pr-2 font-medium">Used</th>
                <th className="py-2 pr-2 font-medium">Balance</th>
                <th className="py-2 font-medium">Retainer alert</th>
              </tr>
            </thead>
            <tbody>
              {matters.map((m) => (
                <tr key={m.matterId} className="border-b border-[#d9dee6] last:border-0">
                  <td data-label="Matter" className="py-3 pr-2 font-semibold">
                    <Link href={`/app/matters/${m.matterId}`}>{m.title}</Link>
                    <div className="text-[13px] font-normal text-[#5b6577]">{m.clientName} · <span className="font-mono">{m.reference}</span></div>
                  </td>
                  <td data-label="Received" className="py-3 pr-2">{fmtMoneyWhole(m.received)}</td>
                  <td data-label="Used" className="py-3 pr-2">{fmtMoneyWhole(m.used)}</td>
                  <td data-label="Balance" className="py-3 pr-2 font-semibold">{fmtMoneyWhole(m.balance)}</td>
                  <td data-label="Retainer alert" className="py-3">
                    {m.thresholdAlertAt == null ? (
                      <span className="text-[#5b6577]">No threshold set</span>
                    ) : m.belowThreshold ? (
                      <Pill tone="amber">Below {fmtMoneyWhole(m.thresholdAlertAt)} — replenish</Pill>
                    ) : (
                      <span className="text-[#5b6577]">Alert below {fmtMoneyWhole(m.thresholdAlertAt)}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <Card className="mb-6">
        <h2>Trust transactions</h2>
        {overview.transactions.length === 0 ? (
          <EmptyState title="No trust transactions yet" body="Receipts, replenishments and approved withdrawals appear here, newest first." />
        ) : (
          <table className="od-responsive mt-4 w-full border-collapse text-[15px]">
            <thead>
              <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                <th className="py-2 pr-2 font-medium">Date</th>
                <th className="py-2 pr-2 font-medium">Matter</th>
                <th className="py-2 pr-2 font-medium">Type</th>
                <th className="py-2 pr-2 font-medium">Amount</th>
                <th className="py-2 font-medium">Note</th>
              </tr>
            </thead>
            <tbody>
              {overview.transactions.map((t) => (
                <tr key={t.id} className="border-b border-[#d9dee6] last:border-0">
                  <td data-label="Date" className="py-3 pr-2">{fmtDateLong(t.at)}</td>
                  <td data-label="Matter" className="py-3 pr-2">
                    {t.matterId ? <Link href={`/app/matters/${t.matterId}`}>{t.matterTitle}</Link> : "—"}
                    {t.matterReference && <div className="font-mono text-[13px] text-[#5b6577]">{t.matterReference}</div>}
                  </td>
                  <td data-label="Type" className="py-3 pr-2">{typePill(t.type)}</td>
                  <td data-label="Amount" className="py-3 pr-2 font-semibold">{fmtMoneyWhole(t.amount)}</td>
                  <td data-label="Note" className="py-3">
                    {t.note ?? "—"}
                    {t.createdByName && <div className="text-[13px] text-[#5b6577]">by {t.createdByName}</div>}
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
            <p className="mb-3 text-[13px] text-[#5b6577]">
              Money into trust — a new retainer deposit (Received) or topping a retainer back up (Replenished). The
              balance updates from the ledger.
            </p>
            <ActionForm action={recordTrustReceiptAction} submitLabel="Record receipt">
              <Field label="Matter" htmlFor="receipt-matter">
                <select name="matterId" id="receipt-matter" required className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                  {matters.map((m) => <option key={m.matterId} value={m.matterId}>{m.title} ({m.reference})</option>)}
                </select>
              </Field>
              <Field label="Type" htmlFor="receipt-type">
                <select name="type" id="receipt-type" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                  <option value="Received">Received — new money into trust</option>
                  <option value="Replenished">Replenished — topping the retainer up</option>
                </select>
              </Field>
              <Field label="Amount ($)" htmlFor="receipt-amount">
                <input name="amount" id="receipt-amount" inputMode="decimal" required placeholder="5000" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]" />
                <FormFieldError name="amount" />
              </Field>
              <Field label="Note" htmlFor="receipt-note">
                <input name="note" id="receipt-note" placeholder="Retainer on account" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]" />
              </Field>
            </ActionForm>
          </Card>

          <Card>
            <h2>Request a trust withdrawal</h2>
            <p className="mb-3 text-[13px] text-[#5b6577]">
              Money out of trust — for fees or disbursements. Nothing moves until a second person approves it
              (dual control). A withdrawal above the matter&apos;s trust balance is refused.
            </p>
            <ActionForm action={requestTrustWithdrawalAction} submitLabel="Request withdrawal">
              <Field label="Matter" htmlFor="withdraw-matter">
                <select name="matterId" id="withdraw-matter" required className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                  {matters.map((m) => <option key={m.matterId} value={m.matterId}>{m.title} ({m.reference}) — balance {fmtMoneyWhole(m.balance)}</option>)}
                </select>
              </Field>
              <Field label="Amount ($)" htmlFor="withdraw-amount">
                <input name="amount" id="withdraw-amount" inputMode="decimal" required placeholder="500" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]" />
                <FormFieldError name="amount" />
              </Field>
              <Field label="Note" htmlFor="withdraw-note">
                <input name="note" id="withdraw-note" placeholder="Applied to invoice — fees" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]" />
              </Field>
            </ActionForm>
          </Card>
        </div>
      )}
    </div>
  );
}
