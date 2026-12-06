// OneDocket finance engine — merged single copy of DocketCA finance.js
// (301 lines) and EasyLaw finance.js (333 lines). Audit §3.1 merge:
//   - ADOPTED from EasyLaw: entryBilling default (Unbilled until a bill is
//     actually generated) + entryStatusKey + custom categories +
//     summarizeBI fixes (Billed counts only Paid/Invoiced; utilisation =
//     recorded / total hours) + forecastRunway anchored to local midnight.
//   - ADOPTED from DocketCA: round2h, entryRate / entryRateSource, todayTime.
//   - DocketCA's finance record shape (nested per-matter finance object)
//     is DELETED, not adapted: this engine works on EasyLaw's flat arrays
//     (timeEntries, invoices, payments, trustTx) with matterId on each row.
//     ledgerEntries / todayTime / summarizeBI signatures changed to the
//     flat shape accordingly — the change is recorded here, not hidden.
//
// ONE ledger is the source of truth. Every figure derives from time
// entries + invoices + payments + trust transactions:
//   billed + unbilled = total work value
//   budget − billed = budget remaining
//   hours recorded = billed hours + unbilled hours (non-billable excluded)
// Trust balance is tracked SEPARATELY and is never counted toward the fee
// budget. Trust balances are derived ONLY from the trust ledger — no stored
// balance scalar exists anywhere in this engine. All demo figures in CAD.
//
// Behaviour changes vs the two source copies (all deliberate, per audit):
//   1. A Billable entry built by buildTimeEntry now lands as billing
//      "Unbilled" (EasyLaw rule), NOT "Invoiced" (DocketCA's old default).
//      "Invoiced" appears only after a bill is actually generated.
//   2. Rate-error codes are EasyLaw's: "twErrRate" (bad custom rate) and
//      "twErrNoMatterRate" (matter rate requested but none set). DocketCA
//      used "twErrCustomRate" / "twErrMatterRate" for the same failures.
//   3. Stored rateSource values are EasyLaw's capitalised words
//      ("Activity" / "Matter" / "Custom"); DocketCA stored lowercase.
//      entryRateSource() now defaults to "Activity", not "activity".
//   4. Utilisation is recorded / total hours (EasyLaw, 87% on its seed),
//      not billable / total (DocketCA, 63% on the same seed).
//   5. forecastRunway anchors to local midnight, not the live clock
//      (EasyLaw fix for the forecast jitter).
//   6. buildTimeEntry validates the rate AFTER the fee-arrangement check
//      (DocketCA ordering): a fixed-fee / contingency matter never needs
//      a rate, so a rate option that cannot resolve is not an error there.
//   7. summarizeBI rows no longer carry a stored `trust` scalar (derived
//      trust comes from retainerSummary over trustTx).

export const RATES: Record<string, number> = {
  Research: 300, "Court prep": 400, "Client comm": 250, Drafting: 400, Admin: 200,
};
export const CATEGORIES = ["Research", "Court prep", "Client comm", "Drafting", "Admin"];
export const SHORT_LABELS: Record<string, string> = { Research: "Research", "Court prep": "Court", "Client comm": "Client", Drafting: "Drafting", Admin: "Admin" };

export type EntryStatus = "Billable" | "Unbilled" | "Non-billable";

// BUG 3 (4b fix round) — ONE vocabulary for "unbilled", shared by the
// engine, the WIP card, the invoice generator and generateInvoice:
// billable work whose billing state is still "Unbilled". That covers BOTH
// spellings the data carries: newly logged work (billableStatus
// "Billable", billing "Unbilled") AND seeded/legacy work (billableStatus
// "Unbilled", billing "Unbilled"). Non-billable work is never unbilled.
// Filtering on billableStatus === "Billable" alone stranded all seeded
// WIP ($6,650) — the WIP card showed $0 and nothing could be invoiced.
export const UNBILLED_BILLABLE_STATUSES: EntryStatus[] = ["Billable", "Unbilled"];
export function isUnbilledWork(e: { status?: string; billableStatus?: string; billing?: string }): boolean {
  const status = e.status ?? e.billableStatus;
  return e.billing === "Unbilled" && status !== "Non-billable";
}
export type BillingState = "Paid" | "Invoiced" | "Unbilled" | "—";

