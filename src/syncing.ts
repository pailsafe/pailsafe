// The program that keeps folders the same while the computer is on, and the commands
// around it. It hears from the computer when something in a folder changes, and from
// Pail when something changes there, so nothing is asked over and over. It starts with
// the command, with an AI that has Pail's tools, or when the person logs in, if they
// want that. There's only ever one, and the newest version takes over from an older one.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { copyFile, mkdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createFolderClient, parseFolderKey } from "./ai-folder";
import { configDir, folderKey, Problem, server, stateDir } from "./config";
import { home } from "./files";
import { plural, size, utc } from "./look";
import { SKIP_DIRS, skipFile, toPosix } from "./folder";
import { keep, kept, patiently, pause } from "./keep";
import { readProject } from "./project";
import { allRules } from "./rules";
import { alone, beingChanged } from "./save";
import { forgetState, inside, isOffline, newMemory, openRemote, syncDir, syncOnce, type Memory, type Remote, type Round, type SyncedFolder, type Trouble } from "./sync";
import { PailApiError, safePath } from "./upload";

/** Nothing has been written for this long: somebody has stopped typing, or a program is done. But it never waits longer than MOST_WAIT_MS. */
const QUIET_MS = Number(process.env.PAIL_SYNC_QUIET_MS ?? 2_000);
const MOST_WAIT_MS = 15_000;
/** Everything is looked at again this often, in case the computer forgot to say that something changed. */
const FULL_MS = Number(process.env.PAIL_SYNC_FULL_MS ?? 5 * 60_000);
/** The same where it can't say so at all. */
const BLIND_MS = 30_000;
const LISTEN_SECONDS = 25;

// ── Which folders ─────────────────────────────────────────────────────────

const syncedPath = () => join(configDir(), "synced.json");
export async function syncedFolders(): Promise<SyncedFolder[]> {
  const text = await kept(syncedPath());
  if (!text?.trim()) return [];
  try {
    return JSON.parse(text) as SyncedFolder[];
  } catch {
    throw new Problem(`${syncedPath()} is damaged, so Pail can't tell which folders to keep the same. Remove that file, then add them again: npx pailsafe sync "folder"`);
  }
}
const change = (how: (all: SyncedFolder[]) => SyncedFolder[]) =>
  alone(syncedPath(), async () => {
    const next = how(await syncedFolders());
    await keep(syncedPath(), `${JSON.stringify(next, null, 1)}\n`);
    return next;
  });

const isCaseBlind = process.platform === "win32" || process.platform === "darwin";
const sameFolder = (a: string, b: string) => (isCaseBlind ? a.toLowerCase() === b.toLowerCase() : a === b);
const really = async (path: string) => {
  const at = resolve(home(path));
  return realpath(at).catch(() => at);
};
const placeOf = (at: string) => (at ? `"${at}" in your AI folder` : "your whole AI folder");

// ── What it's doing ───────────────────────────────────────────────────────

type Doing = "starting" | "working" | "done" | "asks" | "missing" | "stopped" | "offline";
interface FolderStatus {
  doing: Doing;
  /** How far, while it's working. */
  progress?: [done: number, of: number];
  files: number;
  /** When it was last looked at. */
  lookedAt?: string;
  /** When it was last all the same. */
  at?: string;
  /** When something last came or went. */
  changedAt?: string;
  troubles: Trouble[];
  asks?: { side: "here" | "Pail"; count: number; some: string[]; question: string };
  why?: string;
}
interface Status {
  pid: number;
  version: string;
  folders: Record<string, FolderStatus>;
}
const statusPath = () => join(syncDir(), "status.json");
const runningPath = () => join(syncDir(), "running");
const leavePath = () => join(syncDir(), "leave");
/** Somebody wants to know how it is, so it has a look. */
const lookPath = () => join(syncDir(), "look");
const readStatus = async () => {
  try {
    return JSON.parse((await kept(statusPath())) ?? "null") as Status | null;
  } catch {
    return null;
  }
};
export const isRunning = () => beingChanged(runningPath());

