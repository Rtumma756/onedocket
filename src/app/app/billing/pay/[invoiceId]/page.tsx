// Pay an invoice (spec §8.4). Until Stripe is connected the page
// shows the exact plain words and no payment form exists anywhere.
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage, fmtDateLong } from "@/lib/access";
import { fmtMoneyWhole } from "@/lib/utils";
import { Card } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { listPortalInvoices } from "@/lib/services/portal";
import { stripeConnected, PAY_DISABLED_MESSAGE } from "@/lib/services/payments";
import { PortalNote } from "@/components/portal";

export const dynamic = "force-dynamic";

export default async function PayInvoicePage({ params }: { params: Promise<{ invoiceId: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const { invoiceId } = await params;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const connected = await stripeConnected(getDb(), actor.organizationId);
  const invoices = await listPortalInvoices(getDb(), actor);
  const invoice = invoices.find((i) => i.id === invoiceId);
  if (!invoice) notFound();
  return (
    <div>
      <div className="mb-3"><h1>Pay {invoice.number}</h1><p className="text-[#5b6577]">{invoice.matterTitle} · <span className="font-mono text-[13px]">{invoice.matterReference}</span></p></div>
      <Card>
        <p className="text-[15px]">Total: {fmtMoneyWhole(invoice.total)} · Paid: {fmtMoneyWhole(invoice.paid)} · Outstanding: <strong>{fmtMoneyWhole(invoice.outstanding)}</strong></p>
        {invoice.dueAt && <p className="text-[15px] text-[#5b6577]">Due {fmtDateLong(invoice.dueAt)}</p>}
        {!connected ? (
          <p className="mt-4 text-[15px]">{PAY_DISABLED_MESSAGE}</p>
        ) : invoice.outstanding <= 0 ? (
          <p className="mt-4 text-[15px]">This invoice is paid in full.</p>
        ) : (
          <p className="mt-4 text-[15px]">Online payment is connected. You will be taken to our secure payment page. OneDocket never sees or stores your card details.</p>
        )}
        <p className="mt-4 text-[13px] text-[#5b6577]"><Link href="/app/billing">← Back to Billing</Link></p>
      </Card>
      <PortalNote />
    </div>
  );
}
