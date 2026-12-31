// Putting two people's changes to one text together. On the computer (sync.ts) and in Pail's web app.

import { diff3Merge } from "node-diff3";

/**
 * A text with what two people changed in it since `base`, or null if they changed the
 * same lines. What both only added in the same place, like the next line of a diary, is kept
 * one after the other, theirs first.
 */
export function together(base: string, mine: string, theirs: string): string | null {
  const lines = (text: string) => text.split(/(?<=\n)/);
  // The lines between --- at the top mean something together, so two halves of them don't.
  const top = /^---\r?\n[\s\S]*?\n---\r?(\n|$)/.exec(theirs)?.[0].length ?? 0;
  let out = "";
  for (const part of diff3Merge(lines(mine), lines(base), lines(theirs), { excludeFalseConflicts: true })) {
    if (part.ok) {
      out += part.ok.join("");
      continue;
    }
    const { a, o, b } = part.conflict!;
    if (o.length > 0 || out.length < top) return null;
    for (const added of [b, a]) out += (out && !out.endsWith("\n") ? "\n" : "") + added.join("");
  }
  return out;
}
