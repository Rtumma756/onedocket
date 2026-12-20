// SecurCase Phase 4b — Matter detail (W3 pattern): header card, the
// four figures that matter, then the matter's docket, tasks, documents,
// time, participants, notes & activity — all from the one record.
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { matterFinance } from "@/lib/engines/finance";
import { fmtDateLong, matterAccessOrNull, visibleMattersWhere } from "@/lib/access";
import { filterApplicableDocketEntries } from "@/lib/services/docket";
import { buildCaseOutline } from "@/lib/services/outline";
import { CATEGORY_META, formatDuration } from "@/lib/services/calendar";
import { fmtDateTimeInZone, utcToWallDate } from "@/lib/timezone";
import { TRUST_VALIDATION_NOTE } from "@/lib/services/trust";
import { trustRowsForMatters } from "@/lib/services/trust-ledger";
import { fmtMoneyWhole } from "@/lib/utils";
import { Button, Avatar, Callout, Card, EmptyState, Field, Pill, StatCard, Textarea } from "@/components/ui/primitives";
import { ActionForm, FormFieldError } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { addNoteAction, addParticipantAction, closeMatterAction, removeParticipantAction, reopenMatterAction } from "../actions";
import MatterActivityActions from "./ActivityActions";

export const dynamic = "force-dynamic";

function docketPill(status: string) {
  switch (status) {
    case "confirmed": return <Pill tone="green">Confirmed</Pill>;
    case "completed": return <Pill tone="info">Completed</Pill>;
    case "pending-confirmation": return <Pill tone="amber">Pending confirmation</Pill>;
    default: return <Pill tone="info">Suggested</Pill>;
  }
}

/** "Open 34 days" — days since openedAt (to closedAt for closed matters). */
function openDuration(openedAt: Date, closedAt: Date | null, status: string): string {
  const end = closedAt ?? new Date();
  const days = Math.max(0, Math.floor((end.getTime() - openedAt.getTime()) / 86_400_000));
  const label = days === 1 ? "1 day" : `${days} days`;
  return status === "closed" ? `Open for ${label}` : `Open ${label}`;
}

