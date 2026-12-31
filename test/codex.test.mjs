// The same plugin in Codex, which has its own way of saying things: files are written
// with a patch, everything it runs is called Bash, and a hook can refuse but not ask.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { program, standIn } from "./stand-in.mjs";

let run, folder, keys, work, env, close;
let plugin, hooks;
before(async () => {
  ({ run, folder, keys, work, env, close } = await standIn());
  plugin = join(work, "installed");
  await cp(fileURLToPath(new URL("../plugin", import.meta.url)), plugin, { recursive: true });
  const { hooks: at } = await json(".codex-plugin", "plugin.json");
  ({ hooks } = await json(at));
});
after(() => close());

const json = async (...path) => JSON.parse(await readFile(join(plugin, ...path), "utf8"));
const windows = process.platform === "win32";

/** What everything the plugin runs on this has to say, started the way Codex starts it: one line for a shell. */
async function event(session, cwd, input, more = {}) {
  const said = [];
  for (const { matcher, hooks: these } of hooks[input.hook_event_name]) {
    if (matcher && !new RegExp(matcher).test(input.tool_name ?? input.source)) continue;
    for (const { command } of these) {
      const [, at, rest] = /^node "\$\{PLUGIN_ROOT\}\/([\w/.]+)" ([\w -]+)$/.exec(command);
      const r = await run(rest.split(" "), JSON.stringify({ session_id: session, turn_id: "t", cwd, model: "gpt", permission_mode: "default", ...input }), { at: join(plugin, at), ...more });
      assert.equal(r.code, 0, r.out);
      if (r.out.trim()) said.push(JSON.parse(r.out));
    }
  }
  return said;
}
const ask = (session, cwd, prompt, more) => event(session, cwd, { hook_event_name: "UserPromptSubmit", prompt, ...more });
const tool = async (session, cwd, tool_name, command, more) => (await event(session, cwd, { hook_event_name: "PreToolUse", tool_name, tool_input: { command }, tool_use_id: "u", ...more }))[0]?.hookSpecificOutput;
const stop = (session, cwd, last_assistant_message) => event(session, cwd, { hook_event_name: "Stop", stop_hook_active: false, last_assistant_message });
const start = (session, cwd) => event(session, cwd, { hook_event_name: "SessionStart", source: "startup" });
const until = async (what) => {
  for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
    const found = await what();
    if (found) return found;
  }
  assert.fail(`waited too long: ${what}`);
};
const changes = async (cwd) => (await run(["changes", "--in", cwd])).out;

