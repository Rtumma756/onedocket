// SecurCase Phase 4d — Advanced Docketing Calendar (client).
// react-big-calendar (MIT) time grid: Day / Work week / Week / Month,
// click-to-schedule + drag-to-select, drag-to-move + resize (desktop
// only), category-coloured blocks, deadlines in amber — draggable under
// Gate G3 (preview first, confirmed deadlines need a lawyer to confirm
// them again; completed deadlines cannot be moved).
// Below 600px the time grid is hidden and an agenda list takes over
// (tap-to-schedule, no drag — touch drag is poor and the grid is
// unusable at 390px). Times render in the ORG zone (America/Toronto)
// on both the server and the browser — the org-zone localizer
// (src/lib/calendar-localizer.ts) makes the UTC server place events
// exactly where the Toronto browser does (BUG-1 / BUG-1R); the server
// stores UTC instants and interprets every submitted wall time in the
// org zone, never the browser's.
//
// The scheduling panel calls the server actions directly (not through
// ActionForm): it needs the returned ActionState — including conflict
// warnings — to show them and offer "Save anyway".
"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Calendar, type View } from "react-big-calendar";
import withDragAndDrop, { type EventInteractionArgs } from "react-big-calendar/lib/addons/dragAndDrop";
import { DndProvider } from "react-dnd";
import { HTML5Backend } from "react-dnd-html5-backend";
import { Button, Callout, Field, Input, Pill, Textarea } from "@/components/ui/primitives";
import { CATEGORY_META, formatDuration, type ActivityCategory } from "@/lib/services/calendar";
import { CATEGORIES } from "@/lib/engines/finance";
import { CALENDAR_CATEGORY_TO_ACTIVITY, addCalendarMonth } from "@/lib/calendar-title";
import { utcToWallDate, utcToWallTime, fmtTimeInZone, fmtTimeRangeInZone, fmtGutterInZone, wallDateStartToUtc } from "@/lib/timezone";
import { createOrgZoneLocalizer } from "@/lib/calendar-localizer";
import type { ActionState } from "@/lib/action-helpers";
// NOTE: action-helpers is imported as a TYPE only. A runtime import
// would bundle src/lib/session.ts (next/headers) into this client
// component and break the build — the initial action state below is
// an inline literal, not the module's INITIAL_STATE, for that reason.
const INITIAL_ACTION_STATE: ActionState = { ok: false };
import {
  applyDeadlineDragAction, cancelActivityAction, completeActivityAction, createActivityAction, deleteActivityAction,
  duplicateActivityAction, moveActivityAction, previewDeadlineDragAction, reopenActivityAction,
  updateActivityAction, type DeadlineDragPreviewState,
} from "./actions";
import {
  deleteTimeEntryAction, logTimeFromActivityAction, unlinkTimeEntryAction, updateTimeEntryAction,
  type LogTimeActionState,
} from "../time-billing/actions";
import "react-big-calendar/lib/css/react-big-calendar.css";
import "react-big-calendar/lib/addons/dragAndDrop/styles.css";
import "./calendar.css";

const DnDCalendar = withDragAndDrop<CalEvent, object>(Calendar);

export interface CalendarEventInput {
  id: string; // occurrence id (base id for a plain activity, base@date for a recurrence)
  baseId: string;
  title: string;
  start: string; // ISO instant
  end: string; // ISO instant
  allDay: boolean;
  category: string;
  status: string;
  matterId: string | null;
  matterReference: string | null;
  matterTitle: string | null;
  assigneeId: string | null;
  assigneeName: string | null;
  description: string | null;
  recurrenceRule: string | null;
  isDeadline?: boolean;
  docketId?: string;
  /** Read-only block (deadline, court event): shown on the grid, never
   *  draggable, never editable here — it belongs to another flow. */
  readOnly?: boolean;
  /** Imported from a connected external calendar (SyncBridge): read-only
   *  here, edited in the source calendar — not a court event. */
  isImported?: boolean;
  /** Human source of an imported event ("ICS calendar feed") — the
   *  block label, never a firm category like "Client meeting". */
  sourceLabel?: string;
  /** Time logged against this activity (this occurrence's wall span) —
   *  read-only display data from the server page's batch query. */
  loggedEntries?: LoggedEntryInput[];
  /** Sum of loggedEntries' hours, for the grid block's second line. */
  loggedHours?: number;
}

/** One linked time entry, as the server page passes it down (shape
 *  mirrors the service's LoggedEntrySummary — defined here, not
 *  imported from the service, so no server module is bundled into
 *  this client component). */
export interface LoggedEntryInput {
  id: string;
  calendarActivityId: string | null;
  date: string; // YYYY-MM-DD
  hours: number;
  dollars: number;
  activity: string;
  description: string;
  status: string; // draft | reviewed | billed
  billing: string;
  billableStatus: string;
  startMin: number | null;
  endMin: number | null;
  userId: string | null;
  rate: number | null;
}

export interface CalendarMatterOption {
  id: string;
  reference: string;
  title: string;
  /** Fee arrangement + hourly rate feed the log-time dialog's rate
   *  section (fixed-fee/contingency → "Non-billable by arrangement —
   *  $0" instead of rate options). */
  feeArrangement: string | null;
  hourlyRate: number | null;
}

export interface CalendarUserOption {
  id: string;
  name: string;
}

interface CalEvent {
  id: string;
  title: string;
  start: Date;
  end: Date;
  allDay: boolean;
  resource: CalendarEventInput;
}

type PanelState =
  | { mode: "create"; start: Date; end: Date; allDay: boolean }
  | { mode: "edit"; activity: CalendarEventInput }
  | null;

const VIEW_LABELS: { view: View; label: string }[] = [
  { view: "day", label: "Day" },
  { view: "work_week", label: "Work week" },
  { view: "week", label: "Week" },
  { view: "month", label: "Month" },
];

function isoDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function toDateInput(d: Date): string {
  return isoDay(d);
}

