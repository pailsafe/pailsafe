// Saving copies of folders, as a person or an AI does it with the built program.

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { PART, program, standIn } from "./stand-in.mjs";

let pail, run, folder, mcp, openCopy, keys, work, close;
before(async () => {
  ({ pail, run, folder, mcp, openCopy, keys, work, close } = await standIn());
});
after(() => close());

test("without a token it says how to get one, and check never counts as saved", async () => {
  const dir = await folder("early", { "a.txt": "a" });
  for (const command of ["save", "check"]) {
    const r = await run([command, dir]);
    assert.equal(r.code, 2);
    assert.match(r.out, /isn't connected to Pail yet/);
  }
  assert.equal((await run(["setup"], "not a token")).code, 2);
  assert.equal((await run(["setup"], `${keys.uploadToken}\n`)).code, 0);
});

test("a folder arrives encrypted, whole, and only the owner can open it", async () => {
  const big = randomBytes(2.5 * PART);
  const dir = await folder("Photos", { "2019/Beach/one.jpg": "a day at the beach", "big.bin": big, "empty.txt": "", "node_modules/x/index.js": "left out" });
  assert.equal((await run(["check", dir])).code, 1);
  pail.uploads.clear();
  const saved = await run(["save", dir, "--name", "laptop/Photos"]);
  assert.equal(saved.code, 0, saved.out);
  assert.match(saved.out, /Saved 2 files/);

  const sent = [...pail.uploads.values()];
  assert.ok(sent.every((u) => u.done));
  // Nothing readable went over the wire: no names, no contents.
  const wire = Buffer.concat(sent.flatMap((u) => [Buffer.from(JSON.stringify(u.item)), u.original ?? Buffer.concat(u.parts), u.preview, u.thumb]));
  for (const plain of ["Beach", "one.jpg", "a day at the beach", big.subarray(1000, 1032)]) assert.equal(wire.includes(plain), false);

  const opened = new Map(sent.map(openCopy).map((f) => [f.meta.path, f]));
  assert.deepEqual([...opened.keys()].sort(), ["laptop/Photos/2019/Beach/one.jpg", "laptop/Photos/big.bin"]);
  assert.equal(opened.get("laptop/Photos/2019/Beach/one.jpg").bytes.toString(), "a day at the beach");
  assert.ok(opened.get("laptop/Photos/big.bin").bytes.equals(big));
});

test("only what changed is sent again, and check notices", async () => {
  const dir = await folder("Notes", { "a.md": "one", "b.md": "two" });
  assert.equal((await run(["save", dir])).code, 0);
  assert.equal((await run(["check", dir])).code, 0);
  pail.calls = [];
  assert.match((await run(["save", dir])).out, /Saved 0 files/);
  assert.deepEqual(pail.calls, []);

  await writeFile(join(dir, "a.md"), "one, changed");
  await unlink(join(dir, "b.md"));
  const check = await run(["check", dir]);
  assert.equal(check.code, 1);
  assert.match(check.out, /a\.md/);
  pail.uploads.clear();
  assert.equal((await run(["save", dir])).code, 0);
  assert.equal(pail.uploads.size, 1);
  // Everything it can ask for. There is no call that lists, reads, changes or deletes.
  const allowed = ["POST /api/deposit/uploads", "POST /api/deposit/uploads/complete"];
  assert.deepEqual([...new Set(pail.calls)].sort(), allowed);
});

test("a file that changes on the way is sent as it was at one moment, never as a mix", async () => {
  const before = randomBytes(2 * PART);
  const after = randomBytes(2 * PART);
  const dir = await folder("Changing", { "app.db": before, "other.txt": "still" });
  // Rewritten, at the same size, after it was read and before it's sent.
  pail.onUpload = async () => {
    pail.onUpload = null;
    await writeFile(join(dir, "app.db"), after);
  };
  pail.uploads.clear();
  const r = await run(["save", dir, "--name", "c"]);
  assert.equal(r.code, 0, r.out);
  const kept = [...pail.uploads.values()].filter((u) => u.done).map(openCopy);
  const db = kept.filter((f) => f.meta.path === "c/app.db");
  assert.equal(db.length, 1);
  assert.ok(db[0].bytes.equals(after));
  assert.ok(kept.some((f) => f.meta.path === "c/other.txt"));
  assert.equal((await run(["check", dir, "--name", "c"])).code, 0);
});

test("a file that never holds still is reported as not saved", async () => {
  const dir = await folder("Busy", { "live.db": randomBytes(8 * PART), "notes.txt": "still" });
  let busy = true;
  // Fails the test if saving ever keeps the file's own program from writing to it.
  const writing = (async () => {
    while (busy) await writeFile(join(dir, "live.db"), randomBytes(8 * PART), { flag: "r+" });
  })();
  pail.uploads.clear();
  const r = await run(["save", dir, "--name", "b"]);
  busy = false;
  await writing;
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /1 file NOT saved/);
  assert.match(r.out, /live\.db: it kept changing/);
  assert.deepEqual([...pail.uploads.values()].filter((u) => u.done).map(openCopy).map((f) => f.meta.path), ["b/notes.txt"]);
  assert.equal((await run(["check", dir, "--name", "b"])).code, 1);
  // Nothing of it is left behind on this computer.
  assert.deepEqual(await readdir(join(work, "tmp")), []);
});

