// OneDocket Phase 4b — Calendar: month / week / day views over the
// firm's deadlines and court events (visible matters only).
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { fmtDateLong } from "@/lib/access";
import { Button, Card, EmptyState, Pill } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { visibleMattersWhere } from "@/lib/access";
import { isApplicableDocketEntry } from "@/lib/services/docket";

export const dynamic = "force-dynamic";

function parseDateParam(s: string | undefined): Date {
  const d = s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T12:00:00`) : new Date();
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

function isoDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function shift(d: Date, days: number): Date {
  const c = new Date(d);
  c.setDate(c.getDate() + days);
  return c;
}

export default async function CalendarPage({ searchParams }: { searchParams: Promise<{ view?: string; date?: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const sp = await searchParams;
  const view = sp.view === "week" || sp.view === "day" ? sp.view : "month";
  const anchor = parseDateParam(sp.date);
  const db = getDb();
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };

  let start: Date;
  let end: Date;
  if (view === "day") {
    start = new Date(anchor); start.setHours(0, 0, 0, 0);
    end = shift(start, 1);
  } else if (view === "week") {
    const dow = anchor.getDay();
    start = shift(anchor, -((dow + 6) % 7)); // Monday
    start.setHours(0, 0, 0, 0);
    end = shift(start, 7);
  } else {
    start = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
    end = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 1);
  }

  const [allEntries, events] = await Promise.all([
    db.docketEntry.findMany({
      where: { matter: visibleMattersWhere(actor), dueAt: { gte: start, lt: end }, status: { not: "completed" } },
      include: {
        matter: { select: { id: true, reference: true, title: true, classification: true } },
        rule: { select: { firmRule: true } },
      },
      orderBy: { dueAt: "asc" },
    }),
    db.courtEvent.findMany({
      where: { matter: visibleMattersWhere(actor), startsAt: { gte: start, lt: end } },
      include: { matter: { select: { id: true, reference: true, title: true } } },
      orderBy: { startsAt: "asc" },
    }),
  ]);

  // Read-time applicability filter (Dec 7 follow-up round 2): the hosted
  // database still holds stale civil-procedure + limitation rows the old
  // seed wrote for non-litigation matters — hide them here, exactly as
  // the matter-detail and docket-list pages do, BEFORE the header count
  // and before any day is rendered, so the count matches what is shown.
  // Per-entry classification: the calendar spans matters of many areas,
  // so each row is checked against its own matter (unlike the
  // single-matter pages, which pass one classification for the list).
  const entries = allEntries.filter((e) => isApplicableDocketEntry(e, e.matter.classification));

  const byDay = new Map<string, { entries: typeof entries; events: typeof events }>();
  const put = (day: string, kind: "entries" | "events", item: never) => {
    const slot = byDay.get(day) ?? { entries: [], events: [] };
    (slot[kind] as never[]).push(item);
    byDay.set(day, slot);
  };
  for (const e of entries) put(isoDay(e.dueAt), "entries", e as never);
  for (const ev of events) put(isoDay(ev.startsAt), "events", ev as never);

  const nav = (d: Date, label: string) => `/app/calendar?view=${view}&date=${isoDay(d)}`;
  const viewLink = (v: string, label: string) => (
    <Link key={v} href={`/app/calendar?view=${v}&date=${isoDay(anchor)}`} className={`rounded-full border px-3 py-1 text-[13px] font-medium hover:no-underline ${view === v ? "border-[#1d4ed8] bg-[#1d4ed8] text-white" : "border-[#d9dee6] bg-white text-[#1a2233]"}`}>
      {label}
    </Link>
  );
  const title =
    view === "day"
      ? fmtDateLong(anchor)
      : view === "week"
        ? `Week of ${fmtDateLong(start)}`
        : anchor.toLocaleDateString("en-CA", { year: "numeric", month: "long" });

  // Month grid: weeks starting Monday.
  const monthDays: Date[] = [];
  if (view === "month") {
    const first = new Date(start);
    const gridStart = shift(first, -((first.getDay() + 6) % 7));
    for (let i = 0; i < 42; i++) monthDays.push(shift(gridStart, i));
  } else {
    for (let d = new Date(start); d < end; d = shift(d, 1)) monthDays.push(new Date(d));
  }

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1>Calendar</h1>
          <p className="text-[#5b6577]">{title} · {entries.length} deadline{entries.length === 1 ? "" : "s"} · {events.length} court event{events.length === 1 ? "" : "s"}</p>
        </div>
        <div className="flex gap-2">
          <Link href={nav(shift(anchor, view === "month" ? -30 : view === "week" ? -7 : -1), "Previous")}><Button variant="secondary" type="button">← Prev</Button></Link>
          <Link href={`/app/calendar?view=${view}&date=${isoDay(new Date())}`}><Button variant="secondary" type="button">Today</Button></Link>
          <Link href={nav(shift(anchor, view === "month" ? 30 : view === "week" ? 7 : 1), "Next")}><Button variant="secondary" type="button">Next →</Button></Link>
        </div>
      </div>

      <div className="mb-4 flex flex-wrap gap-2" role="group" aria-label="Calendar view">
        {viewLink("month", "Month")}
        {viewLink("week", "Week")}
        {viewLink("day", "Day")}
      </div>

      {entries.length === 0 && events.length === 0 ? (
        <EmptyState
          title="Nothing scheduled in this range"
          body="Deadlines and court events appear here as soon as they exist for a matter you can see."
          action={<Link href="/app/docket/new"><Button>+ Add a deadline</Button></Link>}
        />
      ) : view === "month" ? (
        <Card>
          <div className="grid grid-cols-7 gap-1 text-[13px] font-semibold text-[#8a94a6]">
            {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => <div key={d} className="px-1 py-1">{d}</div>)}
          </div>
          <div className="grid grid-cols-7 gap-1">
            {monthDays.map((d) => {
              const slot = byDay.get(isoDay(d));
              const inMonth = d.getMonth() === anchor.getMonth();
              const isToday = isoDay(d) === isoDay(new Date());
              return (
                <Link key={isoDay(d)} href={`/app/calendar?view=day&date=${isoDay(d)}`} className={`min-h-[72px] rounded-[8px] border px-1.5 py-1 hover:no-underline ${inMonth ? "border-[#d9dee6] bg-white" : "border-[#d9dee6] bg-[#f2f4f7]"} ${isToday ? "border-[#1d4ed8] ring-1 ring-[#1d4ed8]" : ""}`}>
                  <div className={`text-[13px] font-semibold ${inMonth ? "text-[#1a2233]" : "text-[#8a94a6]"}`}>{d.getDate()}</div>
                  {slot?.entries.map((e) => (
                    <div key={e.id} className="mt-0.5 truncate rounded bg-[#fdf3d7] px-1 text-[12px] text-[#8a5a00]" title={e.title}>{e.title}</div>
                  ))}
                  {slot?.events.map((ev) => (
                    <div key={ev.id} className="mt-0.5 truncate rounded bg-[#eef1f6] px-1 text-[12px] text-[#3d4b63]" title={ev.title ?? ev.eventType}>{ev.title ?? ev.eventType}</div>
                  ))}
                </Link>
              );
            })}
          </div>
        </Card>
      ) : (
        <Card>
          <ul className="divide-y divide-[#d9dee6]">
            {monthDays.map((d) => {
              const slot = byDay.get(isoDay(d));
              if (!slot) return null;
              return (
                <li key={isoDay(d)} className="py-3">
                  <div className="mb-1 font-semibold">{fmtDateLong(d)}</div>
                  {slot.entries.map((e) => (
                    <div key={e.id} className="py-1 text-[15px]">
                      <Link href={`/app/docket/${e.id}`} className="font-medium">{e.title}</Link>{" "}
                      <Pill tone={e.status === "confirmed" ? "green" : e.status === "completed" ? "info" : "amber"}>{e.status}</Pill>{" "}
                      <span className="text-[13px] text-[#5b6577]">{e.matter.reference}</span>
                    </div>
                  ))}
                  {slot.events.map((ev) => (
                    <div key={ev.id} className="py-1 text-[15px]">
                      <span className="font-medium">{ev.title ?? ev.eventType}</span>{" "}
                      <span className="text-[13px] text-[#5b6577]">
                        {ev.startsAt.toLocaleTimeString("en-CA", { hour: "2-digit", minute: "2-digit" })}
                        {ev.location ? ` · ${ev.location}` : ""} · {ev.matter.reference}
                      </span>
                    </div>
                  ))}
                </li>
              );
            })}
          </ul>
        </Card>
      )}
    </div>
  );
}
