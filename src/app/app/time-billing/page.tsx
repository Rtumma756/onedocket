// OneDocket Phase 4b — Time & Billing home (W1 pattern): the four
// figures (WIP, billed, collected, outstanding), the timer, the time
// ledger, disbursements, and invoices. Every figure is derived from
// the ledger by the finance engine.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { CATEGORIES, entryDollars, firmTotals, isUnbilledWork } from "@/lib/engines/finance";
import { fmtDateLong, guardPage } from "@/lib/access";
import { fmtMoneyWhole } from "@/lib/utils";
import { Button, Card, EmptyState, Pill, StatCard } from "@/components/ui/primitives";
import { ActionForm } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { visibleMattersWhere } from "@/lib/access";
import { reconcileTimeForMatter } from "@/lib/services/billing";
import { utcToWallDate } from "@/lib/timezone";
import { deleteTimeEntryAction, reviewTimeEntryAction } from "./actions";
import { TimerWidget } from "./timer";

export const dynamic = "force-dynamic";

async function TimeBillingPageContent({ searchParams }: { searchParams: Promise<{ matterId?: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const sp = await searchParams;
  const db = getDb();
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const canWrite = hasPermission(ctx.user.roles, "time", "write");
  const isLawyer = ctx.user.roles.some((r) => ["Lawyer", "Firm Owner", "Managing Partner"].includes(r));

  const where = visibleMattersWhere(actor);
  const matters = await db.matter.findMany({ where, orderBy: { title: "asc" }, select: { id: true, reference: true, title: true, budget: true, feeArrangement: true } });
  const matterFilter = sp.matterId && matters.some((m) => m.id === sp.matterId) ? sp.matterId : undefined;

  const [entries, invoices, payments, trustTx, expenses] = await Promise.all([
    db.timeEntry.findMany({
      where: { matter: where, ...(matterFilter ? { matterId: matterFilter } : {}) },
      include: { matter: { select: { id: true, reference: true, title: true } }, user: { select: { name: true } } },
      orderBy: { date: "desc" }, take: 50,
    }),
    db.invoice.findMany({
      where: { matter: where, ...(matterFilter ? { matterId: matterFilter } : {}) },
      include: { items: true, matter: { select: { reference: true } }, _count: { select: { payments: true } } },
      orderBy: { createdAt: "desc" },
    }),
    db.payment.findMany({ where: { invoice: { matter: where } } }),
    // BUG 8 (4b rerun, audit extra): trust rows were loaded org-wide even
    // though this page only ever shows visible matters. Scope them the
    // same way; totals.trust is not rendered here, so nothing visible
    // changes — the query simply stops pulling other matters' rows.
    db.trustTransaction.findMany({ where: { matter: where } }),
    db.expenseEntry.findMany({
      where: { matter: where, ...(matterFilter ? { matterId: matterFilter } : {}) },
      include: { matter: { select: { reference: true } } },
      orderBy: { date: "desc" }, take: 20,
    }),
  ]);
  const totals = firmTotals(
    matters.map((m) => ({ id: m.id, budget: m.budget, feeArrangement: m.feeArrangement })),
    entries.map((e) => ({
      matterId: e.matterId, date: e.date.toISOString().slice(0, 10), category: e.activity,
      hours: Number(e.hours), status: e.billableStatus as "Billable" | "Unbilled" | "Non-billable",
      billing: e.billing, owner: e.userId ?? undefined,
    })),
    invoices.map((i) => ({ matterId: i.matterId, total: i.items.reduce((a, it) => a + it.amount, 0), status: i.status })),
    payments.map((p) => ({ amount: p.amount })),
    trustTx.map((t) => ({ matterId: t.matterId ?? "", type: t.type, amount: t.amount })),
  );
  // WIP uses the engine's unbilled definition (isUnbilledWork) — the same
  // set the invoice generator lists — so WIP, Home and matter detail agree.
  const wip = entries
    .filter((e) => isUnbilledWork({ billableStatus: e.billableStatus, billing: e.billing }))
    .reduce((a, e) => a + entryDollars({ date: e.date.toISOString().slice(0, 10), hours: Number(e.hours), rate: e.rate ?? 0, category: e.activity, status: "Billable" }), 0);

  // Reconciliation (Dec 8, 2026, decision D-T11): a derived split of
  // the same rows — calendar-logged vs logged elsewhere vs total — for
  // the current month (or the filtered matter). No stored state.
  const orgTimezone = (await db.organization.findUnique({ where: { id: ctx.user.organizationId }, select: { timezone: true } }))?.timezone ?? "America/Toronto";
  const todayWall = utcToWallDate(new Date(), orgTimezone);
  const monthStart = `${todayWall.slice(0, 7)}-01`;
  const monthEndDate = new Date(`${monthStart}T12:00:00Z`);
  monthEndDate.setUTCMonth(monthEndDate.getUTCMonth() + 1);
  const monthEnd = monthEndDate.toISOString().slice(0, 10);
  const monthLabel = new Intl.DateTimeFormat("en-CA", { timeZone: orgTimezone, month: "long", year: "numeric" })
    .format(new Date(`${monthStart}T12:00:00Z`));
  const reconciliation = await reconcileTimeForMatter(db, actor, {
    matterId: matterFilter,
    startDate: monthStart,
    endDate: monthEnd,
  });

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1>Time & Billing</h1>
          <p className="text-[#5b6577]">
            {matterFilter ? `Filtered to ${matters.find((m) => m.id === matterFilter)?.reference}` : "All matters you can see"} ·{" "}
            {totals.totalHours} h recorded · {totals.utilization}% utilisation
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {canWrite && <Link href="/app/time-billing/new"><Button>+ Log time</Button></Link>}
          {canWrite && <Link href="/app/time-billing/invoices/new"><Button variant="secondary">Generate invoice</Button></Link>}
        </div>
      </div>

      {matterFilter && (
        <p className="mb-4"><Link href="/app/time-billing">Clear matter filter</Link></p>
      )}

      <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard figure={fmtMoneyWhole(wip)} caption="Unbilled work (WIP)" action={<Link href="/app/time-billing/invoices/new">Generate invoice →</Link>} />
        <StatCard figure={fmtMoneyWhole(totals.billed)} caption="Billed work" />
        <StatCard figure={fmtMoneyWhole(totals.collected)} caption="Collected" />
        <StatCard figure={fmtMoneyWhole(totals.outstanding)} caption="Outstanding (AR)" action={<Link href="/app/time-billing">See invoices ↓</Link>} />
      </div>

      {/* Reconciliation (Dec 8, 2026, decision D-T11): a derived split
          of the same rows — calendar-logged vs logged elsewhere vs
          total. The two parts always sum to the total by construction;
          mismatches are listed, never hidden. */}
      <Card className="mb-6">
        <h2>Reconciliation — {monthLabel}</h2>
        <p className="text-[15px]">
          Calendar-logged {reconciliation.calendarLogged.hours} h ({fmtMoneyWhole(reconciliation.calendarLogged.dollars)}) ·{" "}
          Logged elsewhere {reconciliation.loggedElsewhere.hours} h ({fmtMoneyWhole(reconciliation.loggedElsewhere.dollars)}) ·{" "}
          Total {reconciliation.total.hours} h ({fmtMoneyWhole(reconciliation.total.dollars)}) ·{" "}
          {reconciliation.mismatches.length === 0 ? (
            <span className="font-semibold text-[#137333]">0 mismatches</span>
          ) : (
            <span className="font-semibold text-[#8a5a00]">
              {reconciliation.mismatches.length} {reconciliation.mismatches.length === 1 ? "mismatch" : "mismatches"}
            </span>
          )}
        </p>
        {reconciliation.mismatches.length > 0 && (
          <ul className="mt-3 divide-y divide-[#d9dee6] border-t border-[#d9dee6]">
            {reconciliation.mismatches.map((m) => (
              <li key={`${m.type}-${m.entryId}`} className="py-2 text-[15px]">
                <span className="font-semibold">{m.type.replace(/_/g, " ")}:</span> {m.message}{" "}
                <Link href={`/app/calendar?date=${m.date}&view=day`}>Open the calendar day →</Link>
              </li>
            ))}
          </ul>
        )}
        {reconciliation.completedUnlogged.length > 0 && (
          <p className="mt-3 text-[15px] text-[#5b6577]">
            Completed but no time logged:{" "}
            {reconciliation.completedUnlogged.map((c, i) => (
              <span key={c.activityId}>
                {i > 0 ? ", " : ""}
                <Link href={`/app/calendar?date=${c.date}&view=day`}>{c.title}</Link>
              </span>
            ))}
          </p>
        )}
      </Card>

      {canWrite && (
        <Card className="mb-6">
          <h2>Timer — start / stop</h2>
          <TimerWidget matters={matters} activities={CATEGORIES} today={utcToWallDate(new Date(), orgTimezone)} />
        </Card>
      )}

      {/* Time ledger */}
      <Card className="mb-6">
        <h2>Time ledger</h2>
        {entries.length === 0 ? (
          <EmptyState title="No time logged yet" body="Log time manually or with the timer above — billable work starts as unbilled until an invoice is generated." />
        ) : (
          <table className="od-responsive w-full border-collapse text-[15px]">
            <thead>
              <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                <th className="py-2 pr-2 font-medium">Work</th>
                <th className="py-2 pr-2 font-medium">Matter</th>
                <th className="py-2 pr-2 font-medium">Date</th>
                <th className="py-2 pr-2 font-medium">Hours</th>
                <th className="py-2 pr-2 font-medium">Amount</th>
                <th className="py-2 pr-2 font-medium">Status</th>
                <th className="py-2 pr-2 font-medium">Logged from</th>
                <th className="py-2 font-medium">Review</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.id} className="border-b border-[#d9dee6] last:border-0">
                  <td data-label="Work" className="py-3 pr-2 font-semibold">
                    {e.description}
                    <div className="text-[13px] font-normal text-[#5b6577]">{e.activity} · {e.user?.name ?? "—"}{e.rate ? ` · $${e.rate}/h (${e.rateSource})` : ""}</div>
                  </td>
                  <td data-label="Matter" className="py-3 pr-2"><Link href={`/app/matters/${e.matter.id}`}>{e.matter.reference}</Link></td>
                  <td data-label="Date" className="py-3 pr-2">{fmtDateLong(e.date)}</td>
                  <td data-label="Hours" className="py-3 pr-2">{Number(e.hours)}</td>
                  <td data-label="Amount" className="py-3 pr-2">{fmtMoneyWhole(e.billableStatus === "Non-billable" ? 0 : entryDollars({ date: e.date.toISOString().slice(0, 10), hours: Number(e.hours), rate: e.rate ?? 0, category: e.activity, status: "Billable" }))}</td>
                  <td data-label="Status" className="py-3 pr-2">
                    <Pill tone={e.billing === "Invoiced" ? "info" : e.billableStatus === "Non-billable" ? "info" : "amber"}>
                      {e.billableStatus} · {e.billing}
                    </Pill>
                    <div className="mt-0.5 text-[13px] text-[#5b6577]">{e.status}</div>
                  </td>
                  <td data-label="Logged from" className="py-3 pr-2">
                    {e.calendarActivityId ? (
                      <Link href={`/app/calendar?date=${e.date.toISOString().slice(0, 10)}&view=day`}>Calendar</Link>
                    ) : (
                      "Manual"
                    )}
                  </td>
                  <td data-label="Review" className="py-3">
                    {canWrite && (
                      <div className="flex flex-wrap items-center gap-2">
                        {e.status === "draft" && isLawyer && (
                          <ActionForm action={reviewTimeEntryAction} submitLabel="Review">
                            <input type="hidden" name="entryId" value={e.id} />
                          </ActionForm>
                        )}
                        {e.status === "draft" && !isLawyer && <span className="text-[13px] text-[#5b6577]">Awaiting lawyer review</span>}
                        {e.status === "reviewed" && <span className="text-[13px] text-[#5b6577]">Reviewed</span>}
                        {(isLawyer || e.userId === ctx.user.id) && e.billing !== "Invoiced" && (
                          <Link href={`/app/time-billing/${e.id}/edit`}>Edit</Link>
                        )}
                        {e.billing !== "Invoiced" && (
                          <ActionForm action={deleteTimeEntryAction} submitLabel="Delete">
                            <input type="hidden" name="entryId" value={e.id} />
                          </ActionForm>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      {/* Disbursements */}
      <Card className="mb-6">
        <h2>Disbursements</h2>
        {expenses.length === 0 ? (
          <p className="text-[15px] text-[#5b6577]">No disbursements recorded yet.</p>
        ) : (
          <table className="od-responsive w-full border-collapse text-[15px]">
            <thead>
              <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                <th className="py-2 pr-2 font-medium">Item</th>
                <th className="py-2 pr-2 font-medium">Matter</th>
                <th className="py-2 pr-2 font-medium">Date</th>
                <th className="py-2 pr-2 font-medium">Amount</th>
                <th className="py-2 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {expenses.map((x) => (
                <tr key={x.id} className="border-b border-[#d9dee6] last:border-0">
                  <td data-label="Item" className="py-3 pr-2 font-semibold">{x.item}</td>
                  <td data-label="Matter" className="py-3 pr-2">{x.matter.reference}</td>
                  <td data-label="Date" className="py-3 pr-2">{fmtDateLong(x.date)}</td>
                  <td data-label="Amount" className="py-3 pr-2">{fmtMoneyWhole(x.amount)}</td>
                  <td data-label="Status" className="py-3">{x.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      {/* Invoices */}
      <Card>
        <h2>Invoices</h2>
        {invoices.length === 0 ? (
          <EmptyState title="No invoices yet" body="Generate an invoice from unbilled time and disbursements — the total is derived from the items, never stored." />
        ) : (
          <table className="od-responsive w-full border-collapse text-[15px]">
            <thead>
              <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                <th className="py-2 pr-2 font-medium">Invoice</th>
                <th className="py-2 pr-2 font-medium">Matter</th>
                <th className="py-2 pr-2 font-medium">Total</th>
                <th className="py-2 pr-2 font-medium">Status</th>
                <th className="py-2 font-medium">Due</th>
              </tr>
            </thead>
            <tbody>
              {invoices.map((i) => (
                <tr key={i.id} className="border-b border-[#d9dee6] last:border-0">
                  <td data-label="Invoice" className="py-3 pr-2 font-semibold">
                    <Link href={`/app/time-billing/invoices/${i.id}`}>{i.number}</Link>
                  </td>
                  <td data-label="Matter" className="py-3 pr-2">{i.matter.reference}</td>
                  <td data-label="Total" className="py-3 pr-2">{fmtMoneyWhole(i.items.reduce((a, it) => a + it.amount, 0))}</td>
                  <td data-label="Status" className="py-3 pr-2">
                    <Pill tone={i.status === "Paid" ? "green" : i.status === "Sent" ? "amber" : "info"}>{i.status === "draft" ? "Draft" : i.status}</Pill>
                  </td>
                  <td data-label="Due" className="py-3">{fmtDateLong(i.dueAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}

// BUG-3: a permission denial while this page loads renders the plain-words 403 page (src/app/forbidden.tsx), not a generic 500.
export default async function TimeBillingPage({ searchParams }: { searchParams: Promise<{ matterId?: string }> }) {
  return guardPage(() => TimeBillingPageContent({ searchParams }));
}
