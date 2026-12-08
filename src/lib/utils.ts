export function cn(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}

export function fmtMoney(n: number): string {
  return "$" + n.toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function fmtMoneyWhole(n: number): string {
  return "$" + Math.round(n).toLocaleString("en-CA");
}

export function fmtDateLong(d: Date | string, timeZone?: string): string {
  const date = typeof d === "string" ? new Date(d) : d;
  // Same contract as src/lib/access.ts fmtDateLong: no zone keeps the
  // UTC rendering wall dates depend on (stored as UTC midnight);
  // pass a zone only for true instants (see BUG-A2, Dec 7, 2026).
  return timeZone
    ? date.toLocaleDateString("en-CA", { month: "short", day: "numeric", year: "numeric", timeZone })
    : date.toLocaleDateString("en-CA", { month: "short", day: "numeric", year: "numeric" });
}

/** Count label in standard English: "1 matter", "0 matters", "3 deadlines". */
export function plural(count: number, singular: string, pluralForm?: string): string {
  return `${count} ${count === 1 ? singular : pluralForm ?? `${singular}s`}`;
}
