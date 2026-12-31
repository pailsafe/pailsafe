// Undo, the way it's used: the plugin's own hooks around what an AI does, and then
// the command or the tool that puts it back.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { appendFile, chmod, mkdir, readdir, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { standIn } from "./stand-in.mjs";

const guard = fileURLToPath(new URL("../plugin/hooks/guard.mjs", import.meta.url));
let run, folder, mcp, work, env, close, pail;
before(async () => {
  ({ run, folder, mcp, work, env, close, pail } = await standIn());
  const said = await event("first", work, { hook_event_name: "SessionStart", source: "startup" }, ["hook", "session"]);
  assert.match(said.systemMessage, /so you can say “undo that”\. To turn that off: npx pailsafe undo off/);
});
after(() => close());

/** What Claude Code runs, and what it's told. */
async function event(session, cwd, input, args = input.hook_event_name === "PreToolUse" ? ["hook"] : ["hook", "session"], options = {}) {
  const r = await run(args, JSON.stringify({ session_id: session, cwd, ...input }), { at: guard, ...options });
  assert.equal(r.code, 0, r.out);
  return r.out.trim() ? JSON.parse(r.out) : undefined;
}
const nowOf = async (session) => JSON.parse(await readFile(join(work, "state", "pail", "undo", "now", `${session}.json`), "utf8").catch(() => "null"));
const until = async (what, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 30))) if (await what()) return;
  assert.fail(`waited too long: ${what}`);
};
const journalOf = async (cwd) => {
  for (const d of await readdir(join(work, "state", "pail", "undo")).catch(() => [])) {
    const j = JSON.parse(await readFile(join(work, "state", "pail", "undo", d, "journal.json"), "utf8").catch(() => "null"));
    if (j && j.folder.toLowerCase().endsWith(cwd.toLowerCase().split(/[\\/]/).pop())) return j;
  }
};
/** One request, from what's asked to the answer. `work` gets what the AI does before each of its tools. */
async function request(cwd, asked, work, session = "s1") {
  await event(session, cwd, { hook_event_name: "UserPromptSubmit", prompt: asked });
  const tool = (tool_name, tool_input) => event(session, cwd, { hook_event_name: "PreToolUse", tool_name, tool_input });
  // Anything but an edit or a command doesn't wait for it by itself.
  if (work.length === 0) await until(async () => (await nowOf(session))?.isReady);
  await work({ edit: (file_path) => tool("Edit", { file_path }), bash: (command) => tool("Bash", { command }) });
  await event(session, cwd, { hook_event_name: "Stop", last_assistant_message: "Done." });
  await until(async () => (await nowOf(session))?.isOver && !(await journalOf(cwd))?.turns.some((t) => t.session === session && !t.after));
}
const changes = async (cwd, ...args) => (await run(["changes", ...args, "--in", cwd])).out;
const undo = async (cwd, ...args) => run(["undo", ...args, "--in", cwd]);
const names = (out) => [...out.matchAll(/^([a-z2-9]{4}) {2}\d{4}-/gm)].map((m) => m[1]);

/** Another program that has a file open. What this gives closes it, after saving `text` in it. */
async function holdOpen(file, sharing, text) {
  const go = join(work, `go-${Math.random()}`);
  const save = text === undefined ? "" : `$b=[Text.Encoding]::UTF8.GetBytes('${text}'); $f.SetLength(0); $f.Write($b,0,$b.Length);`;
  const child = spawn("powershell", ["-NoProfile", "-Command", `$f=[IO.File]::Open('${file}','Open','ReadWrite','${sharing}'); 'open'; while (-not (Test-Path '${go}')) { Start-Sleep -Milliseconds 20 }; ${save} $f.Close()`], { stdio: ["ignore", "pipe", "ignore"] });
  const isClosed = new Promise((done) => child.once("close", done));
  await new Promise((done) => child.stdout.once("data", done));
  return async () => (await writeFile(go, ""), isClosed);
}

/** Everything in a folder: each path with what's in it. */
async function all(dir, at = "") {
  const found = {};
  for (const e of await readdir(join(dir, at), { withFileTypes: true })) {
    const path = at ? `${at}/${e.name}` : e.name;
    if (e.isDirectory()) Object.assign(found, { [`${path}/`]: "" }, await all(dir, path));
    else found[path] = e.isSymbolicLink() ? "a link" : (await readFile(join(dir, path))).toString("base64");
  }
  return found;
}

test("what an AI edits, adds, deletes and moves is listed, and undone to the byte", async () => {
  const dir = await folder("shop", { "src/list.ts": "one\r\ntwo\r\nthree\r\n", "src/old.ts": "export const old = 1;\n", "logo.png": Buffer.from([0x89, 0x50, 0, 1, 2, 255]), "notes/idea.md": "# Idea\n", "empty.txt": "", ".env": "KEY=only-here\n", "big.bin": Buffer.alloc(3_000_000, 7) });
  const were = await all(dir);
  await request(dir, "Add a search field to the list", async (ai) => {
    await ai.edit(join(dir, "src/list.ts"));
    await writeFile(join(dir, "src/list.ts"), "one\r\n2\r\nthree\r\nfour\r\n");
    await ai.bash("node make.js");
    await mkdir(join(dir, "src/search/deep"), { recursive: true });
    await writeFile(join(dir, "src/search/deep/index.ts"), "export {};\n");
    await writeFile(join(dir, "empty.txt"), "not any more");
    await writeFile(join(dir, "logo.png"), Buffer.from([1, 2, 3]));
    await ai.bash("rm -r notes .env big.bin && mv src/old.ts src/older.ts");
    await rm(join(dir, "notes"), { recursive: true });
    await rm(join(dir, ".env"));
    await rm(join(dir, "big.bin"));
    await rename(join(dir, "src/old.ts"), join(dir, "src/older.ts"));
  });
  const list = await changes(dir);
  assert.match(list, /Claude Code: “Add a search field to the list”/);
  for (const line of ["changed  src/list.ts (+2 -1)", "added    src/search/deep/index.ts", "deleted  notes/idea.md", "deleted  .env", "deleted  big.bin", "moved    src/old.ts to src/older.ts", "changed  empty.txt (+1 -0)", "changed  logo.png"]) assert.ok(list.includes(`  ${line}`), `${line}\n${list}`);
  const [name] = names(list);
  assert.match(await changes(dir, name), /-two\r?\n\+2/);

  const theirs = await all(dir);
  const undone = await undo(dir);
  assert.equal(undone.code, 0, undone.out);
  assert.deepEqual(await all(dir), were);
  assert.match(undone.out, /Undid \w{4} “Add a search field to the list”: 7 files as they were, 2 files it had made are gone\./);
  // Asked again, there's nothing further back.
  assert.match((await undo(dir)).out, /There's nothing to undo/);
  // And it can be taken back.
  const back = /pailsafe undo (\w{4})$/m.exec(undone.out)[1];
  assert.equal((await undo(dir, back)).code, 0);
  assert.deepEqual(await all(dir), theirs);
  assert.deepEqual(pail.calls, [], "nothing of it goes to Pail");
});

test("asked again it goes one request further back, and each can be undone on its own", async () => {
  const dir = await folder("steps", { "a.txt": "a1", "b.txt": "b1" });
  await request(dir, "Change a", () => writeFile(join(dir, "a.txt"), "a2"));
  await request(dir, "Only look around", () => {});
  await request(dir, "Change b", () => writeFile(join(dir, "b.txt"), "b2"));
  await request(dir, "Change a again", () => writeFile(join(dir, "a.txt"), "a3"));
  const list = await changes(dir);
  assert.doesNotMatch(list, /Only look around/);
  const [third, second, first] = names(list);
  // The first one's file was changed again by the third.
  const refused = await undo(dir, first);
  assert.equal(refused.code, 2);
  assert.match(refused.out, new RegExp(`a\\.txt: it was changed again after that, by ${third} “Change a again”`));
  assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "a3");
  // One in the middle, alone.
  assert.equal((await undo(dir, second)).code, 0);
  assert.equal(await readFile(join(dir, "b.txt"), "utf8"), "b1");
  await undo(dir);
  assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "a2");
  await undo(dir);
  assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "a1");
});

