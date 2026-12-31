// Contents of files as they were, kept on this computer under the name of what's in
// them, so the same content is only there once. Small ones go together into one file
// for each time something is kept: writing thousands of little files takes long,
// above all on Windows. Only for this computer, and never sent anywhere.

import { createHash, randomBytes } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, mkdir, open, readdir, readFile, rename, rm, stat, statfs, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import * as zlib from "node:zlib";
import { Problem } from "./config";
import { keep, kept, patiently } from "./keep";

/** Up to this, a file goes in with others. */
const SMALL = 1024 * 1024;
/** A file of others is written anew without what nobody needs any more once that's more than half of it. */
const WASTE = 0.5;
/** Big files leave some room for the small ones: those are what people write themselves. */
const FOR_BIG = 0.8;
/** What stays free on the disk, whoever needs it: more than this for a big file, and for a small one. */
const FREE_BIG = 2 * 1024 ** 3;
const FREE_SMALL = 200 * 1024 ** 2;

type How = "raw" | "zstd" | "deflate" | "file";
/** Which file it's in, where, how long, and what was done to it. For "file" it's one of its own. */
type Where = [pack: string, at: number, length: number, how: How];

export const hashOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("base64url");
export async function hashOfFile(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { highWaterMark: SMALL })) hash.update(chunk as Buffer);
  return hash.digest("base64url");
}

/** Newer versions of Node have zstd, which takes a fraction of the time. */
const hasZstd = typeof zlib.zstdCompressSync === "function";
export function squeeze(bytes: Uint8Array): { how: How; bytes: Uint8Array } {
  if (bytes.length < 128) return { how: "raw", bytes };
  const how = hasZstd ? "zstd" : "deflate";
  const small = hasZstd ? zlib.zstdCompressSync(bytes, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 } }) : zlib.deflateRawSync(bytes, { level: 1 });
  return small.length < bytes.length * 0.9 ? { how, bytes: small } : { how: "raw", bytes };
}
export function unsqueeze(how: How, bytes: Uint8Array): Uint8Array {
  if (how === "zstd" && !hasZstd) throw new Problem("This was kept by a newer version of Node than the one that's running now. It takes Node 22.15 or later.");
  return how === "zstd" ? zlib.zstdDecompressSync(bytes) : how === "deflate" ? zlib.inflateRawSync(bytes) : bytes;
}

