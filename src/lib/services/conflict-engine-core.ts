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
  margaret: ["peggy", "maggie", "meg", "rita", "daisy", "peg", "marge", "greta"], peggy: ["margaret"], maggie: ["margaret"],
  rita: ["margaret", "margarita"], margarita: ["rita"],
  william: ["bill", "will", "willie", "liam", "billy"], bill: ["william"], will: ["william"],
  richard: ["rick", "dick", "rich", "ricky", "richie"], rick: ["richard"],
  james: ["jim", "jamie", "jimmy"], jim: ["james"],
  john: ["jack", "johnny"], jack: ["john"],
  michael: ["mike", "mick", "mickey"], mike: ["michael"],
  elizabeth: ["liz", "beth", "betty", "eliza", "lisa", "bess", "betsy", "libby", "elsie"], liz: ["elizabeth"], beth: ["elizabeth"],
  katherine: ["kate", "kathy", "kat", "catherine", "kitty", "kay", "katie"], catherine: ["kate", "kathy", "katherine", "kitty", "kay", "katie"],
  kate: ["katherine", "catherine"],
  jennifer: ["jen", "jenny"], jen: ["jennifer"],
  patricia: ["pat", "tricia", "patti", "trish"], pat: ["patricia", "patrick"],
  patrick: ["pat", "paddy"],
  thomas: ["tom", "tommy"], tom: ["thomas"],
  charles: ["chuck", "charlie", "chas"], chuck: ["charles"],
  edward: ["ed", "ted", "eddie", "ned", "teddy"], ted: ["edward"],
  joseph: ["joe", "joey"], joe: ["joseph"],
  daniel: ["dan", "danny"], dan: ["daniel"],
  matthew: ["matt"], matt: ["matthew"],
  nicholas: ["nick"], nick: ["nicholas"],
  andrew: ["andy", "drew"], andy: ["andrew"],
  anthony: ["tony"], tony: ["anthony"],
  donald: ["don", "donnie"], don: ["donald"],
  ronald: ["ron", "ronnie"], ron: ["ronald"],
  kenneth: ["ken", "kenny"], ken: ["kenneth"],
  steven: ["steve"], stephen: ["steve"], steve: ["steven", "stephen"],
  deborah: ["deb", "debbie"], deb: ["deborah"],
  susan: ["sue", "suzy", "susie"], sue: ["susan"],
  david: ["dave"], dave: ["david"],
  christopher: ["chris", "topher"], christina: ["chris", "tina"], chris: ["christopher", "christina"],
  topher: ["christopher"],
  alexander: ["alex"], alexandra: ["alex"], alex: ["alexander", "alexandra"],
  samuel: ["sam"], samantha: ["sam"], sam: ["samuel", "samantha"],
  benjamin: ["ben"], ben: ["benjamin"],
  frederick: ["fred"], fred: ["frederick"],
  henry: ["harry", "hank", "hal"], harry: ["henry"],
  albert: ["al", "bert"], alfred: ["al", "fred"], al: ["albert", "alfred"],
  eleanor: ["ellie", "nora", "nell", "nellie", "lenore"], ellie: ["eleanor"],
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
  lawrence: ["larry", "law"], larry: ["lawrence"],
  gerald: ["jerry", "gerry", "gerrie"], jerry: ["gerald"],
  walter: ["walt"], walt: ["walter"],
  arthur: ["art"], art: ["arthur"],
  eugene: ["gene"], gene: ["eugene"],
  russell: ["rusty"], douglas: ["doug"], doug: ["douglas"],
  francis: ["frank", "fran"], frank: ["francis"],
  raymond: ["ray"], ray: ["raymond"],
  harold: ["harry", "hal"], peter: ["pete"], pete: ["peter"],
  paul: [], mark: [], luke: [], adam: [], marie: [], julie: ["julia"],
  // Standard common nickname families (QA fix round 3). Canonical ->
  // nicknames only; reverse lookup goes through the nickname index
  // below, so a nickname is never mistaken for a canonical name.
  sarah: ["sally", "sadie"],
  mary: ["molly", "polly", "mamie"],
  theresa: ["tess", "terry", "tessa"], teresa: ["tess", "terry", "theresa"],
  nancy: ["nan"], ann: ["nan", "annie", "anne", "anna"],
  anne: ["nan", "annie", "ann", "anna"], anna: ["ann", "anne", "annie"],
  theodore: ["ted", "theo", "teddy"],
  abigail: ["abby", "gail"],
  olivia: ["liv", "livvy", "ollie"], oliver: ["ollie", "liv"],
  isabella: ["bella", "isa", "izzy", "isabelle"], isabelle: ["bella", "isa", "izzy", "isabella"],
  charlotte: ["charlie", "lottie", "char"],
  josephine: ["josie", "jo"],
  evelyn: ["eve", "evie", "lyn", "lynn"],
  jacqueline: ["jackie", "jacqui"],
  cynthia: ["cindy", "cyndi"],
  leonard: ["leo", "len", "lenny"],
  penelope: ["penny"],
  virginia: ["ginny", "ginger", "virgie"],
  dorothy: ["dot", "dottie"],
  helen: ["nell", "nellie"],
  frances: ["fran", "fanny"],
  barbara: ["barb", "barbie"],
  kimberly: ["kim"], michelle: ["shelly", "michele"], michele: ["shelly", "michelle"],
  angela: ["angie", "angel"], melissa: ["mel", "missy"],
  julia: ["julie"], diana: ["di", "diane"], diane: ["di", "diana"],
  natalie: ["nat"], sophia: ["sophie"], sophie: ["sophia"],
  alexis: ["lexie", "lexi"],
  caroline: ["carrie", "carol", "lyn"], carolyn: ["carol", "carrie", "lyn"],
  constance: ["connie"], geraldine: ["geri", "gerry"],
  harriet: ["hattie"], henrietta: ["hettie", "etta"],
  mildred: ["millie"], millicent: ["millie"],
  beatrice: ["bea", "tris"], beatrix: ["bea"],
  genevieve: ["gen", "jenny"], guinevere: ["gwen"], gwendolyn: ["gwen"],
  priscilla: ["prissy", "cilla"], veronica: ["ronnie", "vera"],
  winifred: ["winnie", "freda"], wilhelmina: ["willie", "mina"],
  antoinette: ["toni"], antonia: ["toni"],
  gabrielle: ["gabby", "ella"], gabriella: ["gabby", "ella"],
  isabel: ["bella", "isa", "izzy"], rosemary: ["rose", "rosie"],
  marguerite: ["margaret", "daisy", "rita"],
  philip: ["phil"], phillip: ["phil"],
  gabriel: ["gabe"], vincent: ["vince", "vinny"],
  randall: ["randy"], bradley: ["brad"], curtis: ["curt"],
  elijah: ["eli"], louis: ["lou", "lewis"], lewis: ["lou", "louis"],
  franklin: ["frank"], stanley: ["stan"], sidney: ["sid"], sydney: ["sid"],
  bernard: ["bernie"], bernice: ["bernie"],
  clarence: ["clare"], clifford: ["cliff"], clifton: ["cliff"],
  edmund: ["ed", "ned"], edwin: ["ed"], edgar: ["ed"],
  theobald: ["theo"], leopold: ["leo"], leonardo: ["leo"],
  maximilian: ["max"], maxwell: ["max"],
  tobias: ["toby"], zachariah: ["zach", "zack"],
  isaac: ["ike", "zac"], ishmael: ["ish"],
  abraham: ["abe"],
  reginald: ["reg", "reggie"], archibald: ["archie"],
  bartholomew: ["bart"], cornelius: ["neil", "con"],
  dominic: ["dom", "nick"], dominick: ["dom", "nick"],
  emanuel: ["manny"], manuel: ["manny"],
  ferdinand: ["fred", "ferdie"], frederica: ["freda"],
  ignatius: ["iggy", "nate"], jeremiah: ["jerry", "jeremy"],
  jeremy: ["jerry"],
  montgomery: ["monty"], napoleon: ["nap", "leon"],
  obadiah: ["obie"], percival: ["percy"], perseus: ["percy"],
  quentin: ["quent"], raphael: ["ralph", "rafe"],
  ralph: ["rafe"], rudolph: ["rudy", "dolph"],
  sebastian: ["seb"], solomon: ["sol", "saul"],
  thaddeus: ["thad"], ulysses: ["uly", "lysses"],
  valentine: ["val"], valerie: ["val"], valeria: ["val"],
  wallace: ["wally"],
  xavier: ["xavi"],
};

/** Reverse nickname index: nickname -> canonical names that list it
 *  (sally -> [sarah], molly/polly -> [mary], daisy -> [margaret,
 *  marguerite], ted -> [edward, theodore]). Built once so relation
 *  checks are map lookups, not a scan of the whole dictionary. */
const NICKNAME_CANONICALS = new Map<string, string[]>();
for (const [canonical, nicknames] of Object.entries(NICKNAMES)) {
  for (const nick of nicknames) {
    const list = NICKNAME_CANONICALS.get(nick) ?? [];
    if (!list.includes(canonical)) list.push(canonical);
    NICKNAME_CANONICALS.set(nick, list);
  }
}

/** Is this token a canonical (full) given name, as opposed to a
 *  nickname form? A canonical name is recorded with nicknames
 *  shorter than itself (robert -> bob) or as a full name with no
 *  shorter form (mary, marie). A nickname that happens to have a
 *  reverse entry (bob -> [robert], peggy -> [margaret]) is not
 *  canonical: its only neighbours are longer than it. This is the
 *  guard that lets molly/polly relate via mary while
 *  patricia/patrick (both canonical) never relate via pat. */
function isCanonicalGiven(token: string): boolean {
  const nicknames = NICKNAMES[token];
  if (!nicknames) return false;
  if (nicknames.some((n) => n.length < token.length)) return true;
  // Full names whose nicknames are no shorter (mary -> molly,
  // sarah -> sally) are canonical unless they are themselves
  // listed as a nickname of a longer canonical name (bob under
  // robert, peggy under margaret, rita under margaret).
  return !(NICKNAME_CANONICALS.get(token) ?? []).some((c) => c.length > token.length);
}

/** Diminutive stems of a given name, by morphology rather than by
 *  enumerating every pet form: strip a diminutive suffix
 *  (-ie/-y/-ey/-i) and undouble a final consonant the suffix caused
 *  ("robbie" -> "rob", "bobbie" -> "bob", "bertie" -> "bert",
 *  "debbie" -> "deb", "chrissy" -> "chris", "katie" -> "kat"/"kate").
 *  This is what makes Robbie/Robby/Bobbie/Bertie resolve to the
 *  Robert family without a list entry per spelling (QA fix round 2:
 *  diminutive bypass). */
export function diminutiveStems(token: string): string[] {
  const t = token.toLowerCase();
  const out = new Set<string>();
  const suffix = /(ie|ey|y|i)$/.exec(t);
  if (suffix && t.length - suffix[0].length >= 2) {
    let base = t.slice(0, t.length - suffix[0].length);
    if (base.length >= 3 && base[base.length - 1] === base[base.length - 2]
        && !"aeiou".includes(base[base.length - 1])) {
      base = base.slice(0, -1);
    }
    if (base.length >= 2) { out.add(base); out.add(`${base}e`); }
  }
  return [...out];
}

/** Pet forms generated from a stem ("bob" -> bobbie/bobby,
 *  "bert" -> bertie, "chris" -> chrissy), doubling a final single
 *  consonant after a short vowel as English diminutives do. */