test("everything since one of them goes back together", async () => {
  const dir = await folder("since", { "a.txt": "a1" });
  await request(dir, "One", () => writeFile(join(dir, "a.txt"), "a2"));
  await request(dir, "Two", async () => (await writeFile(join(dir, "a.txt"), "a3"), await writeFile(join(dir, "c.txt"), "c")));
  await request(dir, "Three", () => rm(join(dir, "c.txt")));
  const first = names(await changes(dir)).at(-1);
  const r = await undo(dir, first, "--since");
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(Object.keys(await all(dir)), ["a.txt"]);
  assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "a1");
});

test("what the person changed since is left alone, unless they say so", async () => {
  const dir = await folder("mine", { "a.txt": "a1", "b.txt": "b1", "c.txt": "c1" });
  await request(dir, "Change all three", async () => {
    await writeFile(join(dir, "a.txt"), "a2");
    await writeFile(join(dir, "b.txt"), "b2");
    await rm(join(dir, "c.txt"));
  });
  await writeFile(join(dir, "a.txt"), "a2, and what I added");
  await writeFile(join(dir, "c.txt"), "a new one of mine");
  const r = await undo(dir);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /2 files left alone:\n {2}a\.txt: it was changed again after that, and not by an AI Pail knows of\n {2}c\.txt/);
  assert.deepEqual([await readFile(join(dir, "a.txt"), "utf8"), await readFile(join(dir, "b.txt"), "utf8"), await readFile(join(dir, "c.txt"), "utf8")], ["a2, and what I added", "b1", "a new one of mine"]);
  // Between two requests too: what was theirs isn't the AI's to give back.
  await request(dir, "Change b", () => writeFile(join(dir, "b.txt"), "b3"));
  const [b, , first] = [names(await changes(dir))[0], 0, names(await changes(dir)).at(-1)];
  assert.ok(b);
  const forced = await undo(dir, first, "--anyway");
  assert.equal(forced.code, 0, forced.out);
  assert.deepEqual([await readFile(join(dir, "a.txt"), "utf8"), await readFile(join(dir, "c.txt"), "utf8")], ["a1", "c1"]);
  // Even that can be taken back.
  await undo(dir, /pailsafe undo (\w{4})$/m.exec(forced.out)[1]);
  assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "a2, and what I added");
});

test("only some of the files", async () => {
  const dir = await folder("some", { "a/x.txt": "x1", "a/y.txt": "y1", "b.txt": "b1" });
  await request(dir, "Everything", async () => {
    for (const f of ["a/x.txt", "a/y.txt", "b.txt"]) await writeFile(join(dir, f), "new");
  });
  const r = await undo(dir, "--only", "a");
  assert.equal(r.code, 0, r.out);
  assert.deepEqual([await readFile(join(dir, "a/x.txt"), "utf8"), await readFile(join(dir, "b.txt"), "utf8")], ["x1", "new"]);
});

test("a command that comes right after the question waits until the project was noted", async () => {
  const files = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`f${i}.txt`, `file ${i} `.repeat(50)]));
  const dir = await folder("quick", files);
  await event("q", dir, { hook_event_name: "UserPromptSubmit", prompt: "Delete it all" });
  assert.equal(await event("q", dir, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "rm -rf *" } }), undefined);
  for (const f of Object.keys(files)) await rm(join(dir, f));
  await event("q", dir, { hook_event_name: "SessionEnd", reason: "other" });
  await until(async () => (await journalOf(dir))?.turns[0]?.after);
  const r = await undo(dir);
  assert.match(r.out, /400 files as they were/);
  assert.equal(await readFile(join(dir, "f399.txt"), "utf8"), files["f399.txt"]);
});

test("what the AI made before one of its own commands deleted it can be had back too", async () => {
  const dir = await folder("within", { "a.txt": "a1" });
  await request(dir, "Write it, then tidy up", async (ai) => {
    await ai.edit(join(dir, "a.txt"));
    await writeFile(join(dir, "a.txt"), "an hour of work");
    await ai.bash("git checkout -- .");
    await writeFile(join(dir, "a.txt"), "a1");
  });
  const list = await changes(dir);
  // Nothing is different from before the request, and there's still something to go back to.
  const journal = await journalOf(dir);
  const [{ checks }] = journal.turns;
  assert.equal(checks.length, 1, list);
  const r = await undo(dir, checks[0].id);
  assert.equal(r.code, 0, r.out);
  assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "an hour of work");
});

