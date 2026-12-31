// Runs before commands and edits and around every answer, so it has to be quick.
// Most of the time it reads one or two small files and stops there. What was asked and
// answered is handed to a program of its own: nobody waits for that, and it's written
// down also when the session ends right after. The rest is in the program in this plugin
// (src/hook.ts, src/undo.ts and src/notes.ts in https://github.com/pailsafe/pailsafe).

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nextStep, risk } from "./risk.mjs";

const config = process.env.PAIL_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "pail");
const state = join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "pail");
const [what, ai] = process.argv.slice(3);
const isOff = (feature) => existsSync(join(config, `${feature}-off`));
const program = () => import("../pailsafe.mjs");

const text = readFileSync(0, "utf8");
// The program is told the same, without reading it a second time.
globalThis.pailHookInput = text;
const input = JSON.parse(text);

/** Whether the owner chose any folders: to keep copies of, or to keep the same on every computer. If the list is there and can't be read, the program says so. */
function anyFolders(list = "protected.json") {
  try {
    return JSON.parse(readFileSync(join(config, list), "utf8")).length > 0;
  } catch (err) {
    return err.code !== "ENOENT";
  }
}

/** Whether there's an AI folder, which can have its owner's rules for their AIs. */
function isConnected() {
  try {
    return Boolean(process.env.PAIL_FOLDER_KEY) || readdirSync(config).some((name) => name.startsWith("ai-folder-key"));
  } catch {
    return false;
  }
}

const hasUndo = !isOff("undo") && existsSync(join(state, "undo-told"));
const session = String(input.session_id ?? "").replace(/[^\w-]/g, "").slice(0, 64);
const nowPath = join(state, "undo", "now", `${session}.json`);

/** Tries for a moment: Windows refuses to replace or remove a file that another program is looking at. Gives why not, if it never worked. */
function soon(work) {
  for (const until = Date.now() + 400; ; ) {
    try {
      return void work();
    } catch (err) {
      if (Date.now() > until) return err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}
/**
 * Says that something new was asked, between what others write there and not in the middle
 * of it (`alone` in src/save.ts). They're done in a moment, and it goes ahead if they aren't.
 * What a stopped program left there is cleared away by the next one.
 */
function sayNow(now) {
  const lock = `${nowPath}.lock`;
  const fresh = `${nowPath}.${process.pid}.tmp`;
  const isMine = !soon(() => writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 }));
  try {
    writeFileSync(fresh, JSON.stringify({ ...now, last: statSync(nowPath, { throwIfNoEntry: false })?.mtimeMs }), { mode: 0o600 });
    const refused = soon(() => renameSync(fresh, nowPath));
    if (refused) throw refused;
  } finally {
    if (isMine) soon(() => rmSync(lock, { force: true }));
  }
}

/** Which request is going on in this session. */
function keyNow() {
  try {
    const { key, isOver } = JSON.parse(readFileSync(nowPath, "utf8"));
    return isOver ? undefined : key;
  } catch {
    return undefined;
  }
}

/** Whether undo has to look at this first: the project hasn't been noted for this request yet, or this could change something besides, or delete what was made since. */
function forUndo() {
  if (!hasUndo || !session) return false;
  let now;
  try {
    now = JSON.parse(readFileSync(nowPath, "utf8"));
  } catch {
    return true;
  }
  const { files, command } = nextStep(input);
  if (files.length === 0 && risk(command) === "none") return false;
  if (!now?.isReady || now.isOver || now.isNamedOnly) return true;
  if (files.length === 0) return risk(command) === "high" || /pail/i.test(command);
  return files.some((file) => {
    const from = relative(now.folder, resolve(input.cwd ?? ".", file));
    return isAbsolute(from) || from.startsWith("..");
  });
}