export interface TimeEntryLike {
  id?: string;
  matterId?: string;
  date: string;
  item?: string;
  category: string;
  hours: number;
  status: EntryStatus;
  billing?: string;
  owner?: string;
  rate?: number;
  rateSource?: string;
  startMin?: number;
  endMin?: number;
  byArrangement?: string;
}

export interface CustomCategory {
  name: string;
  rate: number;
}

export interface CategoryState {
  customCategories?: (CustomCategory | string)[];
}

// Custom categories live on state as {name, rate} objects (older stored
// state may hold plain strings — readers accept both, and loadState
// migrates them).
export function customCategoryObjects(state: CategoryState): CustomCategory[] {
  return (state.customCategories || []).map((c) =>
    typeof c === "object" && c ? { name: String(c.name || ""), rate: Number(c.rate) || 0 } : { name: String(c), rate: 0 })
    .filter((c) => c.name);
}

export function allCategories(state: CategoryState): CustomCategory[] {
  return [...CATEGORIES.map((name) => ({ name, rate: RATES[name] })), ...customCategoryObjects(state)];
}

export function categoryRate(state: CategoryState, name: string): number {
  if (name in RATES) return RATES[name];
  return customCategoryObjects(state).find((c) => c.name === name)?.rate || 0;
}

// The rate an entry was priced at. New entries record it explicitly
// (rate + rateSource); seeded/legacy entries carry no rate field, so
// they resolve to the activity rate — the rate they were priced at.
export function entryRate(e: TimeEntryLike): number {
  if (typeof e.rate === "number" && e.rate > 0) return e.rate;
  return RATES[e.category] || 0;
}

export function entryRateSource(e: TimeEntryLike): string {
  return e.rateSource || "Activity";
}

export function entryDollars(e: TimeEntryLike): number {
  if (e.status === "Non-billable") return 0;
  return entryRate(e) * e.hours;
}

export interface CategoryBucket {
  hours: number;
  dollars: number;
  billed: number;
  unbilled: number;
  nonBillHours: number;
}

export interface FinanceSummary {
  byCat: Record<string, CategoryBucket>;
  billed: number;
  billedHours: number;
  unbilled: number;
  unbilledHours: number;
  nonBillHours: number;
  total: number;
  hours: number;
  remaining: number;
  pct: number;
  budget: number;
  trust: number;
}

// entries: [{date, item, category, hours, status}] — status is one of
// "Billable" | "Unbilled" | "Non-billable".
// `trust` is passed through for display only — it never enters billed,
// unbilled, total, remaining or pct. Callers must pass the DERIVED trust
// balance (retainerSummary over the trust ledger), never a stored scalar.
export function summarizeFinance(entries: TimeEntryLike[], budget: number, trust: number): FinanceSummary {
  const byCat: Record<string, CategoryBucket> = {};
  for (const c of CATEGORIES) byCat[c] = { hours: 0, dollars: 0, billed: 0, unbilled: 0, nonBillHours: 0 };
  // A custom-category entry has no pre-built bucket — lazy-init it, or the
  // first such entry would crash on byCat[e.category].hours.
  const bucket = (c: string): CategoryBucket => (byCat[c] ||= { hours: 0, dollars: 0, billed: 0, unbilled: 0, nonBillHours: 0 });
  let billed = 0, billedHours = 0, unbilled = 0, unbilledHours = 0, nonBillHours = 0;
  for (const e of entries) {
    const d = entryDollars(e);
    if (e.status !== "Non-billable") bucket(e.category).hours += e.hours;
    else bucket(e.category).nonBillHours += e.hours;
    bucket(e.category).dollars += d;
    const b = entryBilling(e);
    if (e.status === "Billable" && (b === "Paid" || b === "Invoiced")) { billed += d; billedHours += e.hours; bucket(e.category).billed += d; }
    else if (e.status === "Unbilled" || (e.status === "Billable" && b === "Unbilled")) { unbilled += d; unbilledHours += e.hours; bucket(e.category).unbilled += d; }
    else { nonBillHours += e.hours; }
  }
  const total = billed + unbilled;
  const hours = billedHours + unbilledHours;
  const remaining = budget - billed;
  const pct = budget > 0 ? Math.round((billed / budget) * 100) : 0;
  return { byCat, billed, billedHours, unbilled, unbilledHours, nonBillHours, total, hours, remaining, pct, budget, trust };
}