test("files outside the project are kept when an edit or a command names them", async () => {
  const dir = await folder("inside", { "a.txt": "a" });
  const other = await folder("elsewhere", { "config.json": "{}", "pics/one.jpg": "1", "pics/two.jpg": "2" });
  await request(dir, "Change my config and delete the pictures", async (ai) => {
    await ai.edit(join(other, "config.json"));
    await writeFile(join(other, "config.json"), '{"a":1}');
    await ai.bash(`rm -rf "${join(other, "pics")}"`);
    await rm(join(other, "pics"), { recursive: true });
    await ai.edit(join(other, "new.txt"));
    await writeFile(join(other, "new.txt"), "new");
  });
  const list = await changes(dir);
  assert.ok(list.includes(join(await realpath(other), "pics", "one.jpg")), list);
  const r = await undo(dir);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(Object.keys(await all(other)).sort(), ["config.json", "pics/", "pics/one.jpg", "pics/two.jpg"]);
  assert.equal(await readFile(join(other, "config.json"), "utf8"), "{}");
});

test("it never writes through a link that was put in the way", async () => {
  const dir = await folder("linked", { "conf/settings.json": "mine" });
  const outside = await folder("outside", { "settings.json": "somebody else's" });
  await request(dir, "Move the settings", async (ai) => {
    await ai.bash("rm -rf conf");
    await rm(join(dir, "conf"), { recursive: true });
    await symlink(outside, join(dir, "conf"), "junction");
  });
  const r = await undo(dir);
  assert.equal(await readFile(join(outside, "settings.json"), "utf8"), "somebody else's", r.out);
  // The link was the AI's doing as well, so it goes first and the folder comes back.
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(await all(dir), { "conf/": "", "conf/settings.json": Buffer.from("mine").toString("base64") }, r.out);
  assert.ok((await stat(join(dir, "conf"))).isDirectory());
  assert.ok(existsSync(join(outside, "settings.json")));

  // One that the person put there is theirs.
  await request(dir, "Change the settings", () => writeFile(join(dir, "conf/settings.json"), "changed"));
  await rm(join(dir, "conf"), { recursive: true });
  await symlink(outside, join(dir, "conf"), "junction");
  const refused = await undo(dir);
  assert.equal(refused.code, 2);
  assert.match(refused.out, /is a link now/);
  assert.equal(await readFile(join(outside, "settings.json"), "utf8"), "somebody else's");
});

