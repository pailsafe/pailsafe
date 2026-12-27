// The corners of what goes into a copy: links, rules that are about more or less
// than they seem, folders above and below each other, and a Git that has no answer.
// Whatever isn't copied has to be said, and nothing is called saved when it isn't.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { standIn } from "./stand-in.mjs";

const BIG = Buffer.alloc(26 * 1024 * 1024, "x");
let pail, run, folder, openCopy, keys, work, env, close;
before(async () => {
  ({ pail, run, folder, openCopy, keys, work, env, close } = await standIn());
  assert.equal((await run(["setup"], keys.uploadToken)).code, 0);
});
after(() => close());
beforeEach(() => {
  pail.uploads.clear();
  pail.calls = [];
});

const arrived = (name) => [...pail.uploads.values()].filter((u) => u.done).map((u) => openCopy(u).meta.path).filter((p) => p.includes(`/${name}/`)).map((p) => p.split(`/${name}/`)[1]).sort();
const saved = async (dir, ...more) => {
  const r = await run(["save", dir, ...more]);
  assert.equal(r.code, 0, r.out);
  return r.out;
};
const inGit = (dir) => execFileSync("git", ["init", "-q", dir]);
const link = (to, at) => symlink(to, at, "junction");

test("a rule that goes through a link takes nothing away from what the link leads to", async () => {
  const dir = await folder("links", { "package.json": "{}", "packages/ui/src/ui.ts": "ui", "packages/ui/dist/ui.js": "made", "node_modules/x/i.js": "x" });
  await mkdir(join(dir, "node_modules", "@acme"));
  await link(join(dir, "packages", "ui"), join(dir, "node_modules", "@acme", "ui"));
  assert.match(await saved(dir, "--copy", "node_modules/@acme/ui/dist/"), /Copied once, though links lead there too: node_modules\/@acme\/ui\/dist \(to packages\/ui\/dist\)/);
  assert.deepEqual(arrived("links"), ["package.json", "packages/ui/dist/ui.js", "packages/ui/src/ui.ts"]);
  // Where it really is it's left out, so what was asked for by way of the link is copied there.
  pail.uploads.clear();
  const other = await folder("links-out", { "a.txt": "a", "packages/ui/dist/deep/ui.js": "made" });
  await mkdir(join(other, "used"));
  await link(join(other, "packages", "ui"), join(other, "used", "ui"));
  await saved(other, "--rebuildable", "/packages/", "--copy", "used/ui/dist/");
  assert.deepEqual(arrived("links-out"), ["a.txt", "used/ui/dist/deep/ui.js"]);
});

test("of two links to one place, leaving out one leaves the other, and otherwise it's copied once", async () => {
  await folder("store", { "p.jpg": "p", "in/q.jpg": "q" });
  const two = async (name) => {
    const dir = await folder(name, { "a.txt": "a" });
    for (const at of ["a-cache", "photos"]) await link(join(work, "store"), join(dir, at));
    return dir;
  };
  await saved(await two("two"), "--leave-out", "a-cache/");
  assert.deepEqual(arrived("two"), ["a.txt", "photos/in/q.jpg", "photos/p.jpg"]);
  assert.match(await saved(await two("both")), /Copied once, though links lead there too: photos \(to a-cache\)/);
  assert.deepEqual(arrived("both"), ["a-cache/in/q.jpg", "a-cache/p.jpg", "a.txt"]);
  // The same when the first one turns out too big, or is only gone through for something in it.
  await folder("big-store", { "one.bin": BIG, "keep/k.txt": "k" });
  const dir = await folder("ignored-link", { ".gitignore": ".data\n", "a.txt": "a" });
  inGit(dir);
  for (const at of [".data", "photos"]) await link(join(work, "big-store"), join(dir, at));
  await saved(dir, "--rebuildable", ".data", "--copy", ".data/keep/");
  assert.deepEqual(arrived("ignored-link"), [".data/keep/k.txt", ".gitignore", "a.txt", "photos/one.bin"]);
});

