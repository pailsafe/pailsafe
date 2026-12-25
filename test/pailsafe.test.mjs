// Runs the built program the way a person or an agent does, against a stand-in
// for Pail that keeps whatever it's sent. Then opens what arrived with the
// owner's secret key, using libsodium alone: this is also the shortest
// description of the format there is.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import sodium from "libsodium-wrappers-sumo";

const program = fileURLToPath(new URL("../dist/pailsafe.mjs", import.meta.url));
const secret = randomBytes(32).toString("base64url");
const PART = 1024 * 1024;

let owner, server, url, work, env;
let calls = [];
let refuse = null;
let onUpload = null; // runs just before an upload is let through
const uploads = new Map(); // id → what was sent for it

before(async () => {
  await sodium.ready;
  owner = sodium.crypto_box_keypair();
  server = createServer(async (req, res) => {
    const body = Buffer.concat(await Array.fromAsync(req));
    const path = req.url;
    const reply = (status, json) => res.writeHead(status, { "content-type": "application/json" }).end(json && JSON.stringify(json));
    if (path.startsWith("/storage/")) {
      const [, , id, what, part] = path.split("/");
      const u = uploads.get(id);
      if (part) u.parts[part - 1] = body;
      else u[what] = body;
      return reply(200);
    }
    calls.push(`${req.method} ${path.replace(/[0-9a-f]{12}/, ":id")}`);
    if (req.headers.authorization !== `Bearer ${secret}`) return reply(401, { error: "unauthorized", message: "This upload token doesn't work any more" });
    if (refuse) return reply(refuse.status, refuse);
    if (path === "/api/deposit") return reply(200, { maxBytes: 10 * 1024 ** 3, keepDays: 14, waitingBytes: 0 });
    const sent = body.length ? JSON.parse(body) : {};
    const put = (id, what) => ({ url: `${url}/storage/${id}/${what}`, headers: {} });
    if (path === "/api/deposit/uploads") {
      await onUpload?.();
      return reply(200, {
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        items: sent.items.map((item) => {
          const id = randomBytes(6).toString("hex");
          uploads.set(id, { item, parts: [], done: false });
          const original = item.length > PART ? { kind: "multipart", partSize: PART, parts: Math.ceil(item.length / PART) } : { kind: "single", request: put(id, "original") };
          return { depositId: id, original, preview: put(id, "preview"), thumb: put(id, "thumb") };
        }),
      });
    }
    const parts = /^\/api\/deposit\/uploads\/(\w+)\/parts$/.exec(path);
    if (parts) return reply(200, { parts: sent.parts.map((n) => put(parts[1], `part/${n}`)) });
    if (path === "/api/deposit/uploads/complete") {
      for (const id of sent.ids) uploads.get(id).done = true;
      return reply(200, { deposits: sent.ids.length, originalBytes: 0 });
    }
    return reply(path === "/api/deposit/uploads/cancel" ? 204 : 404);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${server.address().port}`;
  work = await mkdtemp(join(tmpdir(), "pailsafe-test-"));
  const temp = join(work, "tmp");
  await mkdir(temp);
  const { PAIL_UPLOAD_TOKEN: _, ...inherited } = process.env;
  env = { ...inherited, TMPDIR: temp, TEMP: temp, TMP: temp, PAIL_SERVER: url, PAIL_CONFIG_DIR: join(work, "config"), XDG_STATE_HOME: join(work, "state") };
});

after(async () => {
  server.close();
  await rm(work, { recursive: true, force: true });
});

const token = () => `pailup.${secret}.${Buffer.from(owner.publicKey).toString("base64url")}`;

function run(args, input = "") {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [program, ...args], { cwd: work, env });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out }));
    child.stdin.end(input);
  });
}

async function folder(name, files) {
  const dir = join(work, name);
  for (const [path, bytes] of Object.entries(files)) {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await writeFile(join(dir, path), bytes);
  }
  return dir;
}

const bytesOf = (b64) => new Uint8Array(Buffer.from(b64, "base64url"));

/** What only the owner can do. */
function open({ item, original, parts }) {
  const key = (sealed, label) => {
    const opened = sodium.crypto_box_seal_open(bytesOf(sealed), owner.publicKey, owner.privateKey);
    assert.equal(Buffer.from(opened.subarray(0, label.length)).toString(), label);
    return opened.slice(label.length);
  };
  const fileKey = key(item.sealedFileKey, "pail:deposit-file-key:");
  const metaKey = key(item.sealedPreviewKey, "pail:deposit-preview-key:");

  // Metadata: version (1) ‖ nonce (24) ‖ XChaCha20-Poly1305
  const meta = bytesOf(item.meta);
  const json = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, meta.subarray(25), "pail:metadata", meta.subarray(1, 25), metaKey);

  // The file: version (1) ‖ header (24) ‖ chunks of up to 1 MiB, each with 17 bytes more
  const sealed = original ?? Buffer.concat(parts);
  const state = sodium.crypto_secretstream_xchacha20poly1305_init_pull(sealed.subarray(1, 25), fileKey);
  const chunks = [];
  for (let at = 25; at < sealed.length; at += PART + 17) {
    const { message, tag } = sodium.crypto_secretstream_xchacha20poly1305_pull(state, sealed.subarray(at, at + PART + 17));
    chunks.push(message);
    assert.equal(tag === sodium.crypto_secretstream_xchacha20poly1305_TAG_FINAL, at + PART + 17 >= sealed.length);
  }
  return { meta: JSON.parse(Buffer.from(json).toString()), bytes: Buffer.concat(chunks) };
}

test("without a token it says how to get one, and check never counts as saved", async () => {
  const dir = await folder("early", { "a.txt": "a" });
  for (const command of ["save", "check"]) {
    const r = await run([command, dir]);
    assert.equal(r.code, 2);
    assert.match(r.out, /no upload token/);
  }
  assert.equal((await run(["setup"], "not a token")).code, 2);
  assert.equal((await run(["setup"], `${token()}\n`)).code, 0);
});

test("a folder arrives encrypted, whole, and only the owner can open it", async () => {
  const big = randomBytes(2.5 * PART);
  const dir = await folder("Photos", { "2019/Beach/one.jpg": "a day at the beach", "big.bin": big, "empty.txt": "", "node_modules/x/index.js": "left out" });
  assert.equal((await run(["check", dir])).code, 1);
  uploads.clear();
  const saved = await run(["save", dir, "--name", "laptop/Photos"]);
  assert.equal(saved.code, 0, saved.out);
  assert.match(saved.out, /Saved 2 files/);

  const sent = [...uploads.values()];
  assert.ok(sent.every((u) => u.done));
  // Nothing readable went over the wire: no names, no contents.
  const wire = Buffer.concat(sent.flatMap((u) => [Buffer.from(JSON.stringify(u.item)), u.original ?? Buffer.concat(u.parts), u.preview, u.thumb]));
  for (const plain of ["Beach", "one.jpg", "a day at the beach", big.subarray(1000, 1032)]) assert.equal(wire.includes(plain), false);

  const opened = new Map(sent.map(open).map((f) => [f.meta.path, f]));
  assert.deepEqual([...opened.keys()].sort(), ["laptop/Photos/2019/Beach/one.jpg", "laptop/Photos/big.bin"]);
  assert.equal(opened.get("laptop/Photos/2019/Beach/one.jpg").bytes.toString(), "a day at the beach");
  assert.ok(opened.get("laptop/Photos/big.bin").bytes.equals(big));
});

test("only what changed is sent again, and check notices", async () => {
  const dir = await folder("Notes", { "a.md": "one", "b.md": "two" });
  assert.equal((await run(["save", dir])).code, 0);
  assert.equal((await run(["check", dir])).code, 0);
  calls = [];
  assert.match((await run(["save", dir])).out, /Saved 0 files/);
  assert.deepEqual(calls, []);

  await writeFile(join(dir, "a.md"), "one, changed");
  await unlink(join(dir, "b.md"));
  const check = await run(["check", dir]);
  assert.equal(check.code, 1);
  assert.match(check.out, /a\.md/);
  uploads.clear();
  assert.equal((await run(["save", dir])).code, 0);
  assert.equal(uploads.size, 1);
  // Everything it can ask for. There is no call that lists, reads, changes or deletes.
  const allowed = ["POST /api/deposit/uploads", "POST /api/deposit/uploads/complete"];
  assert.deepEqual([...new Set(calls)].sort(), allowed);
});

test("a file that changes on the way is sent as it was at one moment, never as a mix", async () => {
  const before = randomBytes(2 * PART);
  const after = randomBytes(2 * PART);
  const dir = await folder("Changing", { "app.db": before, "other.txt": "still" });
  // Rewritten, at the same size, after it was read and before it's sent.
  onUpload = async () => {
    onUpload = null;
    await writeFile(join(dir, "app.db"), after);
  };
  uploads.clear();
  const r = await run(["save", dir, "--name", "c"]);
  assert.equal(r.code, 0, r.out);
  const kept = [...uploads.values()].filter((u) => u.done).map(open);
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
  uploads.clear();
  const r = await run(["save", dir, "--name", "b"]);
  busy = false;
  await writing;
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /1 file NOT saved/);
  assert.match(r.out, /live\.db: it kept changing/);
  assert.deepEqual([...uploads.values()].filter((u) => u.done).map(open).map((f) => f.meta.path), ["b/notes.txt"]);
  assert.equal((await run(["check", dir, "--name", "b"])).code, 1);
  // Nothing of it is left behind on this computer.
  assert.deepEqual(await readdir(join(work, "tmp")), []);
});

test("when Pail says no, it says so and doesn't claim the files are safe", async () => {
  const dir = await folder("Refused", { "a.txt": "a" });
  refuse = { status: 413, error: "archive_cap", message: "This account is full" };
  const r = await run(["save", dir]);
  assert.equal(r.code, 1);
  assert.match(r.out, /NOT saved: This account is full/);
  refuse = null;
  assert.equal((await run(["check", dir])).code, 1);
});

test("as an MCP server it offers two tools, and neither can remove anything", async () => {
  const dir = await folder("Work", { "plan.txt": "the plan" });
  const child = spawn(process.execPath, [program, "mcp"], { cwd: work, env });
  let buffer = "";
  const waiting = new Map();
  child.stdout.on("data", (d) => {
    buffer += d;
    for (let i; (i = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(i + 1)) {
      const message = JSON.parse(buffer.slice(0, i));
      waiting.get(message.id)?.(message.result);
    }
  });
  let id = 0;
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const ask = (method, params) => new Promise((resolve) => (waiting.set(++id, resolve), send({ id, method, params })));
  try {
    await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    send({ method: "notifications/initialized" });
    const { tools } = await ask("tools/list", {});
    assert.deepEqual(tools.map((t) => t.name).sort(), ["check_copy", "save_copy"]);
    assert.ok(tools.every((t) => t.annotations.readOnlyHint || t.annotations.destructiveHint === false));
    const use = async (name) => (await ask("tools/call", { name, arguments: { folder: dir } })).content[0].text;
    assert.match(await use("check_copy"), /isn't saved/);
    assert.match(await use("save_copy"), /Saved 1 file/);
    assert.match(await use("check_copy"), /are saved in Pail/);
  } finally {
    child.kill();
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
