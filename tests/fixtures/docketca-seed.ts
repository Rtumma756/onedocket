// Fixture: a faithful TypeScript copy of the DocketCA source seed's
// finance data (~/workspace/docketca/seed.js, Dec 6 2026) — the three
// matters, their time entries, retainer ledgers and users — used by the
// engine regression tests to re-verify the source assertions under the
// merged engine. Dates are relative to "today", exactly as in the source
// seed (d(offset)). This fixture is test data only; the canonical seed
// the app actually loads lives in prisma/seed-data.ts.
import type { TimeEntryLike } from "../../src/lib/engines/finance";

const d = (offset: number): string => {
  const t = new Date();
  t.setDate(t.getDate() + offset);
  return t.toISOString().slice(0, 10);
};

export const DOCKETCA_USERS = [
  { id: "u-tremblay", name: "A. Tremblay", role: "Lawyer", costRate: 180 },
  { id: "u-patel", name: "J. Patel", role: "Paralegal", costRate: 80 },
  { id: "u-roy", name: "M. Roy", role: "Associate", costRate: 120 },
  { id: "u-singh", name: "S. Singh", role: "Admin", costRate: 60 },
  { id: "u-nair", name: "P. Nair", role: "Law Clerk", costRate: 90 },
];

export const DOCKETCA_MATTERS = [
  {
    id: "m-chen", number: "M-2026-0147", client: "Mei Chen", name: "Chen v. Northview Holdings",
    jur: "ON", triggerDate: d(-18), triggerTime: "15:30", triggerEvent: "Service of statement of claim",
    practiceArea: "Litigation", feeArrangement: "Hourly", hourlyRate: 300, budget: 15000,
  },
  {
    id: "m-patel", number: "M-2026-0152", client: "R. Patel", name: "Patel v. Westcoast Marine Ltd.",
    jur: "BC", triggerDate: d(-15), triggerTime: "11:00", triggerEvent: "Service of notice of civil claim",
    practiceArea: "Maritime", feeArrangement: "Hourly", hourlyRate: 300, budget: 9000,
  },
  {
    id: "m-adeyemi", number: "M-2026-0158", client: "T. Adeyemi", name: "Adeyemi v. Canada (Attorney General)",
    jur: "FC", triggerDate: d(-18), triggerTime: "09:15", triggerEvent: "Service of application record",
    practiceArea: "Administrative", feeArrangement: "Fixed fee", hourlyRate: null, budget: 12000,
  },
];

export interface DocketcaFinance {
  budget: number;
  trust: number;
  retainer: { transactions: { id: string; date: string; type: string; amount: number; note: string }[]; replenishment: { id: string; amount: number; createdAt: string; createdBy: string; status: string; note: string } | null };
  suggested: { id: string; sourceType: string; sourceLabel: string; date: string; item: string; category: string; hours: number; status: string; note?: string }[];
  entries: (TimeEntryLike & { id: string; matterId: string })[];
}