const YES = new Set("yes yep yeah yup y sure ok okay okey proceed continue confirmed approved allowed ja jep jawohl klar gerne jo oui ouais accord si sí claro vale adelante dale certo sim tak jasne ano jasně da да давай конечно evet tamam हाँ हां نعم כן ναι igen kyllä 是 是的 好 好的 可以 行 はい ええ いいよ いいです 네 예 응 좋아요 👍".split(" "));
/** What can stand next to a yes without changing it. */
const WITH_YES = new Set("please do it that this them those these all now go ahead on and run delete remove thanks thank you very bitte mach das es danke hoor graag s'il te vous plaît plait merci d vas favor por hazlo gracias va bene grazie proszę dziękuję prosím пожалуйста lütfen".split(" "));
/** Whether a message is a yes and nothing besides. Anything else isn't an answer, and it's asked again: what follows a yes can take it back, in more ways than anybody can list. */
function saysYes(said) {
  if (/[?？]/.test(said)) return false;
  const words = said.toLowerCase().replaceAll("’", "'").replace(/👍\p{M}?[\u{1F3FB}-\u{1F3FF}]?/gu, " 👍 ").split(/[^\p{L}\p{M}\p{N}'👍]+/u).filter(Boolean);
  const isGoAhead = /^(please )?(go (ahead|on)|do (it|that))\b/.test(words.join(" "));
  return words.length > 0 && words.length <= 10 && words.every((w) => YES.has(w) || WITH_YES.has(w)) && (isGoAhead || words.some((w) => YES.has(w)));
}

/** Codex can't ask its user for a hook, so its AI does (src/hook.ts). What it asked before this message has its answer now, if it's a yes, and what was answered before the last one is over. */
function answered() {
  try {
    const isYes = saysYes(String(input.prompt ?? "").slice(0, 2_000));
    const dir = join(state, "asked");
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (!session || !name.startsWith(`${session}.`)) continue;
      if (isYes && readFileSync(path, "utf8") === "asked") writeFileSync(path, "answered", { mode: 0o600 });
      else rmSync(path, { force: true });
    }
  } catch {
    // Nothing was asked. Or it's asked once more.
  }
}

// So it's known until when the AI was at work, should somebody stop it halfway: nothing says when that is.
if (hasUndo && session && input.hook_event_name === "PreToolUse") {
  try {
    utimesSync(nowPath, new Date(), new Date());
  } catch {
    // Nothing has been noted yet.
  }
  // Whose work something is can only be told by this, if another session is busy in the same project.
  try {
    const { files, command } = nextStep(input);
    const key = files.length > 0 || risk(command) !== "none" ? keyNow() : undefined;
    if (key) appendFileSync(join(dirname(nowPath), `${session}.${key}.did`), `${JSON.stringify(files.length > 0 ? files.map((f) => resolve(input.cwd ?? ".", f)) : 1)}\n`, { mode: 0o600 });
  } catch {
    // Then it isn't known, and undo is careful.
  }
}

if (what === "session" && input.agent_id) {
  // An AI's helper, which was asked by the AI and answers to it.
} else if (what === "session") {
  if (ai === "codex" && input.hook_event_name === "UserPromptSubmit") answered();
  if (input.hook_event_name === "SessionStart") {
    if (!isOff("undo") || !isOff("notes") || anyFolders("synced.json") || isConnected()) await program();
  } else if (hasUndo || !isOff("notes")) {
    let key;
    // From now on this is something else that was asked, also if a command comes before the program has begun.
    if (hasUndo && session && input.hook_event_name === "UserPromptSubmit") {
      try {
        mkdirSync(dirname(nowPath), { recursive: true, mode: 0o700 });
        const fresh = randomBytes(6).toString("hex");
        sayNow({ key: fresh, at: Date.now(), log: input.transcript_path ?? undefined, prompt: String(input.prompt ?? "").slice(0, 400) });
        key = fresh;
      } catch {
        // The program does it, or says what's wrong.
      }
    }
    const apart = spawn(process.execPath, [fileURLToPath(new URL("../pailsafe.mjs", import.meta.url)), "hook", "session", ...(ai ? [ai] : [])], { detached: true, windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
    apart.on("error", () => {});
    apart.stdin.on("error", () => {});
    // Which request it is that begins or is over. By the time the program looks, its first command can have come, or the next request: a message that was waiting is sent at once.
    const which = input.hook_event_name === "UserPromptSubmit" ? key : keyNow();
    apart.stdin.end(JSON.stringify({ ...input, undo_key: which }), () => apart.unref());
  }
} else if (anyFolders() || (input.hook_event_name === "PreToolUse" && forUndo())) await program();
