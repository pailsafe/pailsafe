// Folders their owner gave to one AI only: each AI on this computer opens its own, and
// what one of them does goes nowhere the others can see.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import sodium from "libsodium-wrappers-sumo";
import { standIn } from "./stand-in.mjs";

let pail, run, folder, mcp, openInFolder, newFolder, folderOf, keys, work, env, close;
let claude, codex, hermes, codexKey;
before(async () => {
  ({ pail, run, folder, mcp, openInFolder, newFolder, folderOf, keys, work, env, close } = await standIn());
  await sodium.ready;
  Object.assign(env, { HOME: work, USERPROFILE: work, PAIL_NOTES_QUIET_MS: "0", PAIL_NOTES_APART_MS: "0", PAIL_UNDO: "off", PAIL_CONNECT_WAIT_MS: "300" });
  [claude, codex, hermes] = await Promise.all(["claude-code", "codex-mcp-client", "hermes-agent"].map((name) => mcp(name)));
  codexKey = newFolder();
});
after(async () => {
  for (const ai of [claude, codex, hermes]) ai.close();
  await close();
});

/** The browser's side: the owner chooses, and the keys go back sealed. */
async function connect(ai, answer) {
  const asked = await ai.use("connect");
  const request = JSON.parse(Buffer.from(/\/connect#(\S+)/.exec(asked.text)[1], "base64url").toString());
  const sealed = Buffer.from(sodium.crypto_box_seal(JSON.stringify(answer), new Uint8Array(Buffer.from(request.publicKey, "base64url")))).toString("base64url");
  assert.match(await (await fetch(`http://127.0.0.1:${request.port}/connected?${new URLSearchParams({ state: request.state, sealed })}`)).text(), /Connected/);
  return request;
}
const config = async () => (await readdir(join(work, "config"))).filter((f) => f.startsWith("ai-folder-key")).sort();
const until = async (what) => {
  for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    const found = await what();
    if (found) return found;
  }
  assert.fail(`waited too long: ${what}`);
};
/** The paths and texts in the folder that a key opens, the newest of each. */
const inside = (key) => Object.fromEntries([...pail.uploads.values()].filter((u) => u.done && u.folder === folderOf(key).id).map((u) => openInFolder(u)).map((f) => [f.meta.path, f.bytes.toString()]));
async function session(ai, id, cwd, asked, said) {
  for (const input of [{ hook_event_name: "UserPromptSubmit", prompt: asked }, { hook_event_name: "Stop", last_assistant_message: said }]) {
    const r = await run(["hook", "session", ...(ai ? [ai] : [])], JSON.stringify({ session_id: id, cwd, ...input }));
    assert.equal(r.code, 0, r.out);
  }
}

test("a folder that's for one AI is opened by that one, and the others keep theirs", async () => {
  const request = await connect(codex, { folderKey: codexKey, onlyAsker: true });
  assert.deepEqual([request.by, request.apart], ["Codex", true]);
  assert.deepEqual(await config(), ["ai-folder-key-of-codex"]);
  // Another AI here has nothing from that.
  assert.ok((await claude.use("list_files")).failed);
  assert.ok((await run(["files"])).code !== 0);

  await connect(claude, { folderKey: keys.folderKey });
  assert.deepEqual(await config(), ["ai-folder-key", "ai-folder-key-of-codex"]);
  assert.equal((await claude.use("save_file", { path: "plan.md", text: "The shared plan" })).failed, false);
  assert.equal((await codex.use("save_file", { path: "secret.md", text: "Only for Codex" })).failed, false);

  // Which folder each of them sees, and searches.
  for (const [ai, mine, theirs] of [[codex, "secret.md", "plan.md"], [claude, "plan.md", "secret.md"], [hermes, "plan.md", "secret.md"]]) {
    const { text } = await ai.use("list_files");
    assert.ok(text.includes(mine) && !text.includes(theirs), text);
    assert.equal((await ai.use("open_file", { path: mine })).failed, false);
    assert.ok((await ai.use("open_file", { path: theirs })).failed);
  }
  assert.match((await codex.use("search_files", { query: "only codex" })).text, /secret\.md/);
  assert.doesNotMatch((await claude.use("search_files", { query: "only codex" })).text, /secret\.md/);
  assert.deepEqual([inside(keys.folderKey), inside(codexKey)], [{ "plan.md": "The shared plan" }, { "secret.md": "Only for Codex" }]);
});

test("each AI's notes go to its own folder, and what's told to one isn't in the other's", async () => {
  const site = await folder("Garden", { "a.txt": "a" });
  // The first session on a computer is the one that says notes are kept.
  assert.match((await run(["hook", "session", "codex"], JSON.stringify({ session_id: "c-1", cwd: site, hook_event_name: "SessionStart", source: "startup" }))).out, /leaves a short note/);
  await session("codex", "c-1", site, "Plant the roses", "The roses are in.");
  await session("", "k-1", site, "Water the lawn", "The lawn is wet.");
  await until(() => inside(codexKey)["notes/garden.md"] && inside(keys.folderKey)["notes/garden.md"]);
  const [theirs, shared] = [inside(codexKey)["notes/garden.md"], inside(keys.folderKey)["notes/garden.md"]];
  assert.ok(theirs.includes("Plant the roses") && !theirs.includes("Water the lawn"), theirs);
  assert.ok(shared.includes("Water the lawn") && !shared.includes("Plant the roses"), shared);
  // Asked for in a conversation, it's the same.
  assert.equal((await codex.use("leave_note", { project: site, note: "Prune in March." })).failed, false);
  await until(() => inside(codexKey)["notes/garden.md"].includes("Prune in March."));
  assert.doesNotMatch(inside(keys.folderKey)["notes/garden.md"], /Prune/);
  assert.match((await codex.use("read_notes", { project: site })).text, /Prune in March\./);
  assert.doesNotMatch((await claude.use("read_notes", { project: site })).text, /Prune|roses/);
  // What the next session is given by itself, too.
  const given = async (...ai) => JSON.parse((await run(["hook", "session", ...ai], JSON.stringify({ session_id: "next", cwd: site, hook_event_name: "SessionStart", source: "startup" }))).out).hookSpecificOutput.additionalContext;
  assert.match(await given("codex"), /The roses are in\./);
  assert.doesNotMatch(await given("codex"), /lawn/);
  assert.match(await given(), /The lawn is wet\./);
  assert.doesNotMatch(await given(), /roses|Prune/);
});

test("an AI that may only read is told so once, plainly, and nobody is nagged about notes it can't leave", async () => {
  await connect(hermes, { folderKey: newFolder({ to: folderOf(keys.folderKey), mayAdd: false }), onlyAsker: true });
  assert.match((await hermes.use("list_files")).text, /plan\.md/);
  const no = await hermes.use("save_file", { path: "mine.md", text: "Mine" });
  assert.ok(no.failed);
  assert.match(no.text, /can look and open files, but not add any/);
  const site = await folder("Shop", { "a.txt": "a" });
  assert.match((await hermes.use("leave_note", { project: site, note: "All sold." })).text, /can look and open files, but not add any/);
  const start = await run(["hook", "session"], JSON.stringify({ session_id: "after", cwd: site, hook_event_name: "SessionStart", source: "startup" }));
  assert.doesNotMatch(start.out, /not add any/);
  assert.equal(inside(keys.folderKey)["mine.md"], undefined);
});

test("given the folder that's for all of them, an AI's own key is gone from this computer", async () => {
  await connect(codex, { folderKey: keys.folderKey });
  assert.deepEqual(await config(), ["ai-folder-key", "ai-folder-key-of-hermes-agent"]);
  assert.match((await codex.use("list_files")).text, /plan\.md/);
  assert.equal(await readFile(join(work, "config", "ai-folder-key"), "utf8"), keys.folderKey);
  assert.equal(existsSync(join(work, "config", "ai-folder-key-of-codex")), false);
});