function statusOf(r: Round, before: FolderStatus | undefined): FolderStatus {
  const now = new Date().toISOString();
  const didAnything = r.sent.length + r.brought.length + r.removed.length + r.merged.length + r.conflicts.length > 0;
  const isDone = !r.asks && !r.isMissing && !r.stopped && !r.isOffline && (r.again === undefined || r.again > 1_000);
  return {
    doing: r.isMissing ? "missing" : r.stopped ? "stopped" : r.asks ? "asks" : r.isOffline ? "offline" : isDone ? "done" : "working",
    files: r.isMissing ? (before?.files ?? 0) : r.files,
    lookedAt: now,
    at: isDone ? now : before?.at,
    changedAt: didAnything ? now : before?.changedAt,
    troubles: r.troubles.slice(0, 50),
    ...(r.asks ? { asks: { side: r.asks.side, count: r.asks.paths.length, some: r.asks.paths.slice(0, 5), question: r.asks.question } } : {}),
    ...(r.stopped ? { why: r.stopped.message } : {}),
  };
}

const ago = (iso: string) => {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  return s < 60 ? "just now" : s < 3600 ? `${plural(Math.round(s / 60), "minute")} ago` : s < 86_400 ? `${plural(Math.round(s / 3600), "hour")} ago` : utc(new Date(iso));
};

/** What the person was last asked about a folder. More can be gone by the time they answer, and they haven't said yes to that. */
const askedPath = (f: SyncedFolder) => join(syncDir(), `asked-${f.id}`);

/** What to say about one folder. */
async function say(f: SyncedFolder, s: FolderStatus | undefined, isOn: boolean, once = ""): Promise<string> {
  const lines = [`${f.folder} is kept the same as ${placeOf(f.at)}${f.settings ? ", with settings and hooks from your other computers" : ""}.`];
  if (!isOn) lines.push("Pail isn't doing it right now. To start it: npx pailsafe sync");
  else if (!s || s.doing === "starting") lines.push("Starting.");
  else if (s.doing === "working") lines.push(s.progress && s.progress[1] > 0 ? `Working: ${s.progress[0].toLocaleString("en")} of ${plural(s.progress[1])}.` : "Working.");
  else if (s.doing === "done") lines.push(`All the same: ${plural(s.files)}.${s.changedAt ? ` Last change ${ago(s.changedAt)}.` : ""}`);
  else if (s.doing === "missing") lines.push("The folder isn't there, so nothing is done until it is. If it's gone for good, stop with: npx pailsafe sync stop \"" + f.folder + "\"");
  else if (s.doing === "offline") lines.push(`Pail can't be reached. It goes on when it can.${s.at ? ` Last all the same ${ago(s.at)}.` : ""}`);
  else if (s.doing === "stopped") lines.push(`It can't go on: ${s.why}`);
  if (s?.asks && isOn) {
    const { side, count, some, question } = s.asks;
    await keep(askedPath(f), question);
    lines.push(
      `${plural(count)} ${count === 1 ? "is" : "are"} gone ${side === "here" ? "from this computer" : "from Pail"}: ${some.join(", ")}${count > some.length ? ` and ${count - some.length} more` : ""}. That's a lot at once, so nothing is deleted ${side === "here" ? "in Pail" : "here"} until you say so.`,
      `  To take them away everywhere: npx pailsafe sync "${f.folder}" --gone remove${once}`,
      `  To have them back:            npx pailsafe sync "${f.folder}" --gone keep${once}`,
    );
  }
  if (s?.troubles.length) lines.push(`Not the same:\n${s.troubles.slice(0, 10).map((t) => `  ${t.path}: ${t.why}`).join("\n")}${s.troubles.length > 10 ? `\n  and ${s.troubles.length - 10} more` : ""}`);
  return lines.join("\n");
}

export async function syncStatus() {
  const [all, isOn] = [await syncedFolders(), await isRunning()];
  const from = new Date().toISOString();
  if (isOn && all.length > 0) {
    await keep(lookPath(), from);
    const isSeen = (s: FolderStatus | undefined) => s !== undefined && (s.lookedAt ?? "") >= from && s.doing !== "working";
    for (const end = Date.now() + 4_000; Date.now() < end; await pause(100)) {
      const folders = (await readStatus())?.folders ?? {};
      if (all.every((f) => isSeen(folders[f.folder]))) break;
    }
  }
  const status = await readStatus();
  if (all.length === 0) return 'No folder is kept the same yet. Start with one: npx pailsafe sync "folder"\nThen run the same on your other computer.';
  return (await Promise.all(all.map((f) => say(f, status?.folders[f.folder], isOn)))).join("\n\n");
}

