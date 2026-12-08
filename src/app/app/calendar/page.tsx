// OneDocket Phase 4d — Calendar: interactive time grid over the
// firm's scheduled activities (CalendarActivity) plus its deadlines
// (DocketEntry, amber — draggable under Gate G3 with a preview + lawyer
// re-confirmation) and court events. Day / Work week /
// Week / Month views; click-to-schedule, drag-to-move and resize live
// in the client component; the server owns the range query, matter
// scoping (visibleMattersWhere — an unassigned lawyer sees only their
// matters' activities) and the deadline applicability filter.
//
// Deadline events are rendered as all-day blocks anchored in the ORG
// zone: DocketEntry.dueAt is date-only, so the wall date is converted
// to a UTC instant at midnight America/Toronto — sending the raw
// stored midnight-UTC instant would render the deadline a day early
// in a Toronto browser. Activities and court events are stored
// instants and pass through as ISO.
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { guardPage, visibleMattersWhere } from "@/lib/access";
import { isApplicableDocketEntry } from "@/lib/services/docket";
import { listActivities } from "@/lib/services/calendar";
import { wallDateStartToUtc } from "@/lib/timezone";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import CalendarClient, { type CalendarEventInput } from "./CalendarClient";
import type { View } from "react-big-calendar";

export const dynamic = "force-dynamic";

const VIEWS: View[] = ["day", "work_week", "week", "month"];

