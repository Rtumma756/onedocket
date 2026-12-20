// SecurCase Phase 4e — shared portal UI bits.
//
// The portal is deliberately plain: one screen, one purpose, plain
// words. Status is always a labelled pill, never colour alone.
// Figures are always the derived values the service returns.
import { Pill } from "@/components/ui/primitives";
import { fmtDateLong } from "@/lib/access";

export function MatterStatusPill({ status }: { status: string }) {
  if (status === "open") return <Pill tone="green">Open</Pill>;
  if (status === "closed") return <Pill tone="info">Closed</Pill>;
  if (status === "conflict_quarantine") return <Pill tone="amber">Conflict quarantine</Pill>;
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

/** Intake stage pill — client-facing label only, never the internal stage. */
export function IntakeStagePill({ stage }: { stage: string }) {
  const label =
    stage === "submitted" ? "Received"
    : stage === "in_review" ? "Under review"
    : stage === "accepted" ? "Accepted"
    : stage === "declined" ? "Not accepted"
    : stage === "matter_created" ? "Case open"
    : stage === "draft" ? "Draft"
    : "Setting up your case";
  const tone = stage === "declined" ? "red" : stage === "matter_created" || stage === "accepted" ? "green" : "amber";
  return <Pill tone={tone as "red" | "green" | "amber"}>{label}</Pill>;
}

/** Request status pill — plain words, never colour alone. */
export function RequestStatusPill({ status, overdue }: { status: string; overdue?: boolean }) {
  if (status === "completed") return <Pill tone="green">Completed</Pill>;
  if (status === "submitted") return <Pill tone="info">Submitted — waiting for review</Pill>;
  if (status === "cancelled") return <Pill tone="info">No longer needed</Pill>;
  if (overdue) return <Pill tone="amber">Overdue</Pill>;
  return <Pill tone="amber">Open</Pill>;
}

/** Next Best Action — one line, derived (spec §7.1). */
export function NextBestAction({ text, href }: { text: string; href: string }) {
  return (
    <div className="rounded-[8px] border border-[#d9dee6] bg-[#eef4ff] px-4 py-3 text-[15px]">
      <strong>Next best action: </strong>
      <a href={href}>{text}</a>
    </div>
  );
}

/** Updates feed — client-safe records only, fixed templates (spec §7.1). */
export function UpdatesFeed({ entries }: { entries: { kind: string; text: string; at: Date; href: string }[] }) {
  if (entries.length === 0) {
    return <p className="mt-2 text-[15px] text-[#5b6577]">No updates yet — your lawyer will post one when there is news.</p>;
  }
  return (
    <ul className="mt-2 divide-y divide-[#d9dee6]">
      {entries.map((e, i) => (
        <li key={i} className="py-2 text-[15px]">
          <a href={e.href}>{e.text}</a>
          <div className="text-[13px] text-[#5b6577]">{fmtDateLong(e.at)}</div>
        </li>
      ))}
    </ul>
  );
}