function diminutiveForms(token: string): string[] {
  const t = token.toLowerCase();
  // Pet forms are generated from short stems only (bob, bert,
  // chris, will). Generating them from full canonical names
  // ("albertie"/"robertie") only inflates fuzzy similarity between
  // distinct names that share a suffix.
  if (t.length < 2 || t.length > 5 || /(ie|ey|y)$/.test(t)) return [];
  const doubled = /[^aeiou][aeiou][^aeiouwxy]$/.test(t) && t.length <= 4
    ? t + t[t.length - 1] : t;
  return [`${doubled}ie`, `${doubled}y`];
}

/** Are two given-name tokens diminutive/variant forms of one name?
 *  Principled relation, not a spelling list:
 *  - identical, or identical diminutive stems (robbie/robby);
 *  - a stem (or the token) is a recorded nickname of the other
 *    (debbie -> deb -> deborah; katie -> kat -> katherine;
 *    sally -> sarah, molly/polly -> mary, daisy -> margaret,
 *    tess -> theresa, nan -> nancy/ann, hal -> henry/harold,
 *    ted -> theodore as well as edward);
 *  - both are recorded nicknames of one canonical name (bob and
 *    bert via robert; molly and polly via mary; daisy and peggy
 *    via margaret) — allowed when the canonical is at least as
 *    long as both, or when neither endpoint is itself a canonical
 *    name. A shared short nickname never merges two canonical
 *    names (patricia/patrick via pat, christopher/christina via
 *    chris, albert/alfred via al, edward/theodore via ted,
 *    charles/charlotte via charlie are NOT related);
 *  - truncation: one is a prefix (>= 3 chars, rob/robert,
 *    chris/christopher) or a suffix (>= 4 chars, topher/christopher,
 *    xander/alexander, beth/elizabeth) of the other;
 *  - diminutive-stem truncation: the stem of a pet form is a
 *    prefix (>= 3, charlie -> charl -> charlotte, josie -> jos ->
 *    josephine, penny -> pen -> penelope), a suffix (>= 4,
 *    bertie -> bert -> robert) or an interior stem (>= 3,
 *    lottie -> lott in charlotte, ginny -> gin in virginia,
 *    livvy -> liv in olivia) of the canonical name. The pet-form
 *    endpoint must not itself be a canonical name, so "mary"
 *    (stem "mar") is not a diminutive of Margaret and "marie"
 *    (stem "mar") is not either.
 *  Jane/John satisfies none of these and stays merely possible in
 *  search scoring (the real-path gate still blocks it fail-safe —
 *  see assertNoUnresolvedConflict). */
export function givenNameRelation(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const formsA = [a, ...diminutiveStems(a)];
  const formsB = [b, ...diminutiveStems(b)];
  for (const x of formsA) {
    for (const y of formsB) {
      if (x === y) return true;
      if ((NICKNAMES[x] ?? []).includes(y) || (NICKNAMES[y] ?? []).includes(x)) return true;
    }
  }
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length >= 3 && long.startsWith(short)) return true;
  if (short.length >= 4 && long.endsWith(short)) return true;
  // Diminutive-stem truncation (pet form -> canonical), guarded so
  // a canonical name ending in -y/-ie (mary, marie) never stems
  // into a longer canonical name.
  for (const [token, other] of [[a, b], [b, a]] as const) {
    if (isCanonicalGiven(token)) continue;
    for (const stem of diminutiveStems(token)) {
      if (stem.length >= 3 && other.length > stem.length && other.includes(stem)) {
        return true;
      }
    }
  }
  const neitherCanonical = !isCanonicalGiven(a) && !isCanonicalGiven(b);
  const sharedOk = (canonical: string) =>
    canonical.length >= Math.max(a.length, b.length) || neitherCanonical;
  const neighboursA = new Set(formsA.flatMap((x) => NICKNAMES[x] ?? []));
  for (const y of formsB) {
    for (const canonical of NICKNAMES[y] ?? []) {
      if (neighboursA.has(canonical) && sharedOk(canonical)) return true;
    }
  }
  // Both recorded as nicknames of one canonical name, even when a
  // nickname has no reverse entry of its own (bert and bob are
  // both listed under robert; molly and polly under mary; dick
  // and rick under richard).
  const canonicalsA = new Set(formsA.flatMap((x) => NICKNAME_CANONICALS.get(x) ?? []));
  for (const y of formsB) {
    for (const canonical of NICKNAME_CANONICALS.get(y) ?? []) {
      if (canonicalsA.has(canonical) && sharedOk(canonical)) return true;
    }
  }
  return false;
}

/** Organisation-token abbreviations that are not plain prefixes. */
const ORG_ABBREVIATIONS: Record<string, string[]> = {
  intl: ["international"], natl: ["national"], bros: ["brothers"],
  mgmt: ["management"], svcs: ["services"], dept: ["department"],
  assn: ["association"], grp: ["group"], hldgs: ["holdings"],
  props: ["properties"], mfg: ["manufacturing"], dist: ["distribution"],
  dev: ["development", "developments"], ins: ["insurance"],
  tech: ["technology"], univ: ["university"], hosp: ["hospital"],
  constr: ["construction"], eng: ["engineering"],
};

/** Organisation nouns an abbreviation may expand to. Used to label
 *  "dev/developments" an abbreviation rather than a given-name
 *  diminutive when token sorting puts it in given-name position. */
const ORG_WORDS = new Set([
  ...Object.values(ORG_ABBREVIATIONS).flat(),
  "solutions", "systems", "consulting", "capital", "partners",
  "industries", "enterprises", "ventures", "logistics", "holdings",
  "properties", "developments", "development", "insurance",
  "international", "management", "services", "department",
  "association", "technology", "university", "hospital",
  "construction", "engineering", "manufacturing", "distribution",
]);

/** Is one token an abbreviation of the other ("dev" of
 *  "developments", "ins" of "insurance", "intl" of
 *  "international")? Prefix abbreviations need >= 3 chars so a
 *  two-letter fragment never equates two organisation tokens. */
export function abbreviationRelation(a: string, b: string): boolean {
  if (!a || !b || a === b) return false;
  if ((ORG_ABBREVIATIONS[a] ?? []).includes(b)
      || (ORG_ABBREVIATIONS[b] ?? []).includes(a)) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 3 && long.length > short.length && long.startsWith(short);
}

const KNOWN_GIVEN_NAMES = new Set([
  ...Object.keys(NICKNAMES), ...Object.values(NICKNAMES).flat(),
]);

/** All recorded/generated alternative forms of one given-name
 *  token: nickname-graph neighbours, diminutive stems and their
 *  neighbours, generated pet forms, and canonical names this token
 *  truncates (topher -> christopher). Used by nameVariants.
 *  Restricted to tokens that are known given names, stems of known
 *  given names, or truncations of a canonical name — generating
 *  pet forms for surname/organisation tokens ("tremblaie",
 *  "smithie") only inflates fuzzy scores and mislabels reasons. */
function tokenAlternatives(token: string): string[] {
  const stems = diminutiveStems(token).filter((s) => KNOWN_GIVEN_NAMES.has(s));
  // Canonical names this token is a nickname/stem/truncation of,
  // via the reverse index plus cheap string checks (no full
  // dictionary scan with relation calls per token).
  const canonicalSet = new Set<string>();
  for (const seed of [token, ...diminutiveStems(token)]) {
    for (const c of NICKNAME_CANONICALS.get(seed) ?? []) canonicalSet.add(c);
  }
  for (const c of Object.keys(NICKNAMES)) {
    if (c === token || c.length <= token.length) continue;
    if ((token.length >= 3 && c.startsWith(token))
        || (token.length >= 4 && c.endsWith(token))
        || (!isCanonicalGiven(token)
          && diminutiveStems(token).some((stem) => stem.length >= 3 && c.includes(stem)))) {
      canonicalSet.add(c);
    }
  }
  const canonicals = [...canonicalSet].filter((c) => c !== token);
  if (!KNOWN_GIVEN_NAMES.has(token) && !stems.length && !canonicals.length) return [];
  const out = new Set<string>([...stems, ...canonicals]);
  for (const seed of [token, ...stems]) {
    for (const nick of NICKNAMES[seed] ?? []) {
      out.add(nick);
      for (const form of diminutiveForms(nick)) out.add(form);
    }
    if (KNOWN_GIVEN_NAMES.has(seed)) {
      for (const form of diminutiveForms(seed)) out.add(form);
    }
  }
  out.delete(token);
  return [...out];
}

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

/** Surname particles (van der, de la, von, di, dos...). The same
 *  surname is written joined ("Vanderberg"), spaced ("van der
 *  Berg") and particle-dropped ("Berg") — all three must flag
 *  each other (QA fix round 3). Normalisation itself is unchanged
 *  (stored normalised names and dedupe keys stay stable); the
 *  joined/stripped forms are comparison variants. */
const SURNAME_PARTICLES = new Set([
  "van", "von", "der", "den", "ter", "ten", "het", "de", "del", "della",
  "delle", "di", "da", "das", "dos", "do", "du", "des", "le", "la", "les",
  "lo", "al", "el", "bin", "ibn", "st", "saint", "san", "santa",
]);
// Only longer joined prefixes are stripped back to a core: short
// prefixes (de/di/la/le) begin too many ordinary surnames
// (Delaney, Leclerc) to strip safely. The spaced form still joins
// ("di Carlo" -> "dicarlo"), so joined-vs-spaced matches exactly;
// joined-vs-core for short particles scores as a near surname.
const JOINED_PARTICLE_PREFIXES = [
  "vanden", "vander", "vande", "della", "delle", "dela",
  "van", "von", "des", "dos", "das",
];

/** Join a trailing particle sequence to the surname token:
 *  [jan, van, der, berg] -> [jan, vanderberg]. Also splits a
 *  joined particle surname back out for comparison:
 *  [jan, vanderberg] -> [jan, van, der, berg] is NOT produced
 *  (the joined form is the canonical comparison form); the
 *  particle-stripped core [jan, berg] is. */
export function particleJoinedTokens(tokens: string[]): string[] {
  if (tokens.length < 3) return tokens;
  let i = tokens.length - 1;
  // Surname core is the last token; particles precede it.
  let j = i - 1;
  while (j >= 1 && SURNAME_PARTICLES.has(tokens[j])) j--;
  if (j === i - 1) return tokens; // no particles
  const particles = tokens.slice(j + 1, i);
  // "st"/"saint" only join when they are the whole particle run
  // ("St John" -> "stjohn"); "van der" joins as one surname.
  return [...tokens.slice(0, j + 1), [...particles, tokens[i]].join("")];
}

/** Surname core with particles removed, from either the spaced
 *  form ([jan, van, der, berg] -> [jan, berg]) or the joined form
 *  ([jan, vanderberg] -> [jan, berg]). Null when no particle. */
export function particleStrippedTokens(tokens: string[]): string[] | null {
  const joined = particleJoinedTokens(tokens);
  if (joined.length !== tokens.length) {
    return [...joined.slice(0, -1), tokens[tokens.length - 1]];
  }
  if (tokens.length >= 2) {
    const surname = tokens[tokens.length - 1];
    for (const prefix of JOINED_PARTICLE_PREFIXES) {
      if (surname.startsWith(prefix) && surname.length - prefix.length >= 3
          && !KNOWN_GIVEN_NAMES.has(surname)) {
        return [...tokens.slice(0, -1), surname.slice(prefix.length)];
      }
    }
  }
  return null;
}

/** All comparison variants of a name: normalised, token-sorted
 *  (surname-first without a comma, e.g. "Tremblay Robert"),
 *  nickname-expanded at ANY token position (so a swapped
 *  "Tremblay Bob" still expands to Robert), compound-surname
 *  partials (dropping one token: "Mary Smith-Jones" ->
 *  "mary smith" / "mary jones"), first-initial + rest, and
 *  surname-particle forms ("Jan van der Berg" -> joined
 *  "jan vanderberg" and core "jan berg", each also
 *  nickname-expanded). Scoring (scorePartyMatch) actually
 *  consumes these variants — they are not decorative (QA fix
 *  round: swapped/hyphen false negatives; round 3: particles). */
