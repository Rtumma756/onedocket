// OneDocket Phase 4d — Advanced Docketing Calendar (client).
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

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Calendar, type View } from "react-big-calendar";
import withDragAndDrop, { type EventInteractionArgs } from "react-big-calendar/lib/addons/dragAndDrop";
import { DndProvider } from "react-dnd";
import { HTML5Backend } from "react-dnd-html5-backend";
import { Button, Callout, Field, Input, Pill, Textarea } from "@/components/ui/primitives";
import { CATEGORY_META, formatDuration, type ActivityCategory } from "@/lib/services/calendar";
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
}

export interface CalendarMatterOption {
  id: string;
  reference: string;
  title: string;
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

function fmtDay(d: Date): string {
  return d.toLocaleDateString("en-CA", { weekday: "short", month: "short", day: "numeric" });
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
  return (
    <div className="px-1 py-0.5 text-[12px] leading-tight">
      <div className="truncate font-semibold">{event.title}</div>
      <div className="truncate">
        {event.allDay ? "All day" : `${fmtTimeInZone(event.start, timezone)}–${fmtTimeInZone(event.end, timezone)}`}
        {r.matterReference ? ` · ${r.matterReference}` : ""}
      </div>
      <div className="truncate">
        {meta.label}
        {r.assigneeName ? ` · ${r.assigneeName}` : ""}
      </div>
    </div>
  );
}

export default function CalendarClient({
  events: eventInputs,
  matters,
  users,
  canWrite,
  timezone,
  view,
  anchor,
  matterFilter,
}: {
  events: CalendarEventInput[];
  matters: CalendarMatterOption[];
  users: CalendarUserOption[];
  canWrite: boolean;
  timezone: string;
  view: View;
  anchor: string; // YYYY-MM-DD
  matterFilter: string;
}) {
  const router = useRouter();
  const [panel, setPanel] = useState<PanelState>(null);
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
    const params = new URLSearchParams({ view: v, date: isoDay(date) });
    if (matterId) params.set("matterId", matterId);
    router.push(`/app/calendar?${params.toString()}`);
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
        text: `“${r.title}” is a court event — it is created from the docket flow, not edited on the calendar.${r.description ? ` ${r.description}.` : ""}`,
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
    go(d, view, matterFilter);
  };
  const stepDays = view === "month" ? 30 : view === "day" ? 1 : 7;

  // Agenda (mobile): activities on the anchor day only. Read-only
  // blocks (court events) are listed separately, never opened in the
  // edit panel. The day match is the ORG-zone wall date (BUG-1R):
  // `isoDay` uses the runtime's local getters, so a 21:00 Toronto
  // event (02:00 UTC the next day) fell on the anchor day in the
  // browser but the next day in SSR — the agenda lists disagreed and
  // React threw hydration #418 on mobile loads.
  const dayEvents = useMemo(
    () =>
      events
        .filter((e) => !e.resource.isDeadline && !e.resource.readOnly && utcToWallDate(e.start, timezone) === anchor)
        .sort((a, b) => a.start.getTime() - b.start.getTime()),
    [events, anchor, timezone],
  );
  const dayDeadlines = useMemo(
    () => events.filter((e) => e.resource.isDeadline && utcToWallDate(e.start, timezone) === anchor),
    [events, anchor, timezone],
  );
  const dayCourt = useMemo(
    () => events.filter((e) => e.resource.readOnly && !e.resource.isDeadline && utcToWallDate(e.start, timezone) === anchor),
    [events, anchor, timezone],
  );

