// OneDocket Phase 4e — Appointments. The client's upcoming dates in
// one list: deadlines the firm has shared, plus court dates and
// meetings. Internal work blocks never appear (the service only
// returns court/meeting activities), and neither do other clients'
// dates. Dates are shown in the firm's timezone.
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage, fmtDateLong } from "@/lib/access";
import { Card, EmptyState, Pill } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { listPortalAppointments } from "@/lib/services/portal";
import { DocketStatusPill, PortalNote, formatActivityTime } from "@/components/portal";

export const dynamic = "force-dynamic";

async function AppointmentsContent() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const db = getDb();
  const [appointments, orgTimezone] = await Promise.all([
    listPortalAppointments(db, actor),
    db.organization
      .findUnique({ where: { id: ctx.user.organizationId }, select: { timezone: true } })
      .then((o) => o?.timezone ?? "America/Toronto"),
  ]);
  const today = new Date().toISOString().slice(0, 10);

  return (
    <div>
      <div className="mb-3">
        <h1>Appointments</h1>
        <p className="text-[#5b6577]">Your court dates, meetings and shared deadlines.</p>
      </div>

      {appointments.length === 0 ? (
        <EmptyState
          title="Nothing scheduled"
          body="When your lawyer shares a deadline, a court date or a meeting with you, it appears here."
        />
      ) : (
        <>
          <p className="mb-3 text-[13px] text-[#5b6577]">
            {appointments.length} {appointments.length === 1 ? "upcoming date" : "upcoming dates"}
          </p>
          <Card>
            <table className="od-responsive w-full border-collapse text-[15px]">
              <thead>
                <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                  <th className="py-2 pr-2 font-medium">When</th>
                  <th className="py-2 pr-2 font-medium">What</th>
                  <th className="py-2 pr-2 font-medium">Case</th>
                  <th className="py-2 font-medium">Status</th>
                </tr>
              </thead>
              <tbody>
                {appointments.map((a) => {
                  const overdue = a.at.toISOString().slice(0, 10) < today && a.status !== "completed";
                  return (
                    <tr key={`${a.kind}-${a.id}`} className="border-b border-[#d9dee6] last:border-0">
                      <td data-label="When" className="py-3 pr-2 font-semibold">
                        {a.kind === "activity" && !a.allDay
                          ? formatActivityTime(a.at, orgTimezone)
                          : fmtDateLong(a.at)}
                        {a.allDay ? <div className="text-[13px] font-normal text-[#5b6577]">All day</div> : null}
                        {overdue ? (
                          <div className="mt-1">
                            <Pill tone="amber">Overdue</Pill>
                          </div>
                        ) : null}
                      </td>
                      <td data-label="What" className="py-3 pr-2">
                        {a.title}
                        <div className="text-[13px] font-normal text-[#5b6577]">
                          {a.kind === "deadline" ? "Deadline" : a.category === "court" ? "Court date" : "Meeting"}
                        </div>
                      </td>
                      <td data-label="Case" className="py-3 pr-2">
                        {a.matterTitle}
                        <div className="text-[13px] font-normal text-[#5b6577]">
                          <span className="font-mono">{a.matterReference}</span>
                        </div>
                      </td>
                      <td data-label="Status" className="py-3">
                        {a.kind === "deadline" ? (
                          <DocketStatusPill status={a.status} />
                        ) : (
                          <Pill tone="info">Scheduled</Pill>
                        )}
                        {a.critical ? (
                          <div className="mt-1">
                            <Pill tone="amber">Critical</Pill>
                          </div>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </Card>
        </>
      )}
      <PortalNote />
    </div>
  );
}

export default async function AppointmentsPage() {
  return guardPage(AppointmentsContent);
}
