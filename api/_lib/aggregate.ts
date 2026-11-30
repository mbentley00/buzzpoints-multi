// Generic Buzzpoints aggregation. No tournament-specific logic: scoring is
// configurable (powers/negs optional via the Scoring), bonuses are optional, and
// there is no finals mapping, team-name fixup, or hard-coded scoring. Mirrors the
// richer NSC builder (opponent/ids per buzz, per-player & per-team category
// breakdowns, buzzer races, first-sentence buzzes, first/top-3 buzzes) generically.
import { klaxonFile, normName, type GameKlaxon, type KlaxonRaceRec } from "./klaxon.js";
import { Scoring, classify } from "./scoring.js";
import { htmlToText } from "./html.js";
import { categoryLikeness } from "./categories.js";

/* ----------------------------- input shapes ----------------------------- */
export interface PacketFile {
  round: number;
  tossups: { question: string; answer: string; metadata?: string }[];
  // Holds only a tossup another round's game read (see canonicalizeTossups):
  // not a packet this edition played from.
  borrowed?: boolean;
  bonuses: {
    leadin?: string;
    parts?: string[];
    answers?: string[];
    values?: number[];
    difficultyModifiers?: string[];
    metadata?: string;
    // Pre-aggregated per-part results (imports whose source only exposes bonus
    // conversion in aggregate, not per game). `got[i]` = hearings that earned
    // part i; `points` = total bonus points; `heard` = times the bonus was heard.
    stats?: { heard: number; got: number[]; points: number };
  }[];
}

export interface GameFile {
  round: number;
  // Which edition (mirror) played this game. Set only when the combined
  // aggregation flattens 2+ editions, so single-edition output stays lean.
  editionId?: string;
  match_teams?: {
    bonus_points?: number;
    team?: { name?: string; players?: { name?: string }[] };
    match_players?: { player?: { name?: string }; tossups_heard?: number; answer_counts?: { number?: number }[] }[];
  }[];
  match_questions?: {
    // MODAQ's tossup number in the game (the reading order, replacements
    // included) — what a Klaxon buzz log calls `question`.
    question_number?: number;
    // `round` is set when the tossup sits in a different packet from the
    // game's round: a mirror moved it there (see canonicalizeTossups).
    tossup_question?: { question_number?: number; round?: number };
    // A thrown-out question's replacement (QBJ). editionsOf() moves the number
    // read into tossup_question / bonus and keeps the thrown-out one beside it.
    replacement_tossup_question?: { question_number?: number };
    replacement_bonus?: { question?: { question_number?: number }; parts?: any[] };
    thrown_tossup?: number;
    thrown_bonus?: number;
    buzzes?: {
      buzz_position?: { word_index?: number };
      player?: { name?: string };
      team?: { name?: string };
      result?: { value?: number };
    }[];
    bonus?: {
      question?: { question_number?: number };
      // Typed loosely on purpose: real files carry strings here ("10", "NA"),
      // so anything reading them has to coerce rather than trust the shape.
      parts?: { controlled_points?: number | string | null; bounceback_points?: number | string | null }[];
    };
  }[];
  // Every press behind each buzz, from a Klaxon full buzz log (see klaxon.ts).
  klaxon?: GameKlaxon;
  // Free text; MODAQ writes "Tossup thrown out on question 14" here.
  notes?: string;
}

export interface ThrownOut { kind: "tossup" | "bonus"; thrown: number | null; read: number | null; at: number | null }
// The questions a game threw out, and what was read instead where the file says.
export function thrownOutIn(g: GameFile): ThrownOut[] {
  const out: ThrownOut[] = [];
  (g.match_questions || []).forEach((mq, i) => {
    const at = mq.question_number ?? i + 1;
    if (mq.replacement_tossup_question)
      out.push({ kind: "tossup", thrown: mq.thrown_tossup ?? null, read: mq.tossup_question?.question_number ?? null, at });
    if (mq.replacement_bonus)
      out.push({ kind: "bonus", thrown: mq.thrown_bonus ?? null, read: mq.bonus?.question?.question_number ?? null, at });
  });
  // MODAQ's notes name each thrown-out question, in the order they happened.
  const noted: Record<ThrownOut["kind"], number[]> = { tossup: [], bonus: [] };
  for (const m of (g.notes || "").matchAll(/\b(tossup|bonus) thrown out on question (\d+)/gi))
    noted[m[1].toLowerCase() as ThrownOut["kind"]].push(Number(m[2]));
  for (const kind of ["tossup", "bonus"] as const) {
    const slots = out.filter((x) => x.kind === kind);
    noted[kind].forEach((n, k) => {
      if (slots[k]) { if (slots[k].thrown == null) slots[k].thrown = n; }
      else out.push({ kind, thrown: n, read: null, at: null });
    });
  }
  return out;
}

export interface AggregateConfig {
  name: string;
  slug: string;
  scoring: Scoring;
  hasBonuses: boolean;
  // How to read each question's metadata line, once the owner has confirmed it.
  metaMap?: MetaMap | null;
  // Parent subjects for top-level categories (see withParent).
  catParents?: CatParents | null;
  // Per-question tag edits the owner made by hand, keyed "<round>-<num>".
  tagEdits?: TagEdits | null;
  // Difficulty marks the owner corrected by hand, keyed "<round>-<num>". A packet
  // that tags a bonus "medium, easy, easy" is describing a bonus nobody wrote;
  // the override REPLACES what the packet said for that bonus, part for part.
  bonusDiffs?: BonusDiffs | null;
  // An individual shootout (IPNCT-style): several players in a room, each
  // answering for themselves. See individualize().
  individual?: boolean;
  // Corrected tossups heard for one player in one game (0 = didn't play it).
  tuhFixes?: TuhCorrection[];
}

// What one player heard in one game, as corrected by hand. Addressed by round,
// team and player (display names, after renames), plus the mirror on a set with
// several. Overrides whatever the game file listed — including listing them at
// all: 0 takes a player out of that game, and a player the file left off is put in.
export interface TuhCorrection {
  round: number;
  team: string;
  player: string;
  editionId?: string;
  tuh: number;
  fromTuh?: number | null;
  by?: string;
  at?: string;
}
// One tossup as read in one game, for the scoreboard's replay. Buzzes are
// [team index into the game's teams, player, value, word index]; the bonus that
// followed carries the controlling team, points per part and the parts'
// difficulty marks. Round is set only when the tossup came from another packet.
export interface ReplayTossup {
  n: number;
  r?: number;
  w: number | null;
  b: [number, string | null, number, number | null][];
  bn?: { n: number; t: number; p: number[]; bb?: number[]; d?: string };
}
// The game's id: stable across scopes (combined, edition, phase) so a link to
// one game's replay means the same game wherever it's opened.
export const gameIdOf = (round: number, editionId: string | undefined, teams: string[]) => {
  let h = 5381;
  for (const ch of `${editionId || ""}|${[...teams].sort().join("|")}`) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0;
  return `${round}-${h.toString(36)}`;
};

export const tuhCorrKey = (c: { round: number; team: string; player: string; editionId?: string }) =>
  `${c.editionId || ""}|${c.round}|${c.team}|${c.player}`;

// Hand edits layered over what the metadata says about one question: tags added
// or dropped, and optionally the category itself ("Main" or "Main - Sub - Leaf"),
// for sets whose packets were tagged inconsistently from round to round.
export interface TagEdit { add?: string[]; remove?: string[]; category?: string }
const withCategory = (rm: ResolvedMeta, e?: TagEdit): ResolvedMeta =>
  e?.category ? { ...rm, main: e.category.split(" - ")[0].trim(), full: e.category } : rm;

// Parents the owner gave a set's top-level categories ("Biology" → "Science"),
// keyed by the top-level name as the packets spell it. A question filed under
// "Biology" (or "Biology - Cell") then reads "Science - Biology[ - Cell]".
export type CatParents = Record<string, string>;
export function withParent(rm: ResolvedMeta, parents?: CatParents | null): ResolvedMeta {
  const p = parents?.[rm.main]?.trim();
  if (!p || p.toLowerCase() === rm.main.toLowerCase()) return rm;
  const full = tidyCategory(`${p} - ${rm.full}`);
  return { ...rm, main: full.split(" - ")[0].trim(), full };
}

// The ACF distribution's subject for a category that's really one of its
// subcategories. Top-level ACF categories (Literature, Religion, Geography…) and
// anything unrecognized get nothing.
const ACF_PARENTS: [string, string[]][] = [
  ["Literature", [
    "american literature", "british literature", "european literature", "world literature", "other literature",
    "commonwealth literature", "british commonwealth literature", "classical literature", "ancient literature",
    "french literature", "german literature", "russian literature", "spanish literature", "italian literature",
    "latin american literature", "asian literature", "african literature", "poetry", "drama", "plays",
    "long fiction", "short fiction", "fiction", "novels", "short stories", "literary criticism", "lit",
    "american lit", "british lit", "european lit", "world lit",
  ]],
  ["History", [
    "american history", "us history", "u s history", "united states history", "british history",
    "european history", "world history", "other history", "ancient history", "classical history",
    "classics", "asian history", "african history", "latin american history", "east asian history",
    "middle eastern history", "historiography", "military history", "archaeology",
  ]],
  ["Science", [
    "biology", "chemistry", "physics", "math", "mathematics", "astronomy", "earth science", "geology",
    "computer science", "other science", "engineering", "statistics", "bio", "chem", "phys",
    "cs", "earth and space science", "environmental science", "ecology", "genetics", "biochemistry",
    "organic chemistry", "neuroscience", "meteorology", "oceanography", "applied science",
  ]],
  ["Fine Arts", [
    "painting", "sculpture", "painting and sculpture", "visual arts", "visual fine arts", "visual art",
    "music", "classical music", "auditory arts", "auditory fine arts", "opera", "jazz", "film", "architecture",
    "photography", "dance", "ballet", "other fine arts", "other arts", "musicals", "theater", "theatre",
    "art", "arts", "art history",
  ]],
  ["Social Science", [
    "economics", "psychology", "sociology", "anthropology", "linguistics", "political science",
    "political theory", "law", "other social science", "government", "political philosophy",
  ]],
];
const ACF_LOOKUP = new Map<string, string>(
  ACF_PARENTS.flatMap(([p, cs]) => cs.map((c) => [c.replace(/&/g, " and ").replace(/[^a-z]+/gi, " ").trim().toLowerCase(), p] as [string, string]))
);
export const acfParent = (cat: string): string | null =>
  ACF_LOOKUP.get(cat.replace(/&/g, " and ").replace(/[^a-z]+/gi, " ").trim().toLowerCase()) ?? null;
export interface TagEdits { tossups?: Record<string, TagEdit>; bonuses?: Record<string, TagEdit> }

// One bonus's corrected difficulty marks, keyed "<round>-<num>". `from` is what
// the packet said before the fix, kept so the owner can see what they changed and
// put it back — the packet itself is never rewritten.
export interface BonusDiffFix { mods: string[]; from?: string[]; by?: string; at?: string }
export type BonusDiffs = Record<string, BonusDiffFix>;
const applyTagEdits = (tags: string[], e?: TagEdit): string[] => {
  if (!e) return tags;
  const out = tags.filter((t) => !(e.remove || []).includes(t));
  for (const t of e.add || []) if (!out.includes(t)) out.push(t);
  return out;
};

// An owner's correction to one bonus's difficulty marks, layered over what the
// packet tagged. The bonus's own part count wins: a fix stored before a re-upload
// changed the packet must not invent a fourth part or drop a real one.
const applyDiffFix = (mods: string[], answers: string[], fix?: string[]): string[] => {
  if (!fix || !fix.length) return mods;
  const n = Math.max(mods.length, answers.length) || fix.length;
  return Array.from({ length: n }, (_, i) => (i < fix.length ? fix[i] || "" : mods[i] || ""));
};

// A buzz reassignment / move keyed on the buzz's original attributes.
export interface Correction {
  round: number;
  num: number;
  team: string;
  fromPlayer: string | null;
  fromWordIndex: number | null;
  toPlayer?: string | null;
  toWordIndex?: number | null;
  by?: string;
  at?: string;
}
const corrKeyOf = (r: number, num: number, team: string | null, player: string | null, widx: number | null) =>
  `${r}|${num}|${team}|${player}|${widx}`;

// A correction to what ONE team scored on ONE bonus. Sources routinely record
// the right number of parts against the wrong ones — "they got the easy and the
// medium", when it was the medium and the hard — which leaves per-part
// conversion, and every difficulty breakdown built on it, describing a bonus
// nobody heard that way. Total points are often right while the parts are not,
// so this is about WHICH parts, not how many.
//
// Keyed on the hearing's ORIGINAL recorded points, like a buzz correction is
// keyed on its original player and word: that addresses one specific hearing,
// survives a later team rename, and makes re-applying the same edit a no-op.
export interface BonusCorrection {
  round: number;
  num: number;
  team: string;
  fromPartPts: number[];
  fromBbPts: number[];
  toPartPts: number[];
  toBbPts?: number[];
  by?: string;
  at?: string;
}
export const bnCorrKeyOf = (round: number, num: number, team: string | null, partPts: number[], bbPts: number[]) =>
  `${round}|${num}|${team}|${partPts.join(",")}|${bbPts.join(",")}`;

// A set-wide rename of one player or one team. Sources spell the same person or
// the same school differently between games ("Mike Bentley" / "Michael Bentley",
// "Chicago A" / "UChicago A"), or simply get a name wrong; a rename folds every
// appearance onto one spelling so the stats stop being split in two.
//
// `kind` says which is being renamed; absent means "player", the only kind that
// existed when the first renames were stored. `team` scopes a PLAYER rename to
// one roster — necessary because two different people on different teams can
// legitimately share a name; null renames the player wherever they appear. A
// team rename is always set-wide, so it leaves `team` null.
//
// Unlike a Correction (which targets one buzz) this applies across the whole
// tournament, but it travels the same route: the owner applies it directly, a
// viewer submits it for approval.
export interface Rename {
  kind?: "player" | "team";
  from: string;
  to: string;
  team: string | null;
  by?: string;
  at?: string;
}
export const renameKind = (r: { kind?: string } | null | undefined): "player" | "team" =>
  r?.kind === "team" ? "team" : "player";

// An owner-defined "virtual" (merged) category: a named group that aggregates the
// stats of one or more existing (sub)categories. `members` are subcategory path
// strings (e.g. "Fine Arts - Auditory - Opera"); a subcategory may belong to
// several virtual categories. They appear as extra top-level nodes in the tossup
// and bonus category trees without altering the underlying questions.
export interface VirtualCategory {
  name: string;
  members: string[];
}
// A full subcategory path `fs` belongs to member `m` when it is `m` itself, a
// descendant of it ("Fine Arts" matches "Fine Arts - Auditory - Opera"), or ends
// with it as its leaf.
//
// That last case is what makes a merged category work across a set's two
// category vocabularies. Tossup and bonus metadata routinely spell the same
// subject differently — a set can file tossups under a flat "Biology" while its
// bonuses use "Science - Biology" — and the picker can only offer one of them.
// Without leaf matching, picking "Biology" silently did nothing on the bonus
// side, so a merged category came out holding whichever members happened to be
// spelled the same in both.
const vmatchSub = (fs: string, m: string) =>
  fs === m || fs.startsWith(m + " - ") || fs.endsWith(" - " + m);

// What a merged category actually claims: the members the owner picked, plus its
// own name. A merged "Science" sitting beside a real "Science" branch under the
// same heading is not a merge — it's the same name twice, which is exactly how
// this looked when the picked members only matched half of a set's categories.
export const virtualMembers = (v: VirtualCategory) => [...new Set([...v.members, v.name])];

// The subcategories some merged category has taken over. They are removed from
// the top level of the tree, because a merge that leaves its members standing
// alongside the thing they merged into hasn't merged anything.
function absorbedSubs(virtualCats: VirtualCategory[], keys: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const fs of keys)
    for (const v of virtualCats)
      if (virtualMembers(v).some((m) => vmatchSub(fs, m))) { out.add(fs); break; }
  return out;
}
// The stats map with those subcategories taken out, for building the real tree.
const withoutAbsorbed = <A>(subStats: Map<string, A>, absorbed: Set<string>) =>
  absorbed.size ? new Map([...subStats].filter(([fs]) => !absorbed.has(fs))) : subStats;

const SEP = "||"; // delimiter for composite (player, team[, sub]) keys
const RACE_WINDOW = 5;
const RACE_CONTEXT = 6;

/* ----------------------------- text helpers ----------------------------- */
const round1 = (n: number) => Math.round(n * 10) / 10;
const pct = (n: number, d: number) => (d ? round1((100 * n) / d) : 0);

