// Whether a command could delete something there's no copy of, so its owner hears
// about it before it's gone. It reads the command the way its shell would and goes
// by what each program deletes: its own words, what a pipe or a loop hands it, or
// what a search finds. A program that isn't known here to delete anything doesn't
// count, and what a script does by itself can't be seen. When it's not clear what
// is deleted, it could be anything. When something else clearly is, it's not asked
// about: a check that asks for nothing gets switched off.

import { homedir } from "node:os";
import { ANY, asPattern, ELSEWHERE, fits, HISTORY, isVital, isWindows, lies, literally, plainPath, UNKNOWN, type Spot } from "./places";
import { atCommas, commandsIn, deletedIn } from "./code";
import { closing, read, type Command, type Shell, type Word } from "./shell";

export interface Uncopied {
  path: string;
  isFolder: boolean;
  /** Git doesn't track it, and only deletes it when it's told to. */
  isIgnored?: boolean;
}
interface Known {
  names: string[];
  name: string;
  isFolder: boolean;
  isIgnored: boolean;
}

/** "deep" takes folders with all that's in them, "shallow" files only, and "over" writes something else in the place of a file. */
type Mode = "deep" | "shallow" | "over";
/**
 * How something that's deleted touches something there's no copy of. It's a folder "above"
 * it or the thing "itself". Or it's what is "inside": what a search that started further up
 * gets to. Or all of it is "within": it doesn't touch anything else. Or it's "unknown".
 */
type Touch = "above" | "itself" | "inside" | "within" | "unknown";
type Target = (one: Known, mode: Mode) => Touch | null;
/** What a name stands for or a command prints: words, and what a search would find. */
interface Value {
  words: string[];
  found: Target[];
  /** The same as one text, if it can be a command itself. */
  text?: string;
  /** Of a table in PowerShell: what its values go by. */
  keys?: string[];
}
const NOTHING: Value = { words: [], found: [] };
const NO_TELLING: Value = { words: [UNKNOWN], found: [] };
const words = (...all: string[]): Value => ({ words: all, found: [] });
const both = (a: Value, b: Value): Value => ({ words: [...a.words, ...b.words], found: [...a.found, ...b.found] });

interface Here {
  shell: Shell;
  /** Where it is. More than one if a loop goes to each. */
  at: Spot[];
  before: Spot[][];
  names: Map<string, Value>;
  functions: Map<string, string>;
  /** In a container: which folders of it are really here. */
  mounts: { to: string[]; from: Spot[] }[] | null;
  /** How many ifs and cases deep, where a name that's set may or may not be. */
  branches: number;
  depth: number;
}
const apart = (here: Here, more: Partial<Here> = {}): Here => ({ ...here, before: [...here.before], names: new Map(here.names), functions: new Map(here.functions), depth: here.depth + 1, ...more });

/** One word of a command. `value` is what it comes to once everything's filled in. */
interface Arg {
  text: string;
  isMore: boolean;
  value: Value;
  word: Word | null;
}
const given = (value: Value, text = ""): Arg => ({ text, isMore: false, value, word: null });
const isOption = (a: Arg) => /^-./.test(a.text);

/** Somewhere, and nobody can tell where. */
const ADRIFT: Spot[] = [{ names: [], isAdrift: true }];
const DEEPEST = 20;
const MOST_STEPS = 50_000;
const MOST_WORDS = 300;
/** No path is longer. */
const LONGEST_WORD = 5_000;
/** From the environment only what everybody means by it: a loop's own $path isn't the PATH. */
const ENVIRONMENT = new Set(["HOME", "USERPROFILE", "TEMP", "TMP", "TMPDIR", "LOCALAPPDATA", "APPDATA"]);
/** What {} stands for, in a command that's inside a word. */
const FOUND = "__found";

const list = (text: string) => new Set(text.split(" "));
/** Words of the shell itself that a command can come after. */
const KEYWORDS = list("if then else elif do while until { } ! time done fi esac");
const DELETES = list("rm unlink shred truncate trash trash-put rimraf del-cli del erase rd rmdir ri remove-item clear-content clc");
const MOVES = list("mv move move-item mi");
const SHELLS = list("bash sh zsh dash ksh");
const POWERSHELLS = list("powershell pwsh");
const CODE = /^(python[\d.]*|py|pypy\d?|node|bun|deno|tsx|ts-node|ruby|perl|php)$/;
/** These run another program, or could, from one of their words on. */
const isKnown = (name: string) => DELETES.has(name) || MOVES.has(name) || SHELLS.has(name) || POWERSHELLS.has(name) || CODE.test(name) || ["cmd", "xargs", "find", "fd", "rsync", "robocopy", "git"].includes(name);
/** These only talk about the words they're given, or work somewhere else. What looks like another program in there isn't one. */
const APART = list(
  "echo printf cat type head tail less more grep egrep fgrep rg ag ls dir tree which where whoami man alias test [ [[ case cp touch mkdir chmod chown ln tee tar zip unzip curl wget sed awk jq yq sort uniq wc diff function " +
    "npm pnpm yarn docker docker-compose podman kubectl helm ssh scp gh glab aws gcloud az fly flyctl heroku vercel supabase wrangler redis-cli psql mysql sqlite3 mongosh brew apt apt-get dnf yum pacman winget choco scoop pip pip3 cargo go gem composer conda terraform make write-output write-host get-content select-string new-item copy-item",
);
const programOf = (text: string) => text.replace(/\\/g, "/").split("/").pop()!.replace(/\.(exe|cmd|ps1)$/i, "").toLowerCase();

/** Words with {a,b} in them, one for each. The braces that count are marked while the word is put together. */
const [OPEN, COMMA, CLOSE] = ["\uE005", "\uE006", "\uE007"];
function braced(text: string): string[] {
  const done: string[] = [];
  const waiting = [text];
  for (let t = waiting.pop(); t !== undefined; t = waiting.pop()) {
    const end = t.indexOf(CLOSE);
    const start = end < 0 ? -1 : t.lastIndexOf(OPEN, end);
    if (start < 0) done.push(t.replaceAll(OPEN, "{").replaceAll(COMMA, ",").replaceAll(CLOSE, "}"));
    else {
      const inside = t.slice(start + 1, end);
      const each = inside.includes(COMMA) ? inside.split(COMMA) : [inside.includes("..") ? UNKNOWN : `{${inside}}`];
      if (done.length + waiting.length + each.length > MOST_WORDS) return [UNKNOWN];
      for (const e of each) waiting.push(t.slice(0, start) + e + t.slice(end + 1));
    }
  }
  return done;
}

const DELETING_METHOD = /(::|\.)delete$/i;


