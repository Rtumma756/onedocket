// OneDocket Phase 4e — Billing & Payments. The client's own issued
// invoices (Sent / Paid only — drafts are internal and never listed)
// with totals derived from their items, what has been paid, and what
// is outstanding. The portal takes no payments: a client action never
// writes to the firm ledger without a firm-side step (AUDIT.md §5.4),
// so paying is a conversation with the lawyer, stated on the page.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage, fmtDateLong } from "@/lib/access";
import { fmtMoneyWhole } from "@/lib/utils";
import { Card, EmptyState, Pill } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { listPortalInvoices } from "@/lib/services/portal";
import { stripeConnected, PAY_DISABLED_MESSAGE } from "@/lib/services/payments";
import { PortalNote } from "@/components/portal";

export const dynamic = "force-dynamic";

async function BillingContent() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const invoices = await listPortalInvoices(getDb(), actor);
  const payConnected = await stripeConnected(getDb(), actor.organizationId);

  return (
    <div>
      <div className="mb-3">
        <h1>Billing &amp; Payments</h1>
        <p className="text-[#5b6577]">Your invoices and payments.</p>
      </div>

      {invoices.length === 0 ? (
        <EmptyState
          title="No invoices yet"
          body="When your lawyer issues an invoice for one of your cases, it appears here with what has been paid and what is outstanding."
        />
      ) : (
        <>
          <p className="mb-3 text-[13px] text-[#5b6577]">
            {invoices.length} {invoices.length === 1 ? "invoice" : "invoices"}
          </p>
          <Card>
            <table className="od-responsive w-full border-collapse text-[15px]">
              <thead>
                <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                  <th className="py-2 pr-2 font-medium">Invoice</th>
                  <th className="py-2 pr-2 font-medium">Case</th>
                  <th className="py-2 pr-2 font-medium">Total</th>
                  <th className="py-2 pr-2 font-medium">Paid</th>
                  <th className="py-2 pr-2 font-medium">Outstanding</th>
                  <th className="py-2 font-medium">Status</th>
                </tr>
              </thead>
              <tbody>
                {invoices.map((inv) => (
                  <tr key={inv.id} className="border-b border-[#d9dee6] last:border-0">
                    <td data-label="Invoice" className="py-3 pr-2 font-semibold">
                      <span className="font-mono">{inv.number}</span>
                      {inv.outstanding > 0 && inv.status === "Sent" && (
                        <div className="mt-1 text-[13px] font-normal"><Link href={`/app/billing/pay/${inv.id}`}>Pay now</Link></div>
                      )}
                      <div className="text-[13px] font-normal text-[#5b6577]">
                        Issued {inv.issuedAt ? fmtDateLong(inv.issuedAt) : "—"}
                        {inv.dueAt ? ` · Due ${fmtDateLong(inv.dueAt)}` : ""}
                      </div>
                    </td>
                    <td data-label="Case" className="py-3 pr-2">
                      {inv.matterTitle}
                      <div className="text-[13px] font-normal text-[#5b6577]">
                        <span className="font-mono">{inv.matterReference}</span>
                      </div>
                    </td>
                    <td data-label="Total" className="py-3 pr-2">{fmtMoneyWhole(inv.total)}</td>
                    <td data-label="Paid" className="py-3 pr-2">{fmtMoneyWhole(inv.paid)}</td>
                    <td data-label="Outstanding" className="py-3 pr-2 font-semibold">{fmtMoneyWhole(inv.outstanding)}</td>
                    <td data-label="Status" className="py-3">
                      <Pill tone={inv.status === "Paid" ? "green" : "amber"}>{inv.status}</Pill>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </>
      )}
      <p className="mt-4 text-[15px] text-[#5b6577]">
        {payConnected
          ? "To pay an outstanding invoice, open it and choose Pay now."
          : PAY_DISABLED_MESSAGE}
      </p>
      <PortalNote />
    </div>
  );
}

export default async function BillingPage() {
  return guardPage(BillingContent);
}
