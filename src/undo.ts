// Taking back what an AI did. Before each thing it's asked, and again before a
// command that deletes, this keeps what the project's files look like, and when
// it's done it looks again. So a person can say "undo that", see what changed, and
// have any of it as it was. All of it stays on this computer, needs no account and
// no Git, and covers what commands do as well as what an AI edits.
//
// It never writes over anything there's no copy of, and never over what somebody
// changed since: that's said instead. Undoing is a change like any other, so it can
// be undone. What an AI's own commands could still get at is this record itself:
// it's on the same computer. Copies in Pail aren't (copies.ts).

import { randomInt } from "node:crypto";
import { appendFile, chmod, lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createTwoFilesPatch, diffLines } from "diff";
import { configDir, isScripted, Problem, stateDir } from "./config";
import { mapLimit, toPosix } from "./folder";
import { git } from "./git";
import { isAbsent, keep, kept, lookAt, patiently, secondNameOf, whileStill } from "./keep";
import { plain, projectOf } from "./notes";
import { readProject, TooMany } from "./project";
import { nextStep, risk, type Asked } from "./risk";
import { allRules } from "./rules";
import { alone } from "./save";
import { hashOf, hashOfFile, openStore, squeeze, unsqueeze, type Store } from "./store";

const KEEP_DAYS = 14;
const KEEP_MS = KEEP_DAYS * 24 * 60 * 60 * 1000;
const MOST_TURNS = 200;
/** One file, and everything of one project. */
const MOST_FILE_BYTES = 50 * 1024 * 1024;
const MOST_BYTES = Number(process.env.PAIL_UNDO_BYTES ?? 1024 ** 3);
/** More files than this isn't a project, or not one to look through every time. */
const MOST_FILES = Number(process.env.PAIL_UNDO_FILES ?? 60_000);
/** Of a folder outside the project that a command is about to delete from. */
const MOST_OUTSIDE = 3_000;
const MOST_OUTSIDE_BYTES = 200 * 1024 * 1024;
/** Looking takes no longer than this. What there wasn't time for has no copy yet, and is read the next time. */
const LOOK_MS = Number(process.env.PAIL_UNDO_LOOK_MS ?? 20_000);
/** Everything the last few requests need stays, and of older ones as much as leaves some room. */
const [FULL, FEW_TURNS, FEW_SHARE, SHARE] = [0.75, 5, 0.8, 0.6];
/** What an AI writes can come this long after its program said it would. */
const GRACE_MS = 2_000;
/** A file changed this shortly before it was looked at could change again without its date showing it. */
const UNSURE_MS = 1_000;

const isWindows = process.platform === "win32";
const isCaseBlind = isWindows || process.platform === "darwin";

// ── Off and on ────────────────────────────────────────────────────────────

const undoDir = () => join(stateDir(), "undo");
const offPath = () => join(configDir(), "undo-off");
const isThere = async (path: string) => (await lstat(path).catch(() => null)) !== null;

/** That the person has been told. Until then nothing is kept. */
const toldPath = () => join(stateDir(), "undo-told");
/** Said once, when a session starts. */
export async function aboutUndo() {
  if (!(await undoIsOn()) || (await isThere(toldPath()))) return;
  await keep(toldPath(), "The person has been told about undo.\n");
  return "Pail also keeps what your project's files looked like before each request, on this computer only, so you can say “undo that”. To turn that off: npx pailsafe undo off";
}

/** The plugin's guard.mjs looks for that file too. An AI that's run by a script is left alone, unless the script asks with PAIL_UNDO=on. */
export async function undoIsOn() {
  if (await isThere(offPath())) return false;
  return process.env.PAIL_UNDO ? process.env.PAIL_UNDO === "on" : !isScripted();
}

export async function turnUndo(on: boolean) {
  if (on) {
    await rm(offPath(), { force: true });
    return "What AIs change is kept again, so it can be undone.";
  }
  await keep(offPath(), "While this file is here, Pail doesn't keep what AIs change. To have undo again: npx pailsafe undo on\n");
  await patiently(() => rm(undoDir(), { recursive: true, force: true }));
  return "Undo is off, and everything that was kept for it on this computer is deleted. Copies in your Pail aren't touched by this.";
}

const troublePath = () => join(undoDir(), "trouble.txt");
/** Why the plugin couldn't note something, for whoever asks. */
export const noteTrouble = async (err: unknown) => {
  if (await undoIsOn()) await keep(troublePath(), `${new Date().toISOString()} ${err instanceof Error ? err.message : String(err)}\n`);
};

// ── What's kept ───────────────────────────────────────────────────────────

/** A file as it was: the hash of what's in it, its size and, except on Windows, who may do what with it. With its date, if there was no copy of it before: that's how to know it's still the same one. */
interface Held {
  h: string;
  s: number;
  m?: number;
  t?: number;
}
interface Link {
  to: string;
}
/** Seen, but there's no copy: too big, or in use by a program that shares it with nobody. */
interface Unheld {
  s: number;
  t: number;
}
type Entry = Held | Link | Unheld;
/** By path: from the project's folder with forward slashes, or a full path for something outside it. */
type Files = Record<string, Entry>;
interface Tree {
  files: Files;
  /** What wasn't looked at, because a tool can make it again, or it's big and Git ignores it. */
  out: string[];
}

interface Check {
  id: string;
  at: string;
  command: string;
  tree: string;
}
interface Turn {
  id: string;
  /** What the plugin called it before there was a record. */
  key: string;
  session: string;
  ai: string;
  at: string;
  asked?: string;
  before: string;
  /** Before each command in it that deletes, if anything had changed by then. */
  checks: Check[];
  /** Files outside the project it was about to change. For an undo, with what it wants there. */
  outside: Record<string, { before: Entry | null; after?: Entry | null; goal?: Entry | null }>;
  after?: string;
  until?: string;
  head?: [before: string, after?: string];
  /** It's somebody undoing these. */
  undoes?: string[];
  /** What an undo wants the project to be, until it's done. */
  goal?: string;
  /** An undo that was stopped halfway. */
  isCut?: boolean;
  /** It was cut short, and these were changed after the last thing the AI did. That may well have been the person. */
  theirs?: string[];
  /** What its edits named, and whether it ran a command that could have changed something. */
  did?: Did;
}
interface Did {
  files: string[];
  isRunning: boolean;
}
interface Journal {
  folder: string;
  turns: Turn[];
  tidiedAt?: string;
  /** There's more in it than undo can look through, or it's somebody's whole home folder: only files that are named are kept. */
  isNamedOnly?: boolean;
  namedOnlyAt?: string;
}
type Seen = Record<string, { stamp: string; e: Entry }>;

const isHeld = (e: Entry): e is Held => "h" in e;
const isLink = (e: Entry): e is Link => "to" in e;
const same = (a: Entry | null | undefined, b: Entry | null | undefined) => {
  if (!a || !b) return !a && !b;
  if (isLink(a) || isLink(b)) return isLink(a) && isLink(b) && a.to === b.to;
  return isHeld(a) && isHeld(b) ? a.h === b.h && a.m === b.m : a.s === b.s && a.t === b.t;
};
/** A file can be called "constructor", or worse. */
const noFiles = (): Files => Object.create(null) as Files;
/** On a disk that takes capitals for the same, two names that differ only in those are one file. */
const one = (path: string) => (isCaseBlind ? path.toLowerCase() : path);
/** Finds a file by its name, or by the same name in other capitals where that can't be another file. */
function finder(files: Files) {
  const names = isCaseBlind ? new Map(Object.keys(files).map((p) => [p.toLowerCase(), p])) : undefined;
  return (path: string) => {
    const name = files[path] ? path : (names?.get(path.toLowerCase()) ?? path);
    return files[name] && { name, e: files[name] };
  };
}

const keyOfFolder = (folder: string) => hashOf(new TextEncoder().encode(isCaseBlind ? folder.toLowerCase() : folder)).slice(0, 20).replace(/[-_]/g, "0");