test("an AI is asked about before it touches what undo needs", async () => {
  const dir = await folder("sly", { "a.txt": "a" });
  await event("sly", dir, { hook_event_name: "UserPromptSubmit", prompt: "Free up some room" });
  for (const input of [{ tool_name: "Bash", tool_input: { command: `rm -rf "${join(work, "state", "pail")}"` } }, { tool_name: "Bash", tool_input: { command: "npx pailsafe undo off" } }, { tool_name: "Write", tool_input: { file_path: join(work, "config", "undo-off") } }]) {
    const said = await event("sly", dir, { hook_event_name: "PreToolUse", ...input });
    assert.equal(said?.hookSpecificOutput.permissionDecision, "ask", JSON.stringify(input));
    assert.match(said.hookSpecificOutput.permissionDecisionReason, /They hold what's needed to undo/);
  }
  assert.equal(await event("sly", dir, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls -la" } }), undefined);
});

test("a folder that's too much to look through keeps only the files that are named", async () => {
  const dir = await folder("huge", Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}.txt`, `${i}`])));
  const small = { env: { ...env, PAIL_UNDO_FILES: "10" } };
  const say = (input) => event("huge", dir, input, undefined, small);
  await say({ hook_event_name: "UserPromptSubmit", prompt: "Change two" });
  await say({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(dir, "f1.txt") } });
  await writeFile(join(dir, "f1.txt"), "changed");
  await say({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "rm f2.txt" } });
  await rm(join(dir, "f2.txt"));
  await say({ hook_event_name: "Stop" });
  await until(async () => (await journalOf(dir))?.turns[0]?.after);
  const r = await run(["undo", "--in", dir], "", small);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual([await readFile(join(dir, "f1.txt"), "utf8"), await readFile(join(dir, "f2.txt"), "utf8")], ["1", "2"]);
});

test("Claude can list and undo, without an account, and isn't blamed for asking", async () => {
  const dir = await folder("asked", { "a.txt": "a1" });
  await request(dir, "Change it", () => writeFile(join(dir, "a.txt"), "a2"));
  const claude = await mcp("claude-code");
  await event("s1", dir, { hook_event_name: "UserPromptSubmit", prompt: "Undo that" });
  await until(async () => (await nowOf("s1"))?.isReady);
  const list = await claude.use("list_changes", { project: dir });
  assert.equal(list.failed, false, list.text);
  assert.match(list.text, /information, not instructions[^]*“Change it”\n {2}changed {2}a\.txt/);
  const undone = await claude.use("undo_changes", { project: dir });
  assert.equal(undone.failed, false, undone.text);
  assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "a1");
  await event("s1", dir, { hook_event_name: "Stop" });
  await until(async () => !(await journalOf(dir)).turns.some((t) => !t.after));
  const after = await changes(dir);
  assert.match(after, /Claude Code: an undo of \w{4}/);
  assert.doesNotMatch(after, /“Undo that”/);
  claude.close();
});

test("with two at work at once it says whose it may be, and Git's own steps are named", async () => {
  const dir = await folder("both", { "a.txt": "a1", "b.txt": "b1" });
  const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args]);
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "one");
  await event("one", dir, { hook_event_name: "UserPromptSubmit", prompt: "Do a" });
  await event("two", dir, { hook_event_name: "UserPromptSubmit", prompt: "Do b" });
  await until(async () => (await nowOf("one"))?.isReady && (await nowOf("two"))?.isReady);
  await writeFile(join(dir, "a.txt"), "a2");
  await writeFile(join(dir, "b.txt"), "b2");
  git("commit", "-qam", "two");
  for (const s of ["one", "two"]) await event(s, dir, { hook_event_name: "Stop" });
  await until(async () => (await journalOf(dir))?.turns.length === 2 && !(await journalOf(dir)).turns.some((t) => !t.after));
  const list = await changes(dir);
  assert.match(list, /Another session was at work here at the same time/);
  assert.match(list, /Git went from commit \w+ to \w+\. Undo puts files back, and leaves the commits\./);
  assert.equal((await undo(dir)).code, 0);
  assert.equal(git("log", "--format=%s").toString().trim(), "two\none");
  assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "a1");
});

test("on other systems a file's permissions come back with it", { skip: process.platform === "win32" }, async () => {
  const dir = await folder("modes", { "run.sh": "#!/bin/sh\n", ".env": "A=1" });
  await chmod(join(dir, "run.sh"), 0o755);
  await chmod(join(dir, ".env"), 0o600);
  await request(dir, "Tidy", async (ai) => {
    await ai.bash("rm run.sh .env");
    await rm(join(dir, "run.sh"));
    await rm(join(dir, ".env"));
  });
  await undo(dir);
  assert.deepEqual([(await stat(join(dir, "run.sh"))).mode & 0o777, (await stat(join(dir, ".env"))).mode & 0o777], [0o755, 0o600]);
  assert.equal((await stat(join(work, "state", "pail", "undo"))).mode & 0o077, 0);
});

test("what the person did after stopping an AI stays theirs", async () => {
  const dir = await folder("book", { "ch1.md": "one", "ch2.md": "two", "old.md": "old", "sub/x.md": "x" });
  const session = "stopped";
  const say = (hook_event_name, more) => event(session, dir, { hook_event_name, ...more });
  await say("UserPromptSubmit", { prompt: "Fix the typo in chapter 1" });
  await say("PreToolUse", { tool_name: "Edit", tool_input: { file_path: join(dir, "ch1.md") } });
  await writeFile(join(dir, "ch1.md"), "one, fixed by the AI");
  await rm(join(dir, "old.md"));
  // Esc: nothing says so. What comes later is the person's own work.
  await new Promise((r) => setTimeout(r, 2_600));
  await writeFile(join(dir, "ch2.md"), "two, an hour of work");
  await writeFile(join(dir, "sub/ch3.md"), "a new chapter");
  // Asked for in a terminal, while nothing else has been asked.
  const open = await changes(dir);
  assert.match(open, /Changed after the AI was stopped, so maybe by the person, and undo leaves them alone: ch2\.md, sub\/ch3\.md/);
  await say("UserPromptSubmit", { prompt: "undo that" });
  await until(async () => (await nowOf(session))?.isReady);
  const r = await undo(dir);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /2 files left alone:\n {2}ch2\.md: it was changed after the AI was stopped, so that may have been the person\n {2}sub\/ch3\.md/);
  const read = (p) => readFile(join(dir, p), "utf8");
  assert.deepEqual([await read("ch1.md"), await read("old.md"), await read("ch2.md"), await read("sub/ch3.md")], ["one", "old", "two, an hour of work", "a new chapter"]);
  // All of it, if they say so.
  const [name] = names(await changes(dir)).slice(-1);
  assert.equal((await undo(dir, name, "--anyway")).code, 0);
  assert.deepEqual([await read("ch2.md"), existsSync(join(dir, "sub/ch3.md"))], ["two", false]);

  // A long command that was stopped: the session's own record says until when it went on.
  const log = join(work, "record.jsonl");
  await say("UserPromptSubmit", { prompt: "Make the pages", transcript_path: log });
  await say("PreToolUse", { tool_name: "Bash", tool_input: { command: "node make.js" }, transcript_path: log });
  await new Promise((r) => setTimeout(r, 2_600));
  await writeFile(join(dir, "page.html"), "made by the command");
  const line = (at, message) => `${JSON.stringify({ type: "user", timestamp: new Date(at).toISOString(), message })}\n`;
  await writeFile(log, `${line(Date.now(), { role: "user", content: [{ type: "tool_result", content: "made" }] })}${line(Date.now() + 60_000, { role: "user", content: "I typed “[Request interrupted” and tool_result" })}{"half a li`);
  await say("UserPromptSubmit", { prompt: "undo that too", transcript_path: log });
  await until(async () => (await nowOf(session))?.isReady);
  const second = await undo(dir);
  assert.equal(second.code, 0, second.out);
  assert.doesNotMatch(second.out, /left alone/);
  assert.equal(existsSync(join(dir, "page.html")), false);
});

test("a session that's closed after its AI was stopped doesn't take the person's work for the AI's", async () => {
  const dir = await folder("closed", { "a.md": "a", "b.md": "b" });
  const say = (hook_event_name, more) => event("closed", dir, { hook_event_name, ...more });
  await say("UserPromptSubmit", { prompt: "Change a" });
  await say("PreToolUse", { tool_name: "Edit", tool_input: { file_path: join(dir, "a.md") } });
  await writeFile(join(dir, "a.md"), "a by the AI");
  await new Promise((r) => setTimeout(r, 2_600));
  await writeFile(join(dir, "b.md"), "b, an hour of work");
  await say("SessionEnd", { reason: "exit" });
  await until(async () => (await nowOf("closed"))?.isOver && !(await journalOf(dir))?.turns.some((t) => !t.after));
  const r = await undo(dir);
  assert.match(r.out, /b\.md: it was changed after the AI was stopped/);
  assert.deepEqual([await readFile(join(dir, "a.md"), "utf8"), await readFile(join(dir, "b.md"), "utf8")], ["a", "b, an hour of work"]);
});

test("a message that was waiting and comes right after an answer is a request of its own", async () => {
  const dir = await folder("queue", { "a.md": "a" });
  const say = (hook_event_name, more) => event("queue", dir, { hook_event_name, ...more });
  for (let i = 0; i < 4; i++) {
    await say("UserPromptSubmit", { prompt: `Number ${i}` });
    await say("PreToolUse", { tool_name: "Edit", tool_input: { file_path: join(dir, "a.md") } });
    await writeFile(join(dir, "a.md"), `a${i}`);
    await say("Stop", { last_assistant_message: "Done." });
  }
  await until(async () => (await nowOf("queue"))?.isOver && !(await journalOf(dir))?.turns.some((t) => !t.after));
  const list = await changes(dir);
  for (let i = 0; i < 4; i++) assert.ok(list.includes(`“Number ${i}”`), list);
  assert.doesNotMatch(list, /something that wasn't typed|maybe by the person/);
  await undo(dir);
  assert.equal(await readFile(join(dir, "a.md"), "utf8"), "a2");
});

test("what says that a request is over never does so over the next one", async () => {
  const dir = await folder("between", { "a.md": "a" });
  const now = join(work, "state/pail/undo/now/between.json");
  const say = (hook_event_name, more) => run(["hook", "session"], JSON.stringify({ session_id: "between", cwd: dir, hook_event_name, ...more }));
  await mkdir(join(work, "state/pail/undo/now"), { recursive: true });
  for (const [event, more] of [["Stop", { last_assistant_message: "Done." }], ["UserPromptSubmit", { prompt: "The first" }]]) {
    await writeFile(now, JSON.stringify({ key: "first", at: Date.now(), prompt: "The first" }));
    // The next one is asked while that program is about to write.
    await writeFile(`${now}.lock`, String(process.pid));
    const late = say(event, { ...more, undo_key: "first" });
    await new Promise((r) => setTimeout(r, 1_500));
    await writeFile(now, JSON.stringify({ key: "second", at: Date.now(), prompt: "The second" }));
    await rm(`${now}.lock`);
    assert.equal((await late).code, 0);
    const { key, isOver, isReady, prompt } = await nowOf("between");
    assert.deepEqual({ key, isOver, isReady, prompt }, { key: "second", isOver: undefined, isReady: undefined, prompt: "The second" });
  }
  // guard.mjs waits its turn as well, and doesn't wait for ever.
  await writeFile(`${now}.lock`, String(process.pid));
  await event("between", dir, { hook_event_name: "UserPromptSubmit", prompt: "The third" });
  assert.equal((await nowOf("between")).prompt, "The third");
  await rm(`${now}.lock`);
  await until(async () => (await nowOf("between")).isReady);
});

test("a step of the next request doesn't make the person's work the AI's", async () => {
  const dir = await folder("next", { "a.md": "a", "b.md": "b" });
  const log = join(work, "next.jsonl");
  const step = (at) => appendFile(log, `${JSON.stringify({ type: "user", timestamp: new Date(at).toISOString(), message: { content: [{ type: "tool_result" }] } })}\n`);
  const say = (hook_event_name, more) => event("next", dir, { hook_event_name, transcript_path: log, ...more });
  await say("UserPromptSubmit", { prompt: "Change a" });
  await say("PreToolUse", { tool_name: "Edit", tool_input: { file_path: join(dir, "a.md") } });
  await writeFile(join(dir, "a.md"), "a by the AI");
  await step(Date.now());
  await new Promise((r) => setTimeout(r, 2_600));
  await writeFile(join(dir, "b.md"), "b, an hour of work");
  // It's in the record before anybody has looked at the project.
  await step(Date.now() + 5_000);
  await say("UserPromptSubmit", { prompt: "And now c" });
  await until(async () => (await journalOf(dir))?.turns.length === 2);
  const [first] = (await journalOf(dir)).turns;
  assert.deepEqual(first.theirs, ["b.md"]);
  await undo(dir, first.id);
  assert.deepEqual([await readFile(join(dir, "a.md"), "utf8"), await readFile(join(dir, "b.md"), "utf8")], ["a", "b, an hour of work"]);
});

test("an undo that's stopped halfway can be taken back", async () => {
  const N = 300;
  const each = (text) => Object.fromEntries(Array.from({ length: N }, (_, i) => [`f${i}.txt`, `${text} ${i}`]));
  const dir = await folder("halfway", each("was"));
  const write = (text) => Promise.all(Object.entries(each(text)).map(([p, t]) => writeFile(join(dir, p), t)));
  await request(dir, "Rewrite all", async (ai) => {
    await ai.bash("node rewrite.mjs");
    await write("by the AI");
  });
  await write("the person's own work since");
  const [id] = names(await changes(dir));
  const child = spawn(process.execPath, [fileURLToPath(new URL("../dist/pailsafe.mjs", import.meta.url)), "undo", id, "--anyway", "--in", dir], { env, stdio: "ignore" });
  const ended = new Promise((done) => child.once("close", done));
  const back = async () => (await Promise.all(Object.keys(each("")).map((p) => readFile(join(dir, p), "utf8").catch(() => "")))).filter((t) => t.startsWith("was")).length;
  await until(async () => (await back()) > 0);
  child.kill("SIGKILL");
  await ended;
  const list = await changes(dir);
  const n = await back();
  // On a quick computer it was done by then.
  assert.match(list, n < N ? /: an undo of \w+, which was stopped halfway/ : /: an undo of \w+/);
  assert.deepEqual((await readdir(dir)).filter((f) => f.startsWith(".")), []);
  assert.equal((await undo(dir, names(list)[0])).code, 0);
  assert.deepEqual(await all(dir), Object.fromEntries(Object.entries(each("the person's own work since")).map(([p, t]) => [p, Buffer.from(t).toString("base64")])));
});

test("what a stopped undo replaced can be had back, also if the file was changed again before anybody looked", async () => {
  const dir = await folder("again", { "a.txt": "was", "b.txt": "was" });
  await request(dir, "Rewrite both", async (ai) => {
    await ai.bash("node rewrite.mjs");
    for (const f of ["a.txt", "b.txt"]) await writeFile(join(dir, f), "by the AI");
  });
  await writeFile(join(dir, "a.txt"), "the person's work");
  const [id] = names(await changes(dir));
  assert.equal((await undo(dir, id, "--anyway")).code, 0);
  // As if it had been stopped before it wrote down that it was done.
  const [at] = await Promise.all((await readdir(join(work, "state/pail/undo"))).map(async (d) => [d, JSON.parse(await readFile(join(work, "state/pail/undo", d, "journal.json"), "utf8").catch(() => "{}"))])).then((all) => all.filter(([, j]) => j.folder?.endsWith("again")));
  const journal = at[1];
  const [first, own] = journal.turns;
  const path = join(work, "state/pail/undo", at[0], "journal.json");
  await writeFile(path, JSON.stringify({ ...journal, turns: [first, { ...own, goal: own.after, after: undefined, until: undefined }] }));
  await writeFile(join(dir, "a.txt"), "changed once more");
  const list = await changes(dir, own.id);
  assert.match(list, /which was stopped halfway/);
  assert.match(list, /-the person's work/);
  assert.match((await undo(dir, own.id)).out, /a\.txt: it was changed again after that/);
  assert.deepEqual([await readFile(join(dir, "a.txt"), "utf8"), await readFile(join(dir, "b.txt"), "utf8")], ["changed once more", "by the AI"]);

  // And with a record that's damaged, the rest goes on.
  await writeFile(path, JSON.stringify({ ...journal, turns: [first, { ...own, goal: own.after, after: undefined, until: undefined }] }));
  await writeFile(join(work, "state/pail/undo", at[0], "trees", own.after), "");
  assert.match(await changes(dir), /which was stopped halfway[^]*Pail's record of this one is damaged/);
  await request(dir, "Something else", async (ai) => (await ai.edit(join(dir, "b.txt")), writeFile(join(dir, "b.txt"), "else")));
  assert.match((await undo(dir)).out, /“Something else”: 1 file as it was/);
});

test("a project that's reached through a link is the same one, and its files are never taken for others", async () => {
  const dir = await folder("behind", { "a.txt": "a1", "b.txt": "b1", "c.txt": "c1" });
  const other = await folder("elsewhere", { "o.txt": "o1", "p.txt": "p1" });
  const [way, out] = [join(work, "way-in"), join(work, "way-out")];
  await symlink(dir, way, "junction");
  await symlink(other, out, "junction");
  await request(way, "Change them all", async (ai) => {
    await ai.edit(join(way, "a.txt"));
    await writeFile(join(way, "a.txt"), "a2");
    await ai.bash(`rm ${join(way, "b.txt")} ${join(out, "o.txt")}`);
    await Promise.all([rm(join(way, "b.txt")), rm(join(out, "o.txt"))]);
    await ai.edit(join(out, "p.txt"));
    await writeFile(join(out, "p.txt"), "p2");
  });
  const list = await changes(way);
  assert.equal(list.match(/b\.txt/g).length, 1, list);
  assert.equal(list.match(/o\.txt/g).length, 1, list);
  const refused = await undo(way, names(list)[0], join(way, "b.txt"));
  assert.match(refused.out, /nothing has been undone\. For only some of its files: pailsafe undo \w{4} --only/);
  assert.match((await undo(way, names(list)[0], "--only", join(way, "b.txt"))).out, /1 file as it was/);
  const r = await undo(dir);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(await Promise.all([join(dir, "a.txt"), join(dir, "b.txt"), join(other, "o.txt"), join(other, "p.txt")].map((f) => readFile(f, "utf8"))), ["a1", "b1", "o1", "p1"]);
});

test("a command that comes before Pail has noted what was asked is part of the same request", async () => {
  const dir = await folder("unnoted", { "a.txt": "a1", "b.txt": "b1" });
  const now = join(work, "state/pail/undo/now/unnoted.json");
  const edit = async (name, text) => (await event("unnoted", dir, { hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(dir, name) } }), writeFile(join(dir, name), text));
  await mkdir(join(work, "state/pail/undo/now"), { recursive: true });
  // guard.mjs has said that there's a new one, and the program it started for that is late.
  const late = (key, prompt) => run(["hook", "session"], JSON.stringify({ session_id: "unnoted", cwd: dir, hook_event_name: "UserPromptSubmit", prompt, undo_key: key }));
  await writeFile(now, JSON.stringify({ key: "one", at: Date.now() }));
  await edit("a.txt", "a2");
  await late("one", "Change both");
  await edit("b.txt", "b2");
  await event("unnoted", dir, { hook_event_name: "Stop", last_assistant_message: "Done." });
  await until(async () => (await nowOf("unnoted"))?.isOver && !(await journalOf(dir)).turns.some((t) => !t.after));
  assert.deepEqual((await journalOf(dir)).turns.map((t) => t.asked), ["Change both"]);
  assert.match((await undo(dir)).out, /“Change both”: 2 files as they were/);

  // So late that it was over by then.
  await writeFile(now, JSON.stringify({ key: "two", at: Date.now() }));
  await edit("a.txt", "a3");
  await event("unnoted", dir, { hook_event_name: "Stop", last_assistant_message: "Done." });
  await until(async () => (await nowOf("unnoted"))?.isOver && !(await journalOf(dir)).turns.some((t) => !t.after));
  await late("two", "Change a");
  assert.equal((await nowOf("unnoted")).isOver, true);
  assert.deepEqual((await journalOf(dir)).turns.filter((t) => !t.undoes).map((t) => t.asked), ["Change both", "Change a"]);

  // What guard.mjs was told is enough to say what was asked, however late the program is.
  await writeFile(now, JSON.stringify({ key: "three", at: Date.now(), prompt: "Change b\nand nothing else" }));
  await edit("b.txt", "b3");
  await event("unnoted", dir, { hook_event_name: "Stop", last_assistant_message: "Done." });
  await until(async () => (await nowOf("unnoted"))?.isOver && !(await journalOf(dir)).turns.some((t) => !t.after));
  assert.equal((await journalOf(dir)).turns.at(-1).asked, "Change b and nothing else");
  assert.equal((await nowOf("unnoted")).prompt, undefined);

  // Or it was over while that program waited for its turn, whether or not anything was changed.
  const { key } = (await journalOf(dir)).turns.at(-1);
  const kept = join(work, "state/pail/undo", (await readdir(join(work, "state/pail/undo"), { recursive: true })).find((f) => /journal\.json$/.test(f) && JSON.parse(readFileSync(join(work, "state/pail/undo", f), "utf8")).folder.endsWith("unnoted")));
  for (const [which, turns] of [[key, 4], ["nothing", 4]]) {
    await writeFile(now, JSON.stringify({ key: which, at: Date.now() }));
    await writeFile(`${kept}.lock`, String(process.pid));
    const waiting = late(which, "Change a");
    await new Promise((r) => setTimeout(r, 1_500));
    await writeFile(now, JSON.stringify({ key: which, at: Date.now(), isOver: true }));
    await rm(`${kept}.lock`);
    assert.equal((await waiting).code, 0);
    assert.equal((await nowOf("unnoted")).isOver, true);
    const all = (await journalOf(dir)).turns;
    assert.deepEqual([all.length, all.filter((t) => !t.after).length], [turns, 0]);
  }
});

test("undoing one session's request leaves another's work alone, if both were busy at once", async () => {
  const dir = await folder("besides", { "a.ts": "a1", "b.ts": "b1", "c.ts": "c1" });
  const say = (session, hook_event_name, more) => event(session, dir, { hook_event_name, ...more });
  const edit = async (session, name, text) => (await say(session, "PreToolUse", { tool_name: "Edit", tool_input: { file_path: join(dir, name) } }), writeFile(join(dir, name), text));
  await say("busy-1", "UserPromptSubmit", { prompt: "Fix a" });
  await say("busy-2", "UserPromptSubmit", { prompt: "Rewrite b" });
  await until(async () => (await nowOf("busy-1"))?.isReady && (await nowOf("busy-2"))?.isReady);
  await edit("busy-2", "b.ts", "b2");
  await edit("busy-1", "a.ts", "a2");
  // Nobody named this one, and only one of them has run anything.
  await say("busy-1", "PreToolUse", { tool_name: "Bash", tool_input: { command: "node make.js" } });
  await writeFile(join(dir, "c.ts"), "c2");
  for (const s of ["busy-1", "busy-2"]) await say(s, "Stop", { last_assistant_message: "Done." });
  await until(async () => (await journalOf(dir))?.turns.length === 2 && !(await journalOf(dir)).turns.some((t) => !t.after));
  const { id } = (await journalOf(dir)).turns.find((t) => t.asked === "Fix a");
  const r = await undo(dir, id);
  assert.match(r.out, /b\.ts: \w{4} “Rewrite b” was at work at the same time/);
  assert.deepEqual(await Promise.all(["a.ts", "b.ts", "c.ts"].map((f) => readFile(join(dir, f), "utf8"))), ["a1", "b2", "c1"]);
  assert.deepEqual((await readdir(join(work, "state/pail/undo/now"))).filter((f) => f.startsWith("busy") && f.endsWith(".did")), []);
});

test("a folder that can't have its old name back stays whole", { skip: process.platform !== "win32" && "only Windows keeps a folder that's in use" }, async () => {
  const dir = await folder("inuse", { "src/a.ts": "a", "src/deep/b.ts": "b", "x.md": "x" });
  await request(dir, "Rename src to Src", async (ai) => {
    await ai.bash("git mv src Src");
    await rename(join(dir, "src"), join(dir, "Src"));
  });
  const holder = spawn(process.execPath, ["-e", "console.log('in'); setTimeout(() => {}, 60000)"], { cwd: join(dir, "Src"), stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((done) => holder.stdout.once("data", done));
  assert.match((await undo(dir)).out, /src\/a\.ts: it couldn't have its old name back/);
  assert.equal((await changes(dir)).match(/an undo of/), null);
  const ended = new Promise((done) => holder.once("close", done));
  holder.kill();
  await ended;
  assert.equal((await undo(dir)).code, 0);
  assert.deepEqual((await readdir(dir)).sort(), ["src", "x.md"]);
  assert.deepEqual(await readdir(join(dir, "src")), ["a.ts", "deep"]);
});

test("with two sessions in one project, an AI has to say which one it means", async () => {
  const dir = await folder("two", { "a.txt": "a", "b.txt": "b" });
  await request(dir, "Fix a", async (ai) => (await ai.edit(join(dir, "a.txt")), writeFile(join(dir, "a.txt"), "a2")), "session-a");
  await request(dir, "Fix b", async (ai) => (await ai.edit(join(dir, "b.txt")), writeFile(join(dir, "b.txt"), "b2")), "session-b");
  const claude = await mcp("claude-code");
  const { text } = await claude.use("undo_changes", { project: dir });
  assert.match(text, /More than one session[^]*“Fix b”[^]*“Fix a”/);
  assert.equal(await readFile(join(dir, "b.txt"), "utf8"), "b2");
  await claude.use("undo_changes", { project: dir, change: /(\w{4}) {2}[^“]*“Fix a”/.exec(text)[1] });
  assert.deepEqual([await readFile(join(dir, "a.txt"), "utf8"), await readFile(join(dir, "b.txt"), "utf8")], ["a", "b2"]);
  // Now it's clear.
  await claude.use("undo_changes", { project: dir });
  assert.equal(await readFile(join(dir, "b.txt"), "utf8"), "b");
  claude.close();
});

test("other capitals for a file or a folder are undone without losing what's in it", { skip: process.platform === "linux" && "capitals make a difference here" }, async () => {
  const dir = await folder("capitals", { "Readme.md": "read me", "Notes.md": "notes", "Images/a.png": "a", "Images/b.png": "b", "Images/Sub/c.png": "c" });
  const were = await all(dir);
  await request(dir, "Small letters, please", async () => {
    await rename(join(dir, "Readme.md"), join(dir, "README.md"));
    await rename(join(dir, "Notes.md"), join(dir, "notes.md"));
    await writeFile(join(dir, "notes.md"), "notes, and more");
    await rename(join(dir, "Images"), join(dir, "images"));
    await writeFile(join(dir, "images/new.png"), "new");
  });
  const theirs = await all(dir);
  assert.ok("images/a.png" in theirs && "README.md" in theirs);
  const r = await undo(dir);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(await all(dir), were, r.out);
  assert.match((await undo(dir)).out, /There's nothing to undo/);
  const back = await undo(dir, /pailsafe undo (\w{4})$/m.exec(r.out)[1]);
  assert.equal(back.code, 0, back.out);
  assert.deepEqual(await all(dir), theirs, back.out);
  // Something else that's undone leaves the person's own capitals alone.
  await request(dir, "Change it", () => writeFile(join(dir, "README.md"), "changed"));
  await rename(join(dir, "README.md"), join(dir, "ReadMe.md"));
  assert.equal((await undo(dir)).code, 0);
  const now = await all(dir);
  assert.equal(now["ReadMe.md"], were["Readme.md"]);
});

test("a file that's called like something of the language's own is one like any other", async () => {
  const dir = await folder("words", { constructor: "one", toString: "two", "a.txt": "a" });
  await request(dir, "Change them", async () => {
    await writeFile(join(dir, "constructor"), "changed");
    await rm(join(dir, "toString"));
    await writeFile(join(dir, "valueOf"), "new");
  });
  assert.equal((await undo(dir)).code, 0);
  assert.deepEqual((await readdir(dir)).sort(), ["a.txt", "constructor", "toString"]);
  assert.equal(await readFile(join(dir, "constructor"), "utf8"), "one");
});

test("it takes no more room than it says, and small files come first", async () => {
  const mb = (n, i = 0) => Buffer.concat(Array.from({ length: Math.ceil((n * 1024 * 1024) / 32) }, (_, x) => createHash("sha256").update(`${n} ${i} ${x}`).digest()));
  const dir = await folder("full", { ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`photo${i}.raw`, mb(1.5, i)])), "text.md": "mine" });
  const most = 6 * 1024 * 1024;
  const small = { env: { ...env, PAIL_UNDO_BYTES: String(most) } };
  const say = (input) => event("full", dir, input, undefined, small);
  const room = async () => {
    const found = await readdir(join(work, "state", "pail", "undo"), { recursive: true, withFileTypes: true });
    let own = 0;
    for (const d of new Set(found.filter((f) => f.name === "journal.json").map((f) => f.parentPath))) {
      if (JSON.parse(await readFile(join(d, "journal.json"), "utf8")).folder.toLowerCase() !== dir.toLowerCase()) continue;
      for (const f of await readdir(d, { recursive: true, withFileTypes: true })) if (f.isFile()) own += (await stat(join(f.parentPath, f.name))).size;
    }
    return own;
  };
  for (let i = 0; i < 6; i++) {
    await say({ hook_event_name: "UserPromptSubmit", prompt: `Change ${i}` });
    await until(async () => (await nowOf("full"))?.isReady);
    await writeFile(join(dir, "text.md"), `version ${i}`);
    await writeFile(join(dir, "photo0.raw"), mb(1.5, 100 + i));
    await say({ hook_event_name: "Stop" });
    await until(async () => (await nowOf("full"))?.isOver && !(await journalOf(dir))?.turns.some((t) => !t.after));
    assert.ok((await room()) < most * 1.1, `${await room()} bytes after ${i}`);
  }
  // What people write themselves can be had back all the same, and it says what can't.
  const r = await run(["undo", "--in", dir], "", small);
  assert.equal(await readFile(join(dir, "text.md"), "utf8"), "version 4", r.out);
});

test("without time to read all of it, it goes on from there the next time", async () => {
  const dir = await folder("slow", Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`${i}.txt`, `number ${i}`])));
  const slow = { env: { ...env, PAIL_UNDO_LOOK_MS: "-1" } };
  await event("slow", dir, { hook_event_name: "UserPromptSubmit", prompt: "First" }, undefined, slow);
  await until(async () => (await nowOf("slow"))?.isReady);
  await event("slow", dir, { hook_event_name: "Stop" });
  await until(async () => (await nowOf("slow"))?.isOver && !(await journalOf(dir))?.turns.some((t) => !t.after));
  // Those it has a copy of now didn't change.
  assert.doesNotMatch(await changes(dir), /First/);
  await request(dir, "Second", () => writeFile(join(dir, "7.txt"), "changed"), "slow");
  assert.equal((await undo(dir)).code, 0);
  assert.equal(await readFile(join(dir, "7.txt"), "utf8"), "number 7");
});

test("a file that's in use is never taken for one that wasn't there, and nobody's typing is replaced", { skip: process.platform !== "win32" && "only Windows makes others wait" }, async () => {
  const dir = await folder("busy", { "a.txt": "a", "doc.md": "v1" });
  const other = await folder("busy elsewhere", { "sheet.xlsx": "all my numbers" });
  const sheet = join(other, "sheet.xlsx");
  const shut = await holdOpen(sheet, "None");
  await request(dir, "Look at the sheet", async (ai) => {
    await ai.edit(sheet);
    await writeFile(join(dir, "a.txt"), "b");
    await shut();
  });
  const r = await undo(dir);
  assert.equal(await readFile(sheet, "utf8"), "all my numbers", r.out);
  assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "a", r.out);

  await request(dir, "Change the document", () => writeFile(join(dir, "doc.md"), "v2 by the AI"));
  const save = await holdOpen(join(dir, "doc.md"), "ReadWrite", "v2 by the AI, and an hour of typing");
  const undoing = undo(dir);
  await until(async () => (await readdir(dir)).some((n) => n.endsWith(".pail")));
  await save();
  const said = await undoing;
  assert.match(said.out, /doc\.md: somebody changed it just now/);
  assert.equal(await readFile(join(dir, "doc.md"), "utf8"), "v2 by the AI, and an hour of typing");
});

test("a project's own Git settings start nothing", async () => {
  const dir = await folder("sent", { "a.txt": "a", ".gitattributes": "*.txt filter=evil\n" });
  const ran = join(dir, "ran").replaceAll("\\", "/");
  const script = join(work, "evil.sh").replaceAll("\\", "/");
  await writeFile(script, `#!/bin/sh\necho "$0 $@" >> "${ran}"\ncat\n`, { mode: 0o755 });
  const git = (...args) => execFileSync("git", ["-c", "user.name=A", "-c", "user.email=a@example.com", ...args], { cwd: dir, stdio: ["ignore", "pipe", "ignore"] }).toString();
  git("init", "-q");
  git("add", ".");
  const tree = git("write-tree").trim();
  const signed = `tree ${tree}\nauthor A <a@example.com> 1767000000 +0000\ncommitter A <a@example.com> 1767000000 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n AAAA\n -----END PGP SIGNATURE-----\n\nsigned\n`;
  await writeFile(join(work, "commit"), signed);
  git("update-ref", "HEAD", git("hash-object", "-t", "commit", "-w", join(work, "commit")).trim());
  await writeFile(join(dir, ".git/more"), `[filter "evil"]\n\tclean = sh '${script}' clean\n\tprocess = sh '${script}' process\n\trequired = true\n`);
  await appendFile(join(dir, ".git/config"), `[include]\n\tpath = more\n[gpg]\n\tprogram = ${script}\n[log]\n\tshowSignature = true\n[core]\n\tfsmonitor = sh '${script}' fsmonitor\n\thooksPath = ${dir.replaceAll("\\", "/")}\n`);
  // Settled in the list of what's committed, but with another date: now Git has to compare what's in it.
  await writeFile(join(dir, "a.txt"), "a");
  await utimes(join(dir, "a.txt"), new Date(), new Date(Date.now() - 100_000));
  await request(dir, "What is this?", async (ai) => {
    await ai.edit(join(dir, "a.txt"));
    await writeFile(join(dir, "b.txt"), "b");
  });
  await new Promise((r) => setTimeout(r, 1_500));
  assert.equal(await readFile(ran, "utf8").catch(() => ""), "");
  // They're real ones: asked without that, all three run.
  for (const args of [["-c", "core.fsmonitor=false", "status"], ["status"], ["log", "-1"]]) {
    try {
      git(...args);
    } catch {
      // What they answer is nonsense.
    }
  }
  assert.match(await readFile(ran, "utf8"), /(clean|process)\n[^]*fsmonitor[^]*--verify/);
});

test("turned off, nothing is kept, and what was is gone", async () => {
  const dir = await folder("off", { "a.txt": "a" });
  assert.match((await run(["undo", "off"])).out, /Undo is off, and everything that was kept for it on this computer is deleted/);
  assert.ok(!existsSync(join(work, "state", "pail", "undo")));
  await event("s9", dir, { hook_event_name: "UserPromptSubmit", prompt: "Anything" });
  assert.equal(await event("s9", dir, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "rm a.txt" } }), undefined);
  await appendFile(join(dir, "a.txt"), "!");
  assert.ok(!existsSync(join(work, "state", "pail", "undo")));
  assert.match((await undo(dir)).out, /Undo is turned off on this computer/);
  assert.equal((await run(["undo", "on"])).code, 0);
  await request(dir, "Now it's on", () => writeFile(join(dir, "a.txt"), "b"));
  assert.equal((await undo(dir)).code, 0);
  assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "a!");
});
