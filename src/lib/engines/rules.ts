// OneDocket deadline engine — ported from DocketCA rules.js (454 lines) /
// EasyLaw rules.js (447 lines). The two copies were near-identical; the
// only known diff was DocketCA's localStamp() (Dec 5 local-time fix), which
// the EasyLaw copy predated. This merged copy is the DocketCA text with
// TypeScript types — behaviour unchanged. Rule *content* (ON/BC/AB/FC sets,
// holiday lists) stays DEMO — not lawyer-verified until a lawyer in each
// jurisdiction reviews it. Every date computed here must be checked by a
// lawyer before real use.
//
// Ontario Rule 3.01 model (R.R.O. 1990, Reg. 194):
//  - exclude the first day, include the last;
//  - "holiday" includes Saturday and Sunday (Rule 1.03) plus statutory /
//    court holidays listed below;
//  - periods of 7 days or less: holidays are NOT counted (current wording
//    "seven days or less"; older text read "less than seven days");
//  - a deadline falling on a holiday moves to the next non-holiday;
//  - service after 4 p.m. (or on a holiday) is deemed served on the next
//    non-holiday day.

export const DEMO_NOTICE = "DEMO — not lawyer-verified";

// ---------- helpers ----------
export function iso(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// Audit timestamps: LOCAL date + time ("2026-12-05 19:30"). The old code
// used toISOString() (UTC), so an evening entry in EST stamped the next
// day — Dec 5, 7:30 p.m. EST is Dec 6, 00:30 UTC. Same local-components
// convention as iso(): never UTC for anything the user reads.
export function localStamp(d: Date): string {
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${iso(d)} ${hh}:${mm}`;
}

export function parseISO(s: string): Date {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
}

export function addCalDays(d: Date, n: number): Date {
  const c = new Date(d);
  c.setDate(c.getDate() + n);
  return c;
}

export function fmtDate(d: Date, lang: "en" | "fr" = "en"): string {
  return d.toLocaleDateString(lang === "fr" ? "fr-CA" : "en-CA", {
    weekday: "short", year: "numeric", month: "short", day: "numeric",
  });
}

export function fmtDateShort(d: Date, lang: "en" | "fr" = "en"): string {
  return d.toLocaleDateString(lang === "fr" ? "fr-CA" : "en-CA", {
    month: "short", day: "numeric", year: "numeric",
  });
}

export function plainDue(d: Date, today: Date = new Date(), lang: "en" | "fr" = "en"): string {
  const a = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const b = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const diff = Math.round((b.getTime() - a.getTime()) / 86400000);
  if (lang === "fr") {
    if (diff < 0) return `En retard de ${-diff} jour${-diff > 1 ? "s" : ""} (${fmtDateShort(d, "fr")})`;
    if (diff === 0) return `Pour aujourd'hui (${fmtDateShort(d, "fr")})`;
    if (diff === 1) return `Pour demain (${fmtDateShort(d, "fr")})`;
    return `Dans ${diff} jours (${fmtDateShort(d, "fr")})`;
  }
  if (diff < 0) return `Overdue ${-diff} day${-diff > 1 ? "s" : ""} (${fmtDateShort(d)})`;
  if (diff === 0) return `Due today (${fmtDateShort(d)})`;
  if (diff === 1) return `Due tomorrow (${fmtDateShort(d)})`;
  return `Due in ${diff} days (${fmtDateShort(d)})`;
}

