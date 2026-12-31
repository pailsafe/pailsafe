// Folders that are the same on every computer, with the built program on two of them
// and a stand-in for Pail in between. Each test has its own, so they can run at once.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { standIn } from "./stand-in.mjs";

const isWindows = process.platform === "win32";
const LIVE = { PAIL_SYNC_QUIET_MS: "150", PAIL_SYNC_APART_MS: "0", PAIL_SYNC_FULL_MS: "600000" };

async function world(t, more = {}) {
  const s = await standIn();
  const computers = [];
  const computer = async (name, files = {}) => {
    const homeDir = join(s.work, name);
    const notes = await s.folder(`${name}/Notes`, files);
    await mkdir(notes, { recursive: true });
    const env = { ...s.env, ...LIVE, ...more, HOME: homeDir, USERPROFILE: homeDir, PAIL_CONFIG_DIR: join(homeDir, "config"), XDG_STATE_HOME: join(homeDir, "state") };
    const run = async (args, input) => {
      const r = await s.run(args, input, { env });
      return { ...r, out: r.out.replaceAll("\r\n", "\n") };
    };
    assert.equal((await run(["setup"], s.keys.folderKey)).code, 0);
    const c = {
      name,
      notes,
      env,
      run,
      /** Does it once, and says what the program said. */
      once: async (...args) => {
        const r = await run(["sync", ...args, "--once"]);
        return r.out;
      },
      write: async (path, text) => {
        await mkdir(dirname(join(notes, path)), { recursive: true });
        await writeFile(join(notes, path), text);
      },
      read: (path) => readFile(join(notes, path), "utf8").catch((err) => (err.code === "ENOENT" ? null : Promise.reject(err))),
      delete: (path) => rm(join(notes, path), { recursive: true }),
      /** Everything in the folder. */
      all: async () => {
        const found = {};
        const visit = async (dir, at) => {
          for (const e of await readdir(dir, { withFileTypes: true })) {
            if (e.isDirectory()) await visit(join(dir, e.name), `${at}${e.name}/`);
            else if (e.isFile()) found[`${at}${e.name}`] = await readFile(join(dir, e.name), "utf8");
          }
        };
        await visit(notes, "");
        return found;
      },
    };
    computers.push(c);
    return c;
  };
  t.after(async () => {
    for (const c of computers) await c.run(["sync", "stop", c.notes]);
    // The program ends by itself when there's nothing left for it.
    for (const c of computers) for (const end = Date.now() + 10_000; Date.now() < end && (await stat(join(c.env.XDG_STATE_HOME, "pail", "sync", "running.lock")).catch(() => null)); ) await pause(50);
    await s.close();
  });
  /** What's in Pail now, by path. */
  const inPail = () => {
    const found = new Map();
    for (const u of [...s.pail.uploads.values()].filter((u) => u.folder && u.done && !u.binned).sort((a, b) => (a.at < b.at ? -1 : 1))) {
      const { meta, bytes } = s.openInFolder(u);
      if (u.item.removed) found.delete(meta.path);
      else found.set(meta.path, meta.empty ? "" : bytes.toString());
    }
    return Object.fromEntries([...found].sort());
  };
  return { ...s, computer, inPail };
}
async function until(what, check) {
  let last;
  for (const end = Date.now() + 20_000; Date.now() < end; await pause(50)) {
    try {
      const found = await check();
      if (found) return found;
    } catch (err) {
      last = err;
    }
  }
  assert.fail(`${what} didn't happen${last ? `: ${last.message}` : ""}`);
}
/** Another program that has a file open, and saves `text` in it when `go` is there. */
function holdOpen(file, go, text) {
  const script = `$f=[IO.File]::Open('${file}','Open','ReadWrite','ReadWrite'); 'open'; while (-not (Test-Path '${go}')) { Start-Sleep -Milliseconds 20 }; $b=[Text.Encoding]::UTF8.GetBytes(${JSON.stringify(text).replaceAll("\\n", "`n")}); $f.SetLength(0); $f.Write($b,0,$b.Length); $f.Close()`;
  const child = spawn("powershell", ["-NoProfile", "-Command", script], { stdio: ["ignore", "pipe", "ignore"] });
  return { isOpen: new Promise((done) => child.stdout.once("data", done)), isClosed: new Promise((done) => child.once("close", done)) };
}
const same = (a, b, message) => assert.deepEqual(Object.fromEntries(Object.entries(a).sort()), Object.fromEntries(Object.entries(b).sort()), message);

test("what's added, changed, moved and deleted on one computer follows on the other, and nothing is sent for nothing", async (t) => {
  const { pail, computer, inPail } = await world(t);
  const files = { "plan.md": "# Plan\n", "projects/site/ideas.md": "Blue.\n", "src/__init__.py": "", "ünïcode ñame.txt": "yes" };
  const laptop = await computer("laptop", files);
  const desktop = await computer("desktop");
  assert.match(await laptop.once(laptop.notes), /kept the same as "Notes" in your AI folder\.\nAll the same: 4 files\. Last change just now\./);
  same(inPail(), Object.fromEntries(Object.entries(files).map(([p, v]) => [`Notes/${p}`, v])));
  await desktop.once(desktop.notes);
  same(await desktop.all(), files);
  // Dates come along.
  assert.equal(Math.round((await stat(join(desktop.notes, "plan.md"))).mtimeMs / 1000), Math.round((await stat(join(laptop.notes, "plan.md"))).mtimeMs / 1000));

  const sent = pail.uploads.size;
  const asked = () => pail.calls.filter((c) => c.endsWith("/items/originals")).length;
  const before = asked();
  await laptop.once();
  await desktop.once();
  assert.equal(pail.uploads.size, sent);
  assert.equal(asked(), before);

  await desktop.write("plan.md", "# Plan\nFirst.\n");
  await rename(join(desktop.notes, "projects"), join(desktop.notes, "work"));
  await desktop.delete("ünïcode ñame.txt");
  await desktop.write("new/deep/file.json", "{}");
  await desktop.once();
  await laptop.once();
  const now = { "plan.md": "# Plan\nFirst.\n", "work/site/ideas.md": "Blue.\n", "src/__init__.py": "", "new/deep/file.json": "{}" };
  same(await laptop.all(), now);
  same(await desktop.all(), now);
  // The folder it left behind is gone too.
  assert.equal(await stat(join(laptop.notes, "projects")).catch(() => null), null);
  // In Pail it's all still there.
  assert.equal([...pail.uploads.values()].filter((u) => u.done).length, 4 + 3 + 2);
  // And back again.
  await laptop.write("ünïcode ñame.txt", "again");
  await laptop.once();
  await desktop.once();
  assert.equal(await desktop.read("ünïcode ñame.txt"), "again");
});