/** `most` is how much there can be in it. */
export async function openStore(dir: string, most = Infinity) {
  const index = JSON.parse((await kept(join(dir, "contents.json"))) ?? "{}") as Record<string, Where>;
  let used = Object.values(index).reduce((n, [, , length]) => n + length, 0);
  /** What's being read right now, which may all turn out to be new. */
  let coming = 0;
  const { bavail, bsize } = await statfs(dirname(dirname(dir))).catch(() => ({ bavail: Infinity, bsize: 1 }));
  const forBig = Math.min(most * FOR_BIG, used + bavail * bsize - FREE_BIG);
  const forSmall = Math.min(most, used + bavail * bsize - FREE_SMALL);
  let isChanged = false;
  let pack: { name: string; file: FileHandle; end: number } | undefined;
  let opening: Promise<NonNullable<typeof pack>> | undefined;
  const at = (name: string) => join(dir, "contents", name);
  const fresh = (kind: string) => `${Date.now().toString(36)}${randomBytes(5).toString("hex")}.${kind}`;

  const startPack = () =>
    (opening ??= (async () => {
      await mkdir(join(dir, "contents"), { recursive: true, mode: 0o700 });
      const name = fresh("pack");
      return (pack = { name, file: await open(at(name), "wx", 0o600), end: 0 });
    })());

  const adding = new Map<string, Promise<void>>();
  async function add(bytes: Uint8Array) {
    const hash = hashOf(bytes);
    if (index[hash]) return hash;
    // Two files can have the same in them. If it can't be written, neither has a copy.
    if (!adding.has(hash)) adding.set(hash, put(hash, bytes).finally(() => adding.delete(hash)));
    await adding.get(hash);
    return hash;
  }
  async function put(hash: string, bytes: Uint8Array) {
    const s = squeeze(bytes);
    const into = await startPack();
    const start = into.end;
    into.end += s.bytes.length;
    // A disk that's nearly full takes a part of it.
    for (let done = 0; done < s.bytes.length; ) {
      const { bytesWritten } = await into.file.write(s.bytes, done, s.bytes.length - done, start + done);
      if (bytesWritten === 0) throw new Problem("The disk is full.");
      done += bytesWritten;
    }
    note(hash, [into.name, start, s.bytes.length, s.how]);
  }
  function note(hash: string, where: Where) {
    index[hash] = where;
    used += where[2];
    isChanged = true;
  }
  function forget(hash: string) {
    used -= index[hash]?.[2] ?? 0;
    delete index[hash];
    isChanged = true;
  }

  /** One of its own. Read once, so what's kept is what the hash is of. */
  async function addLarge(path: string) {
    await mkdir(join(dir, "contents"), { recursive: true, mode: 0o700 });
    const temp = at(fresh("tmp"));
    const hash = createHash("sha256");
    let size = 0;
    try {
      // Where the disk can have two files share what's in them, that takes no time and no room.
      const isShared = process.platform !== "win32" && (await copyFile(path, temp, constants.COPYFILE_FICLONE_FORCE).then(() => true, () => false));
      const to = isShared ? null : await open(temp, "wx", 0o600);
      try {
        for await (const chunk of createReadStream(isShared ? temp : path, { highWaterMark: SMALL }) as AsyncIterable<Buffer>) {
          hash.update(chunk);
          size += chunk.length;
          // Unlike write, this goes on until all of it is there.
          await to?.writeFile(chunk);
        }
        await to?.datasync();
      } finally {
        await to?.close();
      }
      const name = hash.digest("base64url");
      if (index[name]) await rm(temp, { force: true });
      else {
        const own = fresh("file");
        await patiently(() => rename(temp, at(own)));
        note(name, [own, 0, size, "file"]);
      }
      return { hash: name, size };
    } catch (err) {
      await rm(temp, { force: true }).catch(() => {});
      throw err;
    }
  }

  /** What was added is safe on the disk after this, and not before. */
  async function flush() {
    if (pack) {
      await pack.file.datasync();
      await pack.file.close();
      pack = opening = undefined;
    }
    if (isChanged) await keep(join(dir, "contents.json"), JSON.stringify(index));
    isChanged = false;
  }

  async function read(hash: string): Promise<Uint8Array> {
    const where = index[hash];
    if (!where) throw new Problem("Pail no longer has that on this computer.");
    const [name, start, length, how] = where;
    const damaged = () => new Problem("What Pail kept of that file on this computer is damaged.");
    let bytes: Uint8Array;
    if (how === "file") bytes = await readFile(at(name)).catch(() => Promise.reject(damaged()));
    else {
      const file = await open(at(name), "r").catch(() => Promise.reject(damaged()));
      try {
        const got = Buffer.alloc(length);
        if ((await file.read(got, 0, length, start)).bytesRead !== length) throw damaged();
        bytes = unsqueeze(how, got);
      } finally {
        await file.close();
      }
    }
    if (hashOf(bytes) !== hash) throw damaged();
    return bytes;
  }

  return {
    has: (hash: string) => index[hash] !== undefined,
    add,
    /** A file as it is now. Null if there's no room for it. */
    async addFile(path: string, size: number): Promise<{ hash: string; size: number } | null> {
      if (used + coming + size > (size > SMALL ? forBig : forSmall)) return null;
      coming += size;
      try {
        if (size > SMALL) return await addLarge(path);
        const bytes = await readFile(path);
        // It has grown since somebody looked how big it is.
        return bytes.length > 4 * SMALL ? await addLarge(path) : { hash: await add(bytes), size: bytes.length };
      } finally {
        coming -= size;
      }
    },
    flush,
    read,
    /** On this disk. */
    bytes: () => used,
    sizeOf: (hash: string) => index[hash]?.[2] ?? 0,

    /** Lets go of everything that isn't in `wanted`. */
    async tidy(wanted: ReadonlySet<string>) {
      await flush();
      const packs = new Map<string, { all: number; needed: string[]; use: number }>();
      for (const [hash, [name, , length]] of Object.entries(index)) {
        const p = packs.get(name) ?? { all: 0, needed: [], use: 0 };
        packs.set(name, p);
        p.all += length;
        if (wanted.has(hash)) {
          p.needed.push(hash);
          p.use += length;
        }
      }
      const gone: string[] = [];
      for (const [name, p] of packs) {
        if (p.needed.length > 0 && p.use >= p.all * WASTE) {
          for (const [hash, w] of Object.entries(index)) if (w[0] === name && !wanted.has(hash)) forget(hash);
          continue;
        }
        const still = await Promise.all(p.needed.map(async (hash) => [hash, await read(hash).catch(() => null)] as const));
        for (const [hash, w] of Object.entries(index)) if (w[0] === name) forget(hash);
        for (const [, bytes] of still) if (bytes) await add(bytes);
        gone.push(name);
      }
      isChanged = true;
      await flush();
      const used = new Set(Object.values(index).map(([name]) => name));
      for (const name of await readdir(join(dir, "contents")).catch(() => [] as string[])) {
        // One that isn't in the list is from a program that was stopped halfway, unless it's so new that it may still be at it.
        const isOld = gone.includes(name) || ((await stat(at(name)).catch(() => null))?.mtimeMs ?? Infinity) < Date.now() - 60 * 60_000;
        if (!used.has(name) && isOld) await rm(at(name), { force: true }).catch(() => {});
      }
    },
  };
}
export type Store = Awaited<ReturnType<typeof openStore>>;