// ---------- demo holiday sets (statutory + court closures) ----------
// Weekends are holidays too under Rule 1.03; they are handled by isHoliday.
export const HOLIDAYS: Record<string, Record<string, string>> = {
  ON: {
    "2026-01-01": "New Year's Day", "2026-02-16": "Family Day",
    "2026-04-03": "Good Friday", "2026-04-06": "Easter Monday (court)",
    "2026-05-18": "Victoria Day", "2026-07-01": "Canada Day",
    "2026-08-03": "Civic Holiday", "2026-09-07": "Labour Day",
    "2026-10-12": "Thanksgiving", "2026-12-25": "Christmas Day",
    "2026-12-28": "Boxing Day (observed)",
    "2027-01-01": "New Year's Day", "2027-02-15": "Family Day",
    "2027-03-26": "Good Friday", "2027-03-29": "Easter Monday (court)",
    "2027-05-24": "Victoria Day", "2027-07-01": "Canada Day",
    "2027-08-02": "Civic Holiday", "2027-09-06": "Labour Day",
    "2027-10-11": "Thanksgiving", "2027-12-24": "Christmas Day (observed)",
    "2027-12-27": "Boxing Day (observed)",
  },
  BC: {
    "2026-01-01": "New Year's Day", "2026-02-09": "Family Day (BC)",
    "2026-04-03": "Good Friday", "2026-05-18": "Victoria Day",
    "2026-07-01": "Canada Day", "2026-08-03": "BC Day",
    "2026-09-07": "Labour Day", "2026-09-30": "National Day for Truth and Reconciliation",
    "2026-10-12": "Thanksgiving", "2026-11-11": "Remembrance Day",
    "2026-12-25": "Christmas Day", "2026-12-28": "Boxing Day (observed)",
    "2027-01-01": "New Year's Day", "2027-02-15": "Family Day (BC)",
    "2027-03-26": "Good Friday", "2027-05-24": "Victoria Day",
    "2027-07-01": "Canada Day", "2027-08-02": "BC Day",
    "2027-09-06": "Labour Day", "2027-09-30": "National Day for Truth and Reconciliation",
    "2027-10-11": "Thanksgiving", "2027-11-11": "Remembrance Day",
    "2027-12-24": "Christmas Day (observed)", "2027-12-27": "Boxing Day (observed)",
  },
  AB: {
    "2026-01-01": "New Year's Day", "2026-02-16": "Family Day",
    "2026-04-03": "Good Friday", "2026-05-18": "Victoria Day",
    "2026-07-01": "Canada Day", "2026-08-03": "Heritage Day",
    "2026-09-07": "Labour Day", "2026-09-30": "National Day for Truth and Reconciliation",
    "2026-10-12": "Thanksgiving", "2026-11-11": "Remembrance Day",
    "2026-12-25": "Christmas Day", "2026-12-28": "Boxing Day (observed)",
    "2027-01-01": "New Year's Day", "2027-02-15": "Family Day",
    "2027-03-26": "Good Friday", "2027-05-24": "Victoria Day",
    "2027-07-01": "Canada Day", "2027-08-02": "Heritage Day",
    "2027-09-06": "Labour Day", "2027-09-30": "National Day for Truth and Reconciliation",
    "2027-10-11": "Thanksgiving", "2027-11-11": "Remembrance Day",
    "2027-12-24": "Christmas Day (observed)", "2027-12-27": "Boxing Day (observed)",
  },
  FC: {
    "2026-01-01": "New Year's Day", "2026-04-03": "Good Friday",
    "2026-04-06": "Easter Monday", "2026-05-18": "Victoria Day",
    "2026-07-01": "Canada Day", "2026-09-07": "Labour Day",
    "2026-09-30": "National Day for Truth and Reconciliation",
    "2026-10-12": "Thanksgiving", "2026-11-11": "Remembrance Day",
    "2026-12-25": "Christmas Day", "2026-12-28": "Boxing Day (observed)",
    "2027-01-01": "New Year's Day", "2027-03-26": "Good Friday",
    "2027-03-29": "Easter Monday", "2027-05-24": "Victoria Day",
    "2027-07-01": "Canada Day", "2027-09-06": "Labour Day",
    "2027-09-30": "National Day for Truth and Reconciliation",
    "2027-10-11": "Thanksgiving", "2027-11-11": "Remembrance Day",
    "2027-12-24": "Christmas Day (observed)", "2027-12-27": "Boxing Day (observed)",
  },
};

