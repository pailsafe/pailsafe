// What goes into a copy and what doesn't: the project says, its owner has the last
// word, nothing big or doubtful is sent or skipped in silence, and nobody deletes
// what there's no copy of without its owner being asked.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { standIn } from "./stand-in.mjs";

const TAG = "Signature: 8a477f597d28d172789f06886806bc55\n# made by a tool\n";
const BIG = Buffer.alloc(26 * 1024 * 1024, "x");
let pail, run, folder, mcp, openCopy, keys, work, close;
before(async () => {
  ({ pail, run, folder, mcp, openCopy, keys, work, close } = await standIn());
  assert.equal((await run(["setup"], keys.uploadToken)).code, 0);
});
after(() => close());
beforeEach(() => {
  pail.uploads.clear();
  pail.calls = [];
});

/** What arrived in Pail, from this folder down. */
const arrived = (name) => [...pail.uploads.values()].filter((u) => u.done).map((u) => openCopy(u).meta.path).filter((p) => p.includes(`/${name}/`)).map((p) => p.split(`/${name}/`)[1]).sort();
/** A project in Git, with what these usually have around. */
async function project(name, more = {}) {
  const dir = await folder(name, { ".gitignore": ".env\n.next/\n.data/\nsmall/\n*.sqlite\n", "src/app.ts": "app", ".env": "KEY=1", "small/made.js": "made", ...more });
  execFileSync("git", ["init", "-q", dir]);
  return dir;
}
const hook = async (input) => {
  const r = await run(["hook"], JSON.stringify({ session_id: "s", cwd: work, ...input }));
  assert.equal(r.code, 0, r.out);
  return r.out.trim() ? JSON.parse(r.out) : null;
};
const beforehand = (command, cwd, tool_name = "Bash") => hook({ hook_event_name: "PreToolUse", tool_name, tool_input: { command }, cwd });

test("the first time, what's big and in doubt is asked about before anything is sent", async () => {
  const dir = await project("undecided", { ".next/cache/big.bin": BIG, ".data/base/1": BIG });
  for (const command of ["protect", "save"]) {
    const r = await run([command, dir]);
    assert.equal(r.code, 1);
    assert.match(r.out, /Nothing has been saved[^]*NOT copied until its owner decides: \.data\/ \(26\.0 MB\), \.next\/ \(26\.0 MB\)/);
  }
  assert.deepEqual(pail.calls, []);
  assert.doesNotMatch((await run(["protect"])).out, /undecided/);
});

