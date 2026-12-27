// What a few lines of Python, JavaScript, Ruby or PHP in a command delete, going by
// the names in it (threat.ts). It doesn't run or really understand them. It finds the
// calls that delete, and follows what they're given as far as that's written there:
// a text, a path that's put together, a list, or a name for one of those.

import { ELSEWHERE, UNKNOWN } from "./places";

const DELETING = /(?:\b(?:rmtree|rmSync|rmdirSync|unlinkSync|removeSync|emptyDir(?:Sync)?|rm_rf|rm_r|rm_f|remove_dir_all|remove_file|removedirs|RemoveAll|rimraf|unlink|rmdir|rm)|\b(?:os|fs)\.remove|(?:\.|::)Delete)\b(?=\s*(?:\(|["'\w$@[]))/g;
/** These take folders with all that's in them. */
const DELETING_ALL = /\b(?:rmtree|rmSync|rm_rf|rm_r|rm|remove_dir_all|RemoveAll|rimraf|emptyDir(?:Sync)?|removeSync)\b/;
const STRING = /"([^"\\\n]*(?:\\.[^"\\\n]*)*)"|'([^'\\\n]*(?:\\.[^'\\\n]*)*)'|`([^`]*)`/;
/** What the functions that delete are in: fs.rmSync(x) deletes x, and x.unlink() too. */
const MODULES = /^(fs|fsp|fse|promises|os|shutil|FileUtils|File|Dir|Deno|Bun|path)$/;
/** These only put a path together. */
const PATHS = /^(?:(?:path|os\.path|posixpath|pathlib|nodePath)\.)?(?:join|resolve|normalize|abspath|realpath|expanduser|Path|PurePath|str|String)$/;
const TEMPORARY = /\b(mkdtemp|mkdtempSync|gettempdir|tmpdir|TemporaryDirectory|NamedTemporaryFile|mktmpdir|mktemp|tempnam|sys_get_temp_dir)\b/;
const WORKING = /^(process\.cwd|os\.getcwd|Path\.cwd|pathlib\.Path\.cwd|Deno\.cwd|Dir\.pwd|getcwd)$/;

interface Text {
  from: number;
  to: number;
  text: string;
}
export interface Deleted {
  /** What it could delete. */
  paths: string[];
  /** Folders with all that's in them, and not only files. */
  isAll: boolean;
  /** That's all from the code itself. Otherwise what it's called with could be deleted too. */
  isSure: boolean;
}

export const textsIn = (code: string): Text[] =>
  [...code.matchAll(new RegExp(STRING, "g"))].map((m) => ({ from: m.index, to: m.index + m[0].length, text: (m[1] ?? m[2] ?? m[3]!).replace(/\\\\/g, "\\").replace(/\$\{[^}]*\}|#\{[^}]*\}/g, UNKNOWN) }));

/** From here up to one of these, or the end of the brackets it's in. */
function upTo(code: string, from: number, stops: string) {
  const string = new RegExp(STRING, "y");
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    string.lastIndex = i;
    const m = /["'`]/.test(code[i]!) && string.exec(code);
    if (m) i += m[0].length - 1;
    else if (depth === 0 && (stops.includes(code[i]!) || (code[i] === "/" && code[i + 1] === "/"))) return code.slice(from, i);
    else if (/[([{]/.test(code[i]!)) depth++;
    else if (/[)\]}]/.test(code[i]!) && --depth < 0) return code.slice(from, i);
  }
  return code.slice(from);
}
/** a, b(c, d), e as those three. */
export function atCommas(code: string) {
  const all: string[] = [];
  for (let i = 0; i <= code.length; ) {
    const one = upTo(code, i, ",");
    all.push(one);
    i += one.length + 1;
  }
  return all.filter((one) => one.trim());
}

/** What something in the code comes to, all it could be. Null if there's no telling. */
function comesTo(code: string, expression: string, by: string[] = [], depth = 0): string[] | null {
  const said = expression.trim();
  if (!said || depth > 6 || said.length > 5_000) return null;
  if (TEMPORARY.test(said)) return [ELSEWHERE];
  if (/^[[(]/.test(said) && upTo(said, 1, "").length === said.length - 2) {
    const each = atCommas(said.slice(1, -1)).map((one) => comesTo(code, one, by, depth + 1));
    return each.length > 0 && each.length <= 100 && each.every((e) => e !== null) ? each.flat() : null;
  }
  const token = new RegExp(`\\s+|[rbfu]{0,2}(?:${STRING.source})|[\\w$]+(?:\\.[\\w$]+)*|[(),/+]`, "y");
  const pieces: string[][] = [];
  for (let i = 0; i < said.length; i = token.lastIndex) {
    token.lastIndex = i;
    const one = token.exec(said)?.[0];
    if (one === undefined) return null;
    if (/^[rbfu]{0,2}["'`]/.test(one)) {
      const { text } = textsIn(one)[0]!;
      pieces.push([/^[rb]?f/.test(one) ? text.replace(/\{[^}]*\}/g, UNKNOWN) : text]);
    } else if (/^[\w$]/.test(one)) {
      const isCall = /^\s*\(/.test(said.slice(i + one.length));
      if (isCall && WORKING.test(one)) pieces.push(["."]);
      else if (isCall && !PATHS.test(one)) return null;
      else if (/^(__dirname|__file__)$/.test(one)) pieces.push([UNKNOWN]);
      else if (!isCall) {
        const known = one.includes(".") ? null : named(code, one, by);
        if (!known) return null;
        pieces.push(known);
      }
    }
  }
  if (pieces.length === 0) return null;
  const between = /\+/.test(said.replace(new RegExp(STRING, "g"), "")) ? "" : "/";
  const all = pieces.reduce((before, each) => (before.length * each.length > 100 ? [UNKNOWN] : before.flatMap((b) => each.map((e) => (/^([a-z]:)?[\\/]/i.test(e) && between ? e : b + between + e)))));
  return all.every((a) => a === UNKNOWN) ? null : all;
}

/** What a name stands for, wherever it's given something. `by` is the names that led here. */
function named(code: string, name: string, by: string[] = []): string[] | null {
  if (!/^\$?[A-Za-z_]\w*$/.test(name) || by.includes(name) || by.length > 5) return null;
  const to = [...by, name];
  const own = name.replace("$", "\\$");
  // What a function is given can be anything, and so can what something's added to.
  if (new RegExp(`\\b(?:def|function|fn|lambda)\\b[^\\n{:]*[(,\\s]${own}\\b|(?<![\\w$.])${own}\\s*(?:\\)\\s*)?=>|\\([^()\\n]*(?<![\\w$.])${own}\\b[^()\\n]*\\)\\s*=>|\\|\\s*${own}\\s*\\||(?<![\\w$.])${own}\\s*[-+/|]=`).test(code)) return null;
  const all: (string[] | null)[] = [];
  for (const m of code.matchAll(new RegExp(`(?<![\\w$.])${own}\\s*(?::\\s*[\\w.<>[\\]]+\\s*)?=(?![=>])`, "g"))) all.push(comesTo(code, upTo(code, m.index + m[0].length, ",;\n#"), to));
  for (const m of code.matchAll(new RegExp(`\\bfor\\s*(?:await\\s*)?\\(?\\s*(?:(?:const|let|var)\\s+)?${own}\\s+(?:in|of)\\s+`, "g"))) all.push(comesTo(code, upTo(code, m.index + m[0].length, ":{\n"), to));
  for (const m of code.matchAll(new RegExp(`\\bwith\\s+([^\\n]*?)\\s+as\\s+${own}\\b`, "g"))) all.push(comesTo(code, m[1]!, to));
  return all.length > 0 && all.every((a) => a !== null) ? [...new Set(all.flat())] : null;
}

/** What each call that deletes is given, if that can be told: rmtree("x"), Path("x").unlink(), rm_rf "x", rmSync(out) */
function givenTo(code: string, call: { index: number; 0: string }, texts: Text[]): string[] | null {
  const end = call.index + call[0].length;
  const front = code.slice(0, call.index);
  const owner = /(?:^|[^\w$.)])([\w$]+)\s*\.\s*$/.exec(front.slice(-200))?.[1];
  if (owner && !MODULES.test(owner)) return named(code, owner);
  const before = texts.findLast((t) => t.to <= call.index);
  if (before && /^\s*\)\s*\.?$/.test(front.slice(before.to)) && !/\b(require|import)\s*\(\s*$/.test(front.slice(0, before.from))) return [before.text];
  const isOpen = /^\s*\(/.exec(code.slice(end, end + 20));
  if (isOpen) return comesTo(code, upTo(code, end + isOpen[0].length, ","));
  const next = texts.find((t) => t.from >= end);
  return next && /^\s*$/.test(code.slice(end, next.from)) ? [next.text] : null;
}

// Paths that are named to spare them:
// if x != "a", if x not in ["a", "b"], if (!["a"].includes(x)), if x == "a": continue
const LISTED = `(?:\\s*["'][^"'\\n]*["']\\s*,)*\\s*$`;
const UNLIKE = new RegExp(`(?:!==?|\\bnot\\s+in\\s*[[({]?|![[])${LISTED}`);
const LIKE = new RegExp(`(?:===?|\\bin\\s*[[({]|\\(\\s*[[]|\\b(?:el)?if)${LISTED}`);
const PASSED_BY = /^["'\s,\])}]*(?:[^\n;{]*[:){]\s*)?(?:continue|return|pass|break|\w+\.(?:remove|splice|delete|discard)\()/;
function isSpared(code: string, { from, to }: Text) {
  const front = code.slice(Math.max(0, from - 300), from);
  return UNLIKE.test(front) || (LIKE.test(front) && PASSED_BY.test(code.slice(to, to + 300).replace(/^(?:\s*,\s*["'][^"'\n]*["'])*/, ""))) || /\b(?!os\b|fs\b)\w+\.(remove|discard)\(\s*$/.test(front);
}

export function deletedIn(code: string): Deleted | null {
  const calls = [...code.matchAll(DELETING)];
  if (calls.length === 0) return null;
  const texts = textsIn(code);
  const isAll = calls.some((c) => DELETING_ALL.test(c[0]));
  const given = calls.map((c) => givenTo(code, c, texts));
  if (given.every((g) => g !== null)) return { paths: given.flat(), isAll, isSure: true };
  // Otherwise any path in there could be it.
  return { paths: texts.filter((t) => /[^./\\*\0\s]/.test(t.text) && !t.text.includes("\n") && !isSpared(code, t)).map((t) => t.text), isAll, isSure: false };
}

/** Commands that code runs: execSync("rm -rf x") and subprocess.run(["rm", "-rf", "x"]) */
export const commandsIn = (code: string, isKnown: (program: string) => boolean): string[] => [
  ...textsIn(code).flatMap(({ text }) => (/\S\s+\S/.test(text) && isKnown(text.trim().split(/\s/)[0]!) ? [text] : [])),
  ...[...code.matchAll(/["']([\w./-]+)["']\s*,\s*\[?\s*((?:["'][^"'\n]*["']\s*(?:,\s*)?)+)\]/g)].flatMap((m) => (isKnown(m[1]!) ? [`${m[1]} ${m[2]!.replace(/,/g, " ")}`] : [])),
];
