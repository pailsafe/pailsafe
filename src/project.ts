// What goes into the copy of a folder. No list of folder names of ours: the project
// says it, through Git and through the tag that tools put in folders they can make
// again, and its owner's rules come on top of that (rules.ts). In doubt it's copied,
// and what's big and in doubt waits for its owner. Whatever isn't copied is said.

import type { Stats } from "node:fs";
import { lstat, readdir, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { SKIP_DIRS, skipFile, toPosix, type SyncedFile } from "./folder";
import { git, type GitSaid } from "./git";
import { below, isTagged, ruling, wantedInside, type Rule, type Spot } from "./rules";

/** Something Git ignores that's bigger than this isn't copied until its owner has said what it is. Smaller, and it's copied: it could be the only one there is, like a .env file. */
const IN_DOUBT_BYTES = 25 * 1024 * 1024;

export interface LeftOut {
  /** Relative to the folder, with forward slashes. */
  path: string;
  absolute: string;
  isFolder: boolean;
  /**
   * "undecided" is big and could be anything, and nobody has said what it is yet. "nowhere" is
   * a link that can't be followed, and "link" one to something in here that's left out itself.
   */
  why: "rebuildable" | "leave-out" | "undecided" | "nowhere" | "link";
  /** Left out of every copy, without anyone having said so. */
  always: boolean;
  /** Git doesn't track it, and only cleans it up when it's told to. */
  isIgnored: boolean;
}

export interface Project {
  files: SyncedFile[];
  leftOut: LeftOut[];
  unreadable: { path: string; reason: string }[];
  /** Other ways to something that's copied where it is, so it isn't twice. */
  links: { path: string; to: string }[];
  /** What Git ignores and is copied all the same, because it's small. */
  small: { path: string; bytes: number }[];
  /** Repositories Git had no answer about, so that anything big in them is in doubt. */
  silent: { path: string; trouble: NonNullable<GitSaid["trouble"]> }[];
  /** The rules that made a difference. */
  used: Set<Rule>;
  /** With `exact`: links as they are, and where each leads. */
  symlinks: { path: string; to: string }[];
  /** Every folder it went through, by where it really is, also those with nothing in them. */
  folders: string[];
}

export interface ReadOptions {
  /** As it is on this disk, to be able to put it back: empty files too, and links as links instead of what they lead to. */
  exact?: boolean;
  /** More files than this, and it stops (`TooMany`). */
  most?: number;
}
export class TooMany extends Error {}

/** A repository's own folder can't be made again. The rest of what's always left out can, or is rubbish. */
const HISTORY = new Set([".git", ".hg", ".svn"]);

/** What Git leaves out of the project in a folder, by where that really is, or why it can't say. */
async function askGit(folder: string): Promise<{ ignored: string[]; trouble: GitSaid["trouble"] }> {
  const patience = { timeout: 20_000, maxBuffer: 64 * 1024 * 1024 };
  const listed = await git(folder, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], patience);
  if (listed.trouble) {
    // It fails deep inside something it ignores. Then all of this is, and it has nothing to say about what's in it.
    const isAll = listed.trouble === "failed" && (await git(folder, ["check-ignore", "-q", folder], patience)).code === 0;
    return { ignored: [], trouble: isAll ? null : listed.trouble };
  }
  const paths = listed.out.split("\0").filter(Boolean);
  // It also lists a folder that isn't ignored itself, if everything in it is. That's no reason to leave out what comes into it later.
  const folders = paths.filter((p) => p.endsWith("/"));
  if (folders.length === 0) return { ignored: paths.map((p) => resolve(folder, p)), trouble: null };
  // The ./ is for names that start with a colon, which has a meaning of its own.
  const really = await git(folder, ["check-ignore", "-z", "--stdin"], { ...patience, input: folders.map((p) => `./${p}\0`).join("") });
  // 1 is for none of them.
  if (really.code !== 0 && really.code !== 1) return { ignored: [], trouble: really.trouble };
  const own = new Set(really.out.split("\0"));
  return { ignored: paths.filter((p) => !p.endsWith("/") || own.has(`./${p}`)).map((p) => resolve(folder, p)), trouble: null };
}

/** Whether there's a repository here or further up, going by its folder. */
async function isInRepository(folder: string) {
  for (let at = folder; ; at = dirname(at)) {
    if (await lstat(join(at, ".git")).catch(() => null)) return true;
    if (dirname(at) === at) return false;
  }
}

class TooBig extends Error {}

/** What's been found. Something in doubt gets one of its own, and it only counts if it stays small. */
interface Basket extends Pick<Project, "files" | "leftOut" | "unreadable"> {
  /** Reached by another way than its own. Whether it's copied there is only known at the end. */
  passed: { path: string; real: string; isFolder: boolean; isAsked: boolean }[];
  /** The folders in it, by where they really are. */
  took: string[];
  /** How much of it nobody has said anything about. */
  doubtful: number;
  limit: number;
}