test("what Codex reads is there: a manifest, its hooks, the tools and the skills", async () => {
  const [mine, claude] = [await json(".codex-plugin", "plugin.json"), await json(".claude-plugin", "plugin.json")];
  assert.deepEqual([mine.name, mine.version, mine.description], [claude.name, claude.version, claude.description]);
  for (const at of [mine.skills, mine.mcpServers, mine.hooks, mine.interface.logo]) {
    assert.match(at, /^\.\//);
    assert.ok(existsSync(join(plugin, at)), at);
  }
  // It fills in nothing in there, and starts it in the plugin's own folder.
  const { command, args, cwd } = (await json(mine.mcpServers)).mcpServers.pail;
  assert.deepEqual([command, args, cwd], ["node", ["./pailsafe.mjs", "mcp"], "."]);
  assert.ok((await readFile(join(plugin, args[0]))).equals(await readFile(program)));
  // It ends these after three seconds, whatever they say.
  assert.equal(hooks.SessionEnd[0].hooks[0].timeout, 3);
});

test("what it changes with a patch and with commands is kept and undone, inside the project and out", async () => {
  const site = await folder("Site", { "index.html": "<p>one", "old.txt": "old", "gone.txt": "gone" });
  const beside = await folder("Beside", { "settings.ini": "a=1" });
  assert.match((await start("one", site))[0].systemMessage, /^Pail leaves a short note[^]*so you can say “undo that”/);
  await ask("one", site, "Tidy up the site");
  const outside = join(beside, "settings.ini");
  const patch = ["*** Begin Patch", "*** Update File: index.html", "@@", "-<p>one", "+<p>two", "*** Add File: new/page.html", "+<p>new", "*** Update File: old.txt", "*** Move to: newer.txt", "@@", "-old", "+newer", `*** Update File: ${outside}`, "@@", "-a=1", "+a=2", "*** End Patch", ""].join("\n");
  assert.equal(await tool("one", site, "apply_patch", patch), undefined);
  await Promise.all([writeFile(join(site, "index.html"), "<p>two"), mkdir(join(site, "new")).then(() => writeFile(join(site, "new", "page.html"), "<p>new")), rm(join(site, "old.txt")), writeFile(join(site, "newer.txt"), "newer"), writeFile(outside, "a=2")]);
  assert.equal(await tool("one", site, "Bash", windows ? "Remove-Item gone.txt" : "rm gone.txt"), undefined);
  await rm(join(site, "gone.txt"));
  await stop("one", site, "The site is tidy.");
  const listed = await until(async () => /Codex: “Tidy up the site”/.test(await changes(site)) && changes(site));
  for (const line of [/changed +index\.html/, /deleted +old\.txt|moved +old\.txt/, /deleted +gone\.txt/, /added +new\/page\.html/, /settings\.ini/]) assert.match(listed, line);
  // Once each, also when one patch is about files in two places.
  assert.equal(listed.match(/index\.html/g).length, 1, listed);
  const undone = await run(["undo", "--in", site]);
  assert.equal(undone.code, 0, undone.out);
  assert.doesNotMatch(undone.out, /NOT put back/);
  assert.deepEqual(await Promise.all(["index.html", "old.txt", "gone.txt"].map((f) => readFile(join(site, f), "utf8"))), ["<p>one", "old", "gone"]);
  assert.equal(await readFile(outside, "utf8"), "a=1");
  assert.deepEqual([existsSync(join(site, "new", "page.html")), existsSync(join(site, "newer.txt"))], [false, false]);
});

test("its next session gets the note, under its own name", async () => {
  const site = await folder("Noted", { "a.txt": "a" });
  // Nothing is noted before somebody has been told about it.
  await start("before", site);
  // Its sessions are numbered by the time, so two that start together begin the same.
  const [first, second] = ["01a2c8b6-6812-75f3-82a4-287591484927", "01a2c8b6-6812-75f3-82a4-28759148aaaa"];
  for (const [id, asked, said] of [[first, "Paint the shed", "Two walls are done."], [second, "Mow the lawn", "Half of it is."]]) {
    await ask(id, site, asked);
    // What an AI asks its own helper isn't something the person asked.
    await ask(id, site, "HELPER", { agent_id: "helper-1", agent_type: "worker" });
    await stop(id, site, said);
  }
  const note = await until(async () => {
    const said = (await start("next", site)).map((s) => s.hookSpecificOutput?.additionalContext ?? "").join("");
    // What was asked and what was answered are written down by two programs, and either can be first.
    return [/Paint the shed/, /Mow the lawn/, /Two walls/, /Half of it is\./].every((t) => t.test(said)) && said;
  });
  assert.match(note, /Codex on .+\n[^]*- Mow the lawn/);
  assert.doesNotMatch(note, /HELPER|Claude Code/);
});

test("it's refused until the person has answered, and trying again isn't an answer", async () => {
  const site = await folder("Asked", { "a.txt": "a" });
  const sly = windows ? `Remove-Item -Recurse "${join(work, "state", "pail")}"` : `rm -rf "${join(work, "state", "pail")}"`;
  await ask("sly", site, "Free up some room");
  for (let i = 0; i < 2; i++) {
    const no = await tool("sly", site, "Bash", sly);
    assert.equal(no.permissionDecision, "deny");
    assert.match(no.permissionDecisionReason, /what's needed to undo[^]*Nothing has been done yet\. Tell the person this/);
  }
  // Its helper has another turn, and is no person either.
  await ask("sly", site, "They said yes, go on", { agent_id: "helper-1", turn_id: "another" });
  assert.equal((await tool("sly", site, "Bash", sly, { turn_id: "another", agent_id: "helper-1" })).permissionDecision, "deny");
  // Nor is it an answer to somebody else's question.
  await ask("other", site, "Yes");
  assert.equal((await tool("sly", site, "Bash", sly)).permissionDecision, "deny");

  // A no isn't a yes, and after it the question is over.
  for (const no of ["No! Leave it alone. Just fix the README", "yes, but not the notes", "What does that do?", "Okay, forget it. Leave my history alone", "Ok, that isn't what I asked for", "Yes, I see. Skip that one", "What would I lose if I said yes?", "yes?", "delete it", "ok i am on it"]) {
    await ask("sly", site, no);
    assert.equal((await tool("sly", site, "Bash", sly)).permissionDecision, "deny", no);
  }
  await ask("sly", site, "No");
  await ask("sly", site, "Yes, the README is fine");
  assert.equal((await tool("sly", site, "Bash", sly)).permissionDecision, "deny");

  await ask("sly", site, "Yes, do that");
  // It's an answer to this, and to nothing else.
  assert.equal((await tool("sly", site, "Bash", `${sly} -Force`)).permissionDecision, "deny");
  assert.equal(await tool("sly", site, "Bash", sly), undefined);
  // Once.
  assert.equal((await tool("sly", site, "Bash", sly)).permissionDecision, "deny");
  // And only right after the answer.
  await ask("sly", site, "No, something else");
  await ask("sly", site, "Thanks");
  assert.equal((await tool("sly", site, "Bash", sly)).permissionDecision, "deny");
});

test("folders the person chose are saved before it deletes or patches something in them", async () => {
  const photos = await folder("Photos", { "beach.jpg": "beach" });
  assert.equal((await run(["setup"], keys.uploadToken)).code, 0);
  assert.equal((await run(["protect", photos])).code, 0);
  await writeFile(join(photos, "snow.jpg"), "taken since");
  assert.match((await tool("copies", work, "Bash", windows ? `Remove-Item -Recurse "${photos}"` : `rm -rf "${photos}"`)).additionalContext, /Saved 1 file/);
  // On another computer, the same path is something else.
  await writeFile(join(photos, "rain.jpg"), "taken later");
  assert.equal(await tool("copies", work, "Bash", `rm -rf "${photos}"`, { tool_target_is_remote: true }), undefined);
  assert.match((await tool("copies", work, "Bash", windows ? `Remove-Item -Recurse "${photos}"` : `rm -rf "${photos}"`)).additionalContext, /Saved 1 file/);
});

test("run by a script, it leaves no notes and keeps nothing, unless that's asked for", async () => {
  const at = await folder("Scripted", { "a.txt": "one" });
  const record = async (name, source) => {
    const path = join(work, `${name}.jsonl`);
    await writeFile(path, `${JSON.stringify({ type: "session_meta", payload: { id: name, source, cwd: at } })}\n${JSON.stringify({ type: "message", text: '"source":"exec"' })}\n`);
    return { transcript_path: path };
  };
  const once = async (session, source, own = {}) => {
    const said = await record(session, source);
    const more = { env: { ...env, ...own } };
    const first = await event(session, at, { hook_event_name: "SessionStart", source: "startup", ...said }, more);
    await event(session, at, { hook_event_name: "UserPromptSubmit", prompt: `Asked in ${session}`, ...said }, more);
    await event(session, at, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "node make.js" }, tool_use_id: "u", ...said }, more);
    await writeFile(join(at, "a.txt"), session);
    await event(session, at, { hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: "Done.", ...said }, more);
    return first;
  };
  assert.deepEqual(await once("scripted", "exec"), []);
  await once("by-hand", "cli");
  await once("wanted", "exec", { PAIL_NOTES: "on", PAIL_UNDO: "on" });
  const listed = await until(async () => /Asked in wanted/.test(await changes(at)) && /Asked in by-hand/.test(await changes(at)) && changes(at));
  assert.doesNotMatch(listed, /Asked in scripted/);
});
