// A stand-in for Pail that keeps whatever it's sent, a computer to run the built
// program on the way a person or an AI does, and the owner's side of it: opening
// what arrived with libsodium alone. That last part is also the shortest
// description of the format there is.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import sodium from "libsodium-wrappers-sumo";

export const program = fileURLToPath(new URL("../dist/pailsafe.mjs", import.meta.url));
export const PART = 1024 * 1024;
const b64 = (bytes) => Buffer.from(bytes).toString("base64url");
const bytesOf = (text) => new Uint8Array(Buffer.from(text, "base64url"));

export async function standIn() {
  await sodium.ready;
  const secret = b64(randomBytes(32));
  /** The AI folders there are, by the secret an AI's connection has for one. */
  const folders = new Map();
  /** Another folder, or another connection to one there is. Gives its key, as an AI gets it. */
  const newFolder = ({ to, mayAdd = true } = {}) => {
    const given = randomBytes(32).toString("base64url");
    const f = to ?? { id: `01JGFJJZ00ABCDEFGHJKMNPQ${String(folders.size).padStart(2, "0")}`, key: new Uint8Array(randomBytes(32)) };
    folders.set(given, { ...f, mayAdd });
    return `pailai.${given}.${f.id}.${b64(f.key)}`;
  };
  const folderKey = newFolder();
  const owner = sodium.crypto_box_keypair();
  /** `calls`: everything that was asked. `refuse`: an answer for all of it. `onUpload`: runs just before an upload is let through, and gets what it's of, and `onSaved` once it's in. `onList`: runs before everything is listed, and can refuse. `resets`: how many times it says to list everything again. */
  const pail = { calls: [], refuse: null, onUpload: null, onSaved: null, onMove: null, onList: null, resets: 0, uploads: new Map(), changes: 0, waiting: new Set() };
  /** The folder changed: what these are gets its next number, and whoever waits for one hears of it. */
  pail.changed = (...uploads) => {
    pail.changes++;
    for (const u of uploads) u.n = pail.changes;
    for (const go of pail.waiting) go();
  };
  /** As its owner deletes something in the app, or puts it back. */
  pail.bin = (u, isBinned = true) => ((u.binned = isBinned), pail.changed(u));
  let url;

  const server = createServer(async (req, res) => {
    const body = Buffer.concat(await Array.fromAsync(req));
    const { pathname: path, searchParams } = new URL(req.url, url);
    const reply = (status, json) => res.writeHead(status, { "content-type": "application/json" }).end(json && JSON.stringify(json));
    if (path.startsWith("/storage/")) {
      const [, , id, what, part] = path.split("/");
      const u = pail.uploads.get(id);
      if (!u) return reply(404);
      if (req.method === "GET") return res.end(stored(u));
      if (part) u.parts[part - 1] = body;
      else u[what] = body;
      return reply(200);
    }
    pail.calls.push(`${req.method} ${path.replace(/[0-9a-f]{12}/, ":id")}`);
    const inFolder = path.startsWith("/api/v1/");
    const mine = inFolder ? folders.get(/^Bearer pailagent_(.+)$/.exec(req.headers.authorization)?.[1]) : null;
    if (inFolder ? !mine : req.headers.authorization !== `Bearer ${secret}`) return reply(401, { error: "unauthorized", message: "This key doesn't work any more" });
    if (pail.refuse) return reply(pail.refuse.status, pail.refuse);
    const sent = body.length ? JSON.parse(body) : {};
    const put = (id, what) => ({ url: `${url}/storage/${id}/${what}`, headers: {} });
    const reserve = (idName) => ({
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      items: sent.items.map((item) => {
        const id = randomBytes(6).toString("hex");
        pail.uploads.set(id, { item, parts: [], done: false, folder: mine?.id });
        const original = item.length > PART ? { kind: "multipart", partSize: PART, parts: Math.ceil(item.length / PART) } : { kind: "single", request: put(id, "original") };
        return { [idName]: id, original, preview: put(id, "preview"), thumb: put(id, "thumb") };
      }),
    });
    /** The newest version there is of the same file. */
    const newestOf = (series) => [...pail.uploads].filter(([, u]) => u.folder === mine.id && u.done && !u.binned && u.item.series === series).sort(([, a], [, b]) => (a.at < b.at ? 1 : -1))[0]?.[0] ?? null;
    /** Whether somebody saved a newer one than this was made from. */
    const isBehind = (series, base) => base !== undefined && newestOf(series) !== base && !(base && pail.uploads.get(base)?.item.series === null);
    const listed = ([id, u]) => ({ id, ...u.item, archivedAt: u.at, tier: u.tier ?? "instant", byAgent: u.byAgent ?? true });
    const complete = (ids) => ids.forEach((id) => Object.assign(pail.uploads.get(id), { done: true, at: new Date(Date.now() + pail.uploads.size).toISOString() }));
    const parts = /^\/api\/(?:deposit\/uploads|v1\/uploads\/instant)\/(\w+)\/parts$/.exec(path);
    if (parts) return reply(200, { parts: sent.parts.map((n) => put(parts[1], `part/${n}`)) });
    switch (path) {
      case "/api/deposit":
        return reply(200, { maxBytes: 10 * 1024 ** 3, keepDays: 14, waitingBytes: 0 });
      case "/api/deposit/uploads":
        await pail.onUpload?.();
        return reply(200, reserve("depositId"));
      case "/api/deposit/uploads/complete":
        return complete(sent.ids), reply(200, { deposits: sent.ids.length, originalBytes: 0 });
      case "/api/v1/uploads/instant":
        assert.equal(sent.libraryId, mine.id);
        if (!mine.mayAdd) return reply(403, { error: "agent_may_not_add", message: "This connection can look and open files, but not add any" });
        await pail.onUpload?.(sent.items);
        if (sent.items.some((i) => isBehind(i.series, i.base))) return reply(409, { error: "newer_version", message: "Somebody saved a newer version" });
        return reply(201, reserve("itemId"));
      case "/api/v1/uploads/instant/complete":
        if (sent.itemIds.some((id) => isBehind(pail.uploads.get(id).item.series, pail.uploads.get(id).item.base && (sent.bases?.[id] ?? pail.uploads.get(id).item.base)))) return reply(409, { error: "newer_version", message: "Somebody saved a newer version" });
        complete(sent.itemIds);
        pail.changed(...sent.itemIds.map((id) => pail.uploads.get(id)));
        await pail.onSaved?.();
        return reply(200, { items: sent.itemIds.length, originalBytes: 0 });
      case "/api/v1/uploads/instant/move": {
        assert.equal(sent.libraryId, mine.id);
        if (!mine.mayAdd) return reply(403, { error: "agent_may_not_add", message: "This connection can look and open files, but not add any" });
        await pail.onMove?.();
        if (sent.moves.some((m) => isBehind(m.series, m.id) || isBehind(m.to, m.base))) return reply(409, { error: "newer_version", message: "Somebody saved a newer version" });
        const made = sent.moves.flatMap((m) => {
          const u = pail.uploads.get(m.id);
          return [{ ...u.item, auto: false, series: m.series, meta: m.gone, removed: true, moved: true }, { ...u.item, auto: false, series: m.to, meta: m.meta, movedMeta: u.item.movedMeta ?? u.item.meta }].map((item) => {
            const id = randomBytes(6).toString("hex");
            pail.uploads.set(id, { ...u, item, folder: mine.id, byAgent: true });
            return id;
          });
        });
        complete(made);
        pail.changed(...made.map((id) => pail.uploads.get(id)));
        return reply(200, { keepDays: 30 });
      }
      case "/api/v1/agents/me": {
        const { key, mayAdd } = mine;
        const seal = (text, context) => {
          const nonce = sodium.randombytes_buf(24);
          return b64(Buffer.concat([Buffer.from([1]), nonce, sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(text, `pail:${context}`, null, nonce, key)]));
        };
        const rules = pail.rules && seal(pail.rules, pail.rulesAre ?? "ai-rules");
        return reply(200, { account: "do…e@example.com", name: seal("AI folder", "metadata"), keepDays: 30, online: false, me: { name: "Laptop", mayAdd, since: "2026-12-30T10:00:00Z" }, others: [{ name: "Codex", mayAdd: false }], room: { leftBytes: 5 * 1024 ** 3 }, rules: rules ?? null, rulesAt: rules ? "2026-12-31T10:00:00Z" : null });
      }
      case "/api/v1/items":
        assert.equal(searchParams.get("libraryId"), mine.id);
        if (await pail.onList?.()) return reply(503, { error: "unavailable", message: "Try again later" });
        const series = searchParams.get("series");
        return reply(200, { nextCursor: null, items: [...pail.uploads].filter(([, u]) => u.folder === mine.id && u.done && !u.binned && (searchParams.get("removed") === "include" || !u.item.removed) && (!series || !u.item.series || u.item.series === series)).map(listed) });
      case "/api/v1/items/changes": {
        assert.equal(searchParams.get("libraryId"), mine.id);
        const since = searchParams.get("since");
        if (since === null) return reply(200, { next: pail.changes, items: [], gone: [] });
        if (Number(since) === pail.changes && Number(searchParams.get("wait") ?? 0) > 0) {
          await new Promise((go) => {
            const timer = setTimeout(go, Number(searchParams.get("wait")) * 1000);
            const over = () => (clearTimeout(timer), pail.waiting.delete(over), go());
            pail.waiting.add(over);
            res.on("close", over);
          });
        }
        if (pail.resets > 0) return pail.resets--, reply(200, { next: pail.changes, items: [], gone: [], reset: true });
        const news = [...pail.uploads].filter(([, u]) => u.folder === mine.id && u.done && u.n > Number(since));
        return reply(200, { next: pail.changes, items: news.filter(([, u]) => !u.binned).map(listed), gone: news.filter(([, u]) => u.binned).map(([id]) => id) });
      }
      case "/api/v1/items/originals":
        return reply(200, { originals: sent.ids.map((id) => ({ itemId: id, ...put(id, "original") })) });
      default:
        return reply(path.endsWith("/cancel") ? 204 : 404);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${server.address().port}`;

  const work = await mkdtemp(join(tmpdir(), "pailsafe-test-"));
  const temp = join(work, "tmp");
  await mkdir(temp);
  // Not from whoever runs the tests, who may be an AI in a session of its own.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(PAIL|CLAUDE)/.test(name)));
  const env = { ...inherited, TMPDIR: temp, TEMP: temp, TMP: temp, PAIL_SERVER: url, PAIL_CONFIG_DIR: join(work, "config"), XDG_STATE_HOME: join(work, "state"), BROWSER: "none" };

  const stored = (u) => u.original ?? Buffer.concat(u.parts);

  /** Everything the program can do on this computer. */
  function run(args, input = "", { at = program, ...options } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [at, ...args], { cwd: work, env, ...options });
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

  /** The program as an MCP server, used by a client with this name. */
  async function mcp(clientName, options = {}) {
    const child = spawn(process.execPath, [program, "mcp"], { cwd: work, env, ...options });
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
    const hello = await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: clientName, version: "1" } });
    send({ method: "notifications/initialized" });
    return {
      hello,
      tools: async () => (await ask("tools/list", {})).tools,
      /** What the tool said, and whether it called it an error. */
      use: async (name, args = {}) => {
        const r = await ask("tools/call", { name, arguments: args });
        return { text: r.content.map((c) => c.text ?? "").join("\n"), content: r.content, failed: r.isError === true };
      },
      close: () => child.kill(),
    };
  }

  // ── The owner's side ─────────────────────────────────────────────────────

  /** Metadata and the file itself, from the two keys they're encrypted with. */
  function decrypt(u, fileKey, metaKey) {
    // Metadata: version (1) ‖ nonce (24) ‖ XChaCha20-Poly1305
    const meta = bytesOf(u.item.meta);
    const json = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, meta.subarray(25), "pail:metadata", meta.subarray(1, 25), metaKey);

    // The file: version (1) ‖ header (24) ‖ chunks of up to 1 MiB, each with 17 bytes more
    const sealed = stored(u);
    const state = sodium.crypto_secretstream_xchacha20poly1305_init_pull(sealed.subarray(1, 25), fileKey);
    const chunks = [];
    for (let at = 25; at < sealed.length; at += PART + 17) {
      const { message, tag } = sodium.crypto_secretstream_xchacha20poly1305_pull(state, sealed.subarray(at, at + PART + 17));
      chunks.push(message);
      assert.equal(tag === sodium.crypto_secretstream_xchacha20poly1305_TAG_FINAL, at + PART + 17 >= sealed.length);
    }
    return { meta: JSON.parse(Buffer.from(json).toString()), bytes: Buffer.concat(chunks) };
  }

  /** A copy of a file from a folder on the computer. Its keys were sealed to the owner's public key: only they can do this. */
  function openCopy(u) {
    const key = (sealed, label) => {
      const opened = sodium.crypto_box_seal_open(bytesOf(sealed), owner.publicKey, owner.privateKey);
      assert.equal(Buffer.from(opened.subarray(0, label.length)).toString(), label);
      return opened.slice(label.length);
    };
    return decrypt(u, key(u.item.sealedFileKey, "pail:deposit-file-key:"), key(u.item.sealedPreviewKey, "pail:deposit-preview-key:"));
  }

  /** A file in the AI folder. Its keys are wrapped with the folder's key. */
  function openInFolder(u) {
    const key = (wrapped, label) => {
      const blob = bytesOf(wrapped);
      return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, blob.subarray(25), label, blob.subarray(1, 25), [...folders.values()].find((f) => f.id === u.folder).key);
    };
    return decrypt(u, key(u.item.wrappedFileKey, "pail:file-key"), key(u.item.wrappedPreviewKey, "pail:preview-key"));
  }

  return {
    pail,
    url,
    work,
    env,
    run,
    folder,
    mcp,
    openCopy,
    openInFolder,
    newFolder,
    /** The folder a key is for. */
    folderOf: (key) => folders.get(key.split(".")[1]),
    keys: { uploadToken: `pailup.${secret}.${b64(owner.publicKey)}`, folderKey },
    close: async () => {
      server.closeAllConnections();
      server.close();
      // Windows holds on to a folder for a moment after the last program in it has ended.
      await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}