export default async function MatterDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const { id } = await params;
  const db = getDb();
  // BUG 8 (4b rerun): a matter's detail page must enforce matter
  // visibility, not just organisation scoping — an unassigned same-firm
  // user gets a 404, exactly like the filtered lists and the services.
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const access = await matterAccessOrNull(db, actor, id);
  if (!access) notFound();
  const matter = await db.matter.findFirst({
    where: { id, organizationId: ctx.user.organizationId },
    include: {
      client: true,
      responsibleLawyer: { select: { id: true, name: true, email: true } },
      participants: { include: { user: { select: { name: true } } } },
      tasks: { where: { status: "Open" }, orderBy: { dueAt: "asc" }, take: 6 },
      documents: { orderBy: { updatedAt: "desc" }, take: 6 },
      timeEntries: { orderBy: { date: "desc" }, take: 6, include: { user: { select: { name: true } } } },
      communications: { orderBy: { createdAt: "desc" }, take: 10, include: { author: { select: { name: true } } } },
    },
  });
  if (!matter) notFound();
  const canWrite = hasPermission(ctx.user.roles, "matters", "write");
  const isLawyer = ctx.user.roles.some((r) => ["Lawyer", "Firm Owner", "Managing Partner"].includes(r));

  // Deadlines are fetched separately from the matter include and filtered
  // at read time (filterApplicableDocketEntries): the hosted database
  // still holds stale civil-procedure + limitation rows the old seed
  // wrote for non-litigation matters, and the correction script could
  // only reach the local database. The filter runs BEFORE the take-6
  // slice — filtering an already-truncated include could drop the
  // firm-rule line behind stale rows.
  const allDocketEntries = await db.docketEntry.findMany({
    where: { matterId: matter.id },
    include: { rule: { select: { firmRule: true } } },
    orderBy: { dueAt: "asc" },
  });
  const docketEntries = filterApplicableDocketEntries(allDocketEntries, matter.classification).slice(0, 6);
  const outlineEntries = filterApplicableDocketEntries(allDocketEntries, matter.classification);

  // Case outline (Phase 4c): Matter = Epic → Stage = Feature → Task.
  // Stage is the matter's existing stage text — no new model. Tasks are
  // the matter's own Task rows; docket entries stay date-driven and are
  // listed under the stage with their due dates, never forced into the
  // task tree.
  const allTasks = await db.task.findMany({
    where: { matterId: matter.id },
    orderBy: [{ status: "asc" }, { dueAt: "asc" }],
  });
  // Task has no assignee relation in the schema — resolve names in one query.
  const assigneeNames = new Map(
    (await db.user.findMany({
      where: { id: { in: allTasks.map((t) => t.assigneeId).filter((x): x is string => Boolean(x)) } },
      select: { id: true, name: true },
    })).map((u) => [u.id, u.name]),
  );
  const outline = buildCaseOutline(
    { stage: matter.stage },
    allTasks.map((t) => ({ id: t.id, title: t.title, status: t.status, dueAt: t.dueAt, assigneeName: t.assigneeId ? (assigneeNames.get(t.assigneeId) ?? null) : null, priority: t.priority })),
    outlineEntries.map((d) => ({ id: d.id, title: d.title, dueAt: d.dueAt, status: d.status })),
  );

  // Finance from the one ledger (engine, never stored figures).
  const [entries, invoices, trustTx] = await Promise.all([
    db.timeEntry.findMany({ where: { matterId: matter.id } }),
    db.invoice.findMany({ where: { matterId: matter.id }, include: { items: true } }),
    trustRowsForMatters(db, ctx.user.organizationId, [matter.id]),
  ]);
  const fin = matterFinance(
    { id: matter.id, budget: matter.budget, feeArrangement: matter.feeArrangement },
    entries.map((e) => ({
      matterId: e.matterId, date: e.date.toISOString().slice(0, 10), category: e.activity,
      hours: Number(e.hours), status: e.billableStatus as "Billable" | "Unbilled" | "Non-billable",
      billing: e.billing, owner: e.userId ?? undefined,
    })),
    invoices.map((i) => ({ matterId: i.matterId, total: i.items.reduce((a, it) => a + it.amount, 0), status: i.status })),
    trustTx,
  );
  const related = await db.matter.findMany({
    // BUG 8: related matters are still matter-scoped — only ones the
    // viewer may see, never a bare org-wide list of the client's matters.
    where: { ...visibleMattersWhere(actor), clientId: matter.clientId, id: { not: matter.id } },
    orderBy: { createdAt: "desc" }, take: 5,
  });
  const activity = await db.auditEvent.findMany({
    where: { organizationId: ctx.user.organizationId, entityType: "Matter", entityId: matter.id },
    orderBy: { at: "desc" }, take: 8, include: { actor: { select: { name: true } } },
  });
  // The creation event anchors the activity feed ("Added on … by …").
  // Seeded matters have no matter.create event — the seed writes none —
  // so the feed falls back to the matter's createdAt.
  const createEvent = await db.auditEvent.findFirst({
    where: { organizationId: ctx.user.organizationId, entityType: "Matter", entityId: matter.id, action: "matter.create" },
    include: { actor: { select: { name: true } } },
  });
  const firmUsers = await db.user.findMany({
    where: { organizationId: ctx.user.organizationId, status: "active" },
    orderBy: { name: "asc" },
  });
  // Scheduled activities (Phase 4d): upcoming time blocks on this
  // matter. Shown only to users with docket.read — Accounting Staff
  // hold no docket permission and get an empty section, never an error.
  // Completed activities (BUG-2 fix) are listed too, most recent first,
  // so they can be reopened or deleted from here — they used to have
  // no delete/reopen path anywhere in the UI.
  const canWriteCalendar = hasPermission(ctx.user.roles, "docket", "write");
  const scheduledActivities = hasPermission(ctx.user.roles, "docket", "read")
    ? await db.calendarActivity.findMany({
        where: { matterId: matter.id, organizationId: ctx.user.organizationId, status: "scheduled" },
        include: { assignee: { select: { name: true } } },
        orderBy: { startsAt: "asc" },
        take: 6,
      })
    : [];
  const completedActivities = hasPermission(ctx.user.roles, "docket", "read")
    ? await db.calendarActivity.findMany({
        where: { matterId: matter.id, organizationId: ctx.user.organizationId, status: "completed" },
        include: { assignee: { select: { name: true } } },
        orderBy: { startsAt: "desc" },
        take: 3,
      })
    : [];
  // Logged time per activity (Dec 8, 2026): one batch query for the
  // listed activities — the "✓ Logged …" chip on each row.
  const loggedHoursByActivity = new Map<string, number>();
  if (scheduledActivities.length + completedActivities.length > 0) {
    const logged = await db.timeEntry.findMany({
      where: { calendarActivityId: { in: [...scheduledActivities, ...completedActivities].map((a) => a.id) } },
      select: { calendarActivityId: true, hours: true },
    });
    for (const e of logged) {
      const key = e.calendarActivityId as string;
      loggedHoursByActivity.set(key, (loggedHoursByActivity.get(key) ?? 0) + Number(e.hours));
    }
  }
  const formatLoggedHours = (h: number): string => String(Math.round(h * 100) / 100);
  const orgTimezone = (await db.organization.findUnique({ where: { id: ctx.user.organizationId }, select: { timezone: true } }))?.timezone ?? "America/Toronto";
  const clientContacts = await db.contact.findMany({ where: { clientId: matter.clientId }, orderBy: { name: "asc" } });

  return (
    <div>
      {/* Header card (W3): entity name + id + status pill. */}
      <Card className="mb-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1>{matter.title}</h1>
            <p className="text-[#5b6577]">
              <span className="font-mono text-[13px]">{matter.reference}</span> · {matter.client.name} ·{" "}
              {matter.classification ?? "No classification"} · {matter.jurisdiction}
              {matter.court ? ` · ${matter.court}` : ""}{matter.fileNumber ? ` · File ${matter.fileNumber}` : ""}
            </p>
            <p className="mt-1 text-[13px] text-[#5b6577]">
              Responsible lawyer: {matter.responsibleLawyer?.name ?? "Not assigned"} · Stage: {matter.stage ?? "—"} ·{" "}
              Opened {fmtDateLong(matter.openedAt, orgTimezone)}{matter.closedAt ? ` · Closed ${fmtDateLong(matter.closedAt, orgTimezone)}` : ""}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {matter.status === "open" ? <Pill tone="green">Open</Pill> : matter.status === "closed" ? <Pill tone="info">Closed</Pill> : matter.status === "conflict_quarantine" ? <Pill tone="amber">Conflict quarantine</Pill> : <Pill tone="amber">Reopened</Pill>}
            {canWrite && <Link href={`/app/matters/${matter.id}/edit`}><Button variant="secondary">Edit</Button></Link>}
          </div>
        </div>
        {matter.notes && <p className="mt-3 border-t border-[#d9dee6] pt-3 text-[15px]">{matter.notes}</p>}
      </Card>

      {/* The four figures that matter (W1 stat row). */}
      <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard figure={fmtMoneyWhole(fin.remaining)} caption={`Budget remaining of ${fmtMoneyWhole(matter.budget)} · ${fin.pct}% used`} />
        <StatCard figure={fmtMoneyWhole(fin.billed)} caption="Billed work" action={<Link href="/app/time-billing">Time & billing →</Link>} />
        <StatCard figure={fmtMoneyWhole(fin.unbilled)} caption="Unbilled work (WIP)" action={<Link href="/app/time-billing">Review unbilled →</Link>} />
        <StatCard figure={fmtMoneyWhole(fin.trust.balance)} caption="Trust balance — separate, never fees" action={<span><Pill tone="teal">Trust — separate</Pill></span>} />
      </div>

      {/* BUG-2: the trust figure above carries the G1 label — high-level
          validation by Ana, Ontario lawyer; one more review round pending
          (Gate G1 open). */}
      <p className="mb-6 -mt-3 text-[13px] text-[#5b6577]">{TRUST_VALIDATION_NOTE}.</p>

      {/* Case outline (Phase 4c): Matter = Epic → Stage = Feature → Task. */}
      <Card className="mb-6" >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <h2>Case outline</h2>
          <Pill tone={outline.pct === 100 ? "green" : "info"}>
            {outline.total === 0 ? "No tasks yet" : `${outline.done} of ${outline.total} tasks done · ${outline.pct}%`}
          </Pill>
        </div>
        {outline.pct != null && (
          <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-[#eef1f6]" role="progressbar" aria-valuenow={outline.pct} aria-valuemin={0} aria-valuemax={100} aria-label="Task progress">
            <div className="h-full rounded-full bg-[#1d4ed8]" style={{ width: `${outline.pct}%` }} />
          </div>
        )}
        <div className="mt-4">
          <div className="font-semibold">{matter.title} <span className="font-mono text-[13px] font-normal text-[#5b6577]">· {matter.reference}</span></div>
          <div className="ml-4 mt-2 border-l-2 border-[#d9dee6] pl-4">
            <div className="font-semibold">Stage: {outline.stageLabel}</div>
            {outline.tasks.length === 0 ? (
              <p className="mt-2 text-[15px] text-[#5b6577]">No tasks in this stage yet.</p>
            ) : (
              <ul className="mt-2 divide-y divide-[#d9dee6]">
                {outline.tasks.map((t) => (
                  <li key={t.id} className="flex items-start justify-between gap-2 py-2">
                    <div>
                      <span className="font-medium">{t.status === "Done" ? "✓ " : ""}{t.title}</span>
                      <div className="text-[13px] text-[#5b6577]">
                        {t.assigneeName ? `${t.assigneeName} · ` : ""}{t.priority ?? "Medium"} priority
                        {t.dueAt ? ` · Due ${fmtDateLong(t.dueAt)}` : ""}
                      </div>
                    </div>
                    <Pill tone={t.status === "Done" ? "green" : "info"}>{t.status === "Done" ? "Done" : "Open"}</Pill>
                  </li>
                ))}
              </ul>
            )}
            <div className="mt-3">
              <Link href={`/app/tasks?matterId=${matter.id}`}>All tasks for this matter →</Link>
            </div>
            {outline.deadlines.length > 0 && (
              <div className="mt-4">
                <div className="text-[13px] font-semibold text-[#5b6577]">
                  Deadlines in this stage — date-driven, not part of the task tree
                </div>
                <ul className="mt-1 divide-y divide-[#d9dee6]">
                  {outline.deadlines.map((d) => (
                    <li key={d.id} className="py-2 text-[15px]">
                      <Link href={`/app/docket/${d.id}`} className="font-medium">{d.title}</Link>
                      <span className="text-[13px] text-[#5b6577]"> · Due {fmtDateLong(d.dueAt)} · {d.status}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      </Card>

      {/* Main content + right-side details rail (Azure DevOps work-item
          style). The rail stacks below the content under 1280px. */}
      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_300px]">
        <div className="min-w-0">
      <div className="grid gap-6 lg:grid-cols-2">
        {/* Docket */}
        <Card>
          <h2>Deadlines</h2>
          {docketEntries.length === 0 ? (
            <EmptyState title="No deadlines yet" body="Add a deadline from a rule or by hand — it starts as suggested until a lawyer confirms it." action={<Link href={`/app/docket/new?matterId=${matter.id}`}><Button>Add a deadline</Button></Link>} />
          ) : (
            <>
              <ul className="divide-y divide-[#d9dee6]">
                {docketEntries.map((d) => (
                  <li key={d.id} className="flex items-start justify-between gap-2 py-2">
                    <div>
                      <Link href={`/app/docket/${d.id}`} className="font-semibold">{d.title}</Link>
                      <div className="text-[13px] text-[#5b6577]">Due {fmtDateLong(d.dueAt)}{d.critical ? " · Critical" : ""}</div>
                    </div>
                    {docketPill(d.status)}
                  </li>
                ))}
              </ul>
              <div className="mt-3"><Link href={`/app/docket?matterId=${matter.id}`}>All deadlines for this matter →</Link></div>
            </>
          )}
        </Card>

        {/* Tasks */}
        <Card>
          <h2>Open tasks</h2>
          {matter.tasks.length === 0 ? (
            <EmptyState title="No open tasks" body="Tasks for this matter live here, with assignee, due date and priority." action={<Link href={`/app/tasks/new?matterId=${matter.id}`}><Button>Add a task</Button></Link>} />
          ) : (
            <>
              <ul className="divide-y divide-[#d9dee6]">
                {matter.tasks.map((t) => (
                  <li key={t.id} className="py-2">
                    <div className="font-semibold">{t.title}</div>
                    <div className="text-[13px] text-[#5b6577]">
                      {t.dueAt ? `Due ${fmtDateLong(t.dueAt)} · ` : ""}{t.priority} priority{t.recurringRule ? ` · Repeats ${t.recurringRule}` : ""}
                    </div>
                  </li>
                ))}
              </ul>
              <div className="mt-3"><Link href={`/app/tasks?matterId=${matter.id}`}>All tasks →</Link></div>
            </>
          )}
        </Card>

        {/* Scheduled activities (Phase 4d) */}
        <Card>
          <h2>Scheduled activities</h2>
          {scheduledActivities.length === 0 && completedActivities.length === 0 ? (
            <EmptyState title="No activities scheduled" body="Time blocks for this matter — calls, drafting, court appearances — appear here once scheduled on the calendar." action={<Link href={`/app/calendar?matterId=${matter.id}`}><Button>Open calendar</Button></Link>} />
          ) : (
            <>
              <ul className="divide-y divide-[#d9dee6]">
                {scheduledActivities.map((a) => {
                  const meta = CATEGORY_META[(a.category as keyof typeof CATEGORY_META) ?? "other"] ?? CATEGORY_META.other;
                  const loggedHours = loggedHoursByActivity.get(a.id) ?? 0;
                  return (
                    <li key={a.id} className="flex items-start justify-between gap-2 py-2">
                      <div>
                        <div className="font-semibold">
                          {a.title}
                          {loggedHours > 0 && <span className="ml-2 text-[13px] font-normal text-[#137333]">✓ Logged {formatLoggedHours(loggedHours)} h</span>}
                        </div>
                        <div className="text-[13px] text-[#5b6577]">
                          {a.allDay
                            ? `All day · ${fmtDateLong(utcToWallDate(a.startsAt, orgTimezone))}`
                            : `${fmtDateTimeInZone(a.startsAt, orgTimezone)} · ${formatDuration(a.startsAt, a.endsAt)}`}
                          {` · ${meta.label}`}
                          {a.assignee?.name ? ` · ${a.assignee.name}` : ""}
                          {a.recurrenceRule ? " · Repeats" : ""}
                        </div>
                      </div>
                      {canWriteCalendar && <MatterActivityActions activityId={a.id} title={a.title} status={a.status} />}
                    </li>
                  );
                })}
              </ul>
              {completedActivities.length > 0 && (
                <div className="mt-4">
                  <div className="text-[13px] font-semibold text-[#5b6577]">Completed — reopen or delete</div>
                  <ul className="divide-y divide-[#d9dee6]">
                    {completedActivities.map((a) => {
                      const meta = CATEGORY_META[(a.category as keyof typeof CATEGORY_META) ?? "other"] ?? CATEGORY_META.other;
                      const loggedHours = loggedHoursByActivity.get(a.id) ?? 0;
                      return (
                        <li key={a.id} className="flex items-start justify-between gap-2 py-2">
                          <div>
                            <div className="font-semibold">
                              {a.title}
                              {loggedHours > 0 && <span className="ml-2 text-[13px] font-normal text-[#137333]">✓ Logged {formatLoggedHours(loggedHours)} h</span>}
                            </div>
                            <div className="text-[13px] text-[#5b6577]">
                              {a.allDay
                                ? `All day · ${fmtDateLong(utcToWallDate(a.startsAt, orgTimezone))}`
                                : `${fmtDateTimeInZone(a.startsAt, orgTimezone)} · ${formatDuration(a.startsAt, a.endsAt)}`}
                              {` · ${meta.label}`}
                              {a.assignee?.name ? ` · ${a.assignee.name}` : ""}
                            </div>
                          </div>
                          {canWriteCalendar && <MatterActivityActions activityId={a.id} title={a.title} status={a.status} />}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
              <div className="mt-3"><Link href={`/app/calendar?matterId=${matter.id}`}>Open calendar for this matter →</Link></div>
            </>
          )}
        </Card>

        {/* Client portal */}
        <Card>
          <h2>Client portal</h2>
          <p className="mt-2 text-[15px] text-[#5b6577]">
            The client sees this case in their portal — shared documents, messages, requests and updates only.
          </p>
          <div className="mt-3 flex flex-wrap gap-4 text-[15px]">
            <Link href={`/app/messages/${matter.id}`}>Messages with the client →</Link>
            <Link href="/app/intake">Intake queue →</Link>
            <Link href={`/app/my-tasks`}>Requests on this case →</Link>
          </div>
        </Card>

        {/* Documents */}
        <Card>
          <h2>Documents</h2>
          {matter.documents.length === 0 ? (
            <EmptyState title="No documents yet" body="Upload the first document for this matter — versions are kept, and internal notes are never client-visible." action={<Link href={`/app/documents/new?matterId=${matter.id}`}><Button>Upload a document</Button></Link>} />
          ) : (
            <>
              <ul className="divide-y divide-[#d9dee6]">
                {matter.documents.map((d) => (
                  <li key={d.id} className="py-2">
                    <Link href={`/app/documents/${d.id}`} className="font-semibold">{d.name}</Link>
                    <div className="text-[13px] text-[#5b6577]">
                      {d.folder}{d.classification ? ` · ${d.classification}` : ""}{d.clientVisible ? " · Shared with client" : " · Internal only"}
                    </div>
                  </li>
                ))}
              </ul>
              <div className="mt-3"><Link href={`/app/documents?matterId=${matter.id}`}>All documents →</Link></div>
            </>
          )}
        </Card>

        {/* Time */}
        <Card>
          <h2>Recent time</h2>
          {matter.timeEntries.length === 0 ? (
            <EmptyState title="No time logged yet" body="Log time against this matter — billable work starts as unbilled until an invoice is generated." action={<Link href={`/app/time-billing/new?matterId=${matter.id}`}><Button>Log time</Button></Link>} />
          ) : (
            <>
              <ul className="divide-y divide-[#d9dee6]">
                {matter.timeEntries.map((e) => (
                  <li key={e.id} className="py-2">
                    <div className="font-semibold">{e.description}</div>
                    <div className="text-[13px] text-[#5b6577]">
                      {fmtDateLong(e.date)} · {Number(e.hours)} h · {e.activity} · {e.user?.name ?? "—"} · {e.billableStatus} · {e.billing}
                    </div>
                  </li>
                ))}
              </ul>
              <div className="mt-3"><Link href={`/app/time-billing?matterId=${matter.id}`}>Time & billing →</Link></div>
            </>
          )}
        </Card>
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        {/* Participants */}
        <Card>
          <h2>People on this matter</h2>
          <ul className="mb-4 divide-y divide-[#d9dee6]">
            {matter.participants.map((p) => (
              <li key={p.id} className="flex items-start justify-between gap-2 py-2">
                <div>
                  <div className="font-semibold">{p.user?.name ?? "External participant"}</div>
                  <div className="text-[13px] text-[#5b6577]">{p.role}</div>
                </div>
                {canWrite && p.userId !== matter.responsibleLawyerId && (
                  <ActionForm action={removeParticipantAction} submitLabel="Remove">
                    <input type="hidden" name="participantId" value={p.id} />
                  </ActionForm>
                )}
              </li>
            ))}
          </ul>
          {canWrite && (
            <details>
              <summary className="cursor-pointer text-[15px] font-semibold text-[#1d4ed8]">+ Add a participant</summary>
              <div className="mt-3">
                <ActionForm action={addParticipantAction} submitLabel="Add participant">
                  <input type="hidden" name="matterId" value={matter.id} />
                  <Field label="Who" htmlFor="participant-kind">
                    <select name="kind" id="participant-kind" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                      <option value="user">Firm user</option>
                      <option value="contact">External contact</option>
                    </select>
                  </Field>
                  <Field label="Firm user" htmlFor="participant-user">
                    <select name="userId" id="participant-user" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                      {firmUsers.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                    </select>
                  </Field>
                  <Field label="External contact" htmlFor="participant-contact">
                    <select name="contactId" id="participant-contact" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                      {clientContacts.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.role ?? "contact"})</option>)}
                    </select>
                  </Field>
                  <Field label="Role" htmlFor="participant-role">
                    <input name="role" id="participant-role" defaultValue="assigned staff" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]" />
                  </Field>
                  <p className="mb-3 text-[13px] text-[#5b6577]">
                    New participants see nothing until granted: tick what they may do.
                  </p>
                  <div className="mb-4 flex flex-wrap gap-3 text-[15px]">
                    {["documents.read", "documents.write", "tasks.write", "financials.read", "docket.write"].map((p) => (
                      <label key={p} className="flex items-center gap-1.5">
                        <input type="checkbox" name="permissions" value={p} /> {p}
                      </label>
                    ))}
                  </div>
                </ActionForm>
              </div>
            </details>
          )}
        </Card>

        {/* Notes & activity */}
        <Card>
          <h2>Notes & activity</h2>
          <p className="mb-3 text-[13px] text-[#5b6577]">
            Added on {fmtDateLong(createEvent?.at ?? matter.createdAt, orgTimezone)}
            {createEvent?.actor?.name ? ` by ${createEvent.actor.name}` : ""}
          </p>
          {matter.communications.length === 0 && activity.length === 0 ? (
            <p className="text-[15px] text-[#5b6577]">Nothing recorded yet — notes and matter events appear here.</p>
          ) : (
            <ul className="mb-4 divide-y divide-[#d9dee6]">
              {matter.communications.map((n) => (
                <li key={n.id} className="py-2">
                  <div className="text-[15px]">{n.body}</div>
                  <div className="text-[13px] text-[#5b6577]">
                    {n.author?.name ?? "—"} · {fmtDateLong(n.createdAt, orgTimezone)} · {n.audience === "internal" ? "Internal note — never client-visible" : "Client note"} · {n.status}
                  </div>
                </li>
              ))}
              {activity.map((a) => (
                <li key={a.id} className="py-2 text-[13px] text-[#5b6577]">
                  {a.action} — {a.actor?.name ?? "System"} · {fmtDateLong(a.at, orgTimezone)}
                </li>
              ))}
            </ul>
          )}
          {canWrite && (
            <details>
              <summary className="cursor-pointer text-[15px] font-semibold text-[#1d4ed8]">+ Add a note</summary>
              <div className="mt-3">
                <ActionForm action={addNoteAction} submitLabel="Add note">
                  <input type="hidden" name="matterId" value={matter.id} />
                  <Field label="Note" htmlFor="note-body">
                    <Textarea id="note-body" name="body" rows={3} required placeholder="Internal note — never shown to the client." />
                    <FormFieldError name="body" />
                  </Field>
                  <Field label="Audience" htmlFor="note-audience">
                    <select name="audience" id="note-audience" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                      <option value="internal">Internal only</option>
                      {isLawyer && <option value="client">Share with client</option>}
                    </select>
                  </Field>
                </ActionForm>
              </div>
            </details>
          )}
        </Card>
      </div>

      {/* Related matters + closure */}
      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <Card>
          <h2>Related matters</h2>
          {related.length === 0 ? (
            <p className="text-[15px] text-[#5b6577]">No other matters for {matter.client.name}.</p>
          ) : (
            <ul className="divide-y divide-[#d9dee6]">
              {related.map((m) => (
                <li key={m.id} className="py-2">
                  <Link href={`/app/matters/${m.id}`} className="font-semibold">{m.title}</Link>
                  <div className="text-[13px] text-[#5b6577]"><span className="font-mono">{m.reference}</span> · {m.status}</div>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card>
          <h2>Closure</h2>
          {matter.status === "conflict_quarantine" ? (
            <>
              <p className="text-[15px]">This restored/imported matter is in conflict quarantine: no lawyer-cleared conflict case exists for this client in this firm yet, so it cannot open, be edited or be closed to bypass the gate. Run the conflict check in Conflicts and have a lawyer record the clearance decision, then release it here. The system never clears an intake by itself.</p>
              {canWrite && (
                <div className="mt-3">
                  <ActionForm action={reopenMatterAction} submitLabel="Release quarantine (lawyer-cleared only)">
                    <input type="hidden" name="matterId" value={matter.id} />
                  </ActionForm>
                </div>
              )}
            </>
          ) : matter.status === "closed" ? (
            <>
              <p className="text-[15px]">Closed {fmtDateLong(matter.closedAt, orgTimezone)}. The matter stays readable; reopening is recorded in the audit log.</p>
              {canWrite && (
                <div className="mt-3">
                  <ActionForm action={reopenMatterAction} submitLabel="Reopen matter">
                    <input type="hidden" name="matterId" value={matter.id} />
                  </ActionForm>
                </div>
              )}
            </>
          ) : (
            <>
              <p className="text-[15px]">This matter is {matter.status}. Closing it is an audited event — deadlines, documents and time stay on the record.</p>
              {canWrite && (
                <div className="mt-3">
                  <ActionForm action={closeMatterAction} submitLabel="Close matter">
                    <input type="hidden" name="matterId" value={matter.id} />
                  </ActionForm>
                </div>
              )}
            </>
          )}
        </Card>
      </div>
        </div>

        {/* Right-side details rail. */}
        <aside>
          <Card>
            <h2>Details</h2>
            <div className="mb-4 flex items-center gap-3">
              <Avatar
                name={matter.responsibleLawyer?.name ?? "Unassigned"}
                email={matter.responsibleLawyer?.email}
                size={48}
              />
              <div className="min-w-0">
                <div className="truncate font-semibold">{matter.responsibleLawyer?.name ?? "Not assigned"}</div>
                <div className="text-[13px] text-[#5b6577]">Responsible lawyer</div>
              </div>
            </div>
            <dl className="space-y-2 text-[15px]">
              <div className="flex justify-between gap-2">
                <dt className="text-[#5b6577]">Open</dt>
                <dd className="text-right font-medium">{openDuration(matter.openedAt, matter.closedAt, matter.status)}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-[#5b6577]">Modified</dt>
                <dd className="text-right font-medium">{fmtDateLong(matter.updatedAt, orgTimezone)}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-[#5b6577]">Reference</dt>
                <dd className="text-right font-mono text-[13px]">{matter.reference}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-[#5b6577]">Client</dt>
                <dd className="text-right font-medium"><Link href={`/app/clients/${matter.client.id}`}>{matter.client.name}</Link></dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-[#5b6577]">Area</dt>
                <dd className="text-right font-medium">{matter.classification ?? "—"}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-[#5b6577]">Court</dt>
                <dd className="text-right font-medium">{matter.court ?? "—"}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-[#5b6577]">File number</dt>
                <dd className="text-right font-medium">{matter.fileNumber ?? "—"}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-[#5b6577]">Fee arrangement</dt>
                <dd className="text-right font-medium">{matter.feeArrangement}</dd>
              </div>
            </dl>
          </Card>
        </aside>
      </div>

      <div className="mt-6">
        <Callout>
          <strong>Deadline rules are DEMO — not lawyer-verified.</strong> Every calculated deadline on this matter
          shows its rule, version and counting steps on the docket page (“Why this date?”).
        </Callout>
      </div>
    </div>
  );
}
