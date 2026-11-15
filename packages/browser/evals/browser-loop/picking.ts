/**
 * Candidates for the picking questions, and a local ranker for them.
 *
 * Most answers a browser task needs are already on the page, and most values a form needs are
 * already in the goal. Both can therefore be chosen rather than written, which is what keeps a
 * generating model out of the loop: Stagehand's `extract()` work reports 37 of 75 extractions
 * finishing with no language model at all on that basis, and its `act()` work grounds a typed
 * value by requiring it to be a span of the instruction.
 *
 * Ranking is BM25 against the goal, the way Stagehand shortlists a long candidate view, so a page
 * with hundreds of lines still produces a question small enough to answer well.
 */

/** `role: name`, `heading level=2: name`, and the trailing state a control's line carries. */
const ROLE_PREFIX = /^[a-z][a-z]*(?: level=\d+)?: /u;
const VALUE_SUFFIX = / value=(.*)$/u;
const TRIM_EDGES = /^[\s"'`([{.,;:!?]+|[\s"'`)\]}.,;:!?]+$/gu;
/** Worth offering on its own: anything holding a digit, or a code-like run of capitals. */
const DISTINCTIVE = /\d|^[A-Z][A-Z0-9-]{2,}$/u;
const MAX_CANDIDATE = 200;

function trimEdges(value: string): string {
  return value.replace(TRIM_EDGES, "").trim();
}

/**
 * Every string on these pages that could be copied verbatim as an answer: each line with its role
 * prefix removed, each control's value, and each distinctive word inside a line.
 */
export function pageCandidates(texts: string[]): string[] {
  const candidates = new Set<string>();
  for (const text of texts)
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      if (!line) continue;
      const value = line.match(VALUE_SUFFIX)?.[1];
      const stripped = trimEdges(line.replace(ROLE_PREFIX, "").replace(VALUE_SUFFIX, ""));
      for (const entry of [stripped, value ? trimEdges(value) : ""])
        if (entry && entry.length <= MAX_CANDIDATE) candidates.add(entry);
      for (const word of stripped.split(/\s+/u)) {
        const token = trimEdges(word);
        if (token && token.length <= 60 && DISTINCTIVE.test(token)) candidates.add(token);
      }
    }
  return [...candidates];
}

/**
 * Values a field could be filled with that the goal itself supplies: quoted spans first, because a
 * goal that quotes a value means that value, then its distinctive words.
 */
export function goalCandidates(goal: string): string[] {
  const candidates = new Set<string>();
  for (const [, quoted] of goal.matchAll(/["'“”']([^"'“”']{1,200})["'“”']/gu)) {
    const value = quoted?.trim();
    if (value) candidates.add(value);
  }
  for (const word of goal.split(/\s+/u)) {
    const token = trimEdges(word);
    if (token && token.length <= 60 && DISTINCTIVE.test(token)) candidates.add(token);
  }
  return [...candidates];
}

/**
 * Dropped from a query before ranking. A candidate list is a corpus of one-line documents where
 * almost every term appears exactly once, so inverse document frequency cannot separate "the"
 * from "reference" and a goal's filler words would outrank the word it is actually about.
 */
const STOPWORDS = new Set(
  (
    "a an and are as at be by for from has in is it its of on or that the this to was what when " +
    "which who with find get return exact exactly answer json page site"
  ).split(" "),
);

function terms(text: string, dropStopwords = false): string[] {
  const words = text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  return dropStopwords ? words.filter((word) => !STOPWORDS.has(word)) : words;
}

/** BM25 over the candidates as the corpus, so ranking needs no model and no network. */
export function rank(candidates: string[], query: string, limit: number): string[] {
  if (candidates.length <= limit) return candidates;
  const documents = candidates.map((candidate) => terms(candidate));
  const lengths = documents.map((document) => document.length);
  const average = lengths.reduce((total, length) => total + length, 0) / (documents.length || 1);
  const frequency = new Map<string, number>();
  for (const document of documents)
    for (const term of new Set(document)) frequency.set(term, (frequency.get(term) ?? 0) + 1);
  const k1 = 1.5;
  const b = 0.75;
  const scored = candidates.map((candidate, index) => {
    const document = documents[index]!;
    let score = 0;
    for (const term of new Set(terms(query, true))) {
      const occurrences = document.filter((word) => word === term).length;
      if (!occurrences) continue;
      const documents_ = frequency.get(term) ?? 0;
      const idf = Math.log(1 + (candidates.length - documents_ + 0.5) / (documents_ + 0.5));
      score +=
        (idf * (occurrences * (k1 + 1))) /
        (occurrences + k1 * (1 - b + (b * document.length) / (average || 1)));
    }
    return { candidate, score, index };
  });
  return scored
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, limit)
    .map((entry) => entry.candidate);
}
