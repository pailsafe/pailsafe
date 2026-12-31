// An AI folder: a folder in someone's Pail that they and their AIs both use. An AI
// lists what's there, opens files and saves files. Nothing here deletes: saving
// over a file keeps the old one as an earlier version, for as long as the folder says.
//
// The folder has a key of its own, made in the owner's browser. The connection
// this program is given holds that key and a secret that tells Pail which AI is
// asking. Neither opens anything else in the account, Pail never sees the
// folder's key, and the owner can stop the secret from working at any time.
//
// Nothing here needs Node: Pail's web app makes connections with the same code.

import { openRules, type FolderFacts } from "./about";
import { concat, createDecryptStream, sealJson, sodium, unwrap, utf8, wrap } from "./crypto";
import { BLANK_PNG, encryptFile, fetchPut, fromB64, metaOf, PailApiError, nameOfAi, safeName, safePath, sendFiles, toB64, type ByteSource, type ItemMeta, type SignedRequest, type UploadPlan } from "./upload";

// ── The connection ────────────────────────────────────────────────────────

/** `pailai.<secret>.<folder>.<folder's key>`. Whoever has it can read and add to that one folder. */
export const formatFolderKey = (agentKey: string, libraryId: string, key: Uint8Array) => `pailai.${agentKey.replace(/^pailagent_/, "")}.${libraryId}.${toB64(key)}`;

export function parseFolderKey(text: string) {
  const m = /^pailai\.([A-Za-z0-9_-]{43})\.([0-9A-HJKMNP-TV-Z]{26})\.([A-Za-z0-9_-]{43})$/.exec(text.trim());
  if (!m) throw new Error("That isn't a key for an AI folder (they start with pailai.)");
  return { agentKey: `pailagent_${m[1]!}`, libraryId: m[2]!, key: fromB64(m[3]!) };
}

// ── What's in it ──────────────────────────────────────────────────────────

/** One version of a file in the folder. */
export interface FolderFile {
  id: string;
  /** Where it is in the folder, with forward slashes. */
  path: string;
  bytes: number;
  savedAt: Date;
  /** The AI that saved it, as it calls itself; null if its owner added it, which Pail vouches for. */
  by: string | null;
  /** Its owner moved it to deep archive, where it takes hours to bring back up. */
  archived: boolean;
  contentHash: string | null;
  /** This version says that the file was taken away. What it was is the version before. */
  removed: boolean;
  /** With `removed`: it went on under another path. */
  moved: boolean;
  /** Saved by itself, by a program that keeps a folder on one of its owner's computers the same as here (sync.ts). */
  auto: boolean;
  /** When it was last changed, going by the computer it came from. */
  modifiedAt: Date | null;
  isExecutable: boolean;
  /** Only its owner could read it where it was saved. */
  isPrivate: boolean;
  wrappedFileKey: Uint8Array;
  wrappedPreviewKey: Uint8Array;
  /** The rest of what's known about it, as whoever saved it sealed it, and before it was moved. */
  meta: Uint8Array;
  movedMeta: Uint8Array | null;
}

/** A file to save. `open` is read once, and has to give what `contentHash` was made from. */
export interface FolderSource {
  path: string;
  bytes: number;
  contentHash: string;
  open(): ByteSource;
  /** Which AI or program it is. Left out by its owner in Pail's own app. */
  by?: string;
  modifiedAt: Date;
  isExecutable?: boolean;
  isPrivate?: boolean;
  /** What kind of file it is, if that's known. */
  type?: string;
}
export interface SaveOptions {
  /**
   * The version this was made from, or null if there was no such file. If there's a
   * newer one by the time it's all there, nothing is saved, and it's a `PailApiError`
   * with the code `newer_version`. Left out, it goes on top of whatever is there.
   */
  base?: string | null;
  /** Saved by itself whenever the file changes: of many in a day Pail keeps some. */
  auto?: boolean;
}