function stripHtml(s: string): string {
  return htmlToText(s);
}
// A question is numbered by the words that were actually READ OUT. What's printed
// but not read — the power mark, and pronunciation guides (parentheticals opening
// with a quote, e.g. (“eye-no…”) or ("ballet ROOSE")) — is skipped, so nothing can
// be buzzed on it. This matches how the scorekeeper numbers words: a buzz on the
// first word of a tossup is written as 0, and one index past the last word is the
// ■END■ slot, meaning the question was read out before anyone buzzed.
// MODAQ's rule: a whitespace-separated token is skipped when it STARTS inside a
// guide or reader direction (so `("…"),` is not a word) or starts with the power
// mark; otherwise it counts, minus any guide text glued onto it.
const PRON_GUIDE = /\([“"][^)]*\)/g;
// MODAQ's default reader directions, matched case-insensitively.
const READER_DIRECTION = /[(\[](?:emphasi[sz]e|pause|read slowly)[)\]]/gi;
const POWER_MARK = /\(\*\)/;

interface Tokens {
  words: string[];           // spoken words, in reading order
  powerIndex: number | null; // index of the last word inside power
}
export function tokenize(html: string): Tokens {
  const text = stripHtml(html);
  // By span, not by token: a guide can run across several — ("ballet ROOSE").
  const marks: [number, number][] = [];
  for (const re of [PRON_GUIDE, READER_DIRECTION, /\(\*\)/g])
    for (const m of text.matchAll(re)) marks.push([m.index!, m.index! + m[0].length]);
  const marked = (i: number) => marks.some(([a, b]) => a <= i && i < b);

  const words: string[] = [];
  let powerIndex: number | null = null;
  for (const m of text.matchAll(/\S+/g)) {
    const start = m.index!, end = start + m[0].length;
    if (powerIndex === null && POWER_MARK.test(m[0])) powerIndex = words.length - 1;
    if (marked(start)) continue;
    let spoken = "";
    for (let i = start; i < end; i++) if (!marked(i)) spoken += text[i];
    if (spoken.trim()) words.push(spoken.trim());
  }
  return { words, powerIndex: powerIndex !== null && powerIndex >= 0 ? powerIndex : null };
}

/* sentence-end detection (best effort) */
const ABBR_NODOT = new Set([
  "mr", "mrs", "ms", "dr", "st", "jr", "sr", "vs", "etc", "no", "mt", "ft",
  "gen", "col", "sgt", "rev", "prof", "capt", "lt", "gov", "sen", "rep",
  "fig", "ca", "approx", "ave", "blvd", "inc", "ltd", "co",
]);
const INITIALISM = /(?:[A-Za-z]\.){2,}$/;
const ROMAN = new Set("IVXLCDM".split(""));
function rstrip(s: string, chars: string): string {
  let e = s.length;
  while (e > 0 && chars.includes(s[e - 1])) e--;
  return s.slice(0, e);
}
function sentenceEndIndices(words: string[]): number[] {
  const ends: number[] = [];
  for (let i = 0; i < words.length; i++) {
    const t = rstrip(words[i], ')"”’—');
    if (!/[.?!]$/.test(t)) continue;
    if (INITIALISM.test(t)) continue;
    const core = rstrip(t, ".?!");
    if (core.length === 1 && /[A-Za-z]/.test(core) && !ROMAN.has(core.toUpperCase())) continue;
    if (ABBR_NODOT.has(core.toLowerCase())) continue;
    ends.push(i);
  }
  return ends;
}
// Instructions that open a tossup aren't its first clue: "[Note to moderator:
// …]", "Note to players: description acceptable.", "Moderator note: …",
// "Warning, two answers required.", or a bare "Specific term required." /
// "Pencil and paper ready." — sometimes several in a row, sometimes with no
// closing period ("WARNING: DESCRIPTION ACCEPTABLE The …"). They're still read
// out, so they keep their word numbers; we only start the first sentence after
// them. Returns the index of the notes' last word, or -1 when there are none.
const NOTE_LABEL = /^(notes?|moderators?'?s?|reader'?s?|editor'?s?|warning|caution|attention|ntp|content)$/i;
const CLUE_START = /^(A|An|The|This|These|That|Those|One|In|At|During|After|Before|For|Its|His|Her|Some|Many|While|When)$/;
const CLUE_PRONOUN = /^(this|these|he|she|his|her|its|they|their)$/i;
const NOTE_OPENER = /^(description|descriptive|either|two|2|three|both|specific|somewhat|reasonably|exact|name|names|word|words|translations?|common|original|general|synonyms|answers?|action|pencils?)$/i;
const NOTE_TERMINAL = /^(acceptable|accepted|required|needed|ready|prompted)$/i;
const NOTE_DIRECTIVE = /^(do not|don't) read\b|^this (question|tossup) (can|should|may|must|is to)\b/i;
const coreWord = (w: string) => w.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
const startsUpper = (w: string | undefined) => !!w && /^[^A-Za-z0-9]*[A-Z]/.test(w);
function leadingNoteEnd(words: string[]): number {
  const ends = sentenceEndIndices(words);
  let i = 0;
  while (i < words.length) {
    // A bracketed note runs to its matching bracket, whatever it says.
    const open = words[i][0];
    if (open === "[" || open === "(" || open === "{") {
      const close = { "[": "]", "(": ")", "{": "}" }[open]!;
      let depth = 0, j = i;
      for (; j < words.length && j < i + 80; j++) {
        for (const ch of words[j]) depth += ch === open ? 1 : ch === close ? -1 : 0;
        if (depth <= 0) break;
      }
      if (depth > 0 || j >= words.length) break;
      i = j + 1;
      continue;
    }
    const head = words.slice(i, i + 7);
    const labeled = NOTE_LABEL.test(coreWord(head[0])) && head.some((w, k) => /:$/.test(w) || (k === 0 && /,$/.test(w)));
    const directive = NOTE_DIRECTIVE.test(head.join(" "));
    const opener = NOTE_OPENER.test(coreWord(head[0]));
    const sentEnd = ends.find((e) => e >= i) ?? words.length - 1;
    // A note that never got its period: "…ACCEPTABLE The", "…required.These",
    // "read score clues slowly A symphony…", "…rhymes with "frame" A terrorist…",
    // "…BEFORE READING William Duane…", "Do not read to Chicago A. This…" (a
    // lone team letter isn't a sentence end). Stop where the clue plainly starts.
    let end = sentEnd;
    if (labeled || directive || opener) {
      const note = labeled || directive;
      for (let k = i; k < sentEnd && k < i + 30; k++) {
        const w = words[k], next = words[k + 1];
        const glued = /[a-z][.?!:]+["”’)]*[A-Z]/.test(w);
        const keyword = NOTE_TERMINAL.test(coreWord(w)) && startsUpper(next);
        const clueStart = note && /[a-z,]["”’)]?$/.test(w) && CLUE_START.test(next) && !/^(or|and|&)$/i.test(words[k + 2] || "");
        const quoted = note && /["”]$/.test(w) && startsUpper(next);
        const shouted = note && /[A-Z]{2,}$/.test(w) && w === w.toUpperCase() && /^[A-Z][a-z]/.test(next || "");
        const period = note && k > i && /[a-z]\.$/.test(w) && startsUpper(next);
        const team = directive && k > i + 2 && /^[A-Z]\.?$/.test(w) && startsUpper(next) && !/^(or|and|&)$/i.test(next);
        if (glued || keyword || clueStart || quoted || shouted || period || team) { end = k; break; }
      }
    }
    const span = words.slice(i, end + 1).map((w) => coreWord(w).split(/[.?!:]/)[0]);
    // A bare instruction: "Composer and genre required." — short, ends on (or
    // opens with) its keyword, and doesn't talk about "this" answer like a clue.
    const phrase = span.length <= 14 && span.some((w) => NOTE_TERMINAL.test(w)) &&
      (opener || (NOTE_TERMINAL.test(span[span.length - 1]) && !span.some((w) => CLUE_PRONOUN.test(w))));
    if (!(phrase || ((labeled || directive) && end - i < 35))) break;
    i = end + 1;
  }
  return Math.min(i, words.length) - 1;
}
// Sentence ends after any leading notes. A tossup that's all note (or has no
// sentence break left) ends at its last word, as before.
const clueSentenceEnds = (words: string[]) => {
  const start = leadingNoteEnd(words);
  return { start: start + 1, ends: sentenceEndIndices(words).filter((e) => e > start) };
};
const firstSentence = (words: string[]) => {
  const { start, ends } = clueSentenceEnds(words);
  return start >= words.length ? { start: 0, end: words.length - 1 } : { start, end: ends.length ? ends[0] : words.length - 1 };
};
const firstSentenceEnd = (words: string[]) => firstSentence(words).end;
const nthSentenceEnd = (words: string[], n: number) => {
  const { ends } = clueSentenceEnds(words);
  return ends.length >= n ? ends[n - 1] : words.length - 1;
};

/* category parsing -> (main, full subcategory) */
/* --------------------------- question metadata ---------------------------- */
// A packet's metadata line is comma-separated, but sets disagree about what the
// parts MEAN: "<Mike Bentley, Painting - 1800-1900>" leads with the writer,
// "<Poetry, JL>" leads with the category. Guessing gets it wrong half the time —
// that's how a set ended up with "JL" for a category — so the owner tells us,
// once, via a MetaMap, and everything re-derives from the raw line.

// Strip the wrapper punctuation and split into the comma-separated fields the
// owner assigns roles to. Exported: the settings scan shows these to the owner.
export function metaFields(meta?: string): string[] {
  if (!meta) return [];
  let s = meta.split(/<Editor/i)[0];
  s = s.replace(/&lt;/g, "<").replace(/&gt;/g, ">");
  s = s.split("~")[0].split(">")[0].replace(/^\s*</, "");
  s = s.replace(/�/g, "-").replace(/\s*[–—]\s*/g, " - ");
  return s.split(",").map((p) => dotCode(p.trim().replace(/>+$/, "").trim()));
}

// Some packets tag questions with a dotted path code — "<.Hist/Euro/Com>",
// "<.sci/phys>" — rather than a named category. Read it as the subject levels
// this app uses everywhere else: "Hist - Euro - Com", "Sci - Phys".
function dotCode(f: string): string {
  const m = /^\.([A-Za-z][\w&]*(?:\/[\w&]+)*)$/.exec(f);
  if (!m) return f;
  return m[1].split("/").map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(" - ");
}

// The packet parser only fills `metadata` when the tag sits on a line of its
// own. A tag at the end of the answer line ("Lusiads <.Lit/Euro>") stays in
// the answer text, leaving the question uncategorized. Move it out. Only the
// escaped form is read: a raw "<…>" at the end of an answer is HTML.
const ANSWER_TAG = /\s*&lt;([^<>]*?)&gt;\s*$/;
export function liftAnswerTag<T extends { metadata?: string }>(q: T, answer: string | undefined, setAnswer: (a: string) => void): void {
  if (!q || q.metadata || !answer) return;
  const m = ANSWER_TAG.exec(answer);
  if (!m || !m[1].trim()) return;
  q.metadata = `<${m[1].trim()}>`;
  setAnswer(answer.slice(0, m.index).replace(/\s+$/, ""));
}
export function liftPacketTags(p: PacketFile): void {
  for (const t of p.tossups || []) if (t) liftAnswerTag(t, t.answer, (a) => { t.answer = a; });
  for (const b of p.bonuses || []) {
    const ans = b?.answers;
    if (ans?.length) liftAnswerTag(b, ans[ans.length - 1], (a) => { ans[ans.length - 1] = a; });
  }
}

export type MetaRole = "category" | "tag" | "ignore";
export interface MetaField { role: MetaRole; tag?: string }
export interface MetaMap { fields: MetaField[] }

// Until an owner maps a set, its categories keep coming out exactly as they
// always have: everything after the first comma is the category. That's the
// "<writer, category>" convention, and it's what puts "JL" in the category column
// for sets written the other way round — deliberately left alone here so mapping
// a set is the only thing that ever moves its categories.
// A writer or team name with a comma in it ("Close Thy Nietzsche, Open Thy Jett
// Franzen") would otherwise land half the name in the category: when a later
// field is the only one that reads as a category, the category starts there.
const legacyCategory = (fields: string[]) => {
  if (fields.length > 2 && !categoryLikeness(fields[1])) {
    const at = fields.findIndex((f, i) => i > 1 && categoryLikeness(f));
    if (at > 0) return fields.slice(at).join(", ");
  }
  return (fields.length > 1 ? fields.slice(1).join(", ") : fields[0]) || "Other";
};

// More fields than the map names means a comma inside one of them. Join the
// surplus back into whichever field leaves the category field reading most like
// a category, the earliest such field on a tie (writers and team names lead).
function fitToMap(fields: string[], map: MetaMap): string[] {
  const n = map.fields.length, extra = fields.length - n;
  const ci = map.fields.findIndex((f) => f.role === "category");
  if (extra <= 0 || ci < 0) return fields;
  let best = fields, bestScore = -1;
  for (let k = 0; k < n; k++) {
    const merged = [...fields.slice(0, k), fields.slice(k, k + extra + 1).join(", "), ...fields.slice(k + extra + 1)];
    const sc = categoryLikeness(merged[ci] || "");
    if (sc > bestScore) { best = merged; bestScore = sc; }
  }
  return best;
}

// "Literature - British/Commonwealth Literature" says its subject twice. Only
// for these subjects: "Science - Computer Science" is not "Computer".
const TIDY_SUBJECTS = new Set(["literature", "history"]);
function tidyCategory(cat: string): string {
  const parts = cat.split(" - ");
  if (parts.length >= 2 && TIDY_SUBJECTS.has(parts[0].trim().toLowerCase())) {
    const tail = ` ${parts[0].trim()}`.toLowerCase();
    if (parts[1].toLowerCase().endsWith(tail) && parts[1].length > tail.length) parts[1] = parts[1].slice(0, -tail.length);
  }
  return parts.join(" - ");
}

export interface ResolvedMeta { main: string; full: string; tags: string[] }
export function resolveMeta(meta: string | undefined, map: MetaMap | null): ResolvedMeta {
  let fields = metaFields(meta);
  if (!fields.length) return { main: "Other", full: "Other", tags: [] };
  if (map?.fields?.length) fields = fitToMap(fields, map);
  let cat = "";
  const tags: string[] = [];
  if (map?.fields?.length) {
    fields.forEach((value, i) => {
      const r = map.fields[i];
      if (!value || !r || r.role === "ignore") return;
      if (r.role === "category") { if (!cat) cat = value; }
      else if (r.role === "tag" && r.tag) tags.push(tagKey(r.tag, value));
    });
  } else {
    cat = legacyCategory(fields);
  }
  cat = cat ? tidyCategory(cat) : "Other";
  return { main: cat.split(" - ")[0].trim(), full: cat, tags };
}

// A tag is a named dimension plus a value ("Writer: JL"). One string keeps it
// easy to filter on and to put in a URL; the dimension is everything before the
// first ": ".
export const TAG_SEP = ": ";
export const tagKey = (dim: string, value: string) => `${dim}${TAG_SEP}${value}`;
export const tagDim = (t: string) => { const i = t.indexOf(TAG_SEP); return i < 0 ? "" : t.slice(0, i); };
export const tagValue = (t: string) => { const i = t.indexOf(TAG_SEP); return i < 0 ? t : t.slice(i + TAG_SEP.length); };
function categoryMid(full: string, main: string): string {
  const parts = full.split(" - ").map((p) => p.trim());
  return parts.length >= 2 ? `${parts[0]} - ${parts[1]}` : main;
}
function levels(full: string): [string | null, string | null] {
  const parts = full.split(" - ").map((p) => p.trim());
  if (parts.length <= 1) return [null, null];
  const mid = `${parts[0]} - ${parts[1]}`;
  return [mid, parts.length >= 3 ? full : null];
}

/* ----------------------------- bad-category heuristic ----------------------------- */
// Canonical top-level quizbowl categories (and common multi-word ones), normalized
// to lowercase words. Used only to AVOID flagging legitimate categories that would
// otherwise trip the "looks like a name / too short" checks; unknown categories are
// never flagged on their own — a category must also LOOK wrong (initials, a personal
// name, or an unusually short code) to be surfaced.
const KNOWN_CATEGORIES = new Set(
  [
    "literature", "history", "science", "arts", "fine arts", "religion", "mythology",
    "philosophy", "social science", "geography", "current events", "popular culture",
    "pop culture", "trash", "general knowledge", "other", "other academic", "academic",
    "mathematics", "math", "music", "painting", "sculpture", "architecture", "film",
    "visual arts", "auditory arts", "world literature", "american literature",
    "british literature", "european literature", "long fiction", "short fiction", "poetry",
    "drama", "physics", "biology", "chemistry", "astronomy", "earth science", "geology",
    "computer science", "economics", "psychology", "sociology", "anthropology",
    "political science", "law", "linguistics", "thought", "world history", "american history",
    "european history", "ancient history", "world", "american", "european", "religion mythology philosophy",
    "rmp", "rmpss", "myth", "social studies", "sports", "entertainment", "science math",
  ].map((s) => s.replace(/[^a-z]+/g, " ").trim())
);
const normCat = (s: string) => s.toLowerCase().replace(/[^a-z]+/g, " ").trim();

export interface CategoryWarning { category: string; count: number; reason: string; examples: string[] }

// Heuristic scan for likely-mislabeled tossup categories. The classic failure is a
// packet whose "category" column actually holds author initials ("AK") or names,
// so the aggregated stats show categories like "AK" instead of "History". We flag a
// parsed main category when it looks like initials (1–3 letters, e.g. "AK", "J.B."),
// a personal name ("John Keats"), or an unusually short code — none of which are
// real subjects. Advisory only; nothing is blocked or altered.
export function scanCategoryQuality(tossups: Map<string, TUStat>): CategoryWarning[] {
  const byMain = new Map<string, { count: number; examples: string[] }>();
  for (const t of tossups.values()) {
    const m = (t.category || "").trim();
    let e = byMain.get(m);
    if (!e) { e = { count: 0, examples: [] }; byMain.set(m, e); }
    e.count++;
    if (e.examples.length < 3) { const a = stripHtml(t.answer).trim(); if (a) e.examples.push(a.length > 60 ? a.slice(0, 57) + "…" : a); }
  }
  const isInitials = (s: string) => {
    const c = s.replace(/[. \s]/g, "");
    return c.length >= 1 && c.length <= 3 && /^[A-Za-z]+$/.test(c) && c === c.toUpperCase();
  };
  const looksLikeName = (s: string) => /^[A-Z][a-z]+(?:\s+[A-Z]\.?)?\s+[A-Z][a-z']+$/.test(s.trim());

  // A personal name ("John Keats") is also a valid-looking two-word subject phrase
  // ("Vocal Music"), so we only trust the name signal when the set already carries
  // several initials-style categories — i.e. the category column clearly holds
  // people, not subjects. Otherwise we'd flag legitimate two-word categories.
  const distinctInitials = [...byMain.keys()].filter((m) => m && isInitials(m)).length;
  const nameFlagOn = distinctInitials >= 2;

  const out: CategoryWarning[] = [];
  for (const [m, e] of byMain) {
    if (!m || normCat(m) === "other") continue; // blank/"Other" is the generic fallback, not a mislabel
    if (KNOWN_CATEGORIES.has(normCat(m))) continue;
    let reason = "";
    if (isInitials(m)) reason = "looks like author initials, not a subject category";
    else if (nameFlagOn && looksLikeName(m)) reason = "looks like a person's name, not a subject category";
    else if (m.length <= 4 && /^[A-Za-z.]+$/.test(m)) reason = "unusually short — may be an abbreviation or code, not a subject";
    if (reason) out.push({ category: m, count: e.count, reason, examples: e.examples });
  }
  out.sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));
  return out.slice(0, 25);
}

/* ----------------------------- round alignment ----------------------------- */
// A packet's round comes from its FILENAME ("Round_3.json" -> 3); a game's comes
// from inside the QBJ (`_round`), falling back to its filename. When the two
// disagree, buzzes never meet questions: every tossup shows 0 heard even though
// player and team stats look perfectly fine. The usual cause is a packet whose
// name carries no number at all ("Taylor_SMTMT.json"), which falls back to round
// 0 while its games sit on round 1. A second, quieter failure is two packet
// files landing on the SAME round — combinedPackets() lets the later one
// overwrite the earlier, so a whole packet's questions silently vanish.
//
// This scan reports both so the owner can renumber packets in Settings ->
// Round alignment. Advisory only: nothing is blocked or altered.
export interface RoundWarning {
  kind: "packet-unplayed" | "games-unmatched" | "packet-duplicate";
  round: number;
  tossups: number;          // questions sitting on this packet round
  games: number;            // games played in this round
  files: number;            // packet files on this round
  suggested: number | null; // the round this packet most likely belongs on
}

type RoundScanPacket = { round: number; tossups?: unknown[]; bonuses?: unknown[] };

export function scanRoundAlignment(packets: RoundScanPacket[], games: { round: number }[]): RoundWarning[] {
  // Count only packets that actually carry questions — an empty packet round
  // says nothing about alignment.
  const pkt = new Map<number, { questions: number; files: number }>();
  for (const p of packets) {
    const n = (p.tossups || []).filter(Boolean).length + (p.bonuses || []).filter(Boolean).length;
    if (!n || (p as { borrowed?: boolean }).borrowed) continue;
    const e = pkt.get(p.round) || { questions: 0, files: 0 };
    e.questions += n; e.files += 1;
    pkt.set(p.round, e);
  }
  const gm = new Map<number, number>();
  for (const g of games) gm.set(g.round, (gm.get(g.round) || 0) + 1);
  if (!pkt.size || !gm.size) return []; // packets-only or games-only: nothing to align

  const unplayed = [...pkt.keys()].filter((r) => !gm.has(r)).sort((a, b) => a - b);
  const unmatched = [...gm.keys()].filter((r) => !pkt.has(r)).sort((a, b) => a - b);
  const dupes = [...pkt.entries()].filter(([, e]) => e.files > 1).map(([r]) => r).sort((a, b) => a - b);

  // When exactly as many packet rounds are orphaned as game rounds, a straight
  // renumbering in order is almost certainly the fix (the common case is one
  // packet stuck on round 0 while its games sit on the real round).
  const paired = unplayed.length > 0 && unplayed.length === unmatched.length;

  const out: RoundWarning[] = [];
  unplayed.forEach((r, i) => out.push({
    kind: "packet-unplayed", round: r, tossups: pkt.get(r)!.questions, games: 0,
    files: pkt.get(r)!.files, suggested: paired ? unmatched[i] : null,
  }));
  for (const r of unmatched)
    out.push({ kind: "games-unmatched", round: r, tossups: 0, games: gm.get(r)!, files: 0, suggested: null });
  for (const r of dupes)
    out.push({ kind: "packet-duplicate", round: r, tossups: pkt.get(r)!.questions, games: gm.get(r) || 0, files: pkt.get(r)!.files, suggested: null });
  return out;
}

/* ----------------------------- bonus difficulty marks ----------------------------- */
// A three-part bonus is written easy, medium and hard — in some order. When a
// packet tags one "medium, easy, easy" it has mistyped a mark, and everything
// built on those marks inherits the mistake silently: the bonus lands in a
// difficulty order nobody wrote ("mee"), its real hard part is counted as an easy
// one, and the set's easy/medium/hard conversion is averaged with a part that was
// never easy. Difficulty Order is where it shows up, because that view groups by
// exactly the string that went wrong.
//
// So the marks are checked per bonus and the broken ones reported for the owner to
// fix by hand (Settings -> Bonus difficulty marks). A set that marks NO
// difficulties anywhere is untagged rather than mis-tagged, and is left alone.
export interface BonusDiffInput {
  id: string;
  round: number;
  num: number;
  mods: string[];      // difficulty mark per part ("" when unmarked)
  answers: string[];   // answer line per part, to identify the bonus
  heard: number;
  got: number[];       // hearings that earned each part
}
export interface BonusDiffWarning {
  kind: "duplicate" | "partial" | "unknown" | "unmarked";
  id: string;
  round: number;
  num: number;
  mods: string[];
  answers: string[];
  heard: number;
  convPct: (number | null)[];
  reason: string;
  // The marks that conversion says this bonus really has — easiest part easy,
  // hardest part hard — offered as a one-click fix. Null when the bonus wasn't
  // heard often enough for that to mean anything.
  suggested: string[] | null;
}

const DIFF_WORD: Record<string, string> = { e: "easy", m: "medium", h: "hard" };
const COUNT_WORD = ["no", "one", "two", "three", "four"];
const countWord = (n: number) => COUNT_WORD[n] ?? String(n);
// Below this a bonus's part conversion is noise, and a suggestion built on it
// would be a guess wearing a number.
const SUGGEST_MIN_HEARD = 10;

// The marks conversion implies: rank the parts easiest-first and hand out one
// easy, one medium and one hard. Only for the standard three parts, and only when
// the bonus was heard enough for the ranking to be real.
function suggestMarks(heard: number, conv: (number | null)[]): string[] | null {
  if (conv.length !== 3 || heard < SUGGEST_MIN_HEARD) return null;
  if (conv.some((c) => c === null)) return null;
  const v = conv as number[];
  if (Math.max(...v) === Math.min(...v)) return null; // nothing to rank
  const rank = v.map((c, i) => ({ c, i })).sort((a, b) => b.c - a.c || a.i - b.i);
  const out = ["", "", ""];
  "emh".split("").forEach((d, k) => { out[rank[k].i] = d; });
  return out;
}

export function scanBonusDifficulty(rows: BonusDiffInput[]): BonusDiffWarning[] {
  const anyMarked = rows.some((b) => b.mods.some((m) => m));
  if (!anyMarked) return []; // the set doesn't mark difficulties at all
  // A packet that tags nothing leaves the field off entirely rather than sending
  // blanks, so a bonus's part count has to come from its answers when its marks
  // are missing outright — otherwise the one untagged bonus in a tagged set is
  // the one case that can't be seen or fixed.
  const marksOf = (b: BonusDiffInput) => (b.mods.length ? b.mods : b.answers.map(() => ""));
  // A set where most bonuses carry no marks isn't one broken bonus at a time —
  // it's a source that only sometimes tags them, and listing every one of them
  // would bury the bonuses that really are mistyped.
  const bare = rows.filter((b) => !b.mods.some((m) => m)).length;
  const reportBare = bare * 2 < rows.length;

  const out: BonusDiffWarning[] = [];
  for (const b of rows) {
    const mods = marksOf(b);
    const n = mods.length;
    if (!n) continue; // a bonus with no parts has nothing to mark
    const conv = mods.map((_, i) => (b.heard ? pct(b.got[i] || 0, b.heard) : null));
    const base = { id: b.id, round: b.round, num: b.num, mods, answers: b.answers, heard: b.heard, convPct: conv };
    const unknown = [...new Set(mods.filter((m) => m && !DIFF_WORD[m]))];
    const blank = mods.filter((m) => !m).length;
    const counts: Record<string, number> = { e: 0, m: 0, h: 0 };
    for (const m of mods) if (DIFF_WORD[m]) counts[m]++;

    if (unknown.length) {
      out.push({ ...base, kind: "unknown", suggested: suggestMarks(b.heard, conv),
        reason: `marked ${unknown.map((u) => `"${u}"`).join(", ")}, which isn't easy, medium or hard` });
      continue;
    }
    if (blank === n) {
      if (reportBare)
        out.push({ ...base, kind: "unmarked", suggested: suggestMarks(b.heard, conv),
          reason: "carries no difficulty marks, so it's left out of every easy/medium/hard breakdown" });
      continue;
    }
    if (blank) {
      out.push({ ...base, kind: "partial", suggested: suggestMarks(b.heard, conv),
        reason: `${blank} of its ${n} parts carry no difficulty mark` });
      continue;
    }
    // Every part marked: the marks should be one of each difficulty. Only the
    // standard three-part bonus is held to "one easy, one medium, one hard" —
    // a two-part bonus just needs its two marks to differ, and a longer one is
    // some format we shouldn't be second-guessing.
    if (n > 3) continue;
    const dupes = ["e", "m", "h"].filter((d) => counts[d] > 1);
    const missing = n === 3 ? ["e", "m", "h"].filter((d) => !counts[d]) : [];
    if (!dupes.length && !missing.length) continue;
    const bits = dupes.map((d) => `${countWord(counts[d])} ${DIFF_WORD[d]} parts`);
    if (missing.length) bits.push(`no ${missing.map((d) => DIFF_WORD[d]).join(" or ")} part`);
    out.push({ ...base, kind: "duplicate", suggested: suggestMarks(b.heard, conv), reason: bits.join(" and ") });
  }
  const sev = { duplicate: 0, unknown: 1, partial: 2, unmarked: 3 };
  out.sort((a, z) => sev[a.kind] - sev[z.kind] || a.round - z.round || a.num - z.num);
  // Long enough to fix a tournament by hand, short enough not to become the
  // meta file. A set with more than this is broken wholesale, not bonus by bonus.
  return out.slice(0, 300);
}

/* generic 3-level category tree (main -> subcategory -> sub-subcategory) */
type TreeNode = Record<string, unknown> & { category: string; heard: number; subs: SubNode[] };
type SubNode = Record<string, unknown> & { subcategory: string; subLabel: string; leaves?: SubNode[] };
function buildCategoryTree<A extends { main: string }>(
  subStats: Map<string, A>,
  newAcc: () => A,
  addAcc: (acc: A, s: A) => void,
  fin: (acc: A) => Record<string, unknown>
): TreeNode[] {
  type Mid = { acc: A; gen: A; genHas: boolean; leaves: Map<string, A>; label: string };
  type Node = { acc: A; gen: A; genHas: boolean; mids: Map<string, Mid> };
  const mains = new Map<string, Node>();
  for (const [full, s] of subStats) {
    const m = s.main;
    let node = mains.get(m);
    if (!node) { node = { acc: newAcc(), gen: newAcc(), genHas: false, mids: new Map() }; mains.set(m, node); }
    addAcc(node.acc, s);
    const [mid, leaf] = levels(full);
    if (mid === null) { addAcc(node.gen, s); node.genHas = true; continue; }
    let mnode = node.mids.get(mid);
    if (!mnode) { mnode = { acc: newAcc(), gen: newAcc(), genHas: false, leaves: new Map(), label: mid.split(" - ").slice(1).join(" - ") }; node.mids.set(mid, mnode); }
    addAcc(mnode.acc, s);
    if (leaf === null) { addAcc(mnode.gen, s); mnode.genHas = true; }
    else { let lacc = mnode.leaves.get(leaf); if (!lacc) { lacc = newAcc(); mnode.leaves.set(leaf, lacc); } addAcc(lacc, s); }
  }
  const out: TreeNode[] = [];
  for (const [m, node] of mains) {
    const subs: SubNode[] = [];
    for (const [mid, mnode] of node.mids) {
      const leaves: SubNode[] = [];
      for (const [leaf, lacc] of mnode.leaves)
        leaves.push({ subcategory: leaf, subLabel: leaf.split(" - ").slice(-1)[0], ...fin(lacc) });
      if (mnode.genHas && leaves.length) leaves.push({ subcategory: mid, subLabel: "(general)", ...fin(mnode.gen) });
      leaves.sort((a, b) => a.subLabel.toLowerCase().localeCompare(b.subLabel.toLowerCase()));
      subs.push({ subcategory: mid, subLabel: mnode.label, ...fin(mnode.acc), leaves });
    }
    if (node.genHas) subs.push({ subcategory: m, subLabel: "(general)", ...fin(node.gen), leaves: [] });
    subs.sort((a, b) => a.subLabel.toLowerCase().localeCompare(b.subLabel.toLowerCase()));
    out.push({ category: m, ...fin(node.acc), subs } as TreeNode);
  }
  out.sort((a, b) => b.heard - a.heard);
  return out;
}

// Build a single synthetic top-level node for a virtual (merged) category by
// aggregating every subcategory that matches one of its members. Each member
// becomes a sub-row (its own aggregate); the main row aggregates the union of all
// members (each matched subcategory counted once, even if two members overlap).
// Returns null when no member matches any data in this tree.
function buildVirtualNode<A>(
  name: string,
  members: string[],
  subStats: Map<string, A>,
  newAcc: () => A,
  addAcc: (acc: A, s: A) => void,
  fin: (acc: A) => Record<string, unknown>
): TreeNode | null {
  const mainAcc = newAcc();
  const seen = new Set<string>();
  const subs: SubNode[] = [];
  // First member to match a subcategory claims it. Members overlap constantly —
  // an explicit "Biology" and the category's own name both reach a bonus filed
  // under "Science - Biology" — and without this the same questions appear under
  // two rows of one merged category, which reads as the merge having half worked.
  for (const m of members) {
    // Everything this member claims, kept per subcategory. A member that names
    // one raw category ("Biology") stays one sub-row under its own name; a
    // member that swallows a whole branch ("History", matching "History -
    // American/European/…") becomes one sub-row per branch it matched —
    // otherwise the merged category collapses to a single row that repeats its
    // own name, and there is nothing to expand (which is exactly how merged
    // History and Literature looked wherever one member covered everything).
    const matched = new Map<string, A>();
    for (const [fs, s] of subStats) {
      if (seen.has(fs) || !vmatchSub(fs, m)) continue;
      seen.add(fs);
      let acc = matched.get(fs); if (!acc) { acc = newAcc(); matched.set(fs, acc); }
      addAcc(acc, s);
      addAcc(mainAcc, s);
    }
    if (!matched.size) continue;
    if (matched.size === 1) {
      subs.push({ subcategory: m, subLabel: m.split(" - ").slice(-1)[0].trim(), ...fin([...matched.values()][0]), leaves: [] });
    } else {
      for (const [fs, acc] of matched)
        subs.push({ subcategory: fs, subLabel: fs.split(" - ").slice(-1)[0].trim(), ...fin(acc), leaves: [] });
    }
  }
  if (!subs.length) return null;
  subs.sort((a, b) => a.subLabel.toLowerCase().localeCompare(b.subLabel.toLowerCase()));
  const main = fin(mainAcc);
  return { category: name, ...main, heard: Number(main.heard) || 0, subs, virtual: true } as TreeNode;
}

// Points a bonus part scored. Anything that isn't a finite number — most often
// the literal "NA" for a part the scorer left unrecorded — is worth nothing,
// which keeps the arithmetic arithmetic. Such a part reads as unconverted,
// because nothing here can claim otherwise.
const numPts = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/* ----------------------------- bonus difficulty order ----------------------------- */
// Conversion grouped by the ORDER a bonus presents its difficulties in — "hem"
// for hard-easy-medium against "meh" for medium-easy-hard — so a format can be
// asked whether its hard part actually played hard where it sat. Comparing a
// difficulty across orders is the point, so every row reports the same
// per-difficulty and per-position figures.
//
// One bonus feeds exactly one order group, and every bonus in a group has the
// same number of parts, which is what lets position `i` mean the same thing
// down a column. An unmarked part is "?" rather than being dropped or guessed
// at: it keeps the row's length honest and keeps those bonuses countable.
export interface BonusOrderInput {
  category: string;      // main category
  subcategory: string;   // full path
  mods: string[];        // difficulty modifier per part ("" when unmarked)
  heard: number;         // hearings of this bonus
  got: number[];         // hearings that earned each part
  points: number;        // total points earned across those hearings
}
const ORDER_NAME: Record<string, string> = { e: "Easy", m: "Medium", h: "Hard" };
const orderLabel = (order: string) =>
  [...order].map((c) => ORDER_NAME[c] || (c === "?" ? "Unmarked" : c.toUpperCase())).join(" · ");

type OrdAcc = {
  bonuses: number; heard: number; pts: number;
  part: [number, number][];              // per position: [earned, offered]
  diff: Map<string, [number, number]>;   // per difficulty letter: [earned, offered]
};
const ordNew = (): OrdAcc => ({ bonuses: 0, heard: 0, pts: 0, part: [], diff: new Map() });
function ordAdd(a: OrdAcc, b: BonusOrderInput) {
  a.bonuses++; a.heard += b.heard; a.pts += b.points;
  for (let i = 0; i < b.mods.length; i++) {
    const got = b.got[i] || 0;
    const slot = a.part[i] || (a.part[i] = [0, 0]);
    slot[0] += got; slot[1] += b.heard;
    const d = b.mods[i] || "?";
    const ds = a.diff.get(d) || [0, 0];
    ds[0] += got; ds[1] += b.heard;
    a.diff.set(d, ds);
  }
}
const ordFin = (a: OrdAcc, order: string) => ({
  bonuses: a.bonuses, heard: a.heard,
  ppb: a.heard ? Math.round((100 * a.pts) / a.heard) / 100 : 0,
  // null rather than 0 where a difficulty isn't in this order at all — "not
  // applicable" and "nobody got them" must not read the same.
  easyPct: a.diff.has("e") ? pct(a.diff.get("e")![0], a.diff.get("e")![1]) : null,
  medPct: a.diff.has("m") ? pct(a.diff.get("m")![0], a.diff.get("m")![1]) : null,
  hardPct: a.diff.has("h") ? pct(a.diff.get("h")![0], a.diff.get("h")![1]) : null,
  // Parts the packet never marked. Absent from older builds of this file, which
  // the client reads as "there were none".
  unmarkedPct: a.diff.has("?") ? pct(a.diff.get("?")![0], a.diff.get("?")![1]) : null,
  parts: [...order].map((c, i) => ({
    idx: i, difficulty: c === "?" ? "" : c, difficultyName: diffLabel(c === "?" ? "" : c),
    convPct: a.part[i] ? pct(a.part[i][0], a.part[i][1]) : null,
  })),
});

// The whole view: one row per order, each broken down by category and then by
// subcategory, so "did hard parts play harder here" can be asked of a subject
// as well as of the set.
export function bonusOrderFile(rows: BonusOrderInput[]): Record<string, unknown>[] {
  type Group = { acc: OrdAcc; cats: Map<string, { acc: OrdAcc; subs: Map<string, OrdAcc> }> };
  const groups = new Map<string, Group>();
  for (const b of rows) {
    if (!b.mods.length) continue; // a bonus with no parts has no order
    const order = b.mods.map((m) => m || "?").join("");
    let g = groups.get(order);
    if (!g) { g = { acc: ordNew(), cats: new Map() }; groups.set(order, g); }
    ordAdd(g.acc, b);
    let c = g.cats.get(b.category);
    if (!c) { c = { acc: ordNew(), subs: new Map() }; g.cats.set(b.category, c); }
    ordAdd(c.acc, b);
    let sub = c.subs.get(b.subcategory);
    if (!sub) { sub = ordNew(); c.subs.set(b.subcategory, sub); }
    ordAdd(sub, b);
  }
  const byHeard = <T extends { heard: number }>(a: T, z: T) => z.heard - a.heard;
  return [...groups.entries()]
    .map(([order, g]) => ({
      order, label: orderLabel(order),
      ...ordFin(g.acc, order),
      categories: [...g.cats.entries()]
        .map(([category, c]) => ({
          category,
          ...ordFin(c.acc, order),
          subs: [...c.subs.entries()]
            .map(([subcategory, sub]) => ({
              subcategory, subLabel: subcategory.split(" - ").slice(-1)[0].trim(),
              ...ordFin(sub, order),
            }))
            .sort(byHeard),
        }))
        .sort(byHeard),
    }))
    .sort(byHeard);
}

/* ----------------------------- bonus category helpers ----------------------------- */
const DIFF_NAME: Record<string, string> = { e: "Easy", m: "Medium", h: "Hard" };
// The difficulty a source marked a bonus part with, or "" when it marked none.
// Plenty of packets carry no [10e]/[10m]/[10h] at all, and calling those parts
// medium invents a fact: it puts real conversion behind a Medium label and
// reports a hard part as an easy one. Unmarked parts stay unmarked, and simply
// don't contribute to the easy/medium/hard breakdowns.
const diffAt = (mods: string[], i: number) => mods[i] || "";
const diffLabel = (d: string) => DIFF_NAME[d] || (d ? d.toUpperCase() : "Unmarked");
// null, not 0, when nothing of this difficulty was heard — "—" reads as "no
// data", where "0.0%" reads as "nobody converted them".
const diffPct = (parts: Map<string, [number, number]>, d: string) => { const [g, t] = parts.get(d) || [0, 0]; return t ? pct(g, t) : null; };
const bnFin = (a: CatBnAcc) => ({ heard: a.heard, ppb: a.heard ? Math.round((100 * a.pts) / a.heard) / 100 : 0, easyPct: diffPct(a.parts, "e"), medPct: diffPct(a.parts, "m"), hardPct: diffPct(a.parts, "h") });
const bnAdd = (a: CatBnAcc, s: CatBnAcc) => { a.main = a.main || s.main; a.heard += s.heard; a.pts += s.pts; for (const [d, gt] of s.parts) { const slot = a.parts.get(d) || [0, 0]; slot[0] += gt[0]; slot[1] += gt[1]; a.parts.set(d, slot); } };
const bnNew = (): CatBnAcc => ({ main: "", heard: 0, pts: 0, parts: new Map() });
// Every category summed. Built from the subcategory stats before merged
// categories are carved out, so each question counts exactly once.
const sumAll = <A>(subs: Map<string, A>, mk: () => A, add: (a: A, s: A) => void): A => { const a = mk(); for (const s of subs.values()) add(a, s); return a; };

/* ----------------------------- accumulators ----------------------------- */
interface TUStat { round: number; num: number; questionHtml: string; answer: string; category: string; subcategory: string; categoryMid: string; tags: string[]; words: string[]; wordCount: number; powerIndex: number | null; }
interface BNStat { round: number; num: number; leadin: string; parts: string[]; answers: string[]; difficultyModifiers: string[]; category: string; subcategory: string; tags: string[]; stats?: { heard: number; got: number[]; points: number }; }
type Buzz = { player: string | null; team: string | null; value: number; wordIndex: number | null; opponent?: string | null; origPlayer?: string | null; origWordIndex?: number | null; origTeam?: string | null; firstInRoom?: boolean; editionId?: string | null; };
// `unread` is the BPA numerator: the fraction of each question left unread,
// summed over reliably-placed correct buzzes. `tuh` is its denominator, filled
// in per team from what was actually read (players inherit their team's).
type CatAcc = { powers: number; gets: number; incorrect: number; points: number; posSum: number; posN: number; earliest: number | null; unread: number; tuh: number };
const newCatAcc = (): CatAcc => ({ powers: 0, gets: 0, incorrect: 0, points: 0, posSum: 0, posN: 0, earliest: null, unread: 0, tuh: 0 });
type CatTuAcc = { main: string; heard: number; powers: number; gets: number; buzzSum: number; buzzN: number; firstConv: number; secondConv: number; incorrectBefore: number };
type CatBnAcc = { main: string; heard: number; pts: number; parts: Map<string, [number, number]> };
type TuCat = CatAcc & { main: string };
type BnCat = { heard: number; pts: number; main: string; parts: Map<string, [number, number]> };

/* ----------------------------- main ----------------------------- */
// An individual shootout: several players in a room, each answering for
// themselves, with no team behind them. Scorekeeping software only knows two
// sides, so a source files such a room as two made-up "teams" of several
// players each — or as one team per player, when the scorer already thought of
// it that way. Either way, the team is a fiction; the player is the unit.
//
// Rather than teach every stat below a second notion of "who scored", each
// player becomes a team of one, named after themself. Rosters, standings,
// opponents, bonus control, corrections and renames then all work unchanged:
// the room's "teams" are its players, and a game with six of them is simply a
// six-team game (which the result logic handles — see the place/W-L block).
//
// Tossups heard carry over from whatever the source recorded against the
// player; bonus points are re-summed from the parts, since the source's
// per-team bonus total belongs to a team that no longer exists.
export const stripParens = (name: string) => {
  let s = name, prev;
  do { prev = s; s = s.replace(/\s*\([^()]*\)/g, ""); } while (s !== prev);
  return s.replace(/\s+/g, " ").trim() || name;
};

// The same buzz listed more than once on one tossup — same player and team,
// same word, same points — is a copy, not a second buzz: nobody buzzes twice at
// one word. Some imported game files carry every buzz several times over
// (2024 ACF Winter: 83 games, each buzz x4), which multiplied gets and points.
export function dedupeBuzzes(g: GameFile): GameFile {
  let changed = false;
  const mqs = (g.match_questions || []).map((mq) => {
    const seen = new Set<string>();
    const buzzes = (mq.buzzes || []).filter((bz) => {
      const k = JSON.stringify([bz.team?.name ?? null, bz.player?.name ?? null, bz.buzz_position?.word_index ?? null, bz.result?.value ?? null]);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    if (buzzes.length === (mq.buzzes || []).length) return mq;
    changed = true;
    return { ...mq, buzzes };
  });
  return changed ? { ...g, match_questions: mqs } : g;
}

export function individualize(g: GameFile): GameFile {
  const teams = new Map<string, { tuh: number | undefined; bonus: number }>();
  const of = (name: string) => {
    let t = teams.get(name);
    if (!t) { t = { tuh: undefined, bonus: 0 }; teams.set(name, t); }
    return t;
  };
  for (const mt of g.match_teams || []) {
    for (const p of mt.team?.players || []) if (p?.name) of(stripParens(p.name));
    for (const mp of mt.match_players || []) {
      const n = mp.player?.name && stripParens(mp.player.name);
      if (!n) continue;
      const t = of(n);
      if (mp.tossups_heard != null) t.tuh = (t.tuh ?? 0) + (mp.tossups_heard || 0);
    }
  }
  const match_questions = (g.match_questions || []).map((mq) => {
    let controller: string | null = null;
    const buzzes = (mq.buzzes || []).map((bz) => {
      const n = bz.player?.name && stripParens(bz.player.name);
      if (!n) return bz;
      of(n);
      if ((bz.result?.value ?? 0) > 0) controller = n;
      return { ...bz, team: { name: n } };
    });
    if (controller && mq.bonus)
      of(controller).bonus += (mq.bonus.parts || []).reduce((a, p) => a + numPts(p.controlled_points), 0);
    return { ...mq, buzzes };
  });
  const match_teams = [...teams].map(([name, t]) => ({
    team: { name, players: [{ name }] },
    match_players: [{ player: { name }, ...(t.tuh !== undefined ? { tossups_heard: t.tuh } : {}) }],
    bonus_points: t.bonus,
  }));
  return { ...g, match_teams, match_questions };
}

export function aggregate(
  packets: PacketFile[],
  games: GameFile[],
  cfg: AggregateConfig,
  corrections: Correction[] = [],
  virtualCats: VirtualCategory[] = [],
  renames: Rename[] = [],
  bonusCorrections: BonusCorrection[] = [],
  // Each mirror's own packets, keyed by edition id. A buzz's word index is
  // relative to the wording that player actually heard, so when the combined
  // view scores buzzes from several mirrors against one canonical text (which
  // may have been reworded between mirrors), every buzz's position geometry —
  // question length and power mark — comes from its own edition here instead.
  editionPackets?: Map<string, PacketFile[]>
): Record<string, unknown> {
  const scoring = cfg.scoring;
  const hasPower = scoring.hasPower;
  games = games.map(dedupeBuzzes);
  if (cfg.individual) games = games.map(individualize);
  const tierOf = (v: number) => classify(v, scoring);
  const isPower = (v: number) => tierOf(v) === "power";
  const isGet = (v: number) => tierOf(v) === "get";
  const isCorrect = (v: number) => v > 0; // power or get
  // A get recorded at or before the last power word: the position can't be right
  // (it would have scored a power), so it's treated as "somewhere after power".
  const imprecise = (v: number, widx: number | null, pIdx: number | null) =>
    hasPower && isGet(v) && pIdx !== null && widx !== null && widx <= pIdx;
  // The "neg"/incorrect stat counts penalized wrong buzzes. A 0-point buzz is NOT
  // a neg — it carries no penalty — so in a neg format it must not inflate neg
  // counts (a wrong buzz there is negative). In a no-neg format a wrong buzz
  // scores 0, so those 0s ARE the incorrect buzzes we want to count.
  const countsNeg = (v: number) => (scoring.hasNeg ? v < 0 : v <= 0);

  const corrMap = new Map<string, Correction>();
  for (const c of corrections) corrMap.set(corrKeyOf(c.round, c.num, c.team, c.fromPlayer, c.fromWordIndex), c);
  const bnCorrMap = new Map<string, BonusCorrection>();
  for (const c of bonusCorrections)
    bnCorrMap.set(bnCorrKeyOf(c.round, c.num, c.team, c.fromPartPts || [], c.fromBbPts || []), c);

  // Team renames, applied before anything else reads a team name: rosters,
  // standings and the scope of a player rename all key off the name a team ends
  // up with, so they must all see the same one.
  // In an individual shootout a player IS their team, so a player rename must
  // move the team of one along with them — the same name, in both places.
  const teamRenameAt = new Map<string, string>();
  for (const r of renames) {
    if (!r?.from || !r?.to) continue;
    if (renameKind(r) === "team" || cfg.individual) teamRenameAt.set(r.from, r.to);
  }
  const teamNamed = teamRenameAt.size ? (name: string) => teamRenameAt.get(name) ?? name : (name: string) => name;

  // Player renames. A team-scoped rename wins over a global one, and its scope is
  // stated in the team's CURRENT name (a team rename retargets the scopes along
  // with it). Applied in a single pass (never chained), so a rename whose target
  // is another rename's source can't cascade.
  const renameAt = new Map<string, string>();
  for (const r of renames) {
    if (renameKind(r) !== "player" || !r?.from || !r?.to) continue;
    // A "team" scope in a shootout names the player themself — the rename is
    // set-wide either way, so store it that way and it also matches the
    // renamed team of one.
    renameAt.set(`${cfg.individual ? "" : r.team ?? ""}${SEP}${r.from}`, r.to);
  }
  // Parenthetical tags on a player's name — "(DII)", "(UG)", "(Fr.)" — are
  // dropped, so a tagged and untagged spelling are one player. A rename may
  // name either spelling.
  const renamed = (name: string, team: string | null) => {
    const bare = stripParens(name);
    const hit = renameAt.size
      ? renameAt.get(`${team ?? ""}${SEP}${name}`) ?? renameAt.get(`${team ?? ""}${SEP}${bare}`) ??
        renameAt.get(`${SEP}${name}`) ?? renameAt.get(`${SEP}${bare}`)
      : undefined;
    return hit ?? bare;
  };

  const tossups = new Map<string, TUStat>();
  const bonuses = new Map<string, BNStat>();
  let bonusTagCount = 0;
  let bonusDiffWarnings: BonusDiffWarning[] = [];
  // A set nobody has mapped yet, whose metadata carries more than one field, is
  // being categorized on a guess about field order — the guess that files a set
  // under its writers' initials. Worth telling the owner about.
  let ambiguousMeta = false;
  const noteAmbiguous = (meta?: string) => { if (!cfg.metaMap && metaFields(meta).length > 1) ambiguousMeta = true; };
  for (const p of packets) {
    const r = p.round;
    (p.tossups || []).forEach((t, i) => {
      const num = i + 1;
      noteAmbiguous(t.metadata);
      const rm = withParent(withCategory(resolveMeta(t.metadata, cfg.metaMap ?? null), cfg.tagEdits?.tossups?.[`${r}-${num}`]), cfg.catParents);
      const tok = tokenize(t.question);
      tossups.set(`${r}-${num}`, {
        round: r, num, questionHtml: t.question, answer: t.answer,
        category: rm.main, subcategory: rm.full, categoryMid: categoryMid(rm.full, rm.main),
        tags: applyTagEdits(rm.tags, cfg.tagEdits?.tossups?.[`${r}-${num}`]),
        words: tok.words, wordCount: tok.words.length, powerIndex: tok.powerIndex,
      });
    });
    if (cfg.hasBonuses)
      (p.bonuses || []).forEach((b, i) => {
        const num = i + 1;
        noteAmbiguous(b.metadata);
        const rmb = withParent(withCategory(resolveMeta(b.metadata, cfg.metaMap ?? null), cfg.tagEdits?.bonuses?.[`${r}-${num}`]), cfg.catParents);
        bonuses.set(`${r}-${num}`, {
          round: r, num, leadin: b.leadin || "", parts: b.parts || [], answers: b.answers || [],
          difficultyModifiers: applyDiffFix(b.difficultyModifiers || [], b.answers || [], cfg.bonusDiffs?.[`${r}-${num}`]?.mods),
          category: rmb.main, subcategory: rmb.full,
          tags: applyTagEdits(rmb.tags, cfg.tagEdits?.bonuses?.[`${r}-${num}`]),
          stats: b.stats,
        });
      });
  }

  const tuBuzzes = new Map<string, Buzz[]>();
  const tuHeard = new Map<string, number>();
  const bnResults = new Map<string, { team: string | null; partPts: number[]; bbPts: number[]; total: number; origPartPts?: number[]; origBbPts?: number[]; origTeam?: string; editionId?: string }[]>();

  type PL = { name: string; team: string; games: Set<string>; tuh: number; powers: number; gets: number; incorrect: number; pts: number; unread: number };
  const pl = new Map<string, PL>();
  // Hand-corrected tossups heard, per game: player -> tuh for one team's lineup.
  const fixesFor = (g: GameFile, round: number, team: string): Map<string, number> => {
    const m = new Map<string, number>();
    for (const f of cfg.tuhFixes || [])
      if (f.round === round && f.team === team && (!f.editionId || !g.editionId || f.editionId === g.editionId)) m.set(f.player, f.tuh);
    return m;
  };
  // Players a correction took out of at least one game.
  const zeroed = new Set<string>();
  type TM = { games: number; wins: number; losses: number; ties: number; tuPts: number; bonusPts: number; bonusesHeard: number; powers: number; gets: number; incorrect: number; tuh: number; fullTuh: number; unread: number };
  const tm = new Map<string, TM>();
  const rosters = new Map<string, Set<string>>();
  const plCat = new Map<string, Map<string, CatAcc>>();      // player -> categoryMid -> acc
  const plFullCat = new Map<string, Map<string, CatAcc>>();  // player -> full sub -> acc
  const plBuzzes = new Map<string, { round: number; num: number; value: number; widx: number | null; rebound: boolean }[]>();
  const tmBonusCat = new Map<string, Map<string, BnCat>>();
  const tmTuCat = new Map<string, Map<string, TuCat>>();
  // Tossups a team HEARD, by category — kept separately from the buzz
  // accumulators above, which only ever see categories the team buzzed in. Mid
  // and full-path keys are held apart because a subcategory can be spelled the
  // same as the mid-level category it sits under.
  const tmCatHeardMid = new Map<string, Map<string, number>>();
  const tmCatHeardSub = new Map<string, Map<string, number>>();
  const bumpHeard = (m: Map<string, Map<string, number>>, team: string, cat: string) => {
    let inner = m.get(team); if (!inner) { inner = new Map(); m.set(team, inner); }
    inner.set(cat, (inner.get(cat) || 0) + 1);
  };
  // The same team category tallies again, split by round and left unfinished, so
  // a team page can re-total its categories over just the rounds a reader picks
  // ("did our lineup swap after round 6 help fine arts?").
  type TmRound = { games: number; fullTuh: number; unread: number; tu: Map<string, TuCat>; bn: Map<string, BnCat>; heard: Map<string, number> };
  const tmRound = new Map<string, Map<number, TmRound>>();
  const tmRoundOf = (team: string, round: number): TmRound => {
    let inner = tmRound.get(team); if (!inner) { inner = new Map(); tmRound.set(team, inner); }
    let v = inner.get(round);
    if (!v) { v = { games: 0, fullTuh: 0, unread: 0, tu: new Map(), bn: new Map(), heard: new Map() }; inner.set(round, v); }
    return v;
  };

  const plKey = (n: string, t: string | null) => `${n}${SEP}${t}`;
  // Players known only from tossups-heard corrections: credited with exactly the
  // games those name, never with the rest of the team's games.
  const fixOnly = new Set<string>();
  const plOf = (name: string, team: string, fromFix = false): PL => {
    const k = plKey(name, team);
    let v = pl.get(k);
    if (!v) { v = { name, team, games: new Set(), tuh: 0, powers: 0, gets: 0, incorrect: 0, pts: 0, unread: 0 }; pl.set(k, v); if (fromFix) fixOnly.add(k); }
    if (!fromFix) fixOnly.delete(k);
    return v;
  };
  // Who a team listed in each game, with each player's recorded tossups heard.
  // `complete` = the file lists a player who never buzzed, so it lists the whole
  // lineup and anyone missing from it sat that game out.
  // heardSub/heardMid: what this game read, by category, so a player's category
  // TUH can follow the games they were actually in.
  // buzzed: per player, the tossups they buzzed on (a key per tossup) — they heard those for certain.
  type Lineup = { gameTuh: number; complete: boolean; listed: Map<string, number>; fixed: Map<string, number>; heardSub: Map<string, number>; heardMid: Map<string, number>; buzzed: Map<string, Map<string, { sub: string; mid: string }>> };
  const tmLineups = new Map<string, Lineup[]>();
  const tmOf = (k: string): TM => { let v = tm.get(k); if (!v) { v = { games: 0, wins: 0, losses: 0, ties: 0, tuPts: 0, bonusPts: 0, bonusesHeard: 0, powers: 0, gets: 0, incorrect: 0, tuh: 0, fullTuh: 0, unread: 0 }; tm.set(k, v); } return v; };
  const nestCat = <V>(m: Map<string, Map<string, V>>, k: string, sub: string, make: () => V): V => {
    let inner = m.get(k); if (!inner) { inner = new Map(); m.set(k, inner); }
    let v = inner.get(sub); if (!v) { v = make(); inner.set(sub, v); } return v;
  };
  const addCat = (c: CatAcc, value: number, widx: number | null, prec: boolean, unread = 0) => {
    if (isPower(value)) c.powers++; else if (isGet(value)) c.gets++; else if (countsNeg(value)) c.incorrect++;
    c.points += value;
    if (prec && widx !== null) { c.posSum += widx; c.posN++; c.earliest = c.earliest === null ? widx : Math.min(c.earliest, widx); c.unread += unread; }
  };

  // BPA (buzz point area-under-the-curve, Ryan Rosenberg): the share of each
  // question a player left unread by buzzing early, summed over the tossups they
  // converted and spread across every tossup they heard —
  //
  //     BPA = 100 × Σ(1 − buzzPosition / questionLength) / tossupsHeard
  //
  // It separates players whose PPG or power count match but who buzz at
  // different points. Only correct buzzes count (a neg leaves the question
  // unread too, but that isn't an achievement), and only ones whose position can
  // be trusted — the same reliability test the buzz ranks use — because a buzz
  // recorded at the wrong word would be scored as if it were fast.
  // See https://www.qbwiki.com/wiki/BPA.
  const unreadOf = (widx: number | null, wordCount: number) =>
    widx === null || wordCount <= 0 ? 0 : Math.max(0, 1 - widx / wordCount);
  // Per-edition question geometry (see `editionPackets`): edition id → "round-num"
  // → length and power mark of THAT mirror's wording.
  type Geom = { wordCount: number; powerIndex: number | null };
  const edGeom = new Map<string, Map<string, Geom>>();
  for (const [edId, pks] of editionPackets ?? []) {
    const m = new Map<string, Geom>();
    for (const p of pks) (p.tossups || []).forEach((t, i) => {
      if (!t) return;
      const tok = tokenize(t.question);
      m.set(`${p.round}-${i + 1}`, { wordCount: tok.words.length, powerIndex: tok.powerIndex });
    });
    edGeom.set(edId, m);
  }
  // The geometry a buzz in game `g` on tossup `key` should be scored against:
  // its own mirror's wording when known, else the packet this aggregation shows.
  const geomOf = (g: GameFile, key: string, tq: Geom): Geom =>
    (g.editionId && edGeom.get(g.editionId)?.get(key)) || tq;
  const bpaOf = (unread: number, tuh: number) => (tuh > 0 ? round1((100 * unread) / tuh) : null);

  // Games always carry their edition (phase membership is decided per edition),
  // but only annotate buzzes when this aggregation actually spans more than one
  // mirror — on a single-edition set, or a per-edition run, the tag would be the
  // same on every buzz and would just bloat the output.
  const multiEdition = new Set(games.map((g) => g.editionId).filter(Boolean)).size > 1;

  // One row per game, kept so the standard reports can show a scoreboard and a
  // game-by-game line for each team and player. Everything here is already being
  // counted for the season totals below; it was simply thrown away at the end of
  // each iteration, and nothing downstream could reconstruct it (a tossup nobody
  // buzzed leaves no trace, and bonus hearings record no opponent).
  type GTeam = { name: string; tuPts: number; bonusPts: number; bonusesHeard: number; powers: number; gets: number; incorrect: number; place?: number; result?: "W" | "L" | "T" };
  type GPlayer = { name: string; team: string; tuh: number; powers: number; gets: number; incorrect: number; pts: number };
  type GTeamRow = GTeam & { score: number };
  const gameRecs: { round: number; editionId?: string; tuh: number; teams: GTeam[]; players: GPlayer[]; lineups: Map<string, Lineup>; replay: ReplayTossup[]; teamOrder: string[]; thrown: ThrownOut[] }[] = [];

  // Klaxon: each QBJ buzz paired with the Klaxon cycle that produced it.
  const klaxonRaces: KlaxonRaceRec[] = [];
  let klaxonGames = 0;

  for (const g of games) {
    const r = g.round;
    const kx = g.klaxon;
    if (kx) klaxonGames++;
    // Carried onto each buzz and bonus hearing so the detail views can name the
    // mirror it was played in.
    const edId = multiEdition ? g.editionId : undefined;
    // Deduped, because a rename can fold two spellings of one team together —
    // including, in a badly aimed rename, both sides of this very game. One name
    // then means one team here, and the head-to-head result below is skipped
    // rather than credited to a team that played itself.
    const teamNames = [...new Set(((g.match_teams || []).map((t) => t.team?.name).filter(Boolean) as string[]).map(teamNamed))];
    const gameId = `${r}:` + [...teamNames].sort().join("|");
    const kxTeam = (t: string | null) => {
      if (!t) return null;
      const mt = (g.match_teams || []).find((x) => normName(x.team?.name) === normName(t));
      return mt?.team?.name ? teamNamed(mt.team.name) : teamNamed(t);
    };
    // A buzz credited to a team that isn't in the game — a hand-edited file
    // whose buzzes say "Auburn D (UG)" while its lineup says "Auburn D" — belongs
    // to the game's team with that player on it, else the one its name extends.
    // Taken at its word it became a third team that heard nothing, so its
    // players scored with 0 TUH and the real team scored 0.
    const buzzTeam = (orig: string, player: string | null): string => {
      const named = teamNamed(orig);
      if (!teamNames.length || teamNames.includes(named)) return named;
      const p = normName(player), o = normName(orig);
      const mts = (g.match_teams || []).filter((mt) => mt.team?.name);
      const has = mts.filter((mt) => p && [...(mt.match_players || []).map((m) => m.player?.name), ...(mt.team?.players || []).map((x) => x?.name)]
        .some((n) => n && normName(n) === p));
      const pick = has.length === 1 ? has : mts.filter((mt) => { const n = normName(mt.team!.name); return !!n && !!o && (o.startsWith(n) || n.startsWith(o)); });
      return pick.length === 1 ? teamNamed(pick[0].team!.name!) : named;
    };
    let mqIndex = 0;
    // Tossups read in this game (used to credit every teammate with a full game's
    // worth of TUH — see the players section — since sources often list only the
    // players who buzzed, not who actually played).
    const gameTuh = (g.match_questions || []).length;
    const gamePts = new Map<string, number>();
    const addGamePts = (t: string, v: number) => gamePts.set(t, (gamePts.get(t) || 0) + v);
    const gTeams = new Map<string, GTeam>();
    const gPlayers = new Map<string, GPlayer>();
    const zeroedInGame = new Set<string>();
    const gLineups = new Map<string, Lineup>();
    const gReplay: ReplayTossup[] = [];
    const gtOf = (t: string): GTeam => {
      let v = gTeams.get(t);
      if (!v) { v = { name: t, tuPts: 0, bonusPts: 0, bonusesHeard: 0, powers: 0, gets: 0, incorrect: 0 }; gTeams.set(t, v); }
      return v;
    };
    const gpOf = (p: string, t: string): GPlayer => {
      const k = plKey(p, t);
      let v = gPlayers.get(k);
      if (!v) { v = { name: p, team: t, tuh: 0, powers: 0, gets: 0, incorrect: 0, pts: 0 }; gPlayers.set(k, v); }
      return v;
    };

    for (const mt of g.match_teams || []) {
      const tname = mt.team?.name ? teamNamed(mt.team.name) : null;
      if (!tname) continue;
      const t = tmOf(tname);
      t.games += 1;
      t.fullTuh += gameTuh;
      { const rr = tmRoundOf(tname, r); rr.games += 1; rr.fullTuh += gameTuh; }
      t.bonusPts += mt.bonus_points || 0;
      addGamePts(tname, mt.bonus_points || 0);
      gtOf(tname).bonusPts += mt.bonus_points || 0;
      let rs = rosters.get(tname);
      if (!rs) { rs = new Set(); rosters.set(tname, rs); }
      for (const p of mt.team?.players || []) if (p?.name) rs.add(renamed(p.name, tname));
      const lineup: Lineup = { gameTuh, complete: false, listed: new Map(), fixed: new Map(), heardSub: new Map(), heardMid: new Map(), buzzed: new Map() };
      const fixes = fixesFor(g, r, tname);
      if (!tmLineups.has(tname)) tmLineups.set(tname, []);
      tmLineups.get(tname)!.push(lineup);
      gLineups.set(tname, lineup);
      for (const mp of mt.match_players || []) {
        const pname = mp.player?.name ? renamed(mp.player.name, tname) : undefined;
        if (!pname) continue;
        const pk = plKey(pname, tname);
        const heard = fixes.has(pname) ? fixes.get(pname)! : mp.tossups_heard || 0;
        lineup.listed.set(pk, (lineup.listed.get(pk) || 0) + heard);
        if (Array.isArray(mp.answer_counts) && !mp.answer_counts.some((a) => (a?.number || 0) > 0)) lineup.complete = true;
        rs.add(pname);
        const pv = plOf(pname, tname);
        if (!(fixes.get(pname) === 0)) pv.games.add(gameId);
        pv.tuh += heard;
        t.tuh += heard;
        if (fixes.get(pname) !== 0) gpOf(pname, tname).tuh += heard;
      }
      // Corrections name players the file may have left off entirely.
      for (const [pname, heard] of fixes) {
        const pk = plKey(pname, tname);
        lineup.fixed.set(pk, Math.min(heard, gameTuh));
        if (heard === 0) { zeroed.add(pk); zeroedInGame.add(pk); continue; }
        if (lineup.listed.has(pk)) continue;
        rs.add(pname);
        const pv = plOf(pname, tname, true);
        pv.games.add(gameId);
        pv.tuh += heard;
        t.tuh += heard;
        gpOf(pname, tname).tuh += heard;
      }
    }

    for (const mq of g.match_questions || []) {
      mqIndex++;
      const kq = kx?.questions?.[String(mq.question_number ?? mqIndex)];
      const tnum = mq.tossup_question?.question_number;
      // The packet this tossup sits in: the game's round, unless it was moved.
      const tr = mq.tossup_question?.round ?? r;
      const key = tnum != null ? `${tr}-${tnum}` : null;
      const tq = key ? tossups.get(key) : undefined;
      if (tq) {
        tuHeard.set(key!, (tuHeard.get(key!) || 0) + 1);
        // Everyone in the room heard it, whoever buzzed — this is the "tossups
        // heard" a category BPA is spread over.
        for (const t of teamNames) {
          bumpHeard(tmCatHeardMid, t, tq.categoryMid); bumpHeard(tmCatHeardSub, t, tq.subcategory);
          const L = gLineups.get(t);
          if (L) { L.heardSub.set(tq.subcategory, (L.heardSub.get(tq.subcategory) || 0) + 1); L.heardMid.set(tq.categoryMid, (L.heardMid.get(tq.categoryMid) || 0) + 1); }
          const h = tmRoundOf(t, r).heard; h.set(tq.subcategory, (h.get(tq.subcategory) || 0) + 1);
        }
      }
      let converted = false;
      let controlling: string | null = null;
      // The controlling team as the SOURCE spelled it. A bonus correction is
      // addressed by that name, so renaming a team never orphans one.
      let controllingOrig: string | null = null;
      const ordered: { value: number; pname: string | null; bteam: string | null; widx: number | null }[] = [];

      for (const bz of mq.buzzes || []) {
        const value = bz.result?.value ?? 0;
        const origPlayer = bz.player?.name ?? null;
        const origWordIndex = bz.buzz_position?.word_index ?? null;
        let pname = origPlayer;
        const origTeam = bz.team?.name ?? null;
        const bteam = origTeam === null ? null : buzzTeam(origTeam, origPlayer);
        let widx = origWordIndex;
        if (tnum != null) {
          // Corrections address a buzz by the names the SOURCE gave it, so a
          // later team rename never orphans one (and the YellowFruit export,
          // which matches corrections back against the uploaded file, still
          // finds its team).
          const c = corrMap.get(corrKeyOf(tr, tnum, origTeam, origPlayer, origWordIndex));
          if (c) { if (c.toPlayer !== undefined) pname = c.toPlayer; if (c.toWordIndex !== undefined) widx = c.toWordIndex; }
        }
        // After the per-buzz correction, so a reassignment lands on the renamed
        // player too. `origPlayer` and `origTeam` deliberately stay raw — they're
        // the keys the buzz editor uses to address this correction.
        if (pname) pname = renamed(pname, bteam);
        // A buzz's word index is relative to the exact wording the player heard. In
        // the combined view of a multi-edition set the canonical wording may be a
        // different length (a mirror reworded the same question), which would render
        // the buzz past the end of the shown text. Pin those to the last word so
        // positions stay within the question. Per-edition views use that edition's
        // own wording, so this is a no-op there.
        // One past the last word is the ■END■ slot — nobody buzzed before the
        // question ran out — and that's as far as an index can legitimately go.
        // `geo` is the wording this buzz was actually made against (its own
        // mirror's, when the set has several), for every position test below.
        const geo = tq ? geomOf(g, key!, tq) : undefined;
        if (tq && widx !== null && widx > tq.wordCount) widx = tq.wordCount;
        ordered.push({ value, pname, bteam, widx });
        // The Klaxon cycle for this buzz, when its winner is this buzz's player.
        const kc = kq && tq ? kq[ordered.length - 1] : undefined;
        if (kc && normName(kc.winner) === normName(origPlayer)) {
          klaxonRaces.push({
            key: key!, round: tr, num: tnum!, ...(edId ? { editionId: edId } : {}),
            word: widx, value, rebound: ordered.length > 1, winner: pname, team: bteam,
            others: kc.others.map((o) => {
              // In a shootout each player is their own team.
              const team = cfg.individual ? teamNamed(o.name) : kxTeam(o.team);
              return { player: renamed(o.name, team), team, ms: o.ms, late: o.late };
            }),
          });
        }
        if (tq) {
          const opp = teamNames.find((t) => t !== bteam) ?? null;
          let arr = tuBuzzes.get(key!); if (!arr) { arr = []; tuBuzzes.set(key!, arr); }
          // `ordered` already has this buzz appended above, so length === 1 means
          // it's the first buzz of this room's reading. Later buzzes only happen
          // after an earlier team negged and the reader resumed, so they aren't a
          // genuine same-clue race — the buzzer-race view excludes them.
          arr.push({ player: pname, team: bteam, value, wordIndex: widx, opponent: opp, origPlayer, origWordIndex, origTeam, firstInRoom: ordered.length === 1, editionId: edId });
        }
        if (pname) {
          const pv = plOf(pname, bteam || "");
          if (isPower(value)) pv.powers++; else if (isGet(value)) pv.gets++; else if (countsNeg(value)) pv.incorrect++;
          pv.pts += value;
          const gp = gpOf(pname, bteam || "");
          if (isPower(value)) gp.powers++; else if (isGet(value)) gp.gets++; else if (countsNeg(value)) gp.incorrect++;
          gp.pts += value;
          if (tq && geo) {
            const prec = isCorrect(value) && !imprecise(value, widx, geo.powerIndex);
            const unread = prec ? unreadOf(widx, geo.wordCount) : 0;
            pv.unread += unread;
            addCat(nestCat(plCat, plKey(pname, bteam || ""), tq.categoryMid, newCatAcc), value, widx, prec, unread);
            addCat(nestCat(plFullCat, plKey(pname, bteam || ""), tq.subcategory, newCatAcc), value, widx, prec, unread);
          }
          const BL = bteam ? gLineups.get(bteam) : undefined;
          if (tq && BL && key) {
            const pk = plKey(pname, bteam || "");
            const m = BL.buzzed.get(pk) ?? new Map<string, { sub: string; mid: string }>();
            m.set(key, { sub: tq.subcategory, mid: tq.categoryMid });
            BL.buzzed.set(pk, m);
          }
        }
        if (bteam) {
          const t = tmOf(bteam);
          if (isPower(value)) t.powers++; else if (isGet(value)) t.gets++; else if (countsNeg(value)) t.incorrect++;
          t.tuPts += value;
          addGamePts(bteam, value);
          const gt = gtOf(bteam);
          if (isPower(value)) gt.powers++; else if (isGet(value)) gt.gets++; else if (countsNeg(value)) gt.incorrect++;
          gt.tuPts += value;
          if (tq && geo) {
            const prec = isCorrect(value) && !imprecise(value, widx, geo.powerIndex);
            const unread = prec ? unreadOf(widx, geo.wordCount) : 0;
            t.unread += unread;
            const tc = nestCat<TuCat>(tmTuCat, bteam, tq.subcategory, () => ({ ...newCatAcc(), main: tq.category }));
            tc.main = tq.category;
            addCat(tc, value, widx, prec, unread);
            const rr = tmRoundOf(bteam, r);
            rr.unread += unread;
            let rc = rr.tu.get(tq.subcategory);
            if (!rc) { rc = { ...newCatAcc(), main: tq.category }; rr.tu.set(tq.subcategory, rc); }
            addCat(rc, value, widx, prec, unread);
          }
        }
        if (isCorrect(value)) { converted = true; controlling = bteam; controllingOrig = origTeam; }
      }

      // per-player buzz log (chronological, with rebound detection)
      if (tq) {
        const sorted = [...ordered].sort((a, b) => (a.widx === null ? 1 : 0) - (b.widx === null ? 1 : 0) || (a.widx ?? 0) - (b.widx ?? 0));
        const negged = new Set<string>();
        for (const o of sorted) {
          if (o.pname) {
            const kk = plKey(o.pname, o.bteam || "");
            let arr = plBuzzes.get(kk); if (!arr) { arr = []; plBuzzes.set(kk, arr); }
            arr.push({ round: tr, num: tnum!, value: o.value, widx: o.widx, rebound: isCorrect(o.value) && [...negged].some((tt) => tt !== o.bteam) });
          }
          if (!isCorrect(o.value) && o.bteam) negged.add(o.bteam);
        }
      }

      let rpBonus: { n: number; team: string | null; p: number[]; bb: number[]; d: string } | null = null;
      if (cfg.hasBonuses && mq.bonus && converted) {
        const bnum = mq.bonus.question?.question_number;
        const bkey = bnum != null ? `${r}-${bnum}` : null;
        const bdef = bkey ? bonuses.get(bkey) : undefined;
        if (bdef && bkey) {
          const parts = mq.bonus.parts || [];
          // Coerced, not defaulted with `||`: sources write "NA" into a part they
          // didn't record, and a non-empty string is truthy, so `"NA" || 0` kept
          // the string. It then turned `0 + 0 + "NA"` into the string "0NA0",
          // which silently spread through the bonus's points, its PPB, the
          // team's bonus points and every average built on them — all of which
          // came out as NaN and rendered as an empty "—".
          const origPartPts = parts.map((p) => numPts(p.controlled_points));
          const origBbPts = parts.map((p) => numPts(p.bounceback_points));
          // Which parts this team actually got, if someone has corrected them.
          const bc = bnCorrMap.get(bnCorrKeyOf(r, bnum!, controllingOrig, origPartPts, origBbPts));
          const partPts = bc?.toPartPts ?? origPartPts;
          const bbPts = bc?.toBbPts ?? origBbPts;
          const total = partPts.reduce((a, b) => a + b, 0) + bbPts.reduce((a, b) => a + b, 0);
          rpBonus = { n: bnum!, team: controlling, p: partPts, bb: bbPts, d: (bdef.difficultyModifiers || []).map((x) => String(x || "").charAt(0)).join("") };
          // A team's bonus points come from the source's own per-game total, not
          // from these parts, so a correction that changes how MANY parts were
          // got would otherwise leave the headline PPB disagreeing with the
          // bonus it was computed from. Carry the difference across to the team
          // and to the game score that decides the result.
          if (bc && controlling) {
            const origTotal = origPartPts.reduce((a, b) => a + b, 0) + origBbPts.reduce((a, b) => a + b, 0);
            const delta = total - origTotal;
            if (delta) { tmOf(controlling).bonusPts += delta; addGamePts(controlling, delta); gtOf(controlling).bonusPts += delta; }
          }
          let arr = bnResults.get(bkey); if (!arr) { arr = []; bnResults.set(bkey, arr); }
          arr.push({
            team: controlling, partPts, bbPts, total,
            // The source's own numbers, kept so the editor can address this
            // hearing — and only when they differ, so untouched sets don't carry
            // a copy of every row.
            ...(bc ? { origPartPts, origBbPts } : {}),
            ...(controllingOrig && controllingOrig !== controlling ? { origTeam: controllingOrig } : {}),
            ...(edId ? { editionId: edId } : {}),
          });
          if (controlling) {
            tmOf(controlling).bonusesHeard += 1;
            gtOf(controlling).bonusesHeard += 1;
            const tbc = nestCat<BnCat>(tmBonusCat, controlling, bdef.subcategory, () => ({ heard: 0, pts: 0, main: bdef.category, parts: new Map() }));
            tbc.main = bdef.category; tbc.heard++; tbc.pts += total;
            const rbn = tmRoundOf(controlling, r).bn;
            let rbc = rbn.get(bdef.subcategory);
            if (!rbc) { rbc = { heard: 0, pts: 0, main: bdef.category, parts: new Map() }; rbn.set(bdef.subcategory, rbc); }
            rbc.heard++; rbc.pts += total;
            for (let i = 0; i < parts.length; i++) {
              const got = (partPts[i] || 0) + (bbPts[i] || 0);
              const diff = diffAt(bdef.difficultyModifiers, i);
              for (const acc of [tbc, rbc]) {
                const slot = acc.parts.get(diff) || [0, 0];
                slot[1] += 1; if (got > 0) slot[0] += 1;
                acc.parts.set(diff, slot);
              }
            }
          }
        }
      }

      // This question as read in this room, for the game replay.
      if (tnum != null) {
        const ti = (t: string | null) => (t === null ? -1 : teamNames.indexOf(t));
        gReplay.push({
          n: tnum,
          ...(tr !== r ? { r: tr } : {}),
          w: tq ? geomOf(g, key!, tq).wordCount : null,
          b: ordered.map((o) => [ti(o.bteam), o.pname, o.value, o.widx] as [number, string | null, number, number | null]),
          ...(rpBonus ? { bn: { n: rpBonus.n, t: ti(rpBonus.team), p: rpBonus.p, ...(rpBonus.bb.some((v) => v) ? { bb: rpBonus.bb } : {}), ...(rpBonus.d ? { d: rpBonus.d } : {}) } } : {}),
        });
      }
    }

    if (teamNames.length === 2) {
      const [a, b] = teamNames;
      const pa = gamePts.get(a) || 0, pb = gamePts.get(b) || 0;
      if (pa > pb) { tmOf(a).wins++; tmOf(b).losses++; }
      else if (pb > pa) { tmOf(b).wins++; tmOf(a).losses++; }
      else { tmOf(a).ties++; tmOf(b).ties++; }
      for (const t of gTeams.values()) t.result = (gamePts.get(t.name) || 0) === Math.max(pa, pb) ? (pa === pb ? "T" : "W") : "L";
    }
    // A shootout room is decided among everyone in it: each player gets a
    // place (ties share one), and a "win" is winning the room outright — a tie
    // for the top is a tie, anything else a loss. A 2-player room is the
    // two-team case above, which already did the same thing.
    if (cfg.individual && teamNames.length > 2) {
      const ranked = teamNames.map((t) => ({ t, pts: gamePts.get(t) || 0 })).sort((a, b) => b.pts - a.pts);
      const top = ranked[0].pts;
      const atTop = ranked.filter((x) => x.pts === top).length;
      let place = 0;
      ranked.forEach((x, i) => {
        if (i === 0 || x.pts !== ranked[i - 1].pts) place = i + 1;
        const gt = gtOf(x.t);
        gt.place = place;
        if (x.pts !== top) { tmOf(x.t).losses++; gt.result = "L"; }
        else if (atTop > 1) { tmOf(x.t).ties++; gt.result = "T"; }
        else { tmOf(x.t).wins++; gt.result = "W"; }
      });
    } else if (cfg.individual) {
      for (const t of gTeams.values()) t.place = t.result === "L" ? 2 : 1;
    }

    gameRecs.push({
      round: r, ...(g.editionId ? { editionId: g.editionId } : {}), tuh: gameTuh,
      teams: [...gTeams.values()],
      players: [...gPlayers.entries()].filter(([k, p]) => !(zeroedInGame.has(k) && !p.powers && !p.gets && !p.incorrect)).map(([, p]) => p),
      lineups: gLineups,
      replay: gReplay,
      teamOrder: teamNames,
      thrown: thrownOutIn(g),
    });
  }

  // A player whose only appearances were all corrected away never played.
  for (const k of zeroed) {
    const v = pl.get(k);
    if (v && !v.games.size && !v.powers && !v.gets && !v.incorrect) pl.delete(k);
  }

  /* ----------------------------- ids ----------------------------- */
  const teamId = new Map<string, string>();
  [...tm.keys()].sort().forEach((name, i) => teamId.set(name, `t${i}`));
  const playerId = new Map<string, string>();
  [...pl.keys()].forEach((k, i) => playerId.set(k, `p${i}`));

  /* ----------------------------- first / top-3 buzzes ----------------------------- */
  const firstPl = new Map<string, number>(), top3Pl = new Map<string, number>();
  const firstTm = new Map<string, number>(), top3Tm = new Map<string, number>();
  const firstPlfc = new Map<string, number>(), top3Plfc = new Map<string, number>();
  const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) || 0) + 1);
  // #elements strictly less than x in a sorted array (each correct buzz's rank).
  const lowerBound = (arr: number[], x: number) => { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] < x) lo = m + 1; else hi = m; } return lo; };
  const tuCorrect = new Map<string, number[]>(); // sorted widx of reliably-placed correct buzzes
  for (const [k, blist] of tuBuzzes) {
    const t = tossups.get(k);
    const P = t ? t.powerIndex : null;
    const sub = t ? t.subcategory : null;
    // "1st buzz" / "top-3 buzz" credit the fastest CORRECT answerers in the field.
    // A neg is often the earliest buzz on a tossup, but it must never count as a
    // first/top-3 buzz — otherwise these totals disagree with the per-buzz ranks
    // shown on each player's page (buzzRowsFor ranks among correct buzzes only)
    // and neggers get spurious "first buzz" credit.
    const correct = blist.filter((b) => isCorrect(b.value) && b.wordIndex !== null && !imprecise(b.value, b.wordIndex, P)).sort((a, b) => a.wordIndex! - b.wordIndex!);
    const positions = correct.map((b) => b.wordIndex!);
    tuCorrect.set(k, positions);
    if (!correct.length) continue;
    // Rank each correct buzz among the field by position, ties sharing a rank
    // (rank = #correct buzzes strictly earlier + 1) — identical to the per-buzz
    // rank shown on the player page, so header totals and the buzz list agree.
    for (const b of correct) {
      if (!b.player) continue;
      const rank = lowerBound(positions, b.wordIndex!) + 1;
      const pk = plKey(b.player, b.team || "");
      if (rank === 1) { bump(firstPl, pk); if (b.team) bump(firstTm, b.team); if (sub) bump(firstPlfc, `${pk}${SEP}${sub}`); }
      if (rank <= 3) { bump(top3Pl, pk); if (b.team) bump(top3Tm, b.team); if (sub) bump(top3Plfc, `${pk}${SEP}${sub}`); }
    }
  }

  const files: Record<string, unknown> = {};

  /* ----------------------------- Klaxon (kept apart) ----------------------------- */
  if (klaxonGames > 0) {
    const tuInfo = new Map([...tossups.entries()].map(([k, t]) => [k, { answer: t.answer, category: t.category, wordCount: t.wordCount }]));
    files["klaxon.json"] = klaxonFile(klaxonRaces, {
      games: klaxonGames, tossups: tuInfo,
      playerId: (name, team) => playerId.get(plKey(name, team)),
      teamId: (team) => teamId.get(team),
    });
  }

  /* ----------------------------- tossups + detail ----------------------------- */
  const tuSumm: Record<string, unknown>[] = [];
  const tuDetail: Record<string, unknown> = {};
  const catTuSub = new Map<string, CatTuAcc>();
  // The same numbers again, grouped by tag instead of by category. A question
  // counts once per tag it carries.
  const tagTuAcc = new Map<string, CatTuAcc>();
  for (const [id, t] of [...tossups.entries()].sort()) {
    const heard = tuHeard.get(id) || 0;
    const buzzes = tuBuzzes.get(id) || [];
    const P = t.powerIndex;
    const powers = buzzes.filter((b) => isPower(b.value)).length;
    const gets = buzzes.filter((b) => isGet(b.value)).length;
    const correct = buzzes.filter((b) => isCorrect(b.value) && !imprecise(b.value, b.wordIndex, P));
    const wc = t.wordCount || 1;
    const fracs = correct.filter((b) => b.wordIndex !== null).map((b) => b.wordIndex! / wc);
    const avgFrac = fracs.length ? fracs.reduce((a, b) => a + b, 0) / fracs.length : null;
    // Where it got converted while the question was still LIVE: the first buzz of
    // a room's reading, so the answering team was racing the clock rather than
    // sitting on a dead question after the other team had already negged. Those
    // late pickups drag the plain average toward the end of the question.
    const liveFracs = correct.filter((b) => b.firstInRoom && b.wordIndex !== null).map((b) => b.wordIndex! / wc);
    const avgLiveFrac = liveFracs.length ? liveFracs.reduce((a, b) => a + b, 0) / liveFracs.length : null;
    const impreciseN = buzzes.filter((b) => imprecise(b.value, b.wordIndex, P)).length;
    const end1 = firstSentenceEnd(t.words), end2 = nthSentenceEnd(t.words, 2);
    const firstConv = correct.filter((b) => b.wordIndex !== null && b.wordIndex <= end1).length;
    const secondConv = correct.filter((b) => b.wordIndex !== null && b.wordIndex <= end2).length;
    const lastWord = (t.wordCount || 1) - 1;
    const incorrectBefore = buzzes.filter((b) => !isCorrect(b.value) && b.wordIndex !== null && b.wordIndex < lastWord).length;
    const detailBuzzes = buzzes.map((b) => ({
      player: b.player, team: b.team, value: b.value, wordIndex: b.wordIndex, opponent: b.opponent ?? null,
      imprecise: imprecise(b.value, b.wordIndex, P),
      playerId: b.player ? playerId.get(plKey(b.player, b.team || "")) ?? null : null,
      teamId: b.team ? teamId.get(b.team) ?? null : null,
      opponentId: b.opponent ? teamId.get(b.opponent) ?? null : null,
      origPlayer: b.origPlayer ?? null, origWordIndex: b.origWordIndex ?? null,
      // Only where a team rename actually moved the name — otherwise every buzz
      // in every set would carry a copy of the team it already names.
      ...(b.origTeam && b.origTeam !== b.team ? { origTeam: b.origTeam } : {}),
      ...(b.editionId ? { editionId: b.editionId } : {}),
    })).sort((a, b) => (a.wordIndex === null ? 1 : 0) - (b.wordIndex === null ? 1 : 0) || (a.wordIndex ?? 0) - (b.wordIndex ?? 0));
    const convPct = pct(powers + gets, heard);
    tuSumm.push({
      id, round: t.round, num: t.num, answer: t.answer, category: t.category, subcategory: t.subcategory,
      tags: t.tags,
      heard, powers, gets, convPct, powerPct: pct(powers, heard), incorrectPct: pct(incorrectBefore, heard),
      avgBuzzPct: avgFrac == null ? null : round1(100 * avgFrac),
      avgLiveBuzzPct: avgLiveFrac == null ? null : round1(100 * avgLiveFrac),
    });
    tuDetail[id] = {
      id, round: t.round, num: t.num, answer: t.answer, questionHtml: t.questionHtml,
      category: t.category, subcategory: t.subcategory, tags: t.tags,
      words: t.words, powerIndex: t.powerIndex, wordCount: t.wordCount,
      heard, powers, gets, convPct, powerPct: pct(powers, heard), incorrectPct: pct(incorrectBefore, heard),
      avgBuzzPct: avgFrac == null ? null : round1(100 * avgFrac),
      avgLiveBuzzPct: avgLiveFrac == null ? null : round1(100 * avgLiveFrac),
      impreciseCount: impreciseN, buzzes: detailBuzzes,
    };
    let cs = catTuSub.get(t.subcategory);
    if (!cs) { cs = { main: t.category, heard: 0, powers: 0, gets: 0, buzzSum: 0, buzzN: 0, firstConv: 0, secondConv: 0, incorrectBefore: 0 }; catTuSub.set(t.subcategory, cs); }
    cs.main = t.category; cs.heard += heard; cs.powers += powers; cs.gets += gets;
    cs.firstConv += firstConv; cs.secondConv += secondConv; cs.incorrectBefore += incorrectBefore;
    if (avgFrac != null) { cs.buzzSum += fracs.reduce((a, b) => a + b, 0); cs.buzzN += fracs.length; }
    for (const tag of t.tags) {
      let ta = tagTuAcc.get(tag);
      if (!ta) { ta = { main: tagDim(tag), heard: 0, powers: 0, gets: 0, buzzSum: 0, buzzN: 0, firstConv: 0, secondConv: 0, incorrectBefore: 0 }; tagTuAcc.set(tag, ta); }
      ta.heard += heard; ta.powers += powers; ta.gets += gets;
      ta.firstConv += firstConv; ta.secondConv += secondConv; ta.incorrectBefore += incorrectBefore;
      if (avgFrac != null) { ta.buzzSum += fracs.reduce((a, b) => a + b, 0); ta.buzzN += fracs.length; }
    }
  }
  files["tossups.json"] = tuSumm;
  files["tossups_detail.json"] = tuDetail;

  /* ----------------------------- bonuses + detail ----------------------------- */
  if (cfg.hasBonuses) {
    const bnSumm: Record<string, unknown>[] = [];
    const bnDetail: Record<string, unknown> = {};
    const catBnSub = new Map<string, CatBnAcc>();
    const orderRows: BonusOrderInput[] = [];
    // Every bonus's marks, checked afterwards for the ones a packet mistyped.
    const diffRows: BonusDiffInput[] = [];
    // The same bonus numbers grouped by tag rather than by category.
    const tagBnAcc = new Map<string, CatBnAcc>();
    for (const [id, b] of [...bonuses.entries()].sort()) {
      const results = bnResults.get(id) || [];
      const heard = results.length;
      const totalPts = results.reduce((a, r) => a + r.total, 0);
      const ppb = heard ? Math.round((100 * totalPts) / heard) / 100 : 0;
      const partConv: Record<string, unknown>[] = [];
      const byDiff: Record<string, { answer: string; convPct: number }> = {};
      let cb = catBnSub.get(b.subcategory);
      if (!cb) { cb = bnNew(); cb.main = b.category; catBnSub.set(b.subcategory, cb); }
      for (let i = 0; i < b.parts.length; i++) {
        const got = results.filter((r) => (r.partPts[i] || 0) > 0 || (r.bbPts[i] || 0) > 0).length;
        const diff = diffAt(b.difficultyModifiers, i);
        const row = { idx: i, difficulty: diff, difficultyName: diffLabel(diff), answer: b.answers[i] || "", part: b.parts[i] || "", convPct: pct(got, heard), convCount: got };
        partConv.push(row);
        if (!byDiff[diff]) byDiff[diff] = { answer: row.answer, convPct: row.convPct };
        const slot = cb.parts.get(diff) || [0, 0]; slot[0] += got; slot[1] += heard; cb.parts.set(diff, slot);
      }
      cb.main = b.category; cb.heard += heard; cb.pts += totalPts;
      orderRows.push({
        category: b.category, subcategory: b.subcategory, mods: b.parts.map((_, i) => diffAt(b.difficultyModifiers, i)),
        heard, points: totalPts,
        got: b.parts.map((_, i) => results.filter((r) => (r.partPts[i] || 0) > 0 || (r.bbPts[i] || 0) > 0).length),
      });
      // Imports carry conversion in aggregate rather than per game, so a scraped
      // set's mis-tagged bonus can still be ranked by how its parts actually played.
      diffRows.push({
        id, round: b.round, num: b.num, mods: b.difficultyModifiers, answers: b.answers,
        heard: heard || b.stats?.heard || 0,
        got: heard
          ? b.difficultyModifiers.map((_, i) => results.filter((r) => (r.partPts[i] || 0) > 0 || (r.bbPts[i] || 0) > 0).length)
          : b.stats?.got || [],
      });
      for (const tag of b.tags) {
        let ta = tagBnAcc.get(tag);
        if (!ta) { ta = bnNew(); ta.main = tagDim(tag); tagBnAcc.set(tag, ta); }
        ta.heard += heard; ta.pts += totalPts;
        for (let i = 0; i < b.parts.length; i++) {
          const got = results.filter((r) => (r.partPts[i] || 0) > 0 || (r.bbPts[i] || 0) > 0).length;
          const diff = diffAt(b.difficultyModifiers, i);
          const slot = ta.parts.get(diff) || [0, 0]; slot[0] += got; slot[1] += heard; ta.parts.set(diff, slot);
        }
      }
      bnSumm.push({
        id, round: b.round, num: b.num, category: b.category, subcategory: b.subcategory, tags: b.tags, heard, ppb,
        easyPct: byDiff.e?.convPct ?? null, medPct: byDiff.m?.convPct ?? null, hardPct: byDiff.h?.convPct ?? null,
        easyAnswer: byDiff.e?.answer ?? null, medAnswer: byDiff.m?.answer ?? null, hardAnswer: byDiff.h?.answer ?? null,
        partAnswers: partConv.map((r) => r.answer as string), partPcts: partConv.map((r) => r.convPct as number),
      });
      bnDetail[id] = {
        id, round: b.round, num: b.num, category: b.category, subcategory: b.subcategory, tags: b.tags, leadin: b.leadin,
        parts: b.parts, answers: b.answers, difficultyModifiers: b.difficultyModifiers, heard, ppb, totalPts, partConv, results,
      };
    }
    files["bonuses.json"] = bnSumm;
    files["bonuses_detail.json"] = bnDetail;
    const bnAbsorbed = absorbedSubs(virtualCats, catBnSub.keys());
    const bnTree = buildCategoryTree<CatBnAcc>(withoutAbsorbed(catBnSub, bnAbsorbed), bnNew, bnAdd, bnFin);
    // Merged categories lead: they are the owner's own organization of the set,
    // and appended last they sat below every category they were meant to replace.
    for (const v of [...virtualCats].reverse()) {
      const node = buildVirtualNode<CatBnAcc>(v.name, virtualMembers(v), catBnSub, bnNew, bnAdd, bnFin);
      if (node) bnTree.unshift(node);
    }
    files["categories_bonus.json"] = bnTree;
    files["categories_bonus_overall.json"] = bnFin(sumAll(catBnSub, bnNew, bnAdd));
    files["bonus_orders.json"] = bonusOrderFile(orderRows);
    // Same grouping-by-dimension as the tossup tags, with bonus columns.
    const bnTagDims = new Map<string, { tag: string; value: string; stats: ReturnType<typeof bnFin> }[]>();
    for (const [tag, acc] of tagBnAcc) {
      const dim = tagDim(tag) || "Tag";
      const list = bnTagDims.get(dim) || [];
      list.push({ tag, value: tagValue(tag), stats: bnFin(acc) });
      bnTagDims.set(dim, list);
    }
    files["tags_bonus.json"] = [...bnTagDims.entries()]
      .map(([dim, values]) => ({
        dim,
        values: values.map((v) => ({ tag: v.tag, value: v.value, ...v.stats })).sort((a, b) => b.heard - a.heard || a.value.localeCompare(b.value)),
      }))
      .sort((a, b) => a.dim.localeCompare(b.dim));
    bonusTagCount = tagBnAcc.size;
    bonusDiffWarnings = scanBonusDifficulty(diffRows);
  }

  /* ----------------------------- players (list + detail) ----------------------------- */
  const catStatRows = (catMap: Map<string, CatAcc> | undefined, totalPts: number, heard?: Map<string, number>) => {
    const rows = [...(catMap || new Map<string, CatAcc>()).entries()].map(([cat, c]) => ({
      category: cat, powers: c.powers, gets: c.gets, incorrect: c.incorrect, points: c.points,
      earliest: c.earliest === null ? null : c.earliest + 1,
      avgBuzz: c.posN ? round1(c.posSum / c.posN + 1) : null,
      pctPoints: totalPts ? round1((100 * c.points) / totalPts) : 0,
      bpa: bpaOf(c.unread, heard?.get(cat) || 0),
    }));
    rows.sort((a, b) => a.category.toLowerCase().localeCompare(b.category.toLowerCase()));
    return rows;
  };
  const buzzRowsFor = (name: string, team: string) => {
    const rows = (plBuzzes.get(plKey(name, team)) || []).map((rec) => {
      const t = tossups.get(`${rec.round}-${rec.num}`);
      if (!t) return null;
      const corr = isCorrect(rec.value) && rec.widx !== null && !imprecise(rec.value, rec.widx, t.powerIndex);
      const rank = corr ? lowerBound(tuCorrect.get(`${rec.round}-${rec.num}`) || [], rec.widx!) + 1 : null;
      return {
        id: `${rec.round}-${rec.num}`, round: rec.round, num: rec.num, category: t.categoryMid, answer: t.answer,
        buzzpoint: rec.widx === null ? null : rec.widx + 1, value: rec.value, rank,
        first: rank === 1, top3: rank !== null && rank <= 3, rebound: rec.rebound,
      };
    }).filter(Boolean) as Record<string, unknown>[];
    rows.sort((a, b) => (a.round as number) - (b.round as number) || (a.num as number) - (b.num as number));
    return rows;
  };

  const players: Record<string, unknown>[] = [];
  const plDetail: Record<string, unknown> = {};
  // Share of the team's tossups each player was in for. Files don't say which
  // tossups a sub heard, so a player's per-category denominators are the
  // team's, scaled by this.
  const plShare = new Map<string, number>();
  const plCatHeardSub = new Map<string, Map<string, number>>();
  const plCatHeardMid = new Map<string, Map<string, number>>();
  const scaleHeard = (m: Map<string, number> | undefined, f: number) =>
    m && f !== 1 ? new Map([...m].map(([c, n]) => [c, n * f] as [string, number])) : m;
  const teamRoster = new Map<string, Record<string, unknown>[]>();
  let pidx = 0;
  for (const [k, s] of pl) {
    const pid = `p${pidx++}`;
    // Games/TUH: sources frequently list only the players who buzzed in a game, so
    // a player's own game/TUH tallies undercount games they played without buzzing.
    // Credit every player with all the games (and full tossups-heard) that their
    // team played, so games/TUH/PPG reflect the rounds their team was in.
    // Where a game's file records a player's tossups heard, that number wins,
    // so a sub isn't charged for tossups read while on the bench.
    const tmStats = tm.get(s.team);
    const lineups = tmLineups.get(s.team);
    // gp: games played, counting part of a game as that fraction (YellowFruit's GP).
    let g = s.games.size, tuh = s.tuh, gp = g;
    // What this player heard in each category: every game they were in, each
    // scaled by how much of that game they played. (A season-wide share gave a
    // part-time player a slice of categories only read while they played — 1
    // Current Events TUH beside 2 Current Events gets.)
    const mySub = new Map<string, number>(), myMid = new Map<string, number>();
    if (tmStats && lineups) {
      g = 0; tuh = 0; gp = 0;
      for (const L of lineups) {
        const rec = L.listed.get(k), fx = L.fixed.get(k);
        const h = fx !== undefined ? fx : rec ? Math.min(rec, L.gameTuh) : L.complete || fixOnly.has(k) ? 0 : L.gameTuh;
        if (h > 0) {
          g++; tuh += h; gp += L.gameTuh ? h / L.gameTuh : 1;
          const f = L.gameTuh ? Math.min(1, h / L.gameTuh) : 1;
          // Scaled down for a partial game, but never below the tossups they
          // buzzed on in it: those they certainly heard.
          const bz = L.buzzed.get(k), bSub = new Map<string, number>(), bMid = new Map<string, number>();
          for (const q of bz?.values() ?? []) { bSub.set(q.sub, (bSub.get(q.sub) || 0) + 1); bMid.set(q.mid, (bMid.get(q.mid) || 0) + 1); }
          const addFloor = (into: Map<string, number>, from: Map<string, number>, floor: Map<string, number>) => {
            for (const [c, n] of from) into.set(c, (into.get(c) || 0) + Math.min(n, Math.max(n * f, floor.get(c) || 0)));
          };
          addFloor(mySub, L.heardSub, bSub); addFloor(myMid, L.heardMid, bMid);
        }
      }
    }
    // Rostered but never played: leave them off the stats.
    if (tuh === 0 && s.powers + s.gets + s.incorrect === 0) continue;
    plShare.set(k, tmStats?.fullTuh ? tuh / tmStats.fullTuh : 1);
    if (tmStats && lineups) { plCatHeardSub.set(k, mySub); plCatHeardMid.set(k, myMid); }
    // Rebounds: tossups this player converted after another team had buzzed wrong
    // (already flagged per-buzz in the buzz log).
    const rebounds = (plBuzzes.get(k) || []).filter((b) => b.rebound).length;
    const row = {
      id: pid, name: s.name, team: s.team, teamId: teamId.get(s.team) ?? null,
      games: round1(gp), tuh, powers: s.powers, gets: s.gets, incorrect: s.incorrect, pts: s.pts,
      firstBuzzes: firstPl.get(k) || 0, top3Buzzes: top3Pl.get(k) || 0, rebounds,
      ppg: gp ? round1(s.pts / gp) : 0, pPerTuh: tuh ? Math.round((100 * s.pts) / tuh) / 100 : 0,
      // Over the same tossups-heard the rest of this row uses, so BPA and PPG are
      // talking about the same denominator.
      bpa: bpaOf(s.unread, tuh),
    };
    players.push(row);
    if (!teamRoster.has(s.team)) teamRoster.set(s.team, []);
    teamRoster.get(s.team)!.push(row);
    plDetail[pid] = { ...row, categories: catStatRows(plCat.get(k), s.pts || 0, plCatHeardMid.get(k) ?? scaleHeard(tmCatHeardMid.get(s.team), plShare.get(k)!)), buzzes: buzzRowsFor(s.name, s.team) };
  }
  players.sort((a, b) => (b.ppg as number) - (a.ppg as number));
  files["players.json"] = players;
  files["players_detail.json"] = plDetail;

  /* ----------------------------- teams (list + detail) ----------------------------- */
  const tutNew = (): TuCat => ({ ...newCatAcc(), main: "" });
  const tutAdd = (a: TuCat, s: TuCat) => { a.main = a.main || s.main; a.powers += s.powers; a.gets += s.gets; a.incorrect += s.incorrect; a.points += s.points; a.posSum += s.posSum; a.posN += s.posN; a.unread += s.unread; a.tuh += s.tuh; if (s.earliest !== null) a.earliest = a.earliest === null ? s.earliest : Math.min(a.earliest, s.earliest); };
  const tutFin = (totalPts: number) => (a: TuCat) => ({
    heard: a.powers + a.gets + a.incorrect, powers: a.powers, gets: a.gets, incorrect: a.incorrect, points: a.points,
    earliest: a.earliest === null ? null : a.earliest + 1, avgBuzz: a.posN ? round1(a.posSum / a.posN + 1) : null,
    pctPoints: totalPts ? round1((100 * a.points) / totalPts) : 0,
    bpa: bpaOf(a.unread, a.tuh),
  });

  // A leaf's denominator is what that team heard in that subcategory; parents get
  // theirs by summing, which is right because a tossup sits in exactly one.
  // A subcategory the team heard but never buzzed in still counts toward its
  // parent's denominator, so it gets an (empty) row too.
  const subMain = new Map<string, string>();
  for (const t of tossups.values()) subMain.set(t.subcategory, t.category);
  for (const [team, heard] of tmCatHeardSub)
    for (const sub of heard.keys()) nestCat<TuCat>(tmTuCat, team, sub, () => ({ ...newCatAcc(), main: subMain.get(sub) || sub.split(" - ")[0] }));
  for (const [team, subs] of tmTuCat)
    for (const [sub, acc] of subs) acc.tuh = tmCatHeardSub.get(team)?.get(sub) || 0;

  const teams: Record<string, unknown>[] = [];
  const tmDetail: Record<string, unknown> = {};
  for (const [name, s] of tm) {
    const g = s.games;
    const totpts = s.tuPts + s.bonusPts;
    const tid = teamId.get(name)!;
    const row = {
      id: tid, name, games: g, wins: s.wins, losses: s.losses, ties: s.ties, pts: totpts, tuPts: s.tuPts, bonusPts: s.bonusPts,
      ppg: g ? round1(totpts / g) : 0, powers: s.powers, gets: s.gets, incorrect: s.incorrect,
      firstBuzzes: firstTm.get(name) || 0, top3Buzzes: top3Tm.get(name) || 0,
      bonusesHeard: s.bonusesHeard, ppb: s.bonusesHeard ? Math.round((100 * s.bonusPts) / s.bonusesHeard) / 100 : 0,
      pp20tuh: s.tuh ? round1((20 * s.tuPts) / s.tuh) : 0,
      // fullTuh, not tuh: a team heard every tossup read in its games, whether or
      // not the source listed a player against each one.
      bpa: bpaOf(s.unread, s.fullTuh),
    };
    teams.push(row);
    const roster = (teamRoster.get(name) || []).slice().sort((a, b) => (b.pts as number) - (a.pts as number))
      .map((p) => ({ id: p.id, name: p.name, games: p.games, pts: p.pts, ppg: p.ppg, powers: p.powers, gets: p.gets, incorrect: p.incorrect }));
    const bnCatMap = new Map<string, CatBnAcc>();
    for (const [sub, v] of tmBonusCat.get(name) || new Map<string, BnCat>()) bnCatMap.set(sub, { main: v.main, heard: v.heard, pts: v.pts, parts: v.parts });
    const bonusCategories = cfg.hasBonuses ? buildCategoryTree<CatBnAcc>(bnCatMap, bnNew, bnAdd, bnFin) : [];
    tmDetail[tid] = {
      ...row,
      categories: buildCategoryTree<TuCat>(tmTuCat.get(name) || new Map(), tutNew, tutAdd, tutFin(s.tuPts)),
      bonusCategories,
      roster,
    };
    // The Teams list ranks by PPB in one subject, so each row carries [heard, ppb]
    // per main category and per second-level subcategory. A main's "(general)"
    // sub shares the main's key, so it's left to the main.
    if (bonusCategories.length) {
      const by: Record<string, [number, number]> = {};
      for (const m of bonusCategories as Record<string, any>[]) {
        by[m.category] = [m.heard, m.ppb];
        for (const sub of m.subs as Record<string, any>[]) if (sub.subcategory !== m.category) by[sub.subcategory] = [sub.heard, sub.ppb];
      }
      // Merged categories too, so a ranking can be had for "Fine Arts" when the
      // packets only say "Classical Music", "Painting and Sculpture", ….
      for (const v of virtualCats) {
        const members = virtualMembers(v);
        let heard = 0, pts = 0;
        for (const [sub, c] of tmBonusCat.get(name) || new Map<string, BnCat>())
          if (members.some((m) => vmatchSub(sub, m))) { heard += c.heard; pts += c.pts; }
        if (heard) by[v.name] = [heard, Math.round((100 * pts) / heard) / 100];
      }
      (row as Record<string, unknown>).bonusCats = by;
    }
    // The same for tossups, so teams can be ranked in one category:
    // [tossups heard, points, tossups converted, BPA] per main category, second
    // level and merged category.
    {
      const acc = new Map<string, { tuh: number; pts: number; conv: number; unread: number }>();
      const bump = (k: string, c: TuCat) => {
        const a = acc.get(k) ?? { tuh: 0, pts: 0, conv: 0, unread: 0 };
        a.tuh += c.tuh; a.pts += c.points; a.conv += c.powers + c.gets; a.unread += c.unread;
        acc.set(k, a);
      };
      for (const [fs, c] of tmTuCat.get(name) || new Map<string, TuCat>()) {
        const parts = fs.split(" - ").map((x) => x.trim());
        bump(parts[0], c);
        if (parts.length > 1) bump(`${parts[0]} - ${parts[1]}`, c);
        for (const v of virtualCats) if (virtualMembers(v).some((m) => vmatchSub(fs, m)) && v.name !== parts[0]) bump(v.name, c);
      }
      const tc: Record<string, [number, number, number, number | null]> = {};
      for (const [k, a] of acc) if (a.tuh) tc[k] = [a.tuh, a.pts, a.conv, bpaOf(a.unread, a.tuh)];
      (row as Record<string, unknown>).tossupCats = tc;
    }
  }
  // Rank each team within every category node by total points, so a team's
  // category breakdown can show "rank of N" against the other teams that played
  // the same category. Levels are kept separate (main vs sub vs leaf) so a main
  // and its "(general)" sub — which share a key string — don't get pooled.
  {
    type RankEntry = { tid: string; points: number };
    const groups = new Map<string, RankEntry[]>();
    const push = (key: string, tid: string, points: number) => {
      let a = groups.get(key); if (!a) { a = []; groups.set(key, a); } a.push({ tid, points });
    };
    // collect
    for (const tid in tmDetail) {
      const cats = (tmDetail[tid] as any).categories as Record<string, any>[];
      for (const m of cats) {
        push(`0|${m.category}`, tid, m.points);
        for (const s of m.subs as Record<string, any>[]) {
          push(`1|${s.subcategory}`, tid, s.points);
          for (const lf of (s.leaves || []) as Record<string, any>[]) push(`2|${lf.subcategory}`, tid, lf.points);
        }
      }
    }
    // rank within each group (descending points; ties share a rank)
    const rankByKey = new Map<string, { ranks: Map<string, number>; total: number }>();
    for (const [key, arr] of groups) {
      arr.sort((a, b) => b.points - a.points);
      const ranks = new Map<string, number>();
      let rank = 0, seen = 0, prev = NaN;
      for (const e of arr) { seen++; if (e.points !== prev) { rank = seen; prev = e.points; } ranks.set(e.tid, rank); }
      rankByKey.set(key, { ranks, total: arr.length });
    }
    // annotate
    for (const tid in tmDetail) {
      const cats = (tmDetail[tid] as any).categories as Record<string, any>[];
      const set = (key: string, node: Record<string, any>) => {
        const r = rankByKey.get(key);
        node.rank = r ? r.ranks.get(tid) ?? null : null;
        node.rankOf = r ? r.total : null;
      };
      for (const m of cats) {
        set(`0|${m.category}`, m);
        for (const s of m.subs as Record<string, any>[]) {
          set(`1|${s.subcategory}`, s);
          for (const lf of (s.leaves || []) as Record<string, any>[]) set(`2|${lf.subcategory}`, lf);
        }
      }
    }
  }
  teams.sort((a, b) => (b.ppg as number) - (a.ppg as number));
  files["teams.json"] = teams;
  files["teams_detail.json"] = tmDetail;

  // Per-round raw category tallies behind the team pages' round picker: compact
  // arrays rather than objects, since this is teams × rounds × subcategories.
  //   tu[sub] = [powers, gets, incorrect, points, posSum, posN, earliest, unread, heard]
  //   bn[sub] = [heard, points, { difficulty: [got, offered] }]
  // A subcategory's main category is the same in every round, so it's listed once.
  {
    const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
    const tuMain: Record<string, string> = {}, bnMain: Record<string, string> = {};
    const out: Record<string, Record<number, unknown>> = {};
    for (const [team, rounds] of tmRound) {
      const tid = teamId.get(team);
      if (!tid) continue;
      const byRound: Record<number, unknown> = {};
      for (const [rnd, rr] of rounds) {
        const tu: Record<string, unknown[]> = {}, bn: Record<string, unknown[]> = {};
        for (const [sub, a] of rr.tu) {
          tuMain[sub] = a.main;
          tu[sub] = [a.powers, a.gets, a.incorrect, a.points, a.posSum, a.posN, a.earliest, r6(a.unread), rr.heard.get(sub) || 0];
        }
        // A round where the team heard a subcategory without buzzing still counts
        // toward its BPA denominator — as it does for the season, which lists every
        // subcategory the team buzzed in at some point.
        const season = tmTuCat.get(team);
        for (const [sub, n] of rr.heard)
          if (!tu[sub] && season?.has(sub)) { tuMain[sub] = season.get(sub)!.main; tu[sub] = [0, 0, 0, 0, 0, 0, null, 0, n]; }
        for (const [sub, a] of rr.bn) {
          bnMain[sub] = a.main;
          bn[sub] = [a.heard, a.pts, Object.fromEntries(a.parts)];
        }
        byRound[rnd] = { g: rr.games, th: rr.fullTuh, u: r6(rr.unread), tu, ...(cfg.hasBonuses ? { bn } : {}) };
      }
      out[tid] = byRound;
    }
    files["team_rounds.json"] = { tuMain, bnMain, teams: out };
  }

  /* ----------------------------- tossup categories + per-category players ----------------------------- */
  const tuCatNew = (): CatTuAcc => ({ main: "", heard: 0, powers: 0, gets: 0, buzzSum: 0, buzzN: 0, firstConv: 0, secondConv: 0, incorrectBefore: 0 });
  const tuCatAdd = (a: CatTuAcc, s: CatTuAcc) => { a.main = a.main || s.main; a.heard += s.heard; a.powers += s.powers; a.gets += s.gets; a.buzzSum += s.buzzSum; a.buzzN += s.buzzN; a.firstConv += s.firstConv; a.secondConv += s.secondConv; a.incorrectBefore += s.incorrectBefore; };
  const tuCatFin = (a: CatTuAcc) => ({
    heard: a.heard, powers: a.powers, gets: a.gets, convPct: pct(a.powers + a.gets, a.heard), powerPct: pct(a.powers, a.heard),
    avgBuzzPct: a.buzzN ? round1((100 * a.buzzSum) / a.buzzN) : null,
    firstSentConvPct: pct(a.firstConv, a.heard), secondSentConvPct: pct(a.secondConv, a.heard), incorrectPct: pct(a.incorrectBefore, a.heard),
  });
  const tuAbsorbed = absorbedSubs(virtualCats, catTuSub.keys());
  const ct = buildCategoryTree<CatTuAcc>(withoutAbsorbed(catTuSub, tuAbsorbed), tuCatNew, tuCatAdd, tuCatFin);

  const categoriesPlayers: Record<string, unknown> = {};
  let cpCounter = 0;
  const catPlayerRows = (matchFn: (fs: string) => boolean) => {
    const rows: Record<string, unknown>[] = [];
    for (const [k, submap] of plFullCat) {
      const p = pl.get(k)!;
      const agg = { ...newCatAcc(), first: 0, top3: 0 };
      let matched = false;
      for (const [fs, c] of submap) {
        if (!matchFn(fs)) continue;
        matched = true;
        agg.powers += c.powers; agg.gets += c.gets; agg.incorrect += c.incorrect; agg.points += c.points;
        agg.posSum += c.posSum; agg.posN += c.posN; agg.unread += c.unread;
        if (c.earliest !== null) agg.earliest = agg.earliest === null ? c.earliest : Math.min(agg.earliest, c.earliest);
        agg.first += firstPlfc.get(`${k}${SEP}${fs}`) || 0;
        agg.top3 += top3Plfc.get(`${k}${SEP}${fs}`) || 0;
      }
      // The BPA denominator for this slice: what the player's team heard in
      // EVERY subcategory the filter matches — not only the ones the player
      // buzzed in, which is how a merged "Other" read 2 TUH beside 3 gets.
      // Summing is right because a tossup belongs to exactly one subcategory.
      const mine = plCatHeardSub.get(k);
      for (const [fs, n] of mine ?? tmCatHeardSub.get(p.team) ?? [])
        if (matchFn(fs)) agg.tuh += n * (mine ? 1 : plShare.get(k) ?? 1);
      if (matched && agg.powers + agg.gets + agg.incorrect > 0)
        rows.push({
          playerId: playerId.get(k) ?? null, name: p.name, team: p.team, teamId: teamId.get(p.team) ?? null,
          powers: agg.powers, gets: agg.gets, incorrect: agg.incorrect, points: agg.points,
          earliest: agg.earliest === null ? null : agg.earliest + 1, avgBuzz: agg.posN ? round1(agg.posSum / agg.posN + 1) : null,
          tuh: Math.round(agg.tuh), firstBuzzes: agg.first, top3Buzzes: agg.top3, bpa: bpaOf(agg.unread, agg.tuh),
        });
    }
    rows.sort((a, b) => (b.points as number) - (a.points as number) || (a.name as string).toLowerCase().localeCompare((b.name as string).toLowerCase()));
    return rows;
  };
  const emitNode = (node: Record<string, unknown>, label: string, matchFn: (fs: string) => boolean) => {
    const cid = `c${cpCounter++}`;
    node.playersId = cid;
    categoriesPlayers[cid] = { category: label, players: catPlayerRows(matchFn) };
  };
  for (const g of ct) {
    const cat = g.category;
    emitNode(g, cat, (fs) => fs.split(" - ")[0].trim() === cat);
    for (const s of g.subs) {
      const sc = s.subcategory;
      emitNode(s, sc, (fs) => fs === sc || fs.startsWith(sc + " - "));
      for (const lf of s.leaves || []) {
        const lc = lf.subcategory;
        emitNode(lf, lc, (fs) => fs === lc || fs.startsWith(lc + " - "));
      }
    }
  }
  // Owner-defined merged categories: extra top-level nodes aggregating their
  // member subcategories. Each member also gets a per-category players view.
  for (const v of [...virtualCats].reverse()) {
    const members = virtualMembers(v);
    const node = buildVirtualNode<CatTuAcc>(v.name, members, catTuSub, tuCatNew, tuCatAdd, tuCatFin);
    if (!node) continue;
    emitNode(node, v.name, (fs) => members.some((m) => vmatchSub(fs, m)));
    for (const s of node.subs) emitNode(s, s.subcategory, (fs) => vmatchSub(fs, s.subcategory));
    ct.unshift(node);
  }
  files["categories_tossup.json"] = ct;
  files["categories_tossup_overall.json"] = tuCatFin(sumAll(catTuSub, tuCatNew, tuCatAdd));

  // Tags, grouped by dimension ("Writer", "Difficulty", …) and ordered by how
  // much of the set each one covers.
  const tagDims = new Map<string, { tag: string; value: string; stats: ReturnType<typeof tuCatFin> }[]>();
  for (const [tag, acc] of tagTuAcc) {
    const dim = tagDim(tag) || "Tag";
    const list = tagDims.get(dim) || [];
    list.push({ tag, value: tagValue(tag), stats: tuCatFin(acc) });
    tagDims.set(dim, list);
  }
  files["tags_tossup.json"] = [...tagDims.entries()]
    .map(([dim, values]) => ({
      dim,
      values: values.map((v) => ({ tag: v.tag, value: v.value, ...v.stats })).sort((a, b) => b.heard - a.heard || a.value.localeCompare(b.value)),
    }))
    .sort((a, b) => a.dim.localeCompare(b.dim));
  files["categories_players.json"] = categoriesPlayers;

  /* ----------------------------- buzzer races ----------------------------- */
  const races: Record<string, unknown>[] = [];
  for (const [id, t] of tossups) {
    const buzzes = (tuBuzzes.get(id) || []).filter((b) => b.firstInRoom && b.wordIndex !== null && !imprecise(b.value, b.wordIndex, t.powerIndex));
    if (buzzes.length < 2) continue;
    const idxs = buzzes.map((b) => b.wordIndex!).sort((a, b) => a - b);
    let bestCount = 0, bestStart = idxs[0];
    for (let s = idxs[0]; s <= idxs[idxs.length - 1]; s++) {
      const c = idxs.filter((x) => s <= x && x < s + RACE_WINDOW).length;
      if (c > bestCount) { bestCount = c; bestStart = s; }
    }
    if (bestCount < 2) continue;
    const win = buzzes.filter((b) => bestStart <= b.wordIndex! && b.wordIndex! < bestStart + RACE_WINDOW).sort((a, b) => a.wordIndex! - b.wordIndex!);
    const hotStart = win[0].wordIndex!, hotEnd = win[win.length - 1].wordIndex! + 1;
    const words = t.words, wc = t.wordCount || 1;
    const ca = Math.max(0, hotStart - RACE_CONTEXT), cbb = Math.min(words.length, hotEnd + RACE_CONTEXT);
    races.push({
      id, round: t.round, num: t.num, answer: t.answer, category: t.category, subcategory: t.subcategory,
      buzzCount: bestCount, totalBuzzes: buzzes.length,
      powers: win.filter((b) => isPower(b.value)).length, gets: win.filter((b) => isGet(b.value)).length, incorrect: win.filter((b) => !isCorrect(b.value)).length,
      wordSpan: hotEnd - hotStart, pctThrough: round1((100 * hotStart) / wc), leadingPct: ca > 0,
      before: words.slice(ca, hotStart).join(" "), hot: words.slice(hotStart, hotEnd).join(" "), after: words.slice(hotEnd, cbb).join(" "),
      trailingMore: cbb < words.length,
      buzzers: win.map((b) => ({ player: b.player, team: b.team, value: b.value, wordIndex: b.wordIndex })),
    });
  }
  races.sort((a, b) => (b.buzzCount as number) - (a.buzzCount as number) || (a.pctThrough as number) - (b.pctThrough as number));
  files["buzzer_races.json"] = races;

  /* ----------------------------- first-sentence buzzes ----------------------------- */
  const firstSent: Record<string, unknown>[] = [];
  for (const [id, t] of tossups) {
    const words = t.words;
    const { start: startI, end: endI } = firstSentence(words);
    // A correct first-line buzz would be a power; a non-power "get" on the first
    // sentence is a parsing artifact and is excluded (powers + wrong buzzes kept).
    // A buzz during a leading note still counts — it's before the first clue ended.
    const fs = (tuBuzzes.get(id) || []).filter((b) => b.wordIndex !== null && b.wordIndex <= endI && !(hasPower && isGet(b.value))).sort((a, b) => a.wordIndex! - b.wordIndex!);
    if (!fs.length) continue;
    firstSent.push({
      id, round: t.round, num: t.num, answer: t.answer, category: t.category, subcategory: t.subcategory,
      sentenceStartIndex: startI, sentenceEndIndex: endI, wordCount: t.wordCount, sentenceWords: words.slice(startI, endI + 1),
      buzzCount: fs.length, powers: fs.filter((b) => isPower(b.value)).length, gets: fs.filter((b) => isGet(b.value)).length, incorrect: fs.filter((b) => !isCorrect(b.value)).length,
      buzzers: fs.map((b) => ({ player: b.player, team: b.team, value: b.value, wordIndex: b.wordIndex, teamId: b.team ? teamId.get(b.team) ?? null : null, playerId: b.player ? playerId.get(plKey(b.player, b.team || "")) ?? null : null })),
    });
  }
  firstSent.sort((a, b) => (b.buzzCount as number) - (a.buzzCount as number) || (b.powers as number) - (a.powers as number) || (a.id as string).localeCompare(b.id as string));
  files["first_sentence.json"] = firstSent;

  /* ----------------------------- rosters + meta ----------------------------- */
  files["rosters.json"] = Object.fromEntries([...rosters.entries()].map(([t, s]) => [t, [...s].sort()]));

  /* ----------------------------- games (box scores) ----------------------------- */
  // The standard reports read this: a scoreboard, and the game-by-game line
  // behind every team's and player's season totals. Rows carry names as well as
  // ids so a reader doesn't have to join against two other files to render one.
  // Teammates the file didn't name are credited with the whole game (see the
  // players section), so the box score lists them too — otherwise a player
  // charged with a round they sat out has no line anyone could correct.
  const teamPlayers = new Map<string, [string, PL][]>();
  for (const [k, s] of pl) teamPlayers.set(s.team, [...(teamPlayers.get(s.team) || []), [k, s]]);
  const creditedOnly = (rec: (typeof gameRecs)[number], team: string): GPlayer[] => {
    const L = rec.lineups.get(team);
    if (!L || cfg.individual) return [];
    const shown = new Set(rec.players.filter((p) => p.team === team).map((p) => plKey(p.name, team)));
    const out: GPlayer[] = [];
    for (const [k, s] of teamPlayers.get(team) || []) {
      if (shown.has(k) || L.listed.has(k)) continue;
      const fx = L.fixed.get(k);
      const h = fx !== undefined ? fx : L.complete || fixOnly.has(k) ? 0 : L.gameTuh;
      if (h > 0) out.push({ name: s.name, team, tuh: h, powers: 0, gets: 0, incorrect: 0, pts: 0 });
    }
    return out;
  };
  const replays: Record<string, ReplayTossup[]> = {};
  files["games.json"] = gameRecs
    .map((rec) => {
      const id = gameIdOf(rec.round, rec.editionId, rec.teams.map((t) => t.name));
      // Replay team indexes point into the order the file listed teams; the
      // box score's order can differ, so re-point them.
      const remap = (i: number) => (i < 0 ? -1 : rec.teams.findIndex((t) => t.name === rec.teamOrder[i]));
      replays[id] = rec.replay.map((q) => ({
        ...q,
        b: q.b.map(([t, ...rest]) => [remap(t), ...rest] as [number, string | null, number, number | null]),
        ...(q.bn ? { bn: { ...q.bn, t: remap(q.bn.t) } } : {}),
      }));
      const scoreOf = (t: GTeamRow) => t.tuPts + t.bonusPts;
      const teams = rec.teams.map((t) => ({ ...t, score: t.tuPts + t.bonusPts }));
      const top = Math.max(...teams.map(scoreOf));
      const decided = teams.length === 2 || (cfg.individual && teams.length > 1);
      return {
        id,
        round: rec.round,
        ...(rec.editionId ? { editionId: rec.editionId } : {}),
        ...(rec.thrown.length ? { thrown: rec.thrown } : {}),
        // Tossups read in the room, which is what every team in it heard.
        tuh: rec.tuh,
        teams: teams.map((t) => ({
          id: teamId.get(t.name) ?? null,
          name: t.name,
          score: t.score,
          tuPts: t.tuPts,
          bonusPts: t.bonusPts,
          bonusesHeard: t.bonusesHeard,
          ppb: t.bonusesHeard ? Math.round((100 * t.bonusPts) / t.bonusesHeard) / 100 : 0,
          powers: t.powers, gets: t.gets, incorrect: t.incorrect,
          // Only a two-team game has a result to report; anything else is a
          // malformed or one-sided file and is left blank rather than guessed
          // at — except a shootout room, whose result is a place in the room.
          result: !decided ? null : t.result ?? (t.score === top && teams.every((o) => o.score === top) ? "T" : t.score === top ? "W" : "L"),
          ...(t.place !== undefined ? { place: t.place } : {}),
          players: [...rec.players, ...creditedOnly(rec, t.name)]
            .filter((p) => p.team === t.name)
            // Same tossups-heard rule as players.json, so exports match the site.
            .map((p) => {
              const L = rec.lineups.get(t.name);
              if (!L) return p;
              const k = plKey(p.name, t.name), fx = L.fixed.get(k);
              const tuh = fx !== undefined ? fx : p.tuh ? Math.min(p.tuh, L.gameTuh) : L.complete || fixOnly.has(k) ? 0 : L.gameTuh;
              return { ...p, tuh };
            })
            .filter((p) => p.tuh > 0 || p.powers + p.gets + p.incorrect > 0)
            .sort((a, b) => b.pts - a.pts || a.name.localeCompare(b.name))
            .map((p) => ({
              id: playerId.get(plKey(p.name, p.team)) ?? null,
              name: p.name,
              // Sources often list only the players who buzzed, so a blank here
              // means the file didn't say — not that they heard nothing.
              tuh: p.tuh,
              powers: p.powers, gets: p.gets, incorrect: p.incorrect, pts: p.pts,
            })),
        })),
      };
    })
    .sort((a, b) => a.round - b.round || (a.teams[0]?.name || "").localeCompare(b.teams[0]?.name || ""));
  files["replays.json"] = replays;
  files["meta.json"] = {
    setName: cfg.name, setSlug: cfg.slug, scoring: scoring.id, scoringLabel: scoring.label,
    hasPower: scoring.hasPower, hasNeg: scoring.hasNeg, hasBonuses: cfg.hasBonuses,
    // An individual shootout: every "team" here is one player. The client hides
    // the team views and reads room places instead of head-to-head results.
    individual: !!cfg.individual,
    // Games carry Klaxon full buzz logs: klaxon.json holds every press behind
    // each buzz, shown apart from the rest (and only when the viewer wants it).
    hasKlaxon: klaxonGames > 0,
    // Whether per-team/per-player bonus breakdowns exist. False for imports that
    // only expose aggregate bonus conversion (no per-game results), so the client
    // hides team-level PPB while still showing tournament/category bonus stats.
    hasTeamBonuses: bnResults.size > 0,
    // Whether any question carries a tag, so the client only offers the Tags tab
    // and filters once the owner has marked a metadata field as one.
    hasTags: tagTuAcc.size > 0 || bonusTagCount > 0,
    // Nobody has confirmed what this set's metadata fields mean, and there's more
    // than one of them — so the categories below are a guess. Owner-facing.
    needsCategoryMapping: ambiguousMeta,
    numGames: games.length, numTeams: tm.size, numPlayers: pl.size,
    numTossups: tossups.size, numBonuses: cfg.hasBonuses ? bonuses.size : 0,
    rounds: [...new Set([...tossups.values()].map((t) => t.round))].sort((a, b) => a - b),
    // Advisory heuristic: categories that look mislabeled (author initials/names,
    // short codes) rather than real subjects. Shown to owners; never blocks upload.
    categoryWarnings: scanCategoryQuality(tossups),
    // Advisory: packet rounds that don't line up with the rounds games were
    // played in (so their questions can never accumulate buzzes). Owners get a
    // banner and a renumbering tool in Settings.
    roundWarnings: scanRoundAlignment(packets, games),
    // Advisory: bonuses whose difficulty marks can't be right ("medium, easy,
    // easy"), which quietly corrupt every easy/medium/hard figure built on them.
    // Owners get a banner and a per-bonus fixer in Settings.
    bonusDiffWarnings,
    generatedAt: new Date().toISOString(),
  };

  return files;
}

/* ----------------------------- imported (pre-aggregated) bonuses ----------------------------- */
// A bonus whose per-part results are already aggregated by the source (e.g. the
// quizbowlstats bonus index gives per-difficulty conversion + ppb + heard, but
// its per-game pages are too slow to scrape). `got[i]`/`points`/`heard` are
// summed across every edition/mirror that carries the same bonus.
export interface ImportedBonus {
  round: number;
  num: number;
  category: string;            // e.g. "Science - Physics"
  leadin?: string;
  parts: string[];             // part prompts (usually unknown for imports -> "")
  answers: string[];           // answer line per part (HTML), in packet order
  difficultyModifiers: string[]; // per part: "e" | "m" | "h"
  heard: number;
  got: number[];               // per part: hearings that earned it
  points: number;              // total bonus points across all hearings
  // An owner's hand-set category, which wins over the metadata string.
  categoryOverride?: string;
}

// Build bonuses.json / bonuses_detail.json / categories_bonus.json from
// pre-aggregated bonus data, matching the shapes aggregate() emits so the UI is
// identical. Entries with the same round-num (across mirrors) are summed. No
// per-team/per-game breakdown is possible from this data.
export function bonusFilesFromImported(list: ImportedBonus[], virtualCats: VirtualCategory[] = [], metaMap: MetaMap | null = null, catParents: CatParents | null = null): Record<string, unknown> {
  // merge by position id (round-num), summing counts across editions
  const merged = new Map<string, ImportedBonus>();
  for (const b of list) {
    const id = `${b.round}-${b.num}`;
    const m = merged.get(id);
    if (!m) { merged.set(id, { ...b, got: [...b.got] }); continue; }
    // A mirror stored without question text borrows it from one that has it.
    if (!m.leadin && b.leadin) m.leadin = b.leadin;
    if (!m.parts.some(Boolean) && b.parts.some(Boolean)) m.parts = b.parts;
    m.heard += b.heard;
    m.points += b.points;
    for (let i = 0; i < b.got.length; i++) m.got[i] = (m.got[i] || 0) + (b.got[i] || 0);
  }

  const bnSumm: Record<string, unknown>[] = [];
  const bnDetail: Record<string, unknown> = {};
  const catBnSub = new Map<string, CatBnAcc>();
  const orderRows: BonusOrderInput[] = [];
  for (const [id, b] of [...merged.entries()].sort()) {
    // Imported bonus stats carry their category as a raw metadata string.
    const { main, full: sub } = withParent(b.categoryOverride
      ? { main: b.categoryOverride.split(" - ")[0].trim(), full: b.categoryOverride, tags: [] }
      : resolveMeta(b.category, metaMap ?? null), catParents);
    const heard = b.heard;
    const totalPts = b.points;
    const ppb = heard ? Math.round((100 * totalPts) / heard) / 100 : 0;
    const partConv: Record<string, unknown>[] = [];
    const byDiff: Record<string, { answer: string; convPct: number }> = {};
    let cb = catBnSub.get(sub);
    if (!cb) { cb = bnNew(); cb.main = main; catBnSub.set(sub, cb); }
    for (let i = 0; i < b.answers.length; i++) {
      const got = b.got[i] || 0;
      const diff = diffAt(b.difficultyModifiers, i);
      const row = { idx: i, difficulty: diff, difficultyName: diffLabel(diff), answer: b.answers[i] || "", part: b.parts[i] || "", convPct: pct(got, heard), convCount: got };
      partConv.push(row);
      if (!byDiff[diff]) byDiff[diff] = { answer: row.answer, convPct: row.convPct };
      const slot = cb.parts.get(diff) || [0, 0]; slot[0] += got; slot[1] += heard; cb.parts.set(diff, slot);
    }
    cb.main = main; cb.heard += heard; cb.pts += totalPts;
    orderRows.push({
      category: main, subcategory: sub, mods: b.answers.map((_, i) => diffAt(b.difficultyModifiers, i)),
      heard, points: totalPts, got: b.answers.map((_, i) => b.got[i] || 0),
    });
    bnSumm.push({
      id, round: b.round, num: b.num, category: main, subcategory: sub, heard, ppb,
      easyPct: byDiff.e?.convPct ?? null, medPct: byDiff.m?.convPct ?? null, hardPct: byDiff.h?.convPct ?? null,
      easyAnswer: byDiff.e?.answer ?? null, medAnswer: byDiff.m?.answer ?? null, hardAnswer: byDiff.h?.answer ?? null,
      partAnswers: partConv.map((r) => r.answer as string), partPcts: partConv.map((r) => r.convPct as number),
    });
    bnDetail[id] = {
      id, round: b.round, num: b.num, category: main, subcategory: sub, leadin: b.leadin || "",
      parts: b.parts, answers: b.answers, difficultyModifiers: b.difficultyModifiers, heard, ppb, totalPts, partConv, results: [],
    };
  }
  const bnAbsorbed = absorbedSubs(virtualCats, catBnSub.keys());
  const bnTree = buildCategoryTree<CatBnAcc>(withoutAbsorbed(catBnSub, bnAbsorbed), bnNew, bnAdd, bnFin);
  for (const v of [...virtualCats].reverse()) {
    const node = buildVirtualNode<CatBnAcc>(v.name, virtualMembers(v), catBnSub, bnNew, bnAdd, bnFin);
    if (node) bnTree.unshift(node);
  }
  return {
    "bonuses.json": bnSumm, "bonuses_detail.json": bnDetail, "categories_bonus.json": bnTree,
    "categories_bonus_overall.json": bnFin(sumAll(catBnSub, bnNew, bnAdd)),
    "bonus_orders.json": bonusOrderFile(orderRows),
  };
}
