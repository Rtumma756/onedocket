// Payment success page (§8.4 step 5). The money state comes from
// the webhook (the DB), never from redirect parameters — if the
// webhook has not landed yet, the page says so honestly and never
// claims success before it is confirmed.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage } from "@/lib/access";
import { fmtMoneyWhole } from "@/lib/utils";
import { Card } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { getPortalPaymentForClient } from "@/lib/services/payments";
import { PortalNote } from "@/components/portal";

export const dynamic = "force-dynamic";

export default async function PaySuccessPage({ searchParams }: { searchParams: Promise<{ payment?: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const { payment } = await searchParams;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const row = payment ? await getPortalPaymentForClient(getDb(), actor, payment) : null;
  return (
    <div>
      <div className="mb-3"><h1>Payment</h1></div>
      <Card>
        {!row ? (
          <p className="text-[15px]">We couldn&apos;t find that payment. Check Billing for the latest state.</p>
        ) : row.status === "succeeded" ? (
          <>
            <p className="text-[15px]"><strong>Payment confirmed — {fmtMoneyWhole(row.amount)}.</strong></p>
            <p className="mt-2 text-[15px] text-[#5b6577]">{row.matter.title} · <span className="font-mono text-[13px]">{row.matter.reference}</span></p>
            {row.invoice && <p className="text-[15px] text-[#5b6577]">Invoice {row.invoice.number}</p>}
            {row.providerRef && <p className="text-[13px] text-[#5b6577]">Receipt reference: {row.providerRef.slice(0, 12)}…</p>}
          </>
        ) : (
          <p className="text-[15px]">Payment received — we&apos;re confirming it with the bank. This usually takes a few seconds. Refresh this page, or check Billing.</p>
        )}
        <p className="mt-4 text-[13px] text-[#5b6577]"><Link href="/app/billing">← Back to Billing</Link></p>
      </Card>
      <PortalNote />
    </div>
  );
}