export function fmtCAD(n: number): string {
  return "$" + Math.round(n).toLocaleString("en-CA");
}

export function fmtHours(h: number): string {
  return (Math.round(h * 10) / 10).toString().replace(/\.0$/, "") + " h";
}

// Hours are stored as decimals (0.2 h = 12 min). A stored value can
// arrive as a float32-style long decimal (0.20000000298023224) and the
// suggestion input used to render it raw. Round to 2 decimals at every
// render and approval so a user never sees the long form.
export function round2h(h: number): number {
  return Math.round((Number(h) || 0) * 100) / 100;
}

// ---- Shared analytics engine ----
// One ledger per matter feeds every view: financials, ledger, analytics,
// retainer tracking and firm-wide BI. Trust is NEVER revenue or budget.

// Billing state of a billable entry: "Paid" (collected) | "Invoiced" (outstanding) | "Unbilled".
// A billable entry is Unbilled until a bill is actually generated for it —
// the bill-generation flow is the ONLY place that sets "Invoiced". An entry
// must never read "Invoiced" merely because it was logged as billable: that
// overstated Billed and hid the work from the billable-lines list. Entries
// without a stored billing field default to "Unbilled" for the same reason.
export function entryBilling(e: TimeEntryLike): BillingState {
  if (e.status === "Non-billable") return "—";
  return (e.billing as BillingState) || "Unbilled";
}

// Display status of a time entry — ONE vocabulary in every view. A billable
// entry reads its BILLING state, not its status field: freshly logged work
// is "Unbilled", it becomes "Invoiced" only when a bill is actually
// generated for it, and collected work reads "Paid". The status field alone
// ("Billable") never appears as a displayed status — it hid billed work
// behind the word "Billable" in both views. Returns an i18n key.
export function entryStatusKey(e: TimeEntryLike): string {
  if (e.status === "Non-billable") return "nonBillable";
  if (e.status === "Unbilled") return "unbilled";
  const b = entryBilling(e);
  if (b === "Invoiced") return "invoiced";
  if (b === "Paid") return "paid";
  return "unbilled";
}

// ---- Matter-wise time docketing: build a real docket entry ----
// Amounts default to the activity rates (RATES) — the same rates every
// seeded entry uses. A matter's hourlyRate is its standard/reference
// rate, not the amount engine: the seed prices work by activity, so a
// single matter-wide rate would make new entries inconsistent with the
// seeded entries of the same activity.
// The rate is a CHOICE per entry, not a hard rule: the caller passes
// rateOption "Activity" (default — the selected activity's rate),
// "Matter" (the matter's hourlyRate), or "Custom" (customRate, this
// entry only). The resolved rate and its source are recorded on the
// entry (rate, rateSource) so the ledger can show them and an edit
// re-opens with the same choice. Fixed-fee / Contingency matters never
// bill time, so no rate is recorded for them at all.
export interface MatterLike {
  id: string;
  feeArrangement?: string | null;
  hourlyRate?: number | null;
}

export interface BuildTimeEntryInput {
  matter: MatterLike | null;
  category: string | null;
  item: string;
  date: string;
  startMin?: number | null;
  endMin?: number | null;
  durationMin?: number | null;
  owner: string;
  status?: EntryStatus;
  today?: string;
  /** EasyLaw name for the rate choice. Aliased by `rateSource`. */
  rateOption?: string;
  /** DocketCA name for the rate choice ("activity" | "matter" | "custom"). */
  rateSource?: string;
  customRate?: number | null;
  /** The wizard's allowed category list (built-ins + customs). */
  allowedCategories?: string[] | null;
  /** A custom category's rate (read from state by the caller). */
  activityRate?: number | null;
}

