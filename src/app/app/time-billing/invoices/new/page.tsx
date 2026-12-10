// SecurCase Phase 4b — Generate an invoice from unbilled entries:
// pick a matter, tick the billable time and disbursements, review the
// derived total, generate a DRAFT. Issuing is a separate, audited step.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { entryDollars, entryRate, UNBILLED_BILLABLE_STATUSES } from "@/lib/engines/finance";
import { fmtDateLong } from "@/lib/access";
import { fmtMoneyWhole } from "@/lib/utils";
import {PageHeader,  Button, Card, Callout, Field, Input } from "@/components/ui/primitives";
import { ActionForm } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { generateInvoiceAction } from "../../actions";
import { visibleMattersWhere } from "@/lib/access";

export const dynamic = "force-dynamic";

export default async function GenerateInvoicePage({ searchParams }: { searchParams: Promise<{ matterId?: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  if (!hasPermission(ctx.user.roles, "invoices", "write")) {
    return (
      <div>
        <PageHeader title="Generate invoice" />
        <Card><p>Your role does not allow generating invoices.</p></Card>
      </div>
    );
  }
  const sp = await searchParams;
  const db = getDb();
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const matters = await db.matter.findMany({ where: visibleMattersWhere(actor), orderBy: { title: "asc" } });
  const matter = sp.matterId ? matters.find((m) => m.id === sp.matterId) ?? null : null;

  const unbilled = matter
    ? await db.timeEntry.findMany({
        // Unbilled = engine definition: "Billable" AND legacy "Unbilled".
        where: { matterId: matter.id, billing: "Unbilled", billableStatus: { in: UNBILLED_BILLABLE_STATUSES } },
        include: { user: { select: { name: true } } },
        orderBy: { date: "asc" },
      })
    : [];
  const expenses = matter
    ? await db.expenseEntry.findMany({ where: { matterId: matter.id, status: "Unbilled" }, orderBy: { date: "asc" } })
    : [];

  return (
    <div>
      <PageHeader title="Generate invoice" />
      <p className="mb-4 text-[#5b6577]">
        The invoice starts as a <strong>draft</strong>. Issuing it is a separate, audited step — nothing is sent
        until a lawyer or accounting staff issues it.
      </p>

      <Card className="mb-6 max-w-xl">
        <form method="get" action="/app/time-billing/invoices/new">
          <Field label="Matter" htmlFor="matterId">
            <select id="matterId" name="matterId" required defaultValue={matter?.id ?? ""} className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
              <option value="">Choose a matter…</option>
              {matters.map((m) => <option key={m.id} value={m.id}>{m.reference} — {m.title}</option>)}
            </select>
          </Field>
          <Button type="submit" variant="secondary">Show unbilled work</Button>
        </form>
      </Card>

      {!matter ? (
        <Callout>Choose a matter above to see its unbilled time and disbursements.</Callout>
      ) : unbilled.length === 0 && expenses.length === 0 ? (
        <Card>
          <p className="text-[15px]">Nothing unbilled on {matter.reference} — all billable work is already invoiced, or no time has been logged.</p>
          <div className="mt-4"><Link href={`/app/time-billing/new?matterId=${matter.id}`}><Button>Log time for this matter</Button></Link></div>
        </Card>
      ) : (
        <Card>
          <h2>Unbilled work — {matter.reference}</h2>
          <ActionForm action={generateInvoiceAction} submitLabel="Generate draft invoice">
            <input type="hidden" name="matterId" value={matter.id} />
            <table className="od-responsive mb-4 w-full border-collapse text-[15px]">
              <thead>
                <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                  <th className="py-2 pr-2 font-medium">Include</th>
                  <th className="py-2 pr-2 font-medium">Item</th>
                  <th className="py-2 pr-2 font-medium">Date</th>
                  <th className="py-2 font-medium">Amount</th>
                </tr>
              </thead>
              <tbody>
                {unbilled.map((e) => (
                  <tr key={e.id} className="border-b border-[#d9dee6] last:border-0">
                    <td data-label="Include" className="py-3 pr-2"><input type="checkbox" name="timeEntryIds" value={e.id} defaultChecked aria-label={`Include ${e.description}`} /></td>
                    <td data-label="Item" className="py-3 pr-2 font-semibold">
                      {e.description}
                      <div className="text-[13px] font-normal text-[#5b6577]">{Number(e.hours)} h · {e.activity} · {e.user?.name ?? "—"} · ${entryRate({ date: e.date.toISOString().slice(0, 10), hours: Number(e.hours), rate: e.rate ?? 0, category: e.activity, status: "Billable" })}/h</div>
                    </td>
                    <td data-label="Date" className="py-3 pr-2">{fmtDateLong(e.date)}</td>
                    <td data-label="Amount" className="py-3">{fmtMoneyWhole(entryDollars({ date: e.date.toISOString().slice(0, 10), hours: Number(e.hours), rate: e.rate ?? 0, category: e.activity, status: "Billable" }))}</td>
                  </tr>
                ))}
                {expenses.map((x) => (
                  <tr key={x.id} className="border-b border-[#d9dee6] last:border-0">
                    <td data-label="Include" className="py-3 pr-2"><input type="checkbox" name="expenseEntryIds" value={x.id} defaultChecked aria-label={`Include ${x.item}`} /></td>
                    <td data-label="Item" className="py-3 pr-2 font-semibold">
                      {x.item}
                      <div className="text-[13px] font-normal text-[#5b6577]">Disbursement</div>
                    </td>
                    <td data-label="Date" className="py-3 pr-2">{fmtDateLong(x.date)}</td>
                    <td data-label="Amount" className="py-3">{fmtMoneyWhole(x.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Field label="Due date" htmlFor="dueAt" hint="Defaults to 30 days from now.">
              <Input id="dueAt" name="dueAt" type="date" />
            </Field>
            <p className="mb-4 text-[13px] text-[#5b6577]">
              The total is derived from the ticked items — it is never stored on the invoice.
            </p>
          </ActionForm>
        </Card>
      )}
    </div>
  );
}