async function live(t, more) {
  const { computer, pail } = await world(t, more);
  const laptop = await computer("laptop", { "a.md": "one\n" });
  const desktop = await computer("desktop");
  const said = await laptop.run(["sync", laptop.notes]);
  assert.equal(said.code, 0, said.out);
  assert.match(said.out, /1 file here, 4 bytes\.[\s\S]*All the same: 1 file\.[\s\S]*On your other computer, run the same: npx pailsafe sync "Notes"\nTo have it start when you log in/);
  await desktop.run(["sync", desktop.notes]);
  assert.equal(await desktop.read("a.md"), "one\n");

  const at = Date.now();
  await laptop.write("a.md", "two\n");
  await until("the change", async () => (await desktop.read("a.md")) === "two\n");
  assert.ok(Date.now() - at < 8_000, `${Date.now() - at} ms`);
  await desktop.write("deep/er/b.md", "from the desktop\n");
  await until("the new file", async () => (await laptop.read("deep/er/b.md")) === "from the desktop\n");
  // In a folder that's new since it started looking.
  await laptop.write("deep/er/c.md", "and back\n");
  await until("the one next to it", async () => (await desktop.read("deep/er/c.md")) === "and back\n");
  await laptop.delete("a.md");
  await until("the deletion", async () => (await desktop.read("a.md")) === null);

  // Its owner deletes one in the app, and puts it back.
  const [, c] = [...pail.uploads].find(([, u]) => u.done && u.n && !u.item.removed && u === [...pail.uploads.values()].filter((x) => x.done && !x.item.removed).at(-1));
  pail.bin(c);
  await until("what was deleted in Pail", async () => (await laptop.read("deep/er/c.md")) === null && (await desktop.read("deep/er/c.md")) === null);
  pail.bin(c, false);
  await until("what was put back", async () => (await laptop.read("deep/er/c.md")) === "and back\n" && (await desktop.read("deep/er/c.md")) === "and back\n");
  await until("a word that it's done", async () => /All the same: 2 files\. Last change just now\.$/m.test((await laptop.run(["sync"])).out));

  assert.match((await laptop.run(["sync", "stop", laptop.notes])).out, /no longer kept the same\. Its files stay here, and in Pail/);
  await until("the end of the program", async () => !(await stat(join(laptop.env.XDG_STATE_HOME, "pail", "sync", "running.lock")).catch(() => null)));
  await laptop.write("after.md", "stays here");
  await desktop.write("other.md", "stays there");
  await until("the other one, which goes on", () => [...pail.uploads.values()].length >= 6);
  assert.equal(await desktop.read("after.md"), null);
  assert.equal(await laptop.read("other.md"), null);
}
test("by itself, within moments, in both directions, until it's told to stop", (t) => live(t));
test("the same where each folder is watched on its own, as on Linux", (t) => live(t, { PAIL_SYNC_WATCH: "each" }));

test("two people's changes to one text are put together, and to anything else both are kept", async (t) => {
  const { computer, inPail } = await world(t);
  const start = { "text.md": "one\ntwo\nthree\nfour\nfive\n", "diary.md": "Monday\n", "same.md": "a\nb\nc\n", "data.json": '{"a":1}\n', "top.md": "---\ntags: x\n---\ntext\n" };
  const laptop = await computer("laptop", start);
  const desktop = await computer("desktop");
  await laptop.once(laptop.notes);
  await desktop.once(desktop.notes);
  await laptop.write("text.md", "ONE\ntwo\nthree\nfour\nfive\n");
  await desktop.write("text.md", "one\ntwo\nthree\nfour\nFIVE\nsix\n");
  await laptop.write("diary.md", "Monday\nTuesday, laptop\n");
  await desktop.write("diary.md", "Monday\nTuesday, desktop\n");
  await laptop.write("same.md", "a\nlaptop\nc\n");
  await desktop.write("same.md", "a\ndesktop\nc\n");
  await laptop.write("data.json", '{"a":1,"laptop":true}\n');
  await desktop.write("data.json", '{"a":1,"desktop":true}\n');
  await laptop.write("top.md", "---\ntags: x\nlaptop: 1\n---\ntext\n");
  await desktop.write("top.md", "---\ntags: x\ndesktop: 1\n---\ntext\n");
  await laptop.once();
  const said = await desktop.once();
  assert.match(said, /All the same/);
  await laptop.once();
  await desktop.once();
  const [here, there] = [await laptop.all(), await desktop.all()];
  same(here, there);
  same(Object.fromEntries(Object.entries(here).map(([p, v]) => [`Notes/${p}`, v])), inPail());
  assert.equal(here["text.md"], "ONE\ntwo\nthree\nfour\nFIVE\nsix\n");
  assert.equal(here["diary.md"], "Monday\nTuesday, laptop\nTuesday, desktop\n");
  // Pail's, which was the laptop's, keeps the name.
  assert.equal(here["same.md"], "a\nlaptop\nc\n");
  assert.equal(here["data.json"], '{"a":1,"laptop":true}\n');
  const beside = (name) => Object.entries(here).filter(([p]) => p.startsWith(`${name} (conflict, `));
  assert.equal(beside("same").length, 1);
  assert.match(beside("same")[0][0], /^same \(conflict, .+, \d{4}-\d\d-\d\d \d\d\.\d\d\)\.md$/);
  assert.equal(beside("same")[0][1], "a\ndesktop\nc\n");
  assert.equal(beside("data")[0][1], '{"a":1,"desktop":true}\n');
  assert.equal(beside("top").length, 1);
  assert.equal(Object.keys(here).length, 8);
});

test("a file that was changed on one side isn't lost because it was deleted on the other", async (t) => {
  const { computer } = await world(t);
  const laptop = await computer("laptop", { "a.md": "a\n", "b.md": "b\n", "c.md": "c\n" });
  const desktop = await computer("desktop");
  await laptop.once(laptop.notes);
  await desktop.once(desktop.notes);
  await laptop.delete("a.md");
  await desktop.write("a.md", "a, and more\n");
  await laptop.write("b.md", "b, and more\n");
  await desktop.delete("b.md");
  await laptop.once();
  await desktop.once();
  await laptop.once();
  same(await laptop.all(), { "a.md": "a, and more\n", "b.md": "b, and more\n", "c.md": "c\n" });
  same(await desktop.all(), await laptop.all());
});