/** Said when a session starts, only if something waits for the person. */
export async function syncAsks() {
  const [all, status] = [await syncedFolders().catch(() => []), await readStatus()];
  const waiting = all.filter((f) => ["asks", "stopped"].includes(status?.folders[f.folder]?.doing ?? ""));
  return waiting.length > 0 ? (await Promise.all(waiting.map((f) => say(f, status!.folders[f.folder], true)))).join("\n") : undefined;
}

// ── Starting and stopping ─────────────────────────────────────────────────

const isOlder = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => v.split(/[.-]/).map((n) => Number(n) || 0));
  for (let i = 0; i < 3; i++) if ((x![i] ?? 0) !== (y![i] ?? 0)) return (x![i] ?? 0) < (y![i] ?? 0);
  return false;
};

/**
 * The program under a name that stays: npx clears up after itself, and a plugin's folder
 * goes with the plugin. A newer one that's there already is left.
 */
async function ownCopy(version: string) {
  const dir = join(stateDir(), "program");
  const [at, versionAt] = [join(dir, "pailsafe.mjs"), join(dir, "version")];
  const there = (await kept(versionAt))?.trim();
  if (there && isOlder(version, there) && (await stat(at).catch(() => null))) return at;
  const from = fileURLToPath(import.meta.url);
  if (from === at) return at;
  const [mine, its] = await Promise.all([readFile(from), readFile(at).catch(() => null)]);
  if (!its?.equals(mine)) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = `${at}.${process.pid}.tmp`;
    await copyFile(from, temp);
    await patiently(() => rename(temp, at));
  }
  await keep(versionAt, `${version}\n`);
  return at;
}

/** Sees to it that the program runs, if there's anything for it to do. */
export async function startSync(version: string) {
  if ((await syncedFolders()).length === 0) return false;
  if (await isRunning()) {
    const its = (await readStatus())?.version;
    if (!its || !isOlder(its, version)) return true;
    await keep(leavePath(), version);
    for (const end = Date.now() + 10_000; (await isRunning()) && Date.now() < end; ) await pause(100);
    if (await isRunning()) return true;
  }
  const at = await ownCopy(version);
  // Not in anybody's folder: a program that's in one keeps it from being deleted on Windows.
  spawn(process.execPath, [at, "sync", "run"], { cwd: dirname(at), detached: true, windowsHide: true, stdio: "ignore" })
    .on("error", () => {})
    .unref();
  return true;
}

// ── The program ───────────────────────────────────────────────────────────

/** Says when something in a folder changes. `folders` are the ones to look at where the computer can't watch a whole tree. */
function eye(folder: string, onChange: () => void) {
  const isNoise = (name: string) => name.split("/").some((part) => SKIP_DIRS.has(part)) || skipFile(name);
  const watchers = new Map<string, FSWatcher>();
  let isBlind = false;
  const open = (at: string, recursive: boolean) => {
    try {
      const w = watch(at, { recursive }, (_, name) => (name && isNoise(toPosix(String(name))) ? undefined : onChange()));
      w.on("error", () => {
        w.close();
        watchers.delete(at);
        if (recursive) isBlind = true;
        onChange();
      });
      watchers.set(at, w);
    } catch {
      isBlind = true;
    }
  };
  // Linux watches folders one by one, so it's told which. Anywhere, for a test.
  const isWhole = process.platform !== "linux" && process.env.PAIL_SYNC_WATCH !== "each";
  if (isWhole) open(folder, true);
  return {
    isBlind: () => isBlind,
    look(folders: string[]) {
      if (isWhole) {
        if (watchers.size === 0) {
          isBlind = false;
          open(folder, true);
        }
        return;
      }
      const wanted = new Set(folders);
      for (const [at, w] of watchers)
        if (!wanted.has(at)) {
          w.close();
          watchers.delete(at);
        }
      isBlind = false;
      for (const at of wanted) if (!watchers.has(at) && !isBlind) open(at, false);
    },
    close() {
      for (const w of watchers.values()) w.close();
      watchers.clear();
    },
  };
}

interface Job {
  of: SyncedFolder;
  memory: Memory;
  eye: ReturnType<typeof eye>;
  /** When it's looked at next. */
  due: number;
  /** When it changed first since it was last looked at. */
  since?: number;
  isMissing: boolean;
  /** It's no longer on the list. */
  isOver?: boolean;
  /** Rounds one after the other that asked for another straight away. */
  inARow: number;
}

/** Runs until there's nothing left to do, it's cut off, or a newer version takes over. */
export async function runSync(version: string) {
  await mkdir(syncDir(), { recursive: true, mode: 0o700 });
  await alone(runningPath(), () => run(version), false);
}