export type BuildTimeEntryResult =
  | { ok: true; entry: TimeEntryLike }
  | { ok: false; error: string };

export function buildTimeEntry(input: BuildTimeEntryInput): BuildTimeEntryResult {
  const { matter, category, item, date, startMin, endMin, durationMin, owner, status, today } = input;
  if (!matter) return { ok: false, error: "twErrMatter" };
  if (!category || !(input.allowedCategories || CATEGORIES).includes(category)) return { ok: false, error: "twErrCategory" };
  if (!String(item || "").trim()) return { ok: false, error: "twErrItem" };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) return { ok: false, error: "twErrDate" };
  if (today && date > today) return { ok: false, error: "twErrFutureDate" };
  let minutes: number | null = null;
  if (startMin != null && endMin != null) {
    if (!(endMin > startMin)) return { ok: false, error: "twErrEndAfterStart" };
    minutes = endMin - startMin;
  } else if (durationMin != null) {
    minutes = durationMin;
  } else {
    return { ok: false, error: "twErrDuration" };
  }
  if (!(minutes > 0)) return { ok: false, error: "twErrDuration" };
  const hours = Math.round((minutes / 60) * 100) / 100;
  // Fixed-fee / Contingency matters never bill time: it is recorded as
  // non-billable by arrangement, amount $0 — never silently billed.
  // The arrangement check comes FIRST (DocketCA ordering): a matter that
  // never bills time never needs a rate, so a rate option that cannot
  // resolve is not an error here.
  const byArrangement = matter.feeArrangement && matter.feeArrangement !== "Hourly" ? matter.feeArrangement : null;
  const finalStatus: EntryStatus = byArrangement ? "Non-billable" : (status || "Billable");
  // Resolve the rate choice. Accepts both spellings of the option
  // ("Activity" | "Matter" | "Custom" and lowercase "activity" |
  // "matter" | "custom"). The wizard disables the matter-rate option
  // when the matter has no rate, but the engine still refuses it rather
  // than silently falling back — a wrong rate must never be guessed.
  let rate: number | null = null;
  let source: string | null = null;
  if (!byArrangement) {
    const rawOpt = input.rateOption ?? input.rateSource ?? "activity";
    const opt = String(rawOpt).toLowerCase();
    if (opt === "custom") {
      if (!(input.customRate != null && input.customRate > 0)) return { ok: false, error: "twErrRate" };
      rate = input.customRate; source = "Custom";
    } else if (opt === "matter") {
      if (!(matter.hourlyRate != null && matter.hourlyRate > 0)) return { ok: false, error: "twErrNoMatterRate" };
      rate = matter.hourlyRate; source = "Matter";
    } else {
      // A custom category's rate comes from the caller (it reads state,
      // this engine doesn't) — without it a custom activity priced $0.
      rate = input.activityRate != null ? input.activityRate : (RATES[category] || 0); source = "Activity";
    }
  }
  const entry: TimeEntryLike = {
    id: `te-${Date.now()}`,
    date, item: String(item).trim(), category, hours,
    status: finalStatus, owner,
    // Billable work starts Unbilled — it becomes "Invoiced" only when a
    // bill is generated for it, never at log time (EasyLaw rule).
    billing: finalStatus === "Billable" ? "Unbilled" : finalStatus === "Unbilled" ? "Unbilled" : "—",
  };
  if (rate != null && source != null) { entry.rate = rate; entry.rateSource = source; }
  if (startMin != null && endMin != null) { entry.startMin = startMin; entry.endMin = endMin; }
  if (byArrangement) entry.byArrangement = byArrangement;
  return { ok: true, entry };
}

// Overlap check: same person, same day, overlapping time ranges. A warning,
// never a block — the caller shows it and lets the user confirm anyway.
// Duration-only entries carry no range, so they never overlap.
export function findOverlap(
  entries: TimeEntryLike[],
  { owner, date, startMin, endMin }: { owner: string; date: string; startMin?: number | null; endMin?: number | null },
): TimeEntryLike | null {
  if (startMin == null || endMin == null) return null;
  return entries.find((e) => e.owner === owner && e.date === date && e.startMin != null && e.endMin != null && startMin < (e.endMin as number) && endMin > (e.startMin as number)) || null;
}