function parseDateParam(s: string | undefined): string {
  if (s && /^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return new Date().toISOString().slice(0, 10);
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function weekday(dateStr: string): number {
  return new Date(`${dateStr}T12:00:00Z`).getUTCDay(); // 0 Sun … 6 Sat
}

export default async function CalendarPage({
  searchParams,
}: {
  searchParams: Promise<{ view?: string; date?: string; matterId?: string }>;
}) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const sp = await searchParams;
  const view: View = VIEWS.includes(sp.view as View) ? (sp.view as View) : "week";
  const anchor = parseDateParam(sp.date);
  const matterFilter = sp.matterId ?? "";
  const db = getDb();
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const org = await db.organization.findUnique({ where: { id: ctx.user.organizationId }, select: { timezone: true } });
  const timezone = org?.timezone ?? "America/Toronto";
  const canWrite = hasPermission(ctx.user.roles, "docket", "write");

  // Range for the view, as wall dates in the org zone. The month grid
  // shows 42 cells (6 weeks from the Monday before the 1st), so the
  // query range covers the whole grid, not just the month.
  let rangeStartStr: string;
  let rangeEndStr: string;
  if (view === "day") {
    rangeStartStr = anchor;
    rangeEndStr = addDays(anchor, 1);
  } else if (view === "work_week") {
    const monday = addDays(anchor, -((weekday(anchor) + 6) % 7));
    rangeStartStr = monday;
    rangeEndStr = addDays(monday, 5);
  } else if (view === "week") {
    const monday = addDays(anchor, -((weekday(anchor) + 6) % 7));
    rangeStartStr = monday;
    rangeEndStr = addDays(monday, 7);
  } else {
    const first = `${anchor.slice(0, 7)}-01`;
    const gridStart = addDays(first, -((weekday(first) + 6) % 7));
    rangeStartStr = gridStart;
    rangeEndStr = addDays(gridStart, 42);
  }
  const rangeStart = wallDateStartToUtc(rangeStartStr, timezone);
  const rangeEnd = wallDateStartToUtc(rangeEndStr, timezone);

  const [activities, allEntries, courtEvents, matters, users] = await guardPage(() =>
    Promise.all([
      listActivities(db, actor, { start: rangeStart, end: rangeEnd }, { matterId: matterFilter || undefined }),
      db.docketEntry.findMany({
        where: {
          matter: visibleMattersWhere(actor),
          ...(matterFilter ? { matterId: matterFilter } : {}),
          dueAt: { gte: rangeStart, lt: rangeEnd },
          status: { not: "completed" },
        },
        include: {
          matter: { select: { id: true, reference: true, title: true, classification: true } },
          rule: { select: { firmRule: true } },
        },
        orderBy: { dueAt: "asc" },
      }),
      db.courtEvent.findMany({
        where: {
          matter: visibleMattersWhere(actor),
          ...(matterFilter ? { matterId: matterFilter } : {}),
          startsAt: { gte: rangeStart, lt: rangeEnd },
        },
        include: { matter: { select: { id: true, reference: true, title: true } } },
        orderBy: { startsAt: "asc" },
      }),
      db.matter.findMany({
        where: visibleMattersWhere(actor),
        select: { id: true, reference: true, title: true },
        orderBy: { reference: "asc" },
      }),
      db.user.findMany({
        where: { organizationId: ctx.user.organizationId, status: "active" },
        select: { id: true, name: true },
        orderBy: { name: "asc" },
      }),
    ]),
  );

  // Read-time applicability filter (Dec 7 follow-up round 2): stale
  // civil-procedure + limitation rows for non-litigation matters stay
  // hidden here, exactly as on the matter-detail and docket-list pages.
  const entries = allEntries.filter((e) => isApplicableDocketEntry(e, e.matter.classification));

  const events: CalendarEventInput[] = [
    ...activities.map((a): CalendarEventInput => ({
      id: a.occurrenceId,
      baseId: a.id,
      title: a.title,
      start: a.startsAt.toISOString(),
      end: a.endsAt.toISOString(),
      allDay: a.allDay,
      category: a.category,
      status: a.status,
      matterId: a.matterId,
      matterReference: a.matterReference,
      matterTitle: a.matterTitle,
      assigneeId: a.assigneeId,
      assigneeName: a.assigneeName,
      description: a.description,
      recurrenceRule: a.recurrenceRule,
    })),
    // Deadlines: all-day, read-only, amber. The due date is a wall
    // date in the org zone — anchor it at org-zone midnight.
    ...entries.map((e): CalendarEventInput => {
      const dueStr = e.dueAt.toISOString().slice(0, 10);
      return {
        id: `deadline-${e.id}`,
        baseId: e.id,
        title: e.title,
        start: wallDateStartToUtc(dueStr, timezone).toISOString(),
        end: wallDateStartToUtc(addDays(dueStr, 1), timezone).toISOString(),
        allDay: true,
        category: "filing",
        status: e.status,
        matterId: e.matterId,
        matterReference: e.matter.reference,
        matterTitle: e.matter.title,
        assigneeId: null,
        assigneeName: null,
        description: null,
        recurrenceRule: null,
        isDeadline: true,
        docketId: e.id,
      };
    }),
    // Court events: timed blocks, read-only (they are created from the
    // docket flow, not dragged here).
    ...courtEvents.map((ev): CalendarEventInput => ({
      id: `court-${ev.id}`,
      baseId: ev.id,
      title: ev.title ?? ev.eventType,
      start: ev.startsAt.toISOString(),
      end: (ev.endsAt ?? new Date(ev.startsAt.getTime() + 60 * 60 * 1000)).toISOString(),
      allDay: false,
      category: "court",
      status: "scheduled",
      matterId: ev.matterId,
      matterReference: ev.matter.reference,
      matterTitle: ev.matter.title,
      assigneeId: null,
      assigneeName: null,
      description: ev.location,
      recurrenceRule: null,
      isDeadline: false,
      readOnly: true,
    })),
  ];

  const title =
    view === "day"
      ? anchor
      : view === "month"
        ? anchor.slice(0, 7)
        : `${rangeStartStr} – ${addDays(rangeEndStr, -1)}`;

  return (
    <div>
      <div className="mb-4">
        <h1>Calendar</h1>
        <p className="text-[#5b6577]">
          {title} · {activities.length} scheduled {activities.length === 1 ? "activity" : "activities"} ·{" "}
          {entries.length} {entries.length === 1 ? "deadline" : "deadlines"} · {courtEvents.length} court{" "}
          {courtEvents.length === 1 ? "event" : "events"}
        </p>
      </div>
      <CalendarClient
        events={events}
        matters={matters}
        users={users}
        canWrite={canWrite}
        timezone={timezone}
        view={view}
        anchor={anchor}
        matterFilter={matterFilter}
      />
    </div>
  );
}
