// OneDocket Phase 4e — My Cases. The client's own matters, in plain
// language: status, stage, progress, the next shared date, and the
// retainer balance. Nothing else — no budgets, no time entries, no
// internal notes, no other client's matters. P5 list pattern: count
// line, then rows with everything needed to compare, no stats strip.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage, fmtDateLong } from "@/lib/access";
import { fmtMoneyWhole } from "@/lib/utils";
import { Card, EmptyState } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { listPortalMatters, getPortalDashboard } from "@/lib/services/portal";
import { MatterStatusPill, PortalNote, ProgressBar, IntakeStagePill } from "@/components/portal";
import { mailProviderConnected } from "@/lib/services/mail";

export const dynamic = "force-dynamic";

async function MyCasesContent() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const dashboard = await getPortalDashboard(getDb(), actor);
  if (dashboard.pending) {
    const mailConnected = await mailProviderConnected(getDb(), actor.organizationId);
    return (
      <div>
        <div className="mb-3">
          <h1>My Cases</h1>
          <p className="text-[#5b6577]">Your registration is received — the firm is reviewing it.</p>
        </div>
        {!dashboard.emailVerified && !mailConnected && (
          <Card className="mb-6">
            <p className="text-[15px]">Email verification isn&apos;t set up yet — the firm will confirm your identity when it reviews your case.</p>
          </Card>
        )}
        <Card className="mb-6">
          <h2>Your requests</h2>
          {dashboard.intakes.length === 0 ? (
            <p className="mt-2 text-[15px] text-[#5b6577]">
              No case request yet. <Link href="/app/intake">Start a case</Link> — or <Link href="/app/profile">edit your profile</Link>.
            </p>
          ) : (
            <ul className="mt-2 divide-y divide-[#d9dee6]">
              {dashboard.intakes.map((i) => (
                <li key={i.id} className="py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Link href={`/app/intake/${i.id}`} className="font-semibold">{i.title}</Link>
                    <IntakeStagePill stage={i.status} />
                  </div>
                  <p className="text-[13px] text-[#5b6577]">{i.nextStep}</p>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <PortalNote />
      </div>
    );
  }
  const matters = await listPortalMatters(getDb(), actor);

  return (
    <div>
      <div className="mb-3">
        <h1>My Cases</h1>
        <p className="text-[#5b6577]">Your cases with Harbour Law LLP, in plain language.</p>
      </div>

      {matters.length === 0 ? (
        <EmptyState
          title="No cases yet"
          body="When your lawyer opens a case for you, it appears here — with its status, upcoming dates, shared documents and retainer balance."
        />
      ) : (
        <>
          <p className="mb-3 text-[13px] text-[#5b6577]">
            {matters.length} {matters.length === 1 ? "case" : "cases"}
          </p>
          <Card>
            <table className="od-responsive w-full border-collapse text-[15px]">
              <thead>
                <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                  <th className="py-2 pr-2 font-medium">Case</th>
                  <th className="py-2 pr-2 font-medium">Status</th>
                  <th className="py-2 pr-2 font-medium">Progress</th>
                  <th className="py-2 pr-2 font-medium">Next date</th>
                  <th className="py-2 font-medium">Retainer balance</th>
                </tr>
              </thead>
              <tbody>
                {matters.map((m) => (
                  <tr key={m.id} className="border-b border-[#d9dee6] last:border-0">
                    <td data-label="Case" className="py-3 pr-2 font-semibold">
                      <Link href={`/app/my-cases/${m.id}`}>{m.title}</Link>
                      <div className="text-[13px] font-normal text-[#5b6577]">
                        <span className="font-mono">{m.reference}</span>
                        {m.stage ? ` · ${m.stage}` : ""}
                      </div>
                    </td>
                    <td data-label="Status" className="py-3 pr-2">
                      <MatterStatusPill status={m.status} />
                    </td>
                    <td data-label="Progress" className="py-3 pr-2">
                      <ProgressBar done={m.progress.done} total={m.progress.total} pct={m.progress.pct} />
                    </td>
                    <td data-label="Next date" className="py-3 pr-2">
                      {m.nextDeadline ? (
                        <>
                          {fmtDateLong(m.nextDeadline.dueAt)}
                          <div className="text-[13px] font-normal text-[#5b6577]">{m.nextDeadline.title}</div>
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td data-label="Retainer balance" className="py-3 font-semibold">
                      {fmtMoneyWhole(m.retainerBalance)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </>
      )}
      <PortalNote />
    </div>
  );
}

export default async function MyCasesPage() {
  return guardPage(MyCasesContent);
}
