// Three computers whose folders are kept the same, with people and AIs who write, move
// and delete at random while the connection breaks now and then. In the end all have the same, and nothing
// anybody ever wrote is gone: it's in a file, or it's a version in Pail.
//   node test/sync-at-random.mjs [seconds] [seed]

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { standIn } from "./stand-in.mjs";

const seconds = Number(process.argv[2] ?? 30);
let seed = Number(process.argv[3] ?? Date.now() % 1e6);
const here = fileURLToPath(new URL("..", import.meta.url));
// The parts of the program itself, to run many rounds a second.
const parts = await mkdtemp(join(tmpdir(), "pail-parts-"));
await build({ absWorkingDir: here, stdin: { contents: 'export * from "./src/sync"; export * from "./src/ai-folder";', resolveDir: here }, bundle: true, platform: "node", format: "esm", target: "node22", outfile: join(parts, "parts.mjs"), logLevel: "error", banner: { js: "import { createRequire as __r } from 'node:module'; const require = __r(import.meta.url);" } });
process.env.PAIL_SYNC_APART_MS = "0";
// None of these is in a repository, and asking Git every time is most of the work.
process.env.PATH = "";
const { createFolderClient, openRemote, syncOnce, newMemory, parseFolderKey } = await import(pathToFileURL(join(parts, "parts.mjs")));

async function round(name) {
  let x = seed;
  const random = () => ((x = (x * 1103515245 + 12345) & 0x7fffffff), x / 0x7fffffff);
  const pick = (all) => all[Math.floor(random() * all.length)];
  const s = await standIn();
  process.env.PAIL_CONFIG_DIR = join(s.work, "config");

  let breaks = 0;
  const flaky = async (input, init) => {
    if (random() < breaks) throw new TypeError("fetch failed");
    const r = await fetch(input, init);
    // It arrived, and nobody heard.
    if (random() < breaks) throw new TypeError("fetch failed");
    return r;
  };
  const computers = [];
  for (const n of ["a", "b", "c"]) {
    const folder = join(s.work, n, "Notes");
    await mkdir(folder, { recursive: true });
    const client = createFolderClient({ baseUrl: s.url, folderKey: s.keys.folderKey, fetch: flaky });
    computers.push({ n, folder, client, state: join(s.work, n, "state"), of: { id: n, folder, at: "Notes", library: parseFolderKey(s.keys.folderKey).libraryId }, memory: newMemory() });
  }
  const sync = async (c) => {
    process.env.XDG_STATE_HOME = c.state;
    try {
      c.remote ??= await openRemote(c.client);
      await c.remote.hear();
      return await syncOnce(c.of, c.remote, c.client, c.memory);
    } catch (err) {
      if (!/fetch failed/.test(err.message)) throw err;
      return { again: 0 };
    }
  };
  const all = async (c) => {
    const found = {};
    const visit = async (dir, at) => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        if (e.isDirectory()) await visit(join(dir, e.name), `${at}${e.name}/`);
        else found[`${at}${e.name}`] = await readFile(join(dir, e.name), "utf8");
      }
    };
    await visit(c.folder, "");
    return found;
  };

  const names = ["a.md", "b.md", "c.json", "d/e.md", "d/f.txt", "g/h/i.bin"];
  /** Every line anybody wrote, and those in what they deleted themselves, which may never have got to Pail. */
  const written = new Set();
  const deleted = new Set();
  let n = 0;
  const act = async (c) => {
    const files = await all(c);
    const there = Object.keys(files);
    const what = random();
    if (what < 0.6 || there.length === 0) {
      const path = pick(random() < 0.7 && there.length ? there : names);
      const line = `${c.n}${++n}`;
      written.add(line);
      const lines = (files[path] ?? "").split("\n").filter(Boolean);
      const place = Math.floor(random() * (lines.length + 1));
      lines.splice(place, 0, line);
      await mkdir(dirname(join(c.folder, path)), { recursive: true });
      await writeFile(join(c.folder, path), `${lines.join("\n")}\n`);
    } else if (what < 0.8) {
      const path = pick(there);
      for (const line of files[path].split("\n")) deleted.add(line);
      await rm(join(c.folder, path));
    }
    else {
      const to = `moved/${++n}.md`;
      await mkdir(join(c.folder, "moved"), { recursive: true });
      await rename(join(c.folder, pick(there)), join(c.folder, to));
    }
  };

  breaks = 0.03;
  for (let i = 0; i < 40; i++) {
    const c = pick(computers);
    if (random() < 0.6) await act(c);
    else if (random() < 0.85) await sync(c);
    // Two at the same moment, on computers that know nothing of each other.
    else {
      const [one, two] = [pick(computers), pick(computers)];
      if (one !== two && one.remote && two.remote) await Promise.all([sync(one), sync(two)]);
    }
    // It was stopped, and starts anew.
    if (random() < 0.05) Object.assign(c, { remote: undefined, memory: newMemory() });
  }
  breaks = 0;
  // They ask when nearly everything is gone. Then the person says yes.
  for (const c of computers) c.of.answer = { gone: "remove", upTo: 1000 };
  let still = 1;
  for (let i = 0; i < 30 && still > 0; i++) {
    still = 0;
    for (const c of computers) {
      const r = await sync(c);
      assert.deepEqual(r.troubles ?? [], [], `${name}: ${JSON.stringify(r.troubles)}`);
      if (process.env.SHOW && i > 25) console.log(i, c.n, JSON.stringify({ ...r, folders: 0 }));
      if (r.again !== undefined || r.sent.length + r.brought.length + r.removed.length + r.merged.length + r.conflicts.length > 0) still++;
    }
  }
  assert.equal(still, 0, `${name}: it never comes to rest`);
  const [a, b, c] = await Promise.all(computers.map(all));
  assert.deepEqual(b, a, `${name}: b isn't as a`);
  assert.deepEqual(c, a, `${name}: c isn't as a`);
  const kept = new Set(Object.values(a).flatMap((text) => text.split("\n")));
  for (const u of s.pail.uploads.values()) if (u.done && !u.item.removed) for (const line of s.openInFolder(u).bytes.toString().split("\n")) kept.add(line);
  const lost = [...written].filter((line) => !kept.has(line));
  assert.deepEqual(lost.filter((line) => !deleted.has(line)), [], `${name}: lines are lost`);
  await s.close();
  return { files: Object.keys(a).length, conflicts: Object.keys(a).filter((p) => p.includes("(conflict")).length, written: written.size };
}

const end = Date.now() + seconds * 1000;
let rounds = 0;
const sum = { files: 0, conflicts: 0, written: 0 };
while (Date.now() < end) {
  seed++;
  const r = await round(`seed ${seed}`).catch((err) => {
    err.message = `seed ${seed}: ${err.message}`;
    throw err;
  });
  for (const k of ["files", "conflicts", "written"]) sum[k] += r[k];
  rounds++;
}
await rm(parts, { recursive: true, force: true });
console.log(JSON.stringify({ rounds, ...sum }));
