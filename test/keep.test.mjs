// Replacing a file that somebody else may be saving at that very moment.

import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { lookAt, whileStill } from "../src/keep.ts";

let dir;
before(async () => (dir = await mkdtemp(join(tmpdir(), "pailsafe-keep-"))));
after(() => rm(dir, { recursive: true, force: true }));
const changed = () => new Error("somebody changed it");

test("what's saved between the last look and the change is still there, and the other text isn't", async () => {
  const [path, fresh] = [join(dir, "doc.md"), join(dir, "fresh")];
  await writeFile(path, "v1");
  await writeFile(fresh, "v2");
  // The last thing before it's replaced is somebody's save.
  const replacing = whileStill(path, await lookAt(path), async () => (await writeFile(path, "an hour of typing"), rename(fresh, path)), changed);
  await assert.rejects(replacing, /somebody changed it/);
  assert.equal(await readFile(path, "utf8"), "an hour of typing");

  const removing = whileStill(path, await lookAt(path), async () => (await writeFile(path, "two hours of typing"), rm(path)), changed);
  await assert.rejects(removing, /somebody changed it/);
  assert.equal(await readFile(path, "utf8"), "two hours of typing");
  assert.deepEqual(await readdir(dir), ["doc.md"]);
});

test("a file nobody touches is replaced and taken away, and leaves nothing behind", async () => {
  const [path, fresh] = [join(dir, "doc.md"), join(dir, "fresh")];
  await writeFile(fresh, "v3");
  await whileStill(path, await lookAt(path), () => rename(fresh, path), changed);
  assert.equal(await readFile(path, "utf8"), "v3");
  await assert.rejects(whileStill(path, "1:2:3", () => rm(path), changed), /somebody changed it/);
  await whileStill(path, await lookAt(path), () => rm(path), changed);
  assert.deepEqual(await readdir(dir), []);
  await writeFile(fresh, "v4");
  await whileStill(path, await lookAt(path), () => rename(fresh, path), changed);
  assert.deepEqual(await readdir(dir), ["doc.md"]);
});
