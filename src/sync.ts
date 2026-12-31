// Keeping a folder on this computer the same as in the AI folder, and so the same on
// every computer that does this. For each file it knows what both had when they were
// last the same, so it can tell on which side something changed:
//
//   only here     it's saved in Pail
//   only there    it's written here
//   on both       a text gets both people's lines, and if they changed the same ones,
//                 or it isn't a text, Pail's keeps the name and this computer's becomes
//                 a file next to it
//   taken away    it's taken away on the other side too, unless it was changed there
//
// Nothing is ever lost by it. A file here is only written over or deleted if exactly
// what's in it is a version in Pail, or all of it is in what replaces it, and if nobody
// has touched it since it was looked at. In Pail it only adds: a file that's taken away
// can be put back from there. When a lot has gone at once, it asks first.

import { randomBytes } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat, utimes, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FolderClient, FolderFile, FolderSource } from "./ai-folder";
import { configDir, Problem, stateDir } from "./config";
import { concat, contentHashOf, createContentHasher } from "./crypto";
import { isBehind, localName } from "./files";
import { mapLimit, SKIP_DIRS, skipFile, toPosix, type SyncedFile } from "./folder";
import { isAbsent, keep, kept, lookAt, stampOf, whileStill } from "./keep";
import { together } from "./merge";
import { readProject, TooMany } from "./project";
import { allRules } from "./rules";
import { alone, contentHash, MAX_FILE_BYTES, readChunks, stops, withSteadyCopy } from "./save";
import { hashOf } from "./store";
import { FileChangedError, PailApiError, safePath } from "./upload";

/** More files than this isn't a folder to keep the same everywhere, but somebody's whole disk. */
const MOST_FILES = 50_000;
/** Up to this, two people's changes to a text are put together. */
const MOST_TEXT = 1024 * 1024;
/** So many files gone at once, and that much of the folder: it could be a drive that isn't there, or a slip, so it asks. */
const MANY = 10;
const LARGE_PART = 0.25;
/**
 * A file that's written to all the time isn't sent every time. The first few follow
 * each other soon, then they're further apart, up to this. The bigger, the less often.
 */
const APART_MS = Number(process.env.PAIL_SYNC_APART_MS ?? 20_000);
const apart = (times: number, size: number) => Math.min(APART_MS, 3_000 * times) + size / BYTES_PER_MS;
const BYTES_PER_MS = 2_000;
/** Up to this, a file goes along with many others. */
const SMALL = 1024 * 1024;
/** A file changed this shortly before it was looked at could change again without its date showing it. */
const UNSURE_MS = 1_000;

const isWindows = process.platform === "win32";
const isCaseBlind = isWindows || process.platform === "darwin";
const UMASK = isWindows ? 0 : process.umask();
/** How this computer is called next to what it saved. */
export const computer = () => hostname().replace(/\.local$/i, "") || "A computer";

export interface SyncedFolder {
  /** Made when it's added, so what's remembered of an earlier time never counts. */
  id: string;
  /** On this computer. */
  folder: string;
  /** Where it is in the AI folder. Empty for all of it. */
  at: string;
  /** Which AI folder. */
  library: string;
  /** The person gave it by another name than its own: a link to it. Programs can know it by that. */
  names?: string[];
  /** What the person said about files that are gone: take them away on the other side too, or have them back. Only about exactly what they were asked. */
  answer?: { gone: "remove" | "keep"; question: string };
  /** Hooks, settings and the like from the person's other computers are put here as well. */
  settings?: boolean;
}

// ── What's in Pail ────────────────────────────────────────────────────────

/** Every version of every file, kept up to date by asking for what changed. */
export async function openRemote(client: FolderClient) {
  let next = 0;
  let versions = new Map<string, FolderFile[]>();
  const byAge = (a: FolderFile, b: FolderFile) => b.savedAt.getTime() - a.savedAt.getTime() || (a.id < b.id ? 1 : -1);
  const nfc = (path: string) => path.normalize("NFC");
  /** Until all of it is here, what was known before stays: with half a list, the rest would look deleted. */
  async function readAll() {
    const { next: from } = await client.changes();
    const all = new Map<string, FolderFile[]>();
    for (const f of await client.list()) {
      const its = all.get(nfc(f.path));
      if (its) its.push(f);
      else all.set(nfc(f.path), [f]);
    }
    [next, versions] = [from, all];
  }
  await readAll();
  return {
    of: (path: string): readonly FolderFile[] => versions.get(path) ?? [],
    paths: () => versions.keys(),
    readAll,
    /** Asks what changed, waiting for something for so many seconds. Whether anything did. */
    async hear(wait = 0, signal?: AbortSignal) {
      const { next: now, files, gone, isReset, isBusy } = await client.changes(next, { wait, signal });
      if (isReset) await readAll();
      // One that was asked before another, and came back after it.
      else if (now < next) return { isNews: false, isBusy };
      else {
        const without = new Set([...gone, ...files.map((f) => f.id)]);
        if (gone.length > 0) for (const [path, all] of versions) if (all.some((v) => without.has(v.id))) versions.set(path, all.filter((v) => !without.has(v.id)));
        for (const f of files) versions.set(nfc(f.path), [...(versions.get(nfc(f.path)) ?? []).filter((v) => v.id !== f.id), f].sort(byAge));
        next = now;
      }
      return { isNews: isReset || files.length > 0 || gone.length > 0, isBusy };
    },
  };
}
export type Remote = Awaited<ReturnType<typeof openRemote>>;