/**
 * How a folder is being gone through. "in": all of it is copied, unless something says
 * otherwise. "settled": in something Git ignores, so Git has nothing more to say. "out":
 * in something that's left out, for what a rule asks for.
 */
interface Way {
  how: "in" | "settled" | "out";
  /** A rule asked for a copy, so its size is no question. */
  isAsked: boolean;
  /** The folder itself, and where the links on the way here led. Whatever is in one of these has a place of its own. */
  tops: string[];
}

export async function readProject(dir: string, rules: Rule[], { exact = false, most = Infinity }: ReadOptions = {}): Promise<Project> {
  const root = resolve(dir);
  const realRoot = await realpath(root);
  const small: Project["small"] = [];
  const silent: Project["silent"] = [];
  const used = new Set<Rule>();
  const symlinks: Project["symlinks"] = [];
  let met = 0;
  const ignored = new Set<string>();
  /** Everything in these is in doubt, because Git had no answer. */
  const unsure = new Set<string>();
  /** Every folder that's copied, by where it really is, and where it is in the copy. */
  const taken = new Map<string, string>();
  /** Links that were gone through for a rule, so that those in a circle come to an end. */
  const through = new Set<string>();

  // Starting Git takes longer than its answer, so a folder with many projects has a few asked at a time, ahead of the walk.
  const asked = new Map<string, Promise<GitSaid["trouble"]>>();
  const waiting: (() => void)[] = [];
  let free = 8;
  const ask = (folder: string) => {
    const known = asked.get(folder);
    if (known) return known;
    const answer = (async () => {
      if (free === 0) await new Promise<void>((go) => waiting.push(go));
      else free--;
      try {
        const said = await askGit(folder);
        for (const p of said.ignored) ignored.add(p);
        return said.trouble && (await isInRepository(folder)) ? said.trouble : null;
      } finally {
        const next = waiting.shift();
        if (next) next();
        else free++;
      }
    })();
    asked.set(folder, answer);
    return answer;
  };
  const askAhead = async (folder: string) => {
    if (!SKIP_DIRS.has(basename(folder)) && (await lstat(join(folder, ".git")).catch(() => null))) await ask(folder);
  };

  const shown = (path: string) => toPosix(relative(root, path)) || ".";
  const home = (path: string) => join(realRoot, relative(root, path));
  const leave = (basket: Basket, { path, isFolder }: Pick<Spot, "path" | "isFolder">, why: LeftOut["why"], isIgnored = false, always = false) =>
    void basket.leftOut.push({ path: shown(path), absolute: path, isFolder, why, always, isIgnored });

  /** Goes into something that's been decided about. */
  const take = async (path: string, real: string, info: Stats, way: Way, basket: Basket, isLink = false) => {
    if (!info.isDirectory()) {
      if (way.how === "settled" && !way.isAsked && (basket.doubtful += info.size) > basket.limit) throw new TooBig();
      basket.files.push({ path: shown(path), absolute: path, size: info.size, modifiedAt: info.mtime, stamp: `${info.size}:${info.mtimeMs}:${info.ctimeMs}`, mode: info.mode });
      return;
    }
    if (way.how !== "out") {
      taken.set(real, shown(path));
      basket.took.push(real);
    }
    let entries;
    try {
      entries = (await readdir(path, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
    } catch (err) {
      return void basket.unreadable.push({ path: shown(path), reason: err instanceof Error ? err.message : String(err) });
    }
    if (way.how === "in") {
      if (path === root || isLink || entries.some((e) => e.name === ".git")) {
        const trouble = await ask(real);
        if (trouble) {
          unsure.add(real);
          silent.push({ path, trouble });
        }
      }
      for (const e of entries) if (e.isDirectory()) void askAhead(join(real, e.name));
    }
    const inside = isLink ? { ...way, tops: [...way.tops, real] } : way;
    for (const e of entries) {
      if (++met > most) throw new TooMany();
      if (exact && e.isSymbolicLink()) {
        const to = await readlink(join(path, e.name)).catch(() => null);
        if (to !== null && way.how !== "out") symlinks.push({ path: shown(join(path, e.name)), to });
        continue;
      }
      await visit(join(path, e.name), real, inside, basket);
    }
  };

  /** Decides about something, and goes into it if any of it is copied. */
  const visit = async (path: string, realParent: string, way: Way, basket: Basket): Promise<void> => {
    const name = basename(path);
    let info: Stats;
    try {
      info = await stat(path);
    } catch (err) {
      if (way.how === "out") return;
      if ((await lstat(path).catch(() => null))?.isSymbolicLink()) leave(basket, { path, isFolder: false }, "nowhere");
      // Gone since the folder was read is gone. Anything else is there, and there'd be no copy of it.
      else if ((err as NodeJS.ErrnoException).code !== "ENOENT") basket.unreadable.push({ path: shown(path), reason: err instanceof Error ? err.message : String(err) });
      return;
    }
    const isFolder = info.isDirectory();
    // Nothing in it, or a pipe or a device.
    if (!isFolder && !(info.isFile() && (info.size > 0 || exact))) return;
    const own = join(realParent, name);
    const real = isFolder ? await realpath(path).catch(() => own) : own;
    const spot: Spot = { path: home(path), real, isFolder };
    const isLink = real !== own;
    const isHome = real === spot.path;

    const rule = ruling(rules, realRoot, spot);
    if (rule) used.add(rule);
    const isAsked = rule?.said === "copy";
    // It's been copied already, or it's met or will be where it really is, and is copied there or not.
    const isPassed = !isHome && (taken.has(real) || (isLink && way.tops.some((top) => below(top, real) !== null)) || (way.how === "out" && below(realRoot, real) !== null));
    if (isAsked && isPassed) return void basket.passed.push({ path, real, isFolder, isAsked });
    if (isAsked) return take(path, real, info, { ...way, how: "settled", isAsked }, basket, isLink);

    /** Goes through it only for what a rule asks for. */
    const goOn = async (byName: boolean) => {
      const wanted = isFolder ? wantedInside(rules, realRoot, spot, byName) : [];
      if (wanted.length === 0) return;
      const mark = `${wanted.map((r) => rules.indexOf(r)).join()} ${real}`;
      if (!isHome && through.has(mark)) return;
      through.add(mark);
      await take(path, real, info, { ...way, how: "out", isAsked: false }, basket, isLink);
    };
    if (way.how === "out") return goOn(true);

    const isIgnored = ignored.has(own) || ignored.has(real);
    const isDoubted = isIgnored || unsure.has(realParent);
    const isAlways = !rule && (isFolder ? SKIP_DIRS.has(name) : skipFile(shown(path)));
    const why = rule ? (rule.said as "rebuildable" | "leave-out") : isAlways ? (HISTORY.has(name) ? "leave-out" : "rebuildable") : isFolder && (await isTagged(path)) ? "rebuildable" : null;
    if (why) {
      leave(basket, { path, isFolder }, why, isDoubted || way.how === "settled", isAlways);
      return goOn(false);
    }
    if (isPassed) {
      basket.passed.push({ path, real, isFolder, isAsked });
      return goOn(false);
    }
    if (way.how === "in" && isDoubted) {
      const trial = emptyBasket(IN_DOUBT_BYTES);
      try {
        await take(path, real, info, { ...way, how: "settled" }, trial, isLink);
      } catch (err) {
        if (!(err instanceof TooBig)) throw err;
        for (const folder of trial.took) taken.delete(folder);
        leave(basket, { path, isFolder }, "undecided", true);
        return goOn(true);
      }
      // One by one: there can be more than a call takes.
      for (const f of trial.files) basket.files.push(f);
      for (const l of trial.leftOut) basket.leftOut.push(l);
      for (const u of trial.unreadable) basket.unreadable.push(u);
      for (const l of trial.passed) basket.passed.push(l);
      for (const f of trial.took) basket.took.push(f);
      if (trial.doubtful > 0 && isIgnored) small.push({ path: `${shown(path)}${isFolder ? "/" : ""}`, bytes: trial.doubtful });
      return;
    }
    return take(path, real, info, way, basket, isLink);
  };

  const basket = emptyBasket(Infinity);
  await take(root, realRoot, await stat(root), { how: "in", isAsked: false, tops: [realRoot] }, basket);

  // Now it's known what's copied where it is. What isn't, and was asked for by another way, is copied that way.
  const links: Project["links"] = [];
  let copied: Set<string> | undefined;
  for (let i = 0; i < basket.passed.length; i++) {
    const { path, real, isFolder, isAsked } = basket.passed[i]!;
    const there = toPosix(relative(realRoot, real));
    if (!isFolder) copied ??= new Set(basket.files.map((f) => f.path));
    const to = isFolder ? taken.get(real) : copied!.has(there) ? there : undefined;
    if (to !== undefined) links.push({ path: shown(path), to });
    else if (isAsked) await take(path, real, await stat(path), { how: "settled", isAsked, tops: [realRoot, real] }, basket);
    else leave(basket, { path, isFolder }, "link");
  }
  return { files: basket.files, leftOut: basket.leftOut, unreadable: basket.unreadable, links, small, silent, used, symlinks, folders: basket.took };
}
const emptyBasket = (limit: number): Basket => ({ files: [], leftOut: [], unreadable: [], passed: [], took: [], doubtful: 0, limit });

/** How big something is, with what links in it lead to. */
export async function sizeOf(path: string): Promise<number> {
  let total = 0;
  const seen = new Set<string>();
  const waiting = [path];
  for (let at = waiting.pop(); at; at = waiting.pop()) {
    const info = await stat(at).catch(() => null);
    if (info?.isFile()) total += info.size;
    if (!info?.isDirectory()) continue;
    const real = await realpath(at).catch(() => at!);
    if (seen.has(real)) continue;
    seen.add(real);
    for (const name of await readdir(at).catch(() => [])) waiting.push(join(at, name));
  }
  return total;
}