async function run(version: string) {
  await rm(leavePath(), { force: true });
  const status: Status = { pid: process.pid, version, folders: {} };
  const over = new AbortController();
  let wake = () => {};
  const nudge = () => wake();
  let writing = Promise.resolve();
  let isWaiting = false;
  const publish = () => {
    if (isWaiting) return;
    isWaiting = true;
    writing = pause(200).then(async () => {
      isWaiting = false;
      await keep(statusPath(), JSON.stringify(status)).catch(() => {});
    });
  };
  const jobs = new Map<string, Job>();
  let isNewList = true;
  const listens = [configDir(), syncDir()].map((dir) => {
    try {
      return watch(dir, (_, name) => {
        if (name && !["synced.json", "ai-folder-key", "leave", "look"].includes(String(name))) return;
        if (name === "look") for (const job of jobs.values()) job.due = 0;
        isNewList = true;
        nudge();
        // One that's being worked on right now can stop halfway.
        void syncedFolders().then((all) => {
          for (const job of jobs.values()) job.isOver = !all.some((f) => f.id === job.of.id);
        }, () => {});
      });
    } catch {
      return null;
    }
  });
  const now = () => Date.now();
  const soon = (job: Job) => {
    job.since ??= now();
    job.due = Math.min(Math.max(now() + QUIET_MS, 0), job.since + MOST_WAIT_MS);
    nudge();
  };

  let link: { key: string; client: ReturnType<typeof createFolderClient>; remote: Remote; stop: AbortController } | undefined;
  /** Hears of what changes in Pail for as long as it's connected. */
  async function follow({ remote, stop }: NonNullable<typeof link>) {
    let wait = 1_000;
    let wasOff = false;
    while (!stop.signal.aborted) {
      try {
        const { isNews, isBusy } = await remote.hear(LISTEN_SECONDS, AbortSignal.any([stop.signal, AbortSignal.timeout((LISTEN_SECONDS + 20) * 1000)]));
        if (isNews || wasOff) for (const job of jobs.values()) job.due = 0;
        if (isNews || wasOff) nudge();
        [wait, wasOff] = [1_000, false];
        if (isBusy) await rest(30_000, stop.signal);
      } catch (err) {
        if (stop.signal.aborted) return;
        if (err instanceof PailApiError && err.status === 401) return cutOff(err);
        wasOff = true;
        await rest(wait, stop.signal);
        wait = Math.min(wait * 2, 60_000);
      }
    }
  }
  const cutOff = (err: Error) => {
    for (const f of jobs.keys()) status.folders[f] = { ...(status.folders[f] ?? { files: 0, troubles: [] }), doing: "stopped", why: `${err.message} To connect again: npx pailsafe connect` };
    link?.stop.abort();
    link = undefined;
    publish();
  };

  /** What's in the list now, and whether this computer is connected to that AI folder. */
  async function readList() {
    isNewList = false;
    const all = await syncedFolders();
    for (const [folder, job] of jobs)
      if (!all.some((f) => f.id === job.of.id)) {
        job.eye.close();
        jobs.delete(folder);
        delete status.folders[folder];
      }
    for (const of of all) {
      const job = jobs.get(of.folder);
      if (!job) {
        const made: Job = { of, memory: newMemory(), due: 0, inARow: 0, isMissing: false, eye: eye(of.folder, () => soon(made)) };
        jobs.set(of.folder, made);
        status.folders[of.folder] = { doing: "starting", files: 0, troubles: [] };
      } else if (JSON.stringify(job.of) !== JSON.stringify(of)) Object.assign(job, { of, due: 0 });
    }
    const key = await folderKey().catch(() => "");
    if (link && link.key !== key) {
      link.stop.abort();
      link = undefined;
    }
    publish();
    return key;
  }

  const beat = setInterval(() => {
    // Where nobody says that a file changed.
    isNewList = true;
    nudge();
    for (const job of jobs.values())
      void stat(job.of.folder).then((s) => s.isDirectory(), () => false).then((isThere) => {
        if (isThere === job.isMissing) soon(job);
      });
  }, 10_000);
  try {
    let key = "";
    let tryAt = 0;
    let tries = 0;
    while (!over.signal.aborted) {
      if (isNewList) key = await readList();
      if (jobs.size === 0 || (await stat(leavePath()).catch(() => null)) || !(await isStillThis())) break;
      if (!link && key && now() >= tryAt) {
        const client = createFolderClient({ baseUrl: server(), folderKey: key });
        try {
          link = { key, client, remote: await openRemote(client), stop: new AbortController() };
          tries = 0;
          for (const job of jobs.values()) job.due = 0;
          void follow(link);
        } catch (err) {
          tryAt = now() + Math.min(2 ** tries++ * 1_000, 60_000);
          const isUp = err instanceof PailApiError && !isOffline(err);
          if (isUp) tryAt = now() + 60_000;
          for (const f of jobs.keys()) status.folders[f] = { ...status.folders[f]!, doing: isUp ? "stopped" : "offline", ...(isUp ? { why: err.message } : {}) };
          publish();
        }
      } else if (!key) {
        for (const f of jobs.keys()) status.folders[f] = { ...status.folders[f]!, doing: "stopped", why: "This computer isn't connected to an AI folder. Run: npx pailsafe connect" };
        publish();
      }
      const next = [...jobs.values()].sort((a, b) => a.due - b.due)[0]!;
      const until = link ? next.due : key ? tryAt : now() + 60_000;
      if (until > now()) {
        await new Promise<void>((go) => {
          const timer = setTimeout(go, Math.min(until - now(), 60_000));
          wake = () => (clearTimeout(timer), go());
          if (isNewList) wake();
        });
        wake = () => {};
        continue;
      }
      if (link) await work(next, link);
    }
  } finally {
    clearInterval(beat);
    link?.stop.abort();
    for (const l of listens) l?.close();
    for (const j of jobs.values()) j.eye.close();
    await writing;
    if (jobs.size === 0) await rm(statusPath(), { force: true });
    await rm(leavePath(), { force: true }).catch(() => {});
  }

  async function work(job: Job, { client, remote }: NonNullable<typeof link>) {
    const { folder, answer, library } = job.of;
    job.since = undefined;
    job.due = Infinity;
    const before = status.folders[folder];
    let again: number;
    try {
      if (library !== client.libraryId) throw new Problem(`This computer is connected to another AI folder now. To keep this one the same there, stop and start it again: npx pailsafe sync stop "${folder}"`);
      const r = await syncOnce(job.of, remote, client, job.memory, (done, of) => {
        if (of === 0) return;
        status.folders[folder] = { ...(before ?? { files: 0, troubles: [] }), doing: "working", progress: [done, of] };
        publish();
      }, () => job.isOver === true);
      status.folders[folder] = statusOf(r, before);
      // Another folder here that has the same place in Pail. What Pail says about this has been heard already.
      if (r.sent.length > 0 || r.removed.length > 0) for (const other of jobs.values()) if (other !== job && other.of.at === job.of.at) other.due = Math.min(other.due, now());
      job.isMissing = r.isMissing === true;
      // What was looked at isn't what will be there when it's back.
      if (r.isMissing) job.eye.close();
      else job.eye.look(r.folders);
      if (answer && !r.isMissing && !r.isOffline) await change((all) => all.map((f) => (sameFolder(f.folder, folder) ? { ...f, answer: undefined } : f)));
      job.inARow = r.again !== undefined && r.again < 500 ? job.inARow + 1 : 0;
      again = r.isOffline ? 15_000 : r.stopped ? 60_000 : Math.min(r.again ?? Infinity, job.eye.isBlind() || r.isMissing ? BLIND_MS : FULL_MS);
      // Something it can't get right by trying again at once.
      if (job.inARow > 20) again = Math.max(again, 30_000);
    } catch (err) {
      status.folders[folder] = { ...(before ?? { files: 0, troubles: [] }), lookedAt: new Date().toISOString(), doing: isOffline(err) ? "offline" : "stopped", why: err instanceof Error ? err.message : String(err) };
      again = 60_000;
    }
    publish();
    // Something may have changed while it was at it.
    job.due = Math.min(job.due, now() + again);
  }
}