// ── What both had ─────────────────────────────────────────────────────────

/** A file as it was when this computer and Pail last had the same. */
interface Same {
  /** The version in Pail. */
  id: string;
  hash: string;
  /** The file here, so it doesn't have to be read to know it's still that. Empty: read it to be sure. */
  stamp: string;
  /** What it's called here, if that differs: a disk that takes capitals for the same had a folder by that name already. */
  disk?: string;
}
interface State {
  id: string;
  files: Record<string, Same>;
}

export const syncDir = () => join(stateDir(), "sync");
const statePath = (folder: string) => join(syncDir(), `${hashOf(new TextEncoder().encode(isCaseBlind ? folder.toLowerCase() : folder)).slice(0, 20).replace(/[-_]/g, "0")}.json`);

async function readState({ folder, id }: SyncedFolder): Promise<State> {
  // A file can be called "constructor", or worse.
  const files = Object.create(null) as State["files"];
  const fresh = { id, files };
  try {
    const state = JSON.parse((await kept(statePath(folder))) ?? "null") as State | null;
    return state?.id === id ? { ...state, files: Object.assign(files, state.files) } : fresh;
  } catch (err) {
    // Damaged. Without it, whatever differs is put together, and nothing is taken for deleted.
    if (err instanceof SyntaxError) return fresh;
    throw err;
  }
}
export const forgetState = (folder: string) => rm(statePath(folder), { force: true }).catch(() => {});

/** Files of an AI folder that are on this computer too: by their name there, which version, and where. */
export async function localPaths(library: string) {
  const found = new Map<string, { id: string; absolute: string }>();
  const all = JSON.parse((await kept(join(configDir(), "synced.json")).catch(() => null)) ?? "[]") as SyncedFolder[];
  for (const of of all) {
    if (of.library !== library) continue;
    for (const [path, { id, disk = path }] of Object.entries((await readState(of)).files)) found.set(of.at ? `${of.at}/${path}` : path, { id, absolute: join(of.folder, ...disk.split("/")) });
  }
  return found;
}

// ── Names ─────────────────────────────────────────────────────────────────

/** Windows knows each file by a second, short name as well: CLAUDE~1 can be .claude. */
const SHORT = /^[^.]{1,7}~\d{1,6}(\.[^.]{0,3})?$/;

/** Why something by this name in Pail can't be written in a folder on this computer, or null if it can. */
async function unfit(folder: string, path: string): Promise<string | null> {
  const parts = path.split("/");
  for (const [i, part] of parts.entries()) {
    if (/^\.(git|hg|svn)$/i.test(part)) return "it's part of a repository's own files";
    if (localName(part) !== part) return "Windows can't have a file by that name";
    // One that's really called that is in the list of what's there. A second name for something else isn't.
    const isListed = async () => (await readdir(join(folder, ...parts.slice(0, i))).catch(() => [])).some((n) => n.toLowerCase() === part.toLowerCase());
    if (isWindows && SHORT.test(part) && !(await isListed())) return "Windows could take that name for another file's";
  }
  return null;
}
const isRubbish = (path: string) => path.split("/").some((part) => SKIP_DIRS.has(part)) || skipFile(path);

const AIS = "\\.(?:claude|codex|gemini|cursor|windsurf|opencode|copilot|continue|kiro|roo|cline|clinerules|agents|qwen|kilo|kilocode|amazonq|trae|factory|junie|crush|augment|amp|goose|openhands)";
const oneOf = (...all: string[]) => new RegExp(`(?:^|/)(?:${all.join("|")})$`, "i");
/**
 * What programs run by themselves once it's in a folder. An AI, which may have been
 * talked into it by something it read, can save one of these, or have a computer of its
 * owner's send it. So none is put on a computer unasked, unless the person said there
 * that these come along (`settings`), or added it by hand.
 */
const RUNS = oneOf(
  `${AIS}/(?:hooks?|plugins?|extensions)/.+`,
  // A skill's own data goes along with it.
  `${AIS}/(?!skills/)(?:.+/)?[^/]*\\.(?:json[c5]?|toml|ya?ml)`,
  "\\.github/(?:hooks|copilot)/.+",
  "\\.(?:claude|mcp)\\.json",
  "\\.?(?:opencode|crush)\\.jsonc?",
  "\\.aider[^/]*\\.ya?ml",
  // With this in it, any folder can be a repository, whose settings Git obeys.
  "HEAD",
  "\\.(?:vscode|vscode-insiders|idea|zed|fleet|devcontainer|husky|githooks|mise|yarn|vim|emacs\\.d|ssh)/.+",
  "\\.devcontainer\\.json",
  "[^/]+\\.code-workspace",
  "\\.config/(?:opencode|autostart|systemd|mise|fish|nvim|git)/.+",
  "\\.envrc",
  "\\.?mise(?:\\.[^/]+)?\\.toml",
  "\\.(?:yarnrc\\.yml|pnpmfile\\.c?js|gitconfig|tmux\\.conf|vimrc|gvimrc|exrc|nvimrc|nvim\\.lua|emacs)",
  "\\.(?:bashrc|bash_profile|bash_login|bash_logout|profile|zshrc|zshenv|zprofile|zlogin|zlogout|kshrc|cshrc|tcshrc|login)",
  "(?:[^/]+_)?profile\\.ps1",
  // The newest PSReadLine in here is started with every PowerShell.
  "(?:Windows)?PowerShell/(?:Modules/.+|powershell\\.config\\.json)",
  "\\.Rprofile",
  "userSetup\\.(?:py|mel)",
  "\\.obsidian/(?:plugins/.+|community-plugins\\.json)",
  "Library/Launch(?:Agents|Daemons)/.+",
  "Start Menu/Programs/Startup/.+",
  "[^/]+\\.desktop",
  "autorun\\.inf",
);
/** In a folder that's a repository without a .git around it. */
const IN_REPOSITORY = /^(?:config(?:\.worktree)?|commondir|gitdir|(?:hooks|info|modules|worktrees)\/.+)$/i;
/**
 * No list has every program. What's hidden is nearly always a program's settings, and
 * Windows looks up the picture for some files wherever they say it is, as soon as
 * somebody opens the folder. An AI seldom has a reason to save one of these.
 */
