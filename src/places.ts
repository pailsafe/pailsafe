// Names with wildcards and the paths they make up, and how one path lies to another.
// For threat.ts, which has them from a command: some of a path may not be known.

/** Some of a path that nobody can tell from the command. */
export const UNKNOWN = "\0";
/** Any name, also one that starts with a dot. */
export const ANY = "\uE000";
/** Any name but these: what !(a|b) is in Bash, with this in the place of the !. */
export const BUT = "\uE008";
const NOWHERE = "\uE001";
/** A path that's surely somewhere else. */
export const ELSEWHERE = `/${NOWHERE}`;

/** The signs that stand for other names, when they're only a part of this one. */
const PLAIN: Record<string, string> = { "*": "\uE002", "?": "\uE003", "[": "\uE004" };
const SIGNS = new Map(Object.entries(PLAIN).map(([sign, plain]) => [plain, sign]));
export const literally = (text: string) => text.replace(/[*?[]/g, (c) => PLAIN[c]!);
/** The other way around, for programs that go by the signs in what they're given. */
export const asPattern = (text: string) => text.replace(/[\uE002-\uE004]/g, (c) => SIGNS.get(c)!);

export const isWindows = process.platform === "win32";
const isCaseBlind = isWindows || process.platform === "darwin";
const inCase = (name: string) => (isCaseBlind ? name.toLowerCase() : name);

/** With forward slashes, and without the \\?\ that Windows has for long ones. */
export const plainPath = (path: string) => (isWindows ? path.replace(/\\/g, "/").replace(/^\/{1,2}[?\uE003]\//, "") : path);

type Token = "run" | ((c: string) => boolean);
/** Names with wildcards taken apart, once for all they're compared with. */
const takenApart = new Map<string, { parts: Token[]; least: number }>();
function tokens(glob: string) {
  const before = takenApart.get(glob);
  if (before) return before;
  const parts: Token[] = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    const end = c === "[" ? glob.indexOf("]", i + 2) : -1;
    if (c === "*" || c === UNKNOWN || c === ANY) {
      if (parts.at(-1) !== "run") parts.push("run");
    } else if (c === "?") parts.push(() => true);
    else if (end > 0) {
      const isNot = /[!^]/.test(glob[i + 1]!);
      const set = glob.slice(i + (isNot ? 2 : 1), end);
      const has = (x: string) => {
        for (let k = 0; k < set.length; k++) {
          if (set[k + 1] === "-" && k + 2 < set.length) {
            if (x >= set[k]! && x <= set[k + 2]!) return true;
            k += 2;
          } else if (set[k] === x) return true;
        }
        return false;
      };
      parts.push((x) => has(x) !== isNot);
      i = end;
    } else {
      const own = SIGNS.get(c) ?? c;
      parts.push((x) => x === own);
    }
  }
  const made = { parts, least: parts.filter((p) => p !== "run").length };
  takenApart.set(glob, made);
  return made;
}

/** Whether a name with wildcards is about this name. In time that's never more than the one length times the other. */
export function fits(glob: string, name: string, { hasDots = true, isBlind = false } = {}): boolean {
  if (!hasDots && name.startsWith(".") && /^[*?[\uE008]/.test(glob)) return false;
  if (glob.startsWith(BUT)) return !/^.\(([^]*)\)$/.exec(glob)?.[1]!.split("|").some((g) => fits(g, name, { isBlind }));
  const lower = (text: string) => (isBlind ? text.toLowerCase() : inCase(text));
  const { parts, least } = tokens(lower(glob));
  const text = lower(name);
  if (least > text.length) return false;
  let [p, t, star, from] = [0, 0, -1, 0];
  while (t < text.length) {
    const part = parts[p];
    if (part === "run") [star, from, p] = [p, t, p + 1];
    else if (part?.(text[t]!)) [p, t] = [p + 1, t + 1];
    else if (star >= 0) [p, t] = [star + 1, ++from];
    else return false;
  }
  while (parts[p] === "run") p++;
  return p === parts.length;
}

export const HISTORY = /^\.(git|hg|svn)$/i;
/** What a repository can't do without. The rest in there comes and goes, like a lock. */
const VITAL = ["objects", "refs", "logs", "packed-refs", "HEAD", "config", "modules", "lfs", "store", "wc.db", "pristine"];
export const isVital = (names: string[]) => VITAL.some((v) => fits(names[0]!, v)) && !/(\.lock$|^tmp_)/.test(names.at(-1)!);

/** A place, as the names down to it. Adrift if nobody can tell what's in front of them. */
export interface Spot {
  names: string[];
  isAdrift: boolean;
}

/** How a place lies to a path: above it, the same, or in it. "unknown" if it could be anywhere. */
export type Lies = "above" | "same" | "within" | "unknown" | null;

const isAnything = (name: string) => /^[*?\0\uE000]+$/.test(name);
function along(names: string[], to: string[], hasDots: boolean): Lies {
  for (const [i, name] of names.entries()) {
    if (i === to.length) {
      const rest = names.slice(i);
      // */build is about what's called build, like a search for that name, and not about the folder that * happens to fit.
      if (isAnything(names[i - 1]!) && !rest.every(isAnything)) return null;
      return HISTORY.test(to.at(-1)!) && !isVital(rest) ? null : "within";
    }
    if (name === "**") {
      const rest = names.slice(i + 1);
      if (rest.length === 0) return "above";
      for (let k = i; k < to.length; k++) {
        const lies = along(rest, to.slice(k), hasDots);
        if (lies === "above" || lies === "same") return lies;
      }
      return null;
    }
    if (!fits(name, to[i]!, { hasDots })) return null;
  }
  return names.length === to.length ? "same" : "above";
}

export function lies({ names, isAdrift }: Spot, to: string[], hasDots: boolean): Lies {
  if (!isAdrift) return along(names, to, hasDots);
  if (names.every(isAnything)) return "unknown";
  for (let k = 0; k < to.length; k++) {
    const found = along(names, to.slice(k), hasDots);
    if (found) return found;
  }
  return null;
}