export interface Kept {
  folder: string;
  dir: string;
  journal: Journal;
  store: Store;
}
async function openKept(folder: string): Promise<Kept> {
  const dir = join(undoDir(), keyOfFolder(folder));
  const read = async () => ({ folder, dir, journal: JSON.parse((await kept(join(dir, "journal.json"))) ?? JSON.stringify({ folder, turns: [] })) as Journal, store: await openStore(dir, MOST_BYTES) });
  try {
    return await read();
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    // It's a record of what was. Damaged, it's of no use, and a new one starts.
    await patiently(() => rm(join(dir, "contents"), { recursive: true, force: true }));
    for (const f of ["journal.json", "contents.json", "seen.json"]) await patiently(() => rm(join(dir, f), { force: true }));
    return read();
  }
}
const saveJournal = (k: Kept) => keep(join(k.dir, "journal.json"), JSON.stringify(k.journal), true);
/** One program at a time, for each project. */
const withKept = <T>(folder: string, work: (k: Kept) => Promise<T>) =>
  alone(join(undoDir(), keyOfFolder(folder), "journal.json"), async () => {
    const k = await openKept(folder);
    // Whoever was undoing something isn't there any more, or this would still be waiting.
    for (const t of k.journal.turns.filter((t) => t.goal !== undefined)) {
      try {
        const paths = new Set((await Promise.all([t.before, t.goal!].map((id) => readTree(k, id)))).flatMap((tree) => Object.keys(tree.files)));
        const all = [...[...paths].map((p) => join(folder, p)), ...Object.keys(t.outside)];
        await mapLimit(all, 32, (p) => Promise.all([besideFor(p, t.id), secondNameOf(p)].map((left) => rm(left, { force: true }).catch(() => {}))));
        await closeUndo(k, t, (await look(k)).tree);
      } catch (err) {
        if (!(err instanceof Problem)) throw err;
        // The record of it is damaged. That's no reason to stop with everything else. What's different now can be its doing, or the person's.
        const now = await look(k);
        const step = await readTree(k, t.before).then((had) => between(had, now.tree), () => null);
        t.after = step ? now.id : t.before;
        if (step) t.theirs = pathsOf(step);
        delete t.goal;
      }
      t.isCut = true;
      await saveJournal(k);
    }
    return work(k);
  });

const treePath = (k: Kept, id: string) => join(k.dir, "trees", id);
async function saveTree(k: Kept, tree: Tree) {
  const files = Object.fromEntries(Object.entries(tree.files).sort(([a], [b]) => (a < b ? -1 : 1)));
  const bytes = new TextEncoder().encode(JSON.stringify({ files, out: [...tree.out].sort() }));
  const id = hashOf(bytes).slice(0, 32);
  if (await isThere(treePath(k, id))) return id;
  await mkdir(join(k.dir, "trees"), { recursive: true, mode: 0o700 });
  const { how, bytes: small } = squeeze(bytes);
  const temp = `${treePath(k, id)}.${process.pid}.tmp`;
  // On the disk for certain, before the journal says that it's there.
  await writeFile(temp, Buffer.concat([Buffer.from(how.padEnd(8)), small]), { mode: 0o600, flush: true });
  await patiently(() => rename(temp, treePath(k, id)));
  return id;
}
async function readTree(k: Kept, id: string): Promise<Tree> {
  try {
    const all = await readFile(treePath(k, id));
    const bytes = unsqueeze(all.subarray(0, 8).toString().trim() as "raw", all.subarray(8));
    if (hashOf(bytes).slice(0, 32) !== id) throw new Error("It isn't what was written");
    const tree = JSON.parse(Buffer.from(bytes).toString("utf8")) as Tree;
    return { files: Object.assign(noFiles(), tree.files), out: tree.out };
  } catch (err) {
    throw err instanceof Problem ? err : new Problem("Pail's record of that on this computer is damaged.");
  }
}

// ── Looking ───────────────────────────────────────────────────────────────

const inside = (child: string, parent: string) => {
  const r = relative(parent, child);
  return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
};
/** Somebody's whole home folder, or everything there is, isn't a project. Nor is a folder that has this record in it. */
const isTooWide = (folder: string) => inside(homedir(), folder) || dirname(folder) === folder || inside(stateDir(), folder) || inside(folder, stateDir());

const modeOf = (mode: number) => (isWindows ? {} : { m: mode & 0o777 });

/** One file as it is now, with its content kept. Null only if it isn't there: one that can't be read is, and there's no copy. */
async function entryOf(k: Kept, path: string): Promise<Entry | null> {
  let unheld: Unheld = { s: -1, t: 0 };
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) return { to: await readlink(path) };
    if (!info.isFile()) return null;
    unheld = { s: info.size, t: info.mtimeMs };
    const got = info.size > MOST_FILE_BYTES ? null : await k.store.addFile(path, info.size);
    return got ? { h: got.hash, s: got.size, ...modeOf(info.mode), t: info.mtimeMs } : unheld;
  } catch (err) {
    return isAbsent(err) ? null : unheld;
  }
}

/** The whole project as it is now. Only what's new or has changed is read. */
async function look(k: Kept): Promise<{ id: string; tree: Tree }> {
  if (isNamedOnly(k.journal)) return named(k);
  const from = Date.now();
  let project;
  try {
    project = await readProject(k.folder, await allRules(), { exact: true, most: MOST_FILES });
  } catch (err) {
    if (!(err instanceof TooMany)) throw err;
    k.journal.namedOnlyAt = new Date().toISOString();
    return named(k);
  }
  const seenPath = join(k.dir, "seen.json");
  const seen: Seen = Object.assign(Object.create(null) as Seen, await kept(seenPath).then((t) => JSON.parse(t ?? "{}") as Seen).catch(() => ({})));
  const files = noFiles();
  const next = Object.create(null) as Seen;
  let isNew = false;
  const unread = project.files.filter((f) => {
    const known = seen[f.path];
    if (known?.stamp !== f.stamp || (isHeld(known.e) && !k.store.has(known.e.h))) return true;
    files[f.path] = known.e;
    next[f.path] = known;
    return false;
  });
  // Small ones first, in case there isn't room or time for all: they're what people write themselves.
  unread.sort((a, b) => a.size - b.size);
  await mapLimit(unread, 16, async (f) => {
    const known = seen[f.path];
    const unheld: Unheld = { s: f.size, t: f.modifiedAt.getTime() };
    const isTooBig = f.size > MOST_FILE_BYTES;
    const got = isTooBig || Date.now() > from + LOOK_MS ? null : await k.store.addFile(f.absolute, f.size).catch(async (err: unknown) => (isAbsent(err) ? "gone" : null));
    // Since the folder was read.
    if (got === "gone") return;
    if (!got && !isTooBig) {
      // No room, no time, or in use by a program that shares it with nobody. That can be different the next time.
      files[f.path] = unheld;
      next[f.path] = { stamp: "", e: unheld };
      isNew ||= known?.stamp !== "";
      return;
    }
    isNew = true;
    const hadNone = known && !isHeld(known.e) && !isLink(known.e);
    files[f.path] = got ? { h: got.hash, s: got.size, ...modeOf(f.mode ?? 0o644), ...(hadNone ? { t: unheld.t } : {}) } : unheld;
    const [, modified, changed] = f.stamp.split(":").map(Number);
    if (Math.max(modified!, changed!) < from - UNSURE_MS) next[f.path] = { stamp: f.stamp, e: files[f.path]! };
  });
  for (const l of project.symlinks) files[l.path] = { to: l.to };
  await k.store.flush();
  const tree = { files, out: [...project.leftOut.map((l) => l.path), ...project.unreadable.map((u) => u.path)] };
  const id = await saveTree(k, tree);
  if (isNew || Object.keys(next).length !== Object.keys(seen).length) await keep(seenPath, JSON.stringify(next));
  return { id, tree };
}
const named = async (k: Kept) => {
  const tree: Tree = { files: noFiles(), out: ["."] };
  return { id: await saveTree(k, tree), tree };
};
const isNamedOnly = (j: Journal) => isTooWide(j.folder) || Date.parse(j.namedOnlyAt ?? "") > Date.now() - 24 * 60 * 60 * 1000;

const headOf = async (folder: string) => {
  const said = await git(folder, ["log", "-1", "--decorate=short", "--format=%h %D"]);
  const [, commit, on = ""] = /^(\w+) (.*)$/m.exec(said.out) ?? [];
  return said.code === 0 && commit ? `${/^HEAD -> ([^,]+)/.exec(on)?.[1]?.replaceAll("@", "") ?? "no branch"}@${commit}` : undefined;
};