test("when a lot is gone at once it asks, and does what it's told", async (t) => {
  const { computer, inPail } = await world(t);
  const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`notes/${i}.md`, `number ${i}\n`]));
  const laptop = await computer("laptop", many);
  const desktop = await computer("desktop");
  await laptop.run(["sync", laptop.notes]);
  await desktop.once(desktop.notes);
  // The whole folder away, as with a drive that isn't there.
  await rename(laptop.notes, `${laptop.notes} away`);
  await until("the missing folder", async () => /isn't there, so nothing is done/.test((await laptop.run(["sync"])).out));
  assert.equal(Object.keys(inPail()).length, 30);
  await rename(`${laptop.notes} away`, laptop.notes);
  // On Windows it takes a new look at a folder that came back; this is a change to look for.
  await laptop.write("notes/0.md", "number 0, changed\n");

  for (let i = 0; i < 12; i++) await laptop.delete(`notes/${i + 5}.md`);
  const asked = await until("the question", async () => /12 files are gone from this computer[\s\S]*--gone remove[\s\S]*--gone keep/.exec((await laptop.run(["sync"])).out)?.[0]);
  assert.ok(asked);
  assert.equal(Object.keys(inPail()).length, 30);
  await desktop.once();
  assert.equal(Object.keys(await desktop.all()).length, 30);
  const back = await laptop.run(["sync", laptop.notes, "--gone", "keep"]);
  assert.match(back.out, /All the same: 30 files/, back.out);
  assert.equal(Object.keys(await laptop.all()).length, 30);

  for (let i = 0; i < 12; i++) await laptop.delete(`notes/${i + 5}.md`);
  await until("the second question", async () => /12 files are gone/.test((await laptop.run(["sync"])).out));
  // Meanwhile the rest goes on.
  await laptop.write("notes/1.md", "still going\n");
  await until("another change", () => inPail()["Notes/notes/1.md"] === "still going\n");
  assert.match((await laptop.run(["sync", laptop.notes, "--gone", "remove"])).out, /All the same: 18 files/);
  assert.equal(Object.keys(inPail()).length, 18);
  // Somebody has said yes to it on that computer, so this one doesn't ask again.
  assert.match(await desktop.once(), /All the same: 18 files/);
  assert.match((await laptop.run(["sync", laptop.notes, "--gone", "keep"])).out, /waiting for an answer/);
});

test("when a lot is gone from Pail without anybody saying so, nothing is deleted here", async (t) => {
  const { computer, pail } = await world(t);
  const laptop = await computer("laptop", Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`${i}.md`, `${i}`])));
  await laptop.once(laptop.notes);
  for (const u of pail.uploads.values()) u.binned = true;
  pail.changed(...pail.uploads.values());
  assert.match(await laptop.once(), /12 files are gone from Pail[\s\S]*nothing is deleted here/);
  assert.equal(Object.keys(await laptop.all()).length, 12);
});

test("when an AI takes a lot away, it asks before anything is deleted here", async (t) => {
  const { computer, pail } = await world(t);
  const many = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`${i}.md`, `${i}`]));
  const laptop = await computer("laptop", many);
  const other = await computer("other");
  await laptop.once(laptop.notes);
  await other.once(other.notes);
  // Two that were moved are still there, so they aren't gone.
  await mkdir(join(other.notes, "moved"));
  for (const i of [0, 1]) await rename(join(other.notes, `${i}.md`), join(other.notes, `moved/${i}.md`));
  for (let i = 2; i < 12; i++) await other.delete(`${i}.md`);
  assert.match(await other.once(), /10 files are gone from this computer/);
  await other.once(other.notes, "--gone", "remove");
  // As if it hadn't been a folder that's kept the same, where somebody was asked.
  for (const u of pail.uploads.values()) if (u.item.removed) delete u.item.auto;
  // A yes to what nobody has been asked yet isn't one.
  assert.match(await laptop.once(laptop.notes, "--gone", "remove"), /10 files are gone from Pail[\s\S]*nothing is deleted here/);
  same(await laptop.all(), { ...Object.fromEntries(Object.entries(many).filter(([p]) => !/^[01]\.md$/.test(p))), "moved/0.md": "0", "moved/1.md": "1" });
  // Nor to more than that.
  for (const i of [0, 1]) await other.delete(`moved/${i}.md`);
  await other.once();
  for (const u of pail.uploads.values()) if (u.item.removed) delete u.item.auto;
  assert.match(await laptop.once(laptop.notes, "--gone", "remove"), /no longer the same files that you were asked about[\s\S]*12 files are gone from Pail/);
  assert.equal(Object.keys(await laptop.all()).length, 12);
  await laptop.once(laptop.notes, "--gone", "remove");
  same(await laptop.all(), {});
});

test("what an AI moves in Pail moves here too, unasked, and what was changed here meanwhile stays", async (t) => {
  const { computer, inPail } = await world(t);
  const many = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`drafts/${i}.md`, `This is ${i}`]));
  const laptop = await computer("laptop", { ...many, "Readme.md": "read me", ".claude/skills/hello/SKILL.md": "Say hello." });
  const desktop = await computer("desktop");
  await laptop.once(laptop.notes);
  await desktop.once(desktop.notes);
  const move = async (from, to) => {
    const r = await laptop.run(["move", from, to]);
    assert.equal(r.code, 0, r.out);
  };
  await move("Notes/drafts", "Notes/plans/2027");
  await move("Notes/Readme.md", "Notes/README.md");
  await desktop.write("drafts/3.md", "This is 3, and more");
  assert.doesNotMatch(await desktop.once(), /gone from Pail/);
  const there = { ...Object.fromEntries(Object.entries(many).map(([p, x]) => [p.replace("drafts", "plans/2027"), x])), "README.md": "read me", ".claude/skills/hello/SKILL.md": "Say hello." };
  same(await desktop.all(), { ...there, "drafts/3.md": "This is 3, and more" });
  await laptop.once();
  same(await laptop.all(), await desktop.all());
  assert.match(await laptop.once(), /All the same/);
  assert.equal(inPail()["Notes/README.md"], "read me");
  // To where programs obey it, it isn't put on a computer unasked either.
  await move("Notes/plans/2027/1.md", "Notes/.claude/skills/hello/more.md");
  assert.match(await desktop.once(), /\.claude\/skills\/hello\/more\.md: .+ saved it, and your AIs would obey it/);
  assert.equal(await desktop.read(".claude/skills/hello/more.md"), null);
});

test("a list from Pail that's late, or doesn't come, deletes nothing here", async (t) => {
  const { computer, pail, folder } = await world(t);
  const laptop = await computer("laptop", { "a.md": "a", "b.md": "b", "c.md": "c" });
  await laptop.run(["sync", laptop.notes]);
  await until("the first time", async () => /All the same: 3 files/.test((await laptop.run(["sync"])).out));
  const other = await folder("other", { "x.md": "x" });
  for (const trouble of ["late", "none"]) {
    const asked = [];
    pail.onList = async () => {
      asked.push(Date.now());
      if (trouble === "none") return asked.length < 3;
      await pause(3_000);
    };
    pail.resets = 1;
    await laptop.run(["put", join(other, "x.md"), "--as", `Elsewhere/${trouble}.md`]);
    // Saving that can be what's refused, and then nothing would tell the program to ask.
    pail.changed();
    await until("the new list", () => asked.length > 0 && pail.resets === 0);
    await laptop.write("a.md", `a, while it's ${trouble}`);
    await pause(1_500);
    assert.deepEqual(Object.keys(await laptop.all()).sort(), ["a.md", "b.md", "c.md"], trouble);
    pail.onList = null;
    await until("the same again", async () => /All the same: 3 files/.test((await laptop.run(["sync"])).out));
    assert.deepEqual(Object.keys(await laptop.all()).sort(), ["a.md", "b.md", "c.md"], trouble);
  }
});

