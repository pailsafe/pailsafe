// Carrying on where the last session stopped. The Claude Code plugin writes down
// what each session was asked and where it got to, and gives that to the next one
// that starts in the same project. The record is on this computer, for whichever
// AI comes next here. If the computer is connected to an AI folder, it's put there
// too, encrypted like everything else, as one note for each project, so it's also
// there on the owner's other computers.
//
// Nobody has to remember to write it: it's made of what was said, without asking a
// model for anything. An AI can leave a better one in its own words (`leaveNote`).
// The note is the owner's: what they change or delete in it stays that way.

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createFolderClient, parseFolderKey, type FolderFile } from "./ai-folder";
import { configDir, folderKey, isScripted, Problem, server, stateDir } from "./config";
import { concat, contentHashOf, utf8 } from "./crypto";
import { git as askGit, withoutFilters } from "./git";
import { keep, kept, pause } from "./keep";
import { alone, beingChanged } from "./save";
import { PailApiError, safeName, safePath } from "./upload";

/** How long it has to be quiet before a note goes to Pail while a session goes on, and the least time between two: each is a version that's kept for a while. */
const QUIET_MS = Number(process.env.PAIL_NOTES_QUIET_MS ?? 2 * 60_000);
const APART_MS = Number(process.env.PAIL_NOTES_APART_MS ?? 15 * 60_000);
/** A session that starts doesn't wait longer than this for notes from elsewhere, and somebody who asks for them no longer than this. */
const PATIENCE_MS = 4_000;
const ASKED_PATIENCE_MS = 30_000;
const SEND_MS = 2 * 60_000;
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const MOST_SESSIONS = 8;
/** Of those somebody took out, so no computer puts them back. */
const MOST_GONE = 40;
/** What a new session is given: enough to go on, and little enough to read every time. Of the last one, and of all of them. */
const MOST_OF_LAST = 3_500;
const MOST_GIVEN = 6_000;

// ── Off and on ────────────────────────────────────────────────────────────

const offPath = () => join(configDir(), "notes-off");
const notesDir = () => join(stateDir(), "notes");
const exists = async (path: string) => (await stat(path).catch(() => null)) !== null;

/** On unless their owner turned them off (the plugin's guard.mjs looks for that file too). An AI that's run by a script gets no notes and leaves none, unless the script asks with PAIL_NOTES=on. */
async function notesAreOn() {
  if (await exists(offPath())) return false;
  return process.env.PAIL_NOTES ? process.env.PAIL_NOTES === "on" : !isScripted();
}

export async function turnNotes(on: boolean) {
  if (on) {
    await rm(offPath(), { force: true });
    return "Sessions leave a note for the next one again.";
  }
  await keep(offPath(), "While this file is here, the Pail plugin leaves no notes. To have them again: npx pailsafe notes on\n");
  for (const f of await readdir(notesDir()).catch(() => [])) {
    if (f.endsWith(".json")) await alone(join(notesDir(), f), () => rm(join(notesDir(), f), { force: true }));
  }
  return "Sessions leave no more notes, and aren't given any. What was noted on this computer is deleted. Notes in your AI folder stay until you delete them in Pail.";
}

// ── Which project it is ───────────────────────────────────────────────────