export function nameVariants(raw: string): string[] {
  const norm = normalizeName(raw);
  const tokens = nameTokens(norm);
  const out = new Set<string>([norm]);
  if (tokens.length > 1) {
    const baseForms: string[][] = [tokens];
    const joined = particleJoinedTokens(tokens);
    if (joined.join(" ") !== norm) baseForms.push(joined);
    const stripped = particleStrippedTokens(tokens);
    if (stripped && stripped.join(" ") !== norm) baseForms.push(stripped);
    for (const form of baseForms) {
      out.add(form.join(" "));
      out.add([...form].sort().join(" "));
      out.add([form[0][0], ...form.slice(1)].join(" "));
      form.forEach((token, i) => {
        for (const nick of tokenAlternatives(token)) {
          const swapped = [...form];
          swapped[i] = nick;
          out.add(swapped.join(" "));
          out.add([...swapped].sort().join(" "));
        }
      });
    }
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

/** Full integrity validation of a loaded state blob (QA fix round
 *  2: truncated/tampered state fail-open). Returns a list of
 *  problems; empty means the state is well-formed AND reconstructs
 *  exactly from its audit log. Two phases:
 *  1. Element-shape validation — every party/case/match/audit
 *     element is checked field by field (types, enums, nested
 *     arrays), so `cases: [null]`, `parties: [null]`,
 *     `case.parties: null` or a bogus status are labelled problems,
 *     never a TypeError from dereferencing malformed data.
 *  2. Reconstruction — audit chain + anchor verify, and live state
 *     must match what the audit alone reconstructs: party/case
 *     counts and case statuses (deleting a case or flipping its
 *     status to cleared mismatches), prospective-client and party
 *     names against the creation events (renaming mismatches),
 *     match counts/bands, dispositions, decisions, review requests
 *     and matter stubs against their events.
 *  Audit-detail fields added later (case parties, match snapshots,
 *  party DOB/org identifier) are checked only when present, so
 *  state written by earlier Preview builds still validates.
 *  Callers must fail closed on any problem: no reads served as
 *  truth, no writes, matter gate blocked. */
export function validateConflictStateIntegrity(state: unknown): string[] {
  const problems: string[] = [];
  const isRecord = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === "object" && !Array.isArray(v);
  const isStr = (v: unknown): v is string => typeof v === "string";
  const isNonEmptyStr = (v: unknown): v is string => isStr(v) && v.trim().length > 0;
  const isStrArray = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((x) => isStr(x));
  const isHex64 = (v: unknown): v is string => isStr(v) && /^[0-9a-f]{64}$/.test(v);
  const isDob = (v: unknown): boolean =>
    v === null || (isStr(v) && /^\d{4}-\d{2}-\d{2}$/.test(v));
  const isTimestamp = (v: unknown): boolean =>
    isStr(v) && !Number.isNaN(Date.parse(v));
  const RELATIONSHIPS = ["client", "former_client", "opposing", "related", "witness", "other"];
  const CASE_STATUSES = ["awaiting_review", "cleared", "confirmed_conflict", "matter_opened"];
  const BANDS = ["exact", "strong", "possible"];
  const DISPOSITIONS = ["dismissed", "confirmed", "needs_info"];
  const ACTIONS = [
    "party.created", "party.merged", "party.idempotent_replay",
    "case.created", "case.search_run", "case.idempotent_replay",
    "case.review_requested", "case.match_dispositioned", "case.cleared",
    "case.confirmed_conflict", "case.reopened", "case.matter_open_blocked",
    "case.matter_opened", "case.matter_open_idempotent_replay",
  ];

  if (!isRecord(state)) return ["state is not an object"];
  if (typeof state.seeded !== "boolean") problems.push("state.seeded is not a boolean");
  for (const key of ["parties", "cases", "audit"] as const) {
    if (!Array.isArray(state[key])) problems.push(`state.${key} is not an array`);
  }
  if (problems.length) return problems;
  const parties = state.parties as unknown[];
  const cases = state.cases as unknown[];
  const audit = state.audit as unknown[];
  // Note: seeded=false with records is legitimate for state built
  // directly through the core API (only the service seed path sets
  // the flag), and flipping it in a stored blob only re-runs the
  // idempotent synthetic seed — it cannot open the gate.
  if (state.auditAnchor !== undefined) {
    const anchor = state.auditAnchor;
    if (!isRecord(anchor) || !Number.isInteger(anchor.count)
        || (anchor.count as number) < 0 || !isHex64(anchor.headHash)) {
      problems.push("state.auditAnchor is malformed");
    }
  }

  parties.forEach((p, i) => {
    const at = `parties[${i}]`;
    if (!isRecord(p)) { problems.push(`${at} is not an object`); return; }
    if (!isNonEmptyStr(p.id)) problems.push(`${at}.id is not a non-empty string`);
    if (!isNonEmptyStr(p.organizationId)) problems.push(`${at}.organizationId is not a non-empty string`);
    if (p.kind !== "person" && p.kind !== "organization") problems.push(`${at}.kind is not a known party kind`);
    if (!isNonEmptyStr(p.displayName)) problems.push(`${at}.displayName is not a non-empty string`);
    if (!isNonEmptyStr(p.normalizedName)) problems.push(`${at}.normalizedName is not a non-empty string`);
    if (!isStrArray(p.aliases)) problems.push(`${at}.aliases is not an array of strings`);
    if (!isStrArray(p.normalizedAliases)) problems.push(`${at}.normalizedAliases is not an array of strings`);
    if (!isDob(p.dob)) problems.push(`${at}.dob is not null or YYYY-MM-DD`);
    if (!(p.orgIdentifier === null || isStr(p.orgIdentifier))) problems.push(`${at}.orgIdentifier is not null or a string`);
    if (!RELATIONSHIPS.includes(p.relationship as string)) problems.push(`${at}.relationship is not a known relationship`);
    if (!isStrArray(p.matterRefs)) problems.push(`${at}.matterRefs is not an array of strings`);
    if (!isStr(p.source)) problems.push(`${at}.source is not a string`);
    if (!isHex64(p.dedupeKey)) problems.push(`${at}.dedupeKey is not a hash`);
    if (p.synthetic !== true) problems.push(`${at}.synthetic is not true`);
    if (!isNonEmptyStr(p.createdById)) problems.push(`${at}.createdById is not a non-empty string`);
    if (!isTimestamp(p.createdAt)) problems.push(`${at}.createdAt is not a timestamp`);
  });

  cases.forEach((c, i) => {
    const at = `cases[${i}]`;
    if (!isRecord(c)) { problems.push(`${at} is not an object`); return; }
    if (!isNonEmptyStr(c.id)) problems.push(`${at}.id is not a non-empty string`);
    if (!isNonEmptyStr(c.organizationId)) problems.push(`${at}.organizationId is not a non-empty string`);
    if (!isNonEmptyStr(c.title)) problems.push(`${at}.title is not a non-empty string`);
    if (!isNonEmptyStr(c.prospectiveClientName)) problems.push(`${at}.prospectiveClientName is not a non-empty string`);
    if (!CASE_STATUSES.includes(c.status as string)) {
      problems.push(`${at}.status ${JSON.stringify(c.status)} is not a known case status`);
    }
    if (!Array.isArray(c.parties)) {
      problems.push(`${at}.parties is not an array`);
    } else {
      c.parties.forEach((p, j) => {
        if (!isRecord(p)) { problems.push(`${at}.parties[${j}] is not an object`); return; }
        if (!isNonEmptyStr(p.name)) problems.push(`${at}.parties[${j}].name is not a non-empty string`);
        if (!isStr(p.role)) problems.push(`${at}.parties[${j}].role is not a string`);
        if (!isDob(p.dob)) problems.push(`${at}.parties[${j}].dob is not null or YYYY-MM-DD`);
        if (!(p.orgIdentifier === null || isStr(p.orgIdentifier))) {
          problems.push(`${at}.parties[${j}].orgIdentifier is not null or a string`);
        }
      });
    }
    if (!Array.isArray(c.matches)) {
      problems.push(`${at}.matches is not an array`);
    } else {
      c.matches.forEach((m, j) => {
        const mat = `${at}.matches[${j}]`;
        if (!isRecord(m)) { problems.push(`${mat} is not an object`); return; }
        if (!isNonEmptyStr(m.id)) problems.push(`${mat}.id is not a non-empty string`);
        if (!isNonEmptyStr(m.partyId)) problems.push(`${mat}.partyId is not a non-empty string`);
        if (!isNonEmptyStr(m.partyName)) problems.push(`${mat}.partyName is not a non-empty string`);
        if (!RELATIONSHIPS.includes(m.partyRelationship as string)) problems.push(`${mat}.partyRelationship is not a known relationship`);
        if (!isStrArray(m.matterRefs)) problems.push(`${mat}.matterRefs is not an array of strings`);
        if (!isNonEmptyStr(m.queryName)) problems.push(`${mat}.queryName is not a non-empty string`);
        if (!isStr(m.queryRole)) problems.push(`${mat}.queryRole is not a string`);
        if (typeof m.score !== "number" || !Number.isFinite(m.score) || m.score < 0 || m.score > 100) {
          problems.push(`${mat}.score is not a number between 0 and 100`);
        }
        if (!BANDS.includes(m.band as string)) problems.push(`${mat}.band is not a known match band`);
        if (!isStrArray(m.reasons) || m.reasons.length === 0) problems.push(`${mat}.reasons is not a non-empty array of strings`);
        if (m.disposition !== null) {
          if (!isRecord(m.disposition)) {
            problems.push(`${mat}.disposition is not null or an object`);
          } else {
            if (!DISPOSITIONS.includes(m.disposition.status as string)) problems.push(`${mat}.disposition.status is not a known disposition`);
            if (!isNonEmptyStr(m.disposition.byId)) problems.push(`${mat}.disposition.byId is not a non-empty string`);
            if (!isTimestamp(m.disposition.at)) problems.push(`${mat}.disposition.at is not a timestamp`);
            if (!isNonEmptyStr(m.disposition.note)) problems.push(`${mat}.disposition.note is not a non-empty string`);
          }
        }
      });
    }
    if (!isTimestamp(c.searchRunAt)) problems.push(`${at}.searchRunAt is not a timestamp`);
    if (!isStr(c.searchSummary)) problems.push(`${at}.searchSummary is not a string`);
    if (c.decision !== null) {
      if (!isRecord(c.decision)) {
        problems.push(`${at}.decision is not null or an object`);
      } else {
        if (c.decision.decision !== "cleared" && c.decision.decision !== "confirmed_conflict") {
          problems.push(`${at}.decision.decision is not a known decision`);
        }
        if (!isNonEmptyStr(c.decision.byId)) problems.push(`${at}.decision.byId is not a non-empty string`);
        if (!isStrArray(c.decision.byRoles)) {
          problems.push(`${at}.decision.byRoles is not an array of strings`);
        } else if (!c.decision.byRoles.some((r) => LAWYER_ROLES.includes(r))) {
          problems.push(`${at}.decision.byRoles does not include a lawyer role`);
        }
        if (!isTimestamp(c.decision.at)) problems.push(`${at}.decision.at is not a timestamp`);
        if (!isStr(c.decision.rationale) || c.decision.rationale.trim().length < 10) {
          problems.push(`${at}.decision.rationale is missing or too short`);
        }
        if (!(c.decision.conditions === null || isStr(c.decision.conditions))) {
          problems.push(`${at}.decision.conditions is not null or a string`);
        }
      }
    }
    if (!Array.isArray(c.reviewRequests)) {
      problems.push(`${at}.reviewRequests is not an array`);
    } else {
      c.reviewRequests.forEach((r, j) => {
        if (!isRecord(r)) { problems.push(`${at}.reviewRequests[${j}] is not an object`); return; }
        if (!isNonEmptyStr(r.byId)) problems.push(`${at}.reviewRequests[${j}].byId is not a non-empty string`);
        if (!isStrArray(r.byRoles)) problems.push(`${at}.reviewRequests[${j}].byRoles is not an array of strings`);
        if (!isTimestamp(r.at)) problems.push(`${at}.reviewRequests[${j}].at is not a timestamp`);
        if (!isStr(r.note)) problems.push(`${at}.reviewRequests[${j}].note is not a string`);
      });
    }
    if (c.matterStub !== null) {
      if (!isRecord(c.matterStub)) {
        problems.push(`${at}.matterStub is not null or an object`);
      } else {
        if (!isNonEmptyStr(c.matterStub.id)) problems.push(`${at}.matterStub.id is not a non-empty string`);
        if (!isStr(c.matterStub.reference) || !/^SYN-M-\d{4,}$/.test(c.matterStub.reference)) {
          problems.push(`${at}.matterStub.reference is not a synthetic matter reference`);
        }
        if (!isNonEmptyStr(c.matterStub.openedById)) problems.push(`${at}.matterStub.openedById is not a non-empty string`);
        if (!isTimestamp(c.matterStub.at)) problems.push(`${at}.matterStub.at is not a timestamp`);
      }
    }
    if (!isHex64(c.dedupeKey)) problems.push(`${at}.dedupeKey is not a hash`);
    if (c.synthetic !== true) problems.push(`${at}.synthetic is not true`);
    if (!isNonEmptyStr(c.createdById)) problems.push(`${at}.createdById is not a non-empty string`);
    if (!isTimestamp(c.createdAt)) problems.push(`${at}.createdAt is not a timestamp`);
    // Status / decision / stub consistency: a flipped status with
    // no matching lawyer decision is tampering, not a state the
    // engine can produce.
    if (CASE_STATUSES.includes(c.status as string)) {
      const decision = isRecord(c.decision) ? c.decision.decision : null;
      if (c.status === "awaiting_review" && c.decision !== null) {
        problems.push(`${at} is awaiting_review but carries a decision`);
      }
      if (c.status === "cleared" && decision !== "cleared") {
        problems.push(`${at} is cleared but has no cleared lawyer decision`);
      }
      if (c.status === "confirmed_conflict" && decision !== "confirmed_conflict") {
        problems.push(`${at} is confirmed_conflict but has no confirmed lawyer decision`);
      }
      if (c.status === "matter_opened" && (decision !== "cleared" || c.matterStub === null)) {
        problems.push(`${at} is matter_opened but has no cleared decision and matter stub`);
      }
      if (c.status !== "matter_opened" && c.matterStub !== null) {
        problems.push(`${at} carries a matter stub but is not matter_opened`);
      }
    }
  });

  audit.forEach((e, i) => {
    const at = `audit[${i}]`;
    if (!isRecord(e)) { problems.push(`${at} is not an object`); return; }
    if (!Number.isInteger(e.seq) || (e.seq as number) < 1) problems.push(`${at}.seq is not a positive integer`);
    if (!isNonEmptyStr(e.organizationId)) problems.push(`${at}.organizationId is not a non-empty string`);
    if (!isTimestamp(e.at)) problems.push(`${at}.at is not a timestamp`);
    if (!isNonEmptyStr(e.actorId)) problems.push(`${at}.actorId is not a non-empty string`);
    if (!isStrArray(e.actorRoles)) problems.push(`${at}.actorRoles is not an array of strings`);
    if (!ACTIONS.includes(e.action as string)) problems.push(`${at}.action ${JSON.stringify(e.action)} is not a known audit action`);
    if (!["PartyIdentity", "ConflictCase", "ConflictSearch"].includes(e.entityType as string)) {
      problems.push(`${at}.entityType is not a known entity type`);
    }
    if (!(e.entityId === null || isNonEmptyStr(e.entityId))) problems.push(`${at}.entityId is not null or a non-empty string`);
    if (!isRecord(e.detail)) problems.push(`${at}.detail is not an object`);
    if (!isHex64(e.prevHash)) problems.push(`${at}.prevHash is not a hash`);
    if (!isHex64(e.hash)) problems.push(`${at}.hash is not a hash`);
  });

  if (problems.length) return problems;

  // Shape is sound from here: safe to treat as ConflictState.
  const s = state as unknown as ConflictState;
  const chain = verifyAuditChain(s);
  if (!chain.ok) {
    problems.push(chain.truncated
      ? `audit log is truncated: anchor expects ${chain.expectedEvents} events, found ${chain.events}`
      : `audit hash chain does not verify (broken at seq ${chain.brokenAtSeq})`);
  }

  const partyById = new Map<string, PartyIdentity>();
  for (const p of s.parties) {
    if (partyById.has(p.id)) problems.push(`duplicate party id ${p.id}`);
    partyById.set(p.id, p);
    if (p.normalizedName !== normalizeName(p.displayName)) {
      problems.push(`party ${p.id} normalizedName does not match its display name`);
    }
    if (p.normalizedAliases.length !== p.aliases.length
        || p.aliases.some((a, i) => p.normalizedAliases[i] !== normalizeName(a))) {
      problems.push(`party ${p.id} normalizedAliases do not match its aliases`);
    }
    const expectedKey = partyDedupeKey(p.organizationId, {
      kind: p.kind, displayName: p.displayName, relationship: p.relationship,
      dob: p.dob, orgIdentifier: p.orgIdentifier,
    });
    if (p.dedupeKey !== expectedKey) {
      problems.push(`party ${p.id} dedupeKey does not match its identity fields`);
    }
  }
  const caseById = new Map<string, ConflictCase>();
  for (const c of s.cases) {
    if (caseById.has(c.id)) problems.push(`duplicate case id ${c.id}`);
    caseById.set(c.id, c);
  }
  const eventsFor = (orgId: string, entityId: string, action?: string) =>
    s.audit.filter((e) => e.organizationId === orgId && e.entityId === entityId
      && (!action || e.action === action));

  for (const e of s.audit) {
    if (e.entityType === "PartyIdentity"
        && (!e.entityId || partyById.get(e.entityId)?.organizationId !== e.organizationId)) {
      problems.push(`audit seq ${e.seq} references a party that is not in its firm`);
    }
    if (e.entityType === "ConflictCase"
        && (!e.entityId || caseById.get(e.entityId)?.organizationId !== e.organizationId)) {
      problems.push(`audit seq ${e.seq} references a case that is not in its firm`);
    }
    if (e.entityType === "ConflictSearch" && e.entityId !== null) {
      problems.push(`audit seq ${e.seq} is a standalone search but references an entity`);
    }
  }

  const orgIds = new Set([
    ...s.parties.map((p) => p.organizationId),
    ...s.cases.map((c) => c.organizationId),
    ...s.audit.map((e) => e.organizationId),
  ]);
  for (const orgId of orgIds) {
    const recon = reconstructFromAudit(s, orgId);
    if (!recon.complete) {
      problems.push(
        `reconstruction mismatch in firm ${orgId}: audit reconstructs ` +
        `${recon.casesReconstructed} case(s) and ${recon.partiesCreated} party creation(s), ` +
        `live state holds ${recon.liveCases} case(s) and ${recon.liveParties} party record(s)` +
        (recon.mismatches.length
          ? `; case status mismatch for ${recon.mismatches.join(", ")}` : ""),
      );
    }
    const liveOpened = s.cases.filter(
      (c) => c.organizationId === orgId && c.status === "matter_opened",
    ).length;
    if (recon.mattersOpened !== liveOpened) {
      problems.push(
        `reconstruction mismatch in firm ${orgId}: audit records ${recon.mattersOpened} ` +
        `matter(s) opened, live state holds ${liveOpened}`,
      );
    }
  }

  for (const p of s.parties) {
    const created = eventsFor(p.organizationId, p.id, "party.created");
    if (created.length !== 1) {
      problems.push(`party ${p.id} has ${created.length} party.created audit events, expected 1`);
      continue;
    }
    const d = created[0].detail;
    if (created[0].actorId !== p.createdById) problems.push(`party ${p.id} creator does not match its creation event`);
    if (created[0].at !== p.createdAt) problems.push(`party ${p.id} creation timestamp does not match its creation event`);
    if ("source" in d && d.source !== p.source) problems.push(`party ${p.id} source does not match its creation event`);
    if (d.displayName !== p.displayName) problems.push(`party ${p.id} display name does not match its creation event`);
    if (d.kind !== p.kind) problems.push(`party ${p.id} kind does not match its creation event`);
    if (d.relationship !== p.relationship) problems.push(`party ${p.id} relationship does not match its creation event`);
    if (Array.isArray(d.aliases) && !(d.aliases as unknown[]).every((a) => p.aliases.includes(a as string))) {
      problems.push(`party ${p.id} aliases no longer include its creation aliases`);
    }
    if (Array.isArray(d.matterRefs) && !(d.matterRefs as unknown[]).every((r) => p.matterRefs.includes(r as string))) {
      problems.push(`party ${p.id} matter refs no longer include its creation refs`);
    }
    if ("dob" in d && d.dob !== p.dob) problems.push(`party ${p.id} date of birth does not match its creation event`);
    if ("orgIdentifier" in d && d.orgIdentifier !== p.orgIdentifier) {
      problems.push(`party ${p.id} organisation identifier does not match its creation event`);
    }
    const snapshots = eventsFor(p.organizationId, p.id)
      .filter((e) => (e.action === "party.merged" || e.action === "party.idempotent_replay")
        && Array.isArray(e.detail.aliases));
    const last = snapshots[snapshots.length - 1];
    if (last) {
      if (JSON.stringify(last.detail.aliases) !== JSON.stringify(p.aliases)) {
        problems.push(`party ${p.id} aliases do not match its last merge snapshot`);
      }
      if (Array.isArray(last.detail.matterRefs)
          && JSON.stringify(last.detail.matterRefs) !== JSON.stringify(p.matterRefs)) {
        problems.push(`party ${p.id} matter refs do not match its last merge snapshot`);
      }
    }
  }

  for (const c of s.cases) {
    const created = eventsFor(c.organizationId, c.id, "case.created");
    if (created.length !== 1) {
      problems.push(`case ${c.id} has ${created.length} case.created audit events, expected 1`);
    } else {
      const d = created[0].detail;
      if (created[0].actorId !== c.createdById) problems.push(`case ${c.id} creator does not match its creation event`);
      if (created[0].at !== c.createdAt) problems.push(`case ${c.id} creation timestamp does not match its creation event`);
      if ("dedupeKey" in d && d.dedupeKey !== c.dedupeKey) problems.push(`case ${c.id} dedupe key does not match its creation event`);
      if (d.title !== c.title) problems.push(`case ${c.id} title does not match its creation event`);
      if (d.prospectiveClientName !== c.prospectiveClientName) {
        problems.push(`case ${c.id} prospective client name does not match its creation event`);
      }
      if (d.partyCount !== c.parties.length) {
        problems.push(`case ${c.id} party count does not match its creation event`);
      }
      if (Array.isArray(d.parties)
          && JSON.stringify(d.parties) !== JSON.stringify(c.parties)) {
        problems.push(`case ${c.id} named parties do not match its creation event`);
      }
    }
    const searches = eventsFor(c.organizationId, c.id, "case.search_run");
    if (searches.length !== 1) {
      problems.push(`case ${c.id} has ${searches.length} case search audit events, expected 1`);
    } else {
      const d = searches[0].detail;
      if (searches[0].at !== c.searchRunAt) problems.push(`case ${c.id} search timestamp does not match its search event`);
      if ("searchSummary" in d && d.searchSummary !== c.searchSummary) {
        problems.push(`case ${c.id} search summary does not match its search event`);
      }
      if (d.matchCount !== c.matches.length) {
        problems.push(`case ${c.id} match count does not match its search event`);
      }
      if (Array.isArray(d.bands)
          && JSON.stringify(d.bands) !== JSON.stringify(c.matches.map((m) => m.band))) {
        problems.push(`case ${c.id} match bands do not match its search event`);
      }
      if (Array.isArray(d.matches)) {
        const snapshot = d.matches as Record<string, unknown>[];
        // Full snapshot (round 3+) compares reasons/relationship/
        // matter refs/query role too; earlier Preview snapshots
        // compare the fields they recorded.
        const full = snapshot.length > 0 && "reasons" in snapshot[0];
        const live = c.matches.map((m) => full ? {
          id: m.id, partyId: m.partyId, partyName: m.partyName,
          partyRelationship: m.partyRelationship,
          matterRefs: [...m.matterRefs],
          queryName: m.queryName, queryRole: m.queryRole,
          score: m.score, band: m.band, reasons: [...m.reasons],
        } : {
          id: m.id, partyId: m.partyId, partyName: m.partyName,
          queryName: m.queryName, score: m.score, band: m.band,
        });
        if (JSON.stringify(snapshot) !== JSON.stringify(live)) {
          problems.push(`case ${c.id} matches do not match its search snapshot (including reasons)`);
        }
      }
    }
    const matchIds = new Set<string>();
    for (const m of c.matches) {
      if (matchIds.has(m.id)) problems.push(`case ${c.id} has duplicate match id ${m.id}`);
      matchIds.add(m.id);
      const expectedBand = m.score >= 95 ? "exact" : m.score >= 75 ? "strong" : "possible";
      if (m.band !== expectedBand) {
        problems.push(`case ${c.id} match ${m.id} band does not match its score`);
      }
      const party = partyById.get(m.partyId);
      if (!party || party.organizationId !== c.organizationId) {
        problems.push(`case ${c.id} match ${m.id} references a party that is not in its firm`);
      } else {
        if (m.partyName !== party.displayName) {
          problems.push(`case ${c.id} match ${m.id} party name does not match the recorded party`);
        }
        if (m.partyRelationship !== party.relationship) {
          problems.push(`case ${c.id} match ${m.id} relationship does not match the recorded party`);
        }
        if (!m.matterRefs.every((r) => party.matterRefs.includes(r))) {
          problems.push(`case ${c.id} match ${m.id} matter refs are not on the recorded party`);
        }
      }
      const dispositions = eventsFor(c.organizationId, c.id, "case.match_dispositioned")
        .filter((e) => e.detail.matchId === m.id);
      const lastDisposition = dispositions[dispositions.length - 1];
      if (m.disposition && !lastDisposition) {
        problems.push(`case ${c.id} match ${m.id} has a disposition with no audit event`);
      }
      if (!m.disposition && lastDisposition) {
        problems.push(`case ${c.id} match ${m.id} disposition was removed after its audit event`);
      }
      if (m.disposition && lastDisposition
          && (lastDisposition.detail.status !== m.disposition.status
            || lastDisposition.detail.note !== m.disposition.note
            || lastDisposition.actorId !== m.disposition.byId
            || lastDisposition.at !== m.disposition.at
            || !lastDisposition.actorRoles.some((r) => LAWYER_ROLES.includes(r)))) {
        problems.push(`case ${c.id} match ${m.id} disposition (status/note/actor/roles/timestamp) does not match its audit event`);
      }
      if (m.disposition && Date.parse(m.disposition.at) < Date.parse(c.searchRunAt)) {
        problems.push(`case ${c.id} match ${m.id} disposition predates the search`);
      }
    }
    if (c.decision) {
      const action = c.decision.decision === "cleared" ? "case.cleared" : "case.confirmed_conflict";
      const decisions = eventsFor(c.organizationId, c.id, action);
      const last = decisions[decisions.length - 1];
      if (!last) {
        problems.push(`case ${c.id} carries a lawyer decision with no audit event`);
      } else if (last.actorId !== c.decision.byId
          || last.at !== c.decision.at
          || JSON.stringify(last.actorRoles) !== JSON.stringify(c.decision.byRoles)
          || last.detail.rationale !== c.decision.rationale
          || (last.detail.conditions ?? null) !== c.decision.conditions) {
        problems.push(`case ${c.id} lawyer decision (actor/roles/timestamp/rationale/conditions) does not match its audit event`);
      }
      if (Date.parse(c.decision.at) < Date.parse(c.createdAt)) {
        problems.push(`case ${c.id} decision predates the case`);
      }
    }
    const reviewEvents = eventsFor(c.organizationId, c.id, "case.review_requested");
    if (reviewEvents.length !== c.reviewRequests.length) {
      problems.push(`case ${c.id} review requests do not match its audit events`);
    } else {
      c.reviewRequests.forEach((r, i) => {
        const e = reviewEvents[i];
        // Earlier Preview builds recorded an empty audit note when
        // the default note was stored live; accept only that exact
        // default in that case, never an arbitrary edited note.
        const noteOk = e.detail.note === r.note
          || (e.detail.note === "" && r.note === "Please review this conflict check.");
        if (e.actorId !== r.byId || e.at !== r.at
            || JSON.stringify(e.actorRoles) !== JSON.stringify(r.byRoles)
            || !noteOk) {
          problems.push(`case ${c.id} review request ${i} (actor/roles/timestamp/note) does not match its audit event`);
        }
      });
    }
    if (c.matterStub) {
      const opened = eventsFor(c.organizationId, c.id, "case.matter_opened");
      const last = opened[opened.length - 1];
      if (!last) {
        problems.push(`case ${c.id} carries a matter stub with no audit event`);
      } else if (last.detail.reference !== c.matterStub.reference
          || last.actorId !== c.matterStub.openedById
          || last.at !== c.matterStub.at
          || ("stubId" in last.detail && last.detail.stubId !== c.matterStub.id)) {
        problems.push(`case ${c.id} matter stub (reference/actor/timestamp/id) does not match its audit event`);
      }
      if (c.decision && Date.parse(c.matterStub.at) < Date.parse(c.decision.at)) {
        problems.push(`case ${c.id} matter stub predates the clearance decision`);
      }
    }
  }
  return problems;
}

// ---------- matching (explainable; flags only, never decides) ----------

export interface PartyQuery {
  name: string;
  role: string;
  dob?: string | null;
  orgIdentifier?: string | null;
}

/** One alignment of two token lists (surname = last token).
 *  Surname-exact diminutive handling (QA fix round 2): when the
 *  surname matches exactly (or near-exactly) and the given names
 *  are diminutive/variant forms of one name (givenNameRelation —
 *  Robbie/Robby/Bobbie/Bertie vs Bob, Topher vs Christopher,
 *  Rita vs Margaret), the match is strong. The surname constraint
 *  is the calibration guard: a diminutive given name with a
 *  different surname gets no boost, and unrelated given names with
 *  the same surname (Jane vs John Smith) stay merely possible.
 *  Reason labels name the actual relation found — diminutive,
 *  initial, surname initial, abbreviation, spelling, phonetic —
 *  never a transformation that did not happen. */
function alignTokens(
  qT: string[], cT: string[], queryName: string, partyName: string,
): { s: number; why: string } {
  const qSurname = qT[qT.length - 1];
  const cSurname = cT[cT.length - 1];
  const surnameSim = tokenSimilarity(qSurname, cSurname);
  const firstSim = tokenSimilarity(qT[0], cT[0]);
  const shared = qT.filter((t) => cT.some((c) => tokenSimilarity(t, c) >= 0.85)).length;
  const tokenSetSim = shared / Math.max(qT.length, cT.length);
  let s = Math.round(100 * (0.45 * surnameSim + 0.35 * firstSim + 0.2 * tokenSetSim));
  let why = "";
  const givenRelated = qT[0] !== cT[0] && givenNameRelation(qT[0], cT[0]);
  const givenWhy = `“${qT[0]}” and “${cT[0]}” may be diminutive/variant forms of the same given name`;
  // Abbreviation: same token count, one token an abbreviation of
  // its counterpart, every other token matching ("Harbourview Dev"
  // vs "Harbourview Developments", "Acme Intl" vs "Acme
  // International"). Checked positionally so the label is exact.
  let abbrevWhy = "";
  let abbrevScore = 0;
  let abbrevIsOrg = false;
  if (qT.length === cT.length) {
    const differing = qT.map((t, i) => i).filter((i) => qT[i] !== cT[i]);
    if (differing.length === 1 && abbreviationRelation(qT[differing[0]], cT[differing[0]])) {
      const i = differing[0];
      const [short, long] = qT[i].length <= cT[i].length ? [qT[i], cT[i]] : [cT[i], qT[i]];
      abbrevWhy = `“${short}” is an abbreviation of “${long}”` +
        (qT.length > 1 ? "; the other name token(s) match" : "");
      abbrevScore = 88;
      abbrevIsOrg = short in ORG_ABBREVIATIONS || ORG_WORDS.has(long);
    }
  }
  // Extra tokens that are only surname particles: "Jan Berg" vs
  // "Jan van der Berg" is a particle-dropped surname, not a
  // phonetic match.
  const particleExtra = (() => {
    const [small, large] = qT.length <= cT.length ? [qT, cT] : [cT, qT];
    if (small.length < 2 || large.length === small.length) return false;
    const extra = large.filter((t) => !small.includes(t));
    return extra.length > 0 && extra.every((t) => SURNAME_PARTICLES.has(t))
      && small.every((t) => large.includes(t));
  })();
  // Spaced vs joined compound token: "Harbour View" vs
  // "Harbourview" is not a given-name diminutive.
  const compoundSpaced = qT[0] !== cT[0]
    && (qT[0].startsWith(cT[0]) || cT[0].startsWith(qT[0]))
    && (compoundInitials(qT[0]) !== null || compoundInitials(cT[0]) !== null
      || COMPOUND_PARTS.has(qT[0]) || COMPOUND_PARTS.has(cT[0]));
  const surnameInitial = (qSurname.length === 1) !== (cSurname.length === 1)
    && qSurname[0] === cSurname[0];
  const firstInitial = (qT[0].length === 1) !== (cT[0].length === 1)
    && qT[0][0] === cT[0][0];
  if (abbrevScore > 0 && abbrevIsOrg) {
    why = abbrevWhy;
    s = Math.max(s, abbrevScore);
  } else if (particleExtra) {
    why = "Surname core matches with particles dropped (e.g. “Berg” / “van der Berg”)";
    s = Math.max(s, 90);
  } else if (surnameSim === 1 && compoundSpaced) {
    why = `Same surname; “${qT[0]}” and “${cT[0]}” may be spaced/joined forms of one compound token`;
    s = Math.max(s, 90);
  } else if (surnameSim === 1 && givenRelated) {
    why = `Same surname; ${givenWhy}`;
    s = Math.max(s, 90);
  } else if (surnameSim >= 0.8 && surnameSim < 1 && givenRelated) {
    why = `Similar surname; ${givenWhy}`;
    s = Math.max(s, 84);
  } else if (surnameInitial && (qT[0] === cT[0] || givenRelated)) {
    const initial = qSurname.length === 1 ? qSurname : cSurname;
    const full = qSurname.length === 1 ? cSurname : qSurname;
    why = (givenRelated ? `${givenWhy}; ` : "Same given name; ")
      + `surname initial “${initial.toUpperCase()}.” matches “${full}”`;
    s = Math.max(s, 78);
  } else if (surnameSim === 1 && firstInitial) {
    const initial = qT[0].length === 1 ? qT[0] : cT[0];
    const full = qT[0].length === 1 ? cT[0] : qT[0];
    why = `Same surname; given-name initial “${initial.toUpperCase()}.” matches “${full}”`;
    s = Math.max(s, 78);
  } else if (abbrevScore > 0) {
    why = abbrevWhy;
    s = Math.max(s, abbrevScore);
  } else if (surnameSim >= 0.8 && surnameSim < 1 && firstSim >= 0.85) {
    why = `Similar names (“${queryName}” vs “${partyName}”) — possible spelling variant`;
    s = Math.max(s, 82);
  } else if (tokenSetSim >= 0.66 && surnameSim >= 0.85) {
    why = "Most name tokens match, including the surname";
  } else if (soundex(qSurname) === soundex(cSurname) && surnameSim >= 0.6
      && surnameSim < 1 && (firstSim >= 0.85 || givenRelated)) {
    why = givenRelated
      ? `Surnames sound alike (phonetic match); ${givenWhy}`
      : "Names sound alike (phonetic surname match) with matching first name";
    s = Math.max(s, givenRelated ? 78 : 74);
  }
  return { s, why };
}

/** Comparison forms of a normalised name, derived from
 *  nameVariants, each with a score cap reflecting how much the
 *  transformation itself proves: exact order 94 (fuzzy path never
 *  claims exact), token-reordered 92, nickname-expanded 90,
 *  surname-particle joined 90 / particle core 86, compound-name
 *  partial (one token dropped) 86. Initial-only variants are
 *  excluded here — an initial is scored by the alignment branch,
 *  never as an exact form match. Reason labels name the actual
 *  transformation (particle forms are never labelled nickname). */
function variantForms(normalized: string): { form: string; cap: number; why: string }[] {
  const tokens = nameTokens(normalized);
  const hasInitial = tokens.some((t) => t.length === 1);
  const joinedForm = particleJoinedTokens(tokens).join(" ");
  const strippedForm = particleStrippedTokens(tokens)?.join(" ") ?? null;
  const joinedSurname = particleJoinedTokens(tokens).at(-1);
  const coreSurname = particleStrippedTokens(tokens)?.at(-1) ?? null;
  const forms: { form: string; cap: number; why: string }[] = [];
  for (const form of nameVariants(normalized)) {
    const fT = nameTokens(form);
    if (!hasInitial && fT.some((t) => t.length === 1)) continue;
    if (form === normalized) {
      forms.push({ form, cap: 94, why: "" });
    } else if (form === joinedForm) {
      forms.push({ form, cap: 90, why: "Surname particles joined (e.g. “van der Berg” / “Vanderberg”) match" });
    } else if (strippedForm && form === strippedForm) {
      forms.push({ form, cap: 86, why: "Surname core matches with particles dropped (e.g. “Berg” / “van der Berg”)" });
    } else if (fT.length < tokens.length && joinedSurname && fT.at(-1) === joinedSurname
        && joinedForm !== normalized) {
      forms.push({ form, cap: 90, why: "Nickname/variant form with surname particles joined matches" });
    } else if (fT.length < tokens.length && coreSurname && fT.at(-1) === coreSurname
        && strippedForm && strippedForm !== normalized) {
      forms.push({ form, cap: 86, why: "Nickname/variant form of the surname core (particles dropped) matches" });
    } else if (fT.length < tokens.length) {
      forms.push({ form, cap: 86, why: "Matches part of a compound/hyphenated or multi-token name" });
    } else if ([...fT].sort().join(" ") === [...tokens].sort().join(" ")) {
      forms.push({ form, cap: 92, why: "Name tokens match in a different order (surname first, no comma?)" });
    } else {
      forms.push({ form, cap: 90, why: "Nickname/variant form of the name matches" });
    }
  }
  return forms;
}

/** Generic organisation tokens: sharing one of these alone never
 *  anchors a match (every second firm is "... Developments"). */
const GENERIC_ORG_TOKENS = new Set([
  ...ORG_WORDS, "group", "global", "national", "canadian", "canada",
  "united", "general", "royal", "premier", "prime", "financial",
  "securities", "investments", "investment", "realty", "mortgage",
  "legal", "associates", "advisors", "advisers", "consultants",
  "resources", "energy", "health", "medical", "dental", "clinic",
  "centre", "center", "institute", "foundation", "trust", "bank",
  "credit", "union", "mutual", "life", "fire", "casualty",
]);

const COMPOUND_PARTS = new Set([
  "harbour", "harbor", "view", "river", "side", "lake", "shore",
  "wood", "bridge", "stone", "field", "mount", "mountain", "pine",
  "maple", "cedar", "oak", "bay", "port", "fort", "grand", "royal",
  "north", "south", "east", "west", "northern", "southern",
  "eastern", "western", "shield", "crest", "ville", "town", "city",
  "park", "hill", "dale", "glen", "brook", "falls", "point",
  "beach", "island", "forest", "valley", "ridge", "cliff", "haven",
  "gate", "gate", "mark", "land", "gardens", "garden", "court",
  "place", "square", "tower", "plaza", "centre", "center",
]);

/** Initials of a compound token split into two known parts
 *  ("harbourview" -> "hv", "riverside" -> "rs",
 *  "northernshield" -> "ns"). Null when no clean split. */
function compoundInitials(token: string): string | null {
  for (let i = 3; i < token.length - 2; i++) {
    const left = token.slice(0, i);
    const right = token.slice(i);
    if (COMPOUND_PARTS.has(left) && COMPOUND_PARTS.has(right)) {
      return left[0] + right[0];
    }
  }
  return null;
}

const COMMON_SHORT_WORDS = new Set([
  "as", "at", "be", "by", "do", "go", "he", "if", "in", "is", "it",
  "me", "my", "no", "of", "on", "or", "so", "to", "up", "us", "we",
  "am", "an", "and", "the", "for", "are", "was", "has", "had",
  "its", "our", "per", "via", "new", "old", "all", "any",
]);

/** A token that can stand as an acronym/initials block: 2-4
 *  letters, not a known given name ("Al", "Ed", "Jo" are people,
 *  not acronyms), not a common word, not an organisation
 *  abbreviation ("dev"/"ins" expand as abbreviations, not as
 *  initials), not a surname particle. "NS", "HV", "JP", "MJ",
 *  "BT" qualify (QA fix round 3). */
function isAcronymToken(token: string): boolean {
  return /^[a-z]{2,4}$/.test(token)
    && !KNOWN_GIVEN_NAMES.has(token)
    && !COMMON_SHORT_WORDS.has(token)
    && !(token in ORG_ABBREVIATIONS)
    && !SURNAME_PARTICLES.has(token);
}

interface AcronymHit { s: number; why: string }

/** Acronym/initials alignment (QA fix round 3): "NS Insurance" vs
 *  "Northern Shield Insurance", "HV Developments" vs
 *  "Harbourview Developments" (compound initials), "JP Smith" vs
 *  "Jean Pierre Smith", "MJ Smith" vs "Mary Jane Smith",
 *  initials-only "B.T." / "BT" vs "Bob Tremblay". Dynamic
 *  programming over token sequences: a token may match exactly,
 *  as an abbreviation/nickname/near spelling, as a single
 *  initial, or as an acronym block consuming that many
 *  consecutive tokens by their initials (or one compound token
 *  by its compound initials). Surname particles are ignored for
 *  initials purposes ("BT" matches "Bob van der Tremblay").
 *  Every token of the shorter side must be consumed; unmatched
 *  tokens on the longer side must be generic organisation words
 *  ("NS" vs "Northern Shield Insurance" — the unmatched
 *  "insurance" is generic, so it still flags). */
function acronymAlignment(qTIn: string[], cTIn: string[]): AcronymHit | null {
  const strip = (tokens: string[]) =>
    tokens.filter((t, i) => i === 0 || !SURNAME_PARTICLES.has(t));
  const qT = strip(qTIn);
  const cT = strip(cTIn);
  if (!qT.length || !cT.length) return null;
  const hasAcronymOrInitial = [...qT, ...cT].some(
    (t) => t.length === 1 || isAcronymToken(t),
  );
  if (!hasAcronymOrInitial) return null;

  interface Step {
    quality: number; acronym: boolean; initial: boolean;
    exactish: boolean; label: string;
  }
  // transitions from (i, j): list of [nextI, nextJ, step]
  const transitions = (i: number, j: number): [number, number, Step][] => {
    const out: [number, number, Step][] = [];
    if (i >= qT.length || j >= cT.length) return out;
    const a = qT[i];
    const b = cT[j];
    if (a === b) {
      out.push([i + 1, j + 1, { quality: 1, acronym: false, initial: false, exactish: true, label: "" }]);
    } else if (a.length === 1 && b.length > 1 && b[0] === a) {
      const kind = i === qT.length - 1 && j === cT.length - 1 && qT.length > 1
        ? "surname initial" : i === 0 && j === 0 ? "given-name initial" : "initial";
      out.push([i + 1, j + 1, { quality: 0.78, acronym: false, initial: true, exactish: false, label: `${kind} “${a.toUpperCase()}.” matches “${b}”` }]);
    } else if (b.length === 1 && a.length > 1 && a[0] === b) {
      const kind = i === qT.length - 1 && j === cT.length - 1 && cT.length > 1
        ? "surname initial" : i === 0 && j === 0 ? "given-name initial" : "initial";
      out.push([i + 1, j + 1, { quality: 0.78, acronym: false, initial: true, exactish: false, label: `${kind} “${b.toUpperCase()}.” matches “${a}”` }]);
    } else if (abbreviationRelation(a, b)) {
      const [short, long] = a.length <= b.length ? [a, b] : [b, a];
      out.push([i + 1, j + 1, { quality: 0.9, acronym: false, initial: false, exactish: true, label: `“${short}” is an abbreviation of “${long}”` }]);
    } else if (givenNameRelation(a, b)) {
      out.push([i + 1, j + 1, { quality: 0.9, acronym: false, initial: false, exactish: true, label: `“${a}” and “${b}” may be diminutive/variant forms of the same given name` }]);
    } else if (tokenSimilarity(a, b) >= 0.85) {
      out.push([i + 1, j + 1, { quality: tokenSimilarity(a, b), acronym: false, initial: false, exactish: true, label: `“${a}” and “${b}” are similar spellings` }]);
    }
    // Acronym block on either side.
    for (const [token, other, flip] of [[a, cT, false], [b, qT, true]] as const) {
      if (!isAcronymToken(token)) continue;
      const start = flip ? i : j;
      const k = token.length;
      if (start + k <= other.length
          && other.slice(start, start + k).map((t) => t[0]).join("") === token) {
        const expanded = other.slice(start, start + k).join(" ");
        const step: Step = {
          quality: 0.88 * k, acronym: true, initial: false, exactish: false,
          label: `acronym/initials “${token.toUpperCase()}” match “${expanded}”`,
        };
        out.push(flip ? [i + k, j + 1, step] : [i + 1, j + k, step]);
      }
      const single = flip ? a : b;
      if (compoundInitials(single) === token) {
        const step: Step = {
          quality: 0.88, acronym: true, initial: false, exactish: false,
          label: `acronym/initials “${token.toUpperCase()}” match “${single}”`,
        };
        out.push([i + 1, j + 1, step]);
      }
    }
    return out;
  };

  interface Node {
    quality: number; acronym: boolean; initial: boolean;
    exactish: boolean; labels: string[];
  }
  const memo = new Map<string, Node | null>();
  const solve = (i: number, j: number): Node | null => {
    const key = `${i},${j}`;
    if (memo.has(key)) return memo.get(key) ?? null;
    let best: Node | null = null;
    if (i === qT.length && j === cT.length) {
      best = { quality: 0, acronym: false, initial: false, exactish: false, labels: [] };
    } else if (i === qT.length || j === cT.length) {
      // One side exhausted: the rest must be generic org words.
      const rest = i === qT.length ? cT.slice(j) : qT.slice(i);
      if (rest.every((t) => GENERIC_ORG_TOKENS.has(t) || t in ORG_ABBREVIATIONS)) {
        best = { quality: 0, acronym: false, initial: false, exactish: false, labels: [] };
      }
    } else {
      for (const [ni, nj, step] of transitions(i, j)) {
        const rest = solve(ni, nj);
        if (!rest) continue;
        const candidate: Node = {
          quality: step.quality + rest.quality,
          acronym: step.acronym || rest.acronym,
          initial: step.initial || rest.initial,
          exactish: step.exactish || rest.exactish,
          labels: [...(step.label ? [step.label] : []), ...rest.labels],
        };
        if (!best || candidate.quality > best.quality) best = candidate;
      }
    }
    memo.set(key, best);
    return best;
  };
  const node = solve(0, 0);
  if (!node || (!node.acronym && !node.initial)) return null;
  const partial = qT.length !== cT.length
    && Math.abs(qT.length - cT.length) > 0
    && node.quality < Math.max(qT.length, cT.length) - 0.5;
  let s: number;
  if (node.acronym && node.exactish) s = 88;
  else if (node.acronym && partial) s = 82;
  else if (node.acronym) s = 84;
  else if (node.initial && node.exactish) s = 82;
  else if (node.initial && partial) s = 78;
  else s = 80;
  const why = node.labels.length
    ? node.labels.join("; ").replace(/^./, (ch) => ch.toUpperCase())
      + (node.exactish ? "; the other name token(s) match" : "")
    : "Initials match the name";
  return { s, why };
}

/** Distinctive single-token name (QA fix round 3): one side is a
 *  single distinctive token ("Harbourview", "Northern", "Shield",
 *  "Tremblay") that appears in the other side's multi-token name.
 *  Generic organisation words and known given names never count,
 *  so "Insurance" alone or "Margaret" alone gets no boost here
 *  (a given-name partial is scored by the variant path). */
function distinctiveSingleToken(qT: string[], cT: string[]): AcronymHit | null {
  const [single, multi] = qT.length === 1 && cT.length > 1
    ? [qT[0], cT] : cT.length === 1 && qT.length > 1 ? [cT[0], qT] : [null, null];
  if (!single || !multi) return null;
  if (single.length < 4 || GENERIC_ORG_TOKENS.has(single)
      || KNOWN_GIVEN_NAMES.has(single) || SURNAME_PARTICLES.has(single)) {
    return null;
  }
  // A short brand token ("Acme") counts only when the rest of the
  // multi-token name is generic organisation words ("Acme
  // Developments"); a longer distinctive token ("Harbourview",
  // "Northern", "Tremblay") counts in any multi-token name.
  const matched = multi.find((t) => t === single || tokenSimilarity(single, t) >= 0.85);
  if (single.length < 6 && matched
      && !multi.filter((t) => t !== matched)
        .every((t) => GENERIC_ORG_TOKENS.has(t) || t in ORG_ABBREVIATIONS)) {
    return null;
  }
  if (multi.includes(single)) {
    return {
      s: 82,
      why: `Distinctive name token “${single}” matches part of “${multi.join(" ")}”`,
    };
  }
  const near = multi.find((t) => tokenSimilarity(single, t) >= 0.85);
  if (near) {
    return {
      s: 80,
      why: `Distinctive name token “${single}” is a similar spelling of “${near}” in “${multi.join(" ")}”`,
    };
  }
  return null;
}

/** Shared distinctive token with generic organisation words around
 *  it: "Northern Shield" vs "Northern Insurance",
 *  "Harbourview Properties" vs "Harbourview Developments". The
 *  shared token must be distinctive (not generic, not a given
 *  name); sharing only a generic token ("Smith Developments" vs
 *  "Harbourview Developments") never counts. */
function sharedDistinctiveToken(qT: string[], cT: string[]): AcronymHit | null {
  if (qT.length < 2 || cT.length < 2) return null;
  for (const token of qT) {
    if (!cT.includes(token) || token.length < 4
        || GENERIC_ORG_TOKENS.has(token) || KNOWN_GIVEN_NAMES.has(token)
        || SURNAME_PARTICLES.has(token)) continue;
    const qOther = qT.filter((t) => t !== token);
    const cOther = cT.filter((t) => t !== token);
    const generic = (t: string) => GENERIC_ORG_TOKENS.has(t) || t in ORG_ABBREVIATIONS;
    if ((qOther.every(generic) && cOther.every(generic))
        || (token.length >= 6 && qT[0] === token && cT[0] === token
          && (qOther.some(generic) || cOther.some(generic)))) {
      return {
        s: 80,
        why: `Distinctive name token “${token}” matches; the remaining token(s) are generic organisation words`,
      };
    }
  }
  return null;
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
          // When BOTH sides had to be transformed to reach the
          // same form (Patricia/Patrick -> "pat Smith",
          // Christopher/Christina -> "chris Smith", two orgs
          // dropping different last tokens -> "Northern Shield"),
          // the shared form is many-to-one evidence: possible at
          // most, never strong on that alignment alone. Genuine
          // diminutive pairs (Robbie/Bob) still score strong via
          // the surname-exact relation branch on the original
          // forms, so this calibration costs no bypass.
          const bothTransformed = qf.cap < 94 && cf.cap < 94 && qf.form === cf.form;
          const cap = Math.min(qf.cap, cf.cap, bothTransformed ? 74 : 100);
          const s = Math.min(aligned.s, cap);
          if (s > best) {
            best = s;
            // Reason-label accuracy (QA fix round 2): a form
            // transformation (reorder / nickname / partial) is only
            // claimed when its cap actually bound the score — i.e.
            // the transformed forms matched better than the cap
            // allows. Otherwise the alignment's own reason stands,
            // and with none the match is labelled plain fuzzy
            // similarity. (Previously Jane Smith vs John Smith and
            // "Harbourview Dev" were mislabelled nickname/reorder
            // matches that never happened.)
            bestWhy = aligned.s > cap
              ? ((qf.cap <= cf.cap ? qf.why : cf.why) || qf.why || cf.why || aligned.why)
              : aligned.why;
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
        bestWhy = "Matches part of a compound/hyphenated or multi-token name";
      }
      // Acronym/initials forms ("NS Insurance", "HV Developments",
      // "JP Smith", "MJ Smith", initials-only "B.T.") and
      // distinctive single-token names ("Harbourview", "Northern")
      // — QA fix round 3. Compared on the original tokens and on
      // the surname-particle-joined forms.
      for (const hit of [
        acronymAlignment(qT, cT),
        acronymAlignment(particleJoinedTokens(qT), particleJoinedTokens(cT)),
        distinctiveSingleToken(qT, cT),
        sharedDistinctiveToken(qT, cT),
      ]) {
        if (hit && hit.s > best) { best = hit.s; bestWhy = hit.why; }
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
      "PartyIdentity", existing.id, {
        displayName: existing.displayName, merged,
        // Post-merge snapshot so reconstruction can detect later
        // tampering with the recorded aliases/matter refs.
        aliases: [...existing.aliases], matterRefs: [...existing.matterRefs],
      }, now);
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
    { displayName, kind: input.kind, relationship: input.relationship,
      aliases: [...aliases], matterRefs: [...party.matterRefs],
      dob: party.dob, orgIdentifier: party.orgIdentifier,
      source: party.source }, now);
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
    { title, prospectiveClientName: prospective, partyCount: parties.length,
      dedupeKey,
      // Named parties snapshot so reconstruction can detect a
      // renamed prospective client or case party in the blob.
      parties: parties.map((p) => ({ ...p })) }, now);
  appendAudit(state, orgId, actor, "case.search_run", "ConflictCase", conflictCase.id,
    { matchCount: matches.length, topScore: matches[0]?.score ?? null,
      bands: matches.map((m) => m.band),
      searchSummary: conflictCase.searchSummary,
      // Full match snapshot (QA fix round 3): reasons, relationship,
      // matter refs and query role are part of the record a lawyer
      // dispositions, so tampering with any of them in the blob
      // must fail reconstruction, not just score/band/name edits.
      matches: matches.map((m) => ({
        id: m.id, partyId: m.partyId, partyName: m.partyName,
        partyRelationship: m.partyRelationship,
        matterRefs: [...m.matterRefs],
        queryName: m.queryName, queryRole: m.queryRole,
        score: m.score, band: m.band, reasons: [...m.reasons],
      })) }, now);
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
  const storedNote = note.trim() || "Please review this conflict check.";
  conflictCase.reviewRequests.push({
    byId: actor.userId, byRoles: [...actor.roles], at: now.toISOString(),
    note: storedNote,
  });
  appendAudit(state, orgId, actor, "case.review_requested", "ConflictCase",
    conflictCase.id, { note: storedNote }, now);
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
  const problems = validateConflictStateIntegrity(state);
  if (problems.length) {
    // Tampered state (e.g. status flipped to cleared in the blob)
    // never opens a matter, and is not mutated by the attempt.
    throw new ConflictBlockError(
      "Hard block: the Preview conflict store does not verify against its audit log " +
      `(${problems[0]}) — failing closed. Matter opening stays blocked until it is repaired.`,
    );
  }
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
      stubId: conflictCase.matterStub.id,
      clearedById: conflictCase.decision?.byId ?? null }, now);
  return conflictCase;
}