// Time Ledger entries across matters, each tagged with its matter — the
// ledger's matter filter (All matters + each matter) reads this.
// Flat-array shape (EasyLaw): entries carry matterId.
export function ledgerEntries(
  entries: TimeEntryLike[],
  matters: { id: string; name: string }[],
  matterId: string,
): (TimeEntryLike & { matterName: string })[] {
  const out: (TimeEntryLike & { matterName: string })[] = [];
  for (const m of matters) {
    if (matterId !== "All" && m.id !== matterId) continue;
    for (const e of entries.filter((x) => x.matterId === m.id)) out.push({ ...e, matterId: m.id, matterName: m.name });
  }
  return out;
}

// Today's logged time across all matters, from the shared ledger —
// the figure the Today screen shows. hours counts every entry logged
// today (any status); dollars counts billable work value only
// (entryDollars is $0 for Non-billable); nonBillHours is named
// separately so the two numbers never silently disagree.
export function todayTime(entries: TimeEntryLike[], todayISO: string): { hours: number; dollars: number; nonBillHours: number; count: number } {
  let hours = 0, dollars = 0, nonBillHours = 0, count = 0;
  for (const e of entries) {
    if (e.date !== todayISO) continue;
    count++;
    hours += e.hours;
    dollars += entryDollars(e);
    if (e.status === "Non-billable") nonBillHours += e.hours;
  }
  return { hours: Math.round(hours * 100) / 100, dollars, nonBillHours: Math.round(nonBillHours * 100) / 100, count };
}

// Possible-duplicate check for an AI-suggested entry against the ledger.
// Exact same date + description is a duplicate; so is the same work
// category with at least two shared content words (e.g. a suggestion
// "Client email review — disclosure documents" against a logged "Client
// email — disclosure"). It is a warning, never a block — the lawyer still
// approves. Stopwords are excluded so generic words alone never match.
const DUP_STOPWORDS = new Set(["the", "a", "an", "and", "or", "of", "to", "for", "with", "on", "re", "le", "la", "les", "de", "des", "du", "et"]);
function contentWords(s: string): string[] {
  return String(s || "").toLowerCase().replace(/[^a-zàâäéèêëîïôöùûüç\s-]/g, " ").split(/[\s-]+/).filter((w) => w.length > 2 && !DUP_STOPWORDS.has(w));
}

export function isPossibleDuplicate(entries: TimeEntryLike[], sg: { date: string; item: string; category: string }): boolean {
  const sgWords = contentWords(sg.item);
  return entries.some((e) => {
    if (e.date === sg.date && (e.item || "").toLowerCase() === String(sg.item).toLowerCase()) return true;
    if (e.category !== sg.category) return false;
    const shared = contentWords(e.item || "").filter((w) => sgWords.includes(w));
    return new Set(shared).size >= 2;
  });
}

export interface FinanceFullSummary extends FinanceSummary {
  collected: number;
  invoiced: number;
  outstanding: number;
  internalCost: number;
  profit: number;
  margin: number;
  costByOwner: Record<string, number>;
}

export function summarizeFinanceFull(
  entries: TimeEntryLike[],
  budget: number,
  trust: number,
  users: { id: string; costRate?: number }[] = [],
): FinanceFullSummary {
  const base = summarizeFinance(entries, budget, trust);
  const costByOwner: Record<string, number> = {};
  let collected = 0, invoiced = 0, internalCost = 0;
  for (const e of entries) {
    const b = entryBilling(e);
    if (b === "Paid") collected += entryDollars(e);
    if (b === "Invoiced") invoiced += entryDollars(e);
    const costRate = (users.find((u) => u.id === e.owner) || {}).costRate || 0;
    internalCost += e.hours * costRate;
    if (e.owner) costByOwner[e.owner] = (costByOwner[e.owner] || 0) + e.hours * costRate;
  }
  const profit = collected - internalCost;
  const margin = collected > 0 ? Math.round((profit / collected) * 100) : 0;
  return { ...base, collected, invoiced, outstanding: invoiced, internalCost, profit, margin, costByOwner };
}