/** Which of these a command could delete. Throws if that can't be told because it goes on for ever. */
export function threatened<T extends Uncopied>(command: string, cwd: string, uncopied: T[], shell: Shell = "bash"): T[] {
  if (uncopied.length === 0) return [];
  const split = (path: string) => plainPath(path).split("/").filter(Boolean);
  const known = uncopied.map((of) => ({ of, names: split(of.path), name: split(of.path).at(-1)!, isFolder: of.isFolder, isIgnored: of.isIgnored ?? true }));
  const hit = new Set<T>();
  const lose = (targets: Target[], mode: Mode) => {
    for (const k of known) if (!hit.has(k.of) && targets.some((t) => t(k, mode))) hit.add(k.of);
  };
  /** What was written to files on the way here, by where they are: a script to run next, or a list of what to delete. */
  const written = new Map<string, Value>();
  const atEnd: string[] = [];
  let steps = 0;

  // ── Paths ───────────────────────────────────────────────────────────────

  const textOf = ({ names, isAdrift }: Spot) => (isAdrift ? [UNKNOWN, ...names].join("/") : `${isWindows ? "" : "/"}${names.join("/")}` || "/");
  const home = split(homedir()).map(literally);
  const spotsOf = (text: string, here: Here): Spot[] => {
    let path = plainPath(text);
    if (isWindows && here.shell === "bash" && !here.mounts) path = path.replace(/^(?:\/mnt)?\/([a-z])(?=\/|$)/i, "$1:");
    // In the others that's the top of the drive.
    else if (isWindows && /^\/(?!\/)/.test(path) && !path.startsWith(ELSEWHERE) && !here.mounts && here.at[0] && !here.at[0].isAdrift) path = `${here.at[0].names[0] ?? ""}${path}`;
    const [first = "", ...rest] = path.split("/");
    const from = (start: string[]) => {
      const names = [...start];
      for (const n of first === UNKNOWN ? rest : [first, ...rest]) {
        if (n === "..") names.pop();
        else if (n && n !== ".") names.push(n);
      }
      return names;
    };
    if (path.startsWith("/") || (isWindows && /^[a-z]:$/i.test(first))) {
      const names = from([]);
      if (!here.mounts) return [{ names, isAdrift: false }];
      const mount = here.mounts.find((m) => m.to.every((n, i) => n === names[i]));
      return mount ? mount.from.map((s) => ({ names: [...s.names, ...names.slice(mount.to.length)], isAdrift: s.isAdrift })) : spotsOf(ELSEWHERE, { ...here, mounts: null });
    }
    if (first.startsWith(UNKNOWN)) return [{ names: from([]), isAdrift: true }];
    return here.at.map((s) => ({ names: from(s.names), isAdrift: s.isAdrift }));
  };
  /** Bash's * passes over names that start with a dot. */
  const signs = (here: Here) => here.shell !== "bash" || here.names.has("dotglob");

  /** Everything at a path that a command was given. */
  const at = (text: string, here: Here): Target => {
    const spots = spotsOf(text, here);
    const hasDots = signs(here);
    const isHere = /^\.?\/?$/.test(text);
    // What ends in a slash is a folder: */
    const isFolders = /[\\/]$/.test(text);
    return ({ names, isFolder }, mode) => {
      for (const spot of spots) {
        const how = lies(spot, names, hasDots);
        if (how === "unknown" && (mode === "deep" || (mode === "shallow" && !isFolder))) return "unknown";
        if (how === "above" && mode === "deep") return "above";
        if (how === "same" && (isFolder ? mode === "deep" : !isHere && !isFolders)) return "itself";
        if (how === "within" && isFolder && mode !== "over") return "within";
      }
      return null;
    };
  };
  /** Every file below a path, one by one. */
  const below = (text: string, here: Here): Target => {
    const spots = spotsOf(text, here);
    return ({ names, isFolder }, mode) => {
      if (mode === "over") return null;
      for (const spot of spots) {
        const how = lies(spot, names, signs(here));
        if (how === "unknown") return how;
        if (how === "within" || (how === "same" && isFolder)) return "within";
        if (how) return isFolder ? "inside" : "itself";
      }
      return null;
    };
  };
  const targets = (value: Value, here: Here): Target[] => [...value.words.map((w) => at(w, here)), ...value.found];
  const allOf = (args: Arg[]): Value => ({ words: args.flatMap((a) => a.value.words), found: args.flatMap((a) => a.value.found) });
  /** What's left of it. `isKept` decides about everything there's no copy of. */
  const which = (value: Value, here: Here, isKept: (one: Known, touch: Touch) => boolean): Value => ({
    words: [],
    found: targets(value, here).map((t): Target => (one, mode) => {
      const touch = t(one, mode);
      return touch && isKept(one, touch) ? touch : null;
    }),
  });
  /** The same for something that goes by names: whatever is picked from a list of what's in there, it's something in there. */
  const picked = (value: Value, here: Here, isKept: (one: Known, touch: Touch) => boolean) => which(value, here, (one, touch) => touch === "within" || isKept(one, touch));

  /** The folder of the repository somebody is in, going by the history that there's no copy of. */
  const repository = ({ at }: Here): Spot[] =>
    at.map((spot) => {
      if (spot.isAdrift) return spot;
      const isAround = (names: string[]) => names.length <= spot.names.length && names.every((n, i) => fits(literally(n), asPattern(spot.names[i]!)));
      const [nearest] = known.filter((k) => HISTORY.test(k.name) && isAround(k.names.slice(0, -1))).sort((a, b) => b.names.length - a.names.length);
      return nearest ? { names: nearest.names.slice(0, -1).map(literally), isAdrift: false } : spot;
    });

  // ── Filling in ──────────────────────────────────────────────────────────

  const keyOf = (name: string, here: Here) => (here.shell === "bash" ? name : name.toLowerCase().replace(/^(env|global|script|local):/, ""));
  /** Keeps what a name stands for. Where that's only so in some cases, it's what it was as well. */
  const setName = (key: string, value: Value, here: Here, isAdded = false) => {
    const old = here.names.get(key);
    const now = old && (isAdded || here.branches > 0) ? both(old, value) : value;
    const isTooMuch = now.words.length > MOST_WORDS || now.words.some((w) => w.length > LONGEST_WORD);
    here.names.set(key, isTooMuch ? { words: [UNKNOWN], found: now.found.slice(0, MOST_WORDS) } : now);
  };

  /** What a name stands for, and what's done to it in ${name...}. */
  const valueOf = (name: string, change: string, here: Here): Value => {
    const key = keyOf(name, here);
    let value = here.names.get(key);
    if (!value) {
      const upper = here.shell === "bash" ? key : key.toUpperCase();
      if (upper === (here.shell === "cmd" ? "CD" : "PWD")) value = words(...here.at.map(textOf));
      else if (here.shell !== "bash" && ["null", "true", "false"].includes(key)) value = NOTHING;
      else if (ENVIRONMENT.has(upper)) value = here.mounts ? words(ELSEWHERE) : words(literally(process.env[upper] ?? (upper === "HOME" || upper === "USERPROFILE" ? homedir() : ELSEWHERE)));
    }
    const otherwise = /^:?[-=]([^]*)$/.exec(change)?.[1];
    if (otherwise !== undefined && (!value || value.words.length === 0)) return words(otherwise.replace(/^(["'])([^]*)\1$/, "$2"));
    if (!value) return NO_TELLING;
    return !change || otherwise !== undefined || /^(:?\?|\[[^\]]*\]$|%\/$)/.test(change) ? value : NO_TELLING;
  };

  const expand = (word: Word, here: Here): Value => {
    const isBash = here.shell === "bash";
    const piece = (p: Word["parts"][number]): Value => {
      if ("text" in p) {
        if (!isBash) return words(p.text);
        return words(p.isQuoted ? literally(p.text) : p.text.replace(/[{},]/g, (c) => (c === "{" ? OPEN : c === "}" ? CLOSE : COMMA)));
      }
      if ("name" in p) return valueOf(p.name, p.change, here);
      return "run" in p ? run(p.run, apart(here)) : NOTHING;
    };
    const isLoose = !word.parts.some((p) => "text" in p && p.isQuoted);
    // $_.FullName and (Get-Item x).Path are about the same thing as what's in front of the dot.
    const parts = here.shell !== "powershell" ? word.parts : word.parts.map((p, i) => (i > 0 && "text" in p && !p.isQuoted && !("text" in word.parts[i - 1]!) ? { ...p, text: p.text.replace(/^(\.\w+)+/, "") } : p));
    if (here.shell === "powershell") {
      const [first, second, ...others] = word.parts;
      // @{ a = "x"; b = "y" }
      if (first && "text" in first && first.text === "@" && second && "block" in second) return tableOf(second.block, here);
      if (first && "name" in first && second && "text" in second && !second.isQuoted) {
        const value = valueOf(first.name, first.change, here);
        if (/^\.keys$/i.test(second.text)) return words(...(value.keys ?? [UNKNOWN]));
        // $all[1], and $all[$i], which can be any of them.
        const last = others.at(-1) ?? second;
        const index = /^\[(\d+)\]$/.exec(second.text)?.[1];
        if (second.text.startsWith("[") && "text" in last && last.text.endsWith("]")) return index && value.words[Number(index)] !== undefined && value.found.length === 0 ? words(value.words[Number(index)]!) : value;
      }
    }
    // What a method gives back: [IO.Path]::Combine($PWD, "x") is a path, and of most there's no telling.
    const isMethod = (p: Word["parts"][number] | undefined) => p && "text" in p && !p.isQuoted && /(::|\.)\w+$/.test(p.text);
    const call = here.shell !== "powershell" ? -1 : word.parts.findIndex((p, i) => "run" in p && isMethod(word.parts[i - 1]));
    if (call > 0) {
      const inside = piece(word.parts[call]!);
      const method = /\w+$/.exec((word.parts[call - 1] as { text: string }).text)![0];
      if (/^combine$/i.test(method)) return words(inside.words.reduce((a, b) => `${a}/${b}`, "").slice(1));
      if (/^(getfullpath|getdirectories|getfiles|enumerate\w*)$/i.test(method)) return /^getfullpath$/i.test(method) ? inside : { words: [], found: inside.words.map((w) => at(`${w}/${ANY}`, here)) };
      return /temp/i.test(method) ? words(ELSEWHERE) : NO_TELLING;
    }
    const pieces = parts.filter((p) => !("text" in p) || p.text || parts.length === 1);
    let all: string[] = [""];
    let found: Target[] = [];
    let text: string | undefined;
    if (pieces.length === 1 && !("text" in pieces[0]!)) ({ words: all, found, text } = piece(pieces[0]!));
    else {
      for (const p of pieces) {
        const v = piece(p);
        const each = [...v.words, ...(v.found.length ? [UNKNOWN] : [])];
        all = all.flatMap((a) => (each.length ? each : [""]).map((e) => a + e));
        if (all.length > MOST_WORDS || (pieces.length > 1 && all.some((a) => a.length > LONGEST_WORD))) all = [UNKNOWN];
      }
    }
    // Without quotes around it, Bash takes what's filled in apart at its spaces.
    if (isBash && isLoose && word.parts.some((p) => !("text" in p))) all = all.flatMap((w) => w.split(/\s+/).filter(Boolean));
    if (isBash) all = all.flatMap(braced);
    return { words: all.map((w) => (/^~(?=$|[\\/])/.test(w) ? (here.mounts ? ELSEWHERE : `${isWindows ? "" : "/"}${home.join("/")}${w.slice(1)}`) : w)), found, text };
  };

  const tableOf = (source: string, here: Here): Value => {
    const all = [...source.matchAll(/(?:^|[;\n])\s*(["']?)([^"'=;\n]+?)\1\s*=\s*([^;\n]+)/g)];
    return { ...all.map((m) => run(m[3]!, apart(here))).reduce(both, NOTHING), keys: all.map((m) => m[2]!) };
  };

  // ── Searches and filters ────────────────────────────────────────────────

  /** A search for files: which it goes through, and which of those it's after. */
  const searched = (args: Arg[], here: Here): Target => {
    interface Name {
      /** One of these. */
      globs: string[];
      isBlind: boolean;
    }
    const isLike = (n: Name, text: string) => n.globs.some((g) => fits(g, text, n));
    interface Way {
      names: Name[];
      paths: Name[];
    }
    const start = args.findIndex((a) => /^(-.|[(!]$)/.test(a.text));
    const roots = allOf(start < 0 ? args : args.slice(0, start));
    const from = (roots.words.length + roots.found.length === 0 ? words(".") : roots).words.flatMap((text) => spotsOf(text, here).map((spot) => ({ text: asPattern(plainPath(text)), spot })));
    const ways: Way[] = [{ names: [], paths: [] }];
    const not: Way = { names: [], paths: [] };
    const passed: Way = { names: [], paths: [] };
    const groups: { from: number; isNot: boolean }[] = [];
    let [isNot, last, kind, most, least] = [false, 0, "", Infinity, 0];
    const rest = start < 0 ? [] : args.slice(start);
    for (let i = 0; i < rest.length; i++) {
      const word = rest[i]!.text;
      if (word === "(") {
        groups.push({ from: ways.length - 1, isNot });
        isNot = false;
        continue;
      }
      if (word === "!" || word === "-not") {
        isNot = true;
        continue;
      }
      if (word === ")") last = groups.pop()?.from ?? 0;
      else if (/^-(o|or)$/.test(word)) ways.push({ names: [], paths: [] });
      else if (/^-i?(name|path|wholename|regex)$/.test(word)) {
        const glob = asPattern(allOf(rest.slice(++i, i + 1)).words[0] ?? "");
        const isBlind = word.startsWith("-i");
        const to = isNot || groups.some((g) => g.isNot) ? not : ways.at(-1)!;
        if (/^-i?name$/.test(word)) to.names.push({ globs: [glob], isBlind });
        else if (/regex/.test(word)) {
          // [a-z]+ can be anything here, unless that would spare too much.
          const globs = globsOf(to === not ? glob : glob.replace(/\[\^?\]?[^\]]*\][+*?]?|\.\+/g, ".*"));
          to.paths.push({ globs: globs ?? (to === not ? [] : [UNKNOWN]), isBlind });
        } else to.paths.push({ globs: [glob], isBlind });
        last = ways.length - 1;
      } else if (word === "-prune" && /^-(o|or)$/.test(rest.slice(i + 1).find((a) => a.text !== ")")?.text ?? "")) {
        // Passed over. Without an -o after it, it's what was looked for, and only what's in there isn't gone through.
        for (const w of ways.splice(last)) {
          for (const n of w.names) passed.names.push(n);
          for (const p of w.paths) passed.paths.push(p);
        }
      } else if (word === "-type") kind = rest[++i]?.text ?? "";
      else if (word === "-maxdepth") most = Number(rest[++i]?.text);
      else if (word === "-mindepth") least = Number(rest[++i]?.text);
      else if (/^-(exec|execdir|ok|okdir)$/.test(word)) while (i + 1 < rest.length && !/^[;+]$/.test(rest[i + 1]!.text)) i++;
      isNot = false;
    }
    // What's found is said with the path it was looked for in: ./src/a.ts
    const isAny = (way: Way, name: string, path: string) => way.names.some((n) => isLike(n, name)) || way.paths.some((p) => isLike(p, path));
    const isAll = (way: Way, name: string, path: string) => way.names.every((n) => isLike(n, name)) && way.paths.every((p) => isLike(p, path));
    const isNarrowed = ways.every((w) => w.names.length > 0);
    return (one, mode) => {
      if (mode === "over") return null;
      for (const { text, spot } of from) {
        const how = lies(spot, one.names, signs(here));
        if (!how) continue;
        // It looks in something there's no copy of, so whatever it's after counts.
        if (how === "within" || (how === "same" && one.isFolder)) {
          if (HISTORY.test(one.name) && isNarrowed && !ways.some((w) => w.names.some((n) => n.globs.some((g) => isVital([g]))))) continue;
          return "within";
        }
        const depth = how === "unknown" ? 0 : spot.isAdrift ? one.names.length - 1 : spot.names.length;
        const under = one.names.slice(depth);
        let path = text.replace(/\/$/, "");
        const isDot = /(^|\/)\.\.?$/.test(path);
        for (let d = 0; d <= under.length + 1; d++) {
          if (d > most) break;
          const isInside = d > under.length;
          if (isInside && !one.isFolder) break;
          const name = d === 0 ? (isDot ? "." : (one.names[depth - 1] ?? "")) : isInside ? "x" : under[d - 1]!;
          if (d > 0) path += `/${name}`;
          if (!isInside && d > 0 && isAny(passed, name, path)) break;
          // Nothing deletes the folder it's in by a dot.
          if (d < least || (d === 0 && isDot)) continue;
          if (isInside ? not.paths.some((p) => isLike(p, path)) : isAny(not, name, path)) continue;
          const isFile = d === under.length ? !one.isFolder : isInside;
          if (kind === "f" && !isFile) continue;
          if (kind === "d" && isFile && !(isInside && mode === "deep")) continue;
          // Something that's looked for by its name in there isn't what makes it worth asking about, unless it's looked for in there.
          if (!ways.some((w) => (isInside && w.names.length > 0 ? w.paths.length > 0 && w.paths.every((p) => isLike(p, path)) : isAll(w, name, path)))) continue;
          if (mode === "deep" || isFile) return isInside ? "inside" : d === under.length ? "itself" : "above";
        }
      }
      return null;
    };
  };

  /** A regular expression as names with wildcards, as far as it only says .* and (a|b) and the like. */
  const globsOf = (pattern: string): string[] | undefined => {
    let all = [pattern];
    for (let group; (group = /\\?\((?!\?)([^()\\]*(?:\\[^()][^()\\]*)*)\\?\)(?![?*+{])/.exec(all[0]!)); ) {
      const [whole, inside] = [group[0], group[1]!];
      all = all.flatMap((a) => inside.split(/\\?\|/).map((choice) => a.replace(whole, () => choice)));
      if (all.length > 100) return undefined;
    }
    if (!all.every((a) => /^\^?([\w./ -]|\.\*|\\[^])*\$?$/.test(a))) return undefined;
    return all.map((a) => a.replace(/^\^|\$$/g, "").replace(/\.\*|\\([^])|\./g, (m, c?: string) => c ?? (m === ".*" ? "*" : "?")));
  };

  /** The choices of a simple pattern, like \\.git$|^src/. Undefined if it isn't one. */
  const choicesOf = (pattern: string): string[] | undefined => {
    const plain = pattern.replace(/\[(\\\\?\/|\/\\\\?)\]/g, "/").replace(/\.\*$|^\.\*/g, "");
    const group = /^(\^?(?:\.\/)?)\\?\(([^()]*)\\?\)(\/?\$?)$/.exec(plain);
    if (group) return choicesOf(group[2]!.replace(/\\$/, ""))?.map((c) => `${group[1]}${c}${group[3]}`);
    return /^(\\.|[\w\s.^$|/~@,:=-])*$/.test(plain) ? plain.split(/\\?\|/).filter(Boolean) : undefined;
  };
  /** Its names from here on down, and what a list would say about it. */
  const underHere = (one: Known, here: Here) => one.names.slice(here.at[0]?.isAdrift ? 0 : (here.at[0]?.names.length ?? 0));
  const linesOf = (one: Known, here: Here) => {
    const under = underHere(one, here);
    return [...under, under.join("/"), `./${under.join("/")}`, `/${one.names.join("/")}`, one.names.join("/")].flatMap((l) => [l, `${l}/`]);
  };
  const says = (choices: string[], lines: string[]) =>
    choices.some((c) => {
      const plain = c.replace(/^\^/, "").replace(/\$$/, "").replace(/\\(.)/g, "$1").replace(/\\/g, "/").toLowerCase();
      return lines.some((line) => {
        const l = line.toLowerCase();
        return c.startsWith("^") ? (c.endsWith("$") ? l === plain : l.startsWith(plain)) : c.endsWith("$") ? l.endsWith(plain) : l.includes(plain);
      });
    });

  /** What { $_.Name -ne ".git" } and the like leave of a list. */
  const filtered = (source: string, value: Value, here: Here): Value => {
    const tests: ((one: Known, touch: Touch) => boolean)[] = [];
    const LIST = `(?:'[^'\\n]*'|"[^"\\n]*"|[\\w.*]+)`;
    for (const m of source.matchAll(new RegExp(`(!|-not)?\\s*\\(?\\s*(?:\\$(?:_|PSItem)(?:\\.(\\w+))?|(?<![\\w.$-])([a-z]\\w+))\\s+-[ci]?(ne|notlike|notin|notmatch|eq|like|in|match)\\s+@?\\(?\\s*(${LIST}(?:\\s*,\\s*${LIST})*)`, "gi"))) {
      const prop = (m[2] ?? m[3] ?? "name").toLowerCase();
      const said = m[5]!.split(/\s*,\s*/).map((w) => w.replace(/^["']|["']$/g, ""));
      const isNot = /^n/i.test(m[4]!) !== Boolean(m[1]);
      const isMatch = /match/i.test(m[4]!);
      const choices = isMatch ? choicesOf(said.join(",")) : said;
      if (!choices) continue;
      if (["name", "basename", "pschildname", "extension"].includes(prop)) {
        const own = (name: string) => (prop === "extension" ? (/\.[^.]*$/.exec(name)?.[0] ?? "") : name);
        // What's in there has other names.
        tests.push((one, touch) => (touch === "inside" && isNot ? true : (isMatch ? says(choices, underHere(one, here).map(own)) : underHere(one, here).some((n) => choices.some((c) => fits(c, own(n), { isBlind: true })))) !== isNot));
      } else if (["fullname", "path", "directoryname", "directory"].includes(prop)) {
        const lines = (one: Known) => linesOf(one, here).concat(`${isWindows ? "" : "/"}${one.names.join("/")}/x`);
        tests.push((one) => (isMatch ? says(choices, lines(one)) : lines(one).some((l) => choices.some((c) => fits(c.replace(/\\/g, "/"), l, { isBlind: true })))) !== isNot);
      }
    }
    if (tests.length === 0) return value;
    const isEither = /\s-or\s/i.test(source);
    return picked(value, here, (one, touch) => (isEither ? tests.some((t) => t(one, touch)) : tests.every((t) => t(one, touch))));
  };

  // ── Code ────────────────────────────────────────────────────────────────

  /** What a program written on the spot deletes. */
  const inCode = (code: string, more: Arg[], here: Here) => {
    const own = apart(here, { shell: "bash" });
    for (const c of commandsIn(code, (program) => isKnown(programOf(program)))) run(c, own);
    const deleted = deletedIn(code);
    if (!deleted) return;
    const touching = (path: string): Target => {
      const target = at(path.replace(/\[/g, (c) => literally(c)), own);
      return (one) => {
        const touch = target(one, "deep");
        return (touch === "above" && !deleted.isAll) || touch === "unknown" ? null : touch;
      };
    };
    lose(deleted.paths.map(touching), "deep");
    if (!deleted.isSure) lose(targets(allOf(more.filter((a) => a.value.words.every((w) => !w.includes(UNKNOWN)))), here), deleted.isAll ? "deep" : "shallow");
  };

  // ── Going through it ────────────────────────────────────────────────────

  const assign = (text: string, word: Word, here: Here) => {
    const m = /^(\w+)(\[[^\]]*\])?(\+?)=/.exec(text);
    const first = word.parts[0];
    if (!m || !first || !("text" in first) || first.isQuoted || !first.text.startsWith(m[0])) return false;
    const rest = { ...word, parts: [{ ...first, text: first.text.slice(m[0].length) }, ...word.parts.slice(1)] };
    const inside = rest.parts[1];
    const isArray = word.text.startsWith(`${m[0]}(`) && first.text === m[0];
    const value = isArray && inside && "run" in inside ? wordsIn(inside.run, here) : expand({ ...rest, parts: [...rest.parts, { text: "", isQuoted: true }] }, here);
    const old = here.names.get(m[1]!);
    // a+=b can be one longer word as well as one more.
    if (m[3] && old?.words.length === 1 && value.words.length === 1) setName(m[1]!, both(value, words(old.words[0]! + value.words[0]!)), here, true);
    else setName(m[1]!, value, here, Boolean(m[2] || m[3]));
    return true;
  };
  /** The words between the brackets of an array. */
  const wordsIn = (source: string, here: Here) => allOf(
      read(source, here.shell).flat().flatMap((c) =>
        c.words.map((w) => {
          // Of ([a]=x [b]=y) it's the x and the y.
          const value = expand(w, here);
          return given({ ...value, words: value.words.map((v) => v.replace(/^\[[^\]]*\]=/, "")) });
        }),
      ),
    );

  /** What a command reads: < <(...), or < with a file that was written on the way here. */
  const contentOf = (command: Command, here: Here): Value | null => (command.from !== undefined ? run(command.from, apart(here)) : command.file ? (writtenTo(expand(command.file, here), here) ?? null) : null);

  /** What a loop that ends further on is given to read: while read x; do ...; done < <(...) */
  const readBy = (pipelines: Command[][], from: number, here: Here): Value | null => {
    let depth = 0;
    for (const pipeline of pipelines.slice(from)) {
      for (const c of pipeline) {
        const first = c.words.findIndex((w) => !/^(do|then|else|\{|!)$/.test(w.text));
        const text = c.words[first]?.text ?? "";
        if (/^(for|while|until|select)$/.test(text)) depth++;
        else if (text === "done" && --depth === 0) return c.from !== undefined || c.file ? contentOf(c, here) : c.given !== undefined ? words(...c.given.split(/\s+/).filter(Boolean).slice(0, MOST_WORDS)) : null;
      }
    }
    return null;
  };

  /** Goes through a command, and says what its last part prints. */
  const run = (source: string, here: Here, fed: Value | null = null): Value => {
    if (here.depth > DEEPEST) throw new RangeError("This goes on for ever");
    let out = NOTHING;
    const pipelines = read(source, here.shell);
    for (const [n, pipeline] of pipelines.entries()) {
      // $x = ... in PowerShell keeps what the rest prints.
      const first = pipeline[0]!.words[0]?.parts;
      const kept = here.shell === "powershell" && first && "name" in first[0]! ? first[0]! : null;
      const sign = first?.[1] ?? pipeline[0]!.words[1]?.parts[0];
      const isKept = kept && sign && "text" in sign && !sign.isQuoted && /^\+?=/.test(sign.text);
      const isAdded = isKept && sign.text.startsWith("+");
      if (isKept) {
        const own = { ...(sign as { text: string; isQuoted: boolean }), text: sign.text.replace(/^\+?=/, "") };
        const [lead, ...others] = pipeline[0]!.words;
        const rest: Word[] = first![1] ? [{ ...lead!, parts: [own, ...first!.slice(2)] }, ...others] : [{ ...others[0]!, parts: [own, ...others[0]!.parts.slice(1)] }, ...others.slice(1)];
        pipeline[0] = { ...pipeline[0]!, words: rest.map((w) => ({ ...w, parts: w.parts.filter((p) => !("text" in p) || p.text || p.isQuoted) })).filter((w) => w.parts.length > 0) };
      }
      const isLoop = here.shell === "bash" && /^(while|until)$/.test(pipeline.at(-1)!.words[0]?.text ?? "");
      let passed = fed ?? (isLoop && pipeline.length === 1 ? readBy(pipelines, n, here) : null);
      for (const [i, command] of pipeline.entries()) {
        // Each part of a pipeline is a shell of its own, so going somewhere in one is over when it is.
        const own = here.shell === "bash" && pipeline.length > 1 && !isLoop ? apart(here, { depth: here.depth }) : here;
        const from = contentOf(command, own) ?? (i > 0 || passed ? passed : null);
        passed = step(argsOf(command, own), command, own, from);
        if (command.to) write(expand(command.to, own), passed, own);
      }
      if (isKept) setName(keyOf(kept.name, here), passed ?? NOTHING, here, isAdded || undefined);
      out = passed ?? NOTHING;
    }
    return out;
  };
  const argsOf = (command: Command, here: Here): Arg[] => {
    const isGroup = here.shell !== "powershell" && command.words[0]?.parts.length === 1 && "run" in command.words[0].parts[0]! && command.words[0].text.startsWith("(");
    const isAssigned = (word: Word) => word.parts.some((p) => "text" in p && !p.isQuoted && /^\w+(\[[^\]]*\])?\+?=/.test(p.text));
    // Those in front of a command, and all of them after an export.
    const from = /^(export|local|declare|readonly|typeset)$/.test(command.words[0]?.text ?? "") ? Infinity : command.words.findIndex((w) => !isAssigned(w) && !KEYWORDS.has(w.text));
    return command.words.map((word, i) => ({ text: word.text, isMore: word.isMore, word, value: (isGroup && i === 0) || (here.shell === "bash" && (from < 0 || i < from) && isAssigned(word)) ? NOTHING : expand(word, here) }));
  };

  /** What a PowerShell function is given, by name, and what it does with it: [CmdletBinding()] param([string[]]$Names, $To = "dist") ... */
  const takenBy = (body: string) => {
    const start = /^\s*(?:\[\w+\([^()]*\)\]\s*)*param\s*\(/i.exec(body);
    if (!start) return { takes: [], does: body };
    const end = closing(body, start[0].length, ")", "powershell");
    const takes = atCommas(body.slice(start[0].length, end)).flatMap((text) => {
      const m = /\$(\w+)\s*(?:=\s*([^]*))?$/.exec(text.trimEnd());
      return m ? [{ name: m[1]!.toLowerCase(), isSwitch: /\[switch\]/i.test(text), isPiped: /ValueFromPipeline/i.test(text), otherwise: m[2] }] : [];
    });
    return { takes, does: body.slice(end + 1) };
  };

  /** A function that's called, with what it's given. */
  const call = (body: string, args: Arg[], here: Here, fed: Value | null): Value => {
    const own = { ...here, depth: here.depth + 1 };
    const theirs = new Map<string, Value | undefined>();
    const put = (key: string, value: Value) => {
      theirs.set(key, here.names.get(key));
      here.names.set(key, value);
    };
    if (here.shell === "powershell") {
      const { takes, does } = takenBy(body);
      const { what, named } = namedIn(args, takes);
      // a, b is one thing that it's given.
      const each: Arg[][] = [];
      for (const a of what) if (a.isMore && each.length > 0) each.at(-1)!.push(a);
      else each.push([a]);
      for (const { name, isSwitch, isPiped, otherwise } of takes) {
        const own = isSwitch ? undefined : (named.get(name) ?? each.shift());
        put(name, own ? allOf(own) : isPiped && fed ? fed : otherwise ? run(otherwise, apart(here)) : NOTHING);
      }
      put("args", allOf(args));
      body = does;
    } else {
      for (let i = 1; i < 10; i++) put(String(i), args[i - 1]?.value ?? NOTHING);
      for (const all of ["@", "*"]) put(all, allOf(args));
    }
    const out = run(body, own, fed);
    here.at = own.at;
    for (const [key, value] of theirs) if (value) here.names.set(key, value);
    else here.names.delete(key);
    return out;
  };

  /** One command: what it deletes, and what it prints. */
  const step = (args: Arg[], command: Pick<Command, "given" | "body">, here: Here, fed: Value | null): Value => {
    if (++steps > MOST_STEPS) throw new RangeError("This goes on for ever");
    const isPower = here.shell === "powershell";
    if (here.shell === "bash") {
      while (args[0] && KEYWORDS.has(args[0].text)) {
        here.branches += args[0].text === "if" ? 1 : /^(fi|esac)$/.test(args[0].text) ? -1 : 0;
        args = args.slice(1);
      }
      const only = args[0]?.word?.parts;
      if (only?.length === 1 && "run" in only[0]! && args[0]!.text.startsWith("(")) return run(only[0].run, apart(here), fed);
      while (args[0]?.word && assign(args[0].text, args[0].word, here)) args = args.slice(1);
      // A command that's in a name: $CMD
      const lead = args[0]?.word?.parts.filter((p) => !("text" in p) || p.text);
      if (lead?.length === 1 && "name" in lead[0]! && args[0]!.value.words.length > 0 && !args[0]!.value.words.includes(UNKNOWN)) args = [...args[0]!.value.words.map((w) => given(words(w), asPattern(w))), ...args.slice(1)];
    }
    // rm $OPTIONS x, and the options in what a function was given as "$@".
    if (here.shell === "bash") {
      args = args.flatMap((a) => {
        if (a.isMore || !a.value.words.some((w) => /^-./.test(w)) || !a.word?.parts.some((p) => "name" in p) || isOption(a)) return [a];
        const rest = a.value.words.filter((w) => !/^-./.test(w));
        return [...a.value.words.filter((w) => /^-./.test(w)).map((w) => given(words(w), w)), ...(rest.length + a.value.found.length > 0 ? [{ ...a, value: { ...a.value, words: rest } }] : [])];
      });
    }
    if (here.shell === "cmd") {
      if (/^do$/i.test(args[0]?.text ?? "")) args = args.slice(1);
      const quiet = args[0]?.text.replace(/^@/, "");
      if (quiet !== undefined && quiet !== args[0]!.text) args = quiet ? [{ ...args[0]!, text: quiet }, ...args.slice(1)] : args.slice(1);
    }
    const [program, ...rest] = args;
    if (!program) return fed ?? NOTHING;
    const name = programOf(program.text);
    if (command.body !== undefined) {
      here.functions.set(name, command.body);
      return NOTHING;
    }
    const blocks = args.flatMap((a) => a.word?.parts.flatMap((p) => ("block" in p ? [p.block] : [])) ?? []);

    if (isPower) {
      if (name === "function" && blocks[0] !== undefined) {
        // function Clear-Dir($p) { ... }
        const params = rest.flatMap((a) => a.word?.parts.flatMap((p) => ("run" in p ? [p.run] : [])) ?? [])[0];
        here.functions.set(programOf(rest[0]?.text.replace(/\([^]*$/, "") ?? ""), params ? `param(${params})\n${blocks[0]}` : blocks[0]);
        return NOTHING;
      }
      // foreach ($x in ...) { ... }
      const loop = name === "foreach" && rest[0]?.word?.parts[0];
      const each = loop && "run" in loop ? /^\s*\$(\w+)\s+in\s+([^]*)$/i.exec(loop.run) : null;
      if (each) here.names.set(each[1]!.toLowerCase(), run(each[2]!, apart(here)));
      const outer = here.names.get("_");
      if (fed) here.names.set("_", fed);
      const isBranch = /^(if|else|elseif|switch|try|catch)$/.test(name);
      let printed: Value | null = null;
      if (isBranch) here.branches++;
      for (const b of blocks) {
        const own = { ...here, depth: here.depth + 1 };
        printed = run(b, own);
        here.at = own.at;
      }
      if (isBranch) here.branches--;
      if (outer) here.names.set("_", outer);
      // [IO.File]::Delete("x") and (Get-Item x).Delete()
      for (const a of args) {
        a.word?.parts.forEach((p, i, all) => {
          const before = all[i - 1];
          if (!("run" in p) || !before || !("text" in before) || !DELETING_METHOD.test(before.text)) return;
          lose(targets(before.text.includes("::") ? run(p.run, apart(here)) : i > 1 ? expand({ ...a.word!, parts: all.slice(0, i - 1) }, here) : words(before.text.replace(DELETING_METHOD, "")), here), "deep");
        });
      }
      // A value by itself is what it prints.
      const lead = program.word?.parts[0];
      if (program.word && (!lead || !("text" in lead) || lead.isQuoted || /^[[@]/.test(lead.text))) return args.length === 1 ? args[0]!.value : allOf(args);
      if (["foreach-object", "%"].includes(name)) return printed && printed.words.length + printed.found.length > 0 ? printed : (fed ?? NOTHING);
    }
    const body = here.functions.get(name);
    if (body !== undefined) return call(body, rest, here, fed);

    if (here.shell === "bash" && name === "for") {
      if (rest[0]) here.names.set(rest[0].text, rest[1]?.text === "in" ? allOf(rest.slice(2)) : valueOf("@", "", here));
      return NOTHING;
    }
    if (name === "for" && here.shell === "cmd") {
      // for /d %i in (a b) do ..., where what's done is read as a command of its own.
      const from = rest.findIndex((a) => /^in$/i.test(a.text));
      if (from > 0) here.names.set(rest[from - 1]!.text.replace(/%/g, "").toLowerCase(), rest.some((a) => /^\/f$/i.test(a.text)) ? NO_TELLING : allOf(rest.slice(from + 1)));
      return NOTHING;
    }
    if (name === "case" && here.shell === "bash") {
      here.branches++;
      return NOTHING;
    }
    if (["export", "local", "declare", "readonly", "typeset"].includes(name)) {
      for (const a of rest) if (a.word) assign(a.text, a.word, here);
      return NOTHING;
    }
    if (name === "read") {
      for (const a of rest) if (/^\w+$/.test(a.text)) here.names.set(a.text, fed ?? NO_TELLING);
      return NOTHING;
    }
    if (name === "mapfile" || name === "readarray") {
      const to = rest.at(-1);
      if (to) here.names.set(to.text, fed ?? NO_TELLING);
      return NOTHING;
    }
    if (name === "set" && here.shell === "bash") {
      // set -- a b makes those what "$@" is.
      const from = rest.findIndex((a) => a.text === "--");
      if (from >= 0) for (const [key, value] of [["@", allOf(rest.slice(from + 1))], ["*", allOf(rest.slice(from + 1))], ...rest.slice(from + 1).map((a, i) => [String(i + 1), a.value] as const)] as const) here.names.set(key, value);
      return NOTHING;
    }
    if (name === "set" && here.shell === "cmd") {
      const m = /^(\w+)=(.*)$/.exec(rest.map((a) => a.text).join(" "));
      if (m) here.names.set(m[1]!.toLowerCase(), words(m[2]!));
      return NOTHING;
    }
    if (name === "shopt" && rest.some((a) => a.text === "dotglob")) here.names.set("dotglob", NOTHING);
    if (["cd", "chdir", "pushd", "set-location", "sl", "push-location"].includes(name)) {
      const to = rest.find((a) => a.text === "-" || (!isOption(a) && !/^\/d$/i.test(a.text)));
      const old = here.at;
      if (to?.text === "-") here.at = here.before.pop() ?? here.at;
      else if (to) here.at = [...to.value.words, ...(to.value.found.length ? [UNKNOWN] : [])].slice(0, MOST_WORDS).flatMap((w) => spotsOf(w, here)).slice(0, MOST_WORDS);
      else if (name === "cd") here.at = [{ names: home, isAdrift: false }];
      here.before.push(old);
      return NOTHING;
    }
    if (name === "popd" || name === "pop-location") {
      here.at = here.before.pop() ?? here.at;
      return NOTHING;
    }

    if (DELETES.has(name)) {
      remove(name, rest, here, fed);
      return NOTHING;
    }
    if (MOVES.has(name)) {
      // What's moved is still there, unlike what was where it goes.
      const what = rest.filter((a) => !isOption(a));
      if (what.length < 2) return NOTHING;
      const to = what.at(-1)!.value;
      lose(targets(to, here), "over");
      // From here on it can be deleted there.
      const [is] = spotsOf(to.words[0] ?? UNKNOWN, here);
      for (const was of what.slice(0, -1).flatMap((a) => a.value.words).flatMap((w) => spotsOf(w, here))) {
        const moved = !is || is.isAdrift || was.isAdrift || known.length > 1000 ? [] : known.filter((k) => ["above", "same"].includes(lies(was, k.names, true) ?? ""));
        for (const k of moved) known.push({ ...k, names: [...is!.names.map(asPattern), ...k.names.slice(was.names.length)] });
      }
      return NOTHING;
    }
    if (name === "dd") {
      for (const a of rest) if (a.text.startsWith("of=")) lose([at(a.text.slice(3), here)], "over");
      return NOTHING;
    }
    if (name === "xargs") return handedOn(rest, command, here, command.given !== undefined ? words(...command.given.split(/\s+/).filter(Boolean).slice(0, MOST_WORDS)) : (fed ?? NO_TELLING));
    if (name === "find" && here.shell === "bash") return search(rest, command, here);
    if (name === "fd" || name === "fdfind") return quickSearch(rest, command, here);
    if (name === "git") return inGit(rest, command, here);
    if (name === "rsync") return synced(rest, here);
    if (name === "robocopy") {
      const isSwitch = (a: Arg) => /^\/\w/.test(a.text);
      if (!rest.some((a) => /^\/(mir|purge)$/i.test(a.text)) || rest.some((a) => /^\/l$/i.test(a.text))) return NOTHING;
      const from = rest.findIndex((a) => /^\/x[df]$/i.test(a.text));
      const spared = from < 0 ? [] : rest.slice(from).filter((a) => !isSwitch(a)).flatMap((a) => a.value.words);
      lose(which(rest.filter((a) => !isSwitch(a))[1]?.value ?? NOTHING, here, (one) => !one.names.some((n) => spared.some((s) => fits(programOf(s), n)))).found, "deep");
      return NOTHING;
    }
    if (name === "rclone") {
      const [verb, ...what] = rest.filter((a) => !isOption(a));
      const to = verb?.text === "sync" ? what[1] : ["purge", "delete", "deletefile"].includes(verb?.text ?? "") ? what[0] : undefined;
      if (to && !/^[^/\\]{2,}:/.test(to.text) && !rest.some((a) => /^(-n|--dry-run)$/.test(a.text))) lose(targets(to.value, here), "deep");
      return NOTHING;
    }

    if (name === "eval") return run(rest.map((a) => a.text).join(" "), { ...here, depth: here.depth + 1 }, fed);
    if (name === "invoke-expression" || name === "iex") return run(rest.flatMap((a) => a.value.words).join(" "), { ...here, depth: here.depth + 1 }, fed);
    if (name === "trap") {
      // On the way out, when names can be something else than they are now.
      if (rest.some((a) => /^(EXIT|0)$/.test(a.text))) atEnd.push(rest[0]!.text);
      else run(rest[0]?.text ?? "", apart(here));
      return NOTHING;
    }
    if (name === "start-process" || name === "saps") {
      const { what, named } = namedIn(rest);
      const inside = [...what, ...(named.get("argumentlist") ?? [])].flatMap((a) => a.value.words).join(" ");
      return run(inside, apart(here, { shell: "cmd", names: new Map() }));
    }
    if (SHELLS.has(name)) return inShell(rest, command, here, fed);
    if (POWERSHELLS.has(name)) {
      const c = rest.findIndex((a) => /^-c(ommand)?$/i.test(a.text));
      const from = c >= 0 ? c + 1 : rest.some((a) => /^-(f(ile)?|e(nc\w*)?)$/i.test(a.text)) ? rest.length : rest.findIndex((a) => !isOption(a) && !/^(bypass|unrestricted|remotesigned|hidden)$/i.test(a.text));
      return from < 0 ? NO_TELLING : run(rest.slice(from).map((a) => a.text).join(" "), apart(here, { shell: "powershell", names: new Map(), functions: new Map() }));
    }
    if (name === "cmd") {
      const c = rest.findIndex((a) => /^\/\/?[ckr]$/i.test(a.text));
      return c < 0 ? NOTHING : run(rest.slice(c + 1).map((a) => (/\s/.test(a.text) && rest.length > c + 2 ? `"${a.text}"` : a.text)).join(" "), apart(here, { shell: "cmd", names: new Map() }));
    }
    if (CODE.test(name)) {
      const c = rest.findIndex((a) => /^(-\w*[cepr]|--eval|--print|eval)$/i.test(a.text));
      const script = rest.find((a) => !isOption(a) && a.text !== "-");
      const text = script && scriptAt(script, here);
      if (c >= 0) inCode(rest[c + 1]?.text ?? "", rest.slice(c + 2), here);
      else if (text !== undefined) inCode(text, rest.slice(rest.indexOf(script!) + 1), here);
      else if (command.given !== undefined && !script) inCode(command.given, [], here);
      else if (/^(bun|deno)$/.test(name) && rest[0]?.text === "x") return step(rest.slice(1), command, here, fed);
      return NO_TELLING;
    }
    if ((name === "docker" || name === "podman" || name === "docker-compose") && rest.some((a) => a.text === "run")) {
      inContainer(rest.slice(rest.findIndex((a) => a.text === "run") + 1), command, here);
      return NO_TELLING;
    }
    if (/^(npm|pnpm|yarn|bun)$/.test(name)) {
      const from = rest.findIndex((a) => /^(exec|dlx|x)$/.test(a.text));
      const direct = rest.findIndex((a) => /^(rimraf|del-cli|shx)$/.test(a.text));
      // npm exec -w api -- rm x
      const end = from >= 0 && rest[from + 1] && isOption(rest[from + 1]!) ? rest.findIndex((a, i) => i > from && a.text === "--") : -1;
      const start = direct >= 0 && (direct === 0 || from >= 0) ? direct : from >= 0 ? Math.max(from, end) + 1 : -1;
      if (start < 0) return NO_TELLING;
      // In another folder, or in some or all of the packages, wherever those are.
      const front = rest.slice(0, start);
      const to = front.findIndex((a) => /^(-C|--dir|--cwd|--prefix)$/.test(a.text));
      const isElsewhere = front.some((a) => /^(-r|-F|-w|-ws|--recursive|--filter(=.*)?|--workspaces?(=.*)?|workspaces?|foreach)$/.test(a.text));
      const ours = rest.slice(start);
      return step(ours[0]?.text === "--" ? ours.slice(1) : ours, command, to >= 0 ? apart(here, { at: front[to + 1]?.value.words.flatMap((w) => spotsOf(w, here)) ?? here.at }) : isElsewhere ? apart(here, { at: ADRIFT }) : here, fed);
    }
    if (/^(npx|bunx|pnpx)$/.test(name) && rest.find((a) => !isOption(a))?.text === "lerna") return step(rest.filter((a, i) => !isOption(a) || rest.slice(0, i).some((b) => b.text === "lerna")), command, here, fed);
    if (name === "lerna" && rest[0]?.text === "exec") return step(rest.slice(1).filter((a, i, all) => a.text !== "--" && (!isOption(a) || all.slice(0, i).some((b) => b.text === "--"))), command, apart(here, { at: ADRIFT }), fed);
    if (name === "aws" || name === "gsutil" || name === "gcloud") {
      const verb = rest.findIndex((a) => /^(sync|rsync)$/.test(a.text));
      const isDeleting = verb >= 0 && rest.some((a) => (name === "gsutil" ? /^-\w*d/ : /^--delete/).test(a.text)) && !rest.some((a) => /^(--dryrun|--dry-run|-\w*n\w*)$/.test(a.text));
      const to = isDeleting ? rest.slice(verb + 1).filter((a) => !isOption(a))[1] : undefined;
      if (to && !/^\w+:\/\//.test(to.text)) lose(targets(to.value, here), "deep");
      return NO_TELLING;
    }

    const printed = prints(name, rest, command, here, fed);
    if (printed) return printed;
    if (APART.has(name)) return NO_TELLING;
    // A script that was written a moment ago.
    const script = scriptAt(program, here);
    if (script !== undefined) return run(script, apart(here, { shell: "bash" }));
    // sudo, env, npx, timeout and so on: what they run is one of their words, or one text after a -c.
    const c = rest.findIndex((a, i) => /^-\w*c$/.test(rest[i - 1]?.text ?? "") && /\s/.test(a.text));
    const isOwn = name === "command" || name === "builtin";
    const inner = rest.findIndex((a) => !isOption(a) && (isOwn || isKnown(programOf(a.text))));
    if (c >= 0 && (inner < 0 || inner >= c)) return run(rest[c]!.text, apart(here, { shell: "bash" }));
    if (inner < 0 && command.given !== undefined && /^(sudo|su|doas)$/.test(name)) return run(command.given, apart(here, { shell: "bash" }));
    if (inner < 0) return NO_TELLING;
    // That's the program itself, and not a function of the same name.
    const { functions } = here;
    here.functions = new Map();
    const out = step(rest.slice(inner), command, here, fed);
    here.functions = functions;
    return out;
  };

  // ── The programs ────────────────────────────────────────────────────────

  const write = (to: Value, what: Value, here: Here) => {
    for (const path of to.words) for (const spot of spotsOf(path, here)) written.set(textOf(spot), what);
  };
  /** What's in a file, if this command wrote it. */
  const writtenTo = (file: Value, here: Here) => (written.size === 0 ? undefined : written.get(textOf(spotsOf(file.words[0] ?? UNKNOWN, here)[0] ?? { names: [], isAdrift: true })));
  const scriptAt = (file: Arg, here: Here) => writtenTo(file.value, here)?.text;

  const inShell = (rest: Arg[], command: Pick<Command, "given">, here: Here, fed: Value | null): Value => {
    const own = apart(here, { shell: "bash" });
    const c = rest.findIndex((a) => /^-[a-z]*c$/.test(a.text));
    const script = c >= 0 ? rest[c + 1] : rest.find((a) => !isOption(a));
    const source = c >= 0 ? script?.text : script ? scriptAt(script, here) : (command.given ?? fed?.text);
    if (source === undefined) return NO_TELLING;
    const more = script ? rest.slice(rest.indexOf(script) + 1) : [];
    // After -c the first one is the name it goes by.
    const from = c >= 0 ? 0 : 1;
    more.forEach((a, i) => own.names.set(String(i + from), a.value));
    for (const all of ["@", "*"]) own.names.set(all, allOf(more.slice(1 - from)));
    return run(source, own, script ? fed : null);
  };

  const remove = (name: string, rest: Arg[], here: Here, fed: Value | null) => {
    if (here.shell === "powershell" && !/^(rimraf|del-cli|unlink|shred|truncate|trash|trash-put)$/.test(name)) {
      if (rest.some((a) => /^-(whatif|wi)$/i.test(a.text))) return;
      const { what, named } = namedIn(rest);
      const spared = named.get("exclude")?.flatMap((a) => a.value.words) ?? [];
      const wanted = named.get("include")?.flatMap((a) => a.value.words) ?? named.get("filter")?.flatMap((a) => a.value.words);
      const isForced = rest.some((a) => /^-fo?(rce)?$/i.test(a.text));
      const value = what.length > 0 ? allOf(what) : (fed ?? NOTHING);
      const own: Value = { words: [], found: value.words.flatMap((w) => (!isForced && /[*?[]/.test(w) ? which(words(w), here, (one, touch) => touch !== "itself" || !isHidden(one)).found : [at(w, here)])) };
      lose(picked({ words: [], found: [...own.found, ...value.found] }, here, (one) => !spared.some((s) => fits(s, one.name)) && (!wanted || wanted.some((w) => fits(w, one.name)))).found, "deep");
      return;
    }
    const options = rest.filter(isOption).map((a) => a.text);
    const last = rest.findIndex((a) => a.text === "--");
    const what = rest.filter((a, i) => (last >= 0 && i > last) || (!isOption(a) && !(here.shell === "cmd" && /^\/\w$/.test(a.text))));
    const isAll = here.shell === "cmd" ? /^(del|erase)$/.test(name) || rest.some((a) => /^\/s$/i.test(a.text)) : name === "rm" ? options.some((o) => /^-[a-z]*r|^--recursive$/i.test(o)) : /^(rimraf|del-cli|trash|trash-put|remove-item|ri)$/.test(name);
    // By itself it only takes empty folders.
    if (!isAll && /^(rmdir|rd)$/.test(name)) return;
    // These take a pattern themselves, also one in quotes.
    const isOwn = /^(rimraf|del-cli)$/.test(name);
    const value = allOf(what);
    lose(targets(isOwn ? { ...value, words: value.words.map(asPattern) } : value, here), isAll ? "deep" : "shallow");
  };
  /** What PowerShell passes over in a list, unless it's told to -Force. */
  const isHidden = (one: Known) => (isWindows ? HISTORY.test(one.name) : one.name.startsWith("."));

  /** PowerShell's -Name value pairs, and the rest, which is what it's about. */
  const namedIn = (args: Arg[], takes?: { name: string; isSwitch: boolean }[]) => {
    const known = takes?.map((t) => t.name) ?? ["exclude", "include", "filter", "erroraction", "ea", "warningaction", "wa", "depth", "stream", "credential", "argumentlist", "attributes"];
    const named = new Map<string, Arg[]>();
    const what: Arg[] = [];
    let to: Arg[] | null = null;
    let isLiteral = false;
    for (const a of args) {
      const option = /^-(\w+)(:.*)?$/.exec(a.text)?.[1]?.toLowerCase();
      if (option && (!a.word || a.word.parts.every((p) => "text" in p && !p.isQuoted))) {
        to = null;
        isLiteral = /^(lp|pspath|literal\w*)$/.test(option);
        const full = known.find((n) => (takes || option.length > 2 ? n.startsWith(option) : n === option));
        if (full && !takes?.some((t) => t.name === full && t.isSwitch)) named.set(full, (to = []));
      } else if (to && (to.length === 0 || a.isMore)) to.push(a);
      else {
        to = null;
        what.push(isLiteral ? { ...a, value: { ...a.value, words: a.value.words.map(literally) } } : a);
        if (!a.isMore && !args[args.indexOf(a) + 1]?.isMore) isLiteral = false;
      }
    }
    return { named, what };
  };

  const handedOn = (rest: Arg[], command: Pick<Command, "given">, here: Here, fed: Value) => {
    let i = 0;
    let sign = "";
    for (; i < rest.length && isOption(rest[i]!); i++) {
      const text = rest[i]!.text;
      const m = /^(?:-I|-i|--replace=?)(.*)$/.exec(text);
      if (m) sign = m[1] || (text === "-I" ? (rest[++i]?.text ?? "{}") : "{}");
      else if (/^-[nPLdsEa]$/.test(text)) i++;
    }
    const inner = rest.slice(i);
    if (inner.length === 0) return fed;
    const own = apart(here);
    return step(sign ? filledWith(inner, sign, fed, own) : [...inner, given(fed)], { given: undefined }, own, null);
  };
  /** The words of a command that has {} where something goes. */
  const filledWith = (args: Arg[], sign: string, value: Value, here: Here) => {
    here.names.set(FOUND, value);
    return args.map((a): Arg => {
      if (a.text === sign) return given(value);
      if (!a.text.includes(sign)) return a;
      const known = value.found.length === 0 && value.words.length <= MOST_WORDS ? value.words : [UNKNOWN];
      return { ...a, word: null, text: a.text.replaceAll(sign, `\${${FOUND}}`), value: words(...known.map((k) => a.text.replaceAll(sign, k))) };
    });
  };

  const search = (rest: Arg[], command: Pick<Command, "given">, here: Here): Value => {
    // There's nothing to lose in what's empty.
    const value: Value = rest.some((a, i) => a.text === "-empty" && !/^(!|-not)$/.test(rest[i - 1]?.text ?? "")) ? NOTHING : { words: [], found: [searched(rest, here)] };
    if (rest.some((a) => a.text === "-delete")) lose(value.found, "shallow");
    rest.forEach((a, i) => {
      if (!/^-(exec|execdir|ok|okdir)$/.test(a.text)) return;
      const end = rest.findIndex((b, k) => k > i && /^[;+]$/.test(b.text));
      const own = apart(here);
      step(filledWith(rest.slice(i + 1, end < 0 ? rest.length : end), "{}", value, own), command, own, null);
    });
    return value;
  };

  const quickSearch = (rest: Arg[], command: Pick<Command, "given">, here: Here): Value => {
    const from = rest.findIndex((a) => /^(-x|-X|--exec|--exec-batch)$/.test(a.text));
    const own = from < 0 ? rest : rest.slice(0, from);
    // It passes over what Git ignores, unless it's told not to.
    const isAll = own.some((a) => /^-\w*[Iu]|^--(no-ignore|unrestricted)/.test(a.text));
    const takesValue = (a: Arg | undefined) => /^-\w*[tedEcSj]$|^--(type|extension|max-depth|exclude)$/.test(a?.text ?? "");
    const [pattern, ...where] = own.filter((a, i) => !isOption(a) && !takesValue(own[i - 1]));
    const endings = own.flatMap((a, i) => (/^-\w*e$|^--extension$/.test(own[i - 1]?.text ?? "") ? [a.text.replace(/^\.?/, ".")] : []));
    const choices = !pattern || /^\.?\*?$/.test(pattern.text) ? [] : choicesOf(pattern.text);
    const isFiles = own.some((a, i) => /^-\w*t$|^--type$/.test(own[i - 1]?.text ?? "") && /^f/.test(a.text));
    const all = where.length > 0 ? allOf(where) : words(".");
    const listed: Value = isFiles ? { words: [], found: all.words.map((w) => below(w, here)) } : { words: [], found: [...all.words.map((w) => at(`${w}/${ANY}`, here)), ...all.words.map((w) => below(w, here))] };
    const value = which(listed, here, (one, touch) => {
      if (!isAll && one.isIgnored && touch !== "within") return false;
      if (endings.length > 0) return touch === "within" || endings.some((e) => one.name.endsWith(e));
      return !choices || choices.length === 0 || touch === "within" || says(choices, [one.name]);
    });
    const inner = from < 0 ? [] : rest.slice(from + 1);
    const there = apart(here);
    if (inner.length > 0) step(inner.some((a) => a.text.includes("{}")) ? filledWith(inner, "{}", value, there) : [...inner, given(value)], command, there, null);
    return value;
  };

  const synced = (rest: Arg[], here: Here): Value => {
    if (!rest.some((a) => /^--del/.test(a.text)) || rest.some((a) => /^(-[a-zA-Z]*n[a-zA-Z]*|--dry-run)$/.test(a.text))) return NOTHING;
    const takesValue = (a: Arg | undefined) => /^(--exclude|--include|--filter|-f|-e|--rsh|--exclude-from)$/.test(a?.text ?? "");
    const what = rest.filter((a, i) => !isOption(a) && !takesValue(rest[i - 1]));
    const to = what.at(-1);
    // Another computer's, like server:/var/www
    if (!to || what.length < 2 || /^[^/\\]{2,}:/.test(to.text)) return NOTHING;
    const spared = rest.flatMap((a, i) => (rest[i - 1]?.text === "--exclude" ? a.value.words : a.value.words.filter((w) => w.startsWith("--exclude=")).map((w) => w.slice(10).replace(/^(["'])(.*)\1$/, "$2")))).map((e) => asPattern(e).replace(/^\/|\/(\*\*?)?$/g, ""));
    const isSpared = (one: Known) => !rest.some((a) => a.text === "--delete-excluded") && spared.some((e) => {
      const parts = e.split("/");
      return one.names.some((_, i) => parts.every((p, k) => one.names[i + k] !== undefined && fits(p, one.names[i + k]!)));
    });
    lose(which(to.value, here, (one) => !isSpared(one)).found, "deep");
    return NOTHING;
  };

  /** What's deleted in a container is deleted here, if it's in a folder from here. */
  const inContainer = (rest: Arg[], command: Pick<Command, "given">, here: Here) => {
    const mounts: { to: string[]; from: Spot[] }[] = [];
    let at: string | undefined;
    const add = (from: string | undefined, to: string | undefined) => {
      // One without a slash is Docker's own.
      if (from && to && /[/\\\0]|^\.|^[a-z]:/i.test(from)) mounts.push({ to: to.split("/").filter(Boolean), from: spotsOf(from, here) });
    };
    let i = 0;
    for (; i < rest.length; i++) {
      const [, option = "", own] = /^(--?[\w-]+)(?:=([^]*))?$/.exec(rest[i]!.text) ?? [];
      const values = own !== undefined ? rest[i]!.value.words.map((w) => w.slice(option.length + 1)) : (rest[i + 1]?.value.words ?? []);
      const isTaken = own === undefined;
      if (/^(-v|--volume)$/.test(option)) 
        for (const v of values) {
          const m = /^((?:[a-z]:)?[^:]*):([^:]+)/i.exec(v);
          add(m?.[1], m?.[2]);
        }
      else if (option === "--mount") for (const v of values) add(/(?:^|,)(?:src|source)=([^,]+)/.exec(v)?.[1], /(?:^|,)(?:dst|destination|target)=([^,]+)/.exec(v)?.[1]);
      else if (/^(-w|--workdir)$/.test(option)) at = values[0];
      else if (!/^(-u|--user|-e|--env|--env-file|-p|--publish|--name|--entrypoint|--network|--platform|-h|--hostname|-l|--label|-m|--memory|--cpus)$/.test(option)) {
        if (option) continue;
        break;
      }
      if (isTaken) i++;
    }
    // The longest first, because one can be in another.
    mounts.sort((a, b) => b.to.length - a.to.length);
    const there = apart(here, { shell: "bash", mounts, names: new Map(), functions: new Map(), at: [] });
    there.at = spotsOf(at ?? "/", there);
    if (i + 1 < rest.length) step(rest.slice(i + 1), command, there, null);
  };

  const inGit = (rest: Arg[], command: Pick<Command, "given">, outer: Here): Value => {
    const here = apart(outer, { depth: outer.depth });
    let i = 0;
    for (; i < rest.length && isOption(rest[i]!); i++) {
      if (rest[i]!.text === "-C") here.at = (rest[++i]?.value.words ?? [UNKNOWN]).flatMap((w) => spotsOf(w, here));
      else if (/^(-c|--git-dir|--work-tree)$/.test(rest[i]!.text)) i++;
    }
    const verb = rest[i]?.text ?? "";
    const ours = rest.slice(i + 1);
    if (verb === "clean") {
      let letters = "";
      const spared: string[] = [];
      const where: Arg[] = [];
      for (let k = 0; k < ours.length; k++) {
        const { text } = ours[k]!;
        if (/^-[a-zA-Z]*e$/.test(text)) {
          letters += text.slice(1, -1);
          spared.push(...(ours[++k]?.value.words ?? []));
        } else if (text.startsWith("--exclude=")) spared.push(text.slice(10));
        else if (/^:[!^]|^:\(exclude\)/.test(text)) spared.push(text.replace(/^:([!^]|\(exclude\))/, ""));
        else if (/^--(force|dry-run)$/.test(text)) letters += text === "--force" ? "f" : "n";
        else if (/^-[a-zA-Z]+$/.test(text)) letters += text.slice(1);
        else if (text !== "--") where.push(ours[k]!);
      }
      if (letters.includes("n") || !letters.includes("f")) return NOTHING;
      const top = repository(here);
      const whole = where.length === 0 ? words(".") : allOf(where.map((a) => (a.text === ":/" ? given(words(...top.map(textOf))) : a)));
      const isTaken = (one: Known) => {
        // Never its own history, and that of a repository inside this one only when it's told twice.
        if (HISTORY.test(one.name) && !(/f.*f/.test(letters) && top.some((t) => one.names.length - 1 > t.names.length))) return false;
        if (letters.includes("X") ? !one.isIgnored : !letters.includes("x") && one.isIgnored) return false;
        if (one.isFolder && !letters.includes("d") && where.length === 0) return false;
        return !spared.some((s) => underHere(one, here).some((n) => fits(asPattern(s).replace(/^\/|\/$/g, ""), n)));
      };
      lose(which({ ...whole, words: whole.words.map(asPattern) }, here, isTaken).found, "deep");
      return NOTHING;
    }
    if (verb === "worktree" && ours[0]?.text === "remove") lose(which(allOf(ours.slice(1).filter((a) => !isOption(a))), here, (one) => !HISTORY.test(one.name)).found, "deep");
    if (verb === "submodule") {
      const from = ours.findIndex((a) => a.text === "foreach");
      const inner = from < 0 ? [] : ours.slice(from + 1).filter((a, k, all) => !isOption(a) || all.slice(0, k).some((b) => !isOption(b)));
      // It's in each of them, somewhere below here.
      const own = apart(here, { at: here.at.map((s) => ({ ...s, names: [...s.names, "*"] })) });
      if (inner.length === 1) run(inner[0]!.text, own);
      else if (inner.length > 1) step(inner, command, own, null);
    }
    if (verb === "rev-parse") return ours.some((a) => a.text === "--show-toplevel") ? words(...repository(here).map(textOf)) : NO_TELLING;
    // What it tracks isn't what there's no copy of. What it doesn't is, when it's asked for that.
    if (verb === "ls-files" || verb === "status") {
      const isOthers = verb === "status" || ours.some((a) => /^(-\w*o\w*|--others)$/.test(a.text));
      const isIgnored = ours.some((a) => /^(-\w*i\w*|--ignored.*)$/.test(a.text)) || (verb === "ls-files" && !ours.some((a) => a.text === "--exclude-standard"));
      return isOthers ? which({ words: [], found: [below(".", here)] }, here, (one) => !HISTORY.test(one.name) && (isIgnored || !one.isIgnored)) : NOTHING;
    }
    return ["diff", "show", "log", "grep", "ls-tree", "branch", "tag"].includes(verb) ? NOTHING : NO_TELLING;
  };

  /** What the usual programs print, as far as it can be a list of files. Null if this isn't one of those. */
  const prints = (name: string, rest: Arg[], command: Pick<Command, "given">, here: Here, fed: Value | null): Value | null => {
    const isPower = here.shell === "powershell";
    const what = rest.filter((a) => !isOption(a));
    const has = (re: RegExp) => rest.some((a) => re.test(a.text));
    // What's in the files it's given, where that's known: sort <(find .), cat list
    const read = fed || here.shell !== "bash" ? [] : what.flatMap((a) => (a.text.startsWith("<(") ? [a.value] : (writtenTo(a.value, here) ?? [])));
    if (read.length > 0) fed = read.reduce(both);
    if (name === "echo" || name === "write-output") return { ...allOf(what), text: what.map((a) => a.text).join(" ") };
    if (name === "printf") {
      const printed = allOf(what.slice(what[0]?.text.includes("%") ? 1 : 0));
      return { ...printed, words: printed.words.flatMap((w) => w.split(/\\n|\\0|\n/)).filter(Boolean), text: what.map((a) => a.text.replace(/\\n/g, "\n")).join(" ") };
    }
    if (name === "pwd" || name === "get-location" || name === "gl") return words(...here.at.map(textOf));
    if (name === "mktemp" || name === "new-temporaryfile") return words(ELSEWHERE);
    if (["realpath", "readlink", "resolve-path", "rvpa", "convert-path", "get-item", "gi", "cygpath"].includes(name)) return isPower ? allOf(namedIn(rest).what) : allOf(what);
    if (name === "dirname" || name === "split-path") return words(...allOf(what).words.map((w) => `${w}/..`));
    if (name === "basename") return words(...allOf(what).words.map((w) => plainPath(w).split("/").pop()!));
    if (name === "join-path") {
      const { what: own } = namedIn(rest);
      return words(...allOf(own.slice(0, 1)).words.flatMap((a) => own.slice(1).reduce((all, b) => all.flatMap((x) => b.value.words.map((y) => `${x}/${y}`)), [a])));
    }
    if (isPower && ["get-childitem", "gci", "ls", "dir"].includes(name)) {
      const { what: where, named } = namedIn(rest);
      const wordsOf = (...names: string[]) => names.flatMap((n) => named.get(n) ?? []).flatMap((a) => a.value.words);
      const [spared, wanted] = [wordsOf("exclude"), wordsOf("include", "filter")];
      const roots = (where.length > 0 ? allOf(where) : words(".")).words;
      const [isForced, isDeep] = [has(/^-fo?(rce)?$/i), has(/^-r(ecurse)?$/i)];
      // With a * it's what fits, and otherwise what's in there.
      const listed: Value = { words: [], found: roots.flatMap((w) => [at(/[*?[]/.test(w) ? w : `${w}/${ANY}`, here), ...(isDeep ? [below(w.replace(/\/[^/]*\*[^/]*$/, ""), here)] : [])]) };
      const isIn = (one: Known, touch: Touch) => {
        if (!isForced && touch !== "above" && isHidden(one)) return false;
        if (spared.some((s) => fits(s, one.name)) && touch !== "inside") return false;
        if (wanted.length > 0) return wanted.some((w) => underHere(one, here).some((n) => fits(w, n)));
        if (touch === "inside") return !has(/^-(ad|directory)$/i);
        return !(has(/^-file$/i) && one.isFolder) && !(has(/^-(ad|directory)$/i) && !one.isFolder && touch === "itself");
      };
      // One way it's in the list is enough, and the first can be ruled out where the second isn't.
      return { words: [], found: listed.found.flatMap((t) => picked({ words: [], found: [t] }, here, isIn).found) };
    }
    if (name === "ls" || name === "dir") {
      const isAll = has(/^-\w*[aA]|^--(almost-)?all/);
      const roots = what.length > 0 ? allOf(what) : words(".");
      if (has(/^-\w*d/)) return roots;
      const listed = roots.words.flatMap((w) => (/[*?[]/.test(w) ? [at(w, here)] : [at(`${w}/${isAll ? ANY : "*"}`, here), which(words(w), here, (one, touch) => touch === "itself" && !one.isFolder).found[0]!]));
      return { words: [], found: [...listed, ...roots.found] };
    }
    if (["grep", "egrep", "fgrep", "rg", "select-string", "sls"].includes(name)) {
      const said = rest.findIndex((a) => a.text === "-e");
      const pattern = said >= 0 ? rest[said + 1] : what[0];
      if (!fed) {
        // The files it finds something in.
        const where = has(/^--files$/) ? what : what.slice(1);
        const roots = where.length > 0 ? allOf(where) : words(".");
        if (name === "rg") {
          // It passes over what Git ignores and what starts with a dot, unless it's told not to.
          const [isIgnored, isDot] = [has(/^-\w*u|^--no-ignore$/), has(/^-\w*uu|^(-\.|--hidden)$/)];
          return which({ words: [], found: roots.words.map((w) => below(w, here)) }, here, (one, touch) => touch === "within" || ((isIgnored || !one.isIgnored) && (isDot || !underHere(one, here).some((n) => n.startsWith(".")))));
        }
        if (!has(/^-\w*[rR]|^--recursive$/)) return where.length > 0 ? allOf(where) : NO_TELLING;
        const spared = rest.flatMap((a) => a.value.words.filter((w) => w.startsWith("--exclude-dir=")).map((w) => asPattern(w.slice(14))));
        const only = rest.flatMap((a) => a.value.words.filter((w) => w.startsWith("--include=")).map((w) => asPattern(w.slice(10))));
        return picked({ words: [], found: roots.words.map((w) => below(w, here)) }, here, (one) => !underHere(one, here).some((n) => spared.some((s) => fits(s, n))) && (only.length === 0 || only.some((o) => fits(o, one.name))));
      }
      const choices = choicesOf((has(/^-(\w*[qF]|\w*F\w*)$/) ? pattern?.text.replace(/[.\\]/g, "\\$&") : pattern?.text) ?? "");
      if (!choices) return picked(fed, here, () => true);
      const isNot = has(/^-[a-z]*v[a-zA-Z]*$|^--invert-match$|^-notmatch$/i);
      return picked(fed, here, (one) => says(choices, linesOf(one, here)) !== isNot);
    }
    if (isPower && ["where-object", "where", "?"].includes(name)) return filtered(rest.map((a) => a.text).join(" "), fed ?? NOTHING, here);
    if (name === "cat" && command.given !== undefined) return { ...words(...command.given.split(/\s+/).filter(Boolean).slice(0, MOST_WORDS)), text: command.given };
    if (name === "tee" && fed) write(allOf(what), fed, here);
    if (fed && ["comm", "paste", "diff", "head", "tail", "sort", "uniq", "tr", "cut", "awk", "gawk", "sed", "tee", "tac", "cat", "select-object", "select", "sort-object"].includes(name)) return fed;
    return null;
  };

  const here: Here = { shell, at: [{ names: split(cwd).map(literally), isAdrift: false }], before: [], names: new Map(), functions: new Map(), mounts: null, branches: 0, depth: 0 };
  run(command, here);
  for (const source of atEnd) run(source, here);
  return uncopied.filter((u) => hit.has(u));
}