const UNASKED = /(?:^|\/)\.[^/]|\.(?:lnk|url|scf|library-ms|search(?:connector)?-ms|theme|desktop)$|(?:^|\/)(?:settings(?:\.local)?|hooks|mcp(?:_config)?|mcp[-_]servers)\.json$/i;
/** Somebody can have told an AI's program to keep its own folder anywhere. This is how one looks. */
const OWN_FOLDER = /(?:^|\/)(?:\.claude\.json|settings(?:\.local)?\.json|config\.toml)$/i;
const IN_OWN_FOLDER = /^(?:(?:hooks|plugins|extensions|agents|commands|skills|rules|prompts)\/|config\.toml$)/i;
/** What AIs obey, and can have commands of its own in it. Between somebody's own computers it goes along like any other file. What an AI saved with a tool waits until the person has seen it. */
const TELLS = oneOf(`${AIS}/.+`, "(?:CLAUDE|AGENTS|GEMINI|SKILL)(?:\\.[\\w-]+)?\\.md", "\\.(?:cursorrules|windsurfrules|clinerules|roorules)", "copilot-instructions\\.md");

/** In a command that's typed over, a name can't be a command of its own. */
const isPlain = (name: string) => /^[\p{L}\p{N}._(][\p{L}\p{N} ._\-/()+,@]*$/u.test(name);

/** What two people's changes to can be put together. */
const isText = (path: string) => /\.(md|markdown|mdx|txt|text|org|rst|adoc)$/i.test(path);

const textOf = (bytes: Uint8Array) => {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
};

// ── One round ─────────────────────────────────────────────────────────────

export interface Trouble {
  path: string;
  why: string;
}
export interface Round {
  files: number;
  /** The folders it looked in, to know which to keep an eye on. */
  folders: string[];
  sent: string[];
  brought: string[];
  /** Taken away here, or in Pail. */
  removed: string[];
  merged: string[];
  /** Where this computer's went when both had changed. */
  conflicts: string[];
  troubles: Trouble[];
  /** Files that are gone on one side, too many to go along with unasked. */
  asks?: { side: "here" | "Pail"; paths: string[]; question: string };
  /** The folder isn't there at all. */
  isMissing?: boolean;
  /** Pail couldn't be reached. The rest goes when it can. */
  isOffline?: boolean;
  /** Something is left to do, not before this many milliseconds from now. */
  again?: number;
  /** Nothing more goes until its owner does something: no credit left, or this computer was disconnected. */
  stopped?: Error;
}

/** What a program that goes on for long remembers from one round to the next. */
export interface Memory {
  /** What the person said to do with files that are gone, until that's done. */
  agreed?: { gone: "remove" | "keep"; side: "here" | "Pail"; paths: ReadonlySet<string> };
  hashes: Map<string, { stamp: string; hash: string }>;
  /** When each was last sent, and how often shortly after each other. */
  sent: Map<string, { at: number; times: number }>;
}
export const newMemory = (): Memory => ({ hashes: new Map(), sent: new Map() });

/** What fetch says when there's no connection, or it broke off. */
export const isOffline = (err: unknown) => err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError" || (err instanceof TypeError && /fetch failed|terminated|network/i.test(err.message)) || (err instanceof PailApiError && [502, 503, 504].includes(err.status)));

/** Somebody touched the file since it was looked at. The next round sees what it is now. */
class Touched extends Error {}

/** `path` is what it's called in Pail, and `disk` what it's called here. */
type Here = SyncedFile & { hash: string; disk: string };

const fresh = (stamp: string) => {
  const [, modified, changed] = stamp.split(":").map(Number);
  return Math.max(modified!, changed!) > Date.now() - UNSURE_MS ? "" : stamp;
};

export const inside = (child: string, parent: string) => {
  const r = isCaseBlind ? relative(parent.toLowerCase(), child.toLowerCase()) : relative(parent, child);
  return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
};
/**
 * By which other names programs know what's in a folder. Many people have their .claude
 * or .zshrc as a link to a folder with all of their settings, and that's what's kept the
 * same. `from` is in the folder.
 */
async function otherNames({ folder, names = [] }: SyncedFolder) {
  const found = names.map((to) => ({ from: "", to: toPosix(to) }));
  const listed = (dir: string) => readdir(dir, { withFileTypes: true }).catch(() => []);
  const top = await listed(homedir());
  const isSettings = new RegExp(`^(?:${AIS}|\\.config)$`, "i");
  const dirs = top.filter((e) => isSettings.test(e.name)).map((e) => join(homedir(), e.name));
  const links = [top.filter((e) => e.isSymbolicLink()).map((e) => join(homedir(), e.name)), ...(await Promise.all(dirs.map(async (dir) => (await listed(dir)).filter((e) => e.isSymbolicLink()).map((e) => join(dir, e.name)))))].flat();
  await mapLimit(links, 16, async (link) => {
    const real = await realpath(link).catch(() => null);
    if (real === null) return;
    if (inside(real, folder)) found.push({ from: toPosix(relative(folder, real)), to: toPosix(link) });
    else if (inside(folder, real)) found.push({ from: "", to: toPosix(join(link, relative(real, folder))) });
  });
  return found;
}

/** Only one program at a time works on a folder. */
export const syncOnce = (of: SyncedFolder, remote: Remote, client: FolderClient, memory = newMemory(), tell: (done: number, of: number) => void = () => {}, isOver = () => false) =>
  alone(statePath(of.folder), () => round(of, remote, client, memory, tell, isOver));

async function round(of: SyncedFolder, remote: Remote, client: FolderClient, memory: Memory, tell: (done: number, of: number) => void, isOver: () => boolean): Promise<Round> {
  const { folder, at } = of;
  const r: Round = { files: 0, folders: [], sent: [], brought: [], removed: [], merged: [], conflicts: [], troubles: [] };
  const later = (ms: number) => void (r.again = Math.min(r.again ?? Infinity, ms));
  const trouble = (path: string, why: string) => void r.troubles.push({ path, why });
  if (!(await stat(folder).catch(() => null))?.isDirectory()) return { ...r, isMissing: true };
  const state = await readState(of);
  const same = state.files;
  const full = (path: string) => (at ? `${at}/${path}` : path);

  // ── What's here ──
  const project = await readProject(folder, await allRules(), { exact: true, most: MOST_FILES * 2 }).catch((err: unknown) => {
    throw err instanceof TooMany ? new Problem(`There's too much in ${folder} to keep it the same everywhere. Choose a folder inside it.`) : err;
  });
  if (project.files.length > MOST_FILES) throw new Problem(`There are more than ${MOST_FILES.toLocaleString("en")} files in ${folder}. Choose a folder inside it.`);
  const here = new Map<string, Here>();
  const unread = new Set<string>();
  /** In the AI folder, what's under this one. Neither here nor there does anybody count what tools make again, or it would seem deleted on the other side. */
  const within = function* () {
    for (const name of remote.paths()) {
      if (at && !name.startsWith(`${at}/`)) continue;
      const path = at ? name.slice(at.length + 1) : name;
      const [newest] = remote.of(name);
      if (newest && !isRubbish(path)) yield [path, newest] as const;
    }
  };
  // Where capitals make no difference, a folder that was here already keeps its own, and what's in it is still the same file as in Pail.
  const nameInPail = new Map<string, string>();
  const written = new Map<string, string>();
  if (isCaseBlind) {
    for (const [path, { disk }] of Object.entries(same)) if (disk) nameInPail.set(disk, path);
    for (const [path, newest] of within()) if (!newest.removed && (!written.has(path.toLowerCase()) || path === path.toLowerCase())) written.set(path.toLowerCase(), path);
  }
  const nameOf = (disk: string) => {
    if (!isCaseBlind) return disk;
    const known = nameInPail.get(disk);
    if (known) return known;
    if (same[disk] || remote.of(full(disk))[0]?.removed === false) return disk;
    const other = written.get(disk.toLowerCase());
    // One that this computer had by that name has been given other capitals here. That's a change like any other, unless there's another one in Pail by now.
    return other && same[other]?.id !== remote.of(full(other))[0]?.id ? other : disk;
  };
  await mapLimit(project.files, 8, async (f) => {
    // Macs can write the same letter in two ways.
    const disk = f.path.normalize("NFC");
    if (isRubbish(disk)) return;
    const path = here.has(nameOf(disk)) ? disk : nameOf(disk);
    if (here.has(path) || safePath(full(path)) !== full(path)) return trouble(f.path, "Pail can't keep that name as it is. Rename it, and it goes along");
    if (f.size > MAX_FILE_BYTES) return trouble(f.path, "it's too big for Pail");
    const known = same[path]?.stamp === f.stamp ? same[path] : memory.hashes.get(f.absolute);
    let hash = known?.stamp === f.stamp ? known.hash : undefined;
    try {
      hash ??= await contentHash(f.absolute);
    } catch (err) {
      unread.add(path);
      if (!isAbsent(err)) trouble(f.path, `it couldn't be read (${(err as NodeJS.ErrnoException).code ?? String(err)})`);
      return later(5_000);
    }
    memory.hashes.set(f.absolute, { stamp: fresh(f.stamp), hash });
    here.set(path, { ...f, path, disk, hash });
  });
  r.folders = project.folders;
  for (const u of project.unreadable) trouble(u.path, "it couldn't be read");
  for (const l of project.leftOut) if (l.why === "undecided") trouble(l.path, "it's big and Git ignores it, so it stays only here. To have it go along: npx pailsafe rules shows how");
  const cased = new Map(isCaseBlind ? [...here.values()].map((h) => [h.disk.toLowerCase(), h.disk]) : []);

  const absolute = (path: string) => here.get(path)?.absolute ?? join(folder, ...path.split("/"));
  const onDisk = async (path: string) => {
    const found = await lookAt(absolute(path));
    // By another name, which only differs in capitals. Under this one it's gone.
    return found !== "nothing" && isCaseBlind && !here.has(path) && cased.has(path.toLowerCase()) ? "cased" : found;
  };

  // ── What to do ──
  const theirs = new Map<string, FolderFile>(within());
  let down: { path: string; there: FolderFile; here?: Here }[] = [];
  const up: { path: string; here: Here; base: FolderFile | undefined }[] = [];
  const both: { path: string; there: FolderFile; here: Here; was: Same | undefined }[] = [];
  const goneHere: { path: string; hash: string; base: FolderFile }[] = [];
  const goneThere: { path: string; hash: string; here: Here; isSaid: boolean }[] = [];
  let isChanged = false;
  const settle = (path: string, to: Omit<Same, "disk"> | null, disk = here.get(path)?.disk ?? path) => {
    const now: Same | null = to && { id: to.id, hash: to.hash, stamp: to.stamp, ...(disk === path ? {} : { disk }) };
    const was = same[path];
    if (now ? was?.id === now.id && was.stamp === now.stamp && was.disk === now.disk : !was) return;
    if (now) same[path] = now;
    else delete same[path];
    isChanged = true;
  };

  for (const path of new Set([...Object.keys(same), ...here.keys(), ...theirs.keys()])) {
    if (unread.has(path)) continue;
    const mine = here.get(path);
    const there = theirs.get(path);
    const isThere = there !== undefined && !there.removed;
    const was = same[path];
    if (!mine && !isThere) {
      settle(path, null);
      continue;
    }
    if (!mine && (was || isThere)) {
      const found = await onDisk(path);
      if (found === "cased" && !was) {
        trouble(path, `this computer already has ${cased.get(path.toLowerCase())}, and can't have both. Rename one of the two, and both are everywhere`);
        continue;
      }
      // It's there, but it isn't looked at: a rule leaves it out, or it's a link. So it's no part of this.
      if (found !== "nothing" && found !== "cased") {
        settle(path, null);
        continue;
      }
    }
    const isMine = mine?.hash !== was?.hash;
    const isTheirs = there?.id !== was?.id;
    if (mine && isThere && mine.hash === there.contentHash) settle(path, { id: there.id, hash: mine.hash, stamp: fresh(mine.stamp) });
    else if (!isMine && !isTheirs) {
      if (mine) settle(path, { ...was!, stamp: fresh(mine.stamp) });
    } else if (mine && !isThere) {
      if (isMine) up.push({ path, here: mine, base: there });
      else goneThere.push({ path, hash: mine.hash, here: mine, isSaid: there?.auto === true });
    } else if (!mine) {
      if (isTheirs) down.push({ path, there: there! });
      else goneHere.push({ path, hash: was!.hash, base: there! });
    } else if (!isTheirs) up.push({ path, here: mine, base: there });
    // What's here is how it once was in Pail, on a computer that's only now starting with this. So it's just old.
    else if (!isMine || (!was && remote.of(full(path)).some((v) => v.contentHash === mine.hash))) down.push({ path, there: there!, here: mine });
    else both.push({ path, there: there!, here: mine, was });
  }

  // Where capitals make no difference, only one of two such names can be here. With both, each would replace the other, and one would seem deleted.
  if (isCaseBlind) {
    const only = new Map<string, string>();
    for (const { path, here: mine } of down.toSorted((a, b) => (a.path < b.path ? -1 : 1))) if (mine || !only.has(path.toLowerCase())) only.set(path.toLowerCase(), path);
    down = down.filter(({ path }) => {
      const it = only.get(path.toLowerCase())!;
      if (it !== path) trouble(path, `Pail has ${it} too, and this computer can't have both. Rename one of the two, and both are everywhere`);
      return it === path;
    });
  }

  // ── Whether that's what anybody wants ──
  const known = Object.keys(same).length;
  const isMany = (n: number) => n > 0 && ((n >= MANY && n > known * LARGE_PART) || (n >= 3 && n >= known));
  /** What was moved isn't gone: it's there by another name. So only the rest counts, and `isStill` says which that isn't. */
  const ask = <T extends { path: string; hash: string }>(side: "here" | "Pail", gone: T[], isStill: (hash: string) => boolean): T[] => {
    const lost = gone.filter((g) => !isStill(g.hash));
    if (lost.length === 0 && memory.agreed?.side === side) memory.agreed = undefined;
    if (!isMany(lost.length)) return gone;
    const moved = gone.filter((g) => isStill(g.hash));
    const paths = lost.map((g) => g.path).sort();
    const question = hashOf(new TextEncoder().encode([side, ...paths].join("\n"))).slice(0, 24);
    if (of.answer?.question === question) memory.agreed = { gone: of.answer.gone, side, paths: new Set(paths) };
    // What's left of what they said yes to is fine as well. Anything more is another question.
    if (memory.agreed?.side === side && paths.every((p) => memory.agreed!.paths.has(p))) {
      if (memory.agreed.gone === "remove") return gone;
      // As if they'd never been the same: the side that still has them gives them to the other.
      for (const { path } of lost) settle(path, null);
      later(0);
      return moved;
    }
    r.asks ??= { side, paths, question };
    return moved;
  };
  const [contentsHere, contentsThere] = [new Set([...here.values()].map((h) => h.hash)), new Set([...theirs.values()].flatMap((f) => (f.removed || !f.contentHash ? [] : [f.contentHash])))];
  const toRemoveThere = ask("here", goneHere, (hash) => contentsHere.has(hash));
  // Where another computer took it away, somebody has already said yes to a lot there. An AI or anybody else who did it hasn't been asked.
  const isGone = (path: string) => remote.of(full(path)).every((v) => v.removed);
  const isMarked = (path: string) => remote.of(full(path)).length > 0;
  let toRemoveHere = [...goneThere.filter((g) => g.isSaid), ...ask("Pail", goneThere.filter((g) => !g.isSaid), (hash) => contentsThere.has(hash))];
  // Some may only not be in the list. A list that's wrong would cost somebody's files, so all of it is fetched once more.
  if (toRemoveHere.some((g) => !isMarked(g.path))) {
    try {
      await remote.readAll();
      toRemoveHere = toRemoveHere.filter((g) => isGone(g.path) || later(0));
    } catch (err) {
      if (!isOffline(err)) throw err;
      r.isOffline = true;
    }
  }

  // ── Doing it ──
  const total = down.length + up.length + both.length + toRemoveThere.length + toRemoveHere.length;
  let done = 0;
  tell(0, total);
  /** Whatever goes wrong with one file doesn't keep the others. */
  const each = async <T extends { path: string }>(items: T[], work: (item: T) => Promise<void>, atOnce = 6) => {
    await mapLimit(items, atOnce, async (item) => {
      if (r.stopped || r.isOffline || isOver()) return;
      try {
        await work(item);
      } catch (err) {
        if (err instanceof Touched || isBehind(err)) later(0);
        else if (isOffline(err)) r.isOffline = true;
        else if (stops(err)) r.stopped = err;
        else {
          const { code } = err as NodeJS.ErrnoException;
          trouble(item.path, ["EPERM", "EACCES", "EBUSY"].includes(code ?? "") ? "another program has it open, or won't let it be changed. It's tried again" : code === "ENOSPC" ? "the disk is full" : err instanceof Error ? err.message : String(err));
          later(30_000);
        }
      }
      tell(++done, total);
      // Now and then, so a computer that's turned off halfway doesn't start from nothing.
      if (done % 200 === 0 && isChanged) await save();
    });
  };
  /** Many small ones go at once, and are asked for together. */
  const bySize = async <T extends { path: string }>(items: T[], sizeOf: (item: T) => number, work: (item: T) => Promise<void>) => {
    await each(items.filter((i) => sizeOf(i) <= SMALL), work, 32);
    await each(items.filter((i) => sizeOf(i) > SMALL), work);
  };
  let saving = Promise.resolve();
  const save = () => {
    isChanged = false;
    const text = JSON.stringify(state);
    return (saving = saving.then(() => keep(statePath(folder), text)));
  };

  /** Every folder on the way is really one, and not a link to somewhere else. */
  async function makeWay(path: string) {
    let way = folder;
    for (const part of path.split("/").slice(0, -1)) {
      way = join(way, part);
      const info = await lstat(way).catch((err: unknown) => (isAbsent(err) ? null : Promise.reject(err)));
      if (!info) await mkdir(way).catch((err: NodeJS.ErrnoException) => (err.code === "EEXIST" ? undefined : Promise.reject(err)));
      else if (!info.isDirectory()) throw new Error(`${way} is ${info.isSymbolicLink() ? "a link" : "a file"} on this computer, so nothing is put in it`);
    }
  }

  /** Puts something in a file's place in one go, if that's still as it was when it was looked at. */
  async function put(path: string, before: Here | undefined, write: (temp: string) => Promise<void>, { modifiedAt, isExecutable, isPrivate }: { modifiedAt: Date | null; isExecutable: boolean; isPrivate: boolean }) {
    const target = absolute(path);
    await makeWay(path);
    const temp = join(dirname(target), `.pail-${randomBytes(6).toString("hex")}.tmp`);
    try {
      // Nobody else can look into it before it says who may.
      await write(temp);
      if (!isWindows) {
        const mode = (before?.mode ?? 0o666 & ~UMASK) & (isPrivate ? 0o700 : 0o777);
        await chmod(temp, isExecutable ? mode | ((mode & 0o444) >> 2) : mode & ~0o111);
      }
      if (modifiedAt) await utimes(temp, modifiedAt, modifiedAt);
      await whileStill(target, before?.stamp ?? "nothing", () => rename(temp, target), () => new Touched());
    } catch (err) {
      await rm(temp, { force: true }).catch(() => {});
      throw err;
    }
    return stampOf(await lstat(target));
  }

  /** What a new file is called here: folders that are there already keep their capitals. */
  const ways = new Map<string, Promise<string>>();
  const diskOf = async (path: string) => {
    if (!isCaseBlind || !path.includes("/")) return path;
    const way = dirname(absolute(path));
    if (!ways.has(way)) ways.set(way, realpath(way).then((real) => toPosix(relative(folder, real)).normalize("NFC"), () => dirname(path)));
    return `${await ways.get(way)!}/${basename(path)}`;
  };

  const others = await otherNames(of);
  const homePath = `${toPosix(await realpath(homedir()).catch(() => homedir()))}/`;
  const low = (name: string) => (isCaseBlind ? name.toLowerCase() : name);
  /** By every name that a program can know it by: the folder that's kept the same can be a program's own, or be one by way of a link. */
  const namesOf = (path: string) => [full(path), toPosix(absolute(path)), ...others.flatMap(({ from, to }) => (from === "" ? [`${to}/${path}`] : low(path) === low(from) || low(path).startsWith(`${low(from)}/`) ? [`${to}${path.slice(from.length)}`] : []))];
  const repositories = new Set([...here.keys()].filter((p) => /(?:^|\/)HEAD$/i.test(p)).map((p) => low(p.slice(0, -"HEAD".length))));
  const isInRepository = (path: string) => [...repositories].some((dir) => low(path).startsWith(dir) && IN_REPOSITORY.test(path.slice(dir.length)));
  const ownFolders = new Set([...here.keys()].filter((p) => OWN_FOLDER.test(p)).map((p) => low(p.slice(0, p.lastIndexOf("/") + 1))));
  const isInOwnFolder = (path: string) => [...ownFolders].some((dir) => low(path).startsWith(dir) && IN_OWN_FOLDER.test(path.slice(dir.length)));
  /** Without what's before somebody's own folders, which says nothing about the file. */
  const fromHome = (name: string) => {
    const [h] = [homePath, `${toPosix(homedir())}/`].filter((h) => low(name).startsWith(low(h)));
    return h ? name.slice(h.length) : name;
  };
  /** Why it isn't put here unasked, if it isn't. */
  const holds = (path: string, there: FolderFile): "runs" | "tells" | null => {
    if (there.by === null) return null;
    const names = namesOf(path);
    if (names.some((n) => RUNS.test(n)) || isInRepository(path)) return of.settings && there.auto ? null : "runs";
    if (there.auto) return null;
    if (names.some((n) => TELLS.test(n))) return "tells";
    return isInOwnFolder(path) || names.some((n) => UNASKED.test(fromHome(n))) ? "runs" : null;
  };
  const held = new Map<string, { path: string; there: FolderFile; kind: "runs" | "tells" }[]>();
  const hold = (path: string, there: FolderFile, kind: "runs" | "tells") => {
    const key = `${kind} ${there.auto} ${there.by}`;
    held.set(key, [...(held.get(key) ?? []), { path, there, kind }]);
  };
  const sayHeld = () => {
    for (const all of held.values()) {
      const [{ path, there, kind }] = all.sort((a, b) => (a.path < b.path ? -1 : 1)) as [(typeof all)[number]];
      const why = kind === "runs" ? "programs run or obey a file like this by themselves, so it isn't put here unasked" : "your AIs would obey it, so it isn't put here until you've looked at it";
      const look = isPlain(full(path)) ? `npx pailsafe open "${full(path)}"${isPlain(basename(folder)) ? `. To have it here, add --to "${absolute(path)}"${here.has(path) ? " --replace" : ""}` : ""}` : "at https://pailsafe.com";
      const more = kind === "runs" && there.auto ? `. To have files like this come along from your other computers: npx pailsafe sync "${folder}" --with-settings` : "";
      trouble(all.length > 1 ? `${path} and ${all.length - 1} more` : path, `${there.by} saved it, and ${why}. Look at it first: ${look}${more}`);
    }
  };

  /** Whether it stays in Pail for now, which is said. */
  async function isLeft(path: string, there: FolderFile) {
    const why = await unfit(folder, path);
    const kind = holds(path, there);
    if (why) trouble(path, `${why}, so ${here.has(path) ? "what's new in Pail" : "it"} isn't on this computer`);
    else if (there.archived) trouble(path, "it's in deep archive. Bring it back up in Pail first, which takes hours");
    else if (kind) hold(path, there, kind);
    else return false;
    return true;
  }

  async function bring({ path, there, here: before }: (typeof down)[number]) {
    const hasher = await createContentHasher();
    const stamp = await put(
      path,
      before,
      async (temp) => {
        const measure = new Transform({ transform: (chunk: Buffer, _, next) => (hasher.update(chunk), next(null, chunk)) });
        await pipeline(Readable.fromWeb((await client.open(there)) as import("node:stream/web").ReadableStream), measure, createWriteStream(temp, { flags: "wx", mode: 0o600 }));
      },
      there,
    );
    const hash = hasher.digest();
    settle(path, { id: there.id, hash, stamp: fresh(stamp) }, before?.disk ?? (await diskOf(path)));
    r.brought.push(path);
  }

  async function send({ path, here: mine, base }: (typeof up)[number], isNow = false) {
    // One that has only just been sent can wait a little.
    const last = memory.sent.get(path);
    const wait = last ? last.at + apart(last.times, mine.size) - Date.now() : 0;
    if (base && !isNow && wait > 0) return later(wait);
    // Windows has no such mark, so there it stays what it was.
    const isExecutable = isWindows ? base?.isExecutable === true : ((mine.mode ?? 0) & 0o111) !== 0;
    const isPrivate = isWindows ? base?.isPrivate === true : ((mine.mode ?? 0o777) & 0o077) === 0;
    const from = (source: Pick<FolderSource, "open" | "bytes" | "contentHash">) => client.save({ ...source, path: full(path), by: computer(), modifiedAt: mine.modifiedAt, isExecutable, isPrivate }, { base: base?.id ?? null, auto: true });
    let hash = mine.hash;
    let stamp = fresh(mine.stamp);
    const id = await from({ bytes: mine.size, contentHash: hash, open: () => readChunks(mine.absolute) }).catch((err: unknown) => {
      if (isAbsent(err)) throw new Touched();
      if (!(err instanceof FileChangedError)) throw err;
      return withSteadyCopy(mine.absolute, (copy) => {
        [hash, stamp] = [copy.hash, ""];
        return from({ bytes: copy.size, contentHash: copy.hash, open: () => readChunks(copy.path) });
      });
    });
    if (!id) return later(APART_MS);
    memory.sent.set(path, { at: Date.now(), times: last && Date.now() - last.at < 2 * APART_MS ? last.times + 1 : 1 });
    settle(path, { id, hash, stamp });
    r.sent.push(path);
  }

  /** Both changed it. */
  async function reconcile({ path, there, here: mine, was }: (typeof both)[number]) {
    // Before anything is copied, or there'd be another copy each time.
    if (await isLeft(path, there)) return;
    const base = was && remote.of(full(path)).find((v) => v.id === was.id && !v.removed && !v.archived);
    if (base && isText(path) && Math.max(mine.size, there.bytes, base.bytes) <= MOST_TEXT) {
      const read = async (v: FolderFile) => {
        const parts: Uint8Array[] = [];
        for await (const chunk of (await client.open(v)) as unknown as AsyncIterable<Uint8Array>) parts.push(chunk);
        return textOf(concat(parts));
      };
      const [then, now, own] = await Promise.all([read(base), read(there), readFile(mine.absolute).then(textOf)]);
      const merged = then === null || now === null || own === null ? null : together(then, own, now);
      if (merged !== null) {
        const bytes = new TextEncoder().encode(merged);
        const stamp = await put(path, mine, (temp) => writeFile(temp, bytes, { flag: "wx", mode: 0o600 }), { modifiedAt: null, isExecutable: there.isExecutable, isPrivate: there.isPrivate });
        // What it's made from is what both have now, whatever comes of sending it.
        settle(path, { id: there.id, hash: there.contentHash ?? "", stamp: "" });
        r.merged.push(path);
        const info = await stat(mine.absolute);
        if (merged === now) return settle(path, { id: there.id, hash: await contentHashOf(bytes), stamp: fresh(stamp) });
        return send({ path, here: { ...mine, size: bytes.length, stamp, modifiedAt: info.mtime, hash: await contentHashOf(bytes) }, base: there }, true);
      }
    }
    // This computer's goes next to it. Copied first, so there's never a moment without it.
    const kind = extname(path);
    const when = new Date();
    const two = (n: number) => String(n).padStart(2, "0");
    const name = `${basename(path, kind)} (conflict, ${localName(computer().replace(/[/\\()]/g, " ").trim())}, ${when.getFullYear()}-${two(when.getMonth() + 1)}-${two(when.getDate())} ${two(when.getHours())}.${two(when.getMinutes())}`;
    for (let i = 1; ; i++) {
      const own = `${name}${i > 1 ? ` ${i}` : ""})${kind}`;
      const beside = join(dirname(mine.absolute), own);
      const isMade = await copyFile(mine.absolute, beside, constants.COPYFILE_EXCL).then(() => true, (err: NodeJS.ErrnoException) => (err.code === "EEXIST" ? false : Promise.reject(err)));
      if (!isMade) continue;
      if ((await contentHash(beside)) !== mine.hash) {
        await rm(beside, { force: true });
        throw new Touched();
      }
      await bring({ path, there, here: mine }).catch(async (err: unknown) => {
        // If it's still where it was, this would be a second one of the same.
        if ((await lookAt(mine.absolute)) === mine.stamp) await rm(beside, { force: true });
        throw err;
      });
      r.conflicts.push([...path.split("/").slice(0, -1), own].join("/"));
      return later(0);
    }
  }

  // What's new comes before what goes, so something that was moved is always somewhere.
  // And what Pail has to say comes first, because it may not take anything from here.
  await bySize(down, (d) => d.there.bytes, async (d) => void ((await isLeft(d.path, d.there)) || (await bring(d))));
  await each(toRemoveHere, async ({ path, here: mine }) => {
    if ((await lookAt(mine.absolute)) !== mine.stamp || (await contentHash(mine.absolute)) !== mine.hash) throw new Touched();
    await whileStill(mine.absolute, mine.stamp, () => rm(mine.absolute), () => new Touched());
    settle(path, null);
    r.removed.push(path);
    // And the folders it leaves empty.
    for (let way = dirname(mine.absolute); way !== folder && way.length > folder.length; way = dirname(way)) if (!(await rmdir(way).then(() => true, () => false))) break;
    // It could be there again by a name with other capitals.
    if (isCaseBlind) later(0);
  });
  await each(both, reconcile, 2);
  await bySize(up, (u) => u.here.size, (u) => send(u));
  // A folder that vanished while this was going on isn't one where everything was deleted.
  if (toRemoveThere.length > 0 && !(await stat(folder).catch(() => null))?.isDirectory()) return { ...r, isMissing: true };
  await each(toRemoveThere, async ({ path, base }) => {
    if (!["nothing", "cased"].includes(await onDisk(path))) throw new Touched();
    await client.remove(full(path), { by: computer(), base: base.id, auto: true });
    settle(path, null);
    r.removed.push(path);
  }, 32);
  sayHeld();
  if (isChanged) await save();
  await saving;
  r.files = Object.keys(same).length;
  // What this did itself, so the next round knows it.
  if (r.sent.length > 0 || r.removed.length > 0 || r.again === 0) await remote.hear().catch(() => {});
  return r;
}