/** Surname / distinctive-token anchor between two normalised
 *  names, for the fail-safe real-path gate (QA fix round 3).
 *  Person names anchor on the surname: exact, near (spelling
 *  similarity >= 0.8, Smyth/Smith), particle-joined/core equal
 *  (Vanderberg / van der Berg / Berg), surname token present in
 *  the other name (swapped order), or a surname initial with a
 *  compatible given name. Organisation names anchor on a shared
 *  distinctive token (Harbourview, Northern) — sharing only a
 *  generic token (Developments, Insurance) never anchors, so
 *  "Smith Developments" does not anchor to "Harbourview
 *  Developments". Also reports the best given-name similarity on
 *  the original (unexpanded) tokens. */
function nameAnchor(
  qNorm: string, cNorm: string, candidateKind: PartyKind,
): { description: string; surnameSim: number; givenSim: number } | null {
  const qT = nameTokens(qNorm);
  const cT = nameTokens(cNorm);
  if (!qT.length || !cT.length) return null;
  const orgLike = candidateKind === "organization"
    || [...qT, ...cT].some((t) => GENERIC_ORG_TOKENS.has(t) || t in ORG_ABBREVIATIONS);
  if (orgLike) {
    for (const token of qT) {
      if (token.length < 4 || GENERIC_ORG_TOKENS.has(token)
          || KNOWN_GIVEN_NAMES.has(token) || SURNAME_PARTICLES.has(token)) continue;
      const near = cT.find((t) => t === token
        || (token.length >= 6 && tokenSimilarity(token, t) >= 0.85));
      if (near) {
        return {
          description: `shared distinctive token “${token}”`,
          surnameSim: tokenSimilarity(token, near), givenSim: 1,
        };
      }
    }
    return null;
  }
  const qSurname = qT[qT.length - 1];
  const cSurname = cT[cT.length - 1];
  const qJoined = particleJoinedTokens(qT).at(-1) ?? qSurname;
  const cJoined = particleJoinedTokens(cT).at(-1) ?? cSurname;
  const qCore = particleStrippedTokens(qT)?.at(-1) ?? qSurname;
  const cCore = particleStrippedTokens(cT)?.at(-1) ?? cSurname;
  // Given-name similarity on original tokens, excluding the
  // surname tokens themselves (swapped order included).
  let givenSim = 0;
  for (const qt of qT) {
    if (qt === qSurname || qt.length === 1) continue;
    for (const ct of cT) {
      if (ct === cSurname || ct.length === 1) continue;
      givenSim = Math.max(givenSim, tokenSimilarity(qt, ct));
    }
  }
  if (qT.length === 1 || cT.length === 1) {
    const single = qT.length === 1 ? qSurname : cSurname;
    const otherSurname = qT.length === 1 ? cSurname : qSurname;
    if (single === otherSurname && single.length >= 6) {
      return { description: `surname “${single}”`, surnameSim: 1, givenSim: 0 };
    }
    return null;
  }
  if (qSurname === cSurname || qJoined === cJoined || qCore === cCore
      || qJoined === cCore || qCore === cJoined) {
    return {
      description: `same surname “${qSurname === cSurname ? qSurname : qJoined}”`,
      surnameSim: 1, givenSim,
    };
  }
  const surnameSim = Math.max(
    tokenSimilarity(qSurname, cSurname),
    tokenSimilarity(qJoined, cJoined),
  );
  if (surnameSim >= 0.8) {
    return {
      description: `similar surname “${qSurname}” / “${cSurname}”`,
      surnameSim, givenSim,
    };
  }
  // Swapped order: one side's surname token appears in the other.
  if (cT.includes(qSurname) || qT.includes(cSurname)) {
    return {
      description: `surname token “${cT.includes(qSurname) ? qSurname : cSurname}” present in both names`,
      surnameSim: 1, givenSim,
    };
  }
  const surnameInitial = (qSurname.length === 1) !== (cSurname.length === 1)
    && qSurname[0] === cSurname[0];
  if (surnameInitial && (givenSim >= 0.2
      || givenNameRelation(qT[0], cT[0]) || qT[0] === cT[0])) {
    return {
      description: `surname initial “${(qSurname.length === 1 ? qSurname : cSurname).toUpperCase()}.”`,
      surnameSim: 0.6, givenSim,
    };
  }
  return null;
}

