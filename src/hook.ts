// What the plugin for Claude Code and Codex runs around an AI's work. It notes what the project's files look
// like, so that what an AI does can be undone (undo.ts), and where the session got to
// (notes.ts).
//
// When a session starts it also saves the folders their owner chose. Before a command
// that could delete or rewrite something in one of them, it saves what has changed, so
// whatever the command does, the files as they were a moment before are in Pail. If
// that copy can't be made, the owner is asked before the command runs. It never says
// yes to a command by itself, and with no folders chosen it copies nothing.
//
// Each save runs as a program of its own. A command can't be held up for as long as
// a big upload takes, and one that's cut off halfway starts from nothing the next
// time, so the save goes on after this has stopped waiting for it.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { askRecord, protectedFolders, stateDir, uploadToken, type ProtectedFolder } from "./config";
import { save, type Saved } from "./copies";
import { keep, kept, pause } from "./keep";
import { pickUp, sendWhenQuiet, writeDown, type SessionInput } from "./notes";
import { nextStep, risk, type Asked } from "./risk";
import { rulesUnasked } from "./own-rules";
import { beingSaved, defaultStatePath, lastSaved } from "./save";
import type { Shell } from "./shell";
import { threatened, type Uncopied } from "./threat";
import { startSync, syncAsks } from "./syncing";
import { aboutUndo, noteTrouble, undoAtEnd, undoAtPrompt, undoBefore } from "./undo";

