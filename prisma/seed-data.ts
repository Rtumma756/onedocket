// OneDocket canonical seed — ONE seed firm, reconciled under the merged
// finance engine. Pure data (no Prisma dependency) so the engine tests
// import it directly and the Prisma seed script loads the same data.
//
// Merge decisions applied (audit §5.5 reconciliation gate):
//  - M-2026-0147 COLLISION RESOLVED by re-issuing firm-namespaced numbers
//    in the OneDocket registry (per the approved design pack): DocketCA's
//    Chen (M-2026-0147) becomes OD-2026-0147 and EasyLaw's Singh
//    (M-2026-0147) becomes OD-2026-0152. Neither source number survives
//    as-is; the registry is single, so one number can never mean two
//    matters. Rossi OD-2026-0155, Adeyemi OD-2026-0158, Nguyen
//    OD-2026-0161, Patel OD-2026-0163.
//  - TREMBLAY costRate: ONE value — $150 (EasyLaw's). DocketCA had $180.
//    The merged engine is EasyLaw-based, so its costRate is the base.
//  - EasyLaw "Invoiced" RULE applied everywhere: a Billable entry reads
//    "Unbilled" until a bill is generated. DocketCA's Chen seed entries
//    all carry explicit billing fields, so Chen's figures are unchanged
//    under the rule (billed $11,500, unbilled $2,350).
//  - DocketCA's Adeyemi (FC judicial review, T. Adeyemi) is EXCLUDED:
//    its client identity is ambiguous against EasyLaw's Tolu Adeyemi
//    (real estate purchase) and it would double-count the Adeyemi name.
//    Its trust-depleted pattern is preserved by the Chen/Patel retainers.
//  - Finance shape is EasyLaw's flat arrays + derived trust. DocketCA's
//    nested per-matter finance object and its stored `trust` scalar are
//    deleted, not adapted. Trust balances below are DERIVED from the
//    trustTx list (retainerSummary), never stored.
//
// EXPECTED figures (asserted by tests/engines.test.ts and by the seed
// script after loading — if any of these change, the seed is wrong):
//   Billed $29,200 · Unbilled $6,650 · Total work value $35,850
//   Collected $13,400 · Outstanding $15,800 · Invoiced $29,200
//   Trust received $18,500 · used $4,600 · balance $13,900
//   Recorded hours 99.5 · non-billable 8 · total 107.5 · utilisation 93%
//   Per matter: Chen billed 11,500 / unbilled 2,350 / trust 4,800
//               Singh billed 6,600 / unbilled 1,000 / trust 3,000
//               Rossi billed 4,400 / unbilled 600 / trust 2,500
//               Adeyemi billed 3,500 (fixed fee) / unbilled 0 / trust 1,500
//               Nguyen billed 0 / unbilled 2,000 / trust 0
//               Patel billed 3,200 / unbilled 700 / trust 2,100
//
// Dates are relative to the seed date (d(offset)), like both source
// seeds, so the seed never goes stale.
import { buildChart, buildLimitation, isLitigationClassification, iso, addCalDays } from "../src/lib/engines/rules.js";
import { wallTimeToUtc } from "../src/lib/timezone.js";
import type { TimeEntryLike, TrustTransactionLike } from "../src/lib/engines/finance.js";