export type GateBasis =
  | "strong" | "surname_possible" | "surname_near_given_possible";

/** The fail-safe gate predicate (QA fix round 3, principled fix
 *  after three dictionary-chasing rounds). Search bands are
 *  unchanged — Jane Smith vs John Smith is still a 73% "possible"
 *  search match, never strong — but the REAL-PATH gate blocks on:
 *  1. any strong+ match (>= 75), as before; OR
 *  2. a possible match scoring >= 60 WITH a surname/distinctive
 *     anchor (same/near surname, or shared distinctive org
 *     token): surname-exact/near + a possible given-name relation
 *     is enough to require lawyer review; OR
 *  3. a near/exact surname anchor with a possible given-name
 *     relation on the original tokens (similarity >= 0.2) even
 *     when the blended score dips below 60 ("Jane Smyth" vs
 *     "John Smith", 54%).
 *  This deliberately over-blocks: Jane Smith is blocked by an
 *  unresolved John Smith case, and other same-surname possible
 *  matches may block too. That is acceptable and documented —
 *  the cost of over-blocking is a lawyer review that clears it;
 *  the cost of under-blocking is a conflict bypass. Names with a
 *  different surname and no distinctive-token anchor, cleared
 *  cases, and other firms' records still pass. */
export function gateMatch(
  query: PartyQuery, party: PartyIdentity,
): { score: number; band: MatchBand; reasons: string[]; basis: GateBasis; anchor: string | null } | null {
  const hit = scorePartyMatch(query, party);
  if (hit && hit.score >= 75) {
    return { ...hit, basis: "strong", anchor: null };
  }
  const qNorm = normalizeName(query.name);
  const candidates = [party.normalizedName, ...party.normalizedAliases];
  let anchor: ReturnType<typeof nameAnchor> = null;
  for (const cand of candidates) {
    anchor = nameAnchor(qNorm, cand, party.kind);
    if (anchor) break;
  }
  if (!anchor) return null;
  if (hit && hit.score >= 60) {
    return { ...hit, basis: "surname_possible", anchor: anchor.description };
  }
  if (anchor.surnameSim >= 0.8 && anchor.givenSim >= 0.2) {
    const score = hit?.score ?? 54;
    return {
      score, band: "possible",
      reasons: hit?.reasons ?? [`Fuzzy name similarity ${score}%`],
      basis: "surname_near_given_possible", anchor: anchor.description,
    };
  }
  return null;
}

