// Copies of folders on this computer, kept in Pail with a token that only adds:
// saving one, checking it, and which ones save themselves.

import { realpath, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { Problem, protectedFolders, protectedPath, rulesPath, server, setProtected, uploadToken, type ProtectedFolder } from "./config";
import { home } from "./files";
import { plural, size, utc } from "./look";
import { toPosix } from "./folder";
import { keep } from "./keep";
import { sizeOf, type LeftOut, type Project } from "./project";
import { allRules, below, withChange, type Change, type Rule } from "./rules";
import { alone, checkFolder, depositFolder, isUndecided } from "./save";
import type { Uncopied } from "./threat";

/** "LAPTOP/Users/Sam/Photos": two folders that share a last name, or two computers, never mix. */
export const defaultName = (folder: string, host = hostname()) => `${host}/${toPosix(resolve(folder)).replace(/^([A-Za-z]):/, "$1").replace(/^\/+/, "")}`;

export interface Outcome {
  text: string;
  allSaved: boolean;
}

export interface Saved extends Outcome {
  uploaded: number;
  /** What was saved, without what was left out. */
  summary: string;
  /** Something that should have been copied wasn't. */
  hasFailed: boolean;
  /** Nothing was sent: it's the first time, and there's something to decide. */
  isHeld: boolean;
  /** There's no copy of these, and nothing makes them again. */
  uncopied: (Uncopied & { isUndecided: boolean })[];
}

const several = (items: string[]) => `${items.slice(0, 12).join(", ")}${items.length > 12 ? ` and ${items.length - 12} more` : ""}`;
const names = (all: LeftOut[]) => several(all.map((l) => `${l.path}${l.isFolder ? "/" : ""}`));
const TROUBLE = { none: "it doesn't take the .git in there for one", "no Git": "Git isn't installed here", "too slow": "it took too long", "not trusted": "it doesn't trust this folder, because it belongs to another user of this computer", failed: "it couldn't read the project" };
/** Worth a word when it adds up to this, though each of them is small. */
const ADDS_UP_BYTES = 25 * 1024 * 1024;

/** What isn't in the copy and why, and what is although it might not have to be. With sizes, if it's worth finding out. */
async function about({ leftOut, small, silent, links }: Project, withSizes: boolean) {
  const of = (why: LeftOut["why"]) => leftOut.filter((l) => l.why === why && !l.always);
  const [undecided, again, unwanted, nowhere, linked] = [of("undecided"), of("rebuildable"), of("leave-out"), of("nowhere"), of("link")];
  const always = new Set(leftOut.filter((l) => l.always).map((l) => (l.isFolder ? l.path.split("/").pop()! : "temporary files")));
  const lines: string[] = [];
  if (again.length) lines.push(`Left out, because a tool can make it again: ${names(again)}.`);
  if (unwanted.length) lines.push(`Left out because the owner said so, so there's NO copy: ${names(unwanted)}.`);
  if (always.size) lines.push(`Always left out, unless a rule says to copy it: ${several([...always].sort())}.`);
  if (linked.length) lines.push(`Links to something in here that's left out, so there's NO copy behind them either: ${names(linked)}.`);
  if (nowhere.length) lines.push(`Links to something that isn't there, or that this program isn't allowed to see: ${names(nowhere)}.`);
  if (links.length) lines.push(`Copied once, though links lead there too: ${several(links.map((l) => `${l.path} (to ${l.to})`))}.`);
  const added = small.reduce((n, s) => n + s.bytes, 0);
  if (added > ADDS_UP_BYTES) lines.push(`Copied although Git ignores it, because each is small: ${several(small.sort((x, y) => y.bytes - x.bytes).map((s) => `${s.path} (${size(s.bytes)})`))}. If a tool makes any of it again, say so with rebuildable.`);
  for (const [trouble, why] of Object.entries(TROUBLE)) {
    const at = silent.filter((s) => s.trouble === trouble).map((s) => s.path);
    if (at.length) lines.push(`Git couldn't say what's part of the project in ${several(at)}: ${why}. So anything big in there waits for its owner.`);
  }
  if (undecided.length) {
    const big = withSizes ? several(await Promise.all(undecided.map(async (l) => `${l.path}${l.isFolder ? "/" : ""} (${size(await sizeOf(l.absolute))})`))) : names(undecided);
    const why = silent.length ? "It's big, and Git had nothing to say about it" : "Git ignores it and it's big";
    lines.push(`NOT copied until its owner decides: ${big}. ${why}, so it could be something a tool makes again, or the only one there is. Ask them, then do this again and say which it is: rebuildable (left out, free to delete), leave-out (left out, and they're asked before a command deletes it) or copy.`);
  }
  return lines;
}

/** What was said just now and makes no difference: usually a name that's spelled differently. */
function noDifference({ said, unknown }: { said: Rule[]; unknown: string[] }, { used }: Project) {
  const idle = said.filter((r) => r.within !== null && !used.has(r)).map((r) => r.what);
  return [
    ...(idle.length ? [`This makes no difference here, so check how it's written: ${several(idle)}.`] : []),
    ...(unknown.length ? [`There was no rule about ${several(unknown)} to forget.`] : []),
  ];
}

/** Where most of it is, for something this big: worth a look before it's sent. */
const WORTH_A_LOOK_BYTES = 100 * 1024 * 1024;
function heaviest(paths: string[], sizes: number[]) {
  const by = new Map<string, number>();
  paths.forEach((p, i) => {
    const at = p.split("/").slice(0, -1).slice(0, 2).join("/");
    const where = at ? `${at}/` : "files in the folder itself";
    by.set(where, (by.get(where) ?? 0) + sizes[i]!);
  });
  return [...by].sort((x, y) => y[1] - x[1]).slice(0, 5).map(([at, bytes]) => `${at} ${size(bytes)}`).join(", ");
}

/** The folder, if there is one. Said before anything is kept about it. */
async function existing(folder: string) {
  const path = resolve(home(folder));
  const info = await stat(path).catch(() => null);
  if (!info) throw new Problem(`There's no folder at ${path}`);
  if (!info.isDirectory()) throw new Problem(`${path} is a file. Give the folder it's in.`);
  return path;
}

/** Sends nothing and keeps nothing: with something said about what to copy, it's how that would turn out. */
export async function check(folder: string, name?: string, change: Change = {}): Promise<Outcome> {
  const path = await existing(folder);
  const token = await uploadToken();
  const changed = await withChange(await allRules(), path, change);
  const r = await checkFolder({ folder: path, token, prefix: name ?? defaultName(path), rules: changed.rules });
  const more = [...(await about(r.project, true)), ...noDifference(changed, r.project)];
  const isDecided = !isUndecided(r.project);
  const missing = [...r.unsaved, ...r.unreadable.map((u) => `${u.path} (can't be read: ${u.reason})`)];
  if (missing.length === 0) {
    const first = isDecided ? `All ${plural(r.files)}${more.length ? " to copy" : ""} in ${path} are saved in Pail${r.savedAt ? `, last on ${utc(new Date(r.savedAt))}` : ""}.` : `Not everything in ${path} is saved in Pail: ${plural(r.files)} are, and there's something to decide.`;
    return { allSaved: isDecided, text: [first, ...more].join("\n") };
  }
  const shown = missing.slice(0, 20).map((p) => `  ${p}`);
  if (missing.length > shown.length) shown.push(`  and ${plural(missing.length - shown.length)} more`);
  const bytes = r.sizes.reduce((n, s) => n + s, 0);
  if (bytes > WORTH_A_LOOK_BYTES) more.unshift(`Most of it is in: ${heaviest(r.unsaved, r.sizes)}.`);
  return { allSaved: false, text: [`${plural(missing.length)} of ${plural(r.files + r.unreadable.length)} in ${path} ${missing.length === 1 ? "isn't" : "aren't"} saved in Pail (${size(bytes)}):`, ...shown, ...more].join("\n") };
}

/** Keeps what was said. One change at a time, so two AIs that each say something don't lose one. */
async function changeRules(folder: string, change: Change) {
  if (!change.say?.length && !change.forget?.length) return { rules: await allRules(), said: [], unknown: [] };
  return alone(rulesPath(), async () => {
    const changed = await withChange(await allRules(), folder, change);
    await keep(rulesPath(), `${JSON.stringify(changed.rules, null, 1)}\n`);
    return changed;
  });
}

/** What was said about what to copy: all of it, or what counts for one folder. */
export async function rules(folder?: string) {
  const path = folder && (await realpath(await existing(folder)));
  const all = (await allRules()).filter((r) => !path || r.within === null || below(r.within, path) !== null || below(path, r.within) !== null);
  if (all.length === 0) return `Nobody has said anything about what to copy${path ? ` in ${path}` : ""}, so it goes by what Git and the tools themselves say.`;
  return all.map((r) => `${r.said.padEnd(11)}  ${r.what}  (${r.within ?? "every folder on this computer"})`).join("\n");
}

export async function save(folder: string, name?: string, onProgress: (line: string) => void = () => {}, change: Change = {}): Promise<Saved> {
  const path = await existing(folder);
  const token = await uploadToken();
  const changed = await changeRules(path, change);
  const problems: string[] = [];
  const r = await depositFolder({
    folder: path,
    token,
    rules: changed.rules,
    holdsFirst: true,
    baseUrl: server(),
    prefix: name ?? defaultName(path),
    progress: (e) => {
      if (e.type === "checked" && e.fresh > 0) onProgress(`Sending ${plural(e.fresh)}, ${plural(e.unchanged)} already saved`);
      if (e.type === "uploaded") onProgress(`${e.files} of ${e.of}`);
      if (e.type === "failed") problems.push(`  ${e.path}: ${e.reason}`);
    },
  });
  const isDecided = !isUndecided(r.project);
  const more = [...(await about(r.project, r.isHeld)), ...noDifference(changed, r.project)];
  const uncopied = r.project.leftOut.filter((l) => l.why === "leave-out" || l.why === "undecided").map((l) => ({ path: l.absolute, isFolder: l.isFolder, isIgnored: l.isIgnored, isUndecided: l.why === "undecided" }));
  const lines = r.isHeld
    ? [`Nothing has been saved from ${path} yet, because there's something to decide first.`]
    : r.scanned === 0 && r.failed === 0
      ? [`There are no files to copy in ${path}, so there was nothing to save.`]
      : [`Saved ${plural(r.uploaded)} from ${path}. ${plural(r.unchanged)} had been saved already.`];
  if (r.failed > 0) lines.push(`${plural(r.failed)} NOT saved${r.stopped ? `: ${r.stopped}` : ":"}`, ...problems.slice(0, 20));
  return { uploaded: r.uploaded, allSaved: r.failed === 0 && isDecided, hasFailed: r.failed > 0 || r.isHeld, isHeld: r.isHeld, uncopied, summary: lines.join("\n"), text: [...lines, ...more].join("\n") };
}

/** One change at a time, so two AIs that each choose a folder don't lose one. */
const changeProtected = (change: (all: ProtectedFolder[]) => ProtectedFolder[]) => alone(protectedPath(), async () => setProtected(change(await protectedFolders())));

/** Saves a folder now, and from now on by itself. */
export async function protect(folder: string, name?: string, onProgress?: (line: string) => void, change?: Change): Promise<Outcome> {
  const path = resolve(home(folder));
  const r = await save(path, name, onProgress, change);
  if (r.isHeld) return r;
  await changeProtected((all) => [...all.filter((p) => p.folder !== path), { folder: path, name: name ?? defaultName(path) }]);
  return { ...r, text: `${r.text}\nFrom now on the Pail plugin for Claude Code and Codex saves what changes in it by itself: when a session starts, and before a command that could delete or change its files. Anywhere else, save it with: pailsafe save` };
}

export async function unprotect(folder: string) {
  const path = resolve(home(folder));
  if (!(await protectedFolders()).some((p) => p.folder === path)) return `${path} wasn't being saved by itself.`;
  await changeProtected((all) => all.filter((p) => p.folder !== path));
  return `${path} isn't saved by itself any more. What's in Pail stays there.`;
}