export const HOLIDAY_NAMES_FR: Record<string, string> = {
  "New Year's Day": "Jour de l'An", "Family Day": "Jour de la famille",
  "Family Day (BC)": "Jour de la famille (C.-B.)", "Good Friday": "Vendredi saint",
  "Easter Monday (court)": "Lundi de Pâques (tribunal)", "Victoria Day": "Fête de la Reine",
  "Canada Day": "Fête du Canada", "Civic Holiday": "Congé civique",
  "BC Day": "Fête de la Colombie-Britannique", "Heritage Day": "Jour du patrimoine",
  "Labour Day": "Fête du travail",
  "National Day for Truth and Reconciliation": "Journée nationale de la vérité et de la réconciliation",
  "Thanksgiving": "Action de grâce", "Remembrance Day": "Jour du Souvenir",
  "Christmas Day": "Jour de Noël", "Christmas Day (observed)": "Jour de Noël (observé)",
  "Boxing Day (observed)": "Lendemain de Noël (observé)",
  "Saturday": "samedi", "Sunday": "dimanche",
};

export function isHoliday(date: Date, jur: string, lang: "en" | "fr" = "en"): { holiday: boolean; name?: string } {
  const dow = date.getDay();
  if (dow === 0 || dow === 6) {
    const name = dow === 0 ? "Sunday" : "Saturday";
    return { holiday: true, name: lang === "fr" ? HOLIDAY_NAMES_FR[name] : name };
  }
  const name = (HOLIDAYS[jur] || {})[iso(date)];
  if (!name) return { holiday: false };
  return { holiday: true, name: lang === "fr" ? (HOLIDAY_NAMES_FR[name] || name) : name };
}

export function nextNonHoliday(date: Date, jur: string): Date {
  let d = new Date(date);
  while (isHoliday(d, jur).holiday) d = addCalDays(d, 1);
  return d;
}

// ---------- the counting engine ----------
// triggerDate: Date (actual service date). serviceTime "HH:MM" optional.
// days: number of days in the period. Returns {date, steps[], holidaysSkipped[], deemed}
// Rule 3.01: exclude first day, include last; <=7 days => holidays not counted;
// last day on a holiday => next non-holiday. Service after 4 p.m. or on a
// holiday is deemed served the next non-holiday day.
export interface DeadlineResult {
  date: Date;
  steps: string[];
  holidaysSkipped: { date: string; name: string }[];
  deemed: Date | null;
  short: boolean;
}

export function computeDeadline(
  triggerDate: Date,
  days: number,
  jur: string,
  serviceTime: string | null = null,
  lang: "en" | "fr" = "en",
): DeadlineResult {
  const steps: string[] = [];
  const skipped: { date: string; name: string }[] = [];
  let deemed: Date | null = null;
  let start = new Date(triggerDate);
  const svc = serviceTime || "12:00";
  const [hh, mm] = svc.split(":").map(Number);
  const svcHoliday = isHoliday(start, jur, lang);
  if (hh > 16 || (hh === 16 && mm > 0) || svcHoliday.holiday) {
    const reason = svcHoliday.holiday
      ? (lang === "fr" ? `signification un jour férié (${svcHoliday.name})` : `service on a holiday (${svcHoliday.name})`)
      : (lang === "fr" ? "signification après 16 h" : "service after 4 p.m.");
    deemed = nextNonHoliday(addCalDays(start, svcHoliday.holiday ? 0 : 1), jur);
    // If served on a holiday, deemed date is the next non-holiday day (not +1
    // from a non-holiday); the +0/+1 above handles both cases because
    // nextNonHoliday advances past the holiday itself.
    if (svcHoliday.holiday) deemed = nextNonHoliday(start, jur);
    steps.push(lang === "fr"
      ? `Service réputé : ${reason} — la date de signification réputée est le ${fmtDateShort(deemed, "fr")}.`
      : `Deemed service: ${reason} — deemed service date is ${fmtDateShort(deemed)}.`);
    start = deemed;
  }
  const short = days <= 7;
  steps.push(lang === "fr"
    ? `On exclut le premier jour (${fmtDateShort(start, "fr")}) et on inclut le dernier.`
    : `Exclude the first day (${fmtDateShort(start)}) and include the last.`);
  if (short) {
    steps.push(lang === "fr"
      ? `Période de ${days} jours ou moins : les jours fériés ne sont pas comptés (règle 3.01).`
      : `Period of ${days} days or less: holidays are not counted (Rule 3.01).`);
  } else {
    steps.push(lang === "fr"
      ? `Période de plus de 7 jours : les jours fériés sont comptés, sauf si le dernier jour tombe un jour férié.`
      : `Period over 7 days: holidays are counted, unless the last day falls on a holiday.`);
  }
  let counted = 0;
  let cursor = new Date(start);
  let last: Date | null = null;
  while (counted < days) {
    cursor = addCalDays(cursor, 1);
    const h = isHoliday(cursor, jur, lang);
    if (short && h.holiday) { skipped.push({ date: iso(cursor), name: h.name as string }); continue; }
    counted++;
    last = new Date(cursor);
  }
  if (!short && last) {
    const h = isHoliday(last, jur, lang);
    if (h.holiday) {
      steps.push(lang === "fr"
        ? `Le dernier jour (${fmtDateShort(last, "fr")}) est un jour férié (${h.name}) — reporté au prochain jour non férié.`
        : `The last day (${fmtDateShort(last)}) is a holiday (${h.name}) — moved to the next non-holiday.`);
      last = nextNonHoliday(last, jur);
    }
  }
  if (skipped.length) {
    const names = [...new Set(skipped.map((s) => s.name))].join(", ");
    steps.push(lang === "fr"
      ? `Jours fériés ignorés pendant le compte : ${skipped.length} (${names}).`
      : `Holidays skipped during counting: ${skipped.length} (${names}).`);
  }
  steps.push(lang === "fr"
    ? `Date limite : ${fmtDate(last as Date, "fr")}.`
    : `Deadline: ${fmtDate(last as Date)}.`);
  return { date: last as Date, steps, holidaysSkipped: skipped, deemed, short };
}

