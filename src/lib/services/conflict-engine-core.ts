// SecurCase conflict engine — pure core (Preview, 2026-12-19).
//
// Beta. The conflict workflow has had high-level review only (Ana);
// it is not a legal opinion and makes no compliance claim. The system
// only FLAGS possible matches with explainable reasons — it never
// clears a conflict by itself. A lawyer must disposition every match
// and record a clearance decision with a rationale before the
// intake-to-matter gate opens. Paralegal/staff may add parties, run
// searches and request review; they cannot clear. Clients have no
// access at all.
//
// Records live in a labelled Preview-synthetic store (see
// conflict-engine.ts) — no schema migration is applied to the
// shared/production database, no email is sent (no provider), and
// all seeded identities are synthetic. Every entity is firm-scoped:
// a party or case from another firm is invisible and unusable here.
// The audit log is append-only with a SHA-256 hash chain so the
// history of every party, search, review and decision can be
// reconstructed and tampering detected.
import { createHash, randomUUID } from "node:crypto";

export const CONFLICT_BETA_LABEL =
  "Beta — conflict workflow has had high-level review only (Ana). " +
  "The system flags possible matches; it never clears a conflict. " +
  "A lawyer decides. This is not a legal opinion.";
export const CONFLICT_STORE_LABEL =
  "Preview-synthetic store — no migration applied to the shared/production " +
  "database. Synthetic identities only; do not enter real client data. " +
  "Email notifications are disabled (no provider).";

export class ConflictBlockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictBlockError";
  }
}

export interface ConflictActor {
  userId: string;
  roles: string[];
}

const LAWYER_ROLES = ["Lawyer", "Firm Owner", "Managing Partner"];
const STAFF_ROLES = [
  ...LAWYER_ROLES, "Paralegal", "Legal Assistant", "Law Clerk", "Accounting Staff",
];
export function isConflictLawyer(actor: ConflictActor): boolean {
  return actor.roles.some((r) => LAWYER_ROLES.includes(r));
}
export function isConflictStaff(actor: ConflictActor): boolean {
  return actor.roles.some((r) => STAFF_ROLES.includes(r));
}
function requireStaff(actor: ConflictActor): void {
  if (!isConflictStaff(actor)) {
    throw new ConflictBlockError(
      "Conflict records are firm-internal. Your role has no access to them.",
    );
  }
}
function requireLawyer(actor: ConflictActor, what: string): void {
  if (!isConflictLawyer(actor)) {
    throw new ConflictBlockError(
      `Only a lawyer can ${what}. Paralegal/staff may request a review instead.`,
    );
  }
}

// ---------- name normalisation & variants ----------

const ORG_SUFFIXES = new Set([
  "inc", "ltd", "corp", "corporation", "llc", "llp", "plc", "co", "company",
  "limited", "incorporated", "ulc", "lp", "gp", "pc", "pa", "esq",
  // Generational / honorific suffixes: "Bob Tremblay Jr." is the same
  // name for flagging purposes as "Bob Tremblay" (QA fix round).
  "jr", "sr", "junior", "senior", "ii", "iii", "iv",
]);
const NICKNAMES: Record<string, string[]> = {
  robert: ["bob", "rob", "bobby", "bert"], bob: ["robert"], rob: ["robert"],
  margaret: ["peggy", "maggie", "meg"], peggy: ["margaret"], maggie: ["margaret"],
  william: ["bill", "will", "willie", "liam"], bill: ["william"], will: ["william"],
  richard: ["rick", "dick", "rich"], rick: ["richard"],
  james: ["jim", "jamie"], jim: ["james"],
  john: ["jack", "johnny"], jack: ["john"],
  michael: ["mike", "mick"], mike: ["michael"],
  elizabeth: ["liz", "beth", "betty", "eliza"], liz: ["elizabeth"], beth: ["elizabeth"],
  katherine: ["kate", "kathy", "kat", "catherine"], catherine: ["kate", "kathy", "katherine"],
  kate: ["katherine", "catherine"],
  jennifer: ["jen", "jenny"], jen: ["jennifer"],
  patricia: ["pat", "tricia"], pat: ["patricia", "patrick"],
  patrick: ["pat", "paddy"],
  thomas: ["tom", "tommy"], tom: ["thomas"],
  charles: ["chuck", "charlie", "chas"], chuck: ["charles"],
  edward: ["ed", "ted", "eddie"], ted: ["edward"],
  joseph: ["joe", "joey"], joe: ["joseph"],
  daniel: ["dan", "danny"], dan: ["daniel"],
  matthew: ["matt"], matt: ["matthew"],
  nicholas: ["nick"], nick: ["nicholas"],
  andrew: ["andy", "drew"], andy: ["andrew"],
  anthony: ["tony"], tony: ["anthony"],
  donald: ["don"], don: ["donald"],
  ronald: ["ron"], ron: ["ronald"],
  kenneth: ["ken"], ken: ["kenneth"],
  steven: ["steve"], stephen: ["steve"], steve: ["steven", "stephen"],
  deborah: ["deb"], deb: ["deborah"],
  susan: ["sue", "suzy"], sue: ["susan"],
  david: ["dave"], dave: ["david"],
  christopher: ["chris"], christina: ["chris", "tina"], chris: ["christopher", "christina"],
  alexander: ["alex"], alexandra: ["alex"], alex: ["alexander", "alexandra"],
  samuel: ["sam"], samantha: ["sam"], sam: ["samuel", "samantha"],
  benjamin: ["ben"], ben: ["benjamin"],
  frederick: ["fred"], fred: ["frederick"],
  henry: ["harry", "hank"], harry: ["henry"],
  albert: ["al", "bert"], alfred: ["al", "fred"], al: ["albert", "alfred"],
  eleanor: ["ellie", "nora"], ellie: ["eleanor"],
  victoria: ["vicky", "tori"], vicky: ["victoria"],
  rebecca: ["becky"], becky: ["rebecca"],
  jessica: ["jess"], jess: ["jessica"],
  amanda: ["mandy"], mandy: ["amanda"],
  jonathan: ["jon"], jon: ["jonathan"],
  nathaniel: ["nate", "nathan"], nathan: ["nate", "nathaniel"],
  zachary: ["zach", "zack"], zach: ["zachary"],
  joshua: ["josh"], josh: ["joshua"],
  timothy: ["tim"], tim: ["timothy"],
  gregory: ["greg"], greg: ["gregory"],
  jeffrey: ["jeff"], jeff: ["jeffrey"],
  lawrence: ["larry"], larry: ["lawrence"],
  gerald: ["jerry", "gerry"], jerry: ["gerald"],
  walter: ["walt"], walt: ["walter"],
  arthur: ["art"], art: ["arthur"],
  eugene: ["gene"], gene: ["eugene"],
  russell: ["rusty"], douglas: ["doug"], doug: ["douglas"],
  francis: ["frank"], frank: ["francis"],
  raymond: ["ray"], ray: ["raymond"],
  harold: ["harry"], peter: ["pete"], pete: ["peter"],
  paul: [], mark: [], luke: [], adam: [], sarah: [], anna: [], mary: [],
};