export const DOCKETCA_FINANCE: Record<string, DocketcaFinance> = {
  "m-chen": {
    budget: 15000, trust: 4800,
    retainer: { transactions: [
      { id: "rt-1", date: d(-45), type: "Received", amount: 5000, note: "Initial retainer — trust deposit" },
      { id: "rt-2", date: d(-20), type: "Used", amount: 200, note: "Applied to Invoice INV-1041 — fees" },
    ], replenishment: null },
    suggested: [
      { id: "sg-1", sourceType: "email", sourceLabel: "Email — Re: disclosure (Mei Chen)", date: d(-1), item: "Client email review — disclosure documents", category: "Client comm", hours: 0.2, status: "pending" },
      { id: "sg-2", sourceType: "call", sourceLabel: "Call — Northview counsel (18 min)", date: d(0), item: "Call with opposing counsel — scheduling", category: "Court prep", hours: 0.5, status: "pending" },
      { id: "sg-3", sourceType: "document", sourceLabel: "Document — personal calendar note", date: d(-2), item: "Personal reminder — not a matter task", category: "Admin", hours: 0.3, status: "rejected", note: "Personal activity — excluded" },
    ],
    entries: [
      { id: "te-1", matterId: "m-chen", date: d(-38), item: "Research limitation periods — ON", category: "Research", hours: 4.0, status: "Billable", owner: "u-tremblay", billing: "Paid" },
      { id: "te-2", matterId: "m-chen", date: d(-21), item: "Research Rule 3.01 counting", category: "Research", hours: 4.0, status: "Billable", owner: "u-tremblay", billing: "Paid" },
      { id: "te-3", matterId: "m-chen", date: d(-6), item: "Research case law — summary judgment", category: "Research", hours: 4.0, status: "Billable", owner: "u-roy", billing: "Invoiced" },
      { id: "te-4", matterId: "m-chen", date: d(-1), item: "Research — client call follow-up", category: "Research", hours: 0.5, status: "Unbilled", owner: "u-patel", billing: "Unbilled" },
      { id: "te-5", matterId: "m-chen", date: d(-30), item: "Prepare motion record", category: "Court prep", hours: 3.0, status: "Billable", owner: "u-roy", billing: "Invoiced" },
      { id: "te-6", matterId: "m-chen", date: d(-12), item: "Prepare hearing bundle", category: "Court prep", hours: 3.0, status: "Billable", owner: "u-tremblay", billing: "Invoiced" },
      { id: "te-7", matterId: "m-chen", date: d(-2), item: "Court prep — scheduling", category: "Court prep", hours: 3.0, status: "Unbilled", owner: "u-patel", billing: "Unbilled" },
      { id: "te-8", matterId: "m-chen", date: d(-25), item: "Client call — strategy", category: "Client comm", hours: 2.0, status: "Billable", owner: "u-tremblay", billing: "Paid" },
      { id: "te-9", matterId: "m-chen", date: d(-9), item: "Client email — disclosure", category: "Client comm", hours: 2.0, status: "Billable", owner: "u-patel", billing: "Invoiced" },
      { id: "te-10", matterId: "m-chen", date: d(0), item: "Client meeting — settlement", category: "Client comm", hours: 2.0, status: "Billable", owner: "u-tremblay", billing: "Invoiced" },
      { id: "te-11", matterId: "m-chen", date: d(-18), item: "Draft factum", category: "Drafting", hours: 4.0, status: "Billable", owner: "u-roy", billing: "Invoiced" },
      { id: "te-12", matterId: "m-chen", date: d(-5), item: "Draft affidavit of documents", category: "Drafting", hours: 4.0, status: "Billable", owner: "u-roy", billing: "Paid" },
      { id: "te-13", matterId: "m-chen", date: d(-1), item: "Drafting — internal memo", category: "Drafting", hours: 2.0, status: "Unbilled", owner: "u-patel", billing: "Unbilled" },
      { id: "te-14", matterId: "m-chen", date: d(-14), item: "File organization", category: "Admin", hours: 2.0, status: "Billable", owner: "u-singh", billing: "Invoiced" },
      { id: "te-15", matterId: "m-chen", date: d(-3), item: "Docketing — deadline entry", category: "Admin", hours: 2.0, status: "Billable", owner: "u-singh", billing: "Invoiced" },
      { id: "te-16", matterId: "m-chen", date: d(-1), item: "Admin — conflicts check", category: "Admin", hours: 1.0, status: "Unbilled", owner: "u-singh", billing: "Unbilled" },
      { id: "te-17", matterId: "m-chen", date: d(-1), item: "Admin — firm meeting", category: "Admin", hours: 1.0, status: "Non-billable", owner: "u-singh", billing: "—" },
    ],
  },
  "m-patel": {
    budget: 9000, trust: 2100,
    retainer: { transactions: [
      { id: "rt-b1", date: d(-30), type: "Received", amount: 2500, note: "Initial retainer — trust deposit" },
      { id: "rt-b2", date: d(-12), type: "Used", amount: 400, note: "Applied to Invoice INV-1043 — fees" },
    ], replenishment: null },
    suggested: [
      { id: "sg-b1", sourceType: "email", sourceLabel: "Email — Re: expert report (R. Patel)", date: d(-1), item: "Expert report review — email", category: "Research", hours: 0.2, status: "pending" },
    ],
    entries: [
      { id: "te-b1", matterId: "m-patel", date: d(-20), item: "Research BC limitation periods", category: "Research", hours: 3.0, status: "Billable", owner: "u-roy", billing: "Paid" },
      { id: "te-b2", matterId: "m-patel", date: d(-8), item: "Research expert evidence", category: "Research", hours: 2.0, status: "Billable", owner: "u-roy", billing: "Invoiced" },
      { id: "te-b3", matterId: "m-patel", date: d(-2), item: "Research — damages quantification", category: "Research", hours: 1.0, status: "Unbilled", owner: "u-patel", billing: "Unbilled" },
      { id: "te-b4", matterId: "m-patel", date: d(-11), item: "Draft response to civil claim", category: "Drafting", hours: 3.0, status: "Billable", owner: "u-roy", billing: "Invoiced" },
      { id: "te-b5", matterId: "m-patel", date: d(-1), item: "Drafting — correspondence", category: "Drafting", hours: 1.0, status: "Unbilled", owner: "u-patel", billing: "Unbilled" },
      { id: "te-b6", matterId: "m-patel", date: d(-4), item: "Client call — instructions", category: "Client comm", hours: 2.0, status: "Billable", owner: "u-tremblay", billing: "Paid" },
    ],
  },
  "m-adeyemi": {
    budget: 12000, trust: 0,
    retainer: { transactions: [
      { id: "rt-f1", date: d(-40), type: "Received", amount: 3000, note: "Initial retainer — trust deposit" },
      { id: "rt-f2", date: d(-8), type: "Used", amount: 3000, note: "Applied to Invoice INV-1045 — fees" },
    ], replenishment: { id: "rp-f1", amount: 3000, createdAt: d(-1), createdBy: "u-patel", status: "draft", note: "Retainer depleted — request $3,000 top-up" } },
    suggested: [],
    entries: [
      { id: "te-f1", matterId: "m-adeyemi", date: d(-26), item: "Research judicial review grounds", category: "Research", hours: 4.0, status: "Billable", owner: "u-tremblay", billing: "Paid" },
      { id: "te-f2", matterId: "m-adeyemi", date: d(-10), item: "Research Federal Courts Rules", category: "Research", hours: 4.0, status: "Billable", owner: "u-roy", billing: "Invoiced" },
      { id: "te-f3", matterId: "m-adeyemi", date: d(-15), item: "Draft application record", category: "Drafting", hours: 5.0, status: "Billable", owner: "u-roy", billing: "Paid" },
      { id: "te-f4", matterId: "m-adeyemi", date: d(-2), item: "Drafting — reply submissions", category: "Drafting", hours: 1.0, status: "Unbilled", owner: "u-patel", billing: "Unbilled" },
      { id: "te-f5", matterId: "m-adeyemi", date: d(-7), item: "Court prep — hearing binder", category: "Court prep", hours: 4.0, status: "Billable", owner: "u-tremblay", billing: "Invoiced" },
    ],
  },
};

export const DOCKETCA_ALL_ENTRIES = Object.values(DOCKETCA_FINANCE).flatMap((f) => f.entries);
