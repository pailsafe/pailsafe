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
/** What everything the plugin runs on this has to say. */
const onEvent = async (input) => {
  const { hooks } = await json("hooks", "hooks.json");
  const said = [];
  for (const { matcher, hooks: these } of hooks[input.hook_event_name]) {
    if (matcher && !matcher.split("|").includes(input.tool_name ?? input.source)) continue;
    for (const one of these) {
      const { at, rest } = started(one);
      const r = await run(rest, JSON.stringify({ session_id: "s", cwd: work, ...input }), { at });
      assert.equal(r.code, 0, r.out);
      if (r.out.trim()) said.push(JSON.parse(r.out));
    }
  }
  return said;
};

test("it carries the same program as the npm package", async () => {
  assert.ok((await readFile(join(plugin, "pailsafe.mjs"))).equals(await readFile(program)));
  const { at } = started(Object.values((await json(".mcp.json")).mcpServers)[0]);
  assert.match((await run(["--version"], "", { at })).out, new RegExp((await json(".claude-plugin", "plugin.json")).version.replaceAll(".", "\\.")));
});

test("it carries a session's note over to the next one, and leaves none once that's turned off", async () => {
  const start = { hook_event_name: "SessionStart", source: "startup", session_id: "next" };
  assert.match((await onEvent(start))[0].systemMessage, /^Pail leaves a short note/);
  // Nobody waits for it to be written down, and it is all the same.
  for (const input of [{ hook_event_name: "UserPromptSubmit", prompt: "Paint the shed" }, { hook_event_name: "Stop", last_assistant_message: "Two walls are done." }, { hook_event_name: "SessionEnd", reason: "other" }]) assert.deepEqual(await onEvent(input), []);
  let said;
  for (const end = Date.now() + 10_000; Date.now() < end && !/Paint the shed[^]*Two walls are done\./.test(said?.hookSpecificOutput?.additionalContext); ) [said] = await onEvent(start);
  assert.match(said.hookSpecificOutput.additionalContext, /- Paint the shed\n[^]*Two walls are done\./);
  assert.deepEqual((await onEvent({ ...start, source: "resume" })).filter((s) => s.hookSpecificOutput), []);
  assert.equal((await run(["notes", "off"])).code, 0);
  assert.deepEqual(await onEvent(start), []);
});

test("it does nothing before a command until a folder is chosen, and then saves before one that deletes", async () => {
  const photos = await folder("Photos", { "beach.jpg": "beach" });
  const removing = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: `rm -rf "${photos}"` } };
  assert.equal((await run(["setup"], keys.uploadToken)).code, 0);
  pail.calls = [];
  assert.deepEqual(await onEvent(removing), []);
  assert.deepEqual(await onEvent({ hook_event_name: "SessionStart", source: "startup" }), []);
  assert.deepEqual(pail.calls, []);

  assert.equal((await run(["protect", photos])).code, 0);
  await writeFile(join(photos, "snow.jpg"), "taken since");
  assert.match((await onEvent(removing))[0].hookSpecificOutput.additionalContext, /Saved 1 file/);
});
