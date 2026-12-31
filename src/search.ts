// Looking for words in files, on the computer or in the browser that has their text.
// The words somebody looks for and what's in the files never leave it. An AI folder's
// text is a few megabytes, and going through that takes a few thousandths of a second, so there's
// no index to keep up to date. Nothing here needs Node: Pail's web app uses the same.

export interface Doc {
  path: string;
  text: string;
}
export interface Line {
  /** Counted from 1. */
  n: number;
  text: string;
  /** Where in it the words are: from and to. */
  marks: [from: number, to: number][];
}
export interface Found<T extends Doc> {
  doc: T;
  score: number;
  /** The lines that say most, in the order they come in the file. None if it's only the name. */
  lines: Line[];
  /** How many lines there are with one of the words, as far as was looked. */
  count: number;
}

const MOST_LINES = 3;
const LINE_CHARS = 240;
/** Of a file that's nearly all lines with one of the words, the first so many are looked at. */
const MOST_HITS = 2_000;
/** A file that's all one line is looked through in pieces like this, and only the one with the word in it is marked. */
const PIECE = 4_000;
const MOST_TERMS = 12;
/** A longer one is looked for by its start. */
const MOST_TERM = 100;

/** Capitals and accents don't matter. Each letter keeps its place as long as `fold` of one letter is one letter; `marksIn` puts right what isn't. */
const fold = (text: string) => (/[^\0-\x7f]/.test(text) ? text.normalize("NFD").replace(/\p{M}/gu, "") : text).toLowerCase();
const folded = new WeakMap<Doc, { text: string; path: string; length: number }>();
const foldedOf = (doc: Doc) => {
  const known = folded.get(doc);
  if (known) return known;
  const made = { text: fold(doc.text), path: fold(doc.path), length: doc.text.length };
  folded.set(doc, made);
  return made;
};

