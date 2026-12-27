// What the owner of a folder said about what goes into its copy. The rules are
// written as in a .gitignore, and kept with Pail's settings, not in the project.

import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Problem, rulesPath } from "./config";
import { kept } from "./keep";

/**
 * "rebuildable": a tool makes it again, so it's left out and may be deleted.
 * "leave-out": no copy wanted, and they're asked before a command deletes it.
 * "copy": copied, whatever Git or an earlier rule says.
 */
export type Said = "rebuildable" | "leave-out" | "copy";

export interface Rule {
  /** "*.log" and ".next/" are names at any depth. With a slash in front it's a path from the folder: "/apps/web/public/". */
  what: string;
  said: Said;
  /** The folder it's about, where that really is, or null for every folder on this computer. */
  within: string | null;
}

export interface Change {
  /** In the order it was said: of two rules about the same thing, the last one counts. */
  say?: { what: string; said: Said }[];
  /** Rules to drop, by what they're about. */
  forget?: string[];
  /** For every folder on this computer. */
  everywhere?: boolean;
}

const isCaseBlind = process.platform === "win32" || process.platform === "darwin";
export const flags = isCaseBlind ? "i" : "";
const slashed = (path: string) => path.split(sep).join("/");
const literal = (text: string) => text.replace(/[.+^${}()|[\]\\*?]/g, "\\$&");

/** Brackets that can't be a choice of characters, like those of "[2024-01-15] trip", are only that. */
const oneOf = (set: string) => {
  try {
    return new RegExp(set) && set;
  } catch {
    return null;
  }
};

/** A name with wildcards, as a pattern: * and ? stay within one name, ** goes through any number of them, [a-z] is one character. */
export function toPattern(glob: string) {
  return glob.replace(/\\(.)|\*\*\/|\*\*|\*|\?|\[(!|\^)?(\]?[^\]/]*)\]|[^\\*?[]+|[\\[]/g, (m, escaped?: string, not?: string, set?: string) => {
    if (escaped !== undefined) return literal(escaped);
    if (set) return oneOf(`[${not ? "^/" : ""}${set.replace(/[\\\]^[]/g, "\\$&")}]`) ?? literal(m);
    return m === "**/" ? "(?:.*/)?" : m === "**" ? ".*" : m === "*" ? "[^/]*" : m === "?" ? "[^/]" : literal(m);
  });
}

const compiled = new Map<string, RegExp>();
function pattern(text: string) {
  let made = compiled.get(text);
  if (!made) {
    try {
      made = new RegExp(`^${text}$`, flags);
    } catch {
      throw new Problem(`Pail can't make sense of a rule: ${text}`);
    }
    compiled.set(text, made);
  }
  return made;
}

/** Whether a rule is about something, given its path from the rule's own folder. */
export function isAbout(what: string, path: string, isFolder: boolean) {
  if (what.endsWith("/") && !isFolder) return false;
  const plain = what.replace(/\/$/, "");
  return pattern(plain.startsWith("/") ? toPattern(plain.slice(1)) : `(?:.*/)?${toPattern(plain)}`).test(path);
}

/** A path from a folder down, or null if it isn't in there. */
export function below(folder: string, path: string) {
  const from = slashed(relative(folder, path));
  return from === ".." || from.startsWith("../") || isAbsolute(from) || /^[a-z]:/i.test(from) ? null : from;
}

export async function allRules(): Promise<Rule[]> {
  const text = ((await kept(rulesPath())) ?? "").trim();
  if (!text) return [];
  try {
    return JSON.parse(text) as Rule[];
  } catch {
    throw new Problem(`${rulesPath()} is damaged, so Pail can't tell what to leave out. Remove that file, and say it again.`);
  }
}

const isWindows = process.platform === "win32";

/**
 * A rule as it's kept, from the ways people and AIs write them. `within` is where the
 * folder really is and `typed` how it was given. Refuses what could never match, or
 * would mean something else than it says.
 */