test("the owner's word is kept, and small things Git ignores are copied, .env files among them", async () => {
  const dir = await project("decided", { ".next/cache/big.bin": BIG, ".data/base/1": BIG });
  // Asked how it would turn out first, which sends and keeps nothing.
  const would = await run(["check", dir, "--rebuildable", ".next/", "--leave-out", ".data/"]);
  assert.match(would.out, /4 files of 4 files[^]*tool can make it again: \.next\/\.[^]*so there's NO copy: \.data\/\.[^]*Always left out[^]*\.git/);
  assert.deepEqual(pail.calls, []);
  assert.match((await run(["rules"])).out, /Nobody has said anything/);

  const r = await run(["protect", dir, "--rebuildable", ".next/", "--leave-out", join(dir, ".data")]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(arrived("decided"), [".env", ".gitignore", "small/made.js", "src/app.ts"]);
  assert.match(r.out, /tool can make it again: \.next\/\.[^]*NO copy: \.data\/\./);
  const said = await run(["rules", dir]);
  assert.match(said.out, /rebuildable +\.next\/ [^]*leave-out +\/\.data /);
  assert.equal((await run(["check", dir])).code, 0);
});

const asked = async (command, cwd, tool) => (await beforehand(command, cwd, tool))?.hookSpecificOutput?.permissionDecisionReason ?? "";

test("nobody deletes what there's no copy of without its owner being asked", async () => {
  const dir = join(work, "decided");
  const asks = {
    "by name": ["rm -rf .data", dir],
    "by its path": [`rm -rf "${dir.replace(/\\/g, "/")}/.data"`, work],
    "part of it": ["rm -rf .data/base", dir],
    "after going somewhere": ["cd src && rm -rf ../.data", dir],
    "with all the rest": ["rm -rf decided", work],
    "with a wildcard": ["rm -rf .d*", dir],
    "through a name": ['D=.data; rm -rf "$D"', dir],
    "through a name nobody knows": ['rm -rf "$SOMEWHERE_ELSE"', dir],
    "with everything Git ignores": ["git clean -fdx", dir],
    "from a script": [`python -c "import shutil; shutil.rmtree('.data')"`, dir],
  };
  for (const [how, [command, cwd]] of Object.entries(asks)) assert.match(await asked(command, cwd), /no copy of: [^]*\.data \(its owner chose to leave it out\)/, how);
  assert.match(await asked("Remove-Item -Recurse -Force .data", dir, "PowerShell"), /\.data/);
  assert.match(await asked("rm -rf .git", dir), /project's history, with any commits that aren't pushed/);

  const fine = ["rm -rf .next", "rm -rf .next small", "rm src/app.ts", "git checkout .", "git clean -fd", "git reset --hard", "mv .data .data-before", "find . -name '*.log' -delete", "find . -type f -not -path './.git/*' -name '*.tmp' -delete", "rm -f *", "sed -i s/a/b/ src/app.ts"];
  for (const command of fine) assert.equal(await asked(command, dir), "", command);
});

test("a link or a short name that leads there doesn't get past that", async () => {
  const elsewhere = (await folder("elsewhere", { "own/data/x": "x" })).replace(/\\/g, "/");
  await symlink(join(work, "decided"), join(elsewhere, "to-it"), "junction");
  await symlink(join(work, "decided", ".data"), join(elsewhere, "to-data"), "junction");
  await symlink(work, join(elsewhere, "above-it"), "junction");
  const lost = /no copy of: [^]*decided[\\/]\.data \(its owner chose to leave it out\)/;
  for (const command of [`rm -rf ${elsewhere}/to-it/.data`, "rm -rf to-it/.data/base", "rm -rf ./to-data/*", "find to-data/ -delete", "D=to-it; rm -rf $D/.data", "cd to-it && rm -rf .data", "rm -rf above-it/decided/.data", "rm -rf above-it/dec*", "rm -rf own/../to-it/.data"]) {
    assert.match(await asked(command, elsewhere), lost, command);
  }
  for (const command of ["rm -rf own", "rm -rf to-it/small", "rm -rf own/data", "rm -rf to-it/.next"]) assert.equal(await asked(command, elsewhere), "", command);
  if (process.platform === "win32") {
    const short = execFileSync("cmd", ["/d", "/c", `for %I in ("${join(work, "decided")}") do @echo %~sI`], { encoding: "utf8", windowsVerbatimArguments: true }).trim();
    assert.match(await asked(`Remove-Item -Recurse -Force "${short}\\.data"`, elsewhere, "PowerShell"), lost);
    assert.match(await asked(`Remove-Item -Recurse -Force -LiteralPath '\\\\?\\${join(work, "decided")}\\.data'`, elsewhere, "PowerShell"), lost);
  }
  // Going through a link that's above it isn't going there: on a Mac, everything in /var does.
  await writeFile(join(work, "decided", "src", "app.ts"), "changed");
  assert.equal(await beforehand("rm -rf above-it/elsewhere/own", elsewhere), null);
  assert.match((await beforehand("rm -rf above-it/decided/small", elsewhere)).hookSpecificOutput.additionalContext, /Saved 1 file/);
  // Only the links: what they lead to is still needed.
  for (const name of ["to-it", "to-data", "above-it"]) await rm(join(elsewhere, name));
});

test("something big that turns up later holds nothing else up, and is said until it's decided", async () => {
  const dir = await project("later");
  assert.equal((await run(["protect", dir])).code, 0);
  await mkdir(join(dir, ".next"));
  await writeFile(join(dir, ".next", "big.bin"), BIG);
  await writeFile(join(dir, "dev.sqlite"), BIG);
  await writeFile(join(dir, "src", "new.ts"), "new");
  pail.uploads.clear();
  const started = await hook({ hook_event_name: "SessionStart", source: "startup" });
  assert.match(started.systemMessage, /later: \.next, dev\.sqlite aren't copied until you decide/);
  assert.deepEqual(arrived("later"), ["src/new.ts"]);
  assert.match((await beforehand("rm dev.sqlite", dir)).hookSpecificOutput.permissionDecisionReason, /dev\.sqlite \(nobody has decided whether to copy it\)/);
  assert.equal(await beforehand("rm src/new.ts", dir), null);
  assert.equal((await run(["check", dir])).code, 1);
  assert.equal((await run(["save", dir, "--rebuildable", ".next/", "--copy", "*.sqlite"])).code, 0);
  assert.deepEqual(arrived("later"), ["dev.sqlite", "src/new.ts"]);
  assert.equal(await hook({ hook_event_name: "SessionStart", source: "startup" }), null);
});

test("a folder that a tool marked as its own to make again is left out, with or without Git", async () => {
  const dir = await folder("tagged", { "main.rs": "fn", "target/CACHEDIR.TAG": TAG, "target/debug/x": "built", "mine/CACHEDIR.TAG": "not the real thing", "mine/letter.txt": "dear" });
  const r = await run(["save", dir]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(arrived("tagged"), ["main.rs", "mine/CACHEDIR.TAG", "mine/letter.txt"]);
  assert.match(r.out, /tool can make it again: target\/\./);
});

test("rules can be for every folder, one for a folder counts for more, and any can be dropped", async () => {
  const [a, b] = [await folder("rules-a", { "a.txt": "a", "app.log": "l", "logs/deep/x.log": "x" }), await folder("rules-b", { "b.txt": "b", "app.log": "l" })];
  assert.equal((await run(["save", a, "--rebuildable", "*.log", "--everywhere"])).code, 0);
  assert.equal((await run(["save", b, "--copy", "app.log"])).code, 0);
  assert.deepEqual([arrived("rules-a"), arrived("rules-b")], [["a.txt"], ["app.log", "b.txt"]]);
  assert.equal((await run(["save", a, "--forget", "*.log", "--everywhere"])).code, 0);
  assert.deepEqual(arrived("rules-a"), ["a.txt", "app.log", "logs/deep/x.log"]);
  assert.match((await run(["save", a, "--leave-out", "../rules-b"])).out, /goes out of the folder/);
});

test("one thing can be copied out of something that's left out, and what's always left out can be asked for", async () => {
  const dir = await project("inside", { ".next/big.bin": BIG, ".next/keep/one.txt": "one", "node_modules/x/i.js": "x" });
  const r = await run(["save", dir, "--rebuildable", ".next/", "--copy", ".next/keep/", "--copy", ".git/"]);
  assert.equal(r.code, 0, r.out);
  const there = arrived("inside");
  assert.ok(there.includes(".next/keep/one.txt") && there.includes(".git/HEAD"), there.join(" "));
  assert.ok(!there.some((p) => p === ".next/big.bin" || p.startsWith("node_modules/")));
});

test("a project inside the folder has its own say", async () => {
  await folder("many", { "notes.txt": "n" });
  await project("many/one", { ".next/big.bin": BIG });
  assert.match((await run(["save", join(work, "many")])).out, /until its owner decides: one\/\.next\//);
  assert.equal((await run(["save", join(work, "many"), "--rebuildable", ".next/"])).code, 0);
  assert.ok(arrived("many").includes("one/src/app.ts"));
});

test("an AI does the same with its tools", async () => {
  const dir = await project("by-ai", { ".next/big.bin": BIG });
  const ai = await mcp("test");
  try {
    const call = async (name, args) => {
      const { text, failed } = await ai.use(name, { folder: dir, ...args });
      return { text, failed };
    };
    const held = await call("protect_folder", {});
    assert.ok(held.failed);
    assert.match(held.text, /Nothing has been saved[^]*\.next\/ \(26\.0 MB\)/);
    assert.match((await call("check_copy", { rebuildable: [".next/"] })).text, /4 files of 4 files[^]*tool can make it again: \.next\//);
    assert.deepEqual(pail.calls, []);
    const done = await call("protect_folder", { rebuildable: [".next/"] });
    assert.ok(!done.failed, done.text);
    assert.deepEqual(arrived("by-ai"), [".env", ".gitignore", "small/made.js", "src/app.ts"]);
  } finally {
    ai.close();
  }
});

test("a damaged list of rules is said, and isn't taken for having none", async () => {
  const dir = await folder("damaged", { "a.txt": "a" });
  await writeFile(join(process.env.PAIL_CONFIG_DIR ?? join(work, "config"), "rules.json"), "{oops").catch(() => {});
  const r = await run(["save", dir]);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /rules\.json is damaged/);
});