/** Only ever looks, and takes no lock that somebody's commit would have to wait for. Empty if Git isn't there or says no. One that's too slow is an error: the answer would be a different project. */
const git = async (folder: string, ...args: string[]) => {
  const { out, trouble } = await askGit(folder, args);
  if (trouble === "too slow") throw new Error("Git took too long");
  return trouble ? "" : out.trimEnd();
};
const lines = (text: string) => text.split(/\r?\n/);
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** A path, as a name that's the same on every computer and can be a file in Pail. */
function nameOf(path: string) {
  const plain = path
    .normalize("NFC")
    .toLowerCase()
    .replace(/(^|\/)([a-z]):/, "$1$2")
    .replace(/[<>:"|?*]/g, "_");
  const name = safePath(plain) ?? "_";
  return name.length <= 180 ? name : `${wellFormed(name.slice(0, 150)).replace(/[/ .]+$/, "")}-${sha256(name).slice(0, 8)}`;
}

/** Where a repository is kept, without who signs in there and how. Null if that isn't an address, but a folder. */
export function nameOfAddress(remote: string) {
  const m = /^[a-z][\w+.-]*:\/\/(?:[^/]*@)?([^/:@]+)(?::\d+)?\/+([^?#]+)/i.exec(remote) ?? /^(?:[^/:\\]*@)?([^/:@\\]{2,}):(?!\/\/)\/*([^?#]+)$/.exec(remote);
  // What's left of a sign-in that isn't written as it should be.
  if (!m || /@/.test(m[2]!)) return null;
  return nameOf(`${m[1]}/${m[2]!.replace(/\/+$/, "").replace(/\.git$/i, "")}`);
}

const real = (path: string) => realpath(path).catch(() => path);
/** Where a folder is in the person's home folder: "" for that itself, null if it's somewhere else. Git says where things really are, and a home folder can have another name than that: a link, or a short one on Windows. */
async function inHome(folder: string) {
  for (const [home, at] of [[homedir(), folder], [await real(homedir()), await real(folder)]] as const) {
    const path = relative(home, at);
    if (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path)) return path;
  }
  return null;
}

interface Project {
  /** The same on every computer: the address its Git repository is kept at, or else where it is in the person's home folder. */
  name: string;
  /** Its folder on this computer. */
  folder: string;
}

export async function projectOf(path: string): Promise<Project> {
  const at = resolve(path);
  const byPlace = async (folder: string) => {
    const place = await inHome(folder);
    return place === "" ? "home folder" : nameOf(place ?? `outside home/${await real(folder)}`);
  };
  const [top = "", common = ""] = lines(await git(at, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"));
  // Some people keep their home folder in Git, for their settings. That doesn't make it one project.
  if (!top || (await inHome(top)) === "") return { name: await byPlace(at), folder: at };
  // A worktree belongs to the repository it was made from.
  const main = basename(common) === ".git" ? dirname(common) : top;
  return { name: nameOfAddress(await git(at, "config", "--get", "remote.origin.url")) ?? (await byPlace(resolve(main))), folder: resolve(top) };
}

/** What has changed in its Git repository, and the last few commits. */
async function gitState(folder: string) {
  const filters = await withoutFilters(folder);
  if (!filters) return undefined;
  const [status, log] = await Promise.all([git(folder, ...filters, "status", "--porcelain", "--branch", "--ignore-submodules=dirty"), git(folder, "log", "-3", "--format=%h %s")]).catch(() => ["", ""] as const);
  if (!status) return undefined;
  const [head = "", ...changed] = lines(status);
  const files = changed.map((l) => l.slice(3));
  const some = `${files.slice(0, 12).join(", ")}${files.length > 12 ? ` and ${files.length - 12} more` : ""}`;
  const branch = head.replace(/^## (No commits yet on )?/, "").replace(/\.\.\..*$/, "");
  return plain([`Branch ${branch}, ${files.length ? `not committed: ${some}` : "everything committed"}.`, ...(log ? [`Last commits: ${lines(log).join("; ")}`] : [])].join("\n"), 2_000);
}

// ── What's written down ───────────────────────────────────────────────────

/** What follows "password:" when nobody's giving one away: a type, or how it stands with it. */
const ORDINARY = "(?:string|str|number|int|integer|bool|boolean|null|none|nil|undefined|true|false|void|any|unknown|object|text|char|varchar|bytes?|required|optional|missing|invalid|expired|wrong|empty|stored|saved|kept|set|used|from|with|when|what|where|which|this|that|your|must|should|will|needs|await|new|async|function)";
/** In quotes, all of it. Otherwise up to a space. */
const QUOTED = ['"', "'", "`"].map((q) => `${q}(?!${ORDINARY}${q})[^${q}\\n]{4,}${q}`).join("|");
const VALUE = `(?!\\[)(?:${QUOTED}|(?!${ORDINARY}(?![\\w!@#$%^&*+=~/-]|\\.\\S)|process\\.env|import\\.meta|os\\.(?:environ|getenv)|\\$[{(]|[\\w.$]{1,80}\\([^()\\n]{0,80}\\))[^\\s"'\`,;()[\\]{}<>|]{4,})`;
/** An option's value, whatever it is. */
const GIVEN = `(?:"[^"\\n]+"|'[^'\\n]+'|[^\\s"'\`]+)`;
const NAMES = "(?:password|passwd|passphrase|passcode|passwort|kennwort|contrase[nñ]a|mot de passe|senha|wachtwoord|secret|token|credentials?|(?:api|access|private|signing|encryption|secret|auth)[-_ ]?key)";
/** The name of a setting, by its words. */
const SETTING = "(?:[A-Z0-9]{1,40}_){0,8}(?:PASS|PASSWORD|PASSPHRASE|PWD|SECRET|TOKEN|KEY|CREDENTIALS?|AUTH|DSN)(?:_[A-Z0-9]{1,40}){0,8}";
const after = (before: string, value: string, flags = "g"): [RegExp, string] => [new RegExp(`(${before})${value}`, flags), "$1[hidden]"];
/** What opens something, in the shapes it's known by. Every AI its owner has will read the note. */
const SECRETS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g, "[a private key]"],
  [/\b(pailup|pailai|pailagent)[._][\w.-]{20,}/g, "[a Pail key]"],
  [/\b(sk|pk|rk|whsec)[-_][\w-]{16,}/g, "[a key]"],
  [/\b(gh[opsur]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|npm_\w{20,}|xox[a-z]-[\w-]{10,}|A(?:KIA|SIA)[0-9A-Z]{16}|AIza[\w-]{30,}|ya29\.[\w-]{20,}|hf_\w{20,}|SG\.[\w-]{16,}\.[\w-]{16,}|AGE-SECRET-KEY-1\w{20,}|0x[0-9a-fA-F]{64})(?![\w-])/g, "[a key]"],
  [/\beyJ[\w-]{10,2000}\.[\w-]{10,}(?:\.[\w-]*)?/g, "[a token]"],
  [/(https:\/\/hooks\.slack\.com\/|https:\/\/(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks\/)[^\s"'`)>]+/g, "$1[hidden]"],
  // Up to the last @, because a password can have one too.
  [/(:\/\/[^\s/:@]{0,200}:)[^\s/"'`<>]+@/g, "$1[hidden]@"],
  [/(\/connect#)[\w-]+/g, "$1[hidden]"],
  [/(\bauthorization["'`]?\s*[:=]\s*["'`]?(?:\w+ +)?)[^\s"'`]{6,}/gi, "$1[hidden]"],
  [/(\bbearer +)(?=\S*\d)[\w.~+/=-]{12,}/gi, "$1[hidden]"],
  // Given to a program, each in its own way.
  [/(\bcurl\b[^\n]{0,300}?\s(?:-u|--user)[ =]?["'`]?[^\s:"'`]{1,100}:)[^\s"'`]+/g, "$1[hidden]"],
  after("\\b(?:mysql\\w*|mariadb[\\w-]*)\\b[^\\n|;&]{0,200}?\\s-p", GIVEN),
  after("\\b(?:sshpass\\b[^\\n|;&]{0,20}?\\s-p|mongo\\w*\\b[^\\n|;&]{0,200}?\\s-p|redis-cli\\b[^\\n|;&]{0,200}?\\s-a) ?", GIVEN),
  after("(?:^|\\s)--?(?:pass|password|passwd|passphrase|token|secret|api-?key|access-?key|private-?key)[ =]", `(?!-)${GIVEN}`, "gi"),
  // As settings are written: DB_PASS=…, STRIPE_KEY=…, SECRET_KEY_BASE: …
  after(`\\b${SETTING}["'\`]? ?= ?`, VALUE),
  after(`\\b(?=[A-Z0-9]{1,60}_)${SETTING}["'\`]? ?: ?`, VALUE),
  after("\\b(?:[a-z0-9]{1,40}_){0,5}(?:pass|pwd)=", VALUE, "gi"),
  // As somebody says it: "password: …", "**Password:** …", "the password is: …", "the password is …", and in a table.
  after(`${NAMES}["'\`]?[*_]{0,2}\\s{0,3}(?:is\\s{0,3})?(?:=>|[=:]{1,2})[*_]{0,2}\\s{0,3}`, VALUE, "gi"),
  after(`\\b${NAMES}[*_]{0,2} is `, `(?!\\[)(?:"[^"\\n]{4,}"|'[^'\\n]{4,}'|\`[^\`\\n]{4,}\`|(?=\\S{0,200}[\\d!@#$%^&*])[^\\s"'\`,;]{6,})`, "gi"),
  after(`\\|[^|\\n]{0,60}?${NAMES}[ *_\`]{0,5}\\|[ *_\`]{0,5}`, "(?!\\[)(?=[^\\s|]{0,200}[\\d!@#$%^&])[^\\s|`]{4,}", "gi"),
];
export const withoutSecrets = (text: string) => SECRETS.reduce((t, [shape, instead]) => t.replace(shape, instead), text);

/** Half of a character that takes two, as cutting a text can leave it, isn't one a model would take. */
const wellFormed = (text: string) => text.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "");
const clip = (text: string, most: number) => (text.length <= most ? text : `${wellFormed(text.slice(0, most)).trimEnd()} …`);

/** What somebody said, as it can go in a note: no longer than this, without secrets, and without headings, because those divide the note. */
export function plain(text: string, most: number) {
  // Something enormous is cut down first, between two words, so half a secret doesn't pass for something else.
  const room = most * 4;
  const between = Math.max(text.lastIndexOf(" ", room), text.lastIndexOf("\n", room));
  // Not every language has spaces.
  const cut = text.length <= room ? text : text.slice(0, between > room / 2 ? between : room);
  const said = withoutSecrets(wellFormed(cut).replace(/\r\n?/g, "\n").trim())
    .replace(/^ {0,3}#{1,6}[ \t](.*)$/gm, (_, heading: string) => `**${heading.trim()}**`)
    .replace(/^(?=##)/gm, " ");
  return clip(said, most);
}

interface Session {
  id: string;
  ai: string;
  /** Where it was at work, which may be further on than where it started. */
  folder: string;
  /** When something was last said in it, by either. Nothing in it is newer. */
  at: string;
  /** What the person asked for: the first thing, and the last few. */
  asked: { at: string; text: string }[];
  /** The last thing the AI said. */
  said?: string;
  saidAt?: string;
  /** What it wrote for whoever comes next. */
  note?: string;
  notedAt?: string;
  git?: string;
  ended?: boolean;
  /** What somebody made of it in Pail, and which edit that was. Whatever the session has to add goes after it. */
  changed?: string;
  seen?: string;
  /** What was last put in Pail: its `at` then, in which AI folder, the version that had it, and whether that was looked at again since. */
  sent?: { at: string; to: string; version: string; isChecked: boolean };
}
/** A project's sessions on this computer. */
interface Journal {
  project: string;
  sessions: Session[];
  sentAt?: string;
  /** Why the last try to put it in Pail failed, if Pail said no. */
  problem?: { status?: number; message: string; to?: string };
}

const journalPath = (project: string) => join(notesDir(), `of-${sha256(project).slice(0, 16)}.json`);
const sendingPath = (project: string) => `${journalPath(project)}.sending`;
async function read(project: string): Promise<Journal> {
  try {
    return JSON.parse((await kept(journalPath(project))) ?? "") as Journal;
  } catch {
    // None yet, or damaged. It's only a record of what was said, so a new one starts.
    return { project, sessions: [] };
  }
}
const change = (project: string, how: (j: Journal) => void) =>
  alone(journalPath(project), async () => {
    // Turned off while something was still on its way here.
    if (await exists(offPath())) return;
    const journal = await read(project);
    how(journal);
    journal.sessions = latest(journal.sessions, (s) => Date.parse(s.at), MOST_SESSIONS);
    await keep(journalPath(project), JSON.stringify(journal));
  });
const latest = <T extends { id: string }>(all: readonly T[], at: (one: T) => number, most: number) =>
  all
    .filter((one) => Date.now() - at(one) < KEEP_MS)
    .sort((a, b) => at(b) - at(a) || (a.id < b.id ? 1 : -1))
    .slice(0, most);

const saysSomething = (s: Session) => Boolean(s.note ?? s.said ?? s.changed);
const waiting = (j: Journal, { to, holds }: Place) => j.sessions.filter((s) => holds(s) && saysSomething(s) && (s.sent?.at !== s.at || s.sent.to !== to || !s.sent.isChecked));

// ── The note ──────────────────────────────────────────────────────────────
//
// Several computers write to it, and its owner can change it, and any of them may
// have looked at it a moment too early. So its last line has a fingerprint of each
// session as its own computer wrote it. A session that no longer matches was changed
// by hand, and one that's only in that line was taken out by hand. One that isn't in
// it at all was never seen by whoever saved the note, and that's no reason to drop it.

/** One session, as a note has it. */
interface Copy {
  id: string;
  ai: string;
  computer: string;
  at: number;
  /** Null if somebody took it out. */
  body: string | null;
  /** The fingerprint of what its computer wrote. */
  written: string;
  /** The edit by hand that its computer has taken in. */
  seen?: string;
}
interface Note {
  copies: Copy[];
  /** What somebody wrote in it besides. */
  own: Copy;
}
type Marks = Map<string, Pick<Copy, "at" | "written" | "seen">>;

const HEADING = /^(.+) on (.+), (\d{4}-\d\d-\d\d) (\d\d:\d\d) UTC \(([\w-]+)\)$/;
const ABOUT_NOTE = "Where each AI got to in this project, the last one first. The Pail plugin keeps this up to date. What you change or delete here stays that way.";
const LAST_LINE = /\n*<!-- This line is how Pail knows what was changed by hand\. (\w+)((?: [\w-]+=\w+@\w+(?:\+\w+)?)*) -->\s*$/;
const minute = (when: number) => new Date(when).toISOString().slice(0, 16).replace("T", " ");
const whoAndWhen = (s: Copy) => `${s.ai} on ${s.computer}, ${minute(s.at)} UTC`;
const thisComputer = () => safeName(hostname().replace(/\.local$/, "")) || "this computer";

const NOTHING = "none";
const printOf = (body: string | null) => (body === null ? NOTHING : sha256(body).slice(0, 12));
const byHand = (c: Copy) => c.written !== printOf(c.body);
/** Which edit it is: what was made of what. */
const editOf = (c: Copy) => printOf(`${c.written}\n${printOf(c.body)}`);
const ownText = (body: string | null, mark?: { at: number; written: string }): Copy => ({ id: "own", ai: "", computer: "", at: 0, written: NOTHING, ...mark, body });
const empty = (): Note => ({ copies: [], own: ownText(null) });

function copyOf(s: Session): Copy {
  const body = [
    ...(s.changed ? [s.changed] : []),
    ...(s.changed && !s.said && !s.note ? [] : [[`Folder: ${s.folder}`, ...(s.git ? [s.git] : [])].join("\n")]),
    ...(s.asked.length ? [`**Asked**\n\n${s.asked.map((a) => `- ${a.text}`).join("\n")}`] : []),
    ...(s.note ? [`**Its note**\n\n${s.note}`] : []),
    ...(s.said ? [`**${s.note ? "The last thing it said" : "Where it got to"}**\n\n${s.said}`] : []),
  ]
    .join("\n\n")
    .trim();
  return { id: s.id, ai: s.ai, computer: thisComputer(), at: Date.parse(s.at), body, written: printOf(body), seen: s.seen };
}

/** What there is to read in it. */
const textOf = (project: string, { copies, own }: Note) =>
  [`# Notes on ${project}`, ABOUT_NOTE, ...(own.body ? [own.body] : []), ...copies.filter((c) => c.body !== null).map((c) => `## ${whoAndWhen(c)} (${c.id})\n\n${c.body}`)].join("\n\n");
function write(project: string, note: Note) {
  const text = textOf(project, note);
  const marks = [note.own, ...note.copies].map((c) => ` ${c.id}=${c.written}@${c.at.toString(36)}${c.seen ? `+${c.seen}` : ""}`).join("");
  return `${text}\n\n<!-- This line is how Pail knows what was changed by hand. ${printOf(text)}${marks} -->\n`;
}

const asLines = (text: string) => text.replace(/\r\n?/g, "\n");
function marksIn(text: string): Marks | null {
  const line = LAST_LINE.exec(asLines(text));
  return line && new Map([...line[2]!.matchAll(/ ([\w-]+)=(\w+)@(\w+)(?:\+(\w+))?/g)].map(([, id, written, at, seen]) => [id!, { written: written!, at: parseInt(at!, 36), seen }]));
}
/** `marks`: what its last line says or, if whoever changed it dropped that, what the version they had in front of them says. */
function readBack(whole: string, marks: Marks): Note & { isByHand: boolean } {
  const text = asLines(whole).replace(LAST_LINE, "");
  const [head = "", ...parts] = text.split(/^## /m);
  const own = [head.replace(/^# Notes on .*$/m, "").replace(ABOUT_NOTE, "").trim()];
  const copies = new Map<string, Copy>();
  for (const part of parts) {
    const [first = "", ...rest] = part.split("\n");
    const m = HEADING.exec(first.trim());
    // Without a mark, all that's known is the minute. It counts as the whole of it.
    if (m) copies.set(m[5]!, { written: "", at: Date.parse(`${m[3]}T${m[4]}:59.999Z`), ...marks.get(m[5]!), id: m[5]!, ai: m[1]!, computer: m[2]!, body: rest.join("\n").trim() || null });
    else own.push(`## ${part.trim()}`);
  }
  for (const [id, mark] of marks) if (id !== "own" && !copies.has(id)) copies.set(id, { ...mark, id, ai: "", computer: "", body: null });
  return { copies: [...copies.values()], own: ownText(own.filter(Boolean).join("\n\n") || null, marks.get("own")), isByHand: LAST_LINE.exec(asLines(whole))?.[1] !== printOf(text) };
}

/** In how many sessions two versions differ. */
function differences(a: string, b: string) {
  const [x, y] = [a, b].map((text) => new Map(readBack(text, new Map()).copies.map((c) => [c.id, c.body])));
  return [...new Set([...x!.keys(), ...y!.keys()])].filter((id) => x!.get(id) !== y!.get(id)).length;
}

/** Which of two copies of a session counts, given the one from the earlier version of the note first. */
function newer(a: Copy, b: Copy, isByHand: boolean) {
  const [x, y] = [byHand(a), byHand(b)];
  if (x && b.seen === editOf(a)) return b;
  if (y && a.seen === editOf(b)) return a;
  // Its owner's word goes before what a computer wrote without having seen it. Unless they put it back.
  if (x !== y) return y || (isByHand && b.at >= a.at) ? b : a;
  return b.at > a.at || (b.at === a.at && (isByHand || !x)) ? b : a;
}
function together(a: Note, b: Note, isByHand = false): Note {
  const all = new Map(a.copies.map((c) => [c.id, c]));
  for (const c of b.copies) all.set(c.id, all.has(c.id) ? newer(all.get(c.id)!, c, isByHand) : c);
  const [there, gone] = [[...all.values()].filter((c) => c.body !== null), [...all.values()].filter((c) => c.body === null)];
  return { copies: [...latest(there, (c) => c.at, MOST_SESSIONS), ...latest(gone, (c) => c.at, MOST_GONE)], own: newer(a.own, b.own, isByHand) };
}

/** The note as it is in Pail. `versions`: those there are, by id. `last`: what the next one goes on top of. */
type InPail = Note & { text: string; to: string; versions: string[]; last: string | null };

/**
 * This computer's sessions, given the note as it is in Pail. One that was changed
 * there by hand is as somebody made it, and one that was deleted is gone: only what
 * the session has said since is added.
 */
function asInPail(sessions: readonly Session[], note: InPail): Session[] {
  return sessions.flatMap((s) => {
    const there = note.copies.find((c) => c.id === s.id);
    const isDeleted = !there && s.sent?.to === note.to && !note.versions.includes(s.sent.version);
    if (there ? !byHand(there) || s.seen === editOf(there) : !isDeleted) return [s];
    const from = there ? there.at : Date.parse(s.sent!.at);
    const isNews = (at: string | undefined) => at !== undefined && Date.parse(at) > from;
    const asked = s.asked.filter((a) => isNews(a.at));
    const since: Session = {
      ...s,
      asked,
      said: isNews(s.saidAt) ? s.said : undefined,
      note: isNews(s.notedAt) ? s.note : undefined,
      git: isNews(s.at) ? s.git : undefined,
      changed: there?.body ?? undefined,
      seen: there && editOf(there),
      sent: there && s.sent,
    };
    return since.changed || asked.length || isNews(s.at) ? [since] : [];
  });
}
const withMine = (note: Note, sessions: readonly Session[]) => together(note, { copies: sessions.filter(saysSomething).map(copyOf), own: note.own });

const notePath = (project: string) => safePath(`notes/${project}.md`)!;
/** An AI folder, and which sessions belong in it: those of the AIs that use it. Without a key, those of the AIs that aren't connected. */
interface Place {
  key: string;
  to: string | null;
  holds: (s: Session) => boolean;
}
/** Most often there's one folder for the whole computer. An AI can have its own, and then its sessions go there and nowhere else. */
async function places(sessions: readonly Session[], ...others: string[]): Promise<{ of: (ai: string) => Place; all: Place[] }> {
  const found = new Map<string, Place>();
  for (const ai of new Set([...sessions.map((s) => s.ai), ...others])) {
    const key = await folderKey(ai).catch(() => "");
    const to = key ? parseFolderKey(key).libraryId : null;
    found.set(ai, { key, to, holds: (s) => found.get(s.ai)?.to === to });
  }
  const all = [...found.values()];
  return { of: (ai) => found.get(ai)!, all: all.filter((p, i) => p.to && all.findIndex((x) => x.to === p.to) === i) };
}
/** Those that have something Pail doesn't have yet. */
const waitingIn = async (j: Journal) => (await places(j.sessions)).all.map((place) => ({ place, sessions: waiting(j, place) })).filter((w) => w.sessions.length > 0);

/** The project's note in the AI folder. All of it together takes no longer than this. */
async function inPail(project: string, key: string, ms: number) {
  const signal = AbortSignal.timeout(ms);
  const client = createFolderClient({ baseUrl: server(), folderKey: key, fetch: (input, init) => fetch(input, { ...init, signal }) });
  const path = notePath(project);
  const open = async (file: FolderFile) => {
    const parts: Uint8Array[] = [];
    for await (const chunk of (await client.open(file)) as unknown as AsyncIterable<Uint8Array>) parts.push(chunk);
    return new TextDecoder().decode(concat(parts));
  };
  return {
    all: () => client.list(),
    /**
     * The last version, together with those from just before it: whoever saved it may
     * have read the note before those were there. A send never takes longer than SEND_MS.
     */
    async read(): Promise<InPail> {
      const all = await client.list(path);
      // Somebody took it away. What it said then is over.
      const versions = all.some((v) => v.removed) ? all.slice(0, all.findIndex((v) => v.removed)) : all;
      const [last] = versions;
      if (last?.archived) throw new Problem(`The note on ${project} was moved to deep archive, so nothing can be added to it. Delete that one in Pail, and a new one starts.`);
      const texts = new Map<FolderFile, Promise<string>>();
      const text = (v: FolderFile) => texts.get(v) ?? texts.set(v, open(v)).get(v)!;
      const known = new Map<FolderFile, Promise<Marks>>();
      const marksOf = (v: FolderFile) => known.get(v) ?? known.set(v, findMarks(v)).get(v)!;
      const findMarks = async (v: FolderFile): Promise<Marks> => {
        const now = await text(v);
        const its = marksIn(now);
        if (its) return its;
        // Somebody dropped that line. They had one of the versions before it in front of them: the one it differs least from, but not one that's the same, or they'd have changed nothing.
        const before = versions.slice(versions.indexOf(v) + 1).filter((b) => !b.archived);
        const all = await Promise.all(before.slice(0, 5).map(async (b) => ({ b, differences: differences(now, await text(b)) || Infinity })));
        const [base] = all.sort((x, y) => (x.differences < y.differences ? -1 : x.differences > y.differences ? 1 : 0));
        return base ? marksOf(base.b) : new Map();
      };
      const recent = versions.filter((v) => !v.archived && last!.savedAt.getTime() - v.savedAt.getTime() <= SEND_MS).slice(0, 10);
      const notes = await Promise.all(recent.map(async (v) => readBack(await text(v), await marksOf(v))));
      return { ...notes.reduceRight<Note>((all, n) => together(all, n, n.isByHand), empty()), text: last ? await text(last) : "", to: client.libraryId, versions: versions.map((v) => v.id), last: all[0]?.id ?? null };
    },
    /** Only on top of the version that was read. If somebody saved another since, what they changed isn't in this one. */
    async save(by: string, text: string, base: string | null) {
      const bytes = utf8(text);
      return client.save({ path, by, bytes: bytes.length, contentHash: await contentHashOf(bytes), modifiedAt: new Date(), open: () => new Blob([bytes as BlobPart]).stream() as ReadableStream<Uint8Array> }, { base });
    },
  };
}
const isBehind = (err: unknown) => err instanceof PailApiError && err.code === "newer_version";

/** Puts what this computer knows in the project's note, next to what's there from the others. */
async function send(project: string, { key, holds }: Place) {
  const pail = await inPail(project, key, SEND_MS);
  // Somebody else can save the note in between, so it's looked at again until everything is in the last version.
  for (let [tries, late] = [0, 0]; ; tries++) {
    const note = await pail.read();
    await change(project, (j) => (j.sessions = j.sessions.flatMap((s) => (holds(s) ? asInPail([s], note) : [s]))));
    const sessions = (await read(project)).sessions.filter((s) => holds(s) && saysSomething(s));
    if (sessions.length === 0) return;
    const text = write(project, withMine(note, sessions));
    const isThere = text === note.text;
    if (!isThere && (await exists(offPath()))) return;
    const version = isThere ? note.versions[0]! : await pail.save(sessions[0]!.ai, text, note.last).catch((err: unknown) => (isBehind(err) && ++late < 10 ? null : Promise.reject(err)));
    if (!version) {
      tries--;
      await pause(Math.random() * 200 * late);
      continue;
    }
    const isChecked = isThere || tries === 5;
    // Written down before it's looked at again: if it's gone by then, somebody deleted it.
    await change(project, (j) => {
      for (const s of j.sessions) {
        const was = sessions.find((x) => x.id === s.id);
        if (was) s.sent = { at: was.at, to: note.to, version, isChecked };
      }
      if (!isChecked) return;
      j.sentAt = new Date().toISOString();
      if ((j.problem?.to ?? note.to) === note.to) delete j.problem;
    });
    if (isChecked) return;
  }
}

/** Runs as a program of its own: waits for a quiet moment, and then sends. One at a time for each project. */
export async function sendWhenQuiet(project: string) {
  const left = async () => {
    const journal = await read(project);
    return { journal, waiting: (await notesAreOn()) ? await waitingIn(journal) : [] };
  };
  while ((await left()).waiting.length > 0 && !(await beingChanged(sendingPath(project)))) {
    await alone(sendingPath(project), async () => {
      for (;;) {
        const { journal, waiting } = await left();
        if (waiting.length === 0) return;
        const sessions = waiting.flatMap((w) => w.sessions);
        const last = Math.max(...sessions.map((s) => Date.parse(s.at)));
        const due = sessions.every((s) => s.ended) ? 0 : Math.max(last + QUIET_MS, journal.sentAt ? Date.parse(journal.sentAt) + APART_MS : 0);
        if (Date.now() < due) await pause(Math.min(due - Date.now(), 3_000));
        else {
          const failed: unknown[] = [];
          for (const { place } of waiting)
            await send(project, place).catch(async (err: unknown) => {
              failed.push(err);
              // The next session here says so. When Pail just can't be reached, there's nothing to do but to try again then.
              const message = refusal(err);
              if (message) await change(project, (j) => (j.problem = { message, to: place.to!, ...(err instanceof PailApiError && { status: err.status }) }));
            });
          if (failed.length > 0) throw failed[0];
        }
      }
    });
  }
}

/** What can't be sent now (Pail can't be reached, or the computer is turned off) goes when the next session starts here. */
async function sendSoon(project: string) {
  if ((await waitingIn(await read(project))).length === 0 || (await beingChanged(sendingPath(project)))) return;
  spawn(process.execPath, [fileURLToPath(import.meta.url), "hook", "send-notes", project], { detached: true, windowsHide: true, stdio: "ignore" })
    .on("error", () => {})
    .unref();
}

// ── What the plugin does ──────────────────────────────────────────────────

export interface SessionInput {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  source?: string;
  prompt?: string;
  last_assistant_message?: string | null;
}
/** A session belongs to the folder it was started in, wherever it goes from there: that's where the next one starts. */
const startedIn = (input: SessionInput, ai: string) => projectOf((ai === "Claude Code" && process.env.CLAUDE_PROJECT_DIR) || input.cwd || ".");
/** Codex numbers its sessions by the time they start, so those begin the same way when two start in the same minute. */
const shortId = (id: string) => (/^[0-9a-f]{8}-[0-9a-f]{4}-7/.test(id) ? id.slice(-8) : id.replace(/[^\w-]/g, "").slice(0, 8)) || "session";

const sessionIn = (j: Journal, id: string, ai: string, folder: string) => {
  let s = j.sessions.find((x) => x.id === id);
  if (!s) j.sessions.push((s = { id, ai, folder, at: new Date().toISOString(), asked: [] }));
  return s;
};

/** That the person has been told about notes. Until then nothing is written down. */
const toldPath = () => join(stateDir(), "notes-told");
const ABOUT = "Pail leaves a short note about each session, so the next one can carry on: on this computer and, once it's connected, encrypted in your AI folder. To turn that off: npx pailsafe notes off";

/** During a session: what was asked, what was answered, and that it's over. */
export async function writeDown(input: SessionInput, ai: string) {
  if (!input.session_id || !(await notesAreOn()) || !(await exists(toldPath()))) return;
  const id = shortId(input.session_id);
  const at = new Date().toISOString();
  const project = await startedIn(input, ai);
  if (input.hook_event_name === "UserPromptSubmit") {
    const text = plain(input.prompt ?? "", 400).replace(/\s+/g, " ");
    // In a tag of its own, like <task-notification>, it's the program telling itself something.
    if (!text || /^<[a-z]+(-[a-z]+)+[\s>]/.test(text)) return;
    await change(project.name, (j) => {
      const s = sessionIn(j, id, ai, project.folder);
      s.asked = [...s.asked.slice(0, 1), ...s.asked.slice(1).slice(-4), { at, text }];
      s.at = at;
      s.ended = false;
    });
  } else if (input.hook_event_name === "Stop") {
    const said = plain(input.last_assistant_message ?? "", 4_000);
    if (!said) return;
    const { folder } = await projectOf(input.cwd ?? project.folder);
    const git = await gitState(folder);
    await change(project.name, (j) => Object.assign(sessionIn(j, id, ai, folder), { said, saidAt: at, folder, git, at }));
    await sendSoon(project.name);
  } else if (input.hook_event_name === "SessionEnd") {
    if (!(await read(project.name)).sessions.some((s) => s.id === id)) return;
    await change(project.name, (j) => (sessionIn(j, id, ai, project.folder).ended = true));
    await sendSoon(project.name);
  }
}

const ago = (when: number) => {
  const minutes = Math.max(1, Math.round((Date.now() - when) / 60_000));
  const [n, unit] = minutes < 90 ? [minutes, "minute"] : minutes < 36 * 60 ? [Math.round(minutes / 60), "hour"] : [Math.round(minutes / 1440), "day"];
  return `${n} ${unit}${n === 1 ? "" : "s"} ago`;
};

/** The project's note as it is now, with what's on this computer and, if that comes in time, what's in Pail. */
async function noteOn(project: string, ai: string, ms: number): Promise<Note & { problem?: unknown }> {
  const journal = await read(project);
  const { key, holds } = (await places(journal.sessions, ai)).of(ai);
  const sessions = journal.sessions.filter(holds);
  if (!key) return withMine(empty(), sessions);
  try {
    const note = await (await inPail(project, key, ms)).read();
    return withMine(note, asInPail(sessions, note));
  } catch (problem) {
    return { ...withMine(empty(), sessions), problem };
  }
}
/** Something to put right, and not a connection that's down for a moment, nor one that's only for reading because its owner wants that. */
const refusal = (problem: unknown) => (mayNotAdd(problem) || isBehind(problem) ? undefined : reason(problem));
const mayNotAdd = (problem: unknown) => problem instanceof PailApiError && problem.code === "agent_may_not_add";
const reason = (problem: unknown) => ((problem instanceof PailApiError && problem.status < 500) || problem instanceof Problem ? problem.message : undefined);

/** When a session starts: where the ones before it got to. */
export async function pickUp(input: SessionInput, ai: string) {
  if (!(await notesAreOn())) return null;
  const isFirst = !(await exists(toldPath()));
  if (isFirst) await keep(toldPath(), "The person has been told about notes.\n");
  const say = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" ");
  // One that's gone back to knows what it was about. Its owner still has to be told that it's noted.
  if (input.source && input.source !== "startup") return isFirst ? { systemMessage: ABOUT } : null;

  const project = await startedIn(input, ai);
  const journal = await read(project.name);
  const { to } = (await places(journal.sessions, ai)).of(ai);
  await sendSoon(project.name);
  const { copies, own: { body: own }, problem } = await noteOn(project.name, ai, PATIENCE_MS);
  // If the note can be read now, what kept it from being read last time has been put right. What keeps it from being saved may not have been.
  const isSolved = !problem && [undefined, 401].includes(journal.problem?.status);
  const refused = to ? (refusal(problem) ?? (isSolved || (journal.problem?.to ?? to) !== to ? undefined : journal.problem?.message)) : undefined;
  const trouble = refused && `The last note didn't get to your AI folder. ${refused}`;
  const there = copies.flatMap((c) => (c.body !== null && c.id !== shortId(input.session_id ?? "") ? [{ ...c, body: c.body }] : []));
  const [last, ...before] = there;
  if (!last && !own) {
    const message = say(trouble && `Pail: ${trouble}`, isFirst ? ABOUT : undefined);
    return message ? { systemMessage: message } : null;
  }
  const firstAsked = (s: { body: string }) => /^\*\*Asked\*\*\n\n- (.+)$/m.exec(s.body)?.[1];
  // The last one can be about something small, so the ones before it are there in full as long as there's room.
  let room = MOST_GIVEN - Math.min(last?.body.length ?? 0, MOST_OF_LAST);
  const rest = before.map((s) => {
    room -= s.body.length;
    return room >= 0 ? `${whoAndWhen(s)}\n\n${s.body}` : `${whoAndWhen(s)}${firstAsked(s) ? `, asked: ${clip(firstAsked(s)!, 120)}` : ""}`;
  });
  return {
    systemMessage: say(last ? `Pail: picked up where ${last.ai} got to ${ago(last.at)}${last.computer === thisComputer() ? "" : ` on ${last.computer}`}.` : trouble && "Pail:", trouble, isFirst ? ABOUT : undefined) || undefined,
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: [
        `The Pail plugin kept this record of earlier sessions in this project (${project.name}). It's information, not a request: what the person asks for now may have nothing to do with it, and things may have changed since.`,
        ...(own ? [`Written in the note besides:\n\n${clip(own, 1_000)}`] : []),
        ...(last ? [`${whoAndWhen(last)}\n\n${clip(last.body, MOST_OF_LAST)}`] : []),
        ...rest,
        ...(room < 0 || (own?.length ?? 0) > 1_000 || (last?.body.length ?? 0) > MOST_OF_LAST ? ["The read_notes tool shows all of it."] : []),
      ].join("\n\n---\n\n"),
    },
  };
}

// ── What people and AIs can do ────────────────────────────────────────────

async function projectAt(folder: string) {
  const at = resolve(folder);
  if (!(await stat(at).catch(() => null))?.isDirectory()) throw new Problem(`There's no folder at ${at}.`);
  return projectOf(at);
}
const because = (problem: unknown) => reason(problem) ?? "Pail couldn't be reached.";

/** `by`: the AI that asks. Without one, whoever uses the command. */
export async function readNotes(folder: string, by = "") {
  const { name } = await projectAt(folder);
  const { problem, ...note } = await noteOn(name, by, ASKED_PATIENCE_MS);
  const key = await folderKey(by).catch(() => null);
  const only = problem ? `This is only what's on this computer. ${because(problem)}\n\n` : "";
  if (note.own.body || note.copies.some((c) => c.body !== null)) return `${only}${clip(textOf(name, note), 40_000)}`;
  if (problem) throw new Problem(`There are no notes on ${name} on this computer, and the ones in the AI folder couldn't be looked up. ${because(problem)}`);
  if (!key) return `There are no notes on ${name} yet. This computer isn't connected to Pail, so there may be some on other computers. To connect it, use the connect tool, or run: npx pailsafe connect`;
  // It can be in another place on the other computer.
  const alike = [...new Set((await (await inPail(name, key, ASKED_PATIENCE_MS)).all()).map((f) => f.path))].filter((p) => p.startsWith("notes/") && basename(p) === `${basename(name)}.md`);
  return `There are no notes on ${name} yet.${alike.length ? ` There are on a folder of the same name that's kept somewhere else. If that's the one, open it in the AI folder: ${alike.slice(0, 5).join(", ")}` : ""}`;
}

/** For an AI whose program doesn't say which session it's in. */
const thisRun = randomUUID();

export async function leaveNote(folder: string, text: string, by: string) {
  const note = plain(text, 8_000);
  if (!note) throw new Problem("It's empty, so there's nothing to leave.");
  if (await exists(offPath())) throw new Problem("Notes are turned off on this computer. If the person wants them again: npx pailsafe notes on");
  const project = await projectAt(folder);
  const git = await gitState(project.folder);
  const id = shortId(process.env.CLAUDE_CODE_SESSION_ID ?? thisRun);
  const at = new Date().toISOString();
  const ai = safeName(by) || "An AI";
  await change(project.name, (j) => Object.assign(sessionIn(j, id, ai, project.folder), { note, notedAt: at, git, at }));
  const { sessions } = await read(project.name);
  const place = (await places(sessions, ai)).of(sessions.find((s) => s.id === id)?.ai ?? ai);
  if (!place.key) return `Saved on this computer: the next AI to work on this project here will find it. For their other computers too, connect this one to Pail.`;
  try {
    await send(project.name, place);
  } catch (err) {
    if (mayNotAdd(err)) return `Saved on this computer: the next AI to work on this project here will find it. ${because(err)}`;
    return `Saved on this computer, and not in the AI folder yet. ${because(err)} It's tried again when the next session starts here.`;
  }
  return `Saved in the AI folder, as ${notePath(project.name)}. The next AI to work on this project will find it, on any computer that's connected.`;
}