// Count a short/long period BACKWARDS from a date (e.g. "7 days before the
// hearing"). Mirrors computeDeadline: exclude the anchor day, include the
// last; <=7 days => holidays not counted; landing on a holiday rolls back
// to the previous non-holiday.
export function computeDaysBefore(anchorDate: Date, days: number, jur: string, lang: "en" | "fr" = "en"): DeadlineResult {
  const steps: string[] = [];
  const skipped: { date: string; name: string }[] = [];
  const short = days <= 7;
  steps.push(lang === "fr"
    ? `On exclut le jour de l'audience (${fmtDateShort(anchorDate, "fr")}) et on compte ${days} jours en arrière.`
    : `Exclude the hearing day (${fmtDateShort(anchorDate)}) and count ${days} days back.`);
  if (short) {
    steps.push(lang === "fr"
      ? `Période de ${days} jours ou moins : les jours fériés ne sont pas comptés (règle 3.01).`
      : `Period of ${days} days or less: holidays are not counted (Rule 3.01).`);
  }
  let counted = 0;
  let cursor = new Date(anchorDate);
  let last: Date | null = null;
  while (counted < days) {
    cursor = addCalDays(cursor, -1);
    const h = isHoliday(cursor, jur, lang);
    if (short && h.holiday) { skipped.push({ date: iso(cursor), name: h.name as string }); continue; }
    counted++;
    last = new Date(cursor);
  }
  if (!short && last) {
    while (isHoliday(last, jur).holiday) last = addCalDays(last, -1);
  }
  if (skipped.length) {
    const names = [...new Set(skipped.map((s) => s.name))].join(", ");
    steps.push(lang === "fr"
      ? `Jours fériés ignorés pendant le compte : ${skipped.length} (${names}).`
      : `Holidays skipped during counting: ${skipped.length} (${names}).`);
  }
  steps.push(lang === "fr" ? `Date limite : ${fmtDate(last as Date, "fr")}.` : `Deadline: ${fmtDate(last as Date)}.`);
  return { date: last as Date, steps, holidaysSkipped: skipped, deemed: null, short };
}