/** Words, and what's between quotes as one. */
export function termsOf(query: string) {
  const terms = [...query.matchAll(/["“”„]([^"“”„]+)["“”„]|(\S+)/g)].map((m) => fold((m[1] ?? m[2]!).trim()).slice(0, MOST_TERM)).filter((t) => t && /[\p{L}\p{N}\p{S}\p{P}]/u.test(t));
  return [...new Set(terms)].slice(0, MOST_TERMS);
}

const isLetter = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

/** How often a word is in a text. A whole word counts for more than the start of one, and that for more than a piece of one. */
function weigh(text: string, term: string) {
  let sum = 0;
  let n = 0;
  for (let i = text.indexOf(term); i >= 0 && n < 200; i = text.indexOf(term, i + term.length), n++) {
    const starts = !isLetter(text[i - 1]) || !isLetter(term[0]);
    const ends = !isLetter(text[i + term.length]) || !isLetter(term.at(-1));
    sum += starts && ends ? 1 : starts ? 0.7 : 0.25;
  }
  return sum;
}

/** Where the words are in a line as it's written. */
function marksIn(line: string, terms: readonly string[]): Line["marks"] {
  // Fold letter by letter, to know where each came from.
  let plain = "";
  const from: number[] = [];
  let at = 0;
  for (const letter of line) {
    const f = fold(letter);
    for (let i = 0; i < f.length; i++) from.push(at);
    plain += f;
    at += letter.length;
  }
  from.push(line.length);
  const marks: Line["marks"] = [];
  for (const term of terms) for (let i = plain.indexOf(term); i >= 0; i = plain.indexOf(term, i + term.length)) marks.push([from[i]!, from[i + term.length] ?? line.length]);
  marks.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const joined: Line["marks"] = [];
  for (const m of marks) {
    const last = joined.at(-1);
    if (last && m[0] <= last[1]) last[1] = Math.max(last[1], m[1]);
    else joined.push([...m]);
  }
  return joined;
}

/** Of a very long line, the piece with the first of the words. The rest of it isn't shown anyway. */
function around(line: string, terms: readonly string[]) {
  if (line.length <= PIECE) return { piece: line, isStart: true, isEnd: true };
  for (let at = 0; ; at += PIECE - 2 * MOST_TERM) {
    const piece = line.slice(at, at + PIECE);
    const isEnd = at + PIECE >= line.length;
    const plain = fold(piece);
    if (isEnd || terms.some((t) => plain.includes(t))) return { piece, isStart: at === 0, isEnd };
  }
}

/** A line as it's shown: a long one is cut around the first of the words. */
function shownOf(line: string, terms: readonly string[]): Pick<Line, "text" | "marks"> {
  const { piece, isStart, isEnd } = around(line, terms);
  const { text, marks } = cut(piece, marksIn(piece, terms));
  const before = !isStart && !text.startsWith("…") ? "…" : "";
  return { text: `${before}${text}${!isEnd && !text.endsWith("…") ? "…" : ""}`, marks: before ? marks.map(([a, b]) => [a + 1, b + 1]) : marks };
}

function cut(text: string, marks: Line["marks"]): Pick<Line, "text" | "marks"> {
  const lead = text.length - text.trimStart().length;
  if (text.length - lead <= LINE_CHARS) return { text: text.slice(lead).trimEnd(), marks: marks.map(([a, b]) => [a - lead, b - lead]) };
  const start = Math.max(lead, Math.min((marks[0]?.[0] ?? 0) - LINE_CHARS / 3, text.length - LINE_CHARS)) | 0;
  const before = start > lead ? "…" : "";
  const shown = text.slice(start, start + LINE_CHARS).trimEnd();
  return { text: `${before}${shown}${start + LINE_CHARS < text.length ? "…" : ""}`, marks: marks.filter(([a, b]) => a >= start && b <= start + shown.length).map(([a, b]) => [a - start + before.length, b - start + before.length]) };
}

function linesOf(doc: Doc, terms: readonly string[]) {
  const lines = foldedOf(doc).text.split("\n");
  const hits: { i: number; worth: number }[] = [];
  for (const [i, line] of lines.entries()) {
    const n = terms.filter((t) => line.includes(t)).length;
    // A heading says what the rest is about.
    if (n > 0 && hits.push({ i, worth: n * 2 + (/^\s*#{1,6}\s/.test(line) ? 1 : 0) }) >= MOST_HITS) break;
  }
  const best = hits.toSorted((a, b) => b.worth - a.worth || a.i - b.i).slice(0, MOST_LINES).sort((a, b) => a.i - b.i);
  if (best.length === 0) return { lines: [], count: 0 };
  const own = doc.text.split("\n");
  return { count: hits.length, lines: best.map(({ i }): Line => ({ n: i + 1, ...shownOf(own[i]!.replace(/\r$/, ""), terms) })) };
}

export interface Results<T extends Doc> {
  found: Found<T>[];
  total: number;
  /** Nothing had all of the words, so these have some of them, or the start of them. */
  isNear: boolean;
}

/** The files with all of the words in them or in their name, the best first. */
export function search<T extends Doc>(docs: readonly T[], query: string, most = 20): Results<T> {
  const terms = termsOf(query);
  if (terms.length === 0) return { found: [], total: 0, isNear: false };
  const exact = rank(docs, terms, true);
  if (exact.length > 0) return { found: withLines(exact, terms, most), total: exact.length, isNear: false };
  // "invoices" finds "invoice", and somebody who remembers three words of four finds it too.
  const stems = [...new Set(terms.flatMap((t) => t.split(/\s+/)).map((t) => (/^\p{L}{5,}$/u.test(t) ? t.slice(0, Math.max(4, t.length - 2)) : t)))].slice(0, MOST_TERMS);
  const near = rank(docs, stems, true);
  const some = near.length > 0 ? near : rank(docs, stems, false);
  return { found: withLines(some, stems, most), total: some.length, isNear: true };
}

const withLines = <T extends Doc>(ranked: { doc: T; score: number }[], terms: readonly string[], most: number) => ranked.slice(0, most).map((r): Found<T> => ({ ...r, ...linesOf(r.doc, terms) }));

function rank<T extends Doc>(docs: readonly T[], terms: readonly string[], isAll: boolean) {
  const average = docs.reduce((n, d) => n + foldedOf(d).length, 0) / docs.length || 1;
  const all = docs.map((doc) => {
    const { text, path, length } = foldedOf(doc);
    const name = path.slice(path.lastIndexOf("/") + 1);
    return { doc, length, inText: terms.map((t) => weigh(text, t)), inPath: terms.map((t) => weigh(name, t) * 2 + weigh(path, t)) };
  });
  // A word that's in few files says more than one that's in all of them.
  const rare = terms.map((_, i) => Math.log(1 + docs.length / (1 + all.filter((d) => d.inText[i]! + d.inPath[i]! > 0).length)));
  return all
    .filter((d) => (isAll ? terms.every((_, i) => d.inText[i]! + d.inPath[i]! > 0) : terms.some((_, i) => d.inText[i]! + d.inPath[i]! > 0)))
    .map((d) => ({
      doc: d.doc,
      // The usual formula (BM25): the tenth time adds less than the second, and a long file has more of everything.
      score: terms.reduce((n, _, i) => n + rare[i]! * ((d.inText[i]! * 2.2) / (d.inText[i]! + 1.2 * (0.25 + (0.75 * d.length) / average)) + d.inPath[i]! * 1.5), 0),
    }))
    .sort((a, b) => b.score - a.score || (a.doc.path < b.doc.path ? -1 : 1));
}

// ── Which files have text in them ─────────────────────────────────────────

/** Up to this. Bigger is data, and nobody reads it. */
export const MOST_TEXT_BYTES = 1024 * 1024;
const NOT_TEXT = /\.(png|jpe?g|gif|webp|heic|avif|bmp|ico|tiff?|psd|mp[34]|m4[av]|mov|avi|mkv|webm|wav|flac|ogg|opus|aac|zip|gz|tgz|bz2|xz|7z|rar|zst|jar|war|exe|dll|so|dylib|bin|o|a|class|pyc|wasm|woff2?|ttf|otf|eot|pdf|docx?|xlsx?|pptx?|odt|ods|odp|sqlite3?|db|mdb|parquet|npy|pt|onnx|safetensors|gguf|iso|dmg|pkg|deb|rpm|apk)$/i;
/** Whether it's worth opening to see if there's text in it. */
export const mayHaveText = (f: { path: string; bytes: number }) => f.bytes > 0 && f.bytes <= MOST_TEXT_BYTES && !NOT_TEXT.test(f.path);

export function textIn(bytes: Uint8Array): string | null {
  if (bytes.subarray(0, 8192).includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}
