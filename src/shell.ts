// Takes a command apart the way the shell that runs it does: into pipelines,
// their commands and the words of those. It runs nothing and fills nothing in,
// that's for whoever reads it (threat.ts). What it can't make sense of comes out
// as ordinary words. It never fails, and its time grows with the length only.

import { BUT } from "./places";

export type Shell = "bash" | "powershell" | "cmd";

export type Part =
  | { text: string; isQuoted: boolean }
  /** $name, and what's done to it in ${name...}. */
  | { name: string; change: string }
  /** What another command prints, or a list: $(...), `...`, (...) and @(...). */
  | { run: string }
  /** { ... } in PowerShell. */
  | { block: string };

export interface Word {
  parts: Part[];
  /** As it was typed, without the quotes around it: what a program gets if there's nothing to fill in. */
  text: string;
  /** Comes after a comma, so it belongs with the word before it. PowerShell only. */
  isMore: boolean;
}

export interface Command {
  words: Word[];
  /** What it's given to read: a here-document, or a text after <<<. */
  given?: string;
  /** What gives it something to read: < <(...). */
  from?: string;
  /** The file it reads from. */
  file?: Word;
  /** The file it writes to. */
  to?: Word;
  /** It's a function with this in it, and the word is its name. */
  body?: string;
}

/** Where a here-document ends, and whether that may be indented. `at` is just after the <<. */
function hereDocument(source: string, at: number) {
  const m = /-?[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;|&<>()'"]+))/y;
  m.lastIndex = at;
  const said = m.exec(source);
  return said && { end: said[1] ?? said[2] ?? said[3]!, isIndented: source[at] === "-", next: m.lastIndex };
}

/** What's in a here-document that starts here, and where the command goes on. */
function bodyFrom(source: string, at: number, { end, isIndented }: { end: string; isIndented: boolean }) {
  for (let from = at; from < source.length; ) {
    const stop = source.indexOf("\n", from) < 0 ? source.length : source.indexOf("\n", from);
    const line = source.slice(from, stop).replace(/\r$/, "");
    if ((isIndented ? line.replace(/^\t+/, "") : line) === end) return { body: source.slice(at, from), next: Math.min(stop + 1, source.length) };
    from = stop + 1;
  }
  return { body: source.slice(at), next: source.length };
}

/** Where a string that was opened just before `at` is closed. */
function stringEnd(source: string, at: number, quote: string, shell: Shell): number {
  const escape = quote === "'" || shell === "cmd" ? "" : shell === "bash" ? "\\" : "`";
  for (let i = at; i < source.length; i++) {
    if (source[i] === escape) i++;
    else if (source[i] === quote) return i;
    else if (quote === '"' && shell !== "cmd" && source[i] === "$" && source[i + 1] === "(") i = closing(source, i + 2, ")", shell);
  }
  return source.length;
}

/** Where a bracket that was opened just before `at` is closed. Goes past strings, comments and here-documents, which can have any bracket in them. */
export function closing(source: string, at: number, close: ")" | "}", shell: Shell): number {
  const open = close === ")" ? "(" : "{";
  const escape = shell === "bash" ? "\\" : shell === "cmd" ? "^" : "`";
  const waiting: { end: string; isIndented: boolean }[] = [];
  let depth = 1;
  for (let i = at; i < source.length; i++) {
    const c = source[i];
    if (c === escape) i++;
    else if (c === '"' || (c === "'" && shell !== "cmd")) i = stringEnd(source, i + 1, c, shell);
    else if (c === "#" && /\s/.test(source[i - 1] ?? " ")) i = (source.indexOf("\n", i) < 0 ? source.length : source.indexOf("\n", i)) - 1;
    else if (shell === "bash" && c === "<" && source[i + 1] === "<" && source[i + 2] !== "<") {
      const doc = hereDocument(source, i + 2);
      if (doc) {
        waiting.push(doc);
        i = doc.next - 1;
      } else i++;
    } else if (c === "\n") for (let doc = waiting.shift(); doc; doc = waiting.shift()) i = bodyFrom(source, i + 1, doc).next - 1;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) return i;
  }
  return source.length;
}

