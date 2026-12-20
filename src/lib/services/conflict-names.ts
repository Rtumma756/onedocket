// SecurCase conflict engine — name normalisation, nickname/
// diminutive relations, surname particles and token similarity
// (Preview, 2026-12-19). Split out of conflict-engine-core.ts in
// QA fix round 3 so each source file stays uploadable through the
// Vercel connector CLI (argv size cap); behaviour is unchanged and
// the core re-exports the public name helpers. Beta/synthetic:
// the system only flags possible matches, a lawyer decides.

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
  amy: [],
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
export const ORG_ABBREVIATIONS: Record<string, string[]> = {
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
export const ORG_WORDS = new Set([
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

export const KNOWN_GIVEN_NAMES = new Set([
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
export const SURNAME_PARTICLES = new Set([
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

/** Phonetic consonant skeleton of a surname token (QA fix round
 *  6). Soundex alone misses phonetically identical surnames whose
 *  spelling similarity is low — Lee/Leigh (Soundex L000/L200,
 *  similarity 0.4) and Pham/Fam (P500/F500, similarity 0.5) — so
 *  the gate's phonetic anchor compares skeletons instead: standard
 *  digraph folding (ph->f, sch->sh, ck->k, qu->kw, x->ks, silent
 *  gh, initial wr/kn/gn/ps), soft c/g, then vowels (and non-initial
 *  h/w/y) dropped and doubles collapsed. Lee and Leigh both reduce
 *  to "l", Pham and Fam to "fm", Cain/Kane to "kn", Wright/Right
 *  to "rt"; Schmidt ("smdt") stays distinct from Smith ("smt"),
 *  Brown ("brn") from Green ("grn"), Lee ("l") from Lane ("ln").
 *  Deliberately coarse — it only ever anchors together with a
 *  compatible given name at the possible floor (see nameAnchor),
 *  never on its own. */
export function phoneticSkeleton(token: string): string {
  let t = token.toLowerCase().replace(/[^a-z]/g, "");
  if (!t) return "";
  t = t
    .replace(/^wr/, "r").replace(/^kn/, "n").replace(/^gn/, "n")
    .replace(/^ps/, "s")
    .replace(/sch/g, "sh").replace(/ph/g, "f").replace(/ck/g, "k")
    .replace(/qu/g, "kw").replace(/x/g, "ks").replace(/gh/g, "")
    .replace(/c(?=[eiy])/g, "s").replace(/c/g, "k")
    .replace(/g(?=[eiy])/g, "j");
  let out = t[0];
  for (const ch of t.slice(1)) {
    if ("aeiouhwy".includes(ch)) continue;
    if (ch !== out[out.length - 1]) out += ch;
  }
  return out;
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

export function tokenSimilarity(a: string, b: string): number {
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


// ---------- token alignment, acronym/initials, distinctive tokens ----------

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
export function alignTokens(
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
export function variantForms(normalized: string): { form: string; cap: number; why: string }[] {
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
export const GENERIC_ORG_TOKENS = new Set([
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

export interface AcronymHit { s: number; why: string }

/** Acronym/initials alignment (QA fix round 3): "NS Insurance" vs
 *  "Northern Shield Insurance", "HV Developments" vs
 *  "Harbourview Developments" (compound initials), "HVD" vs
 *  "Harbourview Developments" (compound initials + next token,
 *  QA fix round 4), "JP Smith" vs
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
export function acronymAlignment(qTIn: string[], cTIn: string[]): AcronymHit | null {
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
    // Acronym block on either side: consume consecutive tokens
    // whose initials spell the acronym, where a compound token
    // contributes its two compound initials ("HV" ->
    // "harbourview", "HVD" -> "harbourview developments",
    // QA fix round 4). Plain one-initial-per-token acronyms
    // ("NS" -> "northern shield") are the same walk.
    for (const [token, other, flip] of [[a, cT, false], [b, qT, true]] as const) {
      if (!isAcronymToken(token)) continue;
      const start = flip ? i : j;
      const walk = (pos: number, acc: string, consumed: number): void => {
        if (acc === token) {
          const expanded = other.slice(start, start + consumed).join(" ");
          const step: Step = {
            quality: 0.88 * consumed, acronym: true, initial: false, exactish: false,
            label: `acronym/initials “${token.toUpperCase()}” match “${expanded}”`,
          };
          out.push(flip ? [i + consumed, j + 1, step] : [i + 1, j + consumed, step]);
          return;
        }
        if (pos >= other.length || acc.length >= token.length) return;
        const t = other[pos];
        const options = [t[0]];
        const compound = compoundInitials(t);
        if (compound && compound !== t[0]) options.push(compound);
        for (const option of options) {
          if (token.startsWith(acc + option)) walk(pos + 1, acc + option, consumed + 1);
        }
      };
      walk(start, "", 0);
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
export function distinctiveSingleToken(qT: string[], cT: string[]): AcronymHit | null {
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
  // "Northern", "Tremblay") counts in any multi-token name. The
  // near threshold is 0.8, the same as every other near anchor
  // (QA fix round 6: "Harbourveiw" alone at 0.818 and short
  // "Acmee" at 0.8 previously scored nothing here and passed the
  // gate under the old 0.85 org threshold).
  const matched = multi.find((t) => t === single || tokenSimilarity(single, t) >= 0.8);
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
  const near = multi.find((t) => tokenSimilarity(single, t) >= 0.8);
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
export function sharedDistinctiveToken(qT: string[], cT: string[]): AcronymHit | null {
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

export interface OrgPhoneticHit extends AcronymHit {
  queryToken: string;
  candidateToken: string;
}

/** Distinctive organisation phonetic match (Rakesh decision,
 *  2026-12-20): a distinctive (non-generic, non-given-name) org
 *  token that sounds like a distinctive token on file — "Fam
 *  Holdings" / "Pham Holdings", "Leigh Holdings" / "Lee Holdings",
 *  "Kane Developments" / "Cain Developments" — flags MEDIUM
 *  (65%, possible band) for a lawyer to decide; it is never
 *  auto-cleared and never, on phonetics alone, strong. Spelling
 *  similarity >= 0.8 is the existing near-token path (stronger),
 *  so this covers only the phonetic-but-differently-spelled gap
 *  the near threshold misses. Generic organisation words
 *  ("developments" / "developmentz", "insurance" / "insurence")
 *  and known given names ("Mary" / "Marie" Holdings) are NOT
 *  distinctive and never flag medium on their own — sharing only
 *  a generic/given token must not manufacture a match. Org
 *  context is required: the recorded party is an organisation,
 *  or a generic organisation token/abbreviation appears on a
 *  side, so a bare person surname pair is left to the person
 *  phonetic anchor (compatible given name required there). The
 *  skeleton is deliberately coarse (Lee/Leigh both "l"), so
 *  same-skeleton collisions over-flag
 *  at medium for lawyer review — the documented fail-safe cost,
 *  bounded by the distinctive/org-context guards. */
export function distinctiveOrgPhonetic(
  qT: string[], cT: string[], orgContext = false,
): OrgPhoneticHit | null {
  const hasOrgWord = [...qT, ...cT].some(
    (t) => GENERIC_ORG_TOKENS.has(t) || t in ORG_ABBREVIATIONS,
  );
  if (!orgContext && !hasOrgWord) return null;
  const eligible = (token: string) =>
    token.length >= 3
    && !GENERIC_ORG_TOKENS.has(token)
    && !SURNAME_PARTICLES.has(token)
    && !(token in ORG_ABBREVIATIONS)
    && (!KNOWN_GIVEN_NAMES.has(token) || token === "kim");
  let best: { q: string; c: string; skeleton: string } | null = null;
  for (const q of qT.filter(eligible)) {
    const qSkeleton = phoneticSkeleton(q);
    if (!qSkeleton) continue;
    for (const c of cT.filter(eligible)) {
      if (q === c || tokenSimilarity(q, c) >= 0.8) continue;
      if (phoneticSkeleton(c) !== qSkeleton) continue;
      // Prefer the most specific (longest skeleton, then longest
      // tokens) pair so the reason names the strongest evidence.
      const rank = qSkeleton.length * 100 + q.length + c.length;
      const bestRank = best
        ? best.skeleton.length * 100 + best.q.length + best.c.length : -1;
      if (rank > bestRank) best = { q, c, skeleton: qSkeleton };
    }
  }
  if (!best) return null;
  return {
    s: 65,
    queryToken: best.q,
    candidateToken: best.c,
    why: `Medium flag: distinctive organisation token “${best.q}” sounds like “${best.c}” (phonetic match) — a lawyer must decide; this match is never auto-cleared`,
  };
}