const nameIn = (path: string) => path.slice(path.lastIndexOf("/") + 1);
/** What's sent for something with nothing in it. */
const ONE_BYTE = new Uint8Array(1);
const once = (bytes: Uint8Array) => () => new Blob([bytes as BlobPart]).stream() as ReadableStream<Uint8Array>;

/** Keyed, so the same for every version of one path and meaningless without the folder's key. */
export async function seriesIn(key: Uint8Array, path: string) {
  const s = await sodium();
  return s.to_hex(s.crypto_generichash(32, utf8(path), s.crypto_kdf_derive_from_key(32, 1, "pailaisr", key)));
}

interface Listed {
  id: string;
  originalBytes: number;
  wrappedFileKey: string;
  wrappedPreviewKey: string;
  meta: string;
  archivedAt: string;
  tier: "sealed" | "instant";
  byAgent: boolean;
  removed?: boolean;
  moved?: boolean;
  movedMeta?: string;
  auto?: boolean;
}

const sealedMeta = (i: Listed) => ({ meta: fromB64(i.meta), movedMeta: i.movedMeta ? fromB64(i.movedMeta) : null });

/** Files as they came, still encrypted, for whoever opens the same ones again and again. A version never changes. */
export interface Held {
  get(id: string): Uint8Array | undefined;
  set(id: string, sealed: Uint8Array): void;
}
const MOST_HELD_BYTES = 1024 * 1024;

/** What Pail says no to for one of them, while the others could be fine. */
const FOR_ONE = [400, 402, 404, 409, 413];
const MOST_AT_ONCE = 50;
/**
 * Asks for many at once what's asked for one by one. Nothing waits for others to come:
 * what's asked while an answer is on its way goes together after it.
 */
function inBundles<T, R>(ask: (all: T[]) => Promise<R[]>, atOnce = 2) {
  interface Waiting {
    one: T;
    done: (r: R) => void;
    failed: (err: unknown) => void;
  }
  const waiting: Waiting[] = [];
  let running = 0;
  async function answer(these: Waiting[]): Promise<void> {
    try {
      const all = await ask(these.map((w) => w.one));
      these.forEach((w, i) => w.done(all[i]!));
    } catch (err) {
      if (these.length === 1 || !(err instanceof PailApiError) || !FOR_ONE.includes(err.status)) return these.forEach((w) => w.failed(err));
      for (const w of these) await answer([w]);
    }
  }
  function go() {
    while (running < atOnce && waiting.length > 0) {
      running++;
      void answer(waiting.splice(0, MOST_AT_ONCE)).finally(() => {
        running--;
        go();
      });
    }
  }
  return (one: T) =>
    new Promise<R>((done, failed) => {
      waiting.push({ one, done, failed });
      go();
    });
}