  return (
    <div>
      {/* Single toolbar row (declutter standard): nav + view switcher +
          matter filter + schedule. Wraps on narrow screens. */}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Button variant="secondary" type="button" onClick={() => shift(-stepDays)}>← Prev</Button>
        <Button variant="secondary" type="button" onClick={() => go(new Date(), view, matterFilter)}>Today</Button>
        <Button variant="secondary" type="button" onClick={() => shift(stepDays)}>Next →</Button>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Calendar view">
          {VIEW_LABELS.map(({ view: v, label }) => (
            <button
              key={v}
              type="button"
              onClick={() => go(anchorDate, v, matterFilter)}
              className={`rounded-full border px-3 py-1 text-[13px] font-medium ${view === v ? "border-[#1d4ed8] bg-[#1d4ed8] text-white" : "border-[#d9dee6] bg-white text-[#1a2233]"}`}
            >
              {label}
            </button>
          ))}
        </div>
        <select
          aria-label="Filter by matter"
          value={matterFilter}
          onChange={(e) => go(anchorDate, view, e.target.value)}
          className="h-10 min-w-0 max-w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]"
        >
          <option value="">All matters</option>
          {matters.map((m) => (
            <option key={m.id} value={m.id}>
              {m.reference} — {m.title}
            </option>
          ))}
        </select>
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
          <Callout tone={notice.tone === "green" ? "green" : "amber"}>{notice.text}</Callout>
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
            view={view}
            date={anchorDate}
            onView={(v) => go(anchorDate, v, matterFilter)}
            onNavigate={(d) => go(d, view, matterFilter)}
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

      {/* Mobile agenda fallback (<600px): tap-to-schedule, no drag. */}
      <div className="min-[600px]:hidden">
        <div className="mb-3 flex items-center justify-between gap-2">
          <Button variant="secondary" type="button" onClick={() => shift(-1)}>← Prev day</Button>
          <span className="font-semibold">{fmtDay(anchorDate)}</span>
          <Button variant="secondary" type="button" onClick={() => shift(1)}>Next day →</Button>
        </div>
        {dayEvents.length === 0 && dayDeadlines.length === 0 && dayCourt.length === 0 ? (
          <p className="rounded-[8px] border border-dashed border-[#d9dee6] bg-white px-4 py-6 text-center text-[15px] text-[#5b6577]">
            Nothing scheduled on {fmtDay(anchorDate)}.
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
                <span className="font-semibold">Court: {e.title}</span>
                <span className="block text-[13px] text-[#5b6577]">
                  {e.allDay ? "All day" : `${fmtTimeInZone(e.start, timezone)}–${fmtTimeInZone(e.end, timezone)}`}
                  {e.resource.matterReference ? ` · ${e.resource.matterReference}` : ""}
                  {e.resource.description ? ` · ${e.resource.description}` : ""}
                </span>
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
              + Schedule on {fmtDay(anchorDate)}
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
        />
      )}
    </div>
  );
}

// ---------- Scheduling panel (create / edit) ----------

function SchedulePanel({
  panel,
  matters,
  users,
  timezone,
  onClose,
  onSaved,
}: {
  panel: Exclude<PanelState, null>;
  matters: CalendarMatterOption[];
  users: CalendarUserOption[];
  timezone: string;
  onClose: () => void;
  onSaved: (message: string, warnings?: { kind: string; message: string }[]) => void;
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
          <Button type="button" variant="secondary" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
        </div>

        {isEdit && initial && (
          <div className="mt-6 border-t border-[#d9dee6] pt-4">
            <p className="mb-2 text-[13px] font-semibold text-[#5b6577]">More actions</p>
            <div className="flex flex-wrap gap-2">
              {initial.status === "scheduled" && (
                <Button type="button" variant="secondary" disabled={saving} onClick={() => act(completeActivityAction)}>
                  Mark complete
                </Button>
              )}
              {initial.status === "completed" && (
                <Button type="button" variant="secondary" disabled={saving} onClick={() => act(reopenActivityAction)}>
                  Reopen — mark scheduled again
                </Button>
              )}
              <Button type="button" variant="secondary" disabled={saving} onClick={() => act(duplicateActivityAction)}>
                Duplicate
              </Button>
              {initial.status === "scheduled" && (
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
                    ? initial.status === "completed"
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
