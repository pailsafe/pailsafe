// Saving a folder with an upload token: what `pailsafe save`
// and `pailsafe check` run. Sends every file that changed since its
// last run, encrypted and sealed to the owner's key; it can't list, read or
// delete anything in Pail. What it sent is remembered in a small file on this
// computer, so an unchanged file is never sent twice, and so it can say what
// isn't saved yet: Pail itself wouldn't tell it.

import { createContentHasher } from "./crypto";
import { BLANK_PNG, createDepositClient, depositFiles, FileChangedError, fetchPut, PailApiError, parseUploadToken, type SourceFile } from "./upload";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, statfs, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { stateDir } from "./config";
import { mapLimit, scanFolder, type SyncedFile } from "./folder";
import { isAbsent, keep, kept, patiently, pause } from "./keep";
import { readProject, type Project } from "./project";
import type { Rule } from "./rules";

/** Pail refuses anything bigger (1 TB). */
export const MAX_FILE_BYTES = 1024 ** 4;

export const readChunks = (path: string) => Readable.toWeb(createReadStream(path, { highWaterMark: 1024 * 1024 })) as ReadableStream<Uint8Array>;

export async function contentHash(path: string) {
  const hasher = await createContentHasher();
  for await (const chunk of readChunks(path) as unknown as AsyncIterable<Uint8Array>) hasher.update(chunk);
  return hasher.digest();
}

const ROOM_TO_LEAVE = 1024 ** 3;

/**
 * Hands `use` a copy of a file that's being written to, as it was at one moment:
 * copying takes far less time than uploading, and the file has to read the same
 * after the copy was made as the copy does. Null if it never held still. Not with
 * copyFile: on Windows that keeps the program the file belongs to from writing to it.
 */