/** Gate for the real matter-creation path: if this firm has an
 *  unresolved conflict case whose prospective client (or a named
 *  party) gate-matches this client name, matter creation is
 *  hard-blocked. Variant/nickname-aware (QA HIGH fix): the
 *  comparison reuses scorePartyMatch, so "Robert Tremblay",
 *  "B. Tremblay", "Bob-Tremblay", "Bob Tremblay Jr." and a typo'd
 *  "Bob Tremblai" all block against an unresolved "Bob Tremblay"
 *  case — exact-normalised-name equality was bypassable by any
 *  name variant. Diminutive forms (Robbie/Robby/Bobbie/Bertie,
 *  Topher, Rita), surname initials ("Bob T") and organisation
 *  abbreviations ("Harbourview Dev") block too (QA fix round 2),
 *  as do the standard nickname families (Sally/Sarah,
 *  Molly/Polly, Daisy/Margaret, Tess/Theresa, Nan, Hal,
 *  Theodore/Ted, Abigail, Olivia, Isabella, Charlotte,
 *  Josephine, Evelyn, Jacqueline, Cynthia, Leonard, Penelope,
 *  Virginia...), org acronyms/initials (NS/HV/JP/MJ, initials-only
 *  B.T.), surname particles (van der Berg / Vanderberg / Berg)
 *  and distinctive single-token org names (Harbourview, Northern)
 *  (QA fix round 3).
 *  The gate also consults recorded party identities: a party in
 *  this firm that gate-matches a case name (by display name,
 *  recorded alias, DOB or org identifier) brings its display name
 *  AND its recorded aliases into the gate, so a client name that
 *  only matches a recorded alias of the case's party still blocks.
 *  The gate predicate is fail-safe (see gateMatch): strong+
 *  (>=75) blocks, and so does a possible match scoring >=60 with
 *  a surname/distinctive anchor, or a near/exact surname with a
 *  possible given-name relation. Search bands are unchanged
 *  (Jane/John stays "possible" in search), but Jane Smith IS
 *  blocked by an unresolved John Smith case on the real path —
 *  documented over-blocking, cleared by lawyer review. Cleared/
 *  matter-opened cases do not block, and neither do unrelated
 *  names (different surname, no distinctive anchor) or another
 *  firm's parties/cases. No case = no block from the engine (the
 *  legacy client conflict gate still applies on its own). A block
 *  appends to the audit hash chain when an actor is supplied (the
 *  real matter/intake paths always supply one), recording the
 *  gate basis and anchor. Tampered state (shape or reconstruction
 *  mismatch) fails closed here too, without mutating the
 *  tampered state. */