/** A computer that was asleep can wake up to find another one of these at work. */
const isStillThis = async () => (await kept(`${runningPath()}.lock`).catch(() => ""))?.trim() === String(process.pid);

const rest = (ms: number, signal: AbortSignal) =>
  new Promise<void>((done) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), done()), { once: true });
  });

// ── The commands ──────────────────────────────────────────────────────────

export interface SyncRequest {
  /** What it's called in the AI folder. "/" for all of it. */
  as?: string;
  /** There are other files by that name already, and the two belong together. */
  join?: boolean;
  gone?: string;
  /** Files that programs run or obey by themselves come along from the person's other computers. */
  settings?: boolean;
}

/** Folders that hold keys, or this program's own files, or a whole computer. */
async function assertFits(folder: string) {
  const mine = await really(homedir());
  if (parse(folder).root === folder || inside(mine, folder)) throw new Problem("That's your whole home folder or disk. Choose a folder in it.");
  if (toPosix(folder).split("/").some((part) => /^\.(ssh|gnupg|aws|azure|kube|docker|password-store)$/i.test(part))) throw new Problem("That's where a program keeps its keys, so it isn't copied to other computers.");
  for (const own of [configDir(), stateDir()]) if (inside(folder, await really(own)) || inside(await really(own), folder)) throw new Problem("Pail's own settings are in there. Choose another folder.");
}

