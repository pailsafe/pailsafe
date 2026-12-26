// The Claude Code plugin as it's installed: a folder of files, with nothing built or fetched afterwards.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { program, standIn } from "./stand-in.mjs";

let pail, run, folder, keys, work, close;
let plugin;
before(async () => {
  ({ pail, run, folder, keys, work, close } = await standIn());
  // Claude Code copies it somewhere else, away from everything around it here.
  plugin = join(work, "installed");
  await cp(fileURLToPath(new URL("../plugin", import.meta.url)), plugin, { recursive: true });
});
after(() => close());

const json = async (...path) => JSON.parse(await readFile(join(plugin, ...path), "utf8"));
/** The program and its arguments, as Claude Code starts what the plugin names. */
const started = ({ command, args }) => {
  assert.equal(command, "node");
  const [at, ...rest] = args.map((a) => a.replaceAll("${CLAUDE_PLUGIN_ROOT}", plugin));
  assert.ok(existsSync(at), at);
  return { at, rest };
};
const onCommand = async (input, options = {}) => {
  const { hooks } = await json("hooks", "hooks.json");
  const [entry] = hooks[input.hook_event_name];
  const { at, rest } = started(entry.hooks[0]);
  const r = await run(rest, JSON.stringify({ session_id: "s", cwd: work, ...input }), { at, ...options });
  assert.equal(r.code, 0, r.out);
  return r.out.trim() ? JSON.parse(r.out) : null;
};

test("it carries the same program as the npm package", async () => {
  assert.ok((await readFile(join(plugin, "pailsafe.mjs"))).equals(await readFile(program)));
  const { at } = started(Object.values((await json(".mcp.json")).mcpServers)[0]);
  assert.match((await run(["--version"], "", { at })).out, new RegExp((await json(".claude-plugin", "plugin.json")).version.replaceAll(".", "\\.")));
});

test("its hook does nothing until a folder is chosen, and then saves before a command that deletes", async () => {
  const photos = await folder("Photos", { "beach.jpg": "beach" });
  const removing = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: `rm -rf "${photos}"` } };
  assert.equal((await run(["setup"], keys.uploadToken)).code, 0);
  pail.calls = [];
  assert.equal(await onCommand(removing), null);
  assert.equal(await onCommand({ hook_event_name: "SessionStart", source: "startup" }), null);
  assert.deepEqual(pail.calls, []);

  assert.equal((await run(["protect", photos])).code, 0);
  await writeFile(join(photos, "snow.jpg"), "taken since");
  assert.match((await onCommand(removing)).hookSpecificOutput.additionalContext, /Saved 1 file/);
});
