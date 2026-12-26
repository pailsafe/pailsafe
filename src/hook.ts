// What the Claude Code plugin runs around an AI's work. When a session starts it
// saves the folders their owner chose. Before a command that could delete or
// rewrite something in one of them, it saves what has changed, so whatever the
// command does, the files as they were a moment before are in Pail. If that copy
// can't be made, the owner is asked before the command runs. It never says yes to
// a command by itself, and with no folders chosen it does nothing at all.
//
// Each save runs as a program of its own. A command can't be held up for as long as
// a big upload takes, and one that's cut off halfway starts from nothing the next
// time, so the save goes on after this has stopped waiting for it.

import { spawn } from "node:child_process";
import { stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { protectedFolders, uploadToken, type ProtectedFolder } from "./config";
import { save } from "./copies";
import { pause } from "./keep";
import { pickUp, sendWhenQuiet, writeDown, type SessionInput } from "./notes";
import { beingSaved, defaultStatePath, lastSaved } from "./save";

interface HookInput extends SessionInput {
  tool_name?: string;
  tool_input?: { command?: string; file_path?: string; notebook_path?: string };
}

/** Commands whose point is to delete, move or overwrite. Too many is fine: one that isn't costs a quick check. */
const DESTRUCTIVE = [
  /(^|[\s;&|(){}`"'/\\])(rm|rmdir|unlink|shred|trash|trash-put|mv|dd|truncate|del|erase|rd|ri|move|mi|ren|rni|rimraf)(\.exe)?(?=$|[\s;&|)"'`])/i,
  /\b(remove|move|rename|clear)-(item|content)\b/i,
  /\bfind\b[\s\S]*\s-(delete|exec|execdir|ok)\b/i,
  /\bxargs\b/i,
  /\brsync\b[\s\S]*--(delete|remove-source)/i,
  /\brobocopy\b[\s\S]*\/(mir|purge|mov|move)\b/i,
  /\brclone\s+(sync|move|delete|purge)/i,
  /\bgit\b[\s\S]*\b(clean|reset|checkout|restore|switch|stash|rm)\b/i,
  /\b(sed|perl|ruby)\b[^|;&]*\s-\w*i/,
  /\b(rmtree|rmSync|rmdirSync|unlinkSync|removedirs|os\.remove|fs\.rm|shutil\.move)\b|\.(unlink|delete)\(/i,
];
const READS = new Set("ls dir cat type head tail less more wc grep egrep fgrep rg ag find fd tree pwd cd echo printf date whoami which where file stat du df ps uname true sleep get-childitem get-content select-string get-item test-path get-location measure-object".split(" "));

/** How a command could matter to files: not at all, maybe, or by its nature. */
export function risk(command: string): "none" | "some" | "high" {
  if (DESTRUCTIVE.some((p) => p.test(command))) return "high";
  const parts = command.split(/[;&|\n]+/).map((p) => p.trim()).filter(Boolean);
  return !command.includes(">") && parts.every((p) => READS.has(p.split(/\s/)[0]!.toLowerCase())) ? "none" : "some";
}

const inside = (child: string, parent: string) => {
  const r = relative(parent, child);
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
};
const slashes = (s: string) => s.replace(/[\\/]+/g, "/").toLowerCase();

/** Whether a command could reach a folder: it runs in or above it, or mentions it, or somewhere above it. */
export function reaches(command: string, cwd: string, folder: string) {
  if (inside(cwd, folder) || inside(folder, cwd)) return true;
  const said = slashes(command);
  if (said.includes(basename(folder).toLowerCase())) return true;
  if (/~|\$home|\$\{home|\$env:userprofile|%userprofile%/i.test(command) && inside(folder, homedir())) return true;
  // However it goes up from here, it can't get further than this.
  const up = command.split(/[\s"'\`;|&()=\\/]+/).filter((w) => w === "..").length;
  if (up > 0 && inside(folder, resolve(cwd, ...Array<string>(up).fill("..")))) return true;
  // C:\Users\Sam\Photos is also /c/Users/Sam/Photos in Git Bash, and /c/Users/Sam/Ph* gets there too.
  const words = said.split(/[\s"'\`;|&()=]+/).map((w) => w.replace(/^\/([a-z])(?=\/|$)/, "$1:").replace(/\/[^/]*[*?[{].*$/, "").replace(/\/$/, ""));
  const path = slashes(folder);
  return words.some((w) => /^([a-z]:|\/)/.test(w) && (path === w || path.startsWith(`${w}/`)));
}

/** A command that only might matter can count on a copy this recent, and gets the next one started, once, when there isn't one. */
const RECENT_MS = 10 * 60 * 1000;
/** After this, the owner decides whether to wait for the copy. For all the folders together: Claude Code stops waiting for this at 150 seconds. */
const PATIENCE_MS = Number(process.env.PAIL_HOOK_PATIENCE_MS ?? 100_000);
/** How long a command that only might matter is held up. Most copies are made in less. */
const MOMENT_MS = Math.min(5_000, PATIENCE_MS);

const say = (output: object) => new Promise<void>((done) => process.stdout.write(`${JSON.stringify(output)}\n`, () => done()));

interface Saved {
  allSaved: boolean;
  uploaded: number;
  text: string;
}

/** The other end of `saveApart`: saves one folder, and says how it's going for as long as anyone listens. */
async function saveAndTell(folder: string, name: string) {
  process.stdout.on("error", () => {});
  const tell = (line: { progress: string }) => void say(line);
  await say(await save(folder, name, (progress) => tell({ progress })).catch((err: unknown) => ({ allSaved: false, uploaded: 0, text: err instanceof Error ? err.message : String(err) })));
}

/** Saves a folder in a program of its own, and waits for it until then. Null if it's still going. */
async function saveApart({ folder, name }: ProtectedFolder, until: number): Promise<Saved | { still: string }> {
  while (await beingSaved(folder)) {
    if (Date.now() >= until) return { still: "" };
    await pause(200);
  }
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "hook", "save", folder, name], { detached: true, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  let still = "";
  const over = new Promise<Saved>((done) => {
    const failed = (text: string) => done({ allSaved: false, uploaded: 0, text });
    child.on("error", (err) => failed(err.message));
    child.on("close", () => failed("Saving it stopped halfway."));
    createInterface({ input: child.stdout }).on("line", (line) => {
      const said = JSON.parse(line) as { progress: string } | Saved;
      if ("progress" in said) still = said.progress;
      else done(said);
    });
  });
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((done) => (timer = setTimeout(() => done(null), Math.max(0, until - Date.now()))));
  const r = await Promise.race([over, late]);
  clearTimeout(timer);
  child.unref();
  return r ?? { still };
}

const triedPath = async (folder: string) => `${await defaultStatePath(folder)}.tried`;
/** Saved, being saved, or tried not long ago. */
async function recentlySeenTo(folder: string) {
  const saved = await lastSaved({ folder, token: await uploadToken().catch(() => "") }).catch(() => null);
  const tried = (await stat(await triedPath(folder)).catch(() => null))?.mtimeMs ?? 0;
  return Date.now() - Math.max(saved?.getTime() ?? 0, tried) < RECENT_MS || beingSaved(folder);
}
const isThere = async (folder: string) => (await stat(folder).catch(() => null)) !== null;

async function beforeTool(input: HookInput, folders: ProtectedFolder[]) {
  const cwd = resolve(input.cwd ?? ".");
  const path = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  const command = input.tool_input?.command ?? "";
  const level = path ? "some" : risk(command);
  if (level === "none") return;
  const until = Date.now() + (level === "high" ? PATIENCE_MS : MOMENT_MS);
  const at: ProtectedFolder[] = [];
  for (const f of folders) {
    if (!(path ? inside(resolve(cwd, path), f.folder) : reaches(command, cwd, f.folder))) continue;
    // Gone, or on a drive that isn't plugged in: there's nothing to save, and the start of a session is when that's said.
    if (!(await isThere(f.folder))) continue;
    if (level === "some") {
      if (await recentlySeenTo(f.folder)) continue;
      await writeFile(await triedPath(f.folder), "").catch(() => {});
    }
    at.push(f);
  }
  const results = await Promise.all(at.map(async (f) => ({ folder: f.folder, r: await saveApart(f, until) })));
  const unsaved = results.filter(({ r }) => !("allSaved" in r && r.allSaved));
  // Something that only might touch the files isn't worth stopping for.
  if (unsaved.length > 0 && level === "high") {
    const why = unsaved.map(({ r }) => ("still" in r ? `Pail is still saving it${/ of /.test(r.still) ? ` (${r.still} files so far)` : ""}, and goes on while you decide.` : r.text));
    return say({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: `This command could change files in ${unsaved.map((u) => u.folder).join(" and ")}, and Pail doesn't have a copy of all of them yet. ${why.join(" ")}` } });
  }
  const saved = results.flatMap(({ r }) => ("allSaved" in r && r.allSaved && r.uploaded > 0 ? [r.text] : []));
  if (saved.length > 0) await say({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: `Before this ran, Pail saved a copy. ${saved.join(" ")}` } });
}

async function atStart(folders: ProtectedFolder[]) {
  const until = Date.now() + PATIENCE_MS;
  const problems = await Promise.all(
    folders.map(async (f) => {
      if (!(await isThere(f.folder))) return [`${f.folder} isn't there. If it's gone for good: npx pailsafe unprotect "${f.folder}"`];
      const r = await saveApart(f, until);
      return "allSaved" in r && !r.allSaved ? [`${f.folder}: ${r.text}`] : [];
    }),
  );
  if (problems.flat().length > 0) await say({ systemMessage: `Pail couldn't save everything it looks after.\n${problems.flat().join("\n")}` });
}

export async function hook([what, folder, name]: string[]) {
  if (what === "save" && folder && name) return saveAndTell(folder, name);
  if (what === "send-notes" && folder) return sendWhenQuiet(folder);
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as HookInput;
  const before = input.hook_event_name === "PreToolUse";
  if (what === "notes") {
    // A session does without its notes rather than being told about an error every time.
    const said = await (input.hook_event_name === "SessionStart" ? pickUp(input) : writeDown(input)).catch(() => null);
    return said ? say(said) : undefined;
  }
  try {
    const folders = await protectedFolders();
    if (folders.length === 0) return;
    if (before) await beforeTool(input, folders);
    else if (input.hook_event_name === "SessionStart") await atStart(folders);
  } catch (err) {
    // Ending with an error would stop every command there is, the one that puts this right too.
    const why = err instanceof Error ? err.message : String(err);
    if (!before) await say({ systemMessage: why });
    else if (risk(input.tool_input?.command ?? "") === "high") await say({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: `This command could delete files, and Pail couldn't save a copy first. ${why}` } });
  }
}
