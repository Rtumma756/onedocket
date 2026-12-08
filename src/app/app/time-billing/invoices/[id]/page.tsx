// OneDocket Phase 4b — Invoice detail: items (the total is derived),
// issue (audited approval action), payments, AR.
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { fmtDateLong, guardPage, matterAccessOrNull, orgTimezone } from "@/lib/access";
import { fmtMoneyWhole } from "@/lib/utils";
import { Button, Card, Field, Input, Pill } from "@/components/ui/primitives";
import { ActionForm, FormFieldError } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { issueInvoiceAction, recordPaymentAction } from "../../actions";
import { todayISO } from "@/lib/access";

export const dynamic = "force-dynamic";

async function InvoiceDetailPageContent({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const { id } = await params;
  const db = getDb();
  const tz = await orgTimezone(db, ctx.user.organizationId);
  const invoice = await db.invoice.findFirst({
    where: { id, matter: { organizationId: ctx.user.organizationId } },
    include: {
      matter: { select: { id: true, reference: true, title: true } },
      items: { orderBy: { createdAt: "asc" } },
      payments: { orderBy: { receivedAt: "desc" } },
    },
  });
  if (!invoice) notFound();
  // BUG 8 (4b rerun): the invoice's matter must be visible to the
  // viewer — org scoping alone exposed invoice numbers, clients and
  // payment history to any same-firm user.
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const access = await matterAccessOrNull(db, actor, invoice.matterId);
  if (!access) notFound();
  const client = await db.client.findUnique({ where: { id: invoice.clientId }, select: { name: true } });
  const canIssue = hasPermission(ctx.user.roles, "invoices", "approve");
  const canPay = hasPermission(ctx.user.roles, "invoices", "write");
  const total = invoice.items.reduce((a, it) => a + it.amount, 0);
  const paid = invoice.payments.reduce((a, p) => a + p.amount, 0);
  const outstanding = total - paid;

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1>Invoice {invoice.number}</h1>
          <p className="text-[#5b6577]">
            <Link href={`/app/matters/${invoice.matter.id}`}>{invoice.matter.reference} — {invoice.matter.title}</Link> ·{" "}
            {client?.name ?? "—"} · Due {fmtDateLong(invoice.dueAt)}
          </p>
        </div>
        <Pill tone={invoice.status === "Paid" ? "green" : invoice.status === "Sent" ? "amber" : "info"}>
          {invoice.status === "draft" ? "Draft — not issued" : invoice.status}
        </Pill>
      </div>

      <div className="mb-6 grid gap-4 sm:grid-cols-3">
        <Card><div className="text-[28px] font-bold">{fmtMoneyWhole(total)}</div><div className="text-[13px] text-[#5b6577]">Total — derived from {invoice.items.length} item{invoice.items.length === 1 ? "" : "s"}</div></Card>
        <Card><div className="text-[28px] font-bold">{fmtMoneyWhole(paid)}</div><div className="text-[13px] text-[#5b6577]">Collected</div></Card>
        <Card><div className="text-[28px] font-bold">{fmtMoneyWhole(outstanding)}</div><div className="text-[13px] text-[#5b6577]">Outstanding (AR)</div></Card>
      </div>

      <Card className="mb-6">
        <h2>Items</h2>
        <table className="od-responsive w-full border-collapse text-[15px]">
          <thead>
            <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
              <th className="py-2 pr-2 font-medium">Description</th>
              <th className="py-2 font-medium">Amount</th>
            </tr>
          </thead>
          <tbody>
            {invoice.items.map((it) => (
              <tr key={it.id} className="border-b border-[#d9dee6] last:border-0">
                <td data-label="Description" className="py-3 pr-2">{it.description}</td>
                <td data-label="Amount" className="py-3">{fmtMoneyWhole(it.amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-3 text-[13px] text-[#5b6577]">The invoice total is derived from these items — it is never stored on the invoice.</p>
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <h2>Issue</h2>
          {invoice.status === "draft" ? (
            <>
              <p className="mb-3 text-[15px]">
                This invoice is a draft. Issuing it is an audited approval action — it becomes outstanding (AR) and
                can take payments.
              </p>
              {canIssue ? (
                <ActionForm action={issueInvoiceAction} submitLabel="Issue invoice">
                  <input type="hidden" name="invoiceId" value={invoice.id} />
                </ActionForm>
              ) : (
                <p className="text-[15px] text-[#5b6577]">Your role cannot issue invoices — ask a lawyer or accounting staff.</p>
              )}
            </>
          ) : (
            <p className="text-[15px]">
              Issued {fmtDateLong(invoice.issuedAt, tz)}. {invoice.status === "Paid" ? "Fully paid." : `${fmtMoneyWhole(outstanding)} still outstanding.`}
            </p>
          )}
        </Card>

        <Card>
          <h2>Payments</h2>
          {invoice.payments.length === 0 ? (
            <p className="mb-4 text-[15px] text-[#5b6577]">No payments recorded yet.</p>
          ) : (
            <ul className="mb-4 divide-y divide-[#d9dee6]">
              {invoice.payments.map((p) => (
                <li key={p.id} className="py-2 text-[15px]">
                  {fmtMoneyWhole(p.amount)} · {p.method ?? "No method recorded"} · received {fmtDateLong(p.receivedAt)}
                </li>
              ))}
            </ul>
          )}
          {invoice.status !== "draft" && invoice.status !== "Paid" && canPay && (
            <ActionForm action={recordPaymentAction} submitLabel="Record payment">
              <input type="hidden" name="invoiceId" value={invoice.id} />
              <Field label="Amount ($)" htmlFor="amount" hint={`Outstanding: ${fmtMoneyWhole(outstanding)}.`}>
                <Input id="amount" name="amount" type="number" min="1" max={outstanding} required />
                <FormFieldError name="amount" />
              </Field>
              <Field label="Method" htmlFor="method">
                <select id="method" name="method" defaultValue="E-transfer" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                  <option value="E-transfer">E-transfer</option>
                  <option value="Cheque">Cheque</option>
                  <option value="Credit card">Credit card</option>
                  <option value="Trust transfer">Trust transfer</option>
                  <option value="Cash">Cash</option>
                </select>
              </Field>
              <Field label="Received on" htmlFor="receivedAt">
                <Input id="receivedAt" name="receivedAt" type="date" required defaultValue={todayISO()} />
              </Field>
            </ActionForm>
          )}
          {invoice.status === "Paid" && <p className="text-[15px]">Fully paid — no further payments.</p>}
        </Card>
      </div>

      <div className="mt-6">
        <Link href="/app/time-billing"><Button variant="secondary" type="button">← Back to Time & Billing</Button></Link>
      </div>
    </div>
  );
}

// BUG-3: a permission denial while this page loads renders the plain-words 403 page (src/app/forbidden.tsx), not a generic 500.
export default async function InvoiceDetailPage({ params }: { params: Promise<{ id: string }> }) {
  return guardPage(() => InvoiceDetailPageContent({ params }));
}
