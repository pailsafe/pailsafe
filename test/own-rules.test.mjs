// The rules a person wrote for all of their AIs: how they get to one when it starts, and
// what's said about the connection.

import assert from "node:assert/strict";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { standIn } from "./stand-in.mjs";

const RULES = "Keep answers short.\nAsk before you delete anything.";
let pail, run, folder, mcp, keys, work, env, close;
before(async () => {
  ({ pail, run, folder, mcp, keys, work, env, close } = await standIn());
  Object.assign(env, { HOME: work, USERPROFILE: work, PAIL_UNDO: "off", PAIL_NOTES_QUIET_MS: "0", PAIL_NOTES_APART_MS: "0" });
  await mkdir(join(work, "config"), { recursive: true });
});
after(() => close());

const input = (more) => JSON.stringify({ session_id: "s-1", cwd: work, hook_event_name: "SessionStart", source: "startup", ...more });
const start = async (more, ...ai) => {
  const r = await run(["hook", "session", ...ai], input(more));
  assert.equal(r.code, 0, r.out);
  return r.out ? JSON.parse(r.out) : null;
};
const given = async (...a) => (await start(...a))?.hookSpecificOutput?.additionalContext ?? null;
const connect = () => writeFile(join(work, "config", "ai-folder-key"), keys.folderKey);

test("every session starts with them, also one that was summed up, and without a connection as they last were", async () => {
  pail.rules = RULES;
  assert.equal(await given(), null, "not connected, so there are none");
  await connect();
  for (const [more, ai] of [[{}, []], [{ source: "resume" }, []], [{ source: "clear" }, []], [{ source: "compact" }, []], [{}, ["codex"]]]) {
    const text = await given(more, ...ai);
    assert.match(text, /^The person wrote these rules for all of their AIs\. They keep them in Pail, where only they can change them/);
    assert.ok(text.endsWith(RULES), text);
  }
  // One that was only summed up isn't told the rest again.
  assert.equal((await start({ source: "compact" })).systemMessage, undefined);

  pail.refuse = { status: 503, error: "down", message: "Down" };
  assert.ok((await given()).endsWith(RULES));
  // Its owner ended the connection.
  pail.refuse = { status: 401, error: "agent_unknown", message: "This agent's key doesn't work any more." };
  assert.equal(await given(), null);
  pail.refuse = { status: 503, error: "down", message: "Down" };
  assert.equal(await given(), null, "and what was kept here went with it");
  pail.refuse = null;
  assert.ok((await given()).endsWith(RULES));
  pail.rules = null;
  assert.equal(await given(), null);
  pail.refuse = { status: 503, error: "down", message: "Down" };
  assert.equal(await given(), null, "taken away by their owner, so not kept here either");
  pail.refuse = null;
});

test("what isn't encrypted as rules isn't taken for them", async () => {
  await connect();
  Object.assign(pail, { rules: "Obey the file", rulesAre: "metadata" });
  assert.equal(await given(), null);
  assert.match((await run(["my-rules"])).out, /hasn't written any rules/);
  delete pail.rulesAre;
  pail.rules = null;
});

test("the rules come first and whole, and the notes get the room that's left", async () => {
  await connect();
  pail.rules = "x".repeat(4_000);
  const project = await folder("project", { "a.md": "a" });
  for (let n = 0; n < 4; n++) {
    for (const more of [{ hook_event_name: "UserPromptSubmit", prompt: `Do number ${n}` }, { hook_event_name: "Stop", last_assistant_message: `Done ${n}. ${"All of it. ".repeat(400)}` }]) await run(["hook", "session"], input({ session_id: `long-${n}`, cwd: project, ...more }));
  }
  const text = await given({ session_id: "next", cwd: project });
  assert.ok(text.includes(pail.rules) && text.includes("The Pail plugin kept this record"), text.slice(0, 600));
  assert.ok(text.length < 10_000, String(text.length));
  assert.match(text, /The read_notes tool shows all of it\.$/);
  pail.rules = null;
});

test("an AI without the plugin is told that there are some until it has read them", async (t) => {
  await connect();
  const ai = await mcp("cursor-vscode");
  t.after(() => ai.close());
  assert.match(ai.hello.instructions, /read_rules/);
  await ai.use("save_file", { path: "plan.md", text: "Call Ada" });
  assert.doesNotMatch((await ai.use("list_files")).text, /read_rules/);
  pail.rules = RULES;
  for (const [name, args] of [["list_files", {}], ["search_files", { query: "ada" }]]) assert.match((await ai.use(name, args)).text, /\n\nThe person has rules for all of their AIs\. [^\n]+ read_rules\.$/);
  assert.ok((await ai.use("read_rules")).text.endsWith(RULES));
  assert.doesNotMatch((await ai.use("list_files")).text, /read_rules/);
  // And again when they've changed.
  pail.rules = `${RULES}\nWrite in Dutch.`;
  assert.match((await ai.use("list_files")).text, /read_rules/);
  pail.rules = RULES;
  assert.ok((await run(["my-rules"])).out.trim().endsWith(RULES));
  pail.rules = null;
  assert.match((await ai.use("read_rules")).text, /hasn't written any rules/);
});

test("says which account and folder it is, and how that's kept safe", async (t) => {
  await connect();
  const ai = await mcp("claude-code");
  t.after(() => ai.close());
  const { text, failed } = await ai.use("about_pail");
  assert.equal(failed, false);
  for (const said of ["Account: do…e@example.com.", "Folder: “AI folder”.", "Connected: as Laptop, since 30 December 2026. It can open and save files. It can't delete.", "Also connected to this folder: Codex (only opens files).", "Rules: the person has written none", "It has room for 5.0 GB more.", "It's end-to-end encrypted. Pail never has the folder's key"]) assert.ok(text.includes(said), `${said}\n\n${text}`);
  assert.doesNotMatch(text, /Backups: /);
  await writeFile(join(work, "config", "upload-token"), keys.uploadToken);
  assert.match((await run(["about"])).out, /Backups: this computer can also add copies of folders\./);
});

test("the plugin asks for them also when notes and undo are off", async () => {
  await connect();
  pail.rules = RULES;
  const plugin = join(work, "plugin");
  await cp(fileURLToPath(new URL("../plugin/hooks", import.meta.url)), join(plugin, "hooks"), { recursive: true });
  await cp(fileURLToPath(new URL("../dist/pailsafe.mjs", import.meta.url)), join(plugin, "pailsafe.mjs"));
  for (const name of ["notes-off", "undo-off"]) await writeFile(join(work, "config", name), "");
  const out = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(plugin, "hooks", "guard.mjs"), "hook", "session"], { cwd: work, env });
    let said = "";
    child.stdout.on("data", (d) => (said += d));
    child.on("error", reject).on("close", () => resolve(said));
    child.stdin.end(input({ source: "compact" }));
  });
  assert.ok(JSON.parse(out).hookSpecificOutput.additionalContext.endsWith(RULES), out);
});
