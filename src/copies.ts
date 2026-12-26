// Copies of folders on this computer, kept in Pail with a token that only adds:
// saving one, checking it, and which ones save themselves.

import { hostname } from "node:os";
import { resolve } from "node:path";
import { protectedFolders, protectedPath, server, setProtected, uploadToken, type ProtectedFolder } from "./config";
import { toPosix } from "./folder";
import { home, plural, utc } from "./files";
import { alone, checkFolder, depositFolder } from "./save";

/** "LAPTOP/Users/Sam/Photos": two folders that share a last name, or two computers, never mix. */
export const defaultName = (folder: string, host = hostname()) => `${host}/${toPosix(resolve(folder)).replace(/^([A-Za-z]):/, "$1").replace(/^\/+/, "")}`;

export interface Outcome {
  text: string;
  allSaved: boolean;
}

export async function check(folder: string, name?: string): Promise<Outcome> {
  const path = resolve(home(folder));
  const r = await checkFolder({ folder: path, token: await uploadToken(), prefix: name ?? defaultName(path) });
  const missing = [...r.unsaved, ...r.unreadable.map((u) => `${u.path} (can't be read: ${u.reason})`)];
  if (missing.length === 0) return { allSaved: true, text: `All ${plural(r.files)} in ${path} are saved in Pail${r.savedAt ? `, last on ${utc(new Date(r.savedAt))}` : ""}.` };
  const shown = missing.slice(0, 20).map((p) => `  ${p}`);
  if (missing.length > shown.length) shown.push(`  and ${plural(missing.length - shown.length)} more`);
  return { allSaved: false, text: `${plural(missing.length)} of ${plural(r.files + r.unreadable.length)} in ${path} ${missing.length === 1 ? "isn't" : "aren't"} saved in Pail:\n${shown.join("\n")}` };
}

export async function save(folder: string, name?: string, onProgress: (line: string) => void = () => {}): Promise<Outcome & { uploaded: number }> {
  const path = resolve(home(folder));
  const problems: string[] = [];
  const r = await depositFolder({
    folder: path,
    token: await uploadToken(),
    baseUrl: server(),
    prefix: name ?? defaultName(path),
    progress: (e) => {
      if (e.type === "checked" && e.fresh > 0) onProgress(`Sending ${plural(e.fresh)}, ${plural(e.unchanged)} already saved`);
      if (e.type === "uploaded") onProgress(`${e.files} of ${e.of}`);
      if (e.type === "failed") problems.push(`  ${e.path}: ${e.reason}`);
    },
  });
  if (r.scanned === 0 && r.failed === 0) return { uploaded: 0, allSaved: true, text: `There are no files in ${path}, so there was nothing to save.` };
  const lines = [`Saved ${plural(r.uploaded)} from ${path}. ${plural(r.unchanged)} had been saved already.`];
  if (r.failed > 0) lines.push(`${plural(r.failed)} NOT saved${r.stopped ? `: ${r.stopped}` : ":"}`, ...problems.slice(0, 20));
  return { uploaded: r.uploaded, allSaved: r.failed === 0, text: lines.join("\n") };
}

/** One change at a time, so two AIs that each choose a folder don't lose one. */
const changeProtected = (change: (all: ProtectedFolder[]) => ProtectedFolder[]) => alone(protectedPath(), async () => setProtected(change(await protectedFolders())));

/** Saves a folder now, and from now on by itself. */
export async function protect(folder: string, name?: string, onProgress?: (line: string) => void): Promise<Outcome> {
  const path = resolve(home(folder));
  const r = await save(path, name, onProgress);
  await changeProtected((all) => [...all.filter((p) => p.folder !== path), { folder: path, name: name ?? defaultName(path) }]);
  return { ...r, text: `${r.text}\nFrom now on the Pail plugin in Claude Code saves what changes in it by itself: when a session starts, and before a command that could delete or change its files. Anywhere else, save it with: pailsafe save` };
}

export async function unprotect(folder: string) {
  const path = resolve(home(folder));
  if (!(await protectedFolders()).some((p) => p.folder === path)) return `${path} wasn't being saved by itself.`;
  await changeProtected((all) => all.filter((p) => p.folder !== path));
  return `${path} isn't saved by itself any more. What's in Pail stays there.`;
}