// Limitation: N years from discovery; roll forward off a holiday.
export function computeLimitation(discoveryDate: Date, years: number, jur: string, lang: "en" | "fr" = "en"): DeadlineResult {
  const d = new Date(discoveryDate);
  const target = new Date(d.getFullYear() + years, d.getMonth(), d.getDate());
  const steps = [lang === "fr"
    ? `Délai de prescription de base de ${years} ans à compter de la découverte (${fmtDateShort(d, "fr")}).`
    : `Basic ${years}-year limitation period from discovery (${fmtDateShort(d)}).`];
  let last = target;
  const h = isHoliday(last, jur, lang);
  if (h.holiday) {
    steps.push(lang === "fr"
      ? `Le dernier jour est un jour férié (${h.name}) — reporté au prochain jour non férié.`
      : `The last day is a holiday (${h.name}) — moved to the next non-holiday.`);
    last = nextNonHoliday(last, jur);
  }
  steps.push(lang === "fr" ? `Date limite : ${fmtDate(last, "fr")}.` : `Deadline: ${fmtDate(last)}.`);
  return { date: last, steps, holidaysSkipped: [], deemed: null, short: false };
}

// ---------- rule sets (data, versioned) ----------
export interface RuleLine {
  id: string;
  name: string;
  nameFr: string;
  days: number;
  dependsOn: string;
  citation: string;
  serviceMethod: string;
  critical: boolean;
  firmRule?: boolean;
}

export interface RuleSet {
  id: string;
  jurisdiction: string;
  court: string;
  version: string;
  effectiveFrom: string;
  lastVerified: string;
  citation: string;
  sourceUrl: string;
  demo: boolean;
  proceeding: string;
  lines: RuleLine[];
  limitation: {
    name: string;
    nameFr: string;
    years: number;
    days?: number;
    citation: string;
  };
}