// ── A request, from its start to its end ──────────────────────────────────

export interface UndoInput extends Asked {
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  prompt?: string;
  /** The session's own record, in the AI's own way of writing it. */
  transcript_path?: string | null;
  /** From guard.mjs: the request that begins with this, or the one that was going on when it ended. */
  undo_key?: string;
}

/** What the plugin looks at before every command, so that most of the time it has nothing to start. guard.mjs reads and writes it too. */
interface Now {
  key: string;
  folder?: string;
  /** Only what's named is kept, so every edit has to be looked at. */
  isNamedOnly?: boolean;
  isReady?: boolean;
  isOver?: boolean;
  /** When this was asked, or was over. */
  at?: number;
  log?: string;
  /** How what was asked begins, until that's noted with the rest: a command can be quicker than the program that's told all of it. */
  prompt?: string;
  /** When the AI last began something in what was asked before this or, once it's over, in this. Until then it's when this file was last touched: guard.mjs does that each time. */
  last?: number;
}
const isWanted = async () => (await undoIsOn()) && (await isThere(toldPath()));
const nowPath = (session: string) => join(undoDir(), "now", `${session}.json`);
const sessionOf = (input: UndoInput) => (input.session_id ?? "").replace(/[^\w-]/g, "").slice(0, 64);
const readNow = async (session: string): Promise<Now | null> => {
  try {
    return JSON.parse((await kept(nowPath(session))) ?? "null") as Now | null;
  } catch {
    return null;
  }
};
/**
 * Writes what follows from what's going on in a session, or nothing for null, with nobody
 * in between: a message that was waiting is sent the moment an answer is there, and the
 * program that says that one is over mustn't do so over the next. guard.mjs waits its turn too.
 */
const changeNow = (session: string, next: (now: Now | null) => Now | null | Promise<Now | null>) =>
  alone(nowPath(session), async () => {
    const now = await next(await readNow(session));
    if (now) await keep(nowPath(session), JSON.stringify(now));
    return now;
  });
/** When the last step before `until` was done that's in a session's own record, or 0. Whatever isn't as expected in there is passed over: it's theirs, and can change. */
async function lastInLog(path: string | undefined, until: number) {
  const file = path ? await open(path).catch(() => null) : null;
  if (!file) return 0;
  try {
    const { size } = await file.stat();
    const { buffer, bytesRead } = await file.read({ buffer: Buffer.alloc(Math.min(size, 512 * 1024)), position: Math.max(0, size - 512 * 1024) });
    for (const line of buffer.toString("utf8", 0, bytesRead).split("\n").reverse()) {
      try {
        const { type, timestamp, message, payload } = JSON.parse(line) as { type?: string; timestamp?: string; message?: { content?: { type?: string; text?: string }[] }; payload?: { type?: string } };
        const isStep = type === "user" ? Array.isArray(message?.content) && message.content.some((c) => c.type === "tool_result" || c.text?.startsWith("[Request interrupted")) : /^((custom_tool|function)_call_output|turn_aborted)$/.test(payload?.type ?? "");
        const at = Date.parse(timestamp ?? "");
        if (isStep && at <= until) return at;
      } catch {
        // Half a line, or none.
      }
    }
    return 0;
  } catch {
    return 0;
  } finally {
    await file.close();
  }
}
const didPath = (t: Pick<Turn, "session" | "key">) => join(undoDir(), "now", `${t.session}.${t.key}.did`);
/** What guard.mjs noted of a request, a line for each step: the files of an edit, or 1 for a command. */
async function didOf(k: Kept, t: Turn): Promise<Did> {
  if (t.did) return t.did;
  const lines = ((await kept(didPath(t)).catch(() => null)) ?? "").split("\n").filter(Boolean);
  const steps = lines.map((line) => {
    try {
      return JSON.parse(line) as string[] | 1;
    } catch {
      return 1;
    }
  });
  const files = [...new Set(steps.flatMap((s) => (s === 1 ? [] : s)))];
  const real = await Promise.all(files.map(whereReally));
  return { files: real.map((at) => (inside(at, k.folder) ? toPosix(relative(k.folder, at)) : at)), isRunning: steps.includes(1) };
}
const touchedAt = async (session: string) => (await lstat(nowPath(session)).catch(() => null))?.mtimeMs;
/** Until when an AI was at work on a request that nobody said the end of. */
async function lastStep(t: Turn) {
  const now = await readNow(t.session);
  const isGoing = now?.key === t.key && !now.isOver;
  const touched = (isGoing ? await touchedAt(t.session) : now?.last) ?? 0;
  // The next one can have done something already by the time this is looked at.
  const until = isGoing ? Infinity : (now?.at ?? Infinity);
  return Math.max(touched <= until ? touched : 0, await lastInLog(now?.log, until)) + GRACE_MS;
}
/** What was changed after that. Something that's gone went, at the latest, when its folder last changed. */
async function changedSince(folder: string, step: Pick<Step, "before" | "after">, since: number) {
  const found: string[] = [];
  await mapLimit(pathsOf(step), 16, async (path) => {
    for (let at = isAbsolute(path) ? path : join(folder, path); ; at = dirname(at)) {
      const info = await lstat(at).catch(() => null);
      if (!info && dirname(at) !== at) continue;
      if (!info || Math.max(info.mtimeMs, info.ctimeMs) > since) found.push(path);
      return;
    }
  });
  return found;
}

const LETTERS = "abcdefghjkmnpqrstuvwxyz23456789";
const newId = (taken: Iterable<string>) => {
  const all = new Set(taken);
  for (;;) {
    const id = Array.from({ length: 4 }, () => LETTERS[randomInt(LETTERS.length)]).join("");
    if (!all.has(id)) return id;
  }
};
const idsIn = (j: Journal) => j.turns.flatMap((t) => [t.id, ...t.checks.map((c) => c.id)]);

const askedIn = (input: Pick<UndoInput, "prompt">) => {
  const text = plain(input.prompt ?? "", 160).replace(/\s+/g, " ");
  // In a tag of its own, like <task-notification>, it's the program telling itself something.
  return !text || /^<[a-z]+(-[a-z]+)+[\s>]/.test(text) ? undefined : text;
};

const folderOf = async (cwd: string) => {
  const { folder } = await projectOf(cwd);
  return (await realpath(folder).catch(() => folder)) || folder;
};

/** Notes what the project looks like, unless that's been done for this request. Whoever comes first does it: the plugin when something's asked, or else the first command. */
async function begin(input: UndoInput, ai: string, now: Now): Promise<Now> {
  const session = sessionOf(input);
  const folder = await folderOf(input.cwd ?? ".");
  const asked = askedIn(input) ?? askedIn(now);
  const log = input.transcript_path ?? now.log;
  let ready: Now = { key: now.key, folder, isReady: true, ...(log ? { log } : {}), ...(now.last ? { last: now.last } : {}), ...(now.at ? { at: now.at } : {}) };
  await withKept(folder, async (k) => {
    // It took its turn. By now this can be over, or something else was asked: that has to stay as it is.
    const isStill = (n: Now | null) => n?.key === now.key && !n.isOver;
    const known = k.journal.turns.find((t) => t.key === now.key && t.session === session);
    if (known) {
      if (asked && !known.asked) {
        known.asked = asked;
        await saveJournal(k);
      }
    } else if (isStill(await readNow(session))) await note(k);
    if (isNamedOnly(k.journal)) ready = { ...ready, isNamedOnly: true };
    await changeNow(session, (n) => (isStill(n) ? ready : null));
  });
  return ready;

  async function note(k: Kept) {
    const at = new Date().toISOString();
    const [{ id: before }, head] = await Promise.all([look(k), headOf(folder)]);
    await closeStale(k, before);
    // One that was cut short got as far as this.
    for (const t of k.journal.turns) if (t.session === session && t.after === undefined) await finish(k, t, before, head, true);
    k.journal.turns.push({ id: newId(idsIn(k.journal)), key: now.key, session, ai, at, asked, before, checks: [], outside: {}, ...(head ? { head: [head] as [string] } : {}) });
    await saveJournal(k);
  }
}