/** Normalise a person/org name for comparison: strip accents and
 *  punctuation, drop organisation suffixes and middle initials,
 *  collapse whitespace. "Tremblay, Robert J." -> "robert tremblay"
 *  (comma form is reordered), "José  Alvarez" -> "jose alvarez",
 *  "Harbourview Developments Inc." -> "harbourview developments". */
export function normalizeName(raw: string): string {
  let s = (raw ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  s = s.toLowerCase().replace(/&/g, " and ");
  // "Last, First Middle" -> "First Middle Last" (single comma, person form)
  const comma = s.split(",");
  if (comma.length === 2 && comma[0].trim() && comma[1].trim()
      && !ORG_SUFFIXES.has(comma[1].trim().replace(/\./g, ""))) {
    s = `${comma[1]} ${comma[0]}`;
  }
  const tokens = s
    .replace(/['’`]/g, "")
    .replace(/[-_/]/g, " ")
    .replace(/[^a-z0-9 ]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .filter((t) => !ORG_SUFFIXES.has(t));
  // Drop single-letter middle initials (keep a lone initial name intact).
  const kept = tokens.filter((t, i) => t.length > 1 || i === 0 || tokens.length <= 2);
  return kept.join(" ").trim();
}

export function nameTokens(normalized: string): string[] {
  return normalized.split(/\s+/).filter(Boolean);
}

/** All comparison variants of a name: normalised, token-sorted
 *  (surname-first without a comma, e.g. "Tremblay Robert"),
 *  nickname-expanded at ANY token position (so a swapped
 *  "Tremblay Bob" still expands to Robert), compound-surname
 *  partials (dropping one non-first token: "Mary Smith-Jones" ->
 *  "mary smith" / "mary jones"), first-initial + rest. Scoring
 *  (scorePartyMatch) actually consumes these variants — they are
 *  not decorative (QA fix round: swapped/hyphen false negatives). */
export function nameVariants(raw: string): string[] {
  const norm = normalizeName(raw);
  const tokens = nameTokens(norm);
  const out = new Set<string>([norm]);
  if (tokens.length > 1) {
    out.add([...tokens].sort().join(" "));
    out.add([tokens[0][0], ...tokens.slice(1)].join(" "));
    tokens.forEach((token, i) => {
      for (const nick of NICKNAMES[token] ?? []) {
        const swapped = [...tokens];
        swapped[i] = nick;
        out.add(swapped.join(" "));
        out.add([...swapped].sort().join(" "));
      }
    });
    if (tokens.length > 2) {
      for (let i = 0; i < tokens.length; i++) {
        out.add(tokens.filter((_, j) => j !== i).join(" "));
      }
    }
  }
  return [...out].filter(Boolean);
}

/** Classic Soundex, for explainable phonetic similarity. */
export function soundex(token: string): string {
  const t = token.toLowerCase().replace(/[^a-z]/g, "");
  if (!t) return "";
  const codes: Record<string, string> = {
    b: "1", f: "1", p: "1", v: "1", c: "2", g: "2", j: "2", k: "2", q: "2",
    s: "2", x: "2", z: "2", d: "3", t: "3", l: "4", m: "5", n: "5", r: "6",
  };
  let out = t[0].toUpperCase();
  let prev = codes[t[0]] ?? "";
  for (const ch of t.slice(1)) {
    const code = codes[ch] ?? "";
    if (code && code !== prev) out += code;
    if (ch !== "h" && ch !== "w") prev = code;
    if (out.length === 4) break;
  }
  return (out + "000").slice(0, 4);
}

export function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

function tokenSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if ((NICKNAMES[a] ?? []).includes(b) || (NICKNAMES[b] ?? []).includes(a)) return 0.92;
  if (a.length === 1 || b.length === 1) return a[0] === b[0] ? 0.6 : 0;
  const dist = levenshtein(a, b);
  const sim = 1 - dist / Math.max(a.length, b.length);
  // Phonetic boost only when the spellings are already close.
  // Soundex alone equates Jane/John (both J500, edit similarity
  // 0.25) and previously scored Jane Smith vs John Smith 83%
  // "strong" — different people with a common surname must stay
  // below strong (QA calibration fix).
  if (sim >= 0.6 && soundex(a) === soundex(b)) return Math.max(sim, 0.8);
  return sim;
}

// ---------- records ----------

export type PartyKind = "person" | "organization";
export type PartyRelationship =
  | "client" | "former_client" | "opposing" | "related" | "witness" | "other";

export interface PartyIdentity {
  id: string;
  organizationId: string;
  kind: PartyKind;
  displayName: string;
  normalizedName: string;
  aliases: string[];
  normalizedAliases: string[];
  /** Synthetic date of birth (YYYY-MM-DD), person only. */
  dob: string | null;
  /** Synthetic organisation identifier (e.g. corporation number). */
  orgIdentifier: string | null;
  relationship: PartyRelationship;
  matterRefs: string[];
  source: string;
  dedupeKey: string;
  synthetic: true;
  createdById: string;
  createdAt: string;
}

export type MatchBand = "exact" | "strong" | "possible";
export interface ConflictMatch {
  id: string;
  partyId: string;
  partyName: string;
  partyRelationship: PartyRelationship;
  matterRefs: string[];
  queryName: string;
  queryRole: string;
  score: number;
  band: MatchBand;
  reasons: string[];
  disposition: {
    status: "dismissed" | "confirmed" | "needs_info";
    byId: string;
    at: string;
    note: string;
  } | null;
}

export type ConflictCaseStatus =
  | "awaiting_review" | "cleared" | "confirmed_conflict" | "matter_opened";

export interface ConflictCase {
  id: string;
  organizationId: string;
  title: string;
  prospectiveClientName: string;
  parties: { name: string; role: string; dob: string | null; orgIdentifier: string | null }[];
  status: ConflictCaseStatus;
  matches: ConflictMatch[];
  searchRunAt: string;
  searchSummary: string;
  decision: {
    decision: "cleared" | "confirmed_conflict";
    byId: string;
    byRoles: string[];
    at: string;
    rationale: string;
    conditions: string | null;
  } | null;
  reviewRequests: { byId: string; byRoles: string[]; at: string; note: string }[];
  matterStub: { id: string; reference: string; openedById: string; at: string } | null;
  dedupeKey: string;
  synthetic: true;
  createdById: string;
  createdAt: string;
}

export interface ConflictAuditEvent {
  seq: number;
  organizationId: string;
  at: string;
  actorId: string;
  actorRoles: string[];
  action: string;
  entityType: "PartyIdentity" | "ConflictCase" | "ConflictSearch";
  entityId: string | null;
  detail: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

export interface ConflictState {
  seeded: boolean;
  parties: PartyIdentity[];
  cases: ConflictCase[];
  audit: ConflictAuditEvent[];
  /** Tail-truncation anchor: event count + head hash, updated on
   *  every append. Deleting events from the END of the log leaves a
   *  self-consistent prefix chain, so the chain alone cannot detect
   *  it — the anchor can (QA fix round). Optional only so Preview
   *  state written before the anchor existed still loads; it is
   *  backfilled from the loaded log on first read (trust on first
   *  load, labelled in the delivery doc). */
  auditAnchor?: { count: number; headHash: string };
}

const GENESIS = "0".repeat(64);

export function emptyConflictState(): ConflictState {
  return {
    seeded: false, parties: [], cases: [], audit: [],
    auditAnchor: { count: 0, headHash: GENESIS },
  };
}
function auditHash(e: Omit<ConflictAuditEvent, "hash">): string {
  return createHash("sha256")
    .update(JSON.stringify([
      e.seq, e.organizationId, e.at, e.actorId, e.actorRoles, e.action,
      e.entityType, e.entityId, e.detail, e.prevHash,
    ]))
    .digest("hex");
}
function appendAudit(
  state: ConflictState, orgId: string, actor: ConflictActor, action: string,
  entityType: ConflictAuditEvent["entityType"], entityId: string | null,
  detail: Record<string, unknown>, now: Date,
): ConflictAuditEvent {
  const prev = state.audit[state.audit.length - 1];
  const base: Omit<ConflictAuditEvent, "hash"> = {
    seq: (prev?.seq ?? 0) + 1,
    organizationId: orgId,
    at: now.toISOString(),
    actorId: actor.userId,
    actorRoles: [...actor.roles],
    action, entityType, entityId,
    // Deep-copy the detail: callers pass live arrays (e.g. a party's
    // aliases) that later merges mutate in place, which would
    // silently rewrite this event and break its hash (QA fix round).
    detail: JSON.parse(JSON.stringify(detail)) as Record<string, unknown>,
    prevHash: prev?.hash ?? GENESIS,
  };
  const event = { ...base, hash: auditHash(base) };
  state.audit.push(event);
  state.auditAnchor = { count: state.audit.length, headHash: event.hash };
  return event;
}

/** Verify the append-only hash chain plus the tail anchor. Any
 *  edit, deletion or reorder of a past event breaks the chain;
 *  truncating events off the end (a valid prefix) is caught by the
 *  anchor count/head-hash mismatch. */
export function verifyAuditChain(state: ConflictState): {
  ok: boolean; events: number; brokenAtSeq: number | null;
  truncated: boolean; expectedEvents: number | null;
} {
  let prevHash = GENESIS;
  for (let i = 0; i < state.audit.length; i++) {
    const e = state.audit[i];
    if (e.seq !== i + 1 || e.prevHash !== prevHash) {
      return { ok: false, events: state.audit.length, brokenAtSeq: e.seq, truncated: false, expectedEvents: state.auditAnchor?.count ?? null };
    }
    const { hash, ...rest } = e;
    if (auditHash(rest) !== hash) {
      return { ok: false, events: state.audit.length, brokenAtSeq: e.seq, truncated: false, expectedEvents: state.auditAnchor?.count ?? null };
    }
    prevHash = hash;
  }
  const anchor = state.auditAnchor;
  if (anchor && (anchor.count !== state.audit.length || anchor.headHash !== prevHash)) {
    return {
      ok: false, events: state.audit.length,
      brokenAtSeq: state.audit.length + 1,
      truncated: anchor.count > state.audit.length,
      expectedEvents: anchor.count,
    };
  }
  return { ok: true, events: state.audit.length, brokenAtSeq: null, truncated: false, expectedEvents: anchor?.count ?? null };
}

/** Reconstruct case statuses and counts from the audit log alone and
 *  compare with live state — the reconstruction check. */
export function reconstructFromAudit(state: ConflictState, orgId: string) {
  const caseStatus = new Map<string, string>();
  let partiesCreated = 0;
  let searchesRun = 0;
  let decisions = 0;
  let mattersOpened = 0;
  for (const e of state.audit) {
    if (e.organizationId !== orgId) continue;
    if (e.action === "party.created") partiesCreated++;
    if (e.action === "case.search_run") searchesRun++;
    if (e.action === "case.created" && e.entityId) caseStatus.set(e.entityId, "awaiting_review");
    if (e.action === "case.cleared" && e.entityId) { caseStatus.set(e.entityId, "cleared"); decisions++; }
    if (e.action === "case.confirmed_conflict" && e.entityId) { caseStatus.set(e.entityId, "confirmed_conflict"); decisions++; }
    if (e.action === "case.reopened" && e.entityId) caseStatus.set(e.entityId, "awaiting_review");
    if (e.action === "case.matter_opened" && e.entityId) { caseStatus.set(e.entityId, "matter_opened"); mattersOpened++; }
  }
  const live = state.cases.filter((c) => c.organizationId === orgId);
  const mismatches = live.filter((c) => caseStatus.get(c.id) !== c.status).map((c) => c.id);
  const liveParties = state.parties.filter((p) => p.organizationId === orgId).length;
  return {
    partiesCreated, liveParties, searchesRun, decisions, mattersOpened,
    casesReconstructed: caseStatus.size, liveCases: live.length,
    mismatches,
    complete: mismatches.length === 0 && partiesCreated === liveParties
      && caseStatus.size === live.length,
  };
}

// ---------- matching (explainable; flags only, never decides) ----------

export interface PartyQuery {
  name: string;
  role: string;
  dob?: string | null;
  orgIdentifier?: string | null;
}

/** One alignment of two token lists (surname = last token). */
function alignTokens(
  qT: string[], cT: string[], queryName: string, partyName: string,
): { s: number; why: string } {
  const surnameSim = tokenSimilarity(qT[qT.length - 1], cT[cT.length - 1]);
  const firstSim = tokenSimilarity(qT[0], cT[0]);
  const shared = qT.filter((t) => cT.some((c) => tokenSimilarity(t, c) >= 0.85)).length;
  const tokenSetSim = shared / Math.max(qT.length, cT.length);
  let s = Math.round(100 * (0.45 * surnameSim + 0.35 * firstSim + 0.2 * tokenSetSim));
  let why = "";
  if (surnameSim === 1 && firstSim >= 0.9 && qT[0] !== cT[0]) {
    why = `Same surname; “${qT[0]}” is a known variant of “${cT[0]}”`;
    s = Math.max(s, 90);
  } else if (surnameSim === 1 && firstSim >= 0.6 && qT[0].length === 1) {
    why = `Same surname; first initial “${qT[0].toUpperCase()}.” matches “${cT[0]}”`;
    s = Math.max(s, 78);
  } else if (surnameSim >= 0.8 && surnameSim < 1 && firstSim >= 0.85) {
    why = `Similar names (“${queryName}” vs “${partyName}”) — possible spelling variant`;
    s = Math.max(s, 82);
  } else if (soundex(qT[qT.length - 1]) === soundex(cT[cT.length - 1])
      && firstSim >= 0.85 && surnameSim >= 0.6) {
    why = "Names sound alike (phonetic surname match) with matching first name";
    s = Math.max(s, 74);
  } else if (tokenSetSim >= 0.66 && surnameSim >= 0.85) {
    why = "Most name tokens match, including the surname";
  }
  return { s, why };
}

/** Comparison forms of a normalised name, derived from
 *  nameVariants, each with a score cap reflecting how much the
 *  transformation itself proves: exact order 94 (fuzzy path never
 *  claims exact), token-reordered 92, nickname-expanded 90,
 *  compound-name partial (one token dropped) 86. Initial-only
 *  variants are excluded here — an initial is scored by the
 *  alignment branch (78), never as an exact form match. */
function variantForms(normalized: string): { form: string; cap: number; why: string }[] {
  const tokens = nameTokens(normalized);
  const hasInitial = tokens.some((t) => t.length === 1);
  const forms: { form: string; cap: number; why: string }[] = [];
  for (const form of nameVariants(normalized)) {
    const fT = nameTokens(form);
    if (!hasInitial && fT.some((t) => t.length === 1)) continue;
    if (form === normalized) {
      forms.push({ form, cap: 94, why: "" });
    } else if (fT.length < tokens.length) {
      forms.push({ form, cap: 86, why: "Matches part of a compound/hyphenated name" });
    } else if ([...fT].sort().join(" ") === [...tokens].sort().join(" ")) {
      forms.push({ form, cap: 92, why: "Name tokens match in a different order (surname first, no comma?)" });
    } else {
      forms.push({ form, cap: 90, why: "Nickname/variant form of the name matches" });
    }
  }
  return forms;
}

export function scorePartyMatch(
  query: PartyQuery, party: PartyIdentity,
): { score: number; band: MatchBand; reasons: string[] } | null {
  const reasons: string[] = [];
  let score = 0;
  const qNorm = normalizeName(query.name);
  if (!qNorm) return null;

  if (query.orgIdentifier && party.orgIdentifier
      && query.orgIdentifier.trim().toUpperCase() === party.orgIdentifier.trim().toUpperCase()) {
    score = Math.max(score, 100);
    reasons.push(`Same organisation identifier (${party.orgIdentifier})`);
  }
  if (qNorm === party.normalizedName) {
    score = Math.max(score, 100);
    reasons.push("Exact normalised name match");
  } else if (party.normalizedAliases.includes(qNorm)) {
    score = Math.max(score, 97);
    reasons.push(`Matches a recorded alias (“${party.aliases[party.normalizedAliases.indexOf(qNorm)]}”)`);
  } else {
    // Variant / fuzzy comparison against name and aliases. Every
    // nameVariants form of the query (token-sorted for surname-first
    // without a comma, nickname-expanded at any position,
    // compound-surname partials) is aligned against every form of
    // the candidate, capped by what the transformation proves.
    // This closes the swapped-order and hyphen-partial false
    // negatives (QA fix round).
    const candidates = [party.normalizedName, ...party.normalizedAliases];
    let best = 0;
    let bestWhy = "";
    const qForms = variantForms(qNorm);
    for (const cand of candidates) {
      const cT = nameTokens(cand);
      if (!cT.length) continue;
      for (const qf of qForms) {
        for (const cf of variantForms(cand)) {
          const aligned = alignTokens(
            nameTokens(qf.form), nameTokens(cf.form), query.name, party.displayName,
          );
          const cap = Math.min(qf.cap, cf.cap);
          const s = Math.min(aligned.s, cap);
          if (s > best) {
            best = s;
            bestWhy = aligned.s <= cap && aligned.why
              ? aligned.why
              : (qf.why || cf.why || aligned.why);
          }
        }
      }
      // Exact token subset with 2+ tokens (compound/hyphenated name
      // used in part, possibly with more than one extra token):
      // "Mary Smith" vs "Mary Smith-Jones" and the reverse.
      const qT = nameTokens(qNorm);
      const [small, large] = qT.length <= cT.length ? [qT, cT] : [cT, qT];
      if (small.length >= 2 && large.length > small.length
          && small.every((t) => large.includes(t)) && best < 86) {
        best = 86;
        bestWhy = "Matches part of a compound/hyphenated name";
      }
    }
    if (best >= 50) {
      score = Math.max(score, best);
      if (bestWhy) reasons.push(bestWhy);
      else reasons.push(`Fuzzy name similarity ${best}%`);
    }
  }
  if (query.dob && party.dob) {
    if (query.dob === party.dob) {
      score = Math.min(100, score + 8);
      reasons.push("Same date of birth on file (synthetic)");
    } else if (score >= 75) {
      reasons.push("Date of birth differs — may be a different person; lawyer to confirm");
    }
  }
  if (score < 50) return null;
  reasons.push(
    `On file as ${party.relationship.replace("_", " ")}` +
    (party.matterRefs.length ? ` (${party.matterRefs.join(", ")})` : ""),
  );
  const band: MatchBand = score >= 95 ? "exact" : score >= 75 ? "strong" : "possible";
  return { score, band, reasons };
}

function runSearch(
  state: ConflictState, orgId: string, queries: PartyQuery[],
): ConflictMatch[] {
  const matches: ConflictMatch[] = [];
  for (const q of queries) {
    for (const party of state.parties) {
      if (party.organizationId !== orgId) continue; // firm isolation
      const hit = scorePartyMatch(q, party);
      if (!hit) continue;
      matches.push({
        id: randomUUID(),
        partyId: party.id, partyName: party.displayName,
        partyRelationship: party.relationship, matterRefs: [...party.matterRefs],
        queryName: q.name, queryRole: q.role,
        score: hit.score, band: hit.band, reasons: hit.reasons,
        disposition: null,
      });
    }
  }
  return matches.sort((a, b) => b.score - a.score);
}

// ---------- parties ----------

export interface AddPartyInput {
  kind: PartyKind;
  displayName: string;
  aliases?: string[];
  dob?: string | null;
  orgIdentifier?: string | null;
  relationship: PartyRelationship;
  matterRefs?: string[];
  source?: string;
}

export function partyDedupeKey(orgId: string, input: AddPartyInput): string {
  const ident = input.kind === "organization"
    ? (input.orgIdentifier?.trim().toUpperCase() || normalizeName(input.displayName))
    : `${normalizeName(input.displayName)}|${input.dob ?? ""}`;
  return createHash("sha256").update(`${orgId}|${input.kind}|${ident}`).digest("hex");
}

/** Add a shared party/org identity. Idempotent: resubmitting the same
 *  party (same normalised name + DOB, or same org identifier) returns
 *  the existing record and merges any new aliases/matter refs instead
 *  of creating a duplicate. */
export function addParty(
  state: ConflictState, orgId: string, actor: ConflictActor,
  input: AddPartyInput, now = new Date(),
): { party: PartyIdentity; created: boolean } {
  requireStaff(actor);
  const displayName = input.displayName.trim();
  if (!displayName || !normalizeName(displayName)) {
    throw new ConflictBlockError("Enter the party name.");
  }
  if (input.dob && !/^\d{4}-\d{2}-\d{2}$/.test(input.dob)) {
    throw new ConflictBlockError("Date of birth must be YYYY-MM-DD (synthetic data only).");
  }
  const dedupeKey = partyDedupeKey(orgId, input);
  const existing = state.parties.find(
    (p) => p.organizationId === orgId && p.dedupeKey === dedupeKey,
  );
  const aliases = [...new Set((input.aliases ?? []).map((a) => a.trim()).filter(Boolean))];
  if (existing) {
    let merged = false;
    for (const alias of aliases) {
      if (!existing.normalizedAliases.includes(normalizeName(alias))
          && normalizeName(alias) !== existing.normalizedName) {
        existing.aliases.push(alias);
        existing.normalizedAliases.push(normalizeName(alias));
        merged = true;
      }
    }
    for (const ref of input.matterRefs ?? []) {
      if (!existing.matterRefs.includes(ref)) { existing.matterRefs.push(ref); merged = true; }
    }
    appendAudit(state, orgId, actor, merged ? "party.merged" : "party.idempotent_replay",
      "PartyIdentity", existing.id, { displayName: existing.displayName, merged }, now);
    return { party: existing, created: false };
  }
  const party: PartyIdentity = {
    id: randomUUID(), organizationId: orgId, kind: input.kind,
    displayName, normalizedName: normalizeName(displayName),
    aliases, normalizedAliases: aliases.map(normalizeName),
    dob: input.kind === "person" ? (input.dob ?? null) : null,
    orgIdentifier: input.kind === "organization" ? (input.orgIdentifier?.trim() || null) : null,
    relationship: input.relationship,
    matterRefs: [...new Set(input.matterRefs ?? [])],
    source: input.source ?? "manual", dedupeKey, synthetic: true,
    createdById: actor.userId, createdAt: now.toISOString(),
  };
  state.parties.push(party);
  appendAudit(state, orgId, actor, "party.created", "PartyIdentity", party.id,
    { displayName, kind: input.kind, relationship: input.relationship, aliases: [...aliases] }, now);
  return { party, created: true };
}

export function listParties(state: ConflictState, orgId: string, actor: ConflictActor): PartyIdentity[] {
  requireStaff(actor);
  return state.parties.filter((p) => p.organizationId === orgId);
}

/** Standalone conflict search. Flags only — running a search never
 *  clears anything and never opens the matter gate. */
export function searchConflicts(
  state: ConflictState, orgId: string, actor: ConflictActor,
  query: PartyQuery, now = new Date(),
): ConflictMatch[] {
  requireStaff(actor);
  if (!query.name.trim()) throw new ConflictBlockError("Enter a name to search.");
  const matches = runSearch(state, orgId, [query]);
  appendAudit(state, orgId, actor, "case.search_run", "ConflictSearch", null,
    { queryName: query.name, queryRole: query.role, matchCount: matches.length,
      topScore: matches[0]?.score ?? null }, now);
  return matches;
}

// ---------- intake cases & the matter gate ----------

export interface CreateCaseInput {
  title: string;
  prospectiveClientName: string;
  parties?: PartyQuery[];
  idempotencyKey?: string;
}

export function caseDedupeKey(orgId: string, input: CreateCaseInput): string {
  if (input.idempotencyKey?.trim()) {
    return createHash("sha256").update(`${orgId}|key|${input.idempotencyKey.trim()}`).digest("hex");
  }
  const parties = (input.parties ?? [])
    .map((p) => `${normalizeName(p.name)}:${p.role.toLowerCase()}`).sort().join(";");
  return createHash("sha256")
    .update(`${orgId}|${normalizeName(input.title)}|${normalizeName(input.prospectiveClientName)}|${parties}`)
    .digest("hex");
}

/** Open an intake conflict case and run the search immediately.
 *  Status is ALWAYS awaiting_review afterwards — even with zero
 *  matches, a lawyer must record the clearance decision (no
 *  autonomous clearance). Idempotent on resubmit. */
export function createConflictCase(
  state: ConflictState, orgId: string, actor: ConflictActor,
  input: CreateCaseInput, now = new Date(),
): { conflictCase: ConflictCase; created: boolean } {
  requireStaff(actor);
  const title = input.title.trim();
  const prospective = input.prospectiveClientName.trim();
  if (!title) throw new ConflictBlockError("Give the intake a title.");
  if (!prospective) throw new ConflictBlockError("Enter the prospective client name.");
  const dedupeKey = caseDedupeKey(orgId, input);
  const existing = state.cases.find(
    (c) => c.organizationId === orgId && c.dedupeKey === dedupeKey,
  );
  if (existing) {
    appendAudit(state, orgId, actor, "case.idempotent_replay", "ConflictCase",
      existing.id, { title: existing.title, status: existing.status }, now);
    return { conflictCase: existing, created: false };
  }
  const parties = (input.parties ?? [])
    .filter((p) => p.name.trim())
    .map((p) => ({
      name: p.name.trim(), role: p.role.trim() || "related party",
      dob: p.dob ?? null, orgIdentifier: p.orgIdentifier ?? null,
    }));
  const queries: PartyQuery[] = [
    { name: prospective, role: "prospective client" },
    ...parties,
  ];
  const matches = runSearch(state, orgId, queries);
  const conflictCase: ConflictCase = {
    id: randomUUID(), organizationId: orgId, title,
    prospectiveClientName: prospective, parties,
    status: "awaiting_review", matches,
    searchRunAt: now.toISOString(),
    searchSummary: matches.length
      ? `${matches.length} possible match(es) flagged for lawyer review — system has not decided anything.`
      : "No matches flagged. A lawyer must still record the clearance decision — the system does not clear intakes by itself.",
    decision: null, reviewRequests: [], matterStub: null,
    dedupeKey, synthetic: true, createdById: actor.userId,
    createdAt: now.toISOString(),
  };
  state.cases.push(conflictCase);
  appendAudit(state, orgId, actor, "case.created", "ConflictCase", conflictCase.id,
    { title, prospectiveClientName: prospective, partyCount: parties.length }, now);
  appendAudit(state, orgId, actor, "case.search_run", "ConflictCase", conflictCase.id,
    { matchCount: matches.length, topScore: matches[0]?.score ?? null,
      bands: matches.map((m) => m.band) }, now);
  return { conflictCase, created: true };
}

function getCase(state: ConflictState, orgId: string, caseId: string): ConflictCase {
  const found = state.cases.find((c) => c.id === caseId && c.organizationId === orgId);
  if (!found) throw new ConflictBlockError("That conflict case does not exist in your firm.");
  return found;
}
export function listCases(state: ConflictState, orgId: string, actor: ConflictActor): ConflictCase[] {
  requireStaff(actor);
  return state.cases.filter((c) => c.organizationId === orgId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
export function getCaseForActor(
  state: ConflictState, orgId: string, actor: ConflictActor, caseId: string,
): ConflictCase {
  requireStaff(actor);
  return getCase(state, orgId, caseId);
}

/** Paralegal/staff (or a lawyer) ask a lawyer to review. Idempotent
 *  per actor while the case is awaiting review. */
export function requestReview(
  state: ConflictState, orgId: string, actor: ConflictActor,
  caseId: string, note: string, now = new Date(),
): ConflictCase {
  requireStaff(actor);
  const conflictCase = getCase(state, orgId, caseId);
  if (conflictCase.status !== "awaiting_review") {
    throw new ConflictBlockError(`This case is ${conflictCase.status.replace("_", " ")} — review can only be requested while it is awaiting review.`);
  }
  if (conflictCase.reviewRequests.some((r) => r.byId === actor.userId)) {
    return conflictCase;
  }
  conflictCase.reviewRequests.push({
    byId: actor.userId, byRoles: [...actor.roles], at: now.toISOString(),
    note: note.trim() || "Please review this conflict check.",
  });
  appendAudit(state, orgId, actor, "case.review_requested", "ConflictCase",
    conflictCase.id, { note: note.trim() }, now);
  return conflictCase;
}

/** Lawyer dispositions one flagged match. */
export function dispositionMatch(
  state: ConflictState, orgId: string, actor: ConflictActor,
  caseId: string, matchId: string,
  status: "dismissed" | "confirmed" | "needs_info", note: string, now = new Date(),
): ConflictCase {
  requireLawyer(actor, "disposition a flagged match");
  const conflictCase = getCase(state, orgId, caseId);
  if (conflictCase.status !== "awaiting_review") {
    throw new ConflictBlockError("Matches can only be dispositioned while the case is awaiting review.");
  }
  const match = conflictCase.matches.find((m) => m.id === matchId);
  if (!match) throw new ConflictBlockError("That match does not exist on this case.");
  if (!note.trim()) throw new ConflictBlockError("Record why — a note is required for every disposition.");
  match.disposition = { status, byId: actor.userId, at: now.toISOString(), note: note.trim() };
  appendAudit(state, orgId, actor, "case.match_dispositioned", "ConflictCase",
    conflictCase.id, { matchId, partyName: match.partyName, status, note: note.trim() }, now);
  return conflictCase;
}

/** The human clearance decision. Lawyer only, rationale required.
 *  Clearing is hard-blocked while any match is undispositioned,
 *  marked needs_info, or confirmed. */
export function decideCase(
  state: ConflictState, orgId: string, actor: ConflictActor,
  caseId: string, decision: "cleared" | "confirmed_conflict",
  rationale: string, conditions?: string | null, now = new Date(),
): ConflictCase {
  requireLawyer(actor, "clear or confirm a conflict");
  const conflictCase = getCase(state, orgId, caseId);
  if (conflictCase.status !== "awaiting_review") {
    throw new ConflictBlockError(`This case is already ${conflictCase.status.replace("_", " ")}. Reopen it before recording a new decision.`);
  }
  if (rationale.trim().length < 10) {
    throw new ConflictBlockError("Record the rationale (at least 10 characters) — clearance history must explain itself.");
  }
  if (decision === "cleared") {
    const open = conflictCase.matches.filter((m) => !m.disposition);
    if (open.length) {
      throw new ConflictBlockError(
        `${open.length} flagged match(es) have no lawyer disposition yet — disposition every match before clearing.`,
      );
    }
    const needsInfo = conflictCase.matches.filter((m) => m.disposition?.status === "needs_info");
    if (needsInfo.length) {
      throw new ConflictBlockError("A match is marked “needs more information” — resolve it before clearing.");
    }
    const confirmed = conflictCase.matches.filter((m) => m.disposition?.status === "confirmed");
    if (confirmed.length) {
      throw new ConflictBlockError("A match is confirmed as the same party — this case cannot be cleared; confirm the conflict instead.");
    }
  }
  conflictCase.status = decision;
  conflictCase.decision = {
    decision, byId: actor.userId, byRoles: [...actor.roles],
    at: now.toISOString(), rationale: rationale.trim(),
    conditions: conditions?.trim() || null,
  };
  appendAudit(state, orgId, actor,
    decision === "cleared" ? "case.cleared" : "case.confirmed_conflict",
    "ConflictCase", conflictCase.id,
    { rationale: rationale.trim(), conditions: conditions?.trim() || null,
      matchCount: conflictCase.matches.length }, now);
  return conflictCase;
}

/** Lawyer reopens a decided case (new information). The prior
 *  decision stays in the audit history; the gate closes again. */
export function reopenCase(
  state: ConflictState, orgId: string, actor: ConflictActor,
  caseId: string, reason: string, now = new Date(),
): ConflictCase {
  requireLawyer(actor, "reopen a conflict case");
  const conflictCase = getCase(state, orgId, caseId);
  if (conflictCase.status === "matter_opened") {
    throw new ConflictBlockError("A matter has already been opened from this case — it cannot be reopened here.");
  }
  if (conflictCase.status === "awaiting_review") {
    throw new ConflictBlockError("This case is already awaiting review.");
  }
  if (!reason.trim()) throw new ConflictBlockError("Record why the case is being reopened.");
  const prior = conflictCase.status;
  conflictCase.status = "awaiting_review";
  conflictCase.decision = null;
  appendAudit(state, orgId, actor, "case.reopened", "ConflictCase",
    conflictCase.id, { priorStatus: prior, reason: reason.trim() }, now);
  return conflictCase;
}

/** THE intake-to-matter gate. Hard block unless a lawyer has cleared
 *  this exact case. Staff may open the (synthetic Preview) matter
 *  once cleared; clients never. Idempotent once opened. */
export function openMatterFromCase(
  state: ConflictState, orgId: string, actor: ConflictActor,
  caseId: string, now = new Date(),
): ConflictCase {
  requireStaff(actor);
  const conflictCase = getCase(state, orgId, caseId);
  if (conflictCase.status === "matter_opened" && conflictCase.matterStub) {
    appendAudit(state, orgId, actor, "case.matter_open_idempotent_replay",
      "ConflictCase", conflictCase.id, { reference: conflictCase.matterStub.reference }, now);
    return conflictCase;
  }
  if (conflictCase.status !== "cleared") {
    appendAudit(state, orgId, actor, "case.matter_open_blocked", "ConflictCase",
      conflictCase.id, { status: conflictCase.status }, now);
    throw new ConflictBlockError(
      conflictCase.status === "confirmed_conflict"
        ? "Hard block: a lawyer confirmed this conflict. No matter can be opened from this intake."
        : "Hard block: this intake has not been cleared by a lawyer. The matter gate stays closed until clearance is recorded.",
    );
  }
  const seq = state.cases.filter((c) => c.organizationId === orgId && c.matterStub).length + 1;
  conflictCase.matterStub = {
    id: randomUUID(),
    reference: `SYN-M-${String(seq).padStart(4, "0")}`,
    openedById: actor.userId, at: now.toISOString(),
  };
  conflictCase.status = "matter_opened";
  appendAudit(state, orgId, actor, "case.matter_opened", "ConflictCase",
    conflictCase.id, { reference: conflictCase.matterStub.reference,
      clearedById: conflictCase.decision?.byId ?? null }, now);
  return conflictCase;
}

/** Gate for the real matter-creation path: if this firm has an
 *  unresolved conflict case whose prospective client (or a named
 *  party) is a strong-or-better match for this client name, matter
 *  creation is hard-blocked. Variant/nickname-aware (QA HIGH fix):
 *  the comparison reuses scorePartyMatch, so "Robert Tremblay",
 *  "B. Tremblay", "Bob-Tremblay", "Bob Tremblay Jr." and a typo'd
 *  "Bob Tremblai" all block against an unresolved "Bob Tremblay"
 *  case — exact-normalised-name equality was bypassable by any
 *  name variant. Only strong+ (>=75) blocks: a merely possible
 *  match (e.g. Jane Smith vs an unresolved John Smith case, 73%)
 *  and cleared/matter-opened cases do not block, and neither do
 *  unrelated names. No case = no block from the engine (the legacy
 *  client conflict gate still applies on its own). A block appends
 *  to the audit hash chain when an actor is supplied (the real
 *  matter/intake paths always supply one). */
export function assertNoUnresolvedConflict(
  state: ConflictState, orgId: string, clientName: string,
  actor?: ConflictActor, now = new Date(),
): void {
  if (!normalizeName(clientName)) return;
  for (const c of state.cases) {
    if (c.organizationId !== orgId) continue;
    if (c.status !== "awaiting_review" && c.status !== "confirmed_conflict") continue;
    const names = [
      { name: c.prospectiveClientName, role: "prospective client" },
      ...c.parties.map((p) => ({ name: p.name, role: p.role })),
    ];
    for (const named of names) {
      const hit = scorePartyMatch(
        { name: clientName, role: "matter client" },
        {
          id: c.id, organizationId: orgId, kind: "person",
          displayName: named.name, normalizedName: normalizeName(named.name),
          aliases: [], normalizedAliases: [], dob: null, orgIdentifier: null,
          relationship: "other", matterRefs: [], source: "conflict-case",
          dedupeKey: c.dedupeKey, synthetic: true,
          createdById: c.createdById, createdAt: c.createdAt,
        },
      );
      if (!hit || hit.score < 75) continue; // strong+ only
      if (actor) {
        appendAudit(state, orgId, actor, "case.matter_open_blocked", "ConflictCase",
          c.id, {
            via: "real_matter_path", clientName, matchedName: named.name,
            matchedRole: named.role, score: hit.score, band: hit.band,
            status: c.status,
          }, now);
      }
      throw new ConflictBlockError(
        c.status === "confirmed_conflict"
          ? `Hard block: the conflict engine has a confirmed conflict matching ${clientName} (“${c.title}”, ${hit.band} match ${hit.score}% to ${named.name}). No matter can be opened.`
          : `Hard block: the conflict engine case “${c.title}” matching ${clientName} (${hit.band} match ${hit.score}% to ${named.name}) is awaiting lawyer clearance. Clear it in Conflicts before opening a matter.`,
      );
    }
  }
}

export function caseHistory(
  state: ConflictState, orgId: string, actor: ConflictActor, caseId: string,
): ConflictAuditEvent[] {
  requireStaff(actor);
  getCase(state, orgId, caseId);
  return state.audit.filter((e) => e.organizationId === orgId && e.entityId === caseId);
}