export const RULE_SETS: Record<string, RuleSet> = {
  ON: {
    id: "ON", jurisdiction: "Ontario", court: "Ontario Superior Court of Justice",
    version: "2026.1", effectiveFrom: "2026-01-01", lastVerified: "2026-11-15",
    citation: "R.R.O. 1990, Reg. 194, Rules of Civil Procedure",
    sourceUrl: "https://www.ontario.ca/laws/regulation/900194",
    demo: true, proceeding: "Civil action",
    lines: [
      { id: "on-defence", name: "Serve statement of defence", nameFr: "Signifier la défense", days: 20, dependsOn: "trigger", citation: "r. 18.01", serviceMethod: "Personal service / email", critical: false },
      { id: "on-reply", name: "Serve reply", nameFr: "Signifier la réplique", days: 10, dependsOn: "on-defence", citation: "r. 25.02", serviceMethod: "Service on counsel", critical: false },
      { id: "on-docs", name: "Serve affidavit of documents", nameFr: "Signifier l'affidavit de documents", days: 10, dependsOn: "on-reply", citation: "r. 30.03", serviceMethod: "Service on counsel", critical: false },
      { id: "on-review", name: "Firm rule: internal file review", nameFr: "Règle du cabinet : révision interne du dossier", days: 7, dependsOn: "trigger", citation: "Firm rule", serviceMethod: "Internal", critical: false, firmRule: true },
    ],
    limitation: { name: "Limitation period — basic 2 years from discovery", nameFr: "Délai de prescription — 2 ans à compter de la découverte", years: 2, citation: "Limitations Act, 2002, s. 4" },
  },
  BC: {
    id: "BC", jurisdiction: "British Columbia", court: "BC Supreme Court",
    version: "2026.1", effectiveFrom: "2026-01-01", lastVerified: "2026-11-02",
    citation: "Supreme Court Civil Rules, B.C. Reg. 168/2009",
    sourceUrl: "https://www.bclaws.gov.bc.ca/civix/document/id/complete/statreg/168_2009_00",
    demo: true, proceeding: "Civil action",
    lines: [
      { id: "bc-response", name: "File response to civil claim", nameFr: "Déposer la réponse à la demande civile", days: 21, dependsOn: "trigger", citation: "Rule 3-3", serviceMethod: "Filing + service", critical: false },
      { id: "bc-docs", name: "Serve list of documents", nameFr: "Signifier la liste de documents", days: 35, dependsOn: "bc-response", citation: "Rule 7-1", serviceMethod: "Service on counsel", critical: false },
      { id: "bc-review", name: "Firm rule: internal file review", nameFr: "Règle du cabinet : révision interne du dossier", days: 7, dependsOn: "trigger", citation: "Firm rule", serviceMethod: "Internal", critical: false, firmRule: true },
    ],
    limitation: { name: "Limitation period — basic 2 years from discovery", nameFr: "Délai de prescription — 2 ans à compter de la découverte", years: 2, citation: "Limitation Act, S.B.C. 2012, c. 13, s. 6" },
  },
  AB: {
    id: "AB", jurisdiction: "Alberta", court: "Court of King's Bench of Alberta",
    version: "2026.1", effectiveFrom: "2026-01-01", lastVerified: "2026-10-20",
    citation: "Alberta Rules of Court, Alta. Reg. 124/2010",
    sourceUrl: "https://www.alberta.ca/alberta-rules-of-court",
    demo: true, proceeding: "Civil action",
    lines: [
      { id: "ab-defence", name: "File statement of defence", nameFr: "Déposer la défense", days: 20, dependsOn: "trigger", citation: "r. 3.31", serviceMethod: "Filing + service", critical: false },
      { id: "ab-records", name: "Serve affidavit of records", nameFr: "Signifier l'affidavit de dossiers", days: 60, dependsOn: "ab-defence", citation: "r. 5.6", serviceMethod: "Service on counsel", critical: false },
    ],
    limitation: { name: "Limitation period — basic 2 years from discovery", nameFr: "Délai de prescription — 2 ans à compter de la découverte", years: 2, citation: "Limitations Act, R.S.A. 2000, c. L-12, s. 3" },
  },
  FC: {
    id: "FC", jurisdiction: "Federal", court: "Federal Court of Canada",
    version: "2026.1", effectiveFrom: "2026-01-01", lastVerified: "2026-11-10",
    citation: "Federal Courts Rules, SOR/98-106",
    sourceUrl: "https://laws-lois.justice.gc.ca/eng/regulations/SOR-98-106/",
    demo: true, proceeding: "Judicial review / action",
    lines: [
      { id: "fc-defence", name: "File statement of defence", nameFr: "Déposer la défense", days: 30, dependsOn: "trigger", citation: "r. 204", serviceMethod: "Filing + service", critical: false },
      { id: "fc-docs", name: "Serve affidavit of documents", nameFr: "Signifier l'affidavit de documents", days: 30, dependsOn: "fc-defence", citation: "r. 223", serviceMethod: "Service on counsel", critical: false },
    ],
    limitation: { name: "Limitation period — 30 days (judicial review)", nameFr: "Délai de prescription — 30 jours (contrôle judiciaire)", years: 0, days: 30, citation: "Federal Courts Act, s. 18.1(2)" },
  },
};

export interface Trigger {
  date: string;
  time: string | null;
  event: string;
}

export interface ChartItem {
  lineId: string;
  name: string;
  nameFr: string;
  date: Date;
  dateISO: string;
  steps: string[];
  holidaysSkipped: { date: string; name: string }[];
  citation: string;
  ruleVersion: string;
  lastVerified: string;
  serviceMethod: string;
  critical: boolean;
  firmRule: boolean;
  dependsOn: string;
  source: string;
  triggerEvent: string;
}

// ---------- matter-area awareness ----------
// The rule sets above are CIVIL-PROCEDURE rules (statement of defence,
// reply, affidavit of documents, limitation periods). They apply to
// litigation matters only. A non-litigation matter — an incorporation, a
// real-estate purchase, a separation agreement — has no civil-procedure
// clock, and showing one its deadlines ("Serve statement of defence" on
// an incorporation) reads as broken. The engine knows no corporate /
// conveyancing / family deadlines, so for a non-litigation matter it
// computes NONE of the procedure lines: only the firm-rule lines (the
// internal file review, which is area-independent) survive. Inventing
// corporate deadlines as DEMO rules would be worse than showing none.
// Classifications not on the non-litigation list keep the full chart
// (previous behaviour) — an unknown area must not silently lose its
// deadlines. Rule content stays DEMO — not lawyer-verified.
export const NON_LITIGATION_CLASSIFICATIONS = ["Corporate", "Real estate", "Family"] as const;