/** The pipelines of a command, in order, whatever joins them. */
export function read(source: string, shell: Shell): Command[][] {
  const [isBash, isPower, isCmd] = [shell === "bash", shell === "powershell", shell === "cmd"];
  const escape = isBash ? "\\" : isPower ? "`" : "^";
  const plain = isBash ? /[^\s\\'"$`(){};&|<>#]+/y : isPower ? /[^\s'"$`(){};&|<>#,@]+/y : /[^\s"%^()&|<>]+/y;
  const pipelines: Command[][] = [];
  let pipeline: Command[] = [];
  let command: Command = { words: [] };
  let word: Word | null = null;
  let isMore = false;
  /** The next word is where something is written to or read from. */
  let isRedirect: "" | "in" | "out" | "text" | "other" = "";
  const waiting: { command: Command; end: string; isIndented: boolean }[] = [];
  let i = 0;

  const add = (part: Part, typed: string) => {
    word ??= { parts: [], text: "", isMore };
    const last = word.parts.at(-1);
    if ("text" in part && last && "text" in last && last.isQuoted === part.isQuoted) last.text += part.text;
    else word.parts.push(part);
    word.text += typed;
  };
  const text = (value: string, isQuoted: boolean) => add({ text: value, isQuoted }, value);
  const endWord = () => {
    if (!word) return;
    if (isRedirect === "text") command.given = word.text;
    else if (isRedirect === "out") command.to = word;
    else if (isRedirect === "in") command.file = word;
    else if (!isRedirect) command.words.push(word);
    [word, isMore, isRedirect] = [null, false, ""];
  };
  const endCommand = () => {
    endWord();
    if (command.words.length > 0 || command.given !== undefined) pipeline.push(command);
    [command, isRedirect] = [{ words: [] }, ""];
  };
  const endPipeline = () => {
    endCommand();
    if (pipeline.length > 0) pipelines.push(pipeline);
    pipeline = [];
  };

  /** A function, from just after its { on. */
  const define = () => {
    endWord();
    const end = closing(source, i, "}", shell);
    if (command.words[0]?.text === "function") command.words.shift();
    command.body = source.slice(i, end);
    i = end + 1;
    endPipeline();
  };

  /** Something that's filled in, at a $ or a %. False if it's just that sign. */
  const filled = (to: number) => {
    const isAt = (re: RegExp) => {
      re.lastIndex = i;
      return re.exec(source);
    };
    if (isCmd) {
      const m = isAt(/%(\w+)%|%%?~?(\w)/y);
      if (!m) return false;
      add({ name: m[1] ?? m[2]!, change: "" }, m[0]);
      i += m[0].length;
      return true;
    }
    if (source[i + 1] === "(") {
      const end = Math.min(closing(source, i + 2, ")", shell), to);
      const isSum = isBash && source[i + 2] === "(";
      add(isSum ? { name: "", change: "" } : { run: source.slice(i + 2, end) }, source.slice(i, end + 1));
      i = end + 1;
      return true;
    }
    const m = isAt(/\$(?:\{([#!]?)((?:env|global|script|local):\w+|\w+|[@*#?$!-])((?:\[[^\]\n]*\])?[^}\n]*)\}|((?:env|global|script|local):\w+|\w+|[@*#?$!-]))/iy);
    if (!m) return false;
    // ${#x} is a length, ${!x} a name that's in another one.
    const name = m[1] ? "" : (m[2] ?? (isBash && /^\d/.test(m[4]!) ? m[4]![0]! : isBash ? m[4]!.replace(/:.*/, "") : m[4]!));
    const length = m[4] !== undefined && !m[1] ? 1 + name.length : m[0].length;
    add({ name, change: m[3] ?? "" }, source.slice(i, i + length));
    i += length;
    return true;
  };

  /** A string in double quotes, from just after the first one. */
  const string = () => {
    const end = stringEnd(source, i, '"', shell);
    text("", true);
    while (i < end) {
      const c = source[i]!;
      if (c === escape && !isCmd) {
        const next = source[i + 1] ?? "";
        const isKept = isBash && !/["$`\\\n]/.test(next);
        if (next !== "\n") text(isKept ? c + next : next, true);
        i += 2;
      } else if (c === (isCmd ? "%" : "$") && filled(end)) continue;
      else if (isBash && c === "`") {
        const stop = source.indexOf("`", i + 1);
        const to = stop < 0 || stop > end ? end : stop;
        add({ run: source.slice(i + 1, to) }, source.slice(i, to + 1));
        i = to + 1;
      } else {
        let to = i + 1;
        while (to < end && !/[\\`$%^]/.test(source[to]!)) to++;
        text(source.slice(i, to), true);
        i = to;
      }
    }
    i = end + 1;
  };

  while (i < source.length) {
    const c = source[i]!;
    const next = source[i + 1];
    plain.lastIndex = i;
    const run = plain.exec(source)?.[0];
    if (run) {
      text(run, false);
      i += run.length;
    } else if (c === escape && next === "\n") i += 2;
    else if (c === escape && next === "\r" && source[i + 2] === "\n") i += 3;
    else if (c === "\n") {
      // After a | the command goes on.
      if (word || command.words.length > 0 || pipeline.length === 0) endPipeline();
      i++;
      for (let doc = waiting.shift(); doc; doc = waiting.shift()) {
        const { body, next: after } = bodyFrom(source, i, doc);
        doc.command.given = body;
        i = after;
      }
    } else if (/\s/.test(c)) {
      endWord();
      i++;
    } else if (c === escape) {
      text(next ?? "", true);
      i += 2;
    } else if (c === "'" && !isCmd) {
      const end = stringEnd(source, ++i, "'", shell);
      text(source.slice(i, end), true);
      i = end + 1;
    } else if (c === '"') {
      i++;
      string();
    } else if (c === "@" && isPower && /['"]/.test(next ?? "") && /^\r?\n/.test(source.slice(i + 2, i + 4))) {
      // A here-string.
      const end = source.indexOf(`\n${next}@`, i + 2);
      text(source.slice(i + 3, end < 0 ? source.length : end), true);
      i = end < 0 ? source.length : end + 3;
    } else if (c === "@" && isPower && next === "(") i++;
    else if ((c === "$" && !isCmd) || (c === "%" && isCmd)) {
      if (isBash && (next === "'" || next === '"')) i++;
      else if (!filled(source.length)) text(source[i++]!, false);
    } else if (isBash && c === "`") {
      const end = source.indexOf("`", i + 1);
      const to = end < 0 ? source.length : end;
      add({ run: source.slice(i + 1, to) }, source.slice(i, to + 1));
      i = to + 1;
    } else if (c === "(") {
      const last = word as Word | null;
      const isStart = !last && command.words.length === 0;
      // In PowerShell it's a value anywhere, and after a . or a :: what's given to a method.
      const isValue = isPower || isStart || last?.text.endsWith("=");
      if (isPower && last && !/[.:]\w+$/.test(last.text)) endWord();
      const before = last?.parts.at(-1);
      if (isBash && before && "text" in before && !before.isQuoted && /[!?*+@]$/.test(before.text)) {
        // !(a|b) is any name but those. For the others that are like it, any name will do.
        const end = closing(source, i + 1, ")", shell);
        const isWhole = /(^|\/)!$/.test(before.text) && /^([\s;&|)/]|$)/.test(source.slice(end + 1, end + 2));
        before.text = before.text.slice(0, -1) + (isWhole ? `${BUT}(${source.slice(i + 1, end)})` : "*");
        last!.text += source.slice(i, end + 1);
        i = end + 1;
        continue;
      }
      const isNamed = isBash && last && (command.words.length === 0 || command.words[0]!.text === "function");
      const start = isNamed ? /\(\s*\)\s*\{/y : null;
      if (start) start.lastIndex = i;
      if (start?.test(source)) {
        i = start.lastIndex;
        define();
        continue;
      }
      if (!isValue) {
        endWord();
        i++;
        continue;
      }
      const end = closing(source, i + 1, ")", shell);
      add({ run: source.slice(i + 1, end) }, source.slice(i, end + 1));
      i = end + 1;
    } else if (c === "{" && isPower) {
      // @{ a = "b" } is one thing, a table.
      if ((word as Word | null)?.text !== "@") endWord();
      const end = closing(source, i + 1, "}", shell);
      add({ block: source.slice(i + 1, end) }, source.slice(i, end + 1));
      endWord();
      i = end + 1;
    } else if (c === ")" || (c === "}" && isPower)) {
      endPipeline();
      i++;
    } else if (isBash && c === "{" && !word && command.words.length === 2 && command.words[0]!.text === "function") {
      i++;
      define();
    } else if (c === "{" || c === "}") {
      text(c, false);
      i++;
    } else if (c === ",") {
      endWord();
      isMore = true;
      i++;
    } else if (c === ";" && !isCmd) {
      endPipeline();
      i++;
    } else if (c === "|") {
      if (next === "|") endPipeline();
      else endCommand();
      i += next === "|" || next === "&" ? 2 : 1;
    } else if (c === "&" && next === ">") {
      endWord();
      i++;
    } else if (c === "&") {
      // PowerShell calls a program with it.
      if (!isPower || next === "&" || word || command.words.length > 0) endPipeline();
      i += next === "&" ? 2 : 1;
    } else if (c === "<" || c === ">") {
      // 2> says which output, it isn't a word.
      const isOther = /^([02-9]|\*)$/.test((word as Word | null)?.text ?? "");
      if (word && /^(\d+|\*)$/.test((word as Word).text)) word = null;
      endWord();
      if (isBash && next === "(") {
        const end = closing(source, i + 2, ")", shell);
        if (isRedirect === "in") [command.from, isRedirect] = [source.slice(i + 2, end), ""];
        else add({ run: source.slice(i + 2, end) }, source.slice(i, end + 1));
        i = end + 1;
      } else if (isBash && c === "<" && next === "<" && source[i + 2] === "<") {
        isRedirect = "text";
        i += 3;
      } else if (isBash && c === "<" && next === "<") {
        const doc = hereDocument(source, i + 2);
        if (doc) waiting.push({ command, ...doc });
        i = doc ? doc.next : i + 2;
      } else {
        isRedirect = c === "<" ? "in" : isOther ? "other" : "out";
        i += next === ">" || next === "|" || next === "&" ? 2 : 1;
        if (source[i] === "&") i++;
      }
    } else if (c === "#" && !word) {
      const end = source.indexOf("\n", i);
      i = end < 0 ? source.length : end;
    } else {
      text(c, false);
      i++;
    }
  }
  endPipeline();
  return pipelines;
}
