// Moving and renaming files in an AI folder: what an AI asked for, turned into which
// file goes where. Everything that could go wrong is looked for first, because all of
// it is done at once or nothing is. Nothing here needs Node, or does anything.

import { newest, type FolderFile } from "./ai-folder";
import { isInside, plural, Problem } from "./look";
import { safePath } from "./upload";

export interface Move {
  from: string;
  to: string;
}
export type Step = { file: FolderFile; to: string; base: string | null };

/** What Pail moves in one go. */
export const MOST_MOVES = 500;

const nameIn = (path: string) => path.slice(path.lastIndexOf("/") + 1);
/** Most computers take these for the same name, and could only have one of the two. */
const alike = (path: string) => path.normalize("NFC").toLowerCase();
const above = (path: string) => path.split("/").slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join("/"));

/** `all` is every version of everything there, from new to old. A `Problem` says what to do about the first thing that doesn't fit. */
export function planMoves(all: readonly FolderFile[], moves: readonly Move[]): Step[] {
  const there = newest(all);
  const byPath = new Map(there.map((f) => [f.path, f]));
  const going = new Map<string, string>();
  for (const { from: said, to: wanted } of moves) {
    const from = safePath(said);
    if (!from) throw new Problem("What should be moved? Give a path in the folder, like plans/launch.md, or a folder in it.");
    const isInto = /[\\/]\s*$/.test(wanted);
    const place = safePath(wanted);
    if (!place && !isInto) throw new Problem(`Where should ${from} go? Give its new path, or a folder with a / at the end.`);
    const to = isInto ? [place, nameIn(from)].filter(Boolean).join("/") : place!;
    const file = /[\\/]\s*$/.test(said) ? undefined : byPath.get(from);
    const files = file ? [file] : there.filter((f) => f.path.startsWith(`${from}/`)).sort((a, b) => (a.path < b.path ? -1 : 1));
    if (files.length === 0) {
      const near = there.filter((f) => nameIn(f.path).toLowerCase() === nameIn(from).toLowerCase()).slice(0, 5);
      throw new Problem(`There's no ${from} in the folder, so nothing is moved.${near.length ? ` Did you mean ${near.map((f) => f.path).join(" or ")}?` : ""}`);
    }
    if (!file && isInside(to, from) && to !== from) throw new Problem(`${from} can't go into itself, so nothing is moved.`);
    for (const f of files) {
      if (f.archived) throw new Problem(`${f.path} is in deep archive, so nothing is moved. Its owner has to bring it back up in Pail first, which takes hours.`);
      if (going.has(f.path)) throw new Problem(`${f.path} can only go to one place, so nothing is moved.`);
      going.set(f.path, file ? to : `${to}${f.path.slice(from.length)}`);
    }
  }
  if (going.size > MOST_MOVES) throw new Problem(`That's ${plural(going.size)}, and at most ${MOST_MOVES} can be moved at once, so nothing is moved. Do it in parts: a folder in it at a time.`);

  // How it would be then.
  const stay = there.filter((f) => !going.has(f.path)).map((f) => f.path);
  const then = new Map(stay.map((p) => [alike(p), p]));
  for (const [from, to] of going) {
    if (from === to) throw new Problem(`${from} is there already, so nothing is moved.`);
    if (going.has(to)) throw new Problem(`${to} is being moved away itself, so nothing is moved. Move that one first, and then ${from}.`);
    const taken = then.get(alike(to));
    if (taken !== undefined) throw new Problem(`${taken} is there already${stay.includes(taken) ? "" : " by then"}, so nothing is moved. Choose another name for ${from}, or move that one away first.`);
    then.set(alike(to), to);
  }
  const folders = new Map([...then.values()].flatMap((p) => above(p).map((f) => [alike(f), f])));
  for (const [from, to] of going) {
    const folder = folders.get(alike(to));
    if (folder !== undefined) throw new Problem(`${folder} is a folder, so nothing is moved. To put ${from} in it, say ${folder}/ with a / at the end.`);
    const file = above(to).find((f) => then.has(alike(f)));
    if (file) throw new Problem(`${then.get(alike(file))} is a file, so nothing can go into it, and nothing is moved.`);
  }
  // Over what says that something was taken away there, if there's that.
  const last = new Map(all.toReversed().map((f) => [f.path, f.id]));
  return [...going].map(([from, to]) => ({ file: byPath.get(from)!, to, base: last.get(to) ?? null }));
}

/** What to tell whoever asked, if somebody else was first. */
export const CHANGED_MEANWHILE = "Somebody changed one of these at this very moment, so nothing is moved. List the files to see how they are now, and try again.";

export function sayMoved(steps: readonly Step[], keepDays: number) {
  const shown = steps.slice(0, 50).map((s) => `${s.file.path} is now ${s.to}`);
  if (steps.length > shown.length) shown.push(`and ${steps.length - shown.length} more`);
  return `Moved ${plural(steps.length)}.\n${shown.join("\n")}\nTo undo it, move ${steps.length === 1 ? "it" : "them"} back. Until ${keepDays} days from now ${steps.length === 1 ? "it takes" : "they take"} up room at both places.`;
}