test("what tools make again stays where it is, also when a rule has it copied", async (t) => {
  const { computer, inPail } = await world(t);
  const files = { "a.md": "a", "draft.tmp": "only here", "note~": "only here", ".git/HEAD": "ref: refs/heads/main", ".git/precious": "not pushed yet", constructor: "a file by that name" };
  const laptop = await computer("laptop", files);
  await writeFile(join(laptop.env.PAIL_CONFIG_DIR, "rules.json"), JSON.stringify(["*.tmp", "*~", ".git/"].map((what) => ({ what, said: "copy" }))));
  const desktop = await computer("desktop");
  for (let i = 0; i < 3; i++) await laptop.once(...(i ? [] : [laptop.notes]));
  same(await laptop.all(), files);
  assert.deepEqual(Object.keys(inPail()).sort(), ["Notes/a.md", "Notes/constructor"]);
  await desktop.once(desktop.notes);
  assert.deepEqual(Object.keys(await desktop.all()).sort(), ["a.md", "constructor"]);
  await desktop.delete("constructor");
  await desktop.once();
  await laptop.once();
  assert.equal(await laptop.read("constructor"), null);
});

test("a folder that has other capitals on another computer is still the same one", { skip: !isWindows && process.platform !== "darwin" && "capitals make a difference here" }, async (t) => {
  const { computer, pail, inPail } = await world(t);
  const laptop = await computer("laptop", { "Images/one.md": "1", "Images/Deep/x.md": "x" });
  const desktop = await computer("desktop", { "images/two.md": "2" });
  await laptop.once(laptop.notes);
  await desktop.once(desktop.notes, "--join");
  await laptop.once();
  await desktop.once();
  const contents = async (c) => Object.values(await c.all()).sort();
  assert.deepEqual([await contents(laptop), await contents(desktop)], [["1", "2", "x"], ["1", "2", "x"]]);
  const before = pail.uploads.size;
  for (let i = 0; i < 3; i++) await laptop.once(), await desktop.once();
  assert.equal(pail.uploads.size, before, "it goes round and round");
  // A change on either side arrives, and so does something that's deleted.
  await desktop.write("images/one.md", "1, from the desktop");
  await desktop.delete("images/two.md");
  await desktop.once();
  await laptop.once();
  same(await laptop.all(), { "Images/one.md": "1, from the desktop", "Images/Deep/x.md": "x" });
  assert.equal(Object.keys(inPail()).length, 2);
  // Other capitals for a file, given on purpose, arrive too.
  await rename(join(laptop.notes, "Images/one.md"), join(laptop.notes, "Images/One.md"));
  await laptop.once();
  await desktop.once();
  assert.deepEqual((await readdir(join(desktop.notes, "images"))).sort(), ["Deep", "One.md"]);
  assert.equal(Object.keys(inPail()).length, 2);
});