/** Adds a folder to the list, after making sure that it's what the person means. */
export async function addSynced(path: string, { as, join: isJoined = false, settings }: SyncRequest = {}) {
  let folder = await really(path);
  const given = resolve(home(path));
  const isThere = (await stat(folder).catch(() => null))?.isDirectory();
  if (!isThere && !isJoined) throw new Problem(`There's no folder at ${folder}. To start with an empty one: add --join.`);
  await assertFits(folder);
  if (!isThere) {
    await mkdir(folder, { recursive: true });
    folder = await really(folder);
  }
  const at = as === undefined ? safePath(basename(folder))! : /^[\\/.]+$/.test(as.trim()) ? "" : (safePath(as) ?? "");
  if (as?.trim() === "") throw new Problem("What should it be called? For all of the AI folder: --as /");
  const key = await folderKey();
  const { libraryId: library } = parseFolderKey(key);
  const all = await syncedFolders();
  const known = all.find((f) => sameFolder(f.folder, folder));
  if (known) {
    if (as === undefined || known.at === at) {
      const names = sameFolder(given, known.folder) || known.names?.some((n) => sameFolder(n, given)) ? known.names : [...(known.names ?? []), given];
      const folder = { ...known, ...(settings ? { settings } : {}), ...(names ? { names } : {}) };
      if (JSON.stringify(folder) !== JSON.stringify(known)) await change((list) => list.map((f) => (f.id === known.id ? folder : f)));
      return { folder, isNew: false, said: "" };
    }
    throw new Problem(`${folder} is already kept the same as ${placeOf(known.at)}. To give it another name, first: npx pailsafe sync stop "${folder}"`);
  }
  for (const f of all) {
    if (inside(folder, f.folder) || inside(f.folder, folder)) throw new Problem(`${f.folder} is already kept the same, and one is inside the other.`);
    // The same place for two folders here is fine: that's how two AIs get the same skills.
    if (f.library === library && f.at !== at && (!f.at || !at || at.startsWith(`${f.at}/`) || f.at.startsWith(`${at}/`))) throw new Problem(`${f.folder} is already kept the same as ${placeOf(f.at)}. Give this one another name, with --as.`);
  }
  const client = createFolderClient({ baseUrl: server(), folderKey: key });
  const [project, there] = await Promise.all([readProject(folder, await allRules(), { exact: true }), client.list()]);
  const within = there.filter((f) => !at || f.path.startsWith(`${at}/`));
  const seen = new Set<string>();
  const newest = within.filter((f) => !seen.has(f.path) && seen.add(f.path) && !f.removed);
  const sizes = new Set(within.map((f) => `${f.path}\n${f.bytes}`));
  const alike = project.files.filter((f) => sizes.has(`${at ? `${at}/` : ""}${f.path.normalize("NFC")}\n${f.size}`)).length;
  const bytes = project.files.reduce((n, f) => n + f.size, 0);
  if (at && newest.length > 0 && project.files.length > 0 && alike < Math.min(project.files.length, newest.length) / 2 && !isJoined) {
    const by = [...new Set(newest.map((f) => f.by ?? "you"))].slice(0, 3).join(", ");
    throw new Problem(`There's already ${placeOf(at)}, with ${plural(newest.length)} saved by ${by}, and they aren't the same as here.\nTo put the two together: add --join. Nothing is lost: where both have a file and they differ, both are kept.\nTo keep them apart, give this one another name: --as "${at} 2"`);
  }
  const added: SyncedFolder = { id: randomBytes(6).toString("hex"), folder, at, library, ...(sameFolder(given, folder) ? {} : { names: [given] }), ...(settings ? { settings } : {}) };
  await change((list) => [...list.filter((f) => !sameFolder(f.folder, folder)), added]);
  return { folder: added, isNew: true, said: `${plural(project.files.length)} here, ${size(bytes)}.${newest.length > 0 ? ` ${plural(newest.length)} in Pail.` : ""}` };
}