// Deterministic UUID v5 (SHA-1) for a seed id. The Prisma schema stores
// ids as UUIDs (@db.Uuid), so the canonical seed's human-readable ids
// ("m-chen", "u-tremblay", ...) are mapped to stable UUIDs at load time.
// The readable name stays in the code; the database gets a real UUID.
// Same input -> same UUID on every run, so the seed stays idempotent.
import { createHash } from "node:crypto";
export function seedUuid(name: string): string {
  const h = createHash("sha1").update(`onedocket-seed:${name}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}


export const SEED_ORG = {
  id: seedUuid("org-harbour-law"),
  name: "Harbour Law LLP",
  province: "ON",
  timezone: "America/Toronto",
};

export const SEED_USERS = [
  // Firm Owner — the only seed user who can export the audit log (the
  // export gate allows Firm Owner / Managing Partner only). Without a
  // seed user in one of those roles the export workflow is unreachable
  // with the seed as shipped (QA Bug 3, Phase 4a fix round).
  // Demo avatars: free DiceBear illustrated avatars (api.dicebear.com,
  // no key), computed per name at render time by src/lib/avatar.ts —
  // never stored. Real photos would need a User photo column first;
  // there is none (see schema).
  { id: seedUuid("u-whitfield"), name: "A. Whitfield", email: "whitfield@harbourlaw.example", role: "Firm Owner", initials: "AW", costRate: 150 },
  { id: seedUuid("u-tremblay"), name: "A. Tremblay", email: "tremblay@harbourlaw.example", role: "Lawyer", initials: "AT", costRate: 150 },
  { id: seedUuid("u-patel"), name: "J. Patel", email: "patel@harbourlaw.example", role: "Paralegal", initials: "JP", costRate: 90 },
  { id: seedUuid("u-nair"), name: "P. Nair", email: "nair@harbourlaw.example", role: "Law Clerk", initials: "PN", costRate: 90 },
  // DocketCA's "Associate" maps to Lawyer in the OneDocket role set.
  { id: seedUuid("u-roy"), name: "M. Roy", email: "roy@harbourlaw.example", role: "Lawyer", initials: "MR", costRate: 120 },
  // DocketCA's "Admin" maps to Legal Assistant in the OneDocket role set.
  { id: seedUuid("u-singh"), name: "S. Singh", email: "singh@harbourlaw.example", role: "Legal Assistant", initials: "SS", costRate: 60 },
  // Phase 4c fix round — an UNENROLLED Lawyer demo user with a matter
  // assigned, so future UAT can sign in as a lawyer and see a matter
  // without enrolling anyone else first. Participant (not responsible
  // lawyer) on the Chen matter only — no new matter, no new time
  // entries, no figure changes. Added by seed.ts as an extra
  // participant on OD-2026-0147 with the permissions below.
  { id: seedUuid("u-anand"), name: "A. Anand", email: "anand@harbourlaw.example", role: "Lawyer", initials: "AA", costRate: 120 },
  // Phase 4e — CLIENT demo users (External Client role). Each is a
  // MatterParticipant on their OWN matter only (see seed.ts), with
  // matters.read + documents.read + financials.read — so the portal
  // shows them exactly their own matters, shared documents and
  // retainer/invoice figures, and nothing of any other client. They
  // are NOT firm users, so sign-in never forces MFA enrolment. Their
  // emails match the Client records for the matters they own.
  { id: seedUuid("u-meichen"), name: "Mei Chen", email: "mei.chen@example.ca", role: "External Client", initials: "MC", costRate: 0 },
  { id: seedUuid("u-hsingh"), name: "Harpreet Singh", email: "harpreet.singh@example.ca", role: "External Client", initials: "HS", costRate: 0 },
];

function d(offset: number): string {
  return iso(addCalDays(new Date(), offset));
}

/** Wall time in the org zone, `offset` days from the seed date, as the
 *  UTC instant to store (Phase 4d seed activities). */
function w(offset: number, time: string): string {
  return wallTimeToUtc(`${d(offset)}T${time}`, SEED_ORG.timezone).toISOString();
}

/** Weekday (SU/MO/…) of a seed date in the org zone — for the weekly
 *  recurrence rule, which must name the weekday the series starts on. */
function weekdayName(offset: number): string {
  const days = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
  const wd = new Intl.DateTimeFormat("en-US", { timeZone: SEED_ORG.timezone, weekday: "short" })
    .format(new Date(`${d(offset)}T12:00:00Z`));
  return days[["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(wd)];
}

export interface SeedMatter {
  id: string;
  reference: string;
  clientId: string;
  title: string;
  classification: string;
  jurisdiction: string;
  court: string;
  fileNumber: string | null;
  responsibleLawyerId: string;
  stage: string;
  status: string;
  feeArrangement: string;
  budget: number;
  fixedFee: number;
  hourlyRate: number | null;
  triggerEvent: string;
  triggerDate: string;
  triggerTime: string;
  notes: string;
}

export interface SeedInvoice {
  id: string;
  number: string;
  matterId: string;
  date: string;
  dueDate: string;
  status: string; // Sent | Paid | draft
  lines: { timeEntryId?: string; expenseEntryId?: string; description: string; amount: number }[];
  total: number;
}

export interface SeedPayment {
  id: string;
  invoiceId: string;
  matterId: string;
  date: string;
  amount: number;
  method: string;
}

export interface SeedTrustTx extends TrustTransactionLike {
  id: string;
  matterId: string;
  clientId: string;
  date: string;
  note: string;
  createdById: string;
}

export interface CanonicalSeed {
  organization: typeof SEED_ORG;
  users: typeof SEED_USERS;
  clients: { id: string; type: string; name: string; email: string; phone: string; conflictCheckStatus: string }[];
  contacts: { id: string; clientId: string; name: string; role: string; email: string; phone: string }[];
  matters: SeedMatter[];
  timeEntries: (TimeEntryLike & { id: string; matterId: string })[];
  expenseEntries: { id: string; matterId: string; date: string; item: string; amount: number; status: string }[];
  invoices: SeedInvoice[];
  payments: SeedPayment[];
  trustTx: SeedTrustTx[];
  deadlines: {
    id: string;
    matterId: string;
    lineId: string | null;
    title: string;
    date: string;
    source: string;
    rule: string;
    ruleVersion: string | null;
    status: string;
    critical: boolean;
    clientVisible: boolean;
    calculation: unknown;
    discoveryDate: string | null;
  }[];
  // Phase 4d — seeded time blocks (one of each shape the acceptance
  // list needs: 30-min call, 3-hour drafting, all-day prep, 3-day
  // trial, court appearance, weekly recurring review). Dates are
  // relative to the seed date, so they always land in the coming week.
  calendarActivities: {
    id: string;
    matterId: string;
    title: string;
    startsAt: string;
    endsAt: string;
    allDay: boolean;
    category: string;
    description: string | null;
    assigneeId: string | null;
    recurrenceRule: string | null;
  }[];
  // Phase 4e — seeded documents. A mix of client-visible and internal
  // so the portal has something real to show AND something to prove it
  // hides: the two Statements of Claim and the Engagement Letter are
  // shared (clientVisible true); the internal memo and the draft are
  // internal classifications, so Gate G4 forces clientVisible false and
  // the portal can never show them. Content is short demo text stored
  // as the version's bytes; the portal download serves these bytes.
  documents: {
    id: string;
    matterId: string;
    name: string;
    folder: string;
    classification: string;
    clientVisible: boolean;
    content: string;
    mimeType: string;
  }[];
}

export function buildCanonicalSeed(): CanonicalSeed {
  const clients = [
    { id: seedUuid("c-chen"), type: "individual", name: "Mei Chen", email: "mei.chen@example.ca", phone: "416-555-0147", conflictCheckStatus: "passed" },
    { id: seedUuid("c-singh"), type: "individual", name: "Harpreet Singh", email: "harpreet.singh@example.ca", phone: "416-555-0147", conflictCheckStatus: "passed" },
    { id: seedUuid("c-rossi"), type: "individual", name: "Maria Rossi", email: "maria.rossi@example.ca", phone: "416-555-0155", conflictCheckStatus: "passed" },
    { id: seedUuid("c-adeyemi"), type: "individual", name: "Tolu Adeyemi", email: "tolu.adeyemi@example.ca", phone: "647-555-0151", conflictCheckStatus: "passed" },
    { id: seedUuid("c-nguyen"), type: "individual", name: "Linh Nguyen", email: "linh.nguyen@example.ca", phone: "905-555-0160", conflictCheckStatus: "passed" },
    { id: seedUuid("c-patel"), type: "individual", name: "R. Patel", email: "r.patel@example.ca", phone: "416-555-0162", conflictCheckStatus: "passed" },
  ];

  const contacts = [
    { id: seedUuid("ct-oconnor"), clientId: seedUuid("c-singh"), name: "Dana O'Connor", role: "Opposing counsel", email: "dana.oconnor@example.ca", phone: "416-555-0180" },
    { id: seedUuid("ct-maple"), clientId: seedUuid("c-singh"), name: "Maple Developments Ltd.", role: "Other", email: "info@mapledev.example.ca", phone: "416-555-0190" },
  ];

  const matters: SeedMatter[] = [
    {
      id: seedUuid("m-chen"), reference: "OD-2026-0147", clientId: seedUuid("c-chen"),
      title: "Chen v. Northview Holdings", classification: "Civil litigation",
      jurisdiction: "ON", court: "Ontario Superior Court of Justice", fileNumber: "CV-26-00147",
      responsibleLawyerId: seedUuid("u-tremblay"), stage: "Discovery — affidavit stage", status: "open",
      feeArrangement: "Hourly", budget: 15000, fixedFee: 0, hourlyRate: 300,
      triggerEvent: "Service of statement of claim", triggerDate: d(-18), triggerTime: "15:30",
      notes: "Contract dispute. Defence served Nov 28; affidavit due Dec 18.",
    },
    {
      id: seedUuid("m-singh"), reference: "OD-2026-0152", clientId: seedUuid("c-singh"),
      title: "Singh v. Maple Developments", classification: "Civil litigation",
      jurisdiction: "ON", court: "Ontario Superior Court of Justice", fileNumber: null,
      responsibleLawyerId: seedUuid("u-tremblay"), stage: "Discovery", status: "open",
      feeArrangement: "Hourly", budget: 20000, fixedFee: 0, hourlyRate: 350,
      triggerEvent: "Service of statement of claim", triggerDate: d(-18), triggerTime: "15:30",
      notes: "Slip-and-fall claim against the developer. Opposing counsel: Dana O'Connor.",
    },
    {
      id: seedUuid("m-rossi"), reference: "OD-2026-0155", clientId: seedUuid("c-rossi"),
      title: "Rossi — Separation Agreement", classification: "Family",
      jurisdiction: "ON", court: "Ontario Superior Court of Justice", fileNumber: null,
      responsibleLawyerId: seedUuid("u-tremblay"), stage: "Negotiation", status: "open",
      feeArrangement: "Hourly", budget: 8000, fixedFee: 0, hourlyRate: 300,
      triggerEvent: "Initial client consultation", triggerDate: d(-9), triggerTime: "10:00",
      notes: "Separation agreement; support figures under discussion.",
    },
    {
      id: seedUuid("m-adeyemi"), reference: "OD-2026-0158", clientId: seedUuid("c-adeyemi"),
      title: "Adeyemi — Real Estate Purchase", classification: "Real estate",
      jurisdiction: "ON", court: "—", fileNumber: null,
      responsibleLawyerId: seedUuid("u-tremblay"), stage: "Closing", status: "open",
      feeArrangement: "Fixed fee", budget: 3500, fixedFee: 3500, hourlyRate: null,
      triggerEvent: "Agreement of purchase and sale signed", triggerDate: d(-12), triggerTime: "11:00",
      notes: "Residential purchase, closing in two weeks. Fixed fee $3,500.",
    },
    {
      id: seedUuid("m-nguyen"), reference: "OD-2026-0161", clientId: seedUuid("c-nguyen"),
      title: "Nguyen — Incorporation", classification: "Corporate",
      jurisdiction: "ON", court: "—", fileNumber: null,
      responsibleLawyerId: seedUuid("u-patel"), stage: "Filing", status: "open",
      feeArrangement: "Contingency", budget: 0, fixedFee: 0, hourlyRate: null,
      triggerEvent: "Engagement letter signed", triggerDate: d(-5), triggerTime: "09:00",
      notes: "New corporation; fee payable on completion. No fee budget.",
    },
    {
      id: seedUuid("m-patel"), reference: "OD-2026-0163", clientId: seedUuid("c-patel"),
      title: "Patel v. Westcoast Marine Ltd.", classification: "Maritime",
      jurisdiction: "BC", court: "BC Supreme Court", fileNumber: null,
      responsibleLawyerId: seedUuid("u-roy"), stage: "Discovery", status: "open",
      feeArrangement: "Hourly", budget: 9000, fixedFee: 0, hourlyRate: 300,
      triggerEvent: "Service of notice of civil claim", triggerDate: d(-15), triggerTime: "11:00",
      notes: "Maritime claim. BC rule set applies.",
    },
  ];

  // Time entries — priced by activity rate (finance RATES), never by a
  // matter-wide rate. Status Billable/Unbilled/Non-billable; billing
  // Paid/Invoiced/Unbilled/—. Fixed-fee and Contingency time is recorded
  // Non-billable by arrangement ($0) — never silently billed.
  const timeEntries: (TimeEntryLike & { id: string; matterId: string })[] = [
    // Chen (DocketCA): billed 11,500, unbilled 2,350, hours 42.5, non-billable 1
    { id: seedUuid("te-1"), matterId: seedUuid("m-chen"), date: d(-38), item: "Research limitation periods — ON", category: "Research", hours: 4.0, status: "Billable", billing: "Paid", owner: seedUuid("u-tremblay") },
    { id: seedUuid("te-2"), matterId: seedUuid("m-chen"), date: d(-21), item: "Research Rule 3.01 counting", category: "Research", hours: 4.0, status: "Billable", billing: "Paid", owner: seedUuid("u-tremblay") },
    { id: seedUuid("te-3"), matterId: seedUuid("m-chen"), date: d(-6), item: "Research case law — summary judgment", category: "Research", hours: 4.0, status: "Billable", billing: "Invoiced", owner: seedUuid("u-roy") },
    { id: seedUuid("te-4"), matterId: seedUuid("m-chen"), date: d(-1), item: "Research — client call follow-up", category: "Research", hours: 0.5, status: "Unbilled", billing: "Unbilled", owner: seedUuid("u-patel") },
    { id: seedUuid("te-5"), matterId: seedUuid("m-chen"), date: d(-30), item: "Prepare motion record", category: "Court prep", hours: 3.0, status: "Billable", billing: "Invoiced", owner: seedUuid("u-roy") },
    { id: seedUuid("te-6"), matterId: seedUuid("m-chen"), date: d(-12), item: "Prepare hearing bundle", category: "Court prep", hours: 3.0, status: "Billable", billing: "Invoiced", owner: seedUuid("u-tremblay") },
    { id: seedUuid("te-7"), matterId: seedUuid("m-chen"), date: d(-2), item: "Court prep — scheduling", category: "Court prep", hours: 3.0, status: "Unbilled", billing: "Unbilled", owner: seedUuid("u-patel") },
    { id: seedUuid("te-8"), matterId: seedUuid("m-chen"), date: d(-25), item: "Client call — strategy", category: "Client comm", hours: 2.0, status: "Billable", billing: "Paid", owner: seedUuid("u-tremblay") },
    { id: seedUuid("te-9"), matterId: seedUuid("m-chen"), date: d(-9), item: "Client email — disclosure", category: "Client comm", hours: 2.0, status: "Billable", billing: "Invoiced", owner: seedUuid("u-patel") },
    { id: seedUuid("te-10"), matterId: seedUuid("m-chen"), date: d(0), item: "Client meeting — settlement", category: "Client comm", hours: 2.0, status: "Billable", billing: "Invoiced", owner: seedUuid("u-tremblay") },
    { id: seedUuid("te-11"), matterId: seedUuid("m-chen"), date: d(-18), item: "Draft factum", category: "Drafting", hours: 4.0, status: "Billable", billing: "Invoiced", owner: seedUuid("u-roy") },
    { id: seedUuid("te-12"), matterId: seedUuid("m-chen"), date: d(-5), item: "Draft affidavit of documents", category: "Drafting", hours: 4.0, status: "Billable", billing: "Paid", owner: seedUuid("u-roy") },
    { id: seedUuid("te-13"), matterId: seedUuid("m-chen"), date: d(-1), item: "Drafting — internal memo", category: "Drafting", hours: 2.0, status: "Unbilled", billing: "Unbilled", owner: seedUuid("u-patel") },
    { id: seedUuid("te-14"), matterId: seedUuid("m-chen"), date: d(-14), item: "File organization", category: "Admin", hours: 2.0, status: "Billable", billing: "Invoiced", owner: seedUuid("u-singh") },
    { id: seedUuid("te-15"), matterId: seedUuid("m-chen"), date: d(-3), item: "Docketing — deadline entry", category: "Admin", hours: 2.0, status: "Billable", billing: "Invoiced", owner: seedUuid("u-singh") },
    { id: seedUuid("te-16"), matterId: seedUuid("m-chen"), date: d(-1), item: "Admin — conflicts check", category: "Admin", hours: 1.0, status: "Unbilled", billing: "Unbilled", owner: seedUuid("u-singh") },
    { id: seedUuid("te-17"), matterId: seedUuid("m-chen"), date: d(-1), item: "Admin — firm meeting", category: "Admin", hours: 1.0, status: "Non-billable", billing: "—", owner: seedUuid("u-singh") },
    // Singh (EasyLaw): billed 6,600, unbilled 1,000, hours 23, non-billable 2
    { id: seedUuid("te-0147-1"), matterId: seedUuid("m-singh"), date: d(-14), item: "Legal research — occupiers' liability and limitation issues", category: "Research", hours: 10, status: "Billable", billing: "Invoiced", owner: seedUuid("u-tremblay") },
    { id: seedUuid("te-0147-2"), matterId: seedUuid("m-singh"), date: d(-11), item: "Court prep — case conference brief", category: "Court prep", hours: 5, status: "Billable", billing: "Paid", owner: seedUuid("u-tremblay") },
    { id: seedUuid("te-0147-3"), matterId: seedUuid("m-singh"), date: d(-8), item: "Drafting — affidavit of documents", category: "Drafting", hours: 4, status: "Billable", billing: "Invoiced", owner: seedUuid("u-patel") },
    { id: seedUuid("te-0147-4"), matterId: seedUuid("m-singh"), date: d(-3), item: "Client call — settlement authority", category: "Client comm", hours: 4, status: "Unbilled", billing: "Unbilled", owner: seedUuid("u-tremblay") },
    { id: seedUuid("te-0147-5"), matterId: seedUuid("m-singh"), date: d(-2), item: "File admin — organize disclosure", category: "Admin", hours: 2, status: "Non-billable", billing: "—", owner: seedUuid("u-nair") },
    // Rossi (EasyLaw): billed 4,400, unbilled 600, hours 16
    { id: seedUuid("te-0155-1"), matterId: seedUuid("m-rossi"), date: d(-12), item: "Drafting — separation agreement, first draft", category: "Drafting", hours: 6, status: "Billable", billing: "Invoiced", owner: seedUuid("u-tremblay") },
    { id: seedUuid("te-0155-2"), matterId: seedUuid("m-rossi"), date: d(-6), item: "Client meeting — support and property figures", category: "Client comm", hours: 8, status: "Billable", billing: "Paid", owner: seedUuid("u-tremblay") },
    { id: seedUuid("te-0155-3"), matterId: seedUuid("m-rossi"), date: d(-1), item: "Research — spousal support guidelines", category: "Research", hours: 2, status: "Unbilled", billing: "Unbilled", owner: seedUuid("u-patel") },
    // Adeyemi (EasyLaw, fixed fee): time Non-billable by arrangement, $0, 5 h
    { id: seedUuid("te-0151-1"), matterId: seedUuid("m-adeyemi"), date: d(-10), item: "Research — title and off-title searches", category: "Research", hours: 3, status: "Non-billable", billing: "—", owner: seedUuid("u-patel"), byArrangement: "Fixed fee" },
    { id: seedUuid("te-0151-2"), matterId: seedUuid("m-adeyemi"), date: d(-7), item: "Drafting — requisitions and closing documents", category: "Drafting", hours: 2, status: "Non-billable", billing: "—", owner: seedUuid("u-patel"), byArrangement: "Fixed fee" },
    // Nguyen (EasyLaw, contingency): unbilled 2,000, hours 6
    { id: seedUuid("te-0160-1"), matterId: seedUuid("m-nguyen"), date: d(-4), item: "Research — incorporation and share structure", category: "Research", hours: 4, status: "Unbilled", billing: "Unbilled", owner: seedUuid("u-patel") },
    { id: seedUuid("te-0160-2"), matterId: seedUuid("m-nguyen"), date: d(-2), item: "Drafting — articles of incorporation", category: "Drafting", hours: 2, status: "Unbilled", billing: "Unbilled", owner: seedUuid("u-nair") },
    // Patel BC (DocketCA): billed 3,200, unbilled 700, hours 12
    { id: seedUuid("te-b1"), matterId: seedUuid("m-patel"), date: d(-20), item: "Research BC limitation periods", category: "Research", hours: 3.0, status: "Billable", billing: "Paid", owner: seedUuid("u-roy") },
    { id: seedUuid("te-b2"), matterId: seedUuid("m-patel"), date: d(-8), item: "Research expert evidence", category: "Research", hours: 2.0, status: "Billable", billing: "Invoiced", owner: seedUuid("u-roy") },
    { id: seedUuid("te-b3"), matterId: seedUuid("m-patel"), date: d(-2), item: "Research — damages quantification", category: "Research", hours: 1.0, status: "Unbilled", billing: "Unbilled", owner: seedUuid("u-patel") },
    { id: seedUuid("te-b4"), matterId: seedUuid("m-patel"), date: d(-11), item: "Draft response to civil claim", category: "Drafting", hours: 3.0, status: "Billable", billing: "Invoiced", owner: seedUuid("u-roy") },
    { id: seedUuid("te-b5"), matterId: seedUuid("m-patel"), date: d(-1), item: "Drafting — correspondence", category: "Drafting", hours: 1.0, status: "Unbilled", billing: "Unbilled", owner: seedUuid("u-patel") },
    { id: seedUuid("te-b6"), matterId: seedUuid("m-patel"), date: d(-4), item: "Client call — instructions", category: "Client comm", hours: 2.0, status: "Billable", billing: "Paid", owner: seedUuid("u-tremblay") },
  ];

  const expenseEntries = [
    { id: seedUuid("ex-0147-1"), matterId: seedUuid("m-singh"), date: d(-10), item: "Court filing fee", amount: 250, status: "Unbilled" },
    { id: seedUuid("ex-0155-1"), matterId: seedUuid("m-rossi"), date: d(-5), item: "Courier — documents to opposing counsel", amount: 45, status: "Unbilled" },
  ];

  const invoices: SeedInvoice[] = [
    { id: seedUuid("inv-001"), number: "INV-2026-001", matterId: seedUuid("m-singh"), date: d(-6), dueDate: d(24), status: "Sent", total: 4600, lines: [
      { timeEntryId: seedUuid("te-0147-1"), description: "Legal research — occupiers' liability and limitation issues (10 h × $300)", amount: 3000 },
      { timeEntryId: seedUuid("te-0147-3"), description: "Drafting — affidavit of documents (4 h × $400)", amount: 1600 },
    ] },
    { id: seedUuid("inv-002"), number: "INV-2026-002", matterId: seedUuid("m-singh"), date: d(-10), dueDate: d(20), status: "Paid", total: 2000, lines: [
      { timeEntryId: seedUuid("te-0147-2"), description: "Court prep — case conference brief (5 h × $400)", amount: 2000 },
    ] },
    { id: seedUuid("inv-003"), number: "INV-2026-003", matterId: seedUuid("m-adeyemi"), date: d(-5), dueDate: d(25), status: "Paid", total: 3500, lines: [
      { description: "Fixed fee — residential purchase", amount: 3500 },
    ] },
    { id: seedUuid("inv-004"), number: "INV-2026-004", matterId: seedUuid("m-rossi"), date: d(-4), dueDate: d(26), status: "Sent", total: 2400, lines: [
      { timeEntryId: seedUuid("te-0155-1"), description: "Drafting — separation agreement, first draft (6 h × $400)", amount: 2400 },
    ] },
    { id: seedUuid("inv-005"), number: "INV-2026-005", matterId: seedUuid("m-rossi"), date: d(-3), dueDate: d(27), status: "Paid", total: 2000, lines: [
      { timeEntryId: seedUuid("te-0155-2"), description: "Client meeting — support and property figures (8 h × $250)", amount: 2000 },
    ] },
    // Patel BC — new invoices (DocketCA had no invoice objects; built from
    // the entry billing states so collected + outstanding = invoiced = billed).
    { id: seedUuid("inv-006"), number: "INV-2026-006", matterId: seedUuid("m-patel"), date: d(-7), dueDate: d(23), status: "Paid", total: 1400, lines: [
      { timeEntryId: seedUuid("te-b1"), description: "Research BC limitation periods (3 h × $300)", amount: 900 },
      { timeEntryId: seedUuid("te-b6"), description: "Client call — instructions (2 h × $250)", amount: 500 },
    ] },
    { id: seedUuid("inv-007"), number: "INV-2026-007", matterId: seedUuid("m-patel"), date: d(-4), dueDate: d(26), status: "Sent", total: 1800, lines: [
      { timeEntryId: seedUuid("te-b2"), description: "Research expert evidence (2 h × $300)", amount: 600 },
      { timeEntryId: seedUuid("te-b4"), description: "Draft response to civil claim (3 h × $400)", amount: 1200 },
    ] },
    // Chen — new invoices (DocketCA had no invoice objects; built from the
    // entry billing states so collected + outstanding = invoiced = billed).
    { id: seedUuid("inv-008"), number: "INV-2026-008", matterId: seedUuid("m-chen"), date: d(-8), dueDate: d(22), status: "Paid", total: 4500, lines: [
      { timeEntryId: seedUuid("te-1"), description: "Research limitation periods — ON (4 h × $300)", amount: 1200 },
      { timeEntryId: seedUuid("te-2"), description: "Research Rule 3.01 counting (4 h × $300)", amount: 1200 },
      { timeEntryId: seedUuid("te-8"), description: "Client call — strategy (2 h × $250)", amount: 500 },
      { timeEntryId: seedUuid("te-12"), description: "Draft affidavit of documents (4 h × $400)", amount: 1600 },
    ] },
    { id: seedUuid("inv-009"), number: "INV-2026-009", matterId: seedUuid("m-chen"), date: d(-5), dueDate: d(25), status: "Sent", total: 7000, lines: [
      { timeEntryId: seedUuid("te-3"), description: "Research case law — summary judgment (4 h × $300)", amount: 1200 },
      { timeEntryId: seedUuid("te-5"), description: "Prepare motion record (3 h × $400)", amount: 1200 },
      { timeEntryId: seedUuid("te-6"), description: "Prepare hearing bundle (3 h × $400)", amount: 1200 },
      { timeEntryId: seedUuid("te-9"), description: "Client email — disclosure (2 h × $250)", amount: 500 },
      { timeEntryId: seedUuid("te-10"), description: "Client meeting — settlement (2 h × $250)", amount: 500 },
      { timeEntryId: seedUuid("te-11"), description: "Draft factum (4 h × $400)", amount: 1600 },
      { timeEntryId: seedUuid("te-14"), description: "File organization (2 h × $200)", amount: 400 },
      { timeEntryId: seedUuid("te-15"), description: "Docketing — deadline entry (2 h × $200)", amount: 400 },
    ] },
  ];

  const payments: SeedPayment[] = [
    { id: seedUuid("pay-001"), invoiceId: seedUuid("inv-002"), matterId: seedUuid("m-singh"), date: d(-9), amount: 2000, method: "E-transfer" },
    { id: seedUuid("pay-002"), invoiceId: seedUuid("inv-003"), matterId: seedUuid("m-adeyemi"), date: d(-4), amount: 3500, method: "Cheque" },
    { id: seedUuid("pay-003"), invoiceId: seedUuid("inv-005"), matterId: seedUuid("m-rossi"), date: d(-2), amount: 2000, method: "E-transfer" },
    { id: seedUuid("pay-004"), invoiceId: seedUuid("inv-006"), matterId: seedUuid("m-patel"), date: d(-6), amount: 1400, method: "E-transfer" },
    { id: seedUuid("pay-005"), invoiceId: seedUuid("inv-008"), matterId: seedUuid("m-chen"), date: d(-7), amount: 4500, method: "E-transfer" },
  ];

  // Trust ledger — the ONLY source of trust balances. Received − Used =
  // balance, per matter and firm-wide. No stored balance scalar anywhere.
  const trustTx: SeedTrustTx[] = [
    { id: seedUuid("tt-chen-1"), matterId: seedUuid("m-chen"), clientId: seedUuid("c-chen"), date: d(-45), type: "Received", amount: 5000, note: "Initial retainer — trust deposit", createdById: seedUuid("u-patel") },
    { id: seedUuid("tt-chen-2"), matterId: seedUuid("m-chen"), clientId: seedUuid("c-chen"), date: d(-20), type: "Used", amount: 200, note: "Applied to Invoice INV-2026-008 — fees", createdById: seedUuid("u-tremblay") },
    { id: seedUuid("tt-singh-1"), matterId: seedUuid("m-singh"), clientId: seedUuid("c-singh"), date: d(-20), type: "Received", amount: 5000, note: "Retainer on account", createdById: seedUuid("u-patel") },
    { id: seedUuid("tt-singh-2"), matterId: seedUuid("m-singh"), clientId: seedUuid("c-singh"), date: d(-10), type: "Used", amount: 2000, note: "Applied to INV-2026-002", createdById: seedUuid("u-tremblay") },
    { id: seedUuid("tt-rossi-1"), matterId: seedUuid("m-rossi"), clientId: seedUuid("c-rossi"), date: d(-13), type: "Received", amount: 4000, note: "Retainer on account", createdById: seedUuid("u-patel") },
    { id: seedUuid("tt-rossi-2"), matterId: seedUuid("m-rossi"), clientId: seedUuid("c-rossi"), date: d(-7), type: "Used", amount: 1500, note: "Applied to fees", createdById: seedUuid("u-tremblay") },
    { id: seedUuid("tt-adeyemi-1"), matterId: seedUuid("m-adeyemi"), clientId: seedUuid("c-adeyemi"), date: d(-11), type: "Received", amount: 2000, note: "Retainer on account", createdById: seedUuid("u-patel") },
    { id: seedUuid("tt-adeyemi-2"), matterId: seedUuid("m-adeyemi"), clientId: seedUuid("c-adeyemi"), date: d(-6), type: "Used", amount: 500, note: "Disbursements", createdById: seedUuid("u-tremblay") },
    { id: seedUuid("tt-patel-1"), matterId: seedUuid("m-patel"), clientId: seedUuid("c-patel"), date: d(-30), type: "Received", amount: 2500, note: "Initial retainer — trust deposit", createdById: seedUuid("u-patel") },
    { id: seedUuid("tt-patel-2"), matterId: seedUuid("m-patel"), clientId: seedUuid("c-patel"), date: d(-12), type: "Used", amount: 400, note: "Applied to Invoice INV-2026-006 — fees", createdById: seedUuid("u-tremblay") },
  ];

  // Deadlines: one full rule-computed chart per matter (from its trigger)
  // + a limitation period for the ON LITIGATION matters (discovery 725
  // days ago, so the 2-year period lands ~5 days out) + one manual
  // overdue deadline for Chen so Today has content. Chart dates come
  // from the engine's own math — never typed. Non-litigation matters
  // (Corporate / Real estate / Family) get only the firm-rule line from
  // the chart — no civil-procedure deadlines and no limitation period:
  // an incorporation has no statement of defence to serve.
  const deadlines: CanonicalSeed["deadlines"] = [];
  let n = 0;
  for (const m of matters) {
    const chart = buildChart(m.jurisdiction, { date: m.triggerDate, time: m.triggerTime, event: m.triggerEvent }, new Set(), "en", m.classification);
    for (const item of chart) {
      n++;
      deadlines.push({
        id: seedUuid(`dl-${n}`), matterId: m.id, lineId: item.lineId,
        title: item.name, date: item.dateISO,
        source: "chart", rule: item.citation, ruleVersion: item.ruleVersion,
        status: "confirmed", critical: item.critical, clientVisible: true,
        calculation: { steps: item.steps, holidaysSkipped: item.holidaysSkipped },
        discoveryDate: null,
      });
    }
    if (m.jurisdiction === "ON" && isLitigationClassification(m.classification)) {
      const discovery = d(-725);
      const lim = buildLimitation("ON", discovery);
      n++;
      deadlines.push({
        id: seedUuid(`dl-${n}`), matterId: m.id, lineId: lim.lineId,
        title: lim.name, date: lim.dateISO,
        source: "limitation", rule: lim.citation, ruleVersion: lim.ruleVersion,
        status: "suggested", critical: true, clientVisible: false,
        calculation: { steps: lim.steps, holidaysSkipped: lim.holidaysSkipped },
        discoveryDate: discovery,
      });
    }
  }
  n++;
  deadlines.push({
    id: seedUuid(`dl-${n}`), matterId: seedUuid("m-chen"), lineId: null,
    title: "File motion record (summary judgment)", date: d(-2),
    source: "manual", rule: "Manual entry — no rule citation", ruleVersion: null,
    status: "confirmed", critical: false, clientVisible: false,
    calculation: { steps: ["Manual deadline entered by J. Patel — not calculated from a rule."] },
    discoveryDate: null,
  });

  // Phase 4d — seeded calendar activities (see the interface comment).
  const calendarActivities = [
    {
      id: seedUuid("ca-call-chen"), matterId: seedUuid("m-chen"),
      title: "Client call — Mei Chen", startsAt: w(1, "10:00"), endsAt: w(1, "10:30"),
      allDay: false, category: "meeting", description: "Update on the defence and affidavit timing.",
      assigneeId: seedUuid("u-tremblay"), recurrenceRule: null,
    },
    {
      id: seedUuid("ca-draft-chen"), matterId: seedUuid("m-chen"),
      title: "Draft motion record", startsAt: w(2, "10:00"), endsAt: w(2, "13:00"),
      allDay: false, category: "drafting", description: "Summary judgment motion record.",
      assigneeId: seedUuid("u-tremblay"), recurrenceRule: null,
    },
    {
      id: seedUuid("ca-court-chen"), matterId: seedUuid("m-chen"),
      title: "Case conference — Ontario Superior Court", startsAt: w(4, "09:30"), endsAt: w(4, "11:00"),
      allDay: false, category: "court", description: "Case conference, file CV-26-00147.",
      assigneeId: seedUuid("u-tremblay"), recurrenceRule: null,
    },
    {
      id: seedUuid("ca-prep-singh"), matterId: seedUuid("m-singh"),
      title: "Trial preparation", startsAt: w(3, "00:00"), endsAt: w(4, "00:00"),
      allDay: true, category: "internal", description: "Full day of trial prep — no calls.",
      assigneeId: seedUuid("u-tremblay"), recurrenceRule: null,
    },
    {
      id: seedUuid("ca-trial-patel"), matterId: seedUuid("m-patel"),
      title: "Trial — Patel v. Meridian", startsAt: w(7, "09:00"), endsAt: w(9, "16:00"),
      allDay: false, category: "court", description: "Three consecutive days in court.",
      assigneeId: seedUuid("u-roy"), recurrenceRule: null,
    },
    {
      id: seedUuid("ca-review-chen"), matterId: seedUuid("m-chen"),
      title: "Weekly file review", startsAt: w(1, "15:00"), endsAt: w(1, "16:00"),
      allDay: false, category: "meeting", description: "Weekly review of the Chen file.",
      assigneeId: seedUuid("u-tremblay"), recurrenceRule: `FREQ=WEEKLY;BYDAY=${weekdayName(1)}`,
    },
  ];

  // Phase 4e — seeded documents (see the CanonicalSeed comment).
  // clientVisible here is the AUTHORITATIVE value: the internal
  // memo and the draft are internal classifications, so G4 would
  // force them false at write time anyway — the seed states the
  // enforced value, never a value G4 would have to correct.
  const documents: CanonicalSeed["documents"] = [
    {
      id: seedUuid("doc-chen-claim"), matterId: seedUuid("m-chen"),
      name: "Statement of Claim — Chen v. Northview Holdings.txt", folder: "Pleadings",
      classification: "Pleading", clientVisible: true,
      content: "Statement of Claim — Chen v. Northview Holdings (demo document).\nFiled in the Ontario Superior Court of Justice, file CV-26-00147.\nThis is demo content for the OneDocket client portal.",
      mimeType: "text/plain",
    },
    {
      id: seedUuid("doc-chen-engagement"), matterId: seedUuid("m-chen"),
      name: "Engagement Letter — Chen.txt", folder: "Correspondence",
      classification: "Agreement", clientVisible: true,
      content: "Engagement Letter — Mei Chen (demo document).\nHarbour Law LLP acts for Mei Chen in Chen v. Northview Holdings.\nThis is demo content for the OneDocket client portal.",
      mimeType: "text/plain",
    },
    {
      id: seedUuid("doc-chen-memo"), matterId: seedUuid("m-chen"),
      name: "Internal memo — settlement strategy.txt", folder: "Internal",
      classification: "Internal note", clientVisible: false,
      content: "INTERNAL — settlement strategy. Never shared with the client.",
      mimeType: "text/plain",
    },
    {
      id: seedUuid("doc-chen-draft"), matterId: seedUuid("m-chen"),
      name: "Draft affidavit of documents.txt", folder: "General",
      classification: "Draft", clientVisible: false,
      content: "DRAFT — affidavit of documents. Not final, not shared with the client.",
      mimeType: "text/plain",
    },
    {
      id: seedUuid("doc-singh-claim"), matterId: seedUuid("m-singh"),
      name: "Statement of Claim — Singh v. Maple Developments.txt", folder: "Pleadings",
      classification: "Pleading", clientVisible: true,
      content: "Statement of Claim — Singh v. Maple Developments (demo document).\nFiled in the Ontario Superior Court of Justice.\nThis is demo content for the OneDocket client portal.",
      mimeType: "text/plain",
    },
  ];

  return {
    organization: SEED_ORG,
    users: SEED_USERS,
    clients,
    contacts,
    matters,
    timeEntries,
    expenseEntries,
    invoices,
    payments,
    trustTx,
    deadlines,
    calendarActivities,
    documents,
  };
}

// Expected reconciliation figures for the canonical seed (asserted by the
// engine tests and by the seed script after loading into Postgres).
export const EXPECTED_SEED = {
  matters: 6,
  users: 9,
  documents: 5,
  calendarActivities: 6,
  billed: 29200,
  unbilled: 6650,
  totalWorkValue: 35850,
  collected: 13400,
  outstanding: 15800,
  invoiced: 29200,
  trustReceived: 18500,
  trustUsed: 4600,
  trustBalance: 13900,
  recordedHours: 99.5,
  nonBillHours: 8,
  totalHours: 107.5,
  utilization: 93,
  perMatter: {
    [seedUuid("m-chen")]: { billed: 11500, unbilled: 2350, trust: 4800, hours: 42.5 },
    [seedUuid("m-singh")]: { billed: 6600, unbilled: 1000, trust: 3000, hours: 23 },
    [seedUuid("m-rossi")]: { billed: 4400, unbilled: 600, trust: 2500, hours: 16 },
    [seedUuid("m-adeyemi")]: { billed: 3500, unbilled: 0, trust: 1500, hours: 0 },
    [seedUuid("m-nguyen")]: { billed: 0, unbilled: 2000, trust: 0, hours: 6 },
    [seedUuid("m-patel")]: { billed: 3200, unbilled: 700, trust: 2100, hours: 12 },
  } as Record<string, { billed: number; unbilled: number; trust: number; hours: number }>,
};