// Average weekly fees over the matter's life (billed $ / span in weeks, min 1 week).
export function avgWeeklyFees(entries: TimeEntryLike[], today: Date = new Date()): number {
  const billed = entries.filter((e) => e.status === "Billable");
  if (!billed.length) return 0;
  const dates = billed.map((e) => e.date).sort();
  const spanDays = Math.max(7, (new Date(dates[dates.length - 1]).getTime() - new Date(dates[0]).getTime()) / 86400000);
  const total = billed.reduce((a, e) => a + entryDollars(e), 0);
  return total / (spanDays / 7);
}

// Retainer depletion forecast. burn = avg weekly fees; Conservative burns 25%
// faster, Optimistic 25% slower. Runway in weeks + projected depletion date.
// Day granularity: the anchor is today's DATE (local midnight), not the live
// clock — anchoring on `new Date()` made the depletion date jitter (and the
// rounded weeks flip near a boundary) minute-to-minute, so the displayed
// forecast changed within a day with no new entries. The depletion date is
// formatted from local parts, never toISOString (UTC would shift the day for
// evening hours in the Americas).
export interface RunwayScenario {
  weeks: number;
  depletion: string;
}

export interface RunwayForecast {
  expected: RunwayScenario | null;
  conservative: RunwayScenario | null;
  optimistic: RunwayScenario | null;
  depletionDate: string | null;
}

export function forecastRunway(remaining: number, avgWeekly: number, today: Date = new Date()): RunwayForecast {
  if (!avgWeekly || avgWeekly <= 0 || remaining <= 0) return { expected: null, conservative: null, optimistic: null, depletionDate: null };
  const day = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const isoLocal = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const mk = (burn: number): RunwayScenario => {
    const weeks = remaining / burn;
    const depletion = new Date(day.getTime() + weeks * 7 * 86400000);
    return { weeks: Math.round(weeks * 10) / 10, depletion: isoLocal(depletion) };
  };
  const expected = mk(avgWeekly);
  return { expected, conservative: mk(avgWeekly * 1.25), optimistic: mk(avgWeekly * 0.75), depletionDate: expected.depletion };
}

export interface TrustTransactionLike {
  type: string;
  amount: number;
}

export function retainerSummary(transactions: TrustTransactionLike[]): { received: number; used: number; balance: number } {
  let received = 0, used = 0;
  for (const t of transactions) {
    if (t.type === "Received" || t.type === "Replenished") received += t.amount;
    if (t.type === "Used") used += t.amount;
  }
  return { received, used, balance: received - used };
}

// ---- Per-matter and firm rollups (flat arrays) ----

export interface InvoiceLike {
  id?: string;
  matterId: string;
  total: number;
  status: string;
}

export interface PaymentLike {
  invoiceId?: string;
  matterId?: string;
  amount: number;
}

export interface MatterFinance extends Omit<FinanceSummary, "trust"> {
  billed: number;
  remaining: number;
  pct: number;
  fixedFeeInvoiced: number;
  collected: number;
  outstanding: number;
  trust: { received: number; used: number; balance: number };
  invoices: InvoiceLike[];
  entries: TimeEntryLike[];
}