/** Watches how it goes until it's all the same, or can't be for now, or the time is up. */
async function watchIt(folder: string, ms: number, tell: (line: string) => void) {
  let last = "";
  for (const end = Date.now() + ms; Date.now() < end; await pause(150)) {
    const s = (await isRunning()) ? (await readStatus())?.folders[folder] : undefined;
    if (s?.progress && s.doing === "working") {
      const line = `${s.progress[0].toLocaleString("en")} of ${s.progress[1].toLocaleString("en")}`;
      if (line !== last) tell((last = line));
    }
    if (s && !["starting", "working"].includes(s.doing)) return s;
  }
  return null;
}

export async function sync(version: string, path: string, request: SyncRequest = {}, tell: (line: string) => void = () => {}, ms = 24 * 60 * 60_000) {
  if (request.gone !== undefined) return answerGone(version, path, request.gone, tell);
  const { folder, isNew, said } = await addSynced(path, request);
  if (said) tell(said);
  await startSync(version);
  const s = await watchIt(folder.folder, ms, tell);
  const text = await say(folder, s ?? (await readStatus())?.folders[folder.folder], true);
  if (!isNew || !s) return text;
  return `${text}\nIt goes on by itself while this computer is on. On your other computer, run the same: npx pailsafe sync "${basename(folder.folder)}"${folder.at === basename(folder.folder) ? "" : ` --as "${folder.at || "/"}"`}\nTo have it start when you log in: npx pailsafe sync at-login on`;
}

const ANSWERS = "--gone remove takes them away everywhere, and --gone keep brings them back.";
const isAnswer = (gone: string): gone is "remove" | "keep" => gone === "remove" || gone === "keep";
const OTHERS = "It's no longer the same files that you were asked about, so here's the question again.";
async function answerGone(version: string, path: string, gone: string, tell: (line: string) => void) {
  if (!isAnswer(gone)) throw new Problem(ANSWERS);
  const folder = await really(path);
  const status = (await readStatus())?.folders[folder];
  const of = (await syncedFolders()).find((f) => sameFolder(f.folder, folder));
  if (!of) throw new Problem(`${folder} isn't kept the same.`);
  if (!status?.asks) throw new Problem(`Nothing in ${folder} is waiting for an answer.`);
  const { question } = status.asks;
  if ((await kept(askedPath(of))) !== question) throw new Problem(`${OTHERS}\n${await say(of, status, true)}`);
  await change((all) => all.map((f) => (f.id === of.id ? { ...f, answer: { gone, question } } : f)));
  await startSync(version);
  for (const end = Date.now() + 60_000; Date.now() < end && (await syncedFolders()).some((f) => f.folder === folder && f.answer); ) await pause(100);
  await watchIt(folder, 60 * 60_000, tell);
  return syncStatus();
}

export async function stopSync(path: string) {
  const folder = await really(path);
  const all = await syncedFolders();
  const of = all.find((f) => sameFolder(f.folder, folder));
  if (!of) throw new Problem(`${folder} isn't kept the same.${all.length ? ` These are: ${all.map((f) => f.folder).join(", ")}` : ""}`);
  await change((list) => list.filter((f) => !sameFolder(f.folder, folder)));
  await forgetState(folder);
  await rm(askedPath(of), { force: true }).catch(() => {});
  return `${folder} is no longer kept the same. Its files stay here, and in Pail.`;
}