export function assertNoUnresolvedConflict(
  state: ConflictState, orgId: string, clientName: string,
  actor?: ConflictActor, now = new Date(),
): void {
  const problems = validateConflictStateIntegrity(state);
  if (problems.length) {
    throw new ConflictBlockError(
      "Hard block: the Preview conflict store does not verify against its audit log " +
      `(${problems[0]}) — failing closed. Matter opening stays blocked until it is repaired.`,
    );
  }
  if (!normalizeName(clientName)) return;
  const clientNorm = normalizeName(clientName);
  for (const c of state.cases) {
    if (c.organizationId !== orgId) continue;
    if (c.status !== "awaiting_review" && c.status !== "confirmed_conflict") continue;
    const names = [
      { name: c.prospectiveClientName, role: "prospective client", dob: null, orgIdentifier: null },
      ...c.parties.map((p) => ({
        name: p.name, role: p.role, dob: p.dob, orgIdentifier: p.orgIdentifier,
      })),
    ];
    interface GateCandidate {
      party: PartyIdentity; matchedName: string; matchedRole: string;
      caseName: string; via: "case_name" | "recorded_party";
    }
    const candidates: GateCandidate[] = [];
    const linkedPartyIds = new Set<string>();
    for (const named of names) {
      candidates.push({
        party: {
          id: c.id, organizationId: orgId, kind: "person",
          displayName: named.name, normalizedName: normalizeName(named.name),
          aliases: [], normalizedAliases: [], dob: named.dob,
          orgIdentifier: named.orgIdentifier,
          relationship: "other", matterRefs: [], source: "conflict-case",
          dedupeKey: c.dedupeKey, synthetic: true,
          createdById: c.createdById, createdAt: c.createdAt,
        },
        matchedName: named.name, matchedRole: named.role,
        caseName: named.name, via: "case_name",
      });
      for (const party of state.parties) {
        if (party.organizationId !== orgId || linkedPartyIds.has(party.id)) continue;
        const link = gateMatch(
          { name: named.name, role: named.role, dob: named.dob, orgIdentifier: named.orgIdentifier },
          party,
        );
        if (!link) continue; // fail-safe gate predicate (gateMatch)
        linkedPartyIds.add(party.id);
        candidates.push({
          party, matchedName: party.displayName, matchedRole: named.role,
          caseName: named.name, via: "recorded_party",
        });
      }
    }
    // Evaluate every candidate and report the strongest basis:
    // a strong recorded-alias hit outranks a merely-possible
    // surname-anchor hit on the case name, so the audit names the
    // actual recorded alias that matched (QA fix round 3).
    const basisRank = { strong: 0, surname_possible: 1, surname_near_given_possible: 2 } as const;
    let bestHit: ReturnType<typeof gateMatch> = null;
    let bestCandidate: GateCandidate | null = null;
    for (const candidate of candidates) {
      const hit = gateMatch(
        { name: clientName, role: "matter client" }, candidate.party,
      );
      if (!hit) continue;
      if (!bestHit || basisRank[hit.basis] < basisRank[bestHit.basis]) {
        bestHit = hit;
        bestCandidate = candidate;
      }
    }
    if (bestHit && bestCandidate) {
      const hit = bestHit;
      const candidate = bestCandidate;
      const aliasIndex = candidate.party.normalizedAliases.indexOf(clientNorm);
      const matchedName = aliasIndex >= 0
        ? candidate.party.aliases[aliasIndex] : candidate.matchedName;
      const matchedVia = aliasIndex >= 0 && candidate.via === "recorded_party"
        ? "recorded_party_alias" : candidate.via;
      if (actor) {
        appendAudit(state, orgId, actor, "case.matter_open_blocked", "ConflictCase",
          c.id, {
            via: "real_matter_path", clientName, matchedName,
            matchedRole: candidate.matchedRole, matchedVia,
            matchedPartyId: candidate.via === "recorded_party" ? candidate.party.id : null,
            caseName: candidate.caseName,
            score: hit.score, band: hit.band, status: c.status,
            gateBasis: hit.basis, anchor: hit.anchor,
          }, now);
      }
      throw new ConflictBlockError(
        c.status === "confirmed_conflict"
          ? `Hard block: the conflict engine has a confirmed conflict matching ${clientName} (“${c.title}”, ${hit.band} match ${hit.score}% to ${matchedName}). No matter can be opened.`
          : `Hard block: the conflict engine case “${c.title}” matching ${clientName} (${hit.band} match ${hit.score}% to ${matchedName}) is awaiting lawyer clearance. Clear it in Conflicts before opening a matter.`,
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
