// SecurCase Phase 4d — Calendar: interactive time grid over the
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
import { listActivities, activityWallSpan } from "@/lib/services/calendar";
import { listLoggedEntriesForActivities } from "@/lib/services/billing";
import { formatCalendarTitle, formatDayTitle, weekRangeFor, workWeekRangeFor } from "@/lib/calendar-title";
import { anchorAllDayRangeToZone, wallDateStartToUtc } from "@/lib/timezone";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { PageHeader } from "@/components/ui/primitives";
import CalendarClient, { type CalendarEventInput } from "./CalendarClient";
import { CalendarConnect } from "@/components/calendar-connect/CalendarConnect";
import { isCalendarConnectEnabled } from "@/lib/calendar-connect/flag";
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
  // Log time is governed by time.write, NOT by docket.write (spec
  // §3.12): a Legal Assistant can log time from an activity even
  // though they cannot create the activity itself.
  const canLogTime = hasPermission(ctx.user.roles, "time", "write");

  // Range for the view, as wall dates in the org zone. The month grid
  // shows 42 cells (6 weeks from the Monday before the 1st), so the
  // query range covers the whole grid, not just the month. The WEEK
  // grid starts on Sunday (react-big-calendar + en-CA locale), so the
  // week range is Sunday–Sunday+7 (decision D-H2) — the old
  // Monday-based range missed events on the leading Sunday.
  let rangeStartStr: string;
  let rangeEndStr: string;
  if (view === "day") {
    rangeStartStr = anchor;
    rangeEndStr = addDays(anchor, 1);
  } else if (view === "work_week") {
    const { start, end } = workWeekRangeFor(anchor);
    rangeStartStr = start;
    rangeEndStr = addDays(end, 1);
  } else if (view === "week") {
    const { start } = weekRangeFor(anchor);
    rangeStartStr = start;
    rangeEndStr = addDays(start, 7);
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
        // feeArrangement + hourlyRate feed the log-time dialog's rate
        // section (fixed-fee/contingency matters show "Non-billable by
        // arrangement — $0" instead of rate options).
        select: { id: true, reference: true, title: true, feeArrangement: true, hourlyRate: true },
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

  // Linked time for the activities in view — one batch query, never a
  // fetch per event (spec §6). Each occurrence gets only the entries
  // whose date falls inside that occurrence's wall span.
  const loggedEntries = await listLoggedEntriesForActivities(
    db,
    actor,
    [...new Set(activities.map((a) => a.id))],
  );
  const loggedFor = (baseId: string, start: Date, end: Date, allDay: boolean) => {
    const span = activityWallSpan({ startsAt: start, endsAt: end, allDay }, timezone);
    return loggedEntries.filter(
      (e) => e.calendarActivityId === baseId && e.date >= span.start && e.date <= span.end,
    );
  };

  // SecurCase Connect: imported external appointments for THIS user
  // (own connections only — never another user's, never cross-tenant).
  // Private/confidential imports render as busy blocks when configured.
  // Fail-soft: before the Connect migration is applied on a database,
  // the calendar must keep working exactly as before.
  const connectEnabled = isCalendarConnectEnabled(); // true|1|yes|on, same as core (QA D-16)
  let importedEvents: CalendarEventInput[] = [];
  let syncBridgeStatus = { connectedProviders: [] as string[], lastSyncedAt: null as string | null, hasError: false };
  if (connectEnabled) {
    try {
      const conns = await db.calendarConnection.findMany({
        where: { organizationId: ctx.user.organizationId, userId: ctx.user.id, status: { in: ["connected", "error", "revoked"] } },
        select: { provider: true, status: true, lastSyncedAt: true, health: true },
      });
      const label: Record<string, string> = { microsoft: "Outlook", google: "Google", zoom: "Zoom", caldav: "CalDAV", ics: "ICS" };
      syncBridgeStatus = {
        connectedProviders: [...new Set(conns.filter((c) => c.status === "connected").map((c) => label[c.provider] ?? c.provider))],
        lastSyncedAt: conns.reduce<string | null>((acc, c) => (c.lastSyncedAt && (!acc || c.lastSyncedAt.toISOString() > acc) ? c.lastSyncedAt.toISOString() : acc), null),
        hasError: conns.some((c) => c.status !== "connected" || c.health === "failing"),
      };
    } catch { /* pre-migration: toolbar shows not connected */ }
  }
  if (connectEnabled) {
    try {
      const mappings = await db.connectEventMapping.findMany({
        where: {
          organizationId: ctx.user.organizationId,
          connection: { userId: ctx.user.id, status: "connected" },
          // Widened by 2 days: all-day imports are stored as UTC-midnight
          // dates, so a holiday on the range's first/last wall date can
          // sit outside the org-zone instant range. The anchored-overlap
          // filter below trims precisely.
          startsAt: { lt: new Date(rangeEnd.getTime() + 2 * 864e5) },
          endsAt: { gt: new Date(rangeStart.getTime() - 2 * 864e5) },
          status: { not: "cancelled" },
          ...(matterFilter ? { matterId: matterFilter } : {}),
        },
        include: { connection: { select: { provider: true, busyOnlyPrivate: true, syncMode: true } }, matter: { select: { reference: true, title: true } } },
        orderBy: { startsAt: "asc" },
        take: 500,
      });
      // Ethical-wall recheck (QA D-9): matter reference/title render
      // only while the user can still see that matter.
      const mappingMatterIds = [...new Set(mappings.map((m) => m.matterId).filter(Boolean))] as string[];
      const visibleMappingMatterIds = mappingMatterIds.length
        ? new Set((await db.matter.findMany({
            where: { id: { in: mappingMatterIds }, ...visibleMattersWhere(actor) }, select: { id: true },
          })).map((m) => m.id))
        : new Set<string>();
      const providerLabel: Record<string, string> = { microsoft: "Outlook", google: "Google Calendar", zoom: "Zoom", caldav: "CalDAV", ics: "ICS calendar feed" };
      importedEvents = mappings
        // Internal-origin mappings are our own exports — the activity
        // itself already renders; showing the mapping would duplicate it.
        .filter((m) => m.connection.syncMode !== "export_only" && m.origin !== "internal")
        .map((m): CalendarEventInput => {
          const busyBlock = m.connection.syncMode === "availability_only" || (m.connection.busyOnlyPrivate && m.visibility !== "default");
          const matterVisible = !busyBlock && m.matterId ? visibleMappingMatterIds.has(m.matterId) : false;
          // All-day imports are date-only, stored as UTC midnight —
          // anchor to org-zone midnight or Toronto renders Christmas
          // Day on Dec 24 (UAT defect 1). Timed imports are instants
          // and pass through untouched.
          const anchored = m.allDay ? anchorAllDayRangeToZone(m.startsAt, m.endsAt, timezone) : null;
          return {
            id: `connect-${m.id}`,
            baseId: m.id,
            title: busyBlock ? "Busy" : m.title,
            start: (anchored?.start ?? m.startsAt).toISOString(),
            end: (anchored?.end ?? m.endsAt).toISOString(),
            allDay: m.allDay,
            category: "meeting",
            status: "scheduled",
            matterId: matterVisible ? m.matterId : null,
            matterReference: matterVisible ? (m.matter?.reference ?? null) : null,
            matterTitle: matterVisible ? (m.matter?.title ?? null) : null,
            assigneeId: ctx.user.id,
            assigneeName: null,
            description: busyBlock ? null : `Imported from ${m.connection.provider}${m.meetingUrl ? ` · ${m.meetingUrl}` : ""}`,
            recurrenceRule: busyBlock ? null : m.recurrenceRule,
            readOnly: true,
            isImported: true,
            sourceLabel: providerLabel[m.connection.provider] ?? m.connection.provider,
          };
        })
        // Precise overlap after anchoring (query window was widened).
        .filter((e) => new Date(e.start) < rangeEnd && new Date(e.end) > rangeStart);
    } catch {
      importedEvents = [];
    }
  }

  const events: CalendarEventInput[] = [
    ...importedEvents,
    ...activities.map((a): CalendarEventInput => {
      const logged = loggedFor(a.id, a.startsAt, a.endsAt, a.allDay);
      return {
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
        loggedEntries: logged,
        loggedHours: Math.round(logged.reduce((s, e) => s + e.hours, 0) * 100) / 100,
      };
    }),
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

  // Header title (spec §2): computed HERE, server-side, from the
  // anchor wall date in the org zone, and passed to the client as a
  // plain string — the client never recomputes it (decision D-H4).
  // The mobile agenda uses the day title for the same anchor.
  const dateTitle = formatCalendarTitle(view, anchor, timezone);
  const dayTitle = formatDayTitle(anchor, timezone);

  return (
    <div>
      <PageHeader
        title="Calendar"
        subtitle={
          <>
            {connectEnabled && <span className="block text-[15px] text-[#5b6577]">Your schedule, all in one place.</span>}
            <span className="block text-[17px] font-semibold text-[#1a2233]">{dateTitle}</span>
            {activities.length} scheduled {activities.length === 1 ? "activity" : "activities"} ·{" "}
            {entries.length} {entries.length === 1 ? "deadline" : "deadlines"} · {courtEvents.length} court{" "}
            {courtEvents.length === 1 ? "event" : "events"}
            {connectEnabled && (
              <>
                {" "}· {importedEvents.length} imported {importedEvents.length === 1 ? "event" : "events"}
              </>
            )}
          </>
        }
      />
      {connectEnabled && (
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <CalendarConnect status={syncBridgeStatus} />
        </div>
      )}
      <CalendarClient
        events={events}
        matters={matters}
        users={users}
        canWrite={canWrite}
        canLogTime={canLogTime}
        dayTitle={dayTitle}
        timezone={timezone}
        view={view}
        anchor={anchor}
        matterFilter={matterFilter}
      />
    </div>
  );
}