/** With a connection's `folderKey`, as a program. Or with the folder and its key, as its owner who is signed in to Pail in this browser. */
export function createFolderClient(options: { baseUrl: string; fetch?: typeof fetch; held?: Held } & ({ folderKey: string } | { libraryId: string; key: Uint8Array })) {
  const { agentKey, libraryId, key } = "folderKey" in options ? parseFolderKey(options.folderKey) : { ...options, agentKey: null };
  const doFetch: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  async function call<T>(path: string, json?: unknown, signal?: AbortSignal): Promise<T> {
    const res = await doFetch(`${options.baseUrl}/api/v1${path}`, {
      signal,
      method: json === undefined ? "GET" : "POST",
      headers: { ...(agentKey ? { authorization: `Bearer ${agentKey}` } : {}), ...(json === undefined ? {} : { "content-type": "application/json" }) },
      body: json === undefined ? undefined : JSON.stringify(json),
    });
    if (res.status === 204) return undefined as T;
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new PailApiError(res.status, String(body.error ?? "error"), String(body.message ?? res.statusText), body);
    return body as T;
  }

  /** What an item's metadata says never changes, so it's opened once. */
  const opened = new Map<string, Pick<FolderFile, "path" | "by" | "contentHash" | "modifiedAt" | "isExecutable" | "isPrivate"> & { isEmpty: boolean }>();
  async function describe(item: Listed) {
    const known = opened.get(item.id);
    if (known) return known;
    const previewKey = await unwrap(fromB64(item.wrappedPreviewKey), key, "preview-key");
    const meta = await metaOf(sealedMeta(item), previewKey);
    const at = new Date(meta.modifiedAt ?? NaN);
    const found = { path: safePath(meta.path) ?? safeName(meta.name), by: nameOfAi(meta.by), contentHash: meta.contentHash ?? null, isEmpty: meta.empty === true, isExecutable: meta.executable === true, isPrivate: meta.private === true, modifiedAt: Number.isNaN(at.getTime()) ? null : at };
    opened.set(item.id, found);
    return found;
  }

  async function asFile(item: Listed): Promise<FolderFile | null> {
    // One that doesn't open (damaged, say) shouldn't hide the rest.
    const about = await describe(item).catch(() => null);
    if (!about) return null;
    const { isEmpty, ...of } = about;
    const removed = item.removed === true;
    return {
      ...of,
      by: item.byAgent === false ? null : (of.by ?? "an AI that gave no name"),
      id: item.id,
      bytes: isEmpty || removed ? 0 : item.originalBytes,
      savedAt: new Date(item.archivedAt),
      archived: item.tier === "sealed",
      removed,
      moved: item.moved === true,
      auto: item.auto === true,
      wrappedFileKey: fromB64(item.wrappedFileKey),
      wrappedPreviewKey: fromB64(item.wrappedPreviewKey),
      ...sealedMeta(item),
    };
  }

  /** Where to get a file. Whoever opens many at once asks for all of them in one go. */
  interface Asking {
    ids: Set<string>;
    links: Promise<Map<string, string>>;
  }
  let asking: Asking | undefined;
  const linksTo = (ids: string[]) => call<{ originals: { itemId: string; url: string }[] }>("/items/originals", { ids }).then((r) => new Map(r.originals.map((o) => [o.itemId, o.url])));
  function askSoon(): Asking {
    const ids = new Set<string>();
    const soon: Asking = {
      ids,
      links: new Promise<void>((go) => setTimeout(go, 5)).then(() => {
        if (asking === soon) asking = undefined;
        return linksTo([...ids]);
      }),
    };
    return soon;
  }
  async function linkTo(id: string) {
    if (!asking || asking.ids.size >= 100) asking = askSoon();
    const { ids, links } = asking;
    ids.add(id);
    // One that can't be had, or a month's allowance that isn't enough for all of them, is no reason not to get the others.
    const found = await links.then(
      (all) => all.get(id),
      (err: unknown) => (ids.size > 1 && err instanceof PailApiError ? undefined : Promise.reject(err)),
    );
    const link = found ?? (await linksTo([id])).get(id);
    if (!link) throw new Error("It's no longer in Pail");
    return link;
  }

  type Place = { itemId: string; original: UploadPlan; preview: SignedRequest; thumb: SignedRequest };
  const reserve = inBundles((items: object[]) => call<{ items: Place[] }>("/uploads/instant", { libraryId, items }).then((r) => r.items));
  const complete = inBundles(async (these: { itemId: string; base?: string | null }[]) => {
    const bases = Object.fromEntries(these.flatMap(({ itemId, base }) => (base === undefined ? [] : [[itemId, base]])));
    await call("/uploads/instant/complete", { itemIds: these.map((t) => t.itemId), ...(Object.keys(bases).length ? { bases } : {}) });
    return these;
  });

  return {
    libraryId,

    /** Every version of every file, newest first, and where one was taken away. Or of the file at this path. `most`: only that many of the newest. */
    async list(only?: string, most = Infinity): Promise<FolderFile[]> {
      const files: FolderFile[] = [];
      const series: Record<string, string> = only === undefined ? {} : { series: await seriesIn(key, only) };
      let cursor: string | null = null;
      do {
        const page: { items: Listed[]; nextCursor: string | null } = await call(`/items?${new URLSearchParams({ libraryId, limit: "1000", thumbs: "exclude", removed: "include", ...series, ...(cursor ? { cursor } : {}) })}`);
        for (const item of page.items) {
          const file = await asFile(item);
          if (file && (only === undefined || file.path === only)) files.push(file);
        }
        cursor = page.nextCursor;
      } while (cursor && files.length < most);
      return files.sort(byAge);
    },

    /** Where a connection is, what it may do, and its owner's rules. Only for a connection: its owner knows. */
    async about(signal?: AbortSignal): Promise<FolderFacts> {
      const { name, rules, rulesAt, ...facts } = await call<Omit<FolderFacts, "name" | "rules"> & { name: string; rules: string | null; rulesAt: string | null }>("/agents/me", undefined, signal);
      const [itsName, text] = await Promise.all([
        // One that doesn't open is no reason to say nothing.
        unwrap(fromB64(name), key, "metadata").then((n) => new TextDecoder().decode(n), () => null),
        // Rules that weren't encrypted with this folder's key, as rules, aren't its owner's.
        rules ? openRules(fromB64(rules), key).catch(() => "") : "",
      ]);
      return { ...facts, name: itsName, rules: text ? { text, at: new Date(rulesAt!) } : null };
    },

    /**
     * What came or went since the number a call before this gave as `next`, waiting up
     * to `wait` seconds for something. Without `since`, only the number: ask for it
     * first, then list everything, and nothing in between is missed. `reset`: list it all again.
     */
    async changes(since?: number, { wait = 0, signal }: { wait?: number; signal?: AbortSignal } = {}) {
      const r = await call<{ next: number; items: Listed[]; gone: string[]; reset?: boolean; busy?: boolean }>(
        `/items/changes?${new URLSearchParams({ libraryId, ...(since === undefined ? {} : { since: String(since) }), ...(wait ? { wait: String(wait) } : {}) })}`,
        undefined,
        signal,
      );
      const files = (await Promise.all(r.items.map(asFile))).filter((f) => f !== null);
      return { next: r.next, files: files.sort(byAge), gone: r.gone, isReset: r.reset === true, isBusy: r.busy === true };
    },

    /** The file's bytes, decrypted as they arrive. The stream fails if anything was altered or cut short. */
    async open(file: Pick<FolderFile, "id" | "wrappedFileKey"> & { bytes?: number }): Promise<ReadableStream<Uint8Array>> {
      if (file.bytes === 0) return once(new Uint8Array())();
      const decrypt = createDecryptStream(await unwrap(file.wrappedFileKey, key, "file-key"));
      const known = options.held?.get(file.id);
      if (known) return once(known)().pipeThrough(decrypt);
      const res = await doFetch(await linkTo(file.id));
      if (!res.ok || !res.body) throw new Error(`The download failed (${res.status})`);
      if (!options.held || (file.bytes ?? Infinity) > MOST_HELD_BYTES) return (res.body as ReadableStream<Uint8Array>).pipeThrough(decrypt);
      const sealed = new Uint8Array(await res.arrayBuffer());
      options.held.set(file.id, sealed);
      return once(sealed)().pipeThrough(decrypt);
    },

    /** Encrypts and saves a file as the newest version of its path. Its id. */
    save: (source: FolderSource, options: SaveOptions = {}) => put(source, options),

    /**
     * Gives files another path, all of them or none. `base`: the version that's at the new
     * path, or null if there never was one. Nothing is sent again, whatever its size.
     * `keepDays`: how long they take up room at both places.
     */
    async move(these: readonly { file: Pick<FolderFile, "id" | "path" | "wrappedPreviewKey" | "meta" | "movedMeta">; to: string; base: string | null }[], { by }: { by?: string } = {}) {
      const moves = await Promise.all(
        these.map(async ({ file, to, base }) => {
          const previewKey = await unwrap(file.wrappedPreviewKey, key, "preview-key");
          const { by: _, ...was } = await metaOf(file, previewKey);
          const sealed = async (meta: Partial<ItemMeta>) => toB64(await sealJson({ ...meta, ...(by ? { by } : {}) }, previewKey));
          return {
            id: file.id,
            series: await seriesIn(key, file.path),
            gone: await sealed({ name: nameIn(file.path), path: file.path, type: was.type, kind: was.kind, modifiedAt: new Date().toISOString() }),
            to: await seriesIn(key, to),
            base,
            meta: await sealed({ ...was, name: nameIn(to), path: to }),
          };
        }),
      );
      return call<{ keepDays: number }>("/uploads/instant/move", { libraryId, moves });
    },

    /** Says that a file was taken away. What it was stays, as the version before, and saving it again brings it back. */
    remove: (path: string, { by, ...options }: SaveOptions & { by?: string } = {}) => put({ path, by, bytes: 0, contentHash: "", open: once(ONE_BYTE), modifiedAt: new Date() }, options, true),
  };

  async function put(source: FolderSource, { base, auto }: SaveOptions, removed = false) {
    const name = nameIn(source.path);
    const isEmpty = source.bytes === 0;
    const file = { originalBytes: isEmpty ? 1 : source.bytes, preview: BLANK_PNG, thumb: BLANK_PNG, open: isEmpty ? once(ONE_BYTE) : source.open, ...(isEmpty ? {} : { contentHash: source.contentHash }) };
    const meta: ItemMeta = {
      name,
      path: source.path,
      type: source.type || "application/octet-stream",
      kind: "other",
      modifiedAt: source.modifiedAt.toISOString(),
      ...(source.by ? { by: source.by } : {}),
      ...(source.isExecutable ? { executable: true as const } : {}),
      ...(source.isPrivate ? { private: true as const } : {}),
      ...(removed ? {} : { contentHash: source.contentHash, ...(isEmpty ? { empty: true as const } : {}) }),
    };
    const e = await encryptFile(file, meta);
    const s = await sodium();
    const { itemId, ...slot } = await reserve({
      ...e.sizes,
      offset: 0,
      // Pail refuses the same file twice in a library. Here every save is a version of its own, back to earlier content included.
      fingerprint: s.to_hex(s.crypto_generichash(32, concat([s.randombytes_buf(32), utf8(source.contentHash)]), null)),
      wrappedFileKey: toB64(await wrap(e.fileKey, key, "file-key")),
      wrappedPreviewKey: toB64(await wrap(e.previewKey, key, "preview-key")),
      meta: toB64(e.meta),
      series: await seriesIn(key, source.path),
      ...(base === undefined ? {} : { base }),
      ...(auto ? { auto } : {}),
      ...(removed ? { removed } : {}),
    });
    await sendFiles(
      [{ id: itemId, ...slot }],
      [{ ...e, file: { ...file, meta }, upload: e.sizes }],
      fetchPut(doFetch),
      {
        parts: (id, parts) => call(`/uploads/instant/${id}/parts`, { parts }),
        complete: () => complete({ itemId, base }),
        cancel: (itemIds) => call("/uploads/instant/cancel", { itemIds }),
      },
    ).catch(async (err: unknown) => {
      // All of it had arrived, and somebody else was first.
      if (err instanceof PailApiError && err.code === "newer_version") await call("/uploads/instant/cancel", { itemIds: [itemId] }).catch(() => {});
      throw err;
    });
    return itemId;
  }
}

export type FolderClient = ReturnType<typeof createFolderClient>;

const byAge = (a: FolderFile, b: FolderFile) => b.savedAt.getTime() - a.savedAt.getTime() || (a.id < b.id ? 1 : -1);

/** The newest version of each file that's there, given all of them from new to old. */
export function newest(files: readonly FolderFile[]) {
  const seen = new Set<string>();
  return files.filter((f) => !seen.has(f.path) && seen.add(f.path) && !f.removed);
}