export function isLitigationClassification(classification: string | null | undefined): boolean {
  if (!classification) return true;
  return !(NON_LITIGATION_CLASSIFICATIONS as readonly string[]).includes(classification);
}

// Build a full deadline chart for a matter trigger.
// excludedLineIds: Set of line ids the user unticked.
// classification: the matter's area — non-litigation matters get only
// the firm-rule lines (see above); omitted means litigation (full chart).
export function buildChart(
  jurId: string,
  trigger: Trigger,
  excludedLineIds: Set<string> = new Set(),
  lang: "en" | "fr" = "en",
  classification?: string | null,
): ChartItem[] {
  const rs = RULE_SETS[jurId];
  if (!rs) throw new Error("Unknown jurisdiction " + jurId);
  const litigation = isLitigationClassification(classification);
  const out: ChartItem[] = [];
  const byId: Record<string, ChartItem & { dateObj: Date }> = {};
  const triggerDate = parseISO(trigger.date);
  for (const line of rs.lines) {
    if (excludedLineIds.has(line.id)) continue;
    // Non-litigation matter: only the firm-rule lines apply. A procedure
    // line's dependents are skipped too — their base never exists.
    if (!litigation && !line.firmRule) continue;
    const base = line.dependsOn === "trigger" ? triggerDate : byId[line.dependsOn]?.dateObj;
    if (!base) continue;
    const r = computeDeadline(base, line.days, jurId, line.dependsOn === "trigger" ? trigger.time : null, lang);
    const item: ChartItem = {
      lineId: line.id, name: line.name, nameFr: line.nameFr, date: r.date, dateISO: iso(r.date),
      steps: r.steps, holidaysSkipped: r.holidaysSkipped, citation: `${rs.citation}, ${line.citation}`,
      ruleVersion: rs.version, lastVerified: rs.lastVerified, serviceMethod: line.serviceMethod,
      critical: !!line.critical, firmRule: !!line.firmRule, dependsOn: line.dependsOn,
      source: line.dependsOn === "trigger" ? "trigger" : "chart", triggerEvent: trigger.event,
    };
    byId[line.id] = { ...item, dateObj: r.date };
    out.push(item);
  }
  return out;
}

export function buildLimitation(jurId: string, discoveryISO: string, lang: "en" | "fr" = "en"): ChartItem {
  const rs = RULE_SETS[jurId];
  const lim = rs.limitation;
  const r = lim.years
    ? computeLimitation(parseISO(discoveryISO), lim.years, jurId, lang)
    : computeDeadline(parseISO(discoveryISO), lim.days as number, jurId, null, lang);
  return {
    lineId: `${jurId}-limitation`, name: lim.name, nameFr: lim.nameFr, date: r.date, dateISO: iso(r.date),
    steps: r.steps, holidaysSkipped: r.holidaysSkipped, citation: `${lim.citation}`,
    ruleVersion: rs.version, lastVerified: rs.lastVerified, serviceMethod: "—",
    critical: true, firmRule: false, dependsOn: "discovery", source: "limitation",
    triggerEvent: "Discovery",
  };
}

export interface DocketDeadlineLike {
  id: string;
  matterId: string;
  lineId: string | null;
  name: string;
  nameFr?: string | null;
  dateISO: string;
  source: string;
  status: string;
}

