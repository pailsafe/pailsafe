// What the plugin does around an AI's commands, given the JSON Claude Code gives it.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";
import { standIn } from "./stand-in.mjs";

let pail, run, folder, openCopy, keys, work, env, close;
let photos;
before(async () => {
  ({ pail, run, folder, openCopy, keys, work, env, close } = await standIn());
  photos = await folder("Photos", { "2019/beach.jpg": "beach", "2020/snow.jpg": "snow" });
  assert.equal((await run(["setup"], keys.uploadToken)).code, 0);
});
after(() => close());

/** Uploads that Pail doesn't answer yet. Whatever a test finds, the next one starts without them. */
const held = [];
const hold = () => (pail.onUpload = () => new Promise((go) => held.push(go)));
const letGo = () => {
  pail.onUpload = null;
  for (const go of held.splice(0)) go();
};
afterEach(letGo);

/** What Claude Code gets back: null if the hook had nothing to say. */
async function hook(input, options) {
  const r = await run(["hook"], JSON.stringify({ session_id: "s", cwd: work, ...input }), options);
  assert.equal(r.code, 0, r.out);
  return r.out.trim() ? JSON.parse(r.out) : null;
}
const bash = (command, options = {}) => hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, ...options.input }, options.run);
const savedPaths = () => [...pail.uploads.values()].filter((u) => u.done).map((u) => openCopy(u).meta.path.split("/").slice(-2).join("/")).sort();
/** Makes the last save look this old, so a recent one doesn't count. */
const longAgo = async () => {
  const dir = join(work, "state", "pail");
  for (const f of await readdir(dir)) {
    if (f.endsWith(".tried")) await rm(join(dir, f));
    if (!f.endsWith(".json")) continue;
    const state = JSON.parse(await readFile(join(dir, f), "utf8"));
    await writeFile(join(dir, f), JSON.stringify({ ...state, savedAt: "2026-01-01T00:00:00.000Z" }));
  }
};

test("with no folders chosen, it does nothing and asks Pail for nothing", async () => {
  pail.calls = [];
  assert.equal(await bash(`rm -rf ${photos}`), null);
  assert.equal(await hook({ hook_event_name: "SessionStart", source: "startup" }), null);
  assert.deepEqual(pail.calls, []);
});

test("protecting a folder saves it, and it can be listed and undone", async () => {
  const r = await run(["protect", photos]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Saved 2 files[^]*saves what changes in it by itself/);
  assert.equal((await run(["protect"])).out.trim(), photos);
  assert.deepEqual(savedPaths(), ["2019/beach.jpg", "2020/snow.jpg"]);
});

test("a path on another computer isn't looked up before anyone has agreed to the command", { skip: process.platform !== "win32" }, async () => {
  // Nothing answers there, and Windows takes 20 seconds to find that out.
  const from = Date.now();
  await bash(`rm -rf "\\\\\\\\192.0.2.1\\\\share\\\\x" ${photos}/nothing`);
  assert.ok(Date.now() - from < 10_000, `${Date.now() - from} ms`);
});

test("before a command that deletes, what changed is saved, and the command is left to the usual rules", async () => {
  await writeFile(join(photos, "2020", "new.jpg"), "taken since");
  const said = await bash(`rm -rf "${photos}/2020"`);
  assert.match(said.hookSpecificOutput.additionalContext, /Before this ran, Pail saved a copy\. Saved 1 file/);
  assert.equal(said.hookSpecificOutput.permissionDecision, undefined);
  assert.deepEqual(savedPaths(), ["2019/beach.jpg", "2020/new.jpg", "2020/snow.jpg"]);
  // Nothing new since: nothing to say.
  assert.equal(await bash(`rm -rf "${photos}/2020"`), null);
});