/** Once, without a program that stays: for a server, or somebody's own schedule. */
export async function syncNow(tell: (line: string) => void, path?: string, request?: SyncRequest) {
  const gone = request?.gone;
  if (gone !== undefined && !(path && isAnswer(gone))) throw new Problem(path ? ANSWERS : "Which folder is --gone about?");
  const about = path ? (await addSynced(path, request)).folder.id : undefined;
  const all = await syncedFolders();
  if (all.length === 0) throw new Problem('No folder is kept the same yet. Start with one: npx pailsafe sync "folder"');
  const client = createFolderClient({ baseUrl: server(), folderKey: await folderKey() });
  const remote = await openRemote(client);
  const said: string[] = [];
  let isAllDone = true;
  for (const of of all) {
    if (of.library !== client.libraryId) throw new Problem(`${of.folder} belongs to another AI folder than the one this computer is connected to.`);
    const memory = newMemory();
    let s: FolderStatus | undefined;
    const question = gone && of.id === about ? await kept(askedPath(of)) : null;
    const answer: SyncedFolder["answer"] = question && gone && isAnswer(gone) ? { gone, question } : undefined;
    for (let i = 0; i < 20; i++) {
      const r = await syncOnce({ ...of, answer }, remote, client, memory, (done, total) => total > 0 && tell(`${of.folder}: ${done} of ${total}`));
      s = statusOf(r, s);
      if (r.isOffline) throw new Problem("Pail can't be reached.");
      if (r.stopped) throw r.stopped;
      if (r.again === undefined || r.again > 1_000) break;
    }
    if (question && s?.asks) said.push(OTHERS);
    said.push(await say(of, s, true, " --once"));
    if (s?.doing !== "done") isAllDone = false;
  }
  return { text: said.join("\n\n"), isAllDone };
}

// ── When the person logs in ───────────────────────────────────────────────

const LOGIN_NAME = "com.pailsafe.sync";
/** One file, in the place where each system looks when somebody logs in. */
export function loginItem(platform: NodeJS.Platform, node: string, program: string, at: { home: string; config: string; appData: string; hasSystemd: boolean }): { path: string; text: string; link?: string } {
  if (platform === "win32") {
    const quoted = (p: string) => `"${p.replaceAll("%", "%%")}"`;
    return { path: join(at.appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "Pail sync.cmd"), text: `@rem Made by: npx pailsafe sync at-login on\r\n@chcp 65001 >nul\r\n@start "" /min ${quoted(node)} ${quoted(program)} sync start\r\n` };
  }
  if (platform === "darwin") {
    const xml = (s: string) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
    return {
      path: join(at.home, "Library", "LaunchAgents", `${LOGIN_NAME}.plist`),
      text: `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n  <key>Label</key><string>${LOGIN_NAME}</string>\n  <key>ProgramArguments</key>\n  <array>${[node, program, "sync", "run"].map((a) => `<string>${xml(a)}</string>`).join("")}</array>\n  <key>RunAtLoad</key><true/>\n  <key>ProcessType</key><string>Background</string>\n</dict>\n</plist>\n`,
    };
  }
  if (at.hasSystemd) {
    const quoted = (p: string) => `"${p.replace(/[\\"]/g, "\\$&").replaceAll("%", "%%").replaceAll("$", "$$$$")}"`;
    return {
      path: join(at.config, "systemd", "user", "pail-sync.service"),
      text: `# Made by: npx pailsafe sync at-login on\n[Unit]\nDescription=Pail: keeps folders the same on every computer\n\n[Service]\nExecStart=${quoted(node)} ${quoted(program)} sync run\nNice=10\n\n[Install]\nWantedBy=default.target\n`,
      link: join(at.config, "systemd", "user", "default.target.wants", "pail-sync.service"),
    };
  }
  const quoted = (p: string) => `"${p.replace(/[\\"`$]/g, "\\\\$&").replaceAll("%", "%%")}"`;
  return { path: join(at.config, "autostart", "pail-sync.desktop"), text: `[Desktop Entry]\nType=Application\nName=Pail sync\nComment=Keeps folders the same on every computer\nExec=${quoted(node)} ${quoted(program)} sync start\nTerminal=false\nNoDisplay=true\n` };
}

export async function atLogin(version: string, on: boolean) {
  const hasSystemd = (await stat("/run/systemd/system").catch(() => null)) !== null;
  const program = on ? await ownCopy(version) : "";
  const item = loginItem(process.platform, process.execPath, program, { home: homedir(), config: process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), appData: process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), hasSystemd });
  if (item.link) await rm(item.link, { force: true });
  if (!on) {
    await rm(item.path, { force: true });
    return "It no longer starts when you log in. It still does with the command, and with an AI that has Pail's tools.";
  }
  await mkdir(dirname(item.path), { recursive: true });
  await writeFile(item.path, item.text);
  if (item.link) {
    await mkdir(dirname(item.link), { recursive: true });
    await symlink(item.path, item.link);
  }
  await startSync(version);
  return `It starts when you log in, from ${item.path}. To stop that: npx pailsafe sync at-login off`;
}