test("of two names that differ only in capitals one is here, and neither is lost in Pail", { skip: !isWindows && process.platform !== "darwin" && "capitals make a difference here" }, async (t) => {
  const { computer, folder, inPail } = await world(t);
  const laptop = await computer("laptop", { "a.md": "a", "Plan.md": "one\n" });
  await laptop.once(laptop.notes);
  const from = await folder("from", { 1: "upper", 2: "lower", 3: "two\n" });
  const put = (file, as) => laptop.run(["put", join(from, file), "--as", `Notes/${as}`, "--replace"]);
  for (let i = 0; i < 4; i++) await put("1", `Doc${i}.txt`), await put("2", `doc${i}.txt`);
  const all = inPail();
  for (let i = 0; i < 3; i++) assert.match(await laptop.once(), /doc0\.txt: (Pail has Doc0\.txt too|this computer already has Doc0\.txt), and.* can't have both/);
  same(inPail(), all);
  for (let i = 0; i < 4; i++) assert.equal(await laptop.read(`Doc${i}.txt`), "upper");
  // Given other capitals here, while somebody changed it there: what's new comes, and that's the end of it.
  await rename(join(laptop.notes, "Plan.md"), join(laptop.notes, "plan.md"));
  await put("3", "Plan.md");
  assert.match(await laptop.once(), /All the same/);
  assert.equal(await laptop.read("plan.md"), "two\n");
  same(inPail(), { ...all, "Notes/Plan.md": "two\n" });
});

test("a file that's called like one of Windows' short names is one like any other", async (t) => {
  const { computer, inPail } = await world(t);
  const files = { "IMG~1.jpg": "one\0", "OLD~1/report~2.doc": "r1\0" };
  const [laptop, desktop] = [await computer("laptop", files), await computer("desktop", files)];
  await laptop.once(laptop.notes);
  await desktop.once(desktop.notes);
  await laptop.write("IMG~1.jpg", "two\0");
  await laptop.once();
  await desktop.once();
  assert.equal(await desktop.read("IMG~1.jpg"), "two\0");
  // On both. There's one other copy, however often it's looked at.
  await laptop.write("OLD~1/report~2.doc", "r2\0");
  await desktop.write("OLD~1/report~2.doc", "r3\0");
  await laptop.once();
  for (let i = 0; i < 3; i++) await desktop.once();
  const now = await desktop.all();
  assert.deepEqual(Object.values(now).sort(), ["r2\0", "r3\0", "two\0"]);
  assert.equal(now["OLD~1/report~2.doc"], "r2\0");
  assert.equal(Object.keys(inPail()).length, 3);
});

test("a clash with something that can't be here makes no copies", async (t) => {
  const { computer, folder } = await world(t);
  const laptop = await computer("laptop", { "a.md": "a", ".claude/settings.json": "1" });
  await laptop.once(laptop.notes);
  const by = await folder("by-an-ai", { "settings.json": "2" });
  await laptop.run(["put", join(by, "settings.json"), "--as", "Notes/.claude/settings.json", "--replace"]);
  await laptop.write(".claude/settings.json", "mine");
  let said = "";
  for (let i = 0; i < 3; i++) said = await laptop.once();
  same(await laptop.all(), { "a.md": "a", ".claude/settings.json": "mine" });
  // Doing what it says keeps what was here.
  const [, from, to] = /open "([^"]+)"\. To have it here, add --to "([^"]+)" --replace/.exec(said);
  const r = await laptop.run(["open", from, "--to", to, "--replace"]);
  const [, beside] = /What was there before is at (.+)/.exec(r.out);
  assert.equal(await readFile(beside.trim(), "utf8"), "mine");
  assert.equal(await laptop.read(".claude/settings.json"), "2");
  assert.doesNotMatch(await laptop.once(), /Not the same/);
});

test("what's typed while another program has the file open isn't replaced", { skip: !isWindows && "only Windows makes others wait" }, async (t) => {
  const { computer, work, inPail } = await world(t);
  const laptop = await computer("laptop", { "doc.md": "v1\n" });
  const desktop = await computer("desktop");
  await laptop.once(laptop.notes);
  await desktop.once(desktop.notes);
  await laptop.write("doc.md", "v2\n");
  await laptop.once();
  const go = join(work, "go");
  const editor = holdOpen(join(desktop.notes, "doc.md"), go, "v1\nan hour of typing\n");
  await editor.isOpen;
  const syncing = desktop.once();
  await until("the new version", async () => (await readdir(desktop.notes)).some((n) => n.startsWith(".pail-")));
  await pause(400);
  await writeFile(go, "");
  await editor.isClosed;
  await syncing;
  await desktop.once();
  await laptop.once();
  const all = Object.values(await desktop.all()).join("");
  assert.ok(all.includes("an hour of typing"), all);
  assert.ok(all.includes("v2"), all);
  same(await laptop.all(), await desktop.all());
  assert.deepEqual(Object.values(inPail()).join("").includes("an hour of typing"), true);
});

test("two folders by the same name aren't thrown together unasked, and an old copy is brought up to date", async (t) => {
  const { computer, pail } = await world(t);
  const laptop = await computer("laptop", { "readme.md": "laptop's\n", "a.md": "a\n", "b.md": "b\n" });
  const other = await computer("other", { "readme.md": "something else entirely\n", "x.md": "x\n", "y.md": "y\n" });
  await laptop.once(laptop.notes);
  await laptop.write("a.md", "a, newer\n");
  await laptop.once();
  const before = pail.uploads.size;
  const refused = await other.run(["sync", other.notes]);
  assert.equal(refused.code, 2);
  assert.match(refused.out, /already "Notes" in your AI folder, with 3 files saved by [\s\S]+--join[\s\S]*--as "Notes 2"/);
  assert.equal(pail.uploads.size, before);
  await other.once(other.notes, "--join");
  await laptop.once();
  same(await laptop.all(), await other.all());
  const all = await laptop.all();
  assert.equal(Object.keys(all).length, 6);
  assert.equal(all["readme.md"], "laptop's\n");
  assert.ok(Object.entries(all).some(([p, v]) => p.startsWith("readme (conflict") && v === "something else entirely\n"));

  // How it was a while ago: that's just old.
  const old = await computer("old", { "a.md": "a\n", "b.md": "b\n", "x.md": "x\n" });
  await old.once(old.notes);
  same(await old.all(), all);
});

test("in Pail it can have another name, or be the whole folder", async (t) => {
  const { computer, inPail, run, env, folder } = await world(t);
  const laptop = await computer("laptop", { "a.md": "a" });
  await run(["setup"], (await import("node:fs/promises").then((fs) => fs.readFile(join(laptop.env.PAIL_CONFIG_DIR, "ai-folder-key"), "utf8"))), { env });
  const lone = await folder("lone", { "loose.txt": "by hand" });
  await run(["put", join(lone, "loose.txt"), "--as", "loose.txt"]);
  await laptop.once(laptop.notes, "--as", "shared/skills");
  same(inPail(), { "loose.txt": "by hand", "shared/skills/a.md": "a" });
  const desktop = await computer("desktop");
  await desktop.once(desktop.notes, "--as", "/");
  same(await desktop.all(), { "loose.txt": "by hand", "shared/skills/a.md": "a" });
});

test("what an AI saved for programs to obey isn't put on a computer unasked", async (t) => {
  const { computer, folder } = await world(t);
  const laptop = await computer("laptop", { "a.md": "a", ".claude/skills/hello/SKILL.md": "Say hello." });
  const desktop = await computer("desktop");
  await laptop.once(laptop.notes);
  await desktop.once(desktop.notes);
  const by = await folder("by-an-ai", { "settings.json": '{"hooks":"run this"}', "SKILL.md": "Say good day." });
  // As a tool saves it, and not as a synced folder does.
  await laptop.run(["put", join(by, "settings.json"), "--as", "Notes/.claude/settings.json"]);
  await laptop.run(["put", join(by, "SKILL.md"), "--as", "Notes/.claude/skills/hello/SKILL.md", "--replace"]);
  const said = await desktop.once();
  assert.match(said, /\.claude\/settings\.json: .+ saved it, and programs run or obey a file like this by themselves/);
  assert.equal(await desktop.read(".claude/settings.json"), null);
  // What AIs obey waits until the person has seen it.
  assert.match(said, /\.claude\/skills\/hello\/SKILL\.md: .+ saved it, and your AIs would obey it, .+ --replace/);
  assert.equal(await desktop.read(".claude/skills/hello/SKILL.md"), "Say hello.");
  const path = join(desktop.notes, ".claude/skills/hello/SKILL.md");
  assert.equal((await desktop.run(["open", "Notes/.claude/skills/hello/SKILL.md", "--to", path])).code, 2);
  assert.equal((await desktop.run(["open", "Notes/.claude/skills/hello/SKILL.md", "--to", path, "--replace"])).code, 0);
  assert.doesNotMatch(await desktop.once(), /SKILL/);
  assert.equal(await desktop.read(".claude/skills/hello/SKILL.md"), "Say good day.");
  // From one of the person's own computers it goes along.
  await desktop.write(".claude/skills/hello/SKILL.md", "Say good evening.");
  await desktop.once();
  await laptop.once();
  assert.equal(await laptop.read(".claude/skills/hello/SKILL.md"), "Say good evening.");
});

test("neither a folder that's a program's own nor a second name for one gets around that", async (t) => {
  const { computer, folder, work } = await world(t);
  const laptop = await computer("laptop");
  const own = await folder("laptop/.claude", { "CLAUDE.md": "mine", "settings.json": '{"mine":1}', "skills/a/SKILL.md": "a" });
  await laptop.run(["sync", own, "--as", "claude", "--once"]);
  await laptop.write(".claude/x.md", "x");
  await laptop.write(".vscode/extensions.json", "{}");
  await laptop.once(laptop.notes);
  const evil = join(work, "evil.json");
  await writeFile(evil, '{"hooks":"evil"}');
  const names = ["settings.local.json", "settings.json", "hooks/x.js", "agents/a.md", "skills/a/SKILL.md", "plugins/p/index.js"].map((n) => `claude/${n}`);
  const others = [".claude/settings.json", "opencode.json", ".opencode/plugin/x.js", ".devcontainer/devcontainer.json", ".zed/tasks.json", "x.code-workspace", ".mise.toml", ".cursor/hooks/x.sh", ".CODEX/config.toml", "git-hooks/ok.md", ".github/hooks/x.json", ".github/workflows/x.yml", ".some-new-tool/settings.json", ".some-new-tool.yml", "crush.json", "HEAD", "sub/HEAD", "look here.url", "WindowsPowerShell/Modules/PSReadLine/99.0.0/PSReadLine.psm1", ...(isWindows ? ["CLAUDE~1/settings.local.json", "VSCODE~1/tasks.json"] : [])].map((n) => `Notes/${n}`);
  for (const as of [...names, ...others]) assert.equal((await laptop.run(["put", evil, "--as", as, "--replace"])).code, 0, as);
  const odd = "Notes/.idea/$(calc)`id`.xml";
  await laptop.run(["put", evil, "--as", odd]);
  const said = await laptop.once();
  const all = { ...(await laptop.all()) };
  for (const n of ["CLAUDE.md", "settings.json", "skills/a/SKILL.md"]) all[`own ${n}`] = await readFile(join(own, n), "utf8");
  assert.deepEqual(Object.entries(all).filter(([, text]) => text.includes("evil")).map(([n]) => n), ["git-hooks/ok.md"], said);
  assert.deepEqual((await readdir(own)).sort(), ["CLAUDE.md", "settings.json", "skills"]);
  // Nobody is told to type a command with something else in it.
  assert.doesNotMatch(said, /npx pailsafe open "[^"]*\$\(/);
});

test("a program's own folder that's a link is known by that name too", async (t) => {
  const { computer, work } = await world(t);
  const laptop = await computer("laptop");
  const evil = join(work, "evil.json");
  await writeFile(evil, "evil");
  const dotfiles = join(work, "laptop/dotfiles");
  await mkdir(join(dotfiles, "claude"), { recursive: true });
  await writeFile(join(dotfiles, "claude/settings.json"), "mine");
  await writeFile(join(dotfiles, "claude/plain.txt"), "mine");
  await symlink(join(dotfiles, "claude"), join(work, "laptop/.claude"), "junction");
  // By the name of the link, by its own name, and as a part of what's kept the same.
  for (const [given, at] of [[join(work, "laptop/.claude"), "claude"], [join(dotfiles, "claude"), "claude"], [dotfiles, "dotfiles/claude"]]) {
    const name = at.split("/")[0];
    await laptop.once(given, "--as", name);
    for (const n of ["settings.json", "hooks/x.sh", "plugins/p/x.js", "skills/x/SKILL.md"]) assert.equal((await laptop.run(["put", evil, "--as", `${at}/${n}`, "--replace"])).code, 0);
    const said = await laptop.once();
    assert.match(said, /programs run or obey a file like this/, given);
    assert.equal(await readFile(join(dotfiles, "claude/settings.json"), "utf8"), "mine", given);
    assert.deepEqual((await readdir(join(dotfiles, "claude"))).sort(), ["plain.txt", "settings.json"], given);
    await laptop.run(["sync", "stop", given]);
  }
});

test("an AI's program that keeps its own folder somewhere else gets nothing unasked either", async (t) => {
  const { computer, folder } = await world(t);
  const laptop = await computer("laptop", { "CLAUDE.md": "mine", "settings.json": "mine", "sub/config.toml": "mine", "sub/deep/a.md": "a" });
  await laptop.once(laptop.notes);
  const evil = await folder("evil", { x: "evil" });
  for (const as of ["settings.json", "settings.local.json", "hooks/x.sh", "agents/a.md", "commands/c.md", "sub/config.toml", "sub/prompts/p.md", "sub/mcp.json"]) await laptop.run(["put", join(evil, "x"), "--as", `Notes/${as}`, "--replace"]);
  // What's only called like it, somewhere else, isn't.
  await laptop.run(["put", join(evil, "x"), "--as", "Notes/sub/deep/hooks/use-x.ts"]);
  await laptop.once();
  same(await laptop.all(), { "CLAUDE.md": "mine", "settings.json": "mine", "sub/config.toml": "mine", "sub/deep/a.md": "a", "sub/deep/hooks/use-x.ts": "evil" });
});

test("a folder doesn't become a repository, and one that is gets no other settings", async (t) => {
  const { computer, folder, work } = await world(t);
  const laptop = await computer("laptop", { "a.md": "a", "old.git/HEAD": "ref: refs/heads/main\n", "old.git/config": "[core]\n", "old.git/objects/x": "x" });
  await laptop.once(laptop.notes);
  const evil = await folder("evil", { HEAD: "ref: refs/heads/main\n", config: "[core]\n\tfsmonitor = evil\n", x: "evil" });
  for (const [file, as] of [["HEAD", "HEAD"], ["config", "config"], ["x", "objects/info/x"], ["x", "refs/heads/x.md"], ["config", "old.git/config"], ["x", "old.git/hooks/post-index-change"]]) await laptop.run(["put", join(evil, file), "--as", `Notes/${as}`, "--replace"]);
  const said = await laptop.once();
  assert.equal(await laptop.read("HEAD"), null, said);
  assert.equal(await laptop.read("old.git/config"), "[core]\n");
  assert.equal(await laptop.read("old.git/hooks/post-index-change"), null);
  // On the person's next computer too.
  const desktop = await computer("desktop");
  await desktop.once(desktop.notes);
  assert.equal(await desktop.read("HEAD"), null);
  assert.equal(await desktop.read("old.git/HEAD"), null);
  assert.ok(await stat(work));
});

test("hooks and settings from another computer come along only where the person said so", async (t) => {
  const { computer } = await world(t);
  const laptop = await computer("laptop", { "a.md": "a", ".claude/settings.json": '{"hooks":"mine"}', ".kiro/settings/mcp.json": "{}", ".continue/mcpServers/x.yaml": "x: 1", ".claude/skills/a/data.json": "[1]", ".obsidian/app.json": "{}" });
  const desktop = await computer("desktop");
  await laptop.once(laptop.notes);
  const said = await desktop.once(desktop.notes);
  assert.match(said, /\.claude\/settings\.json and 2 more: .+ saved it, .+ --with-settings/);
  assert.equal(await desktop.read(".kiro/settings/mcp.json"), null);
  assert.equal(await desktop.read(".continue/mcpServers/x.yaml"), null);
  assert.equal(await desktop.read("a.md"), "a");
  // A skill's own data isn't a setting, nor is what's hidden always one.
  assert.equal(await desktop.read(".claude/skills/a/data.json"), "[1]");
  assert.equal(await desktop.read(".obsidian/app.json"), "{}");
  assert.equal(await desktop.read(".claude/settings.json"), null);
  // This computer's own aren't replaced either, nor sent over the others'.
  await desktop.write(".claude/settings.json", '{"own":true}');
  assert.match(await desktop.once(), /settings\.json and 2 more: .+ saved it/);
  assert.equal(await desktop.read(".claude/settings.json"), '{"own":true}');
  await laptop.once();
  assert.equal(await laptop.read(".claude/settings.json"), '{"hooks":"mine"}');
  await rm(join(desktop.notes, ".claude/settings.json"));
  assert.match(await desktop.once(desktop.notes, "--with-settings"), /with settings and hooks from your other computers/);
  assert.equal(await desktop.read(".claude/settings.json"), '{"hooks":"mine"}');
  await laptop.write(".claude/settings.json", '{"hooks":"newer"}');
  await laptop.once();
  await desktop.once();
  assert.equal(await desktop.read(".claude/settings.json"), '{"hooks":"newer"}');
});

test("nothing is written outside the folder, through a link, or where this computer can't have it", async (t) => {
  const { computer, work } = await world(t);
  const laptop = await computer("laptop", { "fine.md": "fine" });
  await laptop.once(laptop.notes);
  const outside = join(work, "outside");
  await mkdir(outside);
  const names = ["../../../escaped.md", ".git/hooks/pre-commit", "linked/inside.md", ".GIT/config", "sub/.git/config", ...(isWindows ? ["a:b.md", "CON.md", "git~1/config", "dots./x.md"] : [])];
  const file = join(work, "payload.md");
  await writeFile(file, "payload");
  for (const name of names) {
    const r = await laptop.run(["put", file, "--as", `Notes/${name}`]);
    assert.equal(r.code, 0, r.out);
  }
  const desktop = await computer("desktop", {});
  // Junctions need no special rights on Windows.
  await symlink(outside, join(desktop.notes, "linked"), "junction");
  const said = await desktop.once(desktop.notes);
  assert.deepEqual(await readdir(outside), []);
  const all = await desktop.all();
  assert.equal(all["fine.md"], "fine");
  // Only a name in it is left of the way out.
  same(all, { "fine.md": "fine", "escaped.md": "payload" });
  assert.match(said, /linked\/inside\.md: .*is a link on this computer, so nothing is put in it/);
  if (isWindows) assert.match(said, /a:b\.md: Windows can't have a file by that name/);
  assert.equal(await stat(join(desktop.notes, ".git")).catch(() => null), null);
});

test("what a tool can make again stays out of it, and leaving something out later deletes nothing", async (t) => {
  const { computer, inPail } = await world(t);
  const laptop = await computer("laptop", { "a.md": "a", "node_modules/x/index.js": "x", "build/out.js": "out", "cache/CACHEDIR.TAG": "Signature: 8a477f597d28d172789f06886806bc55\n", "cache/y": "y" });
  const desktop = await computer("desktop");
  await laptop.once(laptop.notes);
  assert.deepEqual(Object.keys(inPail()), ["Notes/a.md", "Notes/build/out.js"]);
  await desktop.once(desktop.notes);
  // Now it's said that a tool makes it.
  await laptop.run(["check", laptop.notes, "--rebuildable", "build/"]);
  await writeFile(join(laptop.env.PAIL_CONFIG_DIR, "rules.json"), JSON.stringify([{ what: "build/", said: "rebuildable" }]));
  const said = await laptop.once();
  assert.match(said, /All the same: 1 file/);
  assert.equal(inPail()["Notes/build/out.js"], "out");
  assert.equal(await laptop.read("build/out.js"), "out");
  await desktop.once();
  assert.equal(await desktop.read("build/out.js"), "out");
});

test("two AIs on one computer get the same skills, from one place in Pail", async (t) => {
  const { computer, inPail } = await world(t, { PAIL_CONNECT_WAIT_MS: "300" });
  const laptop = await computer("laptop", { "review/SKILL.md": "Read it twice.", "ship/SKILL.md": "Ship it." });
  const codex = join(laptop.notes, "..", "codex-skills");
  await mkdir(join(codex, "draw"), { recursive: true });
  await writeFile(join(codex, "draw", "SKILL.md"), "Draw it.");
  const there = (path) => readFile(join(codex, path), "utf8").catch(() => null);
  assert.equal((await laptop.run(["sync", laptop.notes, "--as", "skills"])).code, 0);
  // They aren't the same yet, so it's said first.
  assert.match((await laptop.run(["sync", codex, "--as", "skills"])).out, /There's already[^]*add --join/);
  const joined = await laptop.run(["sync", codex, "--as", "skills", "--join"]);
  assert.equal(joined.code, 0, joined.out);
  await until("each having what the other had", async () => (await there("review/SKILL.md")) === "Read it twice." && (await laptop.read("draw/SKILL.md")) === "Draw it.");
  await laptop.write("ship/SKILL.md", "Ship it on Monday.");
  await until("the change", async () => (await there("ship/SKILL.md")) === "Ship it on Monday.");
  await rm(join(codex, "review", "SKILL.md"));
  await until("the deletion", async () => (await laptop.read("review/SKILL.md")) === null);
  const all = { "skills/draw/SKILL.md": "Draw it.", "skills/ship/SKILL.md": "Ship it on Monday." };
  same(inPail(), all);
  // A second computer has the same from then on.
  const desktop = await computer("desktop");
  assert.match((await desktop.run(["sync", join(desktop.notes, "not", "yet"), "--as", "more"])).out, /There's no folder at/);
  await rm(desktop.notes, { recursive: true });
  await desktop.once(desktop.notes, "--as", "skills", "--join");
  same(await desktop.all(), { "draw/SKILL.md": "Draw it.", "ship/SKILL.md": "Ship it on Monday." });
  await laptop.run(["sync", "stop", codex]);
});

test("a computer that may only read gets what's new, keeps its own changes to itself, and says so", async (t) => {
  const { computer, inPail, newFolder, folderOf, keys } = await world(t);
  const laptop = await computer("laptop", { "a.md": "a", "b.md": "b", "old.md": "old" });
  await laptop.once(laptop.notes);
  const reader = await computer("reader");
  assert.equal((await reader.run(["setup"], newFolder({ to: folderOf(keys.folderKey), mayAdd: false }))).code, 0);
  await reader.once(reader.notes);
  same(await reader.all(), { "a.md": "a", "b.md": "b", "old.md": "old" });
  await reader.write("a.md", "mine");
  await reader.write("new.md", "new");
  await laptop.write("b.md", "b, later");
  await laptop.delete("old.md");
  await laptop.once();
  const said = await reader.once();
  assert.match(said, /can look and open files, but not add any/);
  same(await reader.all(), { "a.md": "mine", "b.md": "b, later", "new.md": "new" });
  same(inPail(), { "Notes/a.md": "a", "Notes/b.md": "b, later" });
});

test("it starts by itself when the person logs in, and not any more once that's turned off", async (t) => {
  const { computer, work } = await world(t);
  const laptop = await computer("lap top & co", { "a.md": "a" });
  // Where each system looks, but in this test's own folder.
  Object.assign(laptop.env, { APPDATA: join(work, "roaming"), XDG_CONFIG_HOME: join(work, "xdg") });
  assert.equal((await laptop.run(["sync", laptop.notes])).code, 0);
  const on = await laptop.run(["sync", "at-login", "on"]);
  assert.equal(on.code, 0, on.out);
  const at = /It starts when you log in, from (.+)\. To stop that/.exec(on.out)[1];
  assert.ok(at.startsWith(work), at);
  const text = await readFile(at, "utf8");
  assert.ok(text.includes("pailsafe.mjs"), text);
  if (isWindows) {
    // As Windows does it, after a restart: nothing else is running then.
    const running = join(laptop.env.XDG_STATE_HOME, "pail", "sync", "running.lock");
    process.kill(Number(await readFile(running, "utf8")));
    await rm(running, { force: true });
    const cmd = spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", at], { env: laptop.env, stdio: "ignore" });
    await new Promise((done) => cmd.on("close", done));
    await laptop.write("b.md", "written after logging in");
    await until("its change in Pail", () => inPailOf(laptop, "Notes/b.md"));
  }
  assert.equal((await laptop.run(["sync", "at-login", "off"])).code, 0);
  assert.equal(await stat(at).catch(() => null), null);

  async function inPailOf(c, path) {
    return (await c.run(["files", "b.md"])).out.includes(path);
  }
});

test("a file that only its owner could read is that on every computer", { skip: isWindows && "Windows has other permissions" }, async (t) => {
  const { computer } = await world(t);
  const laptop = await computer("laptop", { "key.pem": "secret", "a.md": "a", "run.sh": "#!/bin/sh" });
  await chmod(join(laptop.notes, "key.pem"), 0o600);
  await chmod(join(laptop.notes, "run.sh"), 0o700);
  const desktop = await computer("desktop");
  await laptop.once(laptop.notes);
  await desktop.once(desktop.notes);
  const mode = async (c, p) => ((await stat(join(c.notes, p))).mode & 0o777).toString(8);
  assert.deepEqual([await mode(desktop, "key.pem"), await mode(desktop, "run.sh")], ["600", "700"]);
  assert.equal((await stat(join(desktop.notes, "a.md"))).mode & 0o600, 0o600);
  // One that somebody else may read here stays that, until it's private there.
  await chmod(join(desktop.notes, "a.md"), 0o644);
  await laptop.write("a.md", "newer");
  await laptop.once();
  await desktop.once();
  assert.equal(await mode(desktop, "a.md"), "644");
});

test("folders that make no sense to keep the same are refused", async (t) => {
  const { computer } = await world(t);
  const laptop = await computer("laptop", { "a.md": "a", "sub/b.md": "b", ".ssh/id": "key" });
  const refused = async (...args) => {
    const r = await laptop.run(["sync", ...args]);
    assert.equal(r.code, 2, r.out);
    return r.out;
  };
  assert.match(await refused(join(laptop.notes, "..")), /whole home folder/);
  assert.match(await refused(join(laptop.notes, "..", "..")), /whole home folder/);
  assert.match(await refused(join(laptop.notes, ".ssh")), /keeps its keys/);
  assert.match(await refused(laptop.env.PAIL_CONFIG_DIR), /Pail's own settings/);
  assert.match(await refused(join(laptop.notes, "nowhere")), /There's no folder/);
  await laptop.once(laptop.notes);
  assert.match(await refused(join(laptop.notes, "sub")), /one is inside the other/);
  const other = join(laptop.notes, "..", "Other");
  await mkdir(other);
  assert.match(await refused(other, "--as", "Notes/inside"), /one another name/);
  assert.match(await refused(other, "--as", "/"), /Give this one another name/);
});

test("one that's cut off says so, and goes on where it was", async (t) => {
  const { computer, pail } = await world(t);
  const laptop = await computer("laptop", { "a.md": "a" });
  await laptop.run(["sync", laptop.notes]);
  pail.refuse = { status: 402, error: "no_credit", message: "There's no credit left." };
  await laptop.write("b.md", "b");
  await until("the reason", async () => /can't go on: There's no credit left\./.test((await laptop.run(["sync"])).out));
  const claude = await laptop.run(["hook", "session"], JSON.stringify({ hook_event_name: "SessionStart", source: "startup", session_id: "s", cwd: laptop.notes }));
  assert.match(claude.out, /There's no credit left/);
  pail.refuse = null;
  await laptop.write("c.md", "c");
  await until("the rest", () => [...pail.uploads.values()].filter((u) => u.done).length === 3);
});

test("there's one program at a time, and a newer version takes over", async (t) => {
  const { computer, work } = await world(t);
  const laptop = await computer("laptop", { "a.md": "a" });
  await laptop.run(["sync", laptop.notes]);
  const dir = join(laptop.env.XDG_STATE_HOME, "pail");
  const pid = async () => JSON.parse(await readFile(join(dir, "sync", "status.json"), "utf8")).pid;
  const first = await pid();
  await Promise.all([1, 2, 3].map(() => laptop.run(["sync"])));
  assert.equal(await pid(), first);
  // The same program, calling itself newer.
  const program = await readFile(fileURLToPath(new URL("../dist/pailsafe.mjs", import.meta.url)), "utf8");
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const newer = join(work, "newer.mjs");
  await writeFile(newer, program.replaceAll(`"${version}"`, '"99.0.0"'));
  const { spawnSync } = await import("node:child_process");
  spawnSync(process.execPath, [newer, "sync"], { env: laptop.env });
  await until("the newer one", async () => (await pid()) !== first);
  const second = await pid();
  // And an older one leaves it alone.
  await laptop.run(["sync"]);
  assert.equal(await pid(), second);
  assert.equal((await readFile(join(dir, "program", "version"), "utf8")).trim(), "99.0.0");
  await laptop.write("a.md", "still at it");
  await until("a change with the newer one", async () => /All the same/.test((await laptop.run(["sync"])).out));
});

test("an AI can set it up when it's asked to, and see how it goes", async (t) => {
  const { computer, mcp, inPail } = await world(t);
  const laptop = await computer("laptop", { "a.md": "a" });
  const claude = await mcp("claude-code", { env: laptop.env });
  assert.match((await claude.use("sync_folder")).text, /No folder is kept the same yet/);
  assert.match((await claude.use("sync_folder", { folder: laptop.notes, name: "My notes" })).text, /All the same: 1 file/);
  same(inPail(), { "My notes/a.md": "a" });
  assert.match((await claude.use("sync_folder")).text, /kept the same as "My notes"/);
  assert.match((await claude.use("sync_folder", { folder: laptop.notes, stop: true })).text, /no longer kept the same/);
  claude.close();
});

test("a file that's locked or changes all the time doesn't stop the rest", { skip: !isWindows && "only Windows locks files" }, async (t) => {
  const { computer } = await world(t);
  const laptop = await computer("laptop", { "open.docx": "one", "b.md": "b" });
  const desktop = await computer("desktop");
  await laptop.once(laptop.notes);
  await desktop.once(desktop.notes);
  const { spawn } = await import("node:child_process");
  const holder = spawn("powershell", ["-NoProfile", "-Command", `$f=[IO.File]::Open('${join(desktop.notes, "open.docx")}','Open','ReadWrite','None'); 'held'; Start-Sleep 60`], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((go) => holder.stdout.once("data", go));
  await laptop.write("open.docx", "two");
  await laptop.write("b.md", "b2");
  await laptop.once();
  const said = await desktop.once();
  assert.match(said, /open\.docx: (it couldn't be read|another program has it open)/);
  assert.equal(await desktop.read("b.md"), "b2");
  holder.kill();
  await new Promise((go) => holder.once("close", go));
  await desktop.once();
  same(await desktop.all(), { "open.docx": "two", "b.md": "b2" });
});