test("it knows its folder however a command gets at it", async () => {
  const slashed = photos.replace(/\\/g, "/");
  const ways = {
    "from inside": () => bash("rm *.jpg", { input: { cwd: join(photos, "2019") } }),
    "from above, by name": () => bash("mv Photos/2019 /elsewhere"),
    "from above, all of it": () => bash("find . -name '*.jpg' -delete"),
    "in PowerShell": () => hook({ hook_event_name: "PreToolUse", tool_name: "PowerShell", tool_input: { command: `Remove-Item -Recurse "${photos}"` }, cwd: "/" }),
    "with forward slashes": () => bash(`shred ${slashed}/2019/beach.jpg`, { input: { cwd: "/" } }),
    "as Git Bash writes it": () => bash(`rm -r ${slashed.replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`)}`, { input: { cwd: "/" } }),
    "from beside it": () => bash("rm -rf ../Photos/2019", { input: { cwd: join(work, "other") } }),
    "from beside it, all of it": () => bash("rm -rf ../*", { input: { cwd: join(work, "other") } }),
    "after going up": () => bash("cd .. && cd .. && rm -rf *", { input: { cwd: join(work, "other", "deep") } }),
    "by the start of its name": () => bash(`rm -rf ${slashed.slice(0, -3)}*`, { input: { cwd: "/" } }),
    "through a script": () => bash(`python3 -c "import shutil; shutil.rmtree('${slashed}')"`, { input: { cwd: "/" } }),
  };
  let n = 0;
  for (const [how, go] of Object.entries(ways)) {
    await writeFile(join(photos, "2019", "beach.jpg"), `beach ${++n}`);
    const said = await go();
    assert.match(said?.hookSpecificOutput.additionalContext ?? "nothing", /Saved 1 file/, how);
  }
});

test("reading, and what's somewhere else, costs nothing", async () => {
  await writeFile(join(photos, "2019", "beach.jpg"), "changed again");
  await longAgo();
  pail.calls = [];
  for (const command of [`ls -la ${photos}`, "cat Photos/2019/beach.jpg | wc -c", "cd Photos && ls"]) assert.equal(await bash(command), null, command);
  assert.equal(await bash("rm -rf build", { input: { cwd: join(work, "..", "another-project") } }), null);
  assert.deepEqual(pail.calls, []);
});

test("commands and edits that only might matter are covered by a copy up to ten minutes old", async () => {
  const edit = () => hook({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(photos, "2019", "beach.jpg") } });
  assert.match((await edit()).hookSpecificOutput.additionalContext, /Saved 1 file/);
  await writeFile(join(photos, "2019", "beach.jpg"), "edited");
  assert.equal(await edit(), null);
  assert.equal(await bash("npx prettier --write Photos"), null);
  await longAgo();
  assert.match((await bash("npx prettier --write Photos")).hookSpecificOutput.additionalContext, /Saved 1 file/);
});

test("if the copy can't be made, the owner is asked before the command runs", async () => {
  await writeFile(join(photos, "2020", "snow.jpg"), "more snow");
  pail.refuse = { status: 413, error: "archive_cap", message: "This account is full" };
  const said = await bash("rm -rf Photos");
  assert.equal(said.hookSpecificOutput.permissionDecision, "ask");
  assert.match(said.hookSpecificOutput.permissionDecisionReason, /could change files in .*Photos[^]*This account is full/);
  // Not for something that only might.
  await longAgo();
  assert.equal(await bash("npm test", { input: { cwd: photos } }), null);
  // Said once, at the start.
  assert.match((await hook({ hook_event_name: "SessionStart", source: "startup" })).systemMessage, /couldn't save everything[^]*This account is full/);
  pail.refuse = null;
});

test("nor does it wait for ever for a big one, which isn't cut off and holds nothing else up", async () => {
  const snow = "even more snow";
  await writeFile(join(photos, "2020", "snow.jpg"), snow);
  await longAgo();
  hold();
  const quick = { run: { env: { ...env, PAIL_HOOK_PATIENCE_MS: "1500" } } };
  // Something that only might matter gets it going, and is held up for a moment, once.
  assert.equal(await bash("npm test", { input: { cwd: photos }, ...quick }), null);
  for (const command of ["git status", "npm run build", "node -v"]) {
    const started = performance.now();
    assert.equal(await bash(command, { input: { cwd: photos } }), null, command);
    // Being held up takes 5 seconds.
    assert.ok(performance.now() - started < 4_900, command);
  }
  const said = await bash("rm -rf Photos", quick);
  assert.equal(said.hookSpecificOutput.permissionDecision, "ask");
  assert.match(said.hookSpecificOutput.permissionDecisionReason, /still saving it/);
  // All that time it was the same upload, and it gets there.
  assert.equal(held.length, 1);
  letGo();
  assert.equal(await bash("rm -rf Photos"), null);
  assert.ok([...pail.uploads.values()].some((u) => u.done && openCopy(u).bytes.toString() === snow));
});

test("folders share one wait, and two that are chosen at once are both kept", async () => {
  const names = ["One", "Two", "Three"];
  const folders = await Promise.all(names.map((n) => folder(n, { "a.txt": n })));
  for (const r of await Promise.all(folders.map((f) => run(["protect", f])))) assert.equal(r.code, 0, r.out);
  assert.deepEqual((await run(["protect"])).out.trim().split("\n").sort(), [photos, ...folders].sort());

  for (const f of folders) await writeFile(join(f, "a.txt"), "changed");
  hold();
  const started = performance.now();
  const said = await bash("rm -rf *", { run: { env: { ...env, PAIL_HOOK_PATIENCE_MS: "3000" } } });
  // One after the other would be 9 seconds.
  assert.ok(performance.now() - started < 8_900);
  for (const n of names) assert.match(said.hookSpecificOutput.permissionDecisionReason, new RegExp(`\\b${n}\\b`));
  letGo();
  assert.equal(await bash("rm -rf *"), null);

  // One that's gone is only spoken of when a session starts.
  await rm(folders[0], { recursive: true });
  assert.equal(await bash("rm -rf dist"), null);
  assert.match((await hook({ hook_event_name: "SessionStart", source: "startup" })).systemMessage, /One isn't there\. If it's gone for good: npx pailsafe unprotect/);
  for (const r of await Promise.all(folders.map((f) => run(["unprotect", f])))) assert.equal(r.code, 0, r.out);
  assert.equal((await run(["protect"])).out.trim(), photos);
});

test("many at once don't get in each other's way", async () => {
  const names = ["A", "B", "C", "D", "E", "F"];
  const folders = await Promise.all(names.map((n) => folder(n, { "a.txt": n })));
  for (const what of ["protect", "unprotect"]) {
    const reading = names.map(() => run(["protect"]));
    for (const r of await Promise.all([...folders.map((f) => run([what, f])), ...reading])) assert.equal(r.code, 0, r.out);
    assert.equal((await run(["protect"])).out.trim().split("\n").length, what === "protect" ? 7 : 1);
  }
});

test("what a stopped program left behind holds nobody up, and what's in use isn't taken away", async () => {
  const lock = join(env.PAIL_CONFIG_DIR, "protected.json.lock");
  const ended = spawnSync(process.execPath, ["-e", "0"]).pid;
  const site = await folder("Locked", { "a.txt": "a" });
  await writeFile(lock, String(ended));
  assert.equal((await run(["protect", site])).code, 0);
  assert.equal(existsSync(lock), false);
  // This one is at work, and lets go of it in a moment.
  await writeFile(lock, String(process.pid));
  const waiting = run(["unprotect", site]);
  await new Promise((r) => setTimeout(r, 1_200));
  assert.equal(await readFile(lock, "utf8"), String(process.pid));
  await rm(lock);
  assert.equal((await waiting).code, 0);
  assert.deepEqual((await readdir(env.PAIL_CONFIG_DIR)).filter((f) => f.includes(".lock")), []);
});

test("a damaged list of folders is said, and stops nothing but deleting", async () => {
  const list = join(env.PAIL_CONFIG_DIR, "protected.json");
  const whole = await readFile(list, "utf8");
  await writeFile(list, whole.slice(0, -5));
  assert.equal(await bash("npm test"), null);
  const said = (await bash("rm -rf Photos")).hookSpecificOutput;
  assert.equal(said.permissionDecision, "ask");
  assert.match(said.permissionDecisionReason, /protected\.json is damaged/);
  assert.match((await hook({ hook_event_name: "SessionStart", source: "startup" })).systemMessage, /is damaged/);
  // Nor is it taken for an empty one, and written over.
  assert.equal((await run(["protect", photos])).code, 2);
  assert.equal(await readFile(list, "utf8"), whole.slice(0, -5));
  await writeFile(list, whole);
});

test("when a session starts, it saves what changed while nobody was looking", async () => {
  await writeFile(join(photos, "2021.jpg"), "new year");
  assert.equal(await hook({ hook_event_name: "SessionStart", source: "startup" }), null);
  assert.ok(savedPaths().includes("Photos/2021.jpg"));
  assert.match((await run(["unprotect", photos])).out, /isn't saved by itself any more/);
  await writeFile(join(photos, "2022.jpg"), "another");
  assert.equal(await bash("rm -rf Photos"), null);
  assert.equal(savedPaths().includes("Photos/2022.jpg"), false);
});
