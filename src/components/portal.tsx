// OneDocket Phase 4e — shared portal UI bits.
//
// The portal is deliberately plain: one screen, one purpose, plain
// words. Status is always a labelled pill, never colour alone.
// Figures are always the derived values the service returns.
import { Pill } from "@/components/ui/primitives";
import { fmtDateLong } from "@/lib/access";

export function MatterStatusPill({ status }: { status: string }) {
  if (status === "open") return <Pill tone="green">Open</Pill>;
  if (status === "closed") return <Pill tone="info">Closed</Pill>;
  return <Pill tone="amber">Reopened</Pill>;
}

export function DocketStatusPill({ status }: { status: string }) {
  if (status === "completed") return <Pill tone="green">Completed</Pill>;
  if (status === "confirmed") return <Pill tone="info">Confirmed</Pill>;
  if (status === "pending-confirmation") return <Pill tone="amber">Awaiting confirmation</Pill>;
  return <Pill tone="amber">Suggested</Pill>;
}

/** Progress bar with the numbers in words. Null pct (no tasks) reads
 *  "No tasks yet" — never 0%. */
export function ProgressBar({ done, total, pct }: { done: number; total: number; pct: number | null }) {
  if (total === 0) return <span className="text-[#5b6577]">No tasks yet</span>;
  return (
    <span className="block">
      <span className="mb-1 block h-2 w-full overflow-hidden rounded-full bg-[#e6e9ee]">
        <span className="block h-full rounded-full bg-[#1d4ed8]" style={{ width: `${pct ?? 0}%` }} />
      </span>
      <span className="text-[13px] text-[#5b6577]">
        {done} of {total} tasks done{ pct !== null ? ` · ${pct}%` : "" }
      </span>
    </span>
  );
}

/** The plain-words note on every portal page: the portal reports
 *  what is in the file; it never advises. */
export function PortalNote() {
  return (
    <p className="mt-6 text-[13px] text-[#5b6577]">
      This portal shows your case as it stands in the firm&apos;s file. It is not legal advice — for questions about
      your case, contact your lawyer.
    </p>
  );
}

/** Date + time for a calendar activity, in the firm's timezone
 *  (activities are stored as UTC instants; the wall time is what the
 *  client was told). */
export function formatActivityTime(d: Date, timeZone: string): string {
  const date = fmtDateLong(d);
  const time = new Intl.DateTimeFormat("en-CA", { hour: "numeric", minute: "2-digit", timeZone }).format(d);
  return `${date} · ${time}`;
}