// Per-matter billed = billable time dollars (hourly) + fixedFeeInvoiced
// (fixed-fee matters only; their time is Non-billable by arrangement, $0).
// Trust is computed from trustTx only — it never enters billed, collected,
// outstanding or budget figures.
export function matterFinance(
  matter: { id: string; budget: number; feeArrangement?: string | null },
  entries: TimeEntryLike[],
  invoices: InvoiceLike[],
  trustTx: (TrustTransactionLike & { matterId: string })[],
): MatterFinance {
  const matterEntries = entries.filter((e) => e.matterId === matter.id);
  const fin = summarizeFinance(matterEntries, matter.budget, 0);
  const invs = invoices.filter((i) => i.matterId === matter.id);
  const invoiced = invs.filter((i) => i.status === "Sent" || i.status === "Paid");
  const fixedFeeInvoiced = matter.feeArrangement === "Fixed fee"
    ? invoiced.reduce((a, i) => a + i.total, 0) : 0;
  const billed = fin.billed + fixedFeeInvoiced;
  const remaining = matter.budget - billed;
  const pct = matter.budget > 0 ? Math.round((billed / matter.budget) * 100) : 0;
  const collected = invs.filter((i) => i.status === "Paid").reduce((a, i) => a + i.total, 0);
  const outstanding = invs.filter((i) => i.status === "Sent").reduce((a, i) => a + i.total, 0);
  const trust = retainerSummary(trustTx.filter((t) => t.matterId === matter.id));
  return { ...fin, billed, remaining, pct, fixedFeeInvoiced, collected, outstanding, trust, invoices: invs, entries: matterEntries };
}

export interface FirmTotals {
  billed: number;
  unbilled: number;
  totalWorkValue: number;
  recordedHours: number;
  nonBillHours: number;
  totalHours: number;
  utilization: number;
  collected: number;
  outstanding: number;
  invoiced: number;
  paymentsTotal: number;
  trust: { received: number; used: number; balance: number };
}

export function firmTotals(
  matters: { id: string; budget: number; feeArrangement?: string | null }[],
  entries: TimeEntryLike[],
  invoices: InvoiceLike[],
  payments: PaymentLike[],
  trustTx: (TrustTransactionLike & { matterId: string })[],
): FirmTotals {
  let billed = 0, unbilled = 0, recordedHours = 0, nonBillHours = 0;
  for (const m of matters) {
    const f = matterFinance(m, entries, invoices, trustTx);
    billed += f.billed; unbilled += f.unbilled;
    recordedHours += f.hours; nonBillHours += f.nonBillHours;
  }
  const collected = invoices.filter((i) => i.status === "Paid").reduce((a, i) => a + i.total, 0);
  const outstanding = invoices.filter((i) => i.status === "Sent").reduce((a, i) => a + i.total, 0);
  const paymentsTotal = payments.reduce((a, p) => a + p.amount, 0);
  const trust = retainerSummary(trustTx);
  const totalHours = recordedHours + nonBillHours;
  const utilization = totalHours > 0 ? Math.round((recordedHours / totalHours) * 100) : 0;
  return {
    billed, unbilled, totalWorkValue: billed + unbilled,
    recordedHours, nonBillHours, totalHours, utilization,
    collected, outstanding, invoiced: collected + outstanding,
    paymentsTotal, trust,
  };
}

// Firm-wide BI: slice entries across all matters and aggregate.
// slice: { lawyer, practiceArea, category, periodDays, status, billing, matterId }
// Row-level remaining/pct always use the matter's FULL billed figure, never
// the sliced figure — a slice must never change what the budget says.
export interface BISlice {
  lawyer?: string;
  practiceArea?: string;
  category?: string;
  periodDays?: number;
  status?: string;
  billing?: string;
  matterId?: string;
}

export interface BIMatter {
  id: string;
  name?: string;
  client?: string;
  practiceArea?: string;
  budget: number;
  feeArrangement?: string | null;
}

export interface BISummary {
  rows: { matter: BIMatter; billed: number; collected: number; unbilled: number; hours: number; cost: number; remaining: number; pct: number; budget: number }[];
  collected: number;
  invoiced: number;
  outstanding: number;
  unbilled: number;
  utilization: number;
  billableHours: number;
  recordedHours: number;
  totalHours: number;
  internalCost: number;
  profit: number;
  byClient: Record<string, { dollars: number; hours: number }>;
  byLawyer: Record<string, { dollars: number; hours: number }>;
  byArea: Record<string, { dollars: number; hours: number }>;
  byCat: Record<string, { dollars: number; hours: number }>;
}