test("when Pail says no, it says so and doesn't claim the files are safe", async () => {
  const dir = await folder("Refused", { "a.txt": "a" });
  pail.refuse = { status: 413, error: "archive_cap", message: "This account is full" };
  const r = await run(["save", dir]);
  assert.equal(r.code, 1);
  assert.match(r.out, /NOT saved: This account is full/);
  pail.refuse = null;
  assert.equal((await run(["check", dir])).code, 1);
});

test("two saves of one folder at once send each file once", async () => {
  const dir = await folder("Twice", Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`${i}.txt`, `file ${i}`])));
  pail.uploads.clear();
  const both = await Promise.all([run(["save", dir]), run(["save", dir])]);
  assert.deepEqual(both.map((r) => r.code), [0, 0]);
  assert.equal(pail.uploads.size, 30);
  // One that was stopped half way doesn't keep the next one waiting.
  const [state] = (await readdir(join(work, "state", "pail"))).filter((f) => f.endsWith(".json"));
  await writeFile(join(work, "state", "pail", `${state}.lock`), "999999999");
  for (const d of [dir]) assert.equal((await run(["save", d])).code, 0);
});

test("as MCP tools it checks and saves copies, and only undo and sync say that they can change files here", async () => {
  const dir = await folder("Work", { "plan.txt": "the plan" });
  const ai = await mcp("test");
  try {
    const tools = await ai.tools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["about_pail", "check_copy", "connect", "download_file", "leave_note", "list_changes", "list_files", "move_files", "open_file", "protect_folder", "read_notes", "read_rules", "save_copy", "save_file", "search_files", "sync_folder", "undo_changes"]);
    assert.ok(tools.every((t) => t.annotations.title));
    assert.deepEqual(tools.filter((t) => !t.annotations.readOnlyHint && t.annotations.destructiveHint !== false).map((t) => t.name).sort(), ["sync_folder", "undo_changes"]);
    assert.match((await ai.use("check_copy", { folder: dir })).text, /isn't saved/);
    assert.match((await ai.use("save_copy", { folder: dir })).text, /Saved 1 file/);
    assert.match((await ai.use("check_copy", { folder: dir })).text, /are saved in Pail/);
  } finally {
    ai.close();
  }
});

test("the package needs nothing from npm and says what's inside", async () => {
  const dist = fileURLToPath(new URL("../dist", import.meta.url));
  const files = await readdir(dist);
  for (const f of ["LICENSE", "README.md", "licenses.txt", "package.json", "pailsafe.mjs", "server.json", "skills"]) assert.ok(files.includes(f), f);
  const { default: pkg } = await import("../dist/package.json", { with: { type: "json" } });
  const { default: entry } = await import("../dist/server.json", { with: { type: "json" } });
  assert.equal(pkg.dependencies ?? pkg.private ?? pkg.exports, undefined);
  assert.deepEqual([entry.name, entry.version, entry.packages[0].identifier, entry.packages[0].version], [pkg.mcpName, pkg.version, pkg.name, pkg.version]);
  assert.equal((await run(["--version"])).out.trim(), pkg.version);
  console.log(`sha256 ${createHash("sha256").update(await (await import("node:fs/promises")).readFile(program)).digest("hex")}`);
});