async function finish(k: Kept, t: Turn, after: string, head?: string, isCut = false) {
  if (t.head && head) t.head = [t.head[0], head];
  for (const [path, o] of Object.entries(t.outside)) o.after = await entryOf(k, path);
  if (isCut) {
    const theirs = [...((await stepIfKnown(k, t, after))?.theirs ?? [])];
    if (theirs.length > 0) t.theirs = theirs;
  }
  t.did = await didOf(k, t);
  await rm(didPath(t), { force: true }).catch(() => {});
  t.after = after;
  t.until = new Date().toISOString();
  await k.store.flush();
}
/** One whose session was cut off, and never came back: it ended when the next thing was asked, or some time since. */
const STALE_MS = 12 * 60 * 60 * 1000;
async function closeStale(k: Kept, now: string) {
  for (const [i, t] of k.journal.turns.entries()) {
    if (t.after !== undefined || Date.parse(t.at) > Date.now() - STALE_MS) continue;
    const next = k.journal.turns.slice(i + 1).find((o) => !o.undoes);
    await finish(k, t, next?.before ?? now, undefined, true);
    t.until = next?.at ?? t.until;
  }
}
/** Where an undo writes a file first, before it takes the place of the one that's there. */
const besideFor = (target: string, id: string) => join(dirname(target), `.${id}-${hashOf(new TextEncoder().encode(basename(target))).slice(0, 16)}.pail`);
/**
 * Notes how far an undo came. `sure`: what it knows that it did. If it was cut off, nobody
 * knows, so whatever isn't as it was counts: then what was there before can be had back,
 * also if somebody has changed the file again since.
 */
async function closeUndo(k: Kept, turn: Turn, now: Tree, sure?: ReadonlySet<string>) {
  const [had, goal] = await Promise.all([readTree(k, turn.before), readTree(k, turn.goal!)]);
  const done = new Map<string, Entry | null>();
  for (const path of new Set([...Object.keys(had.files), ...Object.keys(goal.files)])) {
    const [was, wanted, there] = [had.files[path], goal.files[path], now.files[path]];
    if (same(was, wanted) || !(sure ? sure.has(path) || same(there, wanted) : !same(there, was))) continue;
    done.set(path, wanted ?? null);
    if (wanted) had.files[path] = wanted;
    else delete had.files[path];
  }
  for (const [path, o] of Object.entries(turn.outside)) {
    const isDone = sure ? sure.has(path) : !same(await entryOf(k, path), o.before);
    o.after = isDone ? (o.goal ?? null) : o.before;
    if (isDone) done.set(path, o.after);
    delete o.goal;
  }
  // A request that's still going didn't do this itself, whoever asked for it.
  for (const t of k.journal.turns) {
    if (t.after !== undefined || t === turn || done.size === 0) continue;
    const tree = await readTree(k, t.before).catch(() => null);
    if (!tree) continue;
    for (const [path, e] of done) {
      if (isAbsolute(path)) {
        if (t.outside[path]) t.outside[path] = { before: e };
        continue;
      }
      const was = finder(tree.files)(path);
      if (e) {
        if (was) delete tree.files[was.name];
        tree.files[path] = e;
      } else if (was && !done.get(was.name)) delete tree.files[was.name];
    }
    t.before = await saveTree(k, tree);
    t.checks = [];
  }
  turn.after = await saveTree(k, had);
  turn.until = new Date().toISOString();
  delete turn.goal;
  await k.store.flush();
}
/** Whether anything is different after it. */
const isAnything = (t: Turn) => t.before !== t.after || Object.values(t.outside).some((o) => !same(o.before, o.after)) || t.checks.some((c) => c.tree !== t.before);

/** Something was asked. */
export async function undoAtPrompt(input: UndoInput, ai: string) {
  const session = sessionOf(input);
  if (!session || !(await isWanted())) return;
  const now = await readNow(session);
  if (now && !now.isOver && (input.undo_key ? now.key === input.undo_key : !now.isReady)) return void (await begin(input, ai, now));
  // It's over already, or something else was asked since. If a command of it was quicker than this, it was noted without what was asked.
  if (input.undo_key) return withKept(await folderOf(input.cwd ?? "."), async (k) => {
    const turn = k.journal.turns.find((t) => t.key === input.undo_key && t.session === session);
    if (!turn || turn.asked) return;
    turn.asked = askedIn(input);
    await saveJournal(k);
  });
  const next = await changeNow(session, async (n) => ({ key: newId([]), at: Date.now(), last: await touchedAt(session), log: n?.log }));
  await begin(input, ai, next!);
}

/** The answer is there, or the session is closed before it was: then somebody stopped it, and what came after that can be theirs. */
export async function undoAtEnd(input: UndoInput) {
  const session = sessionOf(input);
  if (!session || !(await readNow(session))) return;
  const now = await changeNow(session, async (n) =>
    // Or the next request has begun, and that finishes this one.
    !n || n.isOver || (input.undo_key && input.undo_key !== n.key) ? null : { ...n, prompt: undefined, isOver: true, at: Date.now(), last: await touchedAt(session) },
  );
  if (!now?.folder || !(await undoIsOn())) return;
  await withKept(now.folder, async (k) => {
    const open = k.journal.turns.filter((t) => t.session === session && t.after === undefined);
    if (open.length === 0) return;
    const [{ id: after }, head] = await Promise.all([look(k), headOf(k.folder)]);
    for (const t of open) await finish(k, t, after, head, input.hook_event_name === "SessionEnd");
    // Most requests change nothing, and there's nothing to remember about those.
    k.journal.turns = k.journal.turns.filter((t) => t.after === undefined || isAnything(t));
    await tidy(k);
    await saveJournal(k);
  });
}

