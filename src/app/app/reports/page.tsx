// OneDocket Phase 4c — Reports (W1 Matter financial intelligence
// benchmark: dark header card, four stat cards, then computed tables
// with a visible value on every row. Every figure is derived from the
// one ledger and scoped to the viewer's visible matters.)
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { fmtDateLong, guardPage } from "@/lib/access";
import { fmtMoneyWhole } from "@/lib/utils";
import { fmtHours } from "@/lib/engines/finance";
import { Card, EmptyState, Pill, StatCard } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { loadReports } from "@/lib/services/reports";
import { TRUST_VALIDATION_NOTE } from "@/lib/services/trust";

export const dynamic = "force-dynamic";

async function ReportsPageContent() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const db = getDb();
  const report = await loadReports(db, actor);
  const t = report.totals;

  return (
    <div>
      <div className="mb-3">
        <h1>
          Reports <Pill tone="amber">Beta</Pill>
        </h1>
        <p className="text-[#5b6577]">
          Firm figures as of {report.asOf}, on the {report.matterCount} matter{report.matterCount === 1 ? "" : "s"} you
          can see. Every figure is computed from the ledger — billed + unbilled = total work value — never typed in.
        </p>
      </div>

      <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard figure={fmtMoneyWhole(t.totalWorkValue)} caption={`Total work value · billed ${fmtMoneyWhole(t.billed)} + unbilled ${fmtMoneyWhole(t.unbilled)}`} />
        <StatCard figure={fmtMoneyWhole(t.collected)} caption={`Collected · ${fmtMoneyWhole(t.outstanding)} still outstanding`} action={<Link href="/app/time-billing">Time & billing →</Link>} />
        <StatCard figure={fmtMoneyWhole(t.trust.balance)} caption={`Trust balance — separate, never fees · received ${fmtMoneyWhole(t.trust.received)} − used ${fmtMoneyWhole(t.trust.used)}`} action={<Link href="/app/trust">Trust →</Link>} />
        <StatCard figure={`${t.utilization}%`} caption={`Billable utilisation · ${fmtHours(t.recordedHours)} recorded of ${fmtHours(t.totalHours)}`} />
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <h2>Time by activity</h2>
          {report.byCategory.length === 0 ? (
            <EmptyState title="No time logged yet" body="Log time against a matter and it appears here, split by activity." />
          ) : (
            <table className="od-responsive mt-4 w-full border-collapse text-[15px]">
              <thead>
                <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                  <th className="py-2 pr-2 font-medium">Activity</th>
                  <th className="py-2 pr-2 font-medium">Hours</th>
                  <th className="py-2 pr-2 font-medium">Value</th>
                  <th className="py-2 font-medium">Billed / Unbilled</th>
                </tr>
              </thead>
              <tbody>
                {report.byCategory.map((c) => (
                  <tr key={c.category} className="border-b border-[#d9dee6] last:border-0">
                    <td data-label="Activity" className="py-3 pr-2 font-semibold">{c.category}</td>
                    <td data-label="Hours" className="py-3 pr-2">{fmtHours(c.hours)}</td>
                    <td data-label="Value" className="py-3 pr-2">{fmtMoneyWhole(c.dollars)}</td>
                    <td data-label="Billed / Unbilled" className="py-3">{fmtMoneyWhole(c.billed)} / {fmtMoneyWhole(c.unbilled)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>

        <Card>
          <h2>AR ageing — outstanding invoices</h2>
          <p className="text-[13px] text-[#5b6577]">Sent invoices, aged by due date. {fmtMoneyWhole(t.outstanding)} outstanding in total.</p>
          <table className="od-responsive mt-4 w-full border-collapse text-[15px]">
            <thead>
              <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                <th className="py-2 pr-2 font-medium">Age</th>
                <th className="py-2 pr-2 font-medium">Invoices</th>
                <th className="py-2 font-medium">Outstanding</th>
              </tr>
            </thead>
            <tbody>
              {report.ageing.map((b) => (
                <tr key={b.label} className="border-b border-[#d9dee6] last:border-0">
                  <td data-label="Age" className="py-3 pr-2 font-semibold">{b.label}</td>
                  <td data-label="Invoices" className="py-3 pr-2">{b.count}</td>
                  <td data-label="Outstanding" className="py-3 font-semibold">{fmtMoneyWhole(b.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {report.arRows.length > 0 && (
            <ul className="mt-3 divide-y divide-[#d9dee6]">
              {report.arRows.map((r) => (
                <li key={r.invoiceId} className="flex items-start justify-between gap-2 py-2">
                  <div>
                    <Link href={`/app/time-billing/invoices/${r.invoiceId}`} className="font-semibold">{r.number}</Link>
                    <div className="text-[13px] text-[#5b6577]">
                      {r.matterTitle} · {r.clientName}
                      {r.dueAt ? ` · due ${fmtDateLong(r.dueAt)}` : ""}
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="font-semibold">{fmtMoneyWhole(r.outstanding)}</div>
                    <div className="text-[13px] text-[#5b6577]">
                      {r.daysOverdue == null ? "No due date" : r.daysOverdue <= 0 ? "Not yet due" : `${r.daysOverdue} days overdue`}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <Card className="mt-6">
        <h2>Matters &amp; financial summary</h2>
        {report.perMatter.length === 0 ? (
          <EmptyState title="No matters yet" body="Open a matter and its billed, unbilled, collected, outstanding and trust figures appear here." />
        ) : (
          <table className="od-responsive mt-4 w-full border-collapse text-[15px]">
            <thead>
              <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                <th className="py-2 pr-2 font-medium">Matter</th>
                <th className="py-2 pr-2 font-medium">Billed</th>
                <th className="py-2 pr-2 font-medium">Unbilled</th>
                <th className="py-2 pr-2 font-medium">Collected</th>
                <th className="py-2 pr-2 font-medium">Outstanding</th>
                <th className="py-2 font-medium">Trust balance</th>
              </tr>
            </thead>
            <tbody>
              {report.perMatter.map((m) => (
                <tr key={m.matterId} className="border-b border-[#d9dee6] last:border-0">
                  <td data-label="Matter" className="py-3 pr-2 font-semibold">
                    <Link href={`/app/matters/${m.matterId}`}>{m.title}</Link>
                    <div className="text-[13px] font-normal text-[#5b6577]">{m.clientName} · <span className="font-mono">{m.reference}</span></div>
                  </td>
                  <td data-label="Billed" className="py-3 pr-2">{fmtMoneyWhole(m.billed)}</td>
                  <td data-label="Unbilled" className="py-3 pr-2">{fmtMoneyWhole(m.unbilled)}</td>
                  <td data-label="Collected" className="py-3 pr-2">{fmtMoneyWhole(m.collected)}</td>
                  <td data-label="Outstanding" className="py-3 pr-2">{fmtMoneyWhole(m.outstanding)}</td>
                  <td data-label="Trust balance" className="py-3 font-semibold">{fmtMoneyWhole(m.trustBalance)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <Card>
          <h2>Work by lawyer</h2>
          {report.byLawyer.length === 0 ? (
            <p className="text-[15px] text-[#5b6577]">No billable work recorded yet.</p>
          ) : (
            <ul className="divide-y divide-[#d9dee6]">
              {report.byLawyer.map((r) => (
                <li key={r.name} className="flex items-start justify-between gap-2 py-2">
                  <div className="font-semibold">{r.name}</div>
                  <div className="text-right text-[15px]">{fmtMoneyWhole(r.dollars)} · {fmtHours(r.hours)}</div>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card>
          <h2>Work by practice area</h2>
          {report.byArea.length === 0 ? (
            <p className="text-[15px] text-[#5b6577]">No billable work recorded yet.</p>
          ) : (
            <ul className="divide-y divide-[#d9dee6]">
              {report.byArea.map((r) => (
                <li key={r.area} className="flex items-start justify-between gap-2 py-2">
                  <div className="font-semibold">{r.area}</div>
                  <div className="text-right text-[15px]">{fmtMoneyWhole(r.dollars)} · {fmtHours(r.hours)}</div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <div className="mt-6">
        <p className="text-[13px] text-[#5b6577]">
          Trust figures here are the same derived ledger as the Trust page. {TRUST_VALIDATION_NOTE}.{" "}
          <Pill tone="teal">Trust — separate, never fees</Pill>
        </p>
      </div>
    </div>
  );
}

// BUG-3: a permission denial while this page loads (loadReports
// requires reports.read) renders the plain-words 403 page
// (src/app/forbidden.tsx), not a generic 500.
export default async function ReportsPage() {
  return guardPage(ReportsPageContent);
}