export function tidy(said: string, within: string | null, typed = within) {
  const refuse = (why: string) => new Problem(`"${said}" ${why}. Give a name such as .next/ or *.log, or a path from the folder such as apps/web/public/.`);
  let what = said.trim();
  if (isWindows) what = what.replace(/\\/g, "/");
  if (what.startsWith("!")) throw refuse('starts with a "!", which means nothing here: say it with copy');
  what = what.replace(/^~(?=\/|$)/, slashed(homedir()));
  // A full path, also as Git Bash writes it. Elsewhere "/dist/" could be one, and is only if it's in the folder: as in a .gitignore it's counted from there.
  const full = isWindows ? what.replace(/^\/([a-z])(?=\/)/i, "$1:") : what;
  const isSurelyFull = isWindows && /^([a-z]:|\/\/)/i.test(what);
  const from = within !== null && typed !== null && isAbsolute(full) && (!isWindows || /^([a-z]:|\/\/)/i.test(full)) ? (below(within, resolve(full)) ?? below(typed, resolve(full))) : null;
  if (from !== null || isSurelyFull) {
    if (within === null) throw refuse("is a full path, and this is for every folder");
    if (!from) throw refuse(from === "" ? "is the folder itself" : `isn't in ${within}`);
    // A real path means just that one, also with a [ or a * in its name.
    what = `/${from.replace(/[[*?\\]/g, "\\$&")}${what.endsWith("/") ? "/" : ""}`;
  }
  const names = what.split("/").filter((n) => n !== "" && n !== ".");
  if (names.length === 0) throw refuse("doesn't say what");
  if (names.includes("..")) throw refuse("goes out of the folder");
  const isPath = names.length > 1 || /^\.?\//.test(what);
  return `${isPath ? "/" : ""}${names.join("/")}${/\/\.?$/.test(what) ? "/" : ""}`;
}

const same = (a: string, b: string) => a.replace(/\/$/, "") === b.replace(/\/$/, "");
const about = (what: string, rules: Rule[], within: string | null) => rules.filter((r) => r.within === within && same(r.what, what));

/** The rules as they'd be with this said too, and what couldn't be dropped because there was no such rule. Keeps nothing. */
export async function withChange(rules: Rule[], folder: string, { say = [], forget = [], everywhere }: Change) {
  const within = everywhere ? null : await realpath(folder);
  const typed = everywhere ? null : resolve(folder);
  const said = say.map((s): Rule => ({ what: tidy(s.what, within, typed), said: s.said, within }));
  for (const r of said) {
    const other = about(r.what, said, within).find((o) => o.said !== r.said);
    if (other) throw new Problem(`"${r.what}" was said to be both ${other.said} and ${r.said}. Which is it?`);
  }
  const dropped = forget.map((f) => tidy(f, within, typed));
  const unknown = dropped.filter((d) => about(d, rules, within).length === 0);
  return { rules: [...rules.filter((r) => r.within !== within || ![...said.map((s) => s.what), ...dropped].some((d) => same(d, r.what))), ...said], said, unknown };
}

/** Where something is: as it's reached from the folder that's copied, and where it really is if a link led there. */
export interface Spot {
  path: string;
  real: string;
  isFolder: boolean;
}

const isRuleAbout = (r: Rule, root: string, { path, real, isFolder }: Spot) =>
  [path, ...(real === path ? [] : [real])].some((p) => {
    const from = below(r.within ?? root, p);
    return from !== null && from !== "" && isAbout(r.what, from, isFolder);
  });

/** What the rules say about something: the last one that's about it, and one for a folder before one for them all. */
export function ruling(rules: Rule[], root: string, spot: Spot): Rule | null {
  const last = (isFor: (r: Rule) => boolean) => rules.findLast((r) => isFor(r) && isRuleAbout(r, root, spot));
  return last((r) => r.within !== null) ?? last((r) => r.within === null) ?? null;
}

/** The rules that ask for a copy of something that could be in this folder, which itself isn't copied. `byName`: also rules that go by a name at any depth. */
export function wantedInside(rules: Rule[], root: string, { path, real }: Spot, byName: boolean) {
  const reaches = (r: Rule, folder: string) => {
    const from = below(r.within ?? root, folder);
    // The rule was made for something in this folder, or for the folder itself.
    if (!from) return r.within !== null && below(folder, r.within) !== null;
    if (!r.what.startsWith("/")) return byName;
    const [to, at] = [r.what.replace(/^\/|\/$/g, "").split("/"), from.split("/")];
    for (let i = 0; i < at.length; i++) {
      if (to[i] === "**") return true;
      if (to[i] === undefined || !pattern(toPattern(to[i]!)).test(at[i]!)) return false;
    }
    return to.length > at.length;
  };
  return rules.filter((r) => r.said === "copy" && (reaches(r, path) || (real !== path && reaches(r, real))));
}

const TAG = "Signature: 8a477f597d28d172789f06886806bc55";
/** Whether a tool marked a folder as one it can make again: https://bford.info/cachedir/ */
export async function isTagged(folder: string) {
  const at = join(folder, "CACHEDIR.TAG");
  // Not through a link, and not something that would hold this up, like a pipe.
  if (!(await lstat(at).catch(() => null))?.isFile()) return false;
  const file = await open(at).catch(() => null);
  try {
    const read = await file?.read(Buffer.alloc(TAG.length), 0, TAG.length, 0);
    return read?.buffer.toString("latin1") === TAG;
  } catch {
    return false;
  } finally {
    await file?.close();
  }
}