// Cascade preview rows (pure): one row per rule line, no duplicates.
// Confirming a chart twice created a second deadline for the same line;
// the canonical row is the deadline matching a recomputation from the
// CURRENT trigger, otherwise the latest-created one. The other generation
// is superseded (removed on confirm). Trigger-dependent lines carry source
// "trigger" in seeded data — both "chart" and "trigger" sources are
// chart-derived and included, so the defence line is never silently
// dropped from the preview.
export function cascadeRows(
  deadlines: DocketDeadlineLike[],
  matterId: string,
  currentTrigger: Trigger,
  newTrigger: Trigger,
  jur: string,
  lang: "en" | "fr" = "en",
): { rows: { id: string; name: string; nameFr: string | undefined; oldDateISO: string; newDateISO: string; newItem: ChartItem | undefined }[]; superseded: string[] } {
  const fresh = buildChart(jur, newTrigger, new Set(), lang);
  const current = buildChart(jur, currentTrigger, new Set(), lang);
  const currentByLine = new Map(current.map((c) => [c.lineId, c.dateISO]));
  const byLine = new Map<string, DocketDeadlineLike & { isCurrent: boolean }>();
  const superseded: string[] = [];
  for (const d of deadlines.filter((x) => x.matterId === matterId && (x.source === "chart" || x.source === "trigger") && x.status !== "Done")) {
    const isCurrent = currentByLine.get(d.lineId as string) === d.dateISO;
    const existing = byLine.get(d.lineId as string);
    if (!existing) byLine.set(d.lineId as string, { ...d, isCurrent });
    else if (isCurrent && !existing.isCurrent) { superseded.push(existing.id); byLine.set(d.lineId as string, { ...d, isCurrent }); }
    else if (!isCurrent && !existing.isCurrent) { superseded.push(existing.id); byLine.set(d.lineId as string, { ...d, isCurrent }); }
    else superseded.push(d.id);
  }
  const rows = [...byLine.values()].map((old) => {
    const nw = fresh.find((f) => f.lineId === old.lineId);
    return { id: old.id, name: old.name, nameFr: old.nameFr ?? undefined, oldDateISO: old.dateISO, newDateISO: nw ? nw.dateISO : old.dateISO, newItem: nw };
  }).filter((r) => r.oldDateISO !== r.newDateISO);
  return { rows, superseded };
}

// Drag preview (pure): when a deadline is dragged to a new date on the
// calendar, its dependents are recomputed the same way the cascade does —
// a dependent line keeps its rule distance from its parent, never its old
// absolute date. Returns the moved deadline plus every dependent whose
// date changes; an empty `affected` means nothing else moves. The drag
// itself never applies anything: the caller shows this preview and applies
// only after the user confirms.
export function previewDragMove(
  deadlines: DocketDeadlineLike[],
  movedId: string,
  newDateISO: string,
  jur: string,
): { movedId: string; newDateISO: string; affected: { id: string; lineId: string | null; name: string; nameFr?: string | null; oldDateISO: string; newDateISO: string; moved: boolean; steps: string[] | null; holidaysSkipped: { date: string; name: string }[] }[] } | null {
  const moved = deadlines.find((d) => d.id === movedId);
  if (!moved) return null;
  const rs = RULE_SETS[jur];
  const newDate = parseISO(newDateISO);
  const byId: Record<string, DocketDeadlineLike> = {};
  for (const d of deadlines) byId[d.lineId as string] = d;
  const dates: Record<string, Date> = {};
  dates[moved.lineId as string] = newDate;
  const affected: { id: string; lineId: string | null; name: string; nameFr?: string | null; oldDateISO: string; newDateISO: string; moved: boolean; steps: string[] | null; holidaysSkipped: { date: string; name: string }[] }[] = [
    { id: moved.id, lineId: moved.lineId, name: moved.name, nameFr: moved.nameFr, oldDateISO: moved.dateISO, newDateISO, moved: true, steps: null, holidaysSkipped: [] },
  ];
  // BFS over dependents so a chain (defence → reply → affidavit) follows
  // the drag in order; dependents recomputed from the dragged date, never
  // from their old dates.
  const queue = [moved.lineId as string];
  while (queue.length) {
    const parentId = queue.shift() as string;
    for (const line of rs.lines) {
      if (line.dependsOn !== parentId || dates[line.id]) continue;
      const base = dates[parentId];
      if (!base) continue;
      const r = computeDeadline(base, line.days, jur, null, "en");
      dates[line.id] = r.date;
      const dl = byId[line.id];
      if (dl && iso(r.date) !== dl.dateISO) {
        affected.push({ id: dl.id, lineId: line.id, name: dl.name, nameFr: dl.nameFr, oldDateISO: dl.dateISO, newDateISO: iso(r.date), moved: false, steps: r.steps, holidaysSkipped: r.holidaysSkipped });
      }
      queue.push(line.id);
    }
  }
  return { movedId, newDateISO, affected };
}