test("a link up, or inside what another link leads to, copies nothing twice", async () => {
  const dir = await folder("parent/proj", { "a.txt": "a", "src/b.ts": "b" });
  await writeFile(join(work, "parent", "next-to-it.txt"), "n");
  await link(join(work, "parent"), join(dir, "up"));
  await saved(dir);
  assert.deepEqual(arrived("proj"), ["a.txt", "src/b.ts", "up/next-to-it.txt"]);
  const app = await folder("releases-app", { "h.txt": "h" });
  const store = await folder("release-store", { "releases/5/x.txt": "x" });
  await link(join(store, "releases", "5"), join(store, "current"));
  await link(store, join(app, "app"));
  assert.match(await saved(app), /links lead there too: app\/current \(to app\/releases\/5\)/);
  assert.deepEqual(arrived("releases-app"), ["app/releases/5/x.txt", "h.txt"]);
});

test("a link to something that's left out is said, since there's no copy behind it either", async () => {
  const dir = await folder("to-left-out", { "a.txt": "a", ".data/uploads/u.txt": "u" });
  await link(join(dir, ".data", "uploads"), join(dir, "uploads"));
  assert.match(await saved(dir, "--rebuildable", ".data/"), /left out, so there's NO copy behind them either: uploads\//);
  assert.deepEqual(arrived("to-left-out"), ["a.txt"]);
  await saved(dir, "--copy", "uploads/");
  assert.deepEqual(arrived("to-left-out"), ["a.txt", "uploads/u.txt"]);
});

test("a name that means something to Git is only a name", { skip: process.platform === "win32" }, async () => {
  const dir = await folder("colon", { ".gitignore": "made/\n:(x)/\n", ":(x)/a": "a", "made/big": BIG, "b.txt": "b" });
  inGit(dir);
  const { out } = await run(["save", dir]);
  assert.match(out, /decides: made\/ \(26\.0 MB\)/);
  assert.doesNotMatch(out, /Git couldn't say/);
});

test("a folder deep in something that Git ignores can be saved by itself", async () => {
  const dir = await folder("ignoring", { ".gitignore": "data/\n", "data/backups/db/dump": BIG, "data/backups/b.txt": "b" });
  inGit(dir);
  await saved(join(dir, "data", "backups"));
  assert.deepEqual(arrived("backups"), ["b.txt", "db/dump"]);
});

test("brackets that can't be a choice of characters are part of the name, and never stop a save", async () => {
  const dir = await folder("dates", { "[2024-01-15] trip/p.jpg": "p", "a.txt": "a" });
  await saved(dir, "--leave-out", "[2024-01-15] trip/");
  await saved(dir);
  assert.deepEqual(arrived("dates"), ["a.txt"]);
});

test("links in a circle come to an end, and one to nowhere is said", async () => {
  const [dir, other] = [await folder("circle", { "a.txt": "a" }), await folder("elsewhere", { "b.txt": "b" })];
  await link(dir, join(other, "back"));
  await link(other, join(dir, "there"));
  await link(join(work, "gone"), join(dir, "nowhere"));
  assert.match(await saved(dir), /Links to something that isn't there[^\n]*: nowhere\./);
  assert.deepEqual(arrived("circle"), ["a.txt", "there/b.txt"]);
});

test("what's asked to be copied is found however deep it is in something that's left out", async () => {
  const dir = await folder("deep", { "a.txt": "a", ".data/top.sql": "1", ".data/sub/one/deep.sql": "2", ".data/sub/x.bin": "3", "node_modules/p/keep/k.txt": "4", "node_modules/p/i.js": "5" });
  await saved(dir, "--leave-out", ".data/", "--copy", ".data/**/*.sql", "--copy", "node_modules/*/keep/");
  assert.deepEqual(arrived("deep"), [".data/sub/one/deep.sql", ".data/top.sql", "a.txt", "node_modules/p/keep/k.txt"]);
});

test("a rule counts in its own folder, not in the one above it, and still does when that's saved", async () => {
  const top = await folder("above", { "proj/important.txt": "i", "proj/sub/.hidden": "h", "proj/sub/a.txt": "a", "data/uploads/u.txt": "u", "data/x.bin": "x" });
  await saved(join(top, "proj", "sub"), "--leave-out", ".*");
  await saved(join(top, "data"), "--copy", "uploads/");
  pail.uploads.clear();
  const out = await saved(top, "--leave-out", "data/");
  assert.deepEqual(arrived("above"), ["data/uploads/u.txt", "proj/important.txt", "proj/sub/a.txt"]);
  assert.match(out, /NO copy: data\/, proj\/sub\/\.hidden\./);
  assert.match((await run(["rules", join(top, "proj", "sub", "..")])).out, /leave-out +\.\*/);
});

test("temporary files are left out, said, and copied when that's asked for", async () => {
  const dir = await folder("temporary", { "a.txt": "a", "b.tmp": "b", "disk.part": "p", "notes~": "n" });
  assert.match(await saved(dir), /Always left out[^\n]*temporary files/);
  assert.deepEqual(arrived("temporary"), ["a.txt"]);
  await saved(dir, "--copy", "*.tmp", "--copy", "notes~");
  assert.deepEqual(arrived("temporary"), ["a.txt", "b.tmp", "notes~"]);
});

test("a full path is about that one thing only, and a name about all that have it", async () => {
  const files = { "data/x": "1", "src/data/code.ts": "2", "src/api/data": "3" };
  const [one, all] = [await folder("full", files), await folder("name", files)];
  await saved(one, "--leave-out", join(one, "data"));
  await saved(all, "--leave-out", "data/");
  assert.deepEqual([arrived("full"), arrived("name")], [["src/api/data", "src/data/code.ts"], ["src/api/data"]]);
});

test("when Git has no answer, what's big waits for its owner, and why is said", async () => {
  const dir = await folder("silent", { ".gitignore": "made/\n", "made/big.bin": BIG, "a.txt": "a" });
  inGit(dir);
  const others = Object.fromEntries(Object.entries(env).filter(([k]) => k.toUpperCase() !== "PATH"));
  // Without the settings of the computer it runs on: GitHub's trust every folder.
  const strict = { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(work, "no-settings") };
  for (const [why, more] of [["it doesn't trust this folder", { env: { ...env, ...strict } }], ["Git isn't installed here", { env: { ...others, PATH: join(work, "nothing") } }]]) {
    const r = await run(["save", dir], "", more);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Nothing has been saved[^]*NOT copied until its owner decides: made\/ \(26\.0 MB\)/);
    assert.ok(r.out.includes(why), r.out);
  }
  await rm(join(dir, ".git"), { recursive: true });
  await writeFile(join(dir, ".git"), "gitdir: /nowhere/at/all");
  assert.match((await run(["save", dir])).out, /Git couldn't say[^\n]*(it couldn't read the project|it doesn't take the \.git in there for one)\./);
  assert.deepEqual(pail.calls, []);
});

test("it's Git that's asked, not a program of that name in the project", { skip: process.platform !== "win32" }, async () => {
  const dir = await folder("planted", { ".gitignore": "made/\n", "made/big.bin": BIG, "a.txt": "a" });
  inGit(dir);
  await copyFile(join(process.env.SystemRoot, "System32", "where.exe"), join(dir, "git.exe"));
  const r = await run(["check", "."], "", { cwd: dir });
  assert.match(r.out, /decides: made\/ \(26\.0 MB\)\. Git ignores it/);
});

test("something big behind a link is as big, and a part of a project goes by all of it", async () => {
  const dir = await folder("behind", { ".gitignore": "data\n.next/\n", "a.txt": "a", "apps/web/p.ts": "p", "apps/web/.next/big.bin": BIG });
  inGit(dir);
  await folder("store", { "one.bin": BIG });
  await link(join(work, "store"), join(dir, "data"));
  assert.match((await run(["save", dir])).out, /decides: apps\/web\/\.next\/ \(26\.0 MB\), data\/ \(26\.0 MB\)/);
  const holder = await folder("holder", { "h.txt": "h" });
  await link(join(dir, "apps", "web"), join(holder, "web"));
  assert.match((await run(["save", holder])).out, /decides: web\/\.next\/ \(26\.0 MB\)/);
  assert.deepEqual(pail.calls, []);
});

test("a rule holds for something that's reached by a link too", async () => {
  const dir = await folder("secretive", { "secrets/k.txt": "k", "a.txt": "a" });
  await saved(dir, "--leave-out", "secrets/");
  pail.uploads.clear();
  const holder = await folder("by-link", { "h.txt": "h" });
  await link(dir, join(holder, "proj"));
  await saved(holder);
  assert.deepEqual(arrived("by-link"), ["h.txt", "proj/a.txt"]);
});

test("of two rules about the same thing the last one counts, and one thing can't be both", async () => {
  const dir = await folder("order", { "debug.log": "d", "app.log": "a" });
  await saved(dir, "--copy", "*.log", "--leave-out", "debug.log");
  assert.deepEqual(arrived("order"), ["app.log"]);
  await saved(dir, "--copy", "*.log");
  assert.deepEqual(arrived("order"), ["app.log", "debug.log"]);
  assert.match((await run(["check", dir, "--copy", "*.log", "--rebuildable", "*.log"])).out, /both rebuildable and copy\. Which is it\?/);
});

test("many small things that Git ignores are copied, and said when they add up", async () => {
  const some = Buffer.alloc(10 * 1024 * 1024, "y");
  const dir = await folder("adds-up", { ".gitignore": "one/\ntwo/\nthree/\n", "one/a": some, "two/a": some, "three/a": some });
  inGit(dir);
  assert.match((await run(["check", dir])).out, /Copied although Git ignores it, because each is small: one\/ \(10\.0 MB\)/);
});

test("a folder isn't taken for ignored because the files in it are, and any way of saying it counts", async () => {
  const dir = await folder("collapsed", { ".gitignore": "*.sqlite\nup/\n.next/\n", "data/dev.sqlite": BIG, "up/one": BIG, ".next/cache": BIG, "a.txt": "a" });
  inGit(dir);
  assert.match((await run(["save", dir])).out, /decides: \.next\/ \(26\.0 MB\), data\/dev\.sqlite \(26\.0 MB\), up\/ \(26\.0 MB\)/);
  await saved(dir, "--rebuildable", "*.sqlite", "--rebuildable", ".next/*", "--leave-out", "up/**");
  await writeFile(join(dir, "data", "schema.md"), "s");
  await saved(dir);
  assert.deepEqual(arrived("collapsed"), [".gitignore", "a.txt", "data/schema.md"]);
});

test("rules are read as in a .gitignore, and one that could never match is refused or said", async () => {
  const dir = await folder("signs", { "a.pyc": "1", "a.pyd": "2", "a.py": "3", "bin/x": "4", "src/bin/y": "5", "[odd]/z": "6" });
  await saved(dir, "--rebuildable", "*.py[cd]", "--rebuildable", "/bin/", "--leave-out", join(dir, "[odd]"));
  assert.deepEqual(arrived("signs"), ["a.py", "src/bin/y"]);
  for (const [what, why] of [["!keep.log", /starts with a "!"/], ["..", /goes out of the folder/], ["./", /doesn't say what/], [dir, /is the folder itself/]]) {
    const r = await run(["check", dir, "--copy", what]);
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, why);
  }
  if (process.platform === "win32") assert.match((await run(["check", dir, "--copy", "Q:/secrets"])).out, /isn't in/);
  assert.match((await run(["check", dir, "--copy", "nothing-like-it/"])).out, /makes no difference here[^\n]*nothing-like-it\//);
  assert.match((await run(["check", dir, "--forget", "nothing-like-it/"])).out, /There was no rule about nothing-like-it\/ to forget/);
});

test("what can't be decided or done isn't called saved, and leaves no rule behind", async () => {
  const dir = await folder("honest", { ".gitignore": "later/\n", "a.txt": "a" });
  inGit(dir);
  await saved(dir);
  await mkdir(join(dir, "later"));
  await writeFile(join(dir, "later", "big"), BIG);
  assert.equal((await run(["save", dir])).code, 1);
  const r = await run(["check", dir]);
  assert.equal(r.code, 1);
  assert.match(r.out, /^Not everything in [^\n]* is saved in Pail: 2 files are, and there's something to decide\./);
  assert.equal((await run(["save", join(work, "typo"), "--leave-out", "z-in-a-typo/"])).code, 2);
  assert.doesNotMatch((await run(["rules"])).out, /z-in-a-typo/);
  // Rules go with what makes a copy, and say so elsewhere.
  assert.match((await run(["put", dir, "--leave-out", "later/"])).out, /goes with save, protect or check/);
  assert.match(await run(["rules", dir]).then((x) => x.out), /every folder|Nobody has said anything/);
});

test("a folder is the same one however its path is written", { skip: process.platform !== "win32" }, async () => {
  const dir = await folder("Written", { "a.log": "1", "b.txt": "2" });
  await saved(dir, "--leave-out", "*.log");
  const other = dir.toLowerCase();
  assert.match((await run(["rules", other])).out, /leave-out +\*\.log/);
  assert.equal((await run(["save", other, "--forget", "*.log"])).code, 0);
  assert.match((await run(["rules", dir])).out, /Nobody has said anything/);
  await rm(dir, { recursive: true });
});