export async function withSteadyCopy<T>(path: string, use: (copy: { path: string; size: number; hash: string }) => Promise<T>): Promise<T | null> {
  const dir = await mkdtemp(join(tmpdir(), "pailsafe-"));
  try {
    const { bavail, bsize } = await statfs(dir);
    if (bavail * bsize < (await stat(path)).size + ROOM_TO_LEAVE) throw new Error("it's being written to, and there isn't enough free disk space to copy it first");
    const copy = join(dir, "copy");
    for (let attempt = 1; attempt <= 4; attempt++) {
      await pipeline(createReadStream(path), createWriteStream(copy, { mode: 0o600 }));
      const hash = await contentHash(copy);
      if ((await contentHash(path)) === hash) return await use({ path: copy, size: (await stat(copy)).size, hash });
      await pause(250 * attempt);
    }
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Where the last run's hashes are kept for a folder, unless given. Outside the folder, so it's never uploaded itself. */
export async function defaultStatePath(folder: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(resolve(folder)));
  const id = [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return join(stateDir(), `deposit-${id}.json`);
}

interface State {
  /** Whose Pail the files went to: the owner's public key. For anyone else's, nothing has been saved yet. */
  owner: string;
  files: Record<string, { hash: string; stamp: string }>;
  savedAt?: string;
}

async function readState(path: string, owner: string): Promise<State> {
  const raw = JSON.parse((await kept(path)) ?? "{}") as State | Record<string, string>;
  if ("files" in raw && typeof raw.files === "object") return (raw as State).owner === owner ? (raw as State) : { owner, files: {} };
  // Before it said whose, it was a plain list of names and hashes.
  return { owner, files: Object.fromEntries(Object.entries(raw as Record<string, string>).map(([name, hash]) => [name, { hash, stamp: "" }])) };
}

const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Whether a program on this computer is at work on the file at `path` right now (`alone`). */
export const beingChanged = async (path: string) => (await stateOf(`${path}.lock`)) === "held";

/** About a lock: it's gone, or somebody's at work, or whoever made it was stopped before the end. Then it says which one it was. */
async function stateOf(lock: string): Promise<"gone" | "held" | { left: string }> {
  const touched = (await stat(lock).catch(() => null))?.mtimeMs;
  if (touched === undefined) return "gone";
  const pid = Number(await readFile(lock, "utf8").catch(() => ""));
  return touched >= Date.now() - 60_000 && (!(pid > 0) || running(pid)) ? "held" : { left: `${pid}:${touched}` };
}
/** Takes away a lock that was left behind. Somebody else can have done that since, and made one of their own: that one goes back. */
async function clear(lock: string, left: string) {
  const aside = `${lock}.${process.pid}`;
  try {
    await patiently(() => rename(lock, aside));
  } catch (err) {
    if (isAbsent(err)) return;
    throw err;
  }
  const now = await stateOf(aside);
  if (typeof now === "string" || now.left !== left) await copyFile(aside, lock, constants.COPYFILE_EXCL).catch(() => {});
  await patiently(() => rm(aside, { force: true }));
}

/**
 * One program at a time changes the file at `path`, on this computer. For a
 * folder's notes that means one save at a time: two at once would send the same
 * files twice. The next one waits, and then finds most of it done.
 */
export async function alone<T>(path: string, work: () => Promise<T>): Promise<T>;
/** With `isPatient` false: null if somebody else is at it, instead of waiting for them. */
export async function alone<T>(path: string, work: () => Promise<T>, isPatient: boolean): Promise<T | null>;
export async function alone<T>(path: string, work: () => Promise<T>, isPatient = true): Promise<T | null> {
  const lock = `${path}.lock`;
  await mkdir(dirname(lock), { recursive: true, mode: 0o700 });
  for (;;) {
    try {
      await patiently(() => writeFile(lock, String(process.pid), { flag: "wx" }));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const now = await stateOf(lock);
      if (now === "gone") continue;
      if (now === "held") {
        if (!isPatient) return null;
        await pause(200);
      } else await clear(lock, now.left);
    }
  }
  const beat = setInterval(() => void utimes(lock, new Date(), new Date()).catch(() => {}), 10_000);
  try {
    return await work();
  } finally {
    clearInterval(beat);
    // Unless this computer slept for so long that somebody else took over.
    if (Number(await kept(lock).catch(() => process.pid)) === process.pid) await patiently(() => rm(lock, { force: true }));
  }
}

interface FolderOptions {
  folder: string;
  token: string;
  /** Put in front of every path in Pail, e.g. "dragonwilds", so files from different machines don't mix. */
  prefix?: string;
  statePath?: string;
  /** What its owner said about what to copy. With these, even if there are none, the project has a say in it too (project.ts). Without, it's everything. */
  rules?: Rule[];
  /** The first time, sends nothing if there's something its owner has to decide. */
  holdsFirst?: boolean;
}

interface Checked extends SyncedFile {
  /** Its path in Pail. */
  name: string;
  hash: string;
}

const ownerOf = (token: string) => Buffer.from(parseUploadToken(token).publicKey).toString("base64url");

/** When everything in the folder was last known to be saved, going by what this computer sent. */
export async function lastSaved({ folder, token, statePath }: Pick<FolderOptions, "folder" | "token" | "statePath">) {
  const { savedAt } = await readState(statePath ?? (await defaultStatePath(folder)), ownerOf(token));
  return savedAt ? new Date(savedAt) : null;
}

export const isUndecided = (project: Project) => project.leftOut.some((l) => l.why === "undecided");

/** Whether something on this computer is saving the folder right now. */
export const beingSaved = async (folder: string) => beingChanged(await defaultStatePath(folder));

/** Reads the folder and works out what isn't in Pail yet. */
async function compare({ folder, token, prefix = basename(resolve(folder)), statePath, rules, holdsFirst }: FolderOptions) {
  const info = await stat(folder).catch(() => null);
  if (!info) throw new Error(`There's no folder at ${resolve(folder)}`);
  if (!info.isDirectory()) throw new Error(`${resolve(folder)} is a file. Give the folder it's in.`);
  const path = statePath ?? (await defaultStatePath(folder));
  const state = await readState(path, ownerOf(token));
  const unreadable: { path: string; reason: string }[] = [];
  const project: Project = rules ? await readProject(folder, rules) : { files: await scanFolder(folder, (p, reason) => unreadable.push({ path: p, reason })), leftOut: [], unreadable: [], links: [], small: [], silent: [], used: new Set(), symlinks: [], folders: [] };
  const { files } = project;
  for (const u of project.unreadable) unreadable.push(u);
  if (holdsFirst && Object.keys(state.files).length === 0 && isUndecided(project)) return { state, statePath: path, scanned: files.length, readable: [], unreadable: [], project, fresh: [], isHeld: true };
  const checked = await mapLimit(files, 8, async (f): Promise<Checked | null> => {
    const name = prefix ? `${prefix}/${f.path}` : f.path;
    if (f.size > MAX_FILE_BYTES) {
      unreadable.push({ path: f.path, reason: "too big for Pail" });
      return null;
    }
    const known = state.files[name];
    if (known && known.stamp === f.stamp) return { ...f, name, hash: known.hash };
    try {
      return { ...f, name, hash: await contentHash(f.absolute) };
    } catch (err) {
      unreadable.push({ path: f.path, reason: err instanceof Error ? err.message : String(err) });
      return null;
    }
  });
  const readable = checked.filter((f): f is Checked => f !== null);
  return { state, statePath: path, scanned: files.length, readable, unreadable, project, isHeld: false, fresh: readable.filter((f) => state.files[f.name]?.hash !== f.hash) };
}

export interface FolderCheck {
  files: number;
  /** Changed or new since they were last saved from this computer. */
  unsaved: string[];
  /** How big each of those is. */
  sizes: number[];
  /** What isn't copied, and why. */
  project: Project;
  unreadable: { path: string; reason: string }[];
  savedAt: string | null;
}

/** Whether everything in the folder has been saved, going by what this computer sent. Sends nothing. */
export async function checkFolder(options: FolderOptions): Promise<FolderCheck> {
  const { state, scanned, fresh, unreadable, project } = await compare(options);
  return { files: scanned, unsaved: fresh.map((f) => f.path), sizes: fresh.map((f) => f.size), project, unreadable, savedAt: state.savedAt ?? null };
}

export interface DepositProgress {
  (event: { type: "checked"; fresh: number; unchanged: number } | { type: "uploaded"; files: number; of: number; bytes: number } | { type: "failed"; path: string; reason: string }): void;
}

/** Answers that would be the same for every file after this one: the token, the account or its room. */
export const stops = (err: unknown): err is PailApiError => err instanceof PailApiError && [401, 402, 403, 409, 413].includes(err.status);

type DepositFolderOptions = FolderOptions & {
  baseUrl: string;
  fetch?: typeof fetch;
  progress?: DepositProgress;
  /** Files per upload call. */
  batch?: number;
};

export const depositFolder = async (options: DepositFolderOptions) => alone(options.statePath ?? (await defaultStatePath(options.folder)), () => sendChanged(options));

async function sendChanged(options: DepositFolderOptions) {
  const { token, baseUrl, progress = () => {}, batch = 20 } = options;
  const { state, statePath, scanned, readable, unreadable, project, fresh, isHeld } = await compare(options);
  if (isHeld) return { scanned, uploaded: 0, unchanged: 0, failed: 0, bytes: 0, stopped: null, project, isHeld };
  const dep = createDepositClient({ baseUrl, token, fetch: options.fetch });
  for (const u of unreadable) progress({ type: "failed", ...u });
  progress({ type: "checked", fresh: fresh.length, unchanged: readable.length - fresh.length });

  let uploaded = 0;
  let bytes = 0;
  let failed = unreadable.length;
  let stopped: string | null = null;
  const saveState = () => keep(statePath, JSON.stringify(state, null, 1));
  const groups: Checked[][] = [];
  for (let i = 0; i < fresh.length; i += batch) groups.push(fresh.slice(i, i + batch));
  for (let group = groups.shift(); group; group = groups.shift()) {
    const send = (from: { path: string; size: number; hash: string; file: Checked }[]) =>
      depositFiles(
        dep,
        fetchPut(dep.fetch),
        from.map(
          ({ path, size, hash, file }): SourceFile => ({
            originalBytes: size,
            open: () => readChunks(path),
            preview: BLANK_PNG,
            thumb: BLANK_PNG,
            fingerprint: "",
            contentHash: hash,
            meta: { name: basename(file.path), path: file.name, type: "application/octet-stream", kind: "other", modifiedAt: file.modifiedAt.toISOString() },
          }),
        ),
      );
    try {
      try {
        await send(group.map((f) => ({ path: f.absolute, size: f.size, hash: f.hash, file: f })));
        for (const f of group) state.files[f.name] = { hash: f.hash, stamp: f.stamp };
      } catch (err) {
        const [file] = group;
        if (!(err instanceof FileChangedError) || !file || group.length > 1) throw err;
        const sent = await withSteadyCopy(file.absolute, async (copy) => {
          await send([{ ...copy, file }]);
          return copy.hash;
        });
        if (!sent) throw new Error("it kept changing while it was being saved. If it's a database, save an export of it instead");
        // No stamp: the file has moved on, so the next run has to read it again.
        state.files[file.name] = { hash: sent, stamp: "" };
      }
      await saveState();
      uploaded += group.length;
      bytes += group.reduce((n, f) => n + f.size, 0);
      progress({ type: "uploaded", files: uploaded, of: fresh.length, bytes });
    } catch (err) {
      if (stops(err)) {
        stopped = err.message;
        failed += fresh.length - uploaded - (failed - unreadable.length);
        break;
      }
      // One file that won't go shouldn't keep the others in its group from going.
      if (group.length > 1) {
        groups.unshift(...group.map((f) => [f]));
        continue;
      }
      failed++;
      progress({ type: "failed", path: group[0]!.path, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  // Files that weren't sent because they hadn't changed still get their new stamp, so the next run needn't read them.
  for (const f of readable) if (state.files[f.name]?.hash === f.hash) state.files[f.name] = { hash: f.hash, stamp: f.stamp };
  if (failed === 0 && !isUndecided(project)) state.savedAt = new Date().toISOString();
  await saveState();
  return { scanned, uploaded, unchanged: readable.length - fresh.length, failed, bytes, stopped, project, isHeld };
}