export function summarizeBI(
  matters: BIMatter[],
  entries: TimeEntryLike[],
  slice: BISlice = {},
  users: { id: string; costRate?: number }[] = [],
): BISummary {
  const days = slice.periodDays || 365;
  const cutoff = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  const rows: BISummary["rows"] = [];
  let collected = 0, invoiced = 0, unbilled = 0, billableHours = 0, recordedHours = 0, totalHours = 0, internalCost = 0;
  const byClient: BISummary["byClient"] = {}, byLawyer: BISummary["byLawyer"] = {}, byArea: BISummary["byArea"] = {}, byCat: BISummary["byCat"] = {};
  const bump = (map: Record<string, { dollars: number; hours: number }>, key: string, dollars: number, hours: number): void => {
    if (!map[key]) map[key] = { dollars: 0, hours: 0 };
    map[key].dollars += dollars; map[key].hours += hours;
  };
  for (const m of matters) {
    const fin = entries.filter((e) => e.matterId === m.id);
    if (slice.matterId && slice.matterId !== "All" && m.id !== slice.matterId) continue;
    if (slice.practiceArea && slice.practiceArea !== "All" && m.practiceArea !== slice.practiceArea) continue;
    const fullBilled = fin.reduce((a, e) => a + ((e.status === "Billable" && (entryBilling(e) === "Paid" || entryBilling(e) === "Invoiced")) ? entryDollars(e) : 0), 0);
    let mBilled = 0, mCollected = 0, mUnbilled = 0, mHours = 0, mCost = 0;
    for (const e of fin) {
      if (e.date < cutoff) continue;
      if (slice.lawyer && slice.lawyer !== "All" && e.owner !== slice.lawyer) continue;
      if (slice.category && slice.category !== "All" && e.category !== slice.category) continue;
      if (slice.status && slice.status !== "All" && e.status !== slice.status) continue;
      if (slice.billing && slice.billing !== "All" && entryBilling(e) !== slice.billing) continue;
      const d = entryDollars(e);
      const costRate = (users.find((u) => u.id === e.owner) || {}).costRate || 0;
      const cost = e.hours * costRate;
      // "Billed" means actually billed: billable work whose billing state
      // is Paid or Invoiced. Billable-but-Unbilled work is NOT billed —
      // it belongs in Unbilled, so Billed + Unbilled = total work value.
      mBilled += (e.status === "Billable" && (entryBilling(e) === "Paid" || entryBilling(e) === "Invoiced")) ? d : 0;
      mCollected += entryBilling(e) === "Paid" ? d : 0;
      mUnbilled += (e.status === "Unbilled" || (e.status === "Billable" && entryBilling(e) === "Unbilled")) ? d : 0;
      mHours += e.hours;
      mCost += cost;
      if (e.status === "Billable") billableHours += e.hours;
      // Recorded hours = billed + unbilled hours; non-billable excluded.
      if (e.status !== "Non-billable") recordedHours += e.hours;
      totalHours += e.hours;
      internalCost += cost;
      collected += entryBilling(e) === "Paid" ? d : 0;
      invoiced += entryBilling(e) === "Invoiced" ? d : 0;
      unbilled += (e.status === "Unbilled" || (e.status === "Billable" && entryBilling(e) === "Unbilled")) ? d : 0;
      bump(byClient, m.client || "—", d, e.hours);
      bump(byLawyer, e.owner || "—", d, e.hours);
      bump(byArea, m.practiceArea || "—", d, e.hours);
      bump(byCat, e.category, d, e.hours);
    }
    rows.push({ matter: m, billed: mBilled, collected: mCollected, unbilled: mUnbilled, hours: mHours, cost: mCost, remaining: m.budget - fullBilled, pct: m.budget > 0 ? Math.round((fullBilled / m.budget) * 100) : 0, budget: m.budget });
  }
  // Utilization = recorded hours / total hours.
  const utilization = totalHours > 0 ? Math.round((recordedHours / totalHours) * 100) : 0;
  return { rows, collected, invoiced, outstanding: invoiced, unbilled, utilization, billableHours, recordedHours, totalHours, internalCost, profit: collected - internalCost, byClient, byLawyer, byArea, byCat };
}