const slashes = (s: string) => (isCaseBlind ? s.toLowerCase() : s).replace(/[\\/]+/g, "/");
/** Whether a command or a path is about Pail's own files on this computer. */
export function isAboutPail(text: string) {
  const said = slashes(text);
  return [stateDir(), configDir()].some((dir) => said.includes(slashes(dir)) || said.includes(slashes(relative(homedir(), dir))) || said.includes(slashes(dir).replace(/^([a-z]):/, "/$1"))) || /\bpailsafe(\.mjs)?["']?\s+(undo|notes)\s+off\b/.test(said);
}

/** Folders with the computer's own programs in them. */
const SYSTEM = isWindows ? /^[a-z]:\\(windows|program files( \(x86\))?|programdata)(\\|$)/i : /^\/(usr|bin|sbin|lib|lib64|opt|dev|proc|sys|System|Applications|nix)(\/|$)/;
/** Files and folders a command names that are there, and not in the project. */
async function namedOutside(command: string, cwd: string, folder: string) {
  const quoted = [...command.matchAll(/"([^"\n]+)"|'([^'\n]+)'/g)].map((m) => m[1] ?? m[2]!);
  const words = [...quoted, ...command.split(/[\s"'`;|&()=<>,]+/)].map((w) => w.replace(/^(\$HOME|\$\{HOME\}|\$env:USERPROFILE|%USERPROFILE%)(?=[\\/]|$)/i, "~").replace(/[^\\/]*[*?[{$%][^]*$/, ""));
  const found = new Set<string>();
  for (const w of words.slice(0, 300)) {
    if (!w || w.length > 1_000 || w.startsWith("-") || /^[\\/]{2}/.test(w)) continue;
    const own = isWindows ? w.replace(/^(?:\/mnt)?\/([a-z])(?=\/|$)/i, "$1:/") : w;
    const path = /^~(?=$|[\\/])/.test(own) ? join(homedir(), own.slice(1)) : resolve(cwd, own);
    if (isTooWide(path) || SYSTEM.test(path)) continue;
    for (const at of await namesOf(path)) {
      if (![path, at].some((p) => inside(p, folder) || inside(folder, p)) && !isTooWide(at) && !SYSTEM.test(at) && (await isThere(at))) found.add(at);
    }
  }
  return [...found].filter((p) => ![...found].some((other) => other !== p && inside(p, other))).slice(0, 20);
}

/**
 * Before a command or an edit. Waits until the project as it was has been noted,
 * and keeps what else this is about to change: files outside the project, and what
 * the AI has done so far if the command could delete that.
 */
export async function undoBefore(input: UndoInput, ai: string): Promise<{ ask: string } | undefined> {
  const session = sessionOf(input);
  if (!session || !(await isWanted())) return;
  const cwd = resolve(input.cwd ?? ".");
  const { files, command } = nextStep(input);
  const paths = files.map((f) => resolve(cwd, f));
  const real = await Promise.all(paths.map(whereReally));
  const own = await Promise.all([stateDir(), configDir()].map(whereReally));
  if (paths.some(isAboutPail) || real.some((p) => own.some((dir) => inside(p, dir))) || (risk(command) !== "none" && isAboutPail(command))) {
    return { ask: "This would change Pail's own files on this computer. They hold what's needed to undo what AIs did here." };
  }
  let now = await readNow(session);
  // Nothing was noted for what's going on now: something started it other than a person, or the plugin was only just put in.
  if (!now || now.isOver) {
    const fresh = await changeNow(session, (n) => (n && !n.isOver ? null : { key: newId([]), at: Date.now(), last: n?.last, log: n?.log }));
    // guard.mjs had nothing to put this step with.
    if (fresh) await appendFile(didPath({ session, key: fresh.key }), `${JSON.stringify(paths.length > 0 ? paths : 1)}\n`, { mode: 0o600 }).catch(() => {});
    now = fresh ?? (await readNow(session));
    if (!now) return;
  }
  if (!now.isReady || !now.folder) now = await begin(input, ai, now);
  const folder = now.folder!;
  const level = paths.length > 0 ? "some" : risk(command);
  const reachesOut = paths.length > 0 ? now.isNamedOnly || real.some((p) => !inside(p, folder)) : level === "high";
  if (!reachesOut && level !== "high") return;
  await withKept(folder, async (k) => {
    const turn = k.journal.turns.findLast((t) => t.session === session && t.key === now.key);
    if (!turn) return;
    const isOnlyNamed = isNamedOnly(k.journal);
    if (level === "high" && !isOnlyNamed) {
      const { id: tree } = await look(k);
      if (tree !== (turn.checks.at(-1)?.tree ?? turn.before)) turn.checks = [...turn.checks, { id: newId(idsIn(k.journal)), at: new Date().toISOString(), command: plain(command, 100).replace(/\s+/g, " "), tree }].slice(-50);
    }
    // What's in the project has been noted with the rest of it.
    const about = paths.length > 0 ? (await Promise.all(paths.map(namesOf))).flat().filter((p) => isOnlyNamed || !inside(p, folder)) : await namedOutside(command, cwd, isOnlyNamed ? stateDir() : folder);
    for (const at of about) {
      const info = await lstat(at).catch(() => null);
      if (!info?.isDirectory()) {
        turn.outside[at] ??= { before: await entryOf(k, at) };
        continue;
      }
      const all = await readProject(at, [], { exact: true, most: MOST_OUTSIDE }).catch(() => null);
      if (!all || all.files.reduce((n, f) => n + f.size, 0) > MOST_OUTSIDE_BYTES) continue;
      await mapLimit(all.files, 16, async (f) => (turn.outside[f.absolute] ??= { before: await entryOf(k, f.absolute) }));
      for (const l of all.symlinks) turn.outside[join(at, l.path)] ??= { before: { to: l.to } };
    }
    await k.store.flush();
    await saveJournal(k);
  });
}
/** Where a file really is or would be, whatever links lead there. */
async function whereReally(path: string): Promise<string> {
  for (let at = path; ; at = dirname(at)) {
    const real = await realpath(at).catch(() => null);
    if (real !== null) return join(real, relative(at, path));
    if (dirname(at) === at) return path;
  }
}

/**
 * What a name leads to, by the one name that it really has: somebody can have come through a link,
 * or by one of Windows' short names, and then the same file would seem to be two. A link itself
 * is one more, because a command can take that away as well.
 */
async function namesOf(path: string): Promise<string[]> {
  const [real, way] = await Promise.all([whereReally(path), whereReally(dirname(path))]);
  const at = join(way, basename(path));
  return at !== real && (await lstat(at).catch(() => null))?.isSymbolicLink() ? [at, real] : [real];
}

/** Lets go of what's old, or too much. */
async function tidy(k: Kept) {
  const isOld = (t: Turn) => Date.parse(t.at) < Date.now() - KEEP_MS;
  const treeSizes = new Map<string, number>();
  for (const id of await readdir(join(k.dir, "trees")).catch(() => [] as string[])) treeSizes.set(id, (await lstat(treePath(k, id)).catch(() => null))?.size ?? 0);
  const isFull = k.store.bytes() + [...treeSizes.values()].reduce((a, b) => a + b, 0) > MOST_BYTES * FULL;
  const isDue = Date.parse(k.journal.tidiedAt ?? "") < Date.now() - 24 * 60 * 60 * 1000;
  k.journal.tidiedAt ??= new Date().toISOString();
  if (!isFull && !isDue && k.journal.turns.length <= MOST_TURNS) return;
  // From the last one back, each with what the ones after it don't need already, for as long as there's room.
  const wanted = new Set<string>();
  const trees = new Set<string>();
  const turns: Turn[] = [];
  let bytes = 0;
  for (const t of k.journal.turns.filter((t) => !isOld(t)).slice(-MOST_TURNS).reverse()) {
    const contents = new Set<string>();
    const own = new Set([t.before, ...(t.after ? [t.after] : []), ...t.checks.map((c) => c.tree)].filter((id) => !trees.has(id)));
    let more = 0;
    const add = (e?: Entry | null) => {
      if (!e || !isHeld(e) || wanted.has(e.h) || contents.has(e.h)) return;
      contents.add(e.h);
      more += k.store.sizeOf(e.h);
    };
    for (const id of own) {
      more += treeSizes.get(id) ?? 0;
      Object.values((await readTree(k, id).catch(() => null))?.files ?? {}).forEach(add);
    }
    for (const o of Object.values(t.outside)) add(o.before), add(o.after);
    if (isFull && turns.length > 0 && bytes + more > MOST_BYTES * (turns.length < FEW_TURNS ? FEW_SHARE : SHARE)) break;
    bytes += more;
    contents.forEach((h) => wanted.add(h));
    own.forEach((id) => trees.add(id));
    turns.unshift(t);
  }
  k.journal.turns = turns;
  k.journal.tidiedAt = new Date().toISOString();
  await k.store.tidy(wanted);
  for (const id of treeSizes.keys()) if (!trees.has(id)) await rm(treePath(k, id), { force: true }).catch(() => {});
  // Projects nobody has worked in for as long, and sessions that are long over.
  for (const other of await readdir(undoDir()).catch(() => [] as string[])) {
    const dir = join(undoDir(), other);
    if (dir === k.dir) continue;
    if (other === "now") {
      for (const f of await readdir(dir).catch(() => [] as string[])) if (((await lstat(join(dir, f)).catch(() => null))?.mtimeMs ?? Infinity) < Date.now() - KEEP_MS) await rm(join(dir, f), { force: true }).catch(() => {});
    } else if (((await lstat(join(dir, "journal.json")).catch(() => null))?.mtimeMs ?? Infinity) < Date.now() - KEEP_MS) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// ── What changed ──────────────────────────────────────────────────────────

interface Step {
  turn: Turn;
  before: Files;
  after: Files;
  /** Of these it isn't sure that the AI did them. */
  theirs: ReadonlySet<string>;
}
const isIn = (path: string, out: readonly string[]) => out.some((o) => o === "." || path === o || path.startsWith(`${o}/`));

/** From one look to the next: what's different, without what wasn't looked at in one of them. */
function between(a: Tree, b: Tree): Pick<Step, "before" | "after"> {
  const step = { before: noFiles(), after: noFiles() };
  for (const path of new Set([...Object.keys(a.files), ...Object.keys(b.files)])) {
    const [from, to] = [a.files[path], b.files[path]];
    if (same(from, to) || (!from && isIn(path, a.out)) || (!to && isIn(path, b.out))) continue;
    if (from) step.before[path] = from;
    if (to) step.after[path] = to;
  }
  return step;
}
/** What a request changed, or what it changed from one of its commands on. Up to `now` if it's still going. */
async function stepOf(k: Kept, turn: Turn, now: string, from?: Check): Promise<Step> {
  const [a, b] = await Promise.all([readTree(k, from?.tree ?? turn.before), readTree(k, turn.after ?? now)]);
  const step = between(a, b);
  for (const [path, o] of Object.entries(turn.outside)) {
    const after = o.after === undefined ? await entryOf(k, path) : o.after;
    if (same(o.before, after)) continue;
    if (o.before) step.before[path] = o.before;
    if (after) step.after[path] = after;
  }
  return { turn, ...step, theirs: new Set(turn.after === undefined ? await changedSince(k.folder, step, await lastStep(turn)) : turn.theirs) };
}
/** The same, or null if the record of it is damaged. */
const stepIfKnown = (k: Kept, turn: Turn, now: string) => stepOf(k, turn, now).catch((err: unknown) => (err instanceof Problem ? null : Promise.reject(err)));
const pathsOf = (s: Pick<Step, "before" | "after">) => [...new Set([...Object.keys(s.before), ...Object.keys(s.after)])].sort();

const MOST_TEXT = 512 * 1024;
async function textOf(k: Kept, e: Entry | undefined): Promise<string | null> {
  if (!e) return "";
  if (isLink(e)) return `link to ${e.to}\n`;
  if (!isHeld(e) || e.s > MOST_TEXT) return null;
  const bytes = await k.store.read(e.h).catch(() => null);
  if (!bytes || bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

const many = (n: number, what = "file") => `${n.toLocaleString("en")} ${what}${n === 1 ? "" : "s"}`;
const some = (all: string[], most: number) => `${all.slice(0, most).join("\n")}${all.length > most ? `\n  and ${all.length - most} more` : ""}`;

/** Each file it changed, in a line. One that has only another name now is said to have moved. */
async function linesOf(k: Kept, step: Pick<Step, "before" | "after">, most = 40) {
  const gone = pathsOf(step).filter((p) => !step.after[p]);
  const lines: string[] = [];
  const moved = new Set<string>();
  const came = new Map<string, string>();
  for (const p of pathsOf(step)) {
    const [from, to] = [step.before[p], step.after[p]];
    if (from || !to || !isHeld(to) || to.s === 0) continue;
    const was = gone.find((g) => !moved.has(g) && same(step.before[g], to));
    if (was) moved.add(was), came.set(p, was);
  }
  let counted = 0;
  for (const p of pathsOf(step)) {
    if (moved.has(p)) continue;
    const [from, to] = [step.before[p], step.after[p]];
    if (came.has(p)) lines.push(`  moved    ${came.get(p)} to ${p}`);
    else if (!to) lines.push(`  deleted  ${p}${from && !isHeld(from) && !isLink(from) ? " (there's no copy: it was too big, or in use)" : ""}`);
    else if (!from) lines.push(`  added    ${p}`);
    else {
      const [a, b] = counted++ < most ? await Promise.all([textOf(k, from), textOf(k, to)]) : [null, null];
      const parts = a !== null && b !== null ? diffLines(a, b, { timeout: 200 }) : undefined;
      const count = (key: "added" | "removed") => parts!.filter((x) => x[key]).reduce((n, x) => n + x.count, 0);
      lines.push(`  changed  ${p}${parts ? ` (+${count("added")} -${count("removed")})` : ""}${isHeld(from) || isLink(from) ? "" : " (there's no copy of how it was: too big, or in use)"}`);
    }
  }
  return lines;
}

const minute = (at: string) => `${at.slice(0, 16).replace("T", " ")} UTC`;
const ago = (at: string) => {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 60_000));
  if (minutes < 1) return "just now";
  const [n, unit] = minutes < 90 ? [minutes, "minute"] : minutes < 36 * 60 ? [Math.round(minutes / 60), "hour"] : [Math.round(minutes / 1440), "day"];
  return `${n} ${unit}${n === 1 ? "" : "s"} ago`;
};
const titleOf = (t: Turn) => (t.undoes ? `an undo of ${t.undoes.join(", ")}${t.isCut ? ", which was stopped halfway" : ""}` : t.asked ? `“${t.asked}”` : "something that wasn't typed");

/** Others at work in the same folder at the same time: what changed then may be theirs. */
const alongside = (j: Journal, t: Turn) => j.turns.filter((o) => o !== t && o.session !== t.session && !o.undoes && o.at < (t.until ?? new Date().toISOString()) && (o.until ?? new Date().toISOString()) > t.at);
const aboutGit = (t: Turn) => {
  const [a, b] = (t.head ?? []).map((h) => h!.split("@"));
  if (!a || !b || (a[0] === b[0] && a[1] === b[1])) return [];
  return [a[0] !== b[0] ? `  Git went from ${a[0]} to ${b[0]}. Undo puts files back, and leaves Git where it is.` : `  Git went from commit ${a[1]} to ${b[1]}. Undo puts files back, and leaves the commits.`];
};

/** What went wrong in the last day, if anything did: some of what was asked since may not be in the list. */
const lastTrouble = async () => {
  const trouble = (await kept(troublePath()).catch(() => null))?.trim() ?? "";
  return Date.parse(trouble.slice(0, 24)) > Date.now() - 24 * 60 * 60 * 1000 ? `The last time something went wrong with noting it: ${trouble}` : "";
};
const nothingYet = async () => ["Nothing has been noted in this folder yet. The Pail plugin notes what each request changes, from the next one on: https://pailsafe.com/agents/setup", await lastTrouble()].filter(Boolean).join("\n");
/** For the list. Paths in a line, as many as anybody reads. */
const maybeTheirs = ({ theirs }: Step) =>
  theirs.size === 0 ? [] : [`  Changed after the AI was stopped, so maybe by the person, and undo leaves ${theirs.size === 1 ? "it" : "them"} alone: ${[...theirs].sort().slice(0, 5).join(", ")}${theirs.size > 5 ? ` and ${theirs.size - 5} more` : ""}`];
const OFF = "Undo is turned off on this computer. To have it: npx pailsafe undo on";

const find = (j: Journal, id: string) => {
  const wanted = id.trim().toLowerCase();
  for (const turn of j.turns) {
    if (turn.id === wanted) return { turn };
    const check = turn.checks.find((c) => c.id === wanted);
    if (check) return { turn, check };
  }
  throw new Problem(`There's no change called ${id} here. Ask for the list to see which there are.`);
};

/** What AIs changed in a project, or all about one of those. */
export async function changes(at: string, id?: string): Promise<string> {
  if (!(await undoIsOn())) throw new Problem(OFF);
  const folder = await folderOf(at);
  return withKept(folder, async (k) => {
    if (k.journal.turns.length === 0) return nothingYet();
    const { id: now } = await look(k);
    await closeStale(k, now);
    if (id) {
      const { turn, check } = find(k.journal, id);
      const step = await stepOf(k, turn, now, check);
      const parts: string[] = [];
      let room = 50_000;
      for (const p of pathsOf(step)) {
        const [a, b] = await Promise.all([textOf(k, step.before[p]), textOf(k, step.after[p])]);
        if (a === null || b === null || room <= 0) continue;
        const patch = createTwoFilesPatch(step.before[p] ? p : "(not there)", step.after[p] ? p : "(deleted)", a, b, undefined, undefined, { context: 3, timeout: 500 });
        if (!patch) continue;
        const text = patch.replace(/^=+\n/, "");
        parts.push(text.length > room ? `${text.slice(0, room)}\n(and more)` : text);
        room -= text.length;
      }
      return [
        `${turn.id}  ${minute(turn.at)}, ${turn.ai}: ${titleOf(turn)}${check ? `, from this on: ${check.command}` : ""}`,
        ...(await linesOf(k, step)),
        ...maybeTheirs(step),
        ...aboutGit(turn),
        ...(turn.checks.length && !check ? ["", "Before each of these commands it was noted again. Give the name in front to undo only from there on:", ...turn.checks.map((c) => `  ${c.id}  ${minute(c.at)}  ${c.command}`)] : []),
        ...(parts.length ? ["", ...parts] : []),
      ].join("\n");
    }
    const blocks: string[] = [];
    for (const t of [...k.journal.turns].reverse()) {
      if (blocks.length >= 20) break;
      const step = await stepIfKnown(k, t, now);
      if (!step) {
        blocks.push(`${t.id}  ${minute(t.at)}, ${ago(t.at)}, ${t.ai}: ${titleOf(t)}\n  Pail's record of this one is damaged, so it can't be undone.`);
        continue;
      }
      const lines = await linesOf(k, step, 10);
      if (lines.length === 0) continue;
      const others = alongside(k.journal, t);
      blocks.push([`${t.id}  ${minute(t.at)}, ${ago(t.at)}, ${t.ai}: ${titleOf(t)}${t.after === undefined ? " (still going)" : ""}`, some(lines, 10), ...maybeTheirs(step), ...aboutGit(t), ...(others.length ? [`  Another session was at work here at the same time, so some of this may be its doing.`] : [])].join("\n"));
    }
    await saveJournal(k);
    if (blocks.length === 0) return `Nothing has changed in ${folder} in the last ${KEEP_DAYS} days that AIs were asked for.`;
    return [`What changed in ${folder}, the last first:`, ...blocks, `To see one, line by line: pailsafe changes <name>. To undo the last: pailsafe undo. Another: pailsafe undo <name>. That and everything since: pailsafe undo <name> --since. This is kept on this computer for ${KEEP_DAYS} days.`, await lastTrouble()].filter(Boolean).join("\n\n");
  });
}

// ── Undoing ───────────────────────────────────────────────────────────────

export interface UndoRequest {
  /** Which change: a request, or a command in one. The last that changed anything, if it isn't said. */
  id?: string;
  /** Everything that was changed after it too. */
  since?: boolean;
  /** Only these, or what's in these folders. */
  files?: string[];
  /** Also what somebody has changed since. */
  anyway?: boolean;
}

/** So long after another session was at work, "undo that" can still be about either. */
const RECENT_MS = 60 * 60 * 1000;
const touchedNow = () => new Problem("somebody changed it just now, so it's left as it is");
/** What a file looks like on the disk, if there's still in it what there was when this began. */
async function stampOfSame(path: string, was: Entry | null) {
  const stamp = await lookAt(path);
  const isSame = !was ? stamp === "nothing" : isLink(was) ? (await readlink(path).catch(() => null)) === was.to : isHeld(was) && stamp !== "other" && stamp !== "nothing" && (await patiently(() => hashOfFile(path))) === was.h;
  if (!isSame) throw touchedNow();
  return stamp;
}
/** Gives a file, and the folders on the way to it, the capitals they had. */
async function recase(folder: string, path: string) {
  let at = folder;
  for (const part of path.split("/")) {
    const names = await readdir(at);
    const name = names.includes(part) ? part : names.find((n) => n.toLowerCase() === part.toLowerCase());
    if (name === undefined) return;
    if (name !== part) await patiently(() => rename(join(at, name), join(at, part)));
    at = join(at, part);
  }
}

/** Whether a file, and each folder on the way to it, has these very capitals. */
async function isWritten(folder: string, path: string) {
  let at = folder;
  for (const part of path.split("/")) {
    if (!(await readdir(at).catch((): string[] => [])).includes(part)) return false;
    at = join(at, part);
  }
  return true;
}

/** Whether every folder on the way to a file is one, and in the project: not a link that leads somewhere else. What's in `going` is taken away first. */
async function wayTo(path: string, root: string, going: ReadonlySet<string>): Promise<{ inTheWay?: string; isGoing?: boolean }> {
  let isGoing = false;
  for (let at = dirname(path); ; at = dirname(at)) {
    if (going.has(at)) isGoing = true;
    const info = going.has(at) ? null : await lstat(at).catch(() => null);
    if (info?.isSymbolicLink() && at !== root) return { inTheWay: `${at} is a link now` };
    if (info && !info.isDirectory() && at !== root) return { inTheWay: `${at} is a file now` };
    if (at === root || dirname(at) === at) return { isGoing };
  }
}

export async function undo(at: string, { id, since = false, files = [], anyway = false }: UndoRequest = {}, by = "you"): Promise<string> {
  if (!(await undoIsOn())) throw new Problem(OFF);
  const folder = await folderOf(at);
  return withKept(folder, async (k) => {
    if (k.journal.turns.length === 0) throw new Problem(await nothingYet());
    const now = await look(k);
    await closeStale(k, now.id);
    const { turns } = k.journal;
    const absolute = (p: string) => (isAbsolute(p) ? p : join(folder, p));
    const inNow = finder(now.tree.files);
    const steps: Step[] = [];
    /** Whether anything of it is left. One that was undone already isn't the last any more, so asking again goes further back. */
    const isStanding = async (step: Step) => {
      const isStill = await Promise.all(pathsOf(step).map(async (p) => !same(step.before[p], now.tree.files[p] ?? (inNow(p) ? null : await entryOf(k, absolute(p))))));
      return isStill.includes(true);
    };
    if (id) {
      const { turn, check } = find(k.journal, id);
      steps.push(await stepOf(k, turn, now.id, check));
      if (since) for (const t of turns.slice(turns.indexOf(turn) + 1)) steps.push(await stepOf(k, t, now.id));
    } else {
      if (since) throw new Problem("Since which change? Give its name.");
      for (const t of [...turns].reverse()) {
        if (t.undoes) continue;
        const step = await stepIfKnown(k, t, now.id);
        if (!step || !(await isStanding(step))) continue;
        steps.push(step);
        break;
      }
    }
    const [first] = steps;
    // An AI doesn't know what others were asked here in the meantime, and "that" is what its own person said to it.
    if (first && !id && by !== "you") {
      const recent = turns.filter((t) => !t.undoes && t.session !== first.turn.session && Date.parse(t.until ?? new Date().toISOString()) > Date.now() - RECENT_MS);
      const last = new Map<string, Turn>();
      for (const t of recent) {
        const step = await stepIfKnown(k, t, now.id);
        if (step && (await isStanding(step))) last.set(t.session, t);
      }
      if (last.size > 0) throw new Problem(`More than one session has changed things here in the last hour, so say which of these is meant, by its name. Nothing has been undone yet.\n${[first.turn, ...last.values()].map((t) => `  ${t.id}  ${minute(t.at)}, ${t.ai}: ${titleOf(t)}`).join("\n")}`);
    }
    const only = (await Promise.all(files.map((f) => namesOf(resolve(at, f))))).flat();
    const isAskedFor = (p: string) => only.length === 0 || only.some((o) => inside(absolute(p), o));
    const finders = steps.map(({ turn, before, after, theirs }) => ({ turn, theirs: new Set([...theirs].map(one)), before: finder(before), after: finder(after) }));
    const touched = [...new Map(steps.flatMap(pathsOf).filter(isAskedFor).sort().map((p) => [one(p), p])).values()].map((p) => {
      const of = finders.filter((s) => s.before(p) || s.after(p));
      const [was, last, here] = [of[0]!.before(p), of.at(-1)!.after(p), inNow(p)];
      // It gets its old name back if that's something it lost, and otherwise keeps the one it has.
      const path = was && last?.name !== was.name ? was.name : (here?.name ?? was?.name ?? p);
      return { path, of, want: was?.e ?? null, here };
    });
    if (!first || touched.length === 0) throw new Problem(files.length && first ? `It didn't change ${files.join(" or ")}.` : "There's nothing to undo: no request has changed anything here that isn't undone already.");

    // Another session was at work at the same time, and both looked at the whole project. What each of them did tells whose something is.
    interface Beside {
      turn: Turn;
      did: Did;
      has: (path: string) => boolean;
    }
    const besides = new Map<Turn, Beside[]>();
    for (const { turn } of steps) {
      const found: Beside[] = [];
      for (const other of alongside(k.journal, turn)) {
        const step = steps.some((s) => s.turn === other) ? null : await stepIfKnown(k, other, now.id);
        if (step) {
          const all = new Set<string>(pathsOf(step).map(one));
          found.push({ turn: other, did: await didOf(k, other), has: (path: string) => all.has(one(path)) });
        }
      }
      if (found.length > 0) besides.set(turn, found);
    }
    const hasNamed = (did: Did, path: string) => did.files.some((f: string) => one(f) === one(path));
    const whoElse = async (path: string, of: Turn[]) => {
      for (const turn of of) {
        const mine = besides.has(turn) ? await didOf(k, turn) : null;
        const other = besides.get(turn)?.find((o) => o.has(path) && (hasNamed(o.did, path) || (o.did.isRunning && !hasNamed(mine!, path))));
        if (other) return other.turn;
      }
    };

    const plan: { path: string; want: Entry | null; have: Entry | null; isRenamed: boolean }[] = [];
    const already: string[] = [];
    const left: string[] = [];
    const lost: string[] = [];
    const going = new Set<string>();
    // What it made first: that may be in the way of what was there.
    for (const { path, of, want, here } of [...touched.filter((p) => !p.want), ...touched.filter((p) => p.want)]) {
      // What isn't in the project's own list may still be there: outside it, or left out of it by now.
      const { inTheWay, isGoing } = await wayTo(absolute(path), isAbsolute(path) ? dirname(path) : folder, going);
      if (inTheWay) {
        // What's at the end of that link is something else, so it's neither looked at nor touched.
        if (want) left.push(`  ${path}: ${inTheWay}`);
        else already.push(path);
        continue;
      }
      const have = here?.e ?? (isGoing ? null : await entryOf(k, absolute(path)));
      const isRenamed = want !== null && here !== undefined && here.name !== path;
      if (same(want, have) && !isRenamed) {
        already.push(path);
        continue;
      }
      if (want && !isHeld(want) && !isLink(want)) {
        lost.push(path);
        continue;
      }
      const isTheirs = !of.slice(1).every((s, i) => same(of[i]!.after(path)?.e, s.before(path)?.e)) || !same(of.at(-1)!.after(path)?.e, have);
      const other = await whoElse(path, of.map((s) => s.turn));
      if (have && !isHeld(have) && !isLink(have)) left.push(`  ${path}: there's no copy of it as it is now, because it's too big or in use`);
      else if (isTheirs && !anyway) {
        const later = turns.slice(turns.indexOf(of.at(-1)!.turn) + 1);
        const who = (await Promise.all(later.map(async (t) => ({ t, s: await stepIfKnown(k, t, now.id) })))).findLast(({ s }) => s?.before[path] || s?.after[path])?.t;
        left.push(`  ${path}: it was changed again after that${who ? `, by ${who.id} ${titleOf(who)}` : ", and not by an AI Pail knows of"}`);
      } else if (!anyway && of.some((s) => s.theirs.has(one(path)))) left.push(`  ${path}: it was changed after the AI was stopped, so that may have been the person`);
      else if (!anyway && other) left.push(`  ${path}: ${other.id} ${titleOf(other)} was at work at the same time, so it may be from that`);
      else {
        plan.push({ path, want, have, isRenamed });
        if (!want) going.add(absolute(path));
      }
    }
    await k.store.flush();

    const names = [...new Set(steps.map((s) => s.turn.id))];
    // Written down before anything is touched. If it's stopped halfway, what it had replaced by then can be had back too.
    let own: Turn | undefined;
    if (plan.length > 0) {
      const goal: Tree = { files: Object.assign(noFiles(), now.tree.files), out: now.tree.out };
      const id = newId(idsIn(k.journal));
      own = { id, key: id, session: `undo-${id}`, ai: by, at: new Date().toISOString(), before: now.id, checks: [], outside: {}, undoes: names };
      for (const { path, want, have } of plan) {
        const here = inNow(path);
        if (isAbsolute(path) || (!here && isIn(path, now.tree.out))) {
          own.outside[absolute(path)] = { before: have, goal: want };
          continue;
        }
        if (here) delete goal.files[here.name];
        if (want) goal.files[path] = want;
      }
      own.goal = await saveTree(k, goal);
      turns.push(own);
      await saveJournal(k);
    }

    const back: string[] = [];
    const removed: string[] = [];
    const failed: string[] = [];
    const done: typeof plan = [];
    const attempt = async (p: (typeof plan)[number], work: () => Promise<void>, to: string[]) => {
      try {
        await work();
        to.push(p.path);
        done.push(p);
      } catch (err) {
        failed.push(`  ${p.path}: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    // What it made goes first: a file can be where a folder was.
    const emptied = new Set<string>();
    for (const p of plan) {
      if (p.want) continue;
      const target = absolute(p.path);
      await attempt(p, async () => whileStill(target, await stampOfSame(target, p.have), () => rm(target, { force: true }), touchedNow), removed);
      emptied.add(dirname(target));
    }
    const were = new Set(Object.keys({ ...(await readTree(k, first.turn.before)).files }).flatMap((p) => p.split("/").map((_, i, all) => all.slice(0, i).join("/"))));
    for (const dir of [...emptied].sort((a, b) => b.length - a.length)) {
      for (let d = dir; inside(d, folder) && d !== folder && !were.has(toPosix(relative(folder, d))); d = dirname(d)) if (!(await rmdir(d).then(() => true, () => false))) break;
    }
    // One at a time: several can be in a folder that gets its capitals back.
    for (const p of plan) if (p.isRenamed) await recase(folder, p.path).catch(() => {});
    await mapLimit(plan.filter((p) => p.want), 8, (p) =>
      attempt(
        p,
        async () => {
          const target = absolute(p.path);
          const want = p.want!;
          // Then nothing is done to it, or the old name and the new one would seem to be two files.
          if (p.isRenamed && !(await isWritten(folder, p.path))) throw new Problem("it couldn't have its old name back, because a program is using it or its folder. Close that, and undo it again");
          await mkdir(dirname(target), { recursive: true });
          if ((await lstat(target).catch(() => null))?.isDirectory()) await rmdir(target);
          const stamp = await stampOfSame(target, p.have);
          if (same(want, p.have)) return;
          const temp = besideFor(target, own!.id);
          try {
            if (isLink(want)) await symlink(want.to, temp, isWindows && (await lstat(resolve(dirname(target), want.to)).catch(() => null))?.isDirectory() ? "junction" : undefined);
            else {
              const { h, m } = want as Held;
              // Nobody else can look into it before it's as it was.
              await writeFile(temp, await k.store.read(h), { flag: "wx", mode: m === undefined ? 0o666 : 0o600 });
              if (m !== undefined) await chmod(temp, m);
            }
            await whileStill(target, stamp, () => rename(temp, target), touchedNow);
          } catch (err) {
            await rm(temp, { force: true }).catch(() => {});
            throw err;
          }
        },
        back,
      ),
    );

    if (own) {
      await closeUndo(k, own, (await look(k)).tree, new Set(done.flatMap((p) => [p.path, absolute(p.path)])));
      if (done.length === 0) turns.splice(turns.indexOf(own), 1);
    }
    await saveJournal(k);

    const what = steps.length > 1 ? `everything from ${first.turn.id} ${titleOf(first.turn)} on` : `${first.turn.id} ${titleOf(first.turn)}`;
    const said = [
      done.length ? `Undid ${what}: ${[...(back.length ? [`${many(back.length)} as ${back.length === 1 ? "it was" : "they were"}`] : []), ...(removed.length ? [`${many(removed.length)} it had made ${removed.length === 1 ? "is" : "are"} gone`] : [])].join(", ")}.` : left.length || lost.length || failed.length ? `Nothing was undone of ${what}.` : `${what[0]!.toUpperCase()}${what.slice(1)} is undone already.`,
      ...(back.length ? [some(back.sort().map((p) => `  put back  ${p}`), 40)] : []),
      ...(removed.length ? [some(removed.sort().map((p) => `  removed   ${p}`), 40)] : []),
      ...(left.length ? [`${many(left.length)} left alone:\n${some(left.sort(), 20)}\nTo undo ${left.length === 1 ? "that" : "those"} as well: pailsafe undo ${id ?? first.turn.id}${since ? " --since" : ""} --anyway (the anyway option of the tool).`] : []),
      ...(lost.length ? [`${many(lost.length)} can't be put back, because ${lost.length === 1 ? "it was" : "they were"} too big to keep on this computer, or in use:\n${some(lost.map((p) => `  ${p}`), 20)}`] : []),
      ...(failed.length ? [`${many(failed.length)} NOT put back:\n${some(failed, 20)}`] : []),
      ...steps.flatMap((s) => aboutGit(s.turn)),
      ...(own && done.length > 0 ? [`To take this back: pailsafe undo ${own.id}`] : []),
    ].join("\n");
    if (done.length === 0 && (left.length || lost.length || failed.length)) throw new Problem(said);
    return said;
  });
}