function toTimeInput(d: Date): string {
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Hours without trailing zeros: 2, 1.5, 0.25. */
function formatHours(h: number): string {
  return String(Math.round(h * 100) / 100);
}

/** "HH:MM" → minutes since midnight (null when malformed). */
function minutesOfTime(t: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(t);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** Live duration label from two "HH:MM" inputs: "1 h 30 min". */
function durationLabelFor(startTime: string, endTime: string): string {
  const s = minutesOfTime(startTime);
  const e = minutesOfTime(endTime);
  if (s == null || e == null || e <= s) return "—";
  const mins = e - s;
  const h = Math.floor(mins / 60);
  const rest = mins % 60;
  const parts: string[] = [];
  if (h > 0) parts.push(h === 1 ? "1 h" : `${h} h`);
  if (rest > 0 || parts.length === 0) parts.push(`${rest} min`);
  return parts.join(" ");
}

/** Event block: title + time + matter ref + assignee, with the
 *  category label — never colour alone. Times are rendered with an
 *  explicit org zone (fmtTimeInZone): the previous fmtTime used the
 *  runtime's local zone, so the server (UTC) and the browser
 *  (America/Toronto) rendered different text for the same event and
 *  React threw hydration #418 on every event-bearing load (Phase 4d
 *  BUG-1). */
function EventBlock({ event, timezone }: { event: CalEvent; timezone: string }) {
  const r = event.resource;
  if (r.isDeadline) {
    return (
      <div className="px-1 py-0.5 text-[12px] leading-tight">
        <div className="truncate font-semibold">Deadline: {event.title}</div>
        <div className="truncate">{r.matterReference ?? ""}</div>
      </div>
    );
  }
  const meta = CATEGORY_META[(r.category as ActivityCategory) ?? "other"] ?? CATEGORY_META.other;
  // Imported events carry their own title + source — never the firm
  // category they were mapped to for colour ("Client meeting" on a
  // public holiday, UAT defect 2). All-day blocks render compact
  // (title + one label line): the three-line block overflowed the
  // all-day row / month row and clipped (UAT defect 4).
  const kindLabel = r.isImported ? `Imported${r.sourceLabel ? ` · ${r.sourceLabel}` : ""}` : meta.label;
  if (event.allDay) {
    return (
      <div className="px-1 py-0.5 text-[12px] leading-tight">
        <div className="truncate font-semibold">{event.title}</div>
        <div className="truncate">
          All day · {kindLabel}
          {r.matterReference ? ` · ${r.matterReference}` : ""}
        </div>
      </div>
    );
  }
  return (
    <div className="px-1 py-0.5 text-[12px] leading-tight">
      <div className="truncate font-semibold">{event.title}</div>
      <div className="truncate">
        {`${fmtTimeInZone(event.start, timezone)}–${fmtTimeInZone(event.end, timezone)}`}
        {r.matterReference ? ` · ${r.matterReference}` : ""}
      </div>
      <div className="truncate">
        {kindLabel}
        {!r.isImported && r.assigneeName ? ` · ${r.assigneeName}` : ""}
      </div>
      {(r.loggedHours ?? 0) > 0 && (
        <div className="truncate">✓ Logged {formatHours(r.loggedHours as number)} h</div>
      )}
    </div>
  );
}

type LogTimeState =
  | { kind: "activity"; activity: CalendarEventInput }
  | { kind: "slot"; start: Date; end: Date; allDay: boolean }
  | { kind: "edit"; activity: CalendarEventInput; entry: LoggedEntryInput }
  | null;

export default function CalendarClient({
  events: eventInputs,
  matters,
  users,
  canWrite,
  canLogTime,
  dayTitle,
  timezone,
  view,
  anchor,
  matterFilter,
}: {
  events: CalendarEventInput[];
  matters: CalendarMatterOption[];
  users: CalendarUserOption[];
  canWrite: boolean;
  /** time.write — governs Log time, NOT docket.write (spec §3.12). */
  canLogTime: boolean;
  /** Server-computed day title ("Tuesday, December 8, 2026") for the
   *  mobile agenda — the client never recomputes it. */
  dayTitle: string;
  timezone: string;
  view: View;
  anchor: string; // YYYY-MM-DD
  matterFilter: string;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  // Optimistic view (UAT defect 5): the grid + active pill switch on
  // click, not after the server round-trip — the first Month click
  // used to look like a no-op while the page refetched. The server
  // prop re-syncs when fresh data lands; a "Loading…" hint shows
  // while the wider range is in flight.
  const [displayView, setDisplayView] = useState<View>(view);
  useEffect(() => { setDisplayView(view); }, [view]);
  // Prefetch the other views so the switch data is warm on click.
  useEffect(() => {
    for (const { view: v } of VIEW_LABELS) {
      if (v !== view) router.prefetch(`/app/calendar?view=${v}&date=${anchor}${matterFilter ? `&matterId=${matterFilter}` : ""}`);
    }
  }, [router, view, anchor, matterFilter]);
  const [panel, setPanel] = useState<PanelState>(null);
  const [logTime, setLogTime] = useState<LogTimeState>(null);
  const [notice, setNotice] = useState<{ tone: "green" | "amber"; text: string } | null>(null);
  // Deadline drag preview (G3): a drop shows this dialog first — what
  // moves, with the recomputed "Why this date?" evidence — and applies
  // only after the user confirms. Nothing moves on drop alone.
  const [dragPreview, setDragPreview] = useState<NonNullable<DeadlineDragPreviewState["preview"]> | null>(null);
  const [dragBusy, setDragBusy] = useState(false);

  const events = useMemo<CalEvent[]>(
    () =>
      eventInputs.map((e) => ({
        id: e.id,
        title: e.title,
        start: new Date(e.start),
        end: new Date(e.end),
        allDay: e.allDay,
        resource: e,
      })),
    [eventInputs],
  );

  const anchorDate = useMemo(() => new Date(`${anchor}T12:00:00`), [anchor]);

  // BUG-1 (Phase 4d): react-big-calendar builds each event's tooltip
  // (`title="10:00 a.m. – 10:15 a.m.: …"`) from its localizer's
  // eventTimeRangeFormat, which uses date-fns `format` — local getters,
  // so the server (UTC) and the browser (America/Toronto) rendered
  // different text for the same event and React threw hydration #418
  // on every load with events. The `formats` prop is RBC's supported
  // override: the time-range formats render in the org zone, so SSR
  // and the browser produce identical text. (The start/end-only
  // variants render "10:00 a.m." like every other time label in the
  // app; date-fns used "10:00AM" there — same instant, tooltip text
  // only.) BUG-1R extends the override to the time gutter: the
  // org-zone localizer emits slot instants as org-zone instants, so
  // the gutter labels must be formatted in the org zone too — with
  // the localizer's default, the UTC server would label the 09:00
  // slot "2:00 PM" while the browser labels it "9:00 AM".
  const calendarFormats = useMemo(
    () => ({
      eventTimeRangeFormat: ({ start, end }: { start: Date; end: Date }) =>
        fmtTimeRangeInZone(start, end, timezone),
      eventTimeRangeStartFormat: ({ start }: { start: Date }) => `${fmtTimeInZone(start, timezone)} – `,
      eventTimeRangeEndFormat: ({ end }: { end: Date }) => ` – ${fmtTimeInZone(end, timezone)}`,
      selectRangeFormat: ({ start, end }: { start: Date; end: Date }) =>
        fmtTimeRangeInZone(start, end, timezone),
      // BUG-1R: the time gutter labels are built from the slot instants,
      // which the org-zone localizer now emits as org-zone instants
      // (09:00 Toronto = 14:00Z). date-fns `format` with local getters
      // would render those as "2:00 PM" on the UTC server and "9:00 AM"
      // in the browser — so the gutter is formatted in the org zone
      // too, in the same "9:00 AM" shape date-fns `p` renders.
      timeGutterFormat: (date: Date) => fmtGutterInZone(date, timezone),
    }),
    [timezone],
  );

  // EventBlock needs the org zone too; memoised so the component
  // identity stays stable across renders (RBC remounts event cells
  // when the component type changes).
  const calendarComponents = useMemo(
    () => ({ event: (props: { event: CalEvent }) => <EventBlock {...props} timezone={timezone} /> }),
    [timezone],
  );

  // BUG-1R: the grid's day bounds are org-zone instants, not
  // runtime-local wall times. `min`/`max`/`scrollToTime` were built
  // with `new Date(y, m, d, …)` — local getters — so the UTC server
  // built 00:00–23:00 UTC while the browser built 00:00–23:00
  // Toronto, and every slot position (top %) differed by the zone
  // offset. They are now the org zone's midnight / 23:00 / 09:00 on
  // the anchor wall date, the same instants on both sides; the
  // org-zone localizer's `merge` then derives each column's bounds
  // from them. (The `date` prop stays the noon-local anchorDate:
  // noon is safely inside the day in every zone, and navigation
  // below uses its local getters client-side only.)
  const gridBounds = useMemo(() => {
    const min = wallDateStartToUtc(anchor, timezone);
    const max = new Date(min.getTime() + 23 * 3600_000);
    const scrollToTime = new Date(min.getTime() + 9 * 3600_000);
    return { min, max, scrollToTime };
  }, [anchor, timezone]);

  // Day arithmetic in the org zone (BUG-1, second half; BUG-1R: the
  // whole time grid — see src/lib/calendar-localizer.ts): the plain
  // date-fns localizer buckets days in the runtime's local zone, so a
  // UTC server and a Toronto browser assign all-day blocks to
  // different levels and time-grid events to different columns/tops.
  const orgLocalizer = useMemo(() => createOrgZoneLocalizer(timezone), [timezone]);

  const go = (date: Date, v: View, matterId: string) => {
    setDisplayView(v);
    // Context scoping (UAT defect 6): a notice about an event in the
    // old view/date never persists into the new one.
    setNotice(null);
    const params = new URLSearchParams({ view: v, date: isoDay(date) });
    if (matterId) params.set("matterId", matterId);
    startTransition(() => {
      router.push(`/app/calendar?${params.toString()}`, { scroll: false });
    });
  };

  const onSelectSlot = (slot: { start: Date; end: Date; slots: Date[]; action: "select" | "click" | "doubleClick" }) => {
    if (!canWrite) return;
    const { start, end } = slot;
    // A midnight-to-midnight selection (month view, or a dragged
    // all-day range) is an all-day block: the end date the user picked
    // is the day before `end`.
    const allDay = start.getHours() === 0 && start.getMinutes() === 0 && end.getHours() === 0 && end.getMinutes() === 0;
    setPanel({ mode: "create", start, end, allDay });
    setNotice(null);
  };

  const onSelectEvent = (event: CalEvent) => {
    const r = event.resource;
    if (r.isDeadline && r.docketId) {
      router.push(`/app/docket/${r.docketId}`);
      return;
    }
    if (r.readOnly) {
      setNotice({
        tone: "amber",
        text: r.isImported
          ? `“${r.title}” was imported from a connected calendar — edit it in that calendar and it will sync here.${r.description ? ` ${r.description}.` : ""}`
          : `“${r.title}” is a court event — it is created from the docket flow, not edited on the calendar.${r.description ? ` ${r.description}.` : ""}`,
      });
      return;
    }
    setPanel({ mode: "edit", activity: r });
    setNotice(null);
  };

  const onEventDrop = async (args: EventInteractionArgs<CalEvent>) => {
    if (!canWrite) return;
    const r = args.event.resource;
    // Deadline drag (G3): never a free move. A drop only computes the
    // preview — the dialog shows it and the move applies on confirm.
    // A completed deadline is part of the record and cannot be moved.
    if (r.isDeadline && r.docketId) {
      if (r.status === "completed") {
        setNotice({ tone: "amber", text: "A completed deadline cannot be moved — it is part of the matter record." });
        return;
      }
      // The drop target is a wall date in the org zone (the grid is
      // org-zone), not the browser's local date.
      const newDateISO = utcToWallDate(new Date(args.start), timezone);
      const res = await previewDeadlineDragAction(r.docketId, newDateISO);
      if (!res.ok || !res.preview) {
        setNotice({ tone: "amber", text: res.error ?? "That move did not save — nothing was changed." });
        return;
      }
      setDragPreview(res.preview);
      setNotice(null);
      return;
    }
    if (r.readOnly || r.status !== "scheduled") return;
    const res = await moveActivityAction(r.baseId, new Date(args.start).toISOString(), new Date(args.end).toISOString());
    if (!res.ok) {
      setNotice({ tone: "amber", text: res.error ?? "That move did not save — nothing was changed." });
      return;
    }
    if (res.conflicts?.length) {
      setNotice({ tone: "amber", text: `Moved — but ${res.conflicts.map((c) => c.message).join(" ")}` });
    } else if (res.loggedTimeUnmatched) {
      setNotice({ tone: "amber", text: "Moved — logged time no longer matches this block's time; the entry was not moved." });
    } else {
      setNotice({ tone: "green", text: "Moved." });
    }
    router.refresh();
  };

  const confirmDeadlineDrag = async () => {
    if (!dragPreview) return;
    setDragBusy(true);
    const res = await applyDeadlineDragAction(dragPreview.entryId, dragPreview.newDateISO);
    setDragBusy(false);
    setDragPreview(null);
    if (!res.ok) {
      setNotice({ tone: "amber", text: res.error ?? "That move did not save — nothing was changed." });
      return;
    }
    setNotice({ tone: "green", text: res.message ?? "Deadline moved." });
    router.refresh();
  };

  const onEventResize = async (args: EventInteractionArgs<CalEvent>) => {
    if (!canWrite) return;
    const r = args.event.resource;
    // Deadlines are all-day date blocks: resizing would change a
    // duration, not a due date, so only drag-to-move applies to them.
    if (r.isDeadline || r.readOnly || r.status !== "scheduled") return;
    const res = await moveActivityAction(r.baseId, new Date(args.start).toISOString(), new Date(args.end).toISOString());
    if (!res.ok) {
      setNotice({ tone: "amber", text: res.error ?? "That resize did not save — nothing was changed." });
      return;
    }
    if (res.conflicts?.length) {
      setNotice({ tone: "amber", text: `Resized — but ${res.conflicts.map((c) => c.message).join(" ")}` });
    } else if (res.loggedTimeUnmatched) {
      setNotice({ tone: "amber", text: "Resized — logged time no longer matches this block's time; the entry was not moved." });
    } else {
      setNotice({ tone: "green", text: "Resized." });
    }
    router.refresh();
  };

  const eventPropGetter = (event: CalEvent) => {
    const r = event.resource;
    if (r.isDeadline) {
      return {
        style: {
          backgroundColor: "#fdf3d7",
          color: "#8a5a00",
          border: "1px dashed #e8cf8a",
          borderRadius: 6,
        },
      };
    }
    if (r.isImported) {
      return {
        style: {
          backgroundColor: "#e0f2fe",
          color: "#075985",
          border: "1px solid #7dd3fc",
          borderRadius: 6,
        },
      };
    }
    const meta = CATEGORY_META[(r.category as ActivityCategory) ?? "other"] ?? CATEGORY_META.other;
    return {
      style: {
        backgroundColor: meta.bg,
        color: meta.text,
        border: `1px solid ${meta.border}`,
        borderRadius: 6,
        opacity: r.status === "completed" ? 0.6 : 1,
      },
    };
  };

  const shift = (days: number) => {
    const d = new Date(anchorDate);
    d.setDate(d.getDate() + days);
    go(d, displayView, matterFilter);
  };
  /** Prev/Next step (decision D-H3): Day ±1 day; Week / Work week ±7
   *  days; Month ±1 calendar month — never ±30 days (Jan 31 + 30 days
   *  lands Mar 2 and February is never shown). */
  const step = (delta: number) => {
    if (displayView === "month") {
      go(new Date(`${addCalendarMonth(anchor, delta)}T12:00:00`), displayView, matterFilter);
      return;
    }
    shift(delta * (displayView === "day" ? 1 : 7));
  };

  // Agenda (mobile): activities on the anchor day only. Read-only
  // blocks (court events) are listed separately, never opened in the
  // edit panel. The day match is the ORG-zone wall date (BUG-1R):
  // `isoDay` uses the runtime's local getters, so a 21:00 Toronto
  // event (02:00 UTC the next day) fell on the anchor day in the
  // browser but the next day in SSR — the agenda lists disagreed and
  // React threw hydration #418 on mobile loads.
  //
  // The match is the event's whole wall-date SPAN, not its start day
  // alone: a multi-day block (Dec 5–7) must appear on the agenda on
  // Dec 6 and Dec 7 too, not just Dec 5 (UAT C8). All-day blocks store
  // the day after the last day as the end, so the last covered day is
  // end − 1 — the same rule as `activityWallSpan` on the server.
  const eventCoversDay = (e: CalEvent, anchorDay: string): boolean => {
    const start = utcToWallDate(e.start, timezone);
    let end = utcToWallDate(e.end, timezone);
    if (e.allDay) {
      const d = new Date(`${end}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() - 1);
      end = d.toISOString().slice(0, 10);
    }
    return start <= anchorDay && anchorDay <= end;
  };
  const dayEvents = useMemo(
    () =>
      events
        .filter((e) => !e.resource.isDeadline && !e.resource.readOnly && eventCoversDay(e, anchor))
        .sort((a, b) => a.start.getTime() - b.start.getTime()),
    [events, anchor, timezone],
  );
  const dayDeadlines = useMemo(
    () => events.filter((e) => e.resource.isDeadline && eventCoversDay(e, anchor)),
    [events, anchor, timezone],
  );
  const dayCourt = useMemo(
    () => events.filter((e) => e.resource.readOnly && !e.resource.isDeadline && eventCoversDay(e, anchor)),
    [events, anchor, timezone],
  );

  return (
    <div>
      {/* Single toolbar row (declutter standard): nav + view switcher +
          matter filter + schedule. Wraps on narrow screens. */}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Button variant="secondary" type="button" onClick={() => step(-1)}>← Prev</Button>
        <Button variant="secondary" type="button" onClick={() => go(new Date(), displayView, matterFilter)}>Today</Button>
        <Button variant="secondary" type="button" onClick={() => step(1)}>Next →</Button>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Calendar view">
          {VIEW_LABELS.map(({ view: v, label }) => (
            <button
              key={v}
              type="button"
              onClick={() => go(anchorDate, v, matterFilter)}
              aria-pressed={displayView === v}
              className={`min-h-[36px] rounded-full border px-3 py-1 text-[13px] font-medium ${displayView === v ? "border-[#1d4ed8] bg-[#1d4ed8] text-white" : "border-[#d9dee6] bg-white text-[#1a2233]"}`}
            >
              {label}
            </button>
          ))}
        </div>
        <select
          aria-label="Filter by matter"
          value={matterFilter}
          onChange={(e) => go(anchorDate, displayView, e.target.value)}
          className="h-10 min-w-0 max-w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]"
        >
          <option value="">All matters</option>
          {matters.map((m) => (
            <option key={m.id} value={m.id}>
              {m.reference} — {m.title}
            </option>
          ))}
        </select>
        {isPending && (
          <span role="status" className="text-[13px] font-medium text-[#5b6577]">Loading…</span>
        )}
        {canWrite && (
          <Button
            type="button"
            onClick={() => {
              const start = new Date(anchorDate);
              start.setHours(9, 0, 0, 0);
              const end = new Date(start);
              end.setHours(10, 0, 0, 0);
              setPanel({ mode: "create", start, end, allDay: false });
              setNotice(null);
            }}
          >
            + Schedule
          </Button>
        )}
      </div>

      {notice && (
        <div className="mb-4">
          <Callout tone={notice.tone === "green" ? "green" : "amber"}>
            <span className="flex items-start justify-between gap-3">
              <span className="min-w-0 break-words">{notice.text}</span>
              <button
                type="button"
                aria-label="Dismiss"
                onClick={() => setNotice(null)}
                className="flex min-h-[36px] min-w-[36px] shrink-0 items-center justify-center rounded-[6px] border border-[#d9dee6] bg-white/60 px-2 text-[14px] font-semibold"
              >
                ✕
              </button>
            </span>
          </Callout>
        </div>
      )}

      <p className="mb-3 text-[13px] text-[#5b6577]">
        Times shown in {timezone}. Deadlines appear in amber — drag one to move it and you will see a preview of
        every dependent deadline that moves with it; a confirmed deadline needs a lawyer to confirm it again before
        it counts, and a completed deadline cannot be moved.
        {canWrite ? " Click an empty slot to schedule; drag an activity to move it, drag its bottom edge to resize." : ""}
      </p>

      {/* Desktop / tablet time grid. */}
      <div className="hidden min-[600px]:block">
        <DndProvider backend={HTML5Backend}>
          <DnDCalendar
            localizer={orgLocalizer}
            culture="en-CA"
            events={events}
            view={displayView}
            date={anchorDate}
            onView={(v) => go(anchorDate, v, matterFilter)}
            onNavigate={(d) => go(d, displayView, matterFilter)}
            toolbar={false}
            selectable={canWrite}
            onSelectSlot={onSelectSlot}
            onSelectEvent={onSelectEvent}
            onEventDrop={onEventDrop}
            onEventResize={onEventResize}
            resizable={canWrite}
            draggableAccessor={(event: CalEvent) =>
              canWrite &&
              !event.resource.readOnly &&
              event.resource.status !== "completed" &&
              (event.resource.isDeadline || event.resource.status === "scheduled")
            }
            resizableAccessor={(event: CalEvent) =>
              canWrite && !event.resource.isDeadline && !event.resource.readOnly && event.resource.status === "scheduled"
            }
            eventPropGetter={eventPropGetter}
            components={calendarComponents}
            formats={calendarFormats}
            views={["day", "work_week", "week", "month"]}
            step={30}
            timeslots={2}
            min={gridBounds.min}
            max={gridBounds.max}
            scrollToTime={gridBounds.scrollToTime}
            style={{ height: 720 }}
          />
        </DndProvider>
      </div>

      {/* Mobile agenda fallback (<600px): tap-to-schedule, no drag.
          The header is the SERVER-computed day title (decision D-H4),
          never fmtDay() — which rendered "Tue, Dec 8" with no year. */}
      <div className="min-[600px]:hidden">
        <div className="mb-3 flex items-center justify-between gap-2">
          <Button variant="secondary" type="button" onClick={() => shift(-1)}>← Prev day</Button>
          <span className="text-center font-semibold">{dayTitle}</span>
          <Button variant="secondary" type="button" onClick={() => shift(1)}>Next day →</Button>
        </div>
        {dayEvents.length === 0 && dayDeadlines.length === 0 && dayCourt.length === 0 ? (
          <p className="rounded-[8px] border border-dashed border-[#d9dee6] bg-white px-4 py-6 text-center text-[15px] text-[#5b6577]">
            Nothing scheduled on {dayTitle}.
          </p>
        ) : (
          <ul className="divide-y divide-[#d9dee6] rounded-[8px] border border-[#d9dee6] bg-white">
            {dayDeadlines.map((e) => (
              <li key={e.id} className="px-3 py-3">
                <button type="button" className="w-full text-left" onClick={() => e.resource.docketId && router.push(`/app/docket/${e.resource.docketId}`)}>
                  <span className="font-semibold">Deadline: {e.title}</span>
                  <span className="block text-[13px] text-[#5b6577]">{e.resource.matterReference ?? ""} · due today</span>
                </button>
              </li>
            ))}
            {dayCourt.map((e) => (
              <li key={e.id} className="px-3 py-3">
                <button type="button" className="w-full break-words text-left" onClick={() => onSelectEvent(e)}>
                  <span className="font-semibold">
                    {e.resource.isImported ? `Imported: ${e.title}` : `Court: ${e.title}`}
                  </span>
                  <span className="block text-[13px] text-[#5b6577]">
                    {e.allDay ? "All day" : `${fmtTimeInZone(e.start, timezone)}–${fmtTimeInZone(e.end, timezone)}`}
                    {e.resource.isImported && e.resource.sourceLabel ? ` · ${e.resource.sourceLabel}` : ""}
                    {e.resource.matterReference ? ` · ${e.resource.matterReference}` : ""}
                    {!e.resource.isImported && e.resource.description ? ` · ${e.resource.description}` : ""}
                  </span>
                </button>
              </li>
            ))}
            {dayEvents.map((e) => {
              const r = e.resource;
              const meta = CATEGORY_META[(r.category as ActivityCategory) ?? "other"] ?? CATEGORY_META.other;
              return (
                <li key={e.id} className="px-3 py-3">
                  <button type="button" className="w-full text-left" onClick={() => setPanel({ mode: "edit", activity: r })}>
                    <span className="font-semibold">{e.title}</span>{" "}
                    <Pill tone={r.status === "completed" ? "green" : "info"}>{r.status}</Pill>
                    <span className="block text-[13px] text-[#5b6577]">
                      {e.allDay ? "All day" : `${fmtTimeInZone(e.start, timezone)}–${fmtTimeInZone(e.end, timezone)} · ${formatDuration(e.start, e.end)}`}
                      {r.matterReference ? ` · ${r.matterReference}` : ""}
                    </span>
                    <span className="block text-[13px] text-[#5b6577]">
                      {meta.label}
                      {r.assigneeName ? ` · ${r.assigneeName}` : ""}
                      {r.recurrenceRule ? " · Repeats" : ""}
                    </span>
                    {(r.loggedHours ?? 0) > 0 && (
                      <span className="block text-[13px] text-[#5b6577]">✓ Logged {formatHours(r.loggedHours as number)} h</span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {canWrite && (
          <div className="mt-3">
            <Button
              type="button"
              onClick={() => {
                const start = new Date(anchorDate);
                start.setHours(9, 0, 0, 0);
                const end = new Date(start);
                end.setHours(10, 0, 0, 0);
                setPanel({ mode: "create", start, end, allDay: false });
                setNotice(null);
              }}
            >
              + Schedule on {dayTitle}
            </Button>
          </div>
        )}
      </div>

      {dragPreview && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-4 sm:items-center"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm deadline move"
          onClick={(e) => {
            if (e.target === e.currentTarget) setDragPreview(null);
          }}
        >
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-[8px] bg-white p-6 shadow-lg">
            <h2 className="text-[20px]">Move this deadline?</h2>
            <p className="mt-2 text-[15px]">
              “{dragPreview.title}” moves from <strong>{dragPreview.oldDateISO}</strong> to{" "}
              <strong>{dragPreview.newDateISO}</strong>. Nothing has moved yet.
            </p>
            <ul className="mt-3 divide-y divide-[#d9dee6] border-y border-[#d9dee6]">
              {dragPreview.affected.map((a) => (
                <li key={a.id} className="py-2 text-[15px]">
                  <div className="font-semibold">
                    {a.moved ? "This deadline" : "Dependent"}: {a.name}
                  </div>
                  <div className="text-[13px] text-[#5b6577]">
                    {a.oldDateISO} → {a.newDateISO}
                    {a.wasConfirmed ? " · was confirmed — needs a lawyer to confirm it again" : ""}
                  </div>
                  {!a.moved && a.steps && (
                    <ul className="mt-1 list-disc pl-5 text-[13px] text-[#5b6577]">
                      {a.steps.map((s, i) => (
                        <li key={i}>{s}</li>
                      ))}
                      {a.holidaysSkipped.length > 0 && (
                        <li>
                          Holidays skipped: {a.holidaysSkipped.map((h) => `${h.date} (${h.name})`).join(", ")}
                        </li>
                      )}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
            {dragPreview.affected.some((a) => a.wasConfirmed) && (
              <div className="mt-3">
                <Callout tone="amber">
                  A confirmed deadline moved by drag needs a lawyer to confirm it again before it counts. It will go
                  back to “pending-confirmation” until then.
                </Callout>
              </div>
            )}
            <div className="mt-4 flex flex-wrap gap-2">
              <Button type="button" disabled={dragBusy} onClick={confirmDeadlineDrag}>
                {dragBusy ? "Moving…" : "Move deadline"}
              </Button>
              <Button type="button" variant="secondary" disabled={dragBusy} onClick={() => setDragPreview(null)}>
                Cancel — don&apos;t move
              </Button>
            </div>
          </div>
        </div>
      )}

      {panel && (
        <SchedulePanel
          panel={panel}
          matters={matters}
          users={users}
          timezone={timezone}
          canLogTime={canLogTime}
          onClose={() => setPanel(null)}
          onSaved={(message, warnings) => {
            setPanel(null);
            if (warnings?.length) {
              setNotice({ tone: "amber", text: `${message} ${warnings.map((w) => w.message).join(" ")}` });
            } else {
              setNotice({ tone: "green", text: message });
            }
            router.refresh();
          }}
          onNotice={(n) => {
            setNotice(n);
            router.refresh();
          }}
          onLogTimeRequest={(state) => setLogTime(state)}
        />
      )}

      {logTime && (
        <LogTimeDialog
          state={logTime}
          matters={matters}
          timezone={timezone}
          onClose={() => setLogTime(null)}
          onSaved={(message, overlapWarning) => {
            setLogTime(null);
            // The activity panel holds the activity snapshot from when
            // it opened — close it too, so it never shows stale logged
            // state after the dialog saves. The notice + refresh carry
            // the result.
            setPanel(null);
            // The notice is green either way (spec §3.4): the overlap
            // warning text is the confirmation when one fired — the
            // entry was still saved.
            void overlapWarning;
            setNotice({ tone: "green", text: message });
            router.refresh();
          }}
          onChanged={() => router.refresh()}
        />
      )}
    </div>
  );
}

// ---------- Log-time dialog (Dec 8, 2026 enhancement) ----------

/** Log time from the calendar (spec §3.4) — a NEW dialog, not the
 *  scheduling panel with extra fields: logging time and scheduling a
 *  block are different actions with different validation.
 *
 *  E1 (activity): matter read-only, prefilled from the block; E2
 *  (slot): matter chosen in the dialog, creates NO calendar activity;
 *  edit: the same row the ledger shows, edited in place. Save calls
 *  logTimeFromActivityAction / updateTimeEntryAction — the service
 *  runs the existing createTimeEntry validation, overlap warning and
 *  audit, with the no-double fetch-first + unique-constraint layers. */
function LogTimeDialog({
  state,
  matters,
  timezone,
  onClose,
  onSaved,
  onChanged,
}: {
  state: Exclude<LogTimeState, null>;
  matters: CalendarMatterOption[];
  timezone: string;
  onClose: () => void;
  onSaved: (message: string, overlapWarning?: string | null) => void;
  onChanged: () => void;
}) {
  const isEdit = state.kind === "edit";
  const activity = state.kind === "activity" || state.kind === "edit" ? state.activity : null;
  const slot = state.kind === "slot" ? state : null;
  const editEntry = state.kind === "edit" ? state.entry : null;

  // The activity's wall-date span (all-day blocks store the day after
  // the last day as the end, so the last visible day is end − 1).
  const blockDays = useMemo((): string[] => {
    if (!activity) return [];
    const start = utcToWallDate(new Date(activity.start), timezone);
    let end = utcToWallDate(new Date(activity.end), timezone);
    if (activity.allDay) {
      const e = new Date(`${end}T12:00:00Z`);
      e.setUTCDate(e.getUTCDate() - 1);
      end = e.toISOString().slice(0, 10);
    }
    const days: string[] = [];
    let d = start;
    while (d <= end && days.length < 366) {
      days.push(d);
      const n = new Date(`${d}T12:00:00Z`);
      n.setUTCDate(n.getUTCDate() + 1);
      d = n.toISOString().slice(0, 10);
    }
    return days;
  }, [activity, timezone]);

  // "Today" is the ORG zone's day, not the browser's local day: the
  // browser runs in UTC on this VM, so `isoDay(new Date())` is Dec 9
  // at 02:00 UTC while Toronto is still Dec 8 — and a Dec 9 block
  // would wrongly look loggable (the server refuses it as future).
  const todayStr = useMemo(() => utcToWallDate(new Date(), timezone), [timezone]);
  const defaultDay = useMemo(() => {
    if (editEntry) return editEntry.date;
    if (activity) {
      // Default: the first day of the block that is ≤ today AND not
      // already logged. Defaulting to the first day regardless would
      // open the dialog on an already-logged day — and the day picker
      // lives behind the "Already logged" box, so day 2 could never be
      // reached (UAT C8: log day 2 after day 1).
      const logged = new Set((activity.loggedEntries ?? []).map((e) => e.date));
      return (
        blockDays.find((d) => d <= todayStr && !logged.has(d)) ??
        blockDays.find((d) => d <= todayStr) ??
        blockDays[0] ??
        todayStr
      );
    }
    if (slot) return isoDay(slot.start);
    return todayStr;
  }, [editEntry, activity, blockDays, todayStr, slot]);

  const [editTarget, setEditTarget] = useState<LoggedEntryInput | null>(editEntry);
  const effectiveEdit = editTarget;
  const [matterId, setMatterId] = useState(activity?.matterId ?? "");
  const [date, setDate] = useState(defaultDay);
  const [startTime, setStartTime] = useState(() => {
    if (editEntry?.startMin != null) {
      return `${String(Math.floor(editEntry.startMin / 60)).padStart(2, "0")}:${String(editEntry.startMin % 60).padStart(2, "0")}`;
    }
    if (activity && !activity.allDay) return utcToWallTime(new Date(activity.start), timezone);
    if (slot && !slot.allDay) return toTimeInput(slot.start);
    return "09:00";
  });
  const [endTime, setEndTime] = useState(() => {
    if (editEntry?.endMin != null) {
      return `${String(Math.floor(editEntry.endMin / 60)).padStart(2, "0")}:${String(editEntry.endMin % 60).padStart(2, "0")}`;
    }
    if (activity && !activity.allDay) return utcToWallTime(new Date(activity.end), timezone);
    if (slot && !slot.allDay) return toTimeInput(slot.end);
    return "10:00";
  });
  const [durationHours, setDurationHours] = useState(() => {
    if (editEntry) return String(editEntry.hours);
    return "";
  });
  const [category, setCategory] = useState(() => {
    if (editEntry) return editEntry.activity;
    if (activity) return CALENDAR_CATEGORY_TO_ACTIVITY[activity.category] ?? "Admin";
    return "Research";
  });
  const [description, setDescription] = useState(() => {
    if (editEntry) return editEntry.description;
    if (activity) return activity.title;
    return "";
  });
  const [rateOption, setRateOption] = useState("Activity");
  const [customRate, setCustomRate] = useState("");
  const [status, setStatus] = useState(() => {
    if (editEntry) return editEntry.billableStatus === "Non-billable" ? "Non-billable" : "Billable";
    return "Billable";
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingEntryAction, setPendingEntryAction] = useState<"delete" | "unlink" | null>(null);

  const isAllDay = activity?.allDay ?? slot?.allDay ?? false;
  const matter = matters.find((m) => m.id === matterId);
  // Fixed-fee / Contingency matters never bill time (engine rule):
  // the rate section is replaced by the note, billing is forced
  // Non-billable, amount $0.
  const isFixedFee = !!matter && !!matter.feeArrangement && matter.feeArrangement !== "Hourly";
  const durationLabel = isAllDay
    ? (durationHours ? `${durationHours} h` : "—")
    : durationLabelFor(startTime, endTime);

  // Already-logged (no-double, UI layer): opening the dialog for an
  // activity+date that already has a linked entry shows the existing
  // entry with an Edit button — never a second Save.
  const existingForDate =
    !effectiveEdit && activity
      ? (activity.loggedEntries ?? []).find((e) => e.date === date)
      : undefined;

  const save = async () => {
    setSaving(true);
    setError(null);
    const fd = new FormData();
    fd.set("matterId", matterId);
    fd.set("date", date);
    fd.set("activity", category);
    fd.set("description", description.trim());
    if (isAllDay) {
      fd.set("durationMin", String(Math.round(Number(durationHours) * 60)));
    } else {
      fd.set("startTime", startTime);
      fd.set("endTime", endTime);
    }
    fd.set("rateOption", isFixedFee ? "Activity" : rateOption);
    if (rateOption === "Custom" && !isFixedFee) fd.set("customRate", customRate);
    fd.set("status", isFixedFee ? "Non-billable" : status);
    let res: LogTimeActionState;
    if (effectiveEdit) {
      fd.set("entryId", effectiveEdit.id);
      res = await updateTimeEntryAction(INITIAL_ACTION_STATE, fd);
    } else {
      if (activity) fd.set("activityId", activity.baseId);
      res = await logTimeFromActivityAction(fd);
    }
    setSaving(false);
    if (!res.ok) {
      setError(res.error ?? "That did not save — nothing was changed.");
      return;
    }
    onSaved(res.message ?? "Saved.", res.overlapWarning ?? null);
  };

  const runEntryAction = async (kind: "delete" | "unlink") => {
    if (!effectiveEdit) return;
    setSaving(true);
    setError(null);
    let res: ActionState;
    if (kind === "delete") {
      const fd = new FormData();
      fd.set("entryId", effectiveEdit.id);
      res = await deleteTimeEntryAction(INITIAL_ACTION_STATE, fd);
    } else {
      res = await unlinkTimeEntryAction(effectiveEdit.id);
    }
    setSaving(false);
    setPendingEntryAction(null);
    if (!res.ok) {
      setError(res.error ?? "That did not save — nothing was changed.");
      return;
    }
    onChanged();
    onSaved(res.message ?? "Saved.");
  };

  const switchToEdit = (entry: LoggedEntryInput) => {
    setEditTarget(entry);
    setDate(entry.date);
    setCategory(entry.activity);
    setDescription(entry.description);
    setStatus(entry.billableStatus === "Non-billable" ? "Non-billable" : "Billable");
    if (entry.startMin != null) {
      setStartTime(`${String(Math.floor(entry.startMin / 60)).padStart(2, "0")}:${String(entry.startMin % 60).padStart(2, "0")}`);
    }
    if (entry.endMin != null) {
      setEndTime(`${String(Math.floor(entry.endMin / 60)).padStart(2, "0")}:${String(entry.endMin % 60).padStart(2, "0")}`);
    }
    if (entry.startMin == null) setDurationHours(String(entry.hours));
    setError(null);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-4 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label={effectiveEdit ? "Edit logged time" : "Log time"}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-[8px] bg-white p-6 shadow-lg">
        <div className="mb-4 flex items-start justify-between gap-2">
          <div>
            <h2 className="text-[20px]">{effectiveEdit ? "Edit logged time" : "Log time"}</h2>
            {activity && (
              <p className="mt-1 text-[13px] text-[#5b6577]">
                For “{activity.title}”
                {activity.matterReference ? ` · ${activity.matterReference}` : ""}
              </p>
            )}
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-[6px] border border-[#d9dee6] px-2 py-1 text-[15px]">
            ✕
          </button>
        </div>

        {error && (
          <div className="mb-4">
            <Callout tone="amber">{error}</Callout>
          </div>
        )}

        {existingForDate && (
          <div className="mb-4 rounded-[8px] border border-[#f0dfae] bg-[#fdf3d7] px-4 py-3 text-[15px] text-[#8a5a00]">
            <p>
              Already logged — {formatHours(existingForDate.hours)} h on {existingForDate.date}, $
              {existingForDate.dollars.toLocaleString("en-CA")}. Edit it instead.
            </p>
            <div className="mt-3">
              <Button type="button" variant="secondary" onClick={() => switchToEdit(existingForDate)}>
                Edit the logged entry
              </Button>
            </div>
          </div>
        )}

        {!existingForDate && (
          <>
            <Field label="Matter" htmlFor="lt-matter">
              {activity ? (
                <p className="text-[15px]">
                  {matter ? `${matter.reference} — ${matter.title}` : "—"}
                </p>
              ) : (
                <select
                  id="lt-matter"
                  value={matterId}
                  onChange={(e) => setMatterId(e.target.value)}
                  className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]"
                >
                  <option value="">Choose a matter…</option>
                  {matters.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.reference} — {m.title}
                    </option>
                  ))}
                </select>
              )}
            </Field>

            <Field label="Date" htmlFor="lt-date">
              {activity && blockDays.length > 1 ? (
                <select
                  id="lt-date"
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                  className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]"
                >
                  {blockDays.map((d) => (
                    <option key={d} value={d} disabled={d > todayStr}>
                      {d}
                      {d > todayStr ? " (in the future)" : ""}
                    </option>
                  ))}
                </select>
              ) : (
                <Input id="lt-date" type="date" value={date} max={todayStr} onChange={(e) => setDate(e.target.value)} />
              )}
            </Field>

            {isAllDay ? (
              <Field label="Duration (hours)" htmlFor="lt-duration" hint="All-day block — enter hours, not start/end times.">
                <Input
                  id="lt-duration"
                  type="number"
                  min="0.25"
                  step="0.25"
                  value={durationHours}
                  onChange={(e) => setDurationHours(e.target.value)}
                  placeholder="e.g. 6"
                />
              </Field>
            ) : (
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Start time" htmlFor="lt-start-time">
                  <Input id="lt-start-time" type="time" value={startTime} onChange={(e) => setStartTime(e.target.value)} />
                </Field>
                <Field label="End time" htmlFor="lt-end-time">
                  <Input id="lt-end-time" type="time" value={endTime} onChange={(e) => setEndTime(e.target.value)} />
                </Field>
              </div>
            )}

            <p className="mb-4 text-[15px]">
              Duration: <strong>{durationLabel}</strong>
            </p>

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Activity (work category)" htmlFor="lt-activity">
                <select
                  id="lt-activity"
                  value={category}
                  onChange={(e) => setCategory(e.target.value)}
                  className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]"
                >
                  {CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Billing status" htmlFor="lt-status">
                <select
                  id="lt-status"
                  value={isFixedFee ? "Non-billable" : status}
                  disabled={isFixedFee}
                  onChange={(e) => setStatus(e.target.value)}
                  className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]"
                >
                  <option value="Billable">Billable</option>
                  <option value="Non-billable">Non-billable</option>
                </select>
              </Field>
            </div>

            <Field label="What did you do?" htmlFor="lt-description">
              <Input
                id="lt-description"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="e.g. Reviewed disclosure documents"
              />
            </Field>

            {isFixedFee ? (
              <div className="mb-4">
                <Callout tone="info">Non-billable by arrangement — $0. This matter never bills time.</Callout>
              </div>
            ) : (
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Rate" htmlFor="lt-rate">
                  <select
                    id="lt-rate"
                    value={rateOption}
                    onChange={(e) => setRateOption(e.target.value)}
                    className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]"
                  >
                    <option value="Activity">Activity rate</option>
                    <option value="Matter">Matter rate</option>
                    <option value="Custom">Custom rate</option>
                  </select>
                </Field>
                <Field label="Custom rate ($/h)" htmlFor="lt-custom-rate" hint="Only when Custom is chosen.">
                  <Input
                    id="lt-custom-rate"
                    type="number"
                    min="1"
                    value={customRate}
                    disabled={rateOption !== "Custom"}
                    onChange={(e) => setCustomRate(e.target.value)}
                    placeholder="350"
                  />
                </Field>
              </div>
            )}

            <div className="flex flex-wrap gap-2">
              <Button type="button" disabled={saving || !matterId || !description.trim()} onClick={save}>
                {saving ? "Saving…" : effectiveEdit ? "Save changes" : "Log time"}
              </Button>
              <Button type="button" variant="secondary" disabled={saving} onClick={onClose}>
                Cancel
              </Button>
            </div>
          </>
        )}

        {effectiveEdit && (
          <div className="mt-6 border-t border-[#d9dee6] pt-4">
            <p className="mb-2 text-[13px] font-semibold text-[#5b6577]">More actions</p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="secondary" disabled={saving} onClick={() => setPendingEntryAction("unlink")}>
                Unlink from activity
              </Button>
              <Button type="button" variant="danger" disabled={saving} onClick={() => setPendingEntryAction("delete")}>
                Delete entry
              </Button>
            </div>
            {pendingEntryAction && (
              <div className="mt-3 rounded-[8px] border border-[#f0dfae] bg-[#fdf3d7] px-4 py-3 text-[15px] text-[#8a5a00]">
                <p>
                  {pendingEntryAction === "delete"
                    ? "Delete this time entry? The entry will be gone from the ledger; the activity stays."
                    : "Unlink this entry from the activity? The entry stays in the ledger as a manual entry."}
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant={pendingEntryAction === "delete" ? "danger" : "secondary"}
                    disabled={saving}
                    onClick={() => runEntryAction(pendingEntryAction)}
                  >
                    {pendingEntryAction === "delete" ? "Delete entry" : "Unlink entry"}
                  </Button>
                  <Button type="button" variant="secondary" disabled={saving} onClick={() => setPendingEntryAction(null)}>
                    Keep it
                  </Button>
                </div>
              </div>
            )}
            {effectiveEdit.billing === "Invoiced" && (
              <p className="mt-3 text-[13px] text-[#5b6577]">
                This entry is already on an invoice — it cannot be edited, deleted or unlinked.
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ---------- Scheduling panel (create / edit) ----------

function SchedulePanel({
  panel,
  matters,
  users,
  timezone,
  canLogTime,
  onClose,
  onSaved,
  onNotice,
  onLogTimeRequest,
}: {
  panel: Exclude<PanelState, null>;
  matters: CalendarMatterOption[];
  users: CalendarUserOption[];
  timezone: string;
  canLogTime: boolean;
  onClose: () => void;
  onSaved: (message: string, warnings?: { kind: string; message: string }[]) => void;
  /** Notice without closing the panel (Mark complete stays open so it
   *  can offer "Log time for this block", spec §3.8.3). */
  onNotice: (notice: { tone: "green" | "amber"; text: string }) => void;
  onLogTimeRequest: (state: LogTimeState) => void;
}) {
  const isEdit = panel.mode === "edit";
  const initial = isEdit
    ? panel.activity
    : null;

  // Prefill. The panel's date/time inputs are WALL times in the ORG
  // zone — that is the contract with the server (it interprets every
  // submitted wall time in the org zone). So an EXISTING activity is
  // prefilled by converting its stored instant into org-zone wall time
  // (utcToWallDate/utcToWallTime) — NOT by the browser's local getters:
  // a browser in another zone would otherwise shift the activity by
  // the zone difference on every edit (probe-found Dec 7: a UTC browser
  // moved a 2 p.m. Toronto block to midnight). A CREATED activity is
  // prefilled from the clicked slot in browser-local time — that is the
  // wall time the user saw and clicked on the grid.
  const [title, setTitle] = useState(initial?.title ?? "");
  const [category, setCategory] = useState(initial?.category ?? "meeting");
  const [matterId, setMatterId] = useState(initial?.matterId ?? "");
  const [assigneeId, setAssigneeId] = useState(initial?.assigneeId ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [allDay, setAllDay] = useState(initial?.allDay ?? (panel.mode === "create" ? panel.allDay : false));
  const [startDate, setStartDate] = useState(() => {
    if (initial) return utcToWallDate(new Date(initial.start), timezone);
    return isoDay((panel as { start: Date }).start);
  });
  const [startTime, setStartTime] = useState(() => {
    if (initial) return utcToWallTime(new Date(initial.start), timezone);
    return toTimeInput((panel as { start: Date }).start);
  });
  const [endDate, setEndDate] = useState(() => {
    if (initial) {
      const end = new Date(initial.end);
      // All-day blocks store [start 00:00, day-after-end 00:00): the
      // last day the user sees is the day before the stored end.
      if (initial.allDay) end.setDate(end.getDate() - 1);
      return utcToWallDate(end, timezone);
    }
    const end = (panel as { end: Date }).end;
    return isoDay(end);
  });
  const [endTime, setEndTime] = useState(() => {
    if (initial) return utcToWallTime(new Date(initial.end), timezone);
    return toTimeInput((panel as { end: Date }).end);
  });
  const [recurrence, setRecurrence] = useState(() => {
    const rule = initial?.recurrenceRule ?? "";
    if (rule.startsWith("FREQ=DAILY")) return "daily";
    if (rule.startsWith("FREQ=WEEKLY")) return "weekly";
    if (rule.startsWith("FREQ=MONTHLY")) return "monthly";
    return "";
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<{ kind: string; message: string }[] | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  // The panel tracks the activity's status locally: Mark complete
  // keeps the panel open (so it can offer "Log time for this block",
  // §3.8.3) instead of closing it via onSaved.
  const [statusState, setStatusState] = useState(initial?.status ?? "scheduled");
  const [justCompleted, setJustCompleted] = useState(false);
  const [pendingEntryAction, setPendingEntryAction] = useState<{ kind: "delete" | "unlink"; entryId: string } | null>(null);

  // --- Logged time for this activity (spec §3.10) ---
  const loggedEntries = initial?.loggedEntries ?? [];
  // "Today" is the ORG zone's day, not the browser's local day (see
  // the dialog's todayStr note above).
  const todayStr = utcToWallDate(new Date(), timezone);
  const occurrenceDate = initial ? utcToWallDate(new Date(initial.start), timezone) : "";
  // The block's wall-date span (all-day: last visible day is end − 1).
  const spanEnd = useMemo(() => {
    if (!initial) return "";
    let end = utcToWallDate(new Date(initial.end), timezone);
    if (initial.allDay) {
      const e = new Date(`${end}T12:00:00Z`);
      e.setUTCDate(e.getUTCDate() - 1);
      end = e.toISOString().slice(0, 10);
    }
    return end;
  }, [initial, timezone]);
  const blockDays = useMemo(() => {
    if (!initial) return [];
    const days: string[] = [];
    let d = occurrenceDate;
    while (d <= spanEnd && days.length < 366) {
      days.push(d);
      const n = new Date(`${d}T12:00:00Z`);
      n.setUTCDate(n.getUTCDate() + 1);
      d = n.toISOString().slice(0, 10);
    }
    return days;
  }, [initial, occurrenceDate, spanEnd]);
  // Logged time is history (decision D-T6): a linked entry whose
  // date/time no longer falls inside the block gets an amber note
  // with Edit / Unlink — the entry itself is never moved.
  const unmatchedEntries = useMemo(() => {
    if (!initial) return [];
    const toMin = (t: string): number => Number(t.split(":")[0]) * 60 + Number(t.split(":")[1]);
    const blockStartMin = toMin(utcToWallTime(new Date(initial.start), timezone));
    const blockEndMin = toMin(utcToWallTime(new Date(initial.end), timezone));
    return loggedEntries.filter((e) => {
      if (e.date < occurrenceDate || e.date > spanEnd) return true;
      if (e.startMin == null || e.endMin == null) return false;
      if (occurrenceDate !== spanEnd) return false;
      return e.startMin < blockStartMin || e.endMin > blockEndMin;
    });
  }, [initial, loggedEntries, occurrenceDate, spanEnd, timezone]);
  const unloggedDays = blockDays.filter(
    (d) => d <= todayStr && !loggedEntries.some((e) => e.date === d),
  );
  const logDisabledReason = !initial?.matterId
    ? "Choose a matter for this activity first."
    : occurrenceDate > todayStr
      ? "Time can only be logged for today or earlier — this block is in the future."
      : unloggedDays.length === 0
        ? "Every day of this block already has time logged."
        : null;
  // No-double (UAT N1): when every day is already logged, the panel
  // says so in plain words — with the Edit button in the row above —
  // instead of offering a second "Log time".
  const alreadyLoggedSentence =
    unloggedDays.length === 0 && loggedEntries.length > 0
      ? `Already logged — ${formatHours(loggedEntries[0]!.hours)} h on ${loggedEntries[0]!.date}, $${loggedEntries[0]!.dollars.toLocaleString("en-CA")}. Edit it instead.`
      : null;
  // In-app delete/cancel confirmation (Dec 8 fix round). The old code
  // used window.confirm here: in the automated browser used for live
  // UAT the native dialog is auto-dismissed (confirm returns false),
  // so six Delete clicks produced no dialog, no error and no deletion —
  // indistinguishable from a dead button. A React confirm block cannot
  // be auto-dismissed and leaves the choice visible on screen.
  const [pendingConfirm, setPendingConfirm] = useState<"delete" | "cancel" | null>(null);

  // Live duration: the user sees "1 h 30 min" (or "3 days") as they type.
  const durationLabel = useMemo(() => {
    try {
      const s = new Date(`${startDate}T${allDay ? "00:00" : startTime || "09:00"}`);
      const e = new Date(`${endDate}T${allDay ? "00:00" : endTime || "10:00"}`);
      if (allDay) e.setDate(e.getDate() + 1);
      if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime()) || e <= s) return "—";
      return formatDuration(s, e);
    } catch {
      return "—";
    }
  }, [startDate, startTime, endDate, endTime, allDay]);

  const submit = async (override: boolean) => {
    setSaving(true);
    setError(null);
    setFieldErrors({});
    const fd = new FormData();
    fd.set("title", title);
    fd.set("startDate", startDate);
    fd.set("startTime", startTime);
    fd.set("endDate", endDate);
    fd.set("endTime", endTime);
    if (allDay) fd.set("allDay", "on");
    fd.set("category", category);
    if (matterId) fd.set("matterId", matterId);
    if (assigneeId) fd.set("assigneeId", assigneeId);
    if (description.trim()) fd.set("description", description.trim());
    fd.set("recurrence", recurrence);
    if (override) fd.set("overrideConflicts", "on");
    let res: ActionState;
    if (isEdit && initial) {
      fd.set("activityId", initial.baseId);
      res = await updateActivityAction(INITIAL_ACTION_STATE, fd);
    } else {
      res = await createActivityAction(INITIAL_ACTION_STATE, fd);
    }
    setSaving(false);
    if (res.conflicts?.length && !override) {
      setConflicts(res.conflicts);
      setError(res.error ?? "This clashes with something already scheduled.");
      return;
    }
    if (!res.ok) {
      setConflicts(null);
      setError(res.error ?? "Something went wrong saving that. Nothing was changed — try again.");
      if (res.fieldErrors) setFieldErrors(res.fieldErrors);
      return;
    }
    onSaved(res.message ?? "Saved.", res.conflicts);
  };

  const act = async (fn: (id: string) => Promise<ActionState>) => {
    if (!initial) return;
    setSaving(true);
    const res = await fn(initial.baseId);
    setSaving(false);
    if (!res.ok) {
      setError(res.error ?? "That did not save — nothing was changed.");
      return;
    }
    onSaved(res.message ?? "Saved.");
  };

  // Mark complete keeps the panel open (decision D-T5 / §3.8.3): when
  // the block's date is today or earlier and nothing is logged yet,
  // the panel offers "Log time for this block" right below.
  const complete = async () => {
    if (!initial) return;
    setSaving(true);
    setError(null);
    const res = await completeActivityAction(initial.baseId);
    setSaving(false);
    if (!res.ok) {
      setError(res.error ?? "That did not save — nothing was changed.");
      return;
    }
    setStatusState("completed");
    setJustCompleted(true);
    onNotice({ tone: "green", text: res.message ?? "Marked complete." });
  };

  // Entry actions from the "Time logged" section: Edit opens the
  // log-time dialog in edit mode; Unlink / Delete run here with an
  // in-app confirm (same pattern as the activity delete) and close
  // the panel on success — the calendar re-renders with the entry gone.
  const entryAct = async (kind: "delete" | "unlink", entryId: string) => {
    setSaving(true);
    setError(null);
    let res: ActionState;
    if (kind === "delete") {
      const fd = new FormData();
      fd.set("entryId", entryId);
      res = await deleteTimeEntryAction(INITIAL_ACTION_STATE, fd);
    } else {
      res = await unlinkTimeEntryAction(entryId);
    }
    setSaving(false);
    setPendingEntryAction(null);
    if (!res.ok) {
      setError(res.error ?? "That did not save — nothing was changed.");
      return;
    }
    onSaved(res.message ?? "Saved.");
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-4 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label={isEdit ? "Edit activity" : "Schedule an activity"}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-[8px] bg-white p-6 shadow-lg">
        <div className="mb-4 flex items-start justify-between gap-2">
          <div>
            <h2 className="text-[20px]">{isEdit ? "Edit activity" : "Schedule an activity"}</h2>
            {isEdit && initial?.recurrenceRule && (
              <p className="mt-1 text-[13px] text-[#5b6577]">
                This activity repeats — edits apply to the whole series, not one occurrence.
              </p>
            )}
            {isEdit && initial?.matterReference && (
              <p className="mt-1 text-[13px]">
                Matter:{" "}
                <a href={`/app/matters/${initial.matterId}`}>{initial.matterReference} — {initial.matterTitle ?? ""}</a>
              </p>
            )}
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-[6px] border border-[#d9dee6] px-2 py-1 text-[15px]">
            ✕
          </button>
        </div>

        {error && (
          <div className="mb-4">
            <Callout tone="amber">{error}</Callout>
          </div>
        )}
        {conflicts && (
          <div className="mb-4 rounded-[8px] border border-[#f0dfae] bg-[#fdf3d7] px-4 py-3 text-[15px] text-[#8a5a00]">
            <strong>Clashes with the schedule:</strong>
            <ul className="mt-1 list-disc pl-5">
              {conflicts.map((c, i) => (
                <li key={i}>{c.message}</li>
              ))}
            </ul>
            <div className="mt-3">
              <Button type="button" disabled={saving} onClick={() => submit(true)}>
                Save anyway
              </Button>
            </div>
          </div>
        )}

        <Field label="Title" htmlFor="cal-title" error={fieldErrors.title}>
          <Input id="cal-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Client call, drafting, court appearance…" />
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Category" htmlFor="cal-category" error={fieldErrors.category}>
            <select
              id="cal-category"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]"
            >
              {(Object.keys(CATEGORY_META) as ActivityCategory[]).map((c) => (
                <option key={c} value={c}>
                  {CATEGORY_META[c].label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Matter (optional)" htmlFor="cal-matter">
            <select
              id="cal-matter"
              value={matterId}
              onChange={(e) => setMatterId(e.target.value)}
              className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]"
            >
              <option value="">No matter</option>
              {matters.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.reference} — {m.title}
                </option>
              ))}
            </select>
          </Field>
        </div>

        <Field label="Assigned to (optional)" htmlFor="cal-assignee">
          <select
            id="cal-assignee"
            value={assigneeId}
            onChange={(e) => setAssigneeId(e.target.value)}
            className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]"
          >
            <option value="">Unassigned</option>
            {users.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
              </option>
            ))}
          </select>
        </Field>

        <label className="mb-4 flex items-center gap-2 text-[15px]">
          <input type="checkbox" checked={allDay} onChange={(e) => setAllDay(e.target.checked)} /> All day
        </label>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Start date" htmlFor="cal-start-date" error={fieldErrors.startDate}>
            <Input id="cal-start-date" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
          </Field>
          <Field label={allDay ? "Last day" : "End date"} htmlFor="cal-end-date" error={fieldErrors.endDate}>
            <Input id="cal-end-date" type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} />
          </Field>
          {!allDay && (
            <>
              <Field label="Start time" htmlFor="cal-start-time" error={fieldErrors.startTime}>
                <Input id="cal-start-time" type="time" value={startTime} onChange={(e) => setStartTime(e.target.value)} />
              </Field>
              <Field label="End time" htmlFor="cal-end-time" error={fieldErrors.endTime}>
                <Input id="cal-end-time" type="time" value={endTime} onChange={(e) => setEndTime(e.target.value)} />
              </Field>
            </>
          )}
        </div>

        <p className="mb-4 text-[15px]">
          Duration: <strong>{durationLabel}</strong>
        </p>

        <Field label="Recurrence" htmlFor="cal-recurrence">
          <select
            id="cal-recurrence"
            value={recurrence}
            onChange={(e) => setRecurrence(e.target.value)}
            className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]"
          >
            <option value="">Does not repeat</option>
            <option value="daily">Daily</option>
            <option value="weekly">Weekly</option>
            <option value="monthly">Monthly</option>
          </select>
        </Field>

        <Field label="Description / notes (optional)" htmlFor="cal-description">
          <Textarea id="cal-description" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What is this block for?" />
        </Field>

        <div className="flex flex-wrap gap-2">
          <Button type="button" disabled={saving || !title.trim()} onClick={() => submit(false)}>
            {saving ? "Saving…" : isEdit ? "Save changes" : "Schedule"}
          </Button>
          {!isEdit && canLogTime && (
            <Button
              type="button"
              variant="secondary"
              disabled={saving}
              onClick={() => {
                // Log time from the slot (E2): the dialog opens
                // prefilled from the panel's current dates — and
                // creates NO calendar activity.
                const start = new Date(`${startDate}T${allDay ? "00:00" : startTime || "09:00"}`);
                const end = new Date(`${endDate}T${allDay ? "00:00" : endTime || "10:00"}`);
                if (allDay) end.setDate(end.getDate() + 1);
                onLogTimeRequest({ kind: "slot", start, end, allDay });
              }}
            >
              Log time
            </Button>
          )}
          <Button type="button" variant="secondary" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
        </div>

        {isEdit && initial && (
          <div className="mt-6 border-t border-[#d9dee6] pt-4">
            <p className="mb-2 text-[13px] font-semibold text-[#5b6577]">Time logged</p>
            {justCompleted && canLogTime && loggedEntries.length === 0 && !logDisabledReason && (
              <div className="mb-3">
                <Callout tone="green">Marked complete — log time for this block?</Callout>
              </div>
            )}
            {unmatchedEntries.length > 0 && (
              <div className="mb-3">
                <Callout tone="amber">
                  {unmatchedEntries
                    .map((e) => `Logged time (${formatHours(e.hours)} h on ${e.date}) no longer matches this block's time — the entry was not moved.`)
                    .join(" ")}
                </Callout>
              </div>
            )}
            {loggedEntries.length === 0 ? (
              <p className="mb-3 text-[15px] text-[#5b6577]">No time logged for this activity yet.</p>
            ) : (
              <ul className="mb-3 divide-y divide-[#d9dee6]">
                {loggedEntries.map((e) => (
                  <li key={e.id} className="py-2">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="font-semibold">
                          Logged: {formatHours(e.hours)} h — ${e.dollars.toLocaleString("en-CA")}
                        </div>
                        <div className="text-[13px] text-[#5b6577]">
                          {e.date} · {e.activity} · {e.description} · {e.status}
                          {e.billing === "Invoiced" ? " · Invoiced" : ""}
                        </div>
                      </div>
                      {canLogTime && (
                        <div className="flex flex-wrap gap-2">
                          <Button
                            type="button"
                            variant="secondary"
                            disabled={saving}
                            onClick={() => onLogTimeRequest({ kind: "edit", activity: initial, entry: e })}
                          >
                            Edit
                          </Button>
                          <Button
                            type="button"
                            variant="secondary"
                            disabled={saving}
                            onClick={() => setPendingEntryAction({ kind: "unlink", entryId: e.id })}
                          >
                            Unlink
                          </Button>
                          <Button
                            type="button"
                            variant="danger"
                            disabled={saving}
                            onClick={() => setPendingEntryAction({ kind: "delete", entryId: e.id })}
                          >
                            Delete
                          </Button>
                        </div>
                      )}
                    </div>
                    {pendingEntryAction?.entryId === e.id && (
                      <div className="mt-2 rounded-[8px] border border-[#f0dfae] bg-[#fdf3d7] px-4 py-3 text-[15px] text-[#8a5a00]">
                        <p>
                          {pendingEntryAction.kind === "delete"
                            ? "Delete this time entry? The entry will be gone from the ledger; the activity stays."
                            : "Unlink this entry from the activity? The entry stays in the ledger as a manual entry."}
                        </p>
                        <div className="mt-3 flex flex-wrap gap-2">
                          <Button
                            type="button"
                            variant={pendingEntryAction.kind === "delete" ? "danger" : "secondary"}
                            disabled={saving}
                            onClick={() => entryAct(pendingEntryAction.kind, e.id)}
                          >
                            {pendingEntryAction.kind === "delete" ? "Delete entry" : "Unlink entry"}
                          </Button>
                          <Button type="button" variant="secondary" disabled={saving} onClick={() => setPendingEntryAction(null)}>
                            Keep it
                          </Button>
                        </div>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {canLogTime &&
              (logDisabledReason ? (
                <p className="text-[13px] text-[#5b6577]">
                  {alreadyLoggedSentence ?? `Log time is unavailable: ${logDisabledReason}`}
                </p>
              ) : (
                <Button
                  type="button"
                  variant="secondary"
                  disabled={saving}
                  onClick={() => onLogTimeRequest({ kind: "activity", activity: initial })}
                >
                  Log time
                </Button>
              ))}
          </div>
        )}

        {isEdit && initial && (
          <div className="mt-6 border-t border-[#d9dee6] pt-4">
            <p className="mb-2 text-[13px] font-semibold text-[#5b6577]">More actions</p>
            <div className="flex flex-wrap gap-2">
              {statusState === "scheduled" && (
                <Button type="button" variant="secondary" disabled={saving} onClick={complete}>
                  Mark complete
                </Button>
              )}
              {statusState === "completed" && (
                <Button type="button" variant="secondary" disabled={saving} onClick={() => act(reopenActivityAction)}>
                  Reopen — mark scheduled again
                </Button>
              )}
              <Button type="button" variant="secondary" disabled={saving} onClick={() => act(duplicateActivityAction)}>
                Duplicate
              </Button>
              {statusState === "scheduled" && (
                <Button type="button" variant="secondary" disabled={saving} onClick={() => setPendingConfirm("cancel")}>
                  Cancel activity
                </Button>
              )}
              <Button type="button" variant="danger" disabled={saving} onClick={() => setPendingConfirm("delete")}>
                Delete
              </Button>
            </div>
            {pendingConfirm && (
              <div className="mt-3 rounded-[8px] border border-[#f0dfae] bg-[#fdf3d7] px-4 py-3 text-[15px] text-[#8a5a00]">
                <p>
                  {pendingConfirm === "delete"
                    ? statusState === "completed"
                      ? "Delete this completed activity? The delete is recorded in the audit log, but the activity itself will be gone."
                      : "Delete this activity? This cannot be undone."
                    : "Cancel this activity? It will no longer show on the calendar."}
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant={pendingConfirm === "delete" ? "danger" : "secondary"}
                    disabled={saving}
                    onClick={() => {
                      const which = pendingConfirm;
                      setPendingConfirm(null);
                      void act(which === "delete" ? deleteActivityAction : cancelActivityAction);
                    }}
                  >
                    {pendingConfirm === "delete" ? "Delete activity" : "Cancel activity"}
                  </Button>
                  <Button type="button" variant="secondary" disabled={saving} onClick={() => setPendingConfirm(null)}>
                    Keep it
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