interface HookInput extends SessionInput {
  tool_name?: string;
  tool_input?: Asked["tool_input"];
  /** Codex: its record of the session, and whether what it does is on another computer than this one. */
  transcript_path?: string | null;
  tool_target_is_remote?: boolean;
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
/** After this, the owner decides whether to wait for the copy. For all the folders together: the plugin's settings have an AI's program stop waiting at 150 seconds. */
const PATIENCE_MS = Number(process.env.PAIL_HOOK_PATIENCE_MS ?? 100_000);
/** How long a command that only might matter is held up. Most copies are made in less. */
const MOMENT_MS = Math.min(5_000, PATIENCE_MS);

/** What a session can be given at its start. Claude Code puts anything over 10,000 characters in a file, which its AI may not open. */
const MOST_CONTEXT = 9_800;

const say = (output: object) => new Promise<void>((done) => process.stdout.write(`${JSON.stringify(output)}\n`, () => done()));

const failure = (text: string): Saved => ({ allSaved: false, hasFailed: true, isHeld: false, uploaded: 0, uncopied: [], summary: text, text });
/** What an owner is asked is read, so it doesn't go on for ever. */
const short = (text: string) => (text.length > 2_000 ? `${text.slice(0, 2_000)}…` : text);
/** What there is to say before a command: a question for its owner, or something for the AI to know. */
type Said = { ask: string } | { tell: string } | { deny: string } | undefined;
async function answer(said: Said, input: HookInput, ai: string) {
  if (said && "ask" in said && ai === CODEX) {
    if (await wasAsked(input)) return;
    said = { deny: `${short(said.ask)} Nothing has been done yet. Tell the person this in your own words, and stop to ask them to answer with just the word yes, or no. Once their next message is only a yes, do exactly the same again: then it goes through.` };
  }
  return said && say({ hookSpecificOutput: { hookEventName: "PreToolUse", ...("tell" in said ? { additionalContext: said.tell } : "ask" in said ? { permissionDecision: "ask", permissionDecisionReason: short(said.ask) } : { permissionDecision: "deny", permissionDecisionReason: said.deny }) } });
}

/**
 * Codex can't ask its user something for a hook, only refuse. So it's refused, with
 * the question for its AI to pass on, and exactly the same goes through once the
 * person has said yes. guard.mjs marks that when their next message does, and the one
 * after it ends it. An AI that just tries again gets nowhere.
 */
async function wasAsked({ session_id: session = "", cwd, tool_input: given }: HookInput) {
  const path = join(stateDir(), "asked", `${session.replace(/[^\w-]/g, "").slice(0, 64)}.${createHash("sha256").update(JSON.stringify([cwd, given])).digest("hex").slice(0, 24)}`);
  if ((await kept(path).catch(() => null)) === "answered") {
    await rm(path, { force: true });
    return true;
  }
  await keep(path, "asked");
  // Those that nobody came back to.
  for (const old of await readdir(dirname(path))) {
    const at = join(dirname(path), old);
    if (Date.now() - ((await stat(at).catch(() => null))?.mtimeMs ?? Date.now()) > 24 * 60 * 60_000) await rm(at, { force: true });
  }
  return false;
}
/** A path as it was given, and where it really is, if a link or a short name leads there. */
const both = async (path: string) => [...new Set([path, await realpath(path).catch(() => path)])];

/** A path in a command that's really somewhere else. */
interface Alias {
  /** Where they part: the link, and what it leads to. */
  said: string;
  real: string;
  /** What the whole path comes to. */
  whole: string;
}
const isWindows = process.platform === "win32";
const isSame = (a: string, b: string) => (isWindows ? a.toLowerCase() === b.toLowerCase() : a === b);
/** More paths than this aren't looked up. A command with that many has them from a list of files. */
const MOST_PATHS = 500;
/** Nor is one waited for longer than this, for a drive that doesn't answer. */
const LOOKUP_MS = 2_000;
/** A command is read in a few milliseconds. One that takes this long is made to be hard. */
const READING_MS = 5_000;
/** On Windows, the computer a path is on: \\server\share. Only looking there can take long, and says who's looking. */
const serverOf = (path: string) => (isWindows ? /^[\\/]{2}([^\\/?.][^\\/]*)/.exec(path)?.[1]?.toLowerCase() : undefined);

/** The links and short names that a command goes through, as far as they're written out in it. */
export async function aliases(command: string, cwds: string[], folders: string[] = []): Promise<Alias[]> {
  const servers = new Set([...cwds, ...folders].map(serverOf));
  const quoted = [...command.matchAll(/"([^"\n]+)"|'([^'\n]+)'/g)].map((m) => m[1] ?? m[2]!);
  // Up to a wildcard or something that's filled in, it's the folder that's in.
  const words = [...quoted, ...command.split(/[\s"'`;|&()=<>,]+/)].map((w) => w.replace(/^(\$PWD|\$\{PWD\}|\$pwd|%cd%)(?=[\\/])/i, ".").replace(/[^\\/]*[*?[{$%][^]*$/, ""));
  const paths = new Set<string>();
  for (const w of words) {
    if (!w || w.length > 4_000 || w.startsWith("-") || paths.size >= MOST_PATHS) continue;
    const own = isWindows ? w.replace(/^(?:\/mnt)?\/([a-z])(?=\/|$)/i, "$1:/").replace(/^[\\/]{2}\?[\\/]/, "") : w;
    if (/^~(?=$|[\\/])/.test(own)) paths.add(join(homedir(), own.slice(1)));
    else for (const cwd of cwds) paths.add(resolve(cwd, own));
  }
  const late = pause(LOOKUP_MS).then((): Alias[] => []);
  const find = async (path: string): Promise<Alias[]> => {
      // As far as it's there.
      for (let said = path; ; said = dirname(said)) {
        let real = await realpath(said).catch(() => null);
        if (real !== null) {
          if (isSame(real, said)) return [];
          const whole = join(real, relative(said, path));
          // What's the same at the end isn't where they part.
          while (isSame(basename(said), basename(real)) && dirname(said) !== said && dirname(real) !== real) [said, real] = [dirname(said), dirname(real)];
          return [{ said, real, whole }];
        }
        if (dirname(said) === said) return [];
      }
  };
  const near = [...paths].filter((path) => servers.has(serverOf(path)) || serverOf(path) === undefined);
  const found = await Promise.all(near.map((path) => Promise.race([find(path), late])));
  return [...new Map(found.flat().map((a) => [`${a.said}\n${a.whole}`, a])).values()];
}

/** The other end of `saveApart`: saves one folder, and says how it's going for as long as anyone listens. */
async function saveAndTell(folder: string, name: string) {
  process.stdout.on("error", () => {});
  const tell = (line: { progress: string }) => void say(line);
  await say(await save(folder, name, (progress) => tell({ progress })).catch((err: unknown) => failure(err instanceof Error ? err.message : String(err))));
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
    const failed = (text: string) => done(failure(text));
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

/** What a command could delete that there's no copy of. If the command can't be made sense of, that's all of it. */
export async function losing<T extends Uncopied & { folder: string }>(command: string, cwd: string, all: T[], shell: Shell, links: Alias[]): Promise<T[]> {
  const real = new Map(await Promise.all([...new Set(all.map((u) => u.folder))].map(async (f) => [f, (await both(f)).at(-1)!] as const)));
  const places = all.flatMap((of) => {
    const own = join(real.get(of.folder)!, relative(of.folder, of.path));
    // The same by way of a link: to something it's in, or to something in it.
    const linked = links.flatMap((l) => (inside(own, l.real) ? [join(l.said, relative(l.real, own))] : of.isFolder && inside(l.real, own) ? [l.said] : []));
    return [...new Set([of.path, own, ...linked])].map((path) => ({ ...of, path, of }));
  });
  try {
    // This way it's also over in time if it's stuck, which a timer couldn't do.
    const find = () => threatened(command, cwd, places, shell);
    const lost = runInNewContext("find()", { find }, { timeout: READING_MS }) as typeof places;
    return [...new Set(lost.map((p) => p.of))];
  } catch {
    return all;
  }
}

async function beforeTool(input: HookInput, folders: ProtectedFolder[], shell: Shell): Promise<Said> {
  const cwd = resolve(input.cwd ?? ".");
  const { files, command } = nextStep(input);
  const isEdit = files.length > 0;
  const level = isEdit ? "some" : risk(command);
  if (level === "none") return;
  const until = Date.now() + (level === "high" ? PATIENCE_MS : MOMENT_MS);
  const cwds = await both(cwd);
  const links = isEdit ? [] : await aliases(command, cwds, folders.map((f) => f.folder));
  const at: ProtectedFolder[] = [];
  for (const f of folders) {
    const folder = await both(f.folder);
    if (!folder.some((to) => (isEdit ? files.some((f) => inside(resolve(cwd, f), to)) : cwds.some((from) => reaches(command, from, to)) || links.some((l) => inside(l.whole, to) || inside(to, l.whole))))) continue;
    // Gone, or on a drive that isn't plugged in: there's nothing to save, and the start of a session is when that's said.
    if (!(await isThere(f.folder))) continue;
    if (level === "some") {
      if (await recentlySeenTo(f.folder)) continue;
      await writeFile(await triedPath(f.folder), "").catch(() => {});
    }
    at.push(f);
  }
  const results = await Promise.all(at.map(async (f) => ({ folder: f.folder, r: await saveApart(f, until) })));
  const unsaved = results.filter(({ r }) => "still" in r || r.hasFailed);
  // Something that only might touch the files isn't worth stopping for.
  if (unsaved.length > 0 && level === "high") {
    const why = unsaved.map(({ r }) => ("still" in r ? `Pail is still saving it${/ of /.test(r.still) ? ` (${r.still} files so far)` : ""}, and goes on while you decide.` : r.text));
    return { ask: `This command could change files in ${unsaved.map((u) => u.folder).join(" and ")}, and Pail doesn't have a copy of all of them yet. ${why.join(" ")}` };
  }
  if (level === "high") {
    // The copy is up to date, but not everything is in it.
    const all = results.flatMap(({ folder, r }) => ("uncopied" in r ? r.uncopied.map((u) => ({ ...u, folder })) : []));
    const lost = await losing(command, cwds.at(-1)!, all, shell, links);
    if (lost.length > 0) {
      const what = lost.slice(0, 5).map((l) => `${l.path} (${l.isUndecided ? "nobody has decided whether to copy it" : /[\\/]\.(git|hg|svn)$/.test(l.path) ? "the project's history, with any commits that aren't pushed" : "its owner chose to leave it out"})`);
      return { ask: `This command could delete something Pail has no copy of: ${what.join(", ")}${lost.length > 5 ? ` and ${lost.length - 5} more` : ""}.` };
    }
  }
  const saved = results.flatMap(({ r }) => ("uploaded" in r && r.uploaded > 0 ? [r.summary] : []));
  return saved.length > 0 ? { tell: `Before this ran, Pail saved a copy. ${saved.join(" ")}` } : undefined;
}

/** A command isn't held up longer than this for undo. */
const UNDO_MS = 30_000;
/** Whatever goes wrong with undo, a session does without it rather than being told about it every time. It's said to whoever asks for undo. */
async function withUndo<T>(work: Promise<T>): Promise<T | undefined> {
  return work.catch(async (err: unknown) => {
    await noteTrouble(err).catch(() => {});
    return undefined;
  });
}

async function atStart(folders: ProtectedFolder[]) {
  const until = Date.now() + PATIENCE_MS;
  const problems = await Promise.all(
    folders.map(async (f) => {
      if (!(await isThere(f.folder))) return [`${f.folder} isn't there. If it's gone for good: npx pailsafe unprotect "${f.folder}"`];
      const r = await saveApart(f, until);
      if ("still" in r || r.allSaved) return [];
      if (r.hasFailed) return [`${f.folder}: ${r.text}`];
      const undecided = r.uncopied.filter((u) => u.isUndecided).map((u) => relative(f.folder, u.path));
      return [`${f.folder}: ${undecided.slice(0, 5).join(", ")}${undecided.length > 5 ? ` and ${undecided.length - 5} more` : ""} ${undecided.length === 1 ? "isn't" : "aren't"} copied until you decide. Tell your AI whether a tool can make ${undecided.length === 1 ? "it" : "them"} again, or to copy or leave out.`];
    }),
  );
  if (problems.flat().length > 0) await say({ systemMessage: `Pail couldn't save everything it looks after.\n${problems.flat().join("\n")}` });
}

declare global {
  /** What the plugin was told on its standard input, if guard.mjs has read that already. */
  var pailHookInput: string | undefined;
}
async function readInput() {
  if (globalThis.pailHookInput !== undefined) return globalThis.pailHookInput;
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

const CODEX = "Codex";
/** `session` is around an answer, and `tool` (or nothing) before a step. After it comes which AI it is: Claude Code, if it isn't said. */
export async function hook([what, whose, name]: string[], version: string) {
  if (what === "save" && whose && name) return saveAndTell(whose, name);
  if (what === "send-notes" && whose) return sendWhenQuiet(whose);
  const ai = whose === "codex" ? CODEX : "Claude Code";
  const input = JSON.parse(await readInput()) as HookInput;
  const event = input.hook_event_name;
  if (ai === CODEX) await askRecord(input.transcript_path);
  if (what === "session") {
    // A session does without its notes rather than being told about an error every time.
    if (event !== "SessionStart") return void (await Promise.all([withUndo(event === "UserPromptSubmit" ? undoAtPrompt(input, ai) : undoAtEnd(input)), writeDown(input, ai).catch(() => {})]));
    // A conversation that was emptied or summed up has lost its owner's rules, and knows the rest.
    const isSame = ["clear", "compact"].includes(input.source ?? "");
    const [rules, said, about, asks] = await Promise.all([rulesUnasked(ai), ...(isSame ? [] : [pickUp(input, ai).catch(() => null), withUndo(aboutUndo()), syncAsks().catch(() => undefined), startSync(version).catch(() => false)] as const)]);
    const systemMessage = [[said?.systemMessage, about].filter(Boolean).join(" "), asks].filter(Boolean).join("\n") || undefined;
    const notes = said?.hookSpecificOutput?.additionalContext;
    const room = MOST_CONTEXT - (rules?.length ?? 0);
    const context = [rules, notes && notes.length > room ? `${notes.slice(0, room)}…\n\nThe read_notes tool shows all of it.` : notes].filter(Boolean).join("\n\n---\n\n");
    if (!systemMessage && !context) return;
    return say({ systemMessage, ...(context ? { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } } : {}) });
  }
  // On another computer, which has files of its own.
  if (input.tool_target_is_remote) return;
  const isBefore = event === "PreToolUse";
  // First, because it's quick and stays on this computer.
  const undo = isBefore ? await Promise.race([withUndo(undoBefore(input, ai)), pause(UNDO_MS).then(() => withUndo(Promise.reject(new Error("It took too long, so what one command changed may be missing."))))]) : undefined;
  // Codex calls everything it runs Bash. On Windows that's PowerShell.
  const shell = nextStep(input).isPowerShell || (ai === CODEX && isWindows) ? "powershell" : "bash";
  const copied = await copies(input, isBefore, shell);
  if (undo?.ask) return answer({ ask: [undo.ask, copied && "ask" in copied ? copied.ask : ""].filter(Boolean).join(" ") }, input, ai);
  return answer(copied, input, ai);
}

/** The folders their owner chose. */
async function copies(input: HookInput, isBefore: boolean, shell: Shell): Promise<Said> {
  try {
    const folders = await protectedFolders();
    if (folders.length === 0) return;
    if (isBefore) return await beforeTool(input, folders, shell);
    if (input.hook_event_name === "SessionStart") await atStart(folders);
  } catch (err) {
    // Ending with an error would stop every command there is, the one that puts this right too.
    const why = err instanceof Error ? err.message : String(err);
    if (!isBefore) await say({ systemMessage: why });
    else if (risk(nextStep(input).command) === "high") return { ask: `This command could delete files, and Pail couldn't save a copy first. ${why}` };
  }
}
