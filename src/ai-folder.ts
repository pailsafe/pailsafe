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

import { concat, createDecryptStream, openJson, sodium, unwrap, utf8, wrap } from "./crypto";
import { BLANK_PNG, encryptFile, fetchPut, fromB64, PailApiError, safeName, safePath, sendFiles, toB64, type ByteSource, type ItemMeta, type SignedRequest, type UploadPlan } from "./upload";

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
  wrappedFileKey: Uint8Array;
}

/** A file to save. `open` is read once, and has to give what `contentHash` was made from. */
export interface FolderSource {
  path: string;
  bytes: number;
  contentHash: string;
  open(): ByteSource;
  by: string;
  modifiedAt: Date;
}

/** Keyed, so the same for every version of one path and meaningless without the folder's key. */
async function seriesIn(key: Uint8Array, path: string) {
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
}

export function createFolderClient(options: { baseUrl: string; folderKey: string; fetch?: typeof fetch }) {
  const { agentKey, libraryId, key } = parseFolderKey(options.folderKey);
  const doFetch: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  async function call<T>(path: string, json?: unknown): Promise<T> {
    const res = await doFetch(`${options.baseUrl}/api/v1${path}`, {
      method: json === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${agentKey}`, ...(json === undefined ? {} : { "content-type": "application/json" }) },
      body: json === undefined ? undefined : JSON.stringify(json),
    });
    if (res.status === 204) return undefined as T;
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new PailApiError(res.status, String(body.error ?? "error"), String(body.message ?? res.statusText), body);
    return body as T;
  }

  /** What an item's metadata says never changes, so it's opened once. */
  const opened = new Map<string, Pick<FolderFile, "path" | "by" | "contentHash">>();
  async function describe(item: Listed) {
    const known = opened.get(item.id);
    if (known) return known;
    const previewKey = await unwrap(fromB64(item.wrappedPreviewKey), key, "preview-key");
    const meta = await openJson<ItemMeta>(fromB64(item.meta), previewKey);
    const found = { path: safePath(meta.path) ?? safeName(meta.name), by: meta.by === undefined ? null : safeName(meta.by), contentHash: meta.contentHash ?? null };
    opened.set(item.id, found);
    return found;
  }

  return {
    libraryId,

    /** Every version of every file, newest first. Or of the file at this path, of those an AI saved there. */
    async list(only?: string): Promise<FolderFile[]> {
      const files: FolderFile[] = [];
      const series: Record<string, string> = only === undefined ? {} : { series: await seriesIn(key, only) };
      let cursor: string | null = null;
      do {
        const page: { items: Listed[]; nextCursor: string | null } = await call(`/items?${new URLSearchParams({ libraryId, limit: "1000", thumbs: "exclude", ...series, ...(cursor ? { cursor } : {}) })}`);
        for (const item of page.items) {
          // One that doesn't open (damaged, say) shouldn't hide the rest.
          const about = await describe(item).catch(() => null);
          if (about && (only === undefined || about.path === only)) files.push({ ...about, by: item.byAgent === false ? null : (about.by ?? "an AI that gave no name"), id: item.id, bytes: item.originalBytes, savedAt: new Date(item.archivedAt), archived: item.tier === "sealed", wrappedFileKey: fromB64(item.wrappedFileKey) });
        }
        cursor = page.nextCursor;
      } while (cursor);
      return files.sort((a, b) => b.savedAt.getTime() - a.savedAt.getTime() || (a.id < b.id ? 1 : -1));
    },

    /** The file's bytes, decrypted as they arrive. The stream fails if anything was altered or cut short. */
    async open(file: Pick<FolderFile, "id" | "wrappedFileKey">): Promise<ReadableStream<Uint8Array>> {
      const { originals } = await call<{ originals: { url: string }[] }>("/items/originals", { ids: [file.id] });
      const res = await doFetch(originals[0]!.url);
      if (!res.ok || !res.body) throw new Error(`The download failed (${res.status})`);
      return (res.body as ReadableStream<Uint8Array>).pipeThrough(createDecryptStream(await unwrap(file.wrappedFileKey, key, "file-key")));
    },

    /** Encrypts and saves a file as the newest version of its path. */
    async save(source: FolderSource) {
      const name = source.path.split("/").pop()!;
      const file = { originalBytes: source.bytes, preview: BLANK_PNG, thumb: BLANK_PNG, open: source.open, contentHash: source.contentHash };
      const meta: ItemMeta = { name, path: source.path, type: "application/octet-stream", kind: "other", modifiedAt: source.modifiedAt.toISOString(), by: source.by, contentHash: source.contentHash };
      const e = await encryptFile(file, meta);
      const s = await sodium();
      const { items } = await call<{ items: { itemId: string; original: UploadPlan; preview: SignedRequest; thumb: SignedRequest }[] }>("/uploads/instant", {
        libraryId,
        items: [
          {
            ...e.sizes,
            offset: 0,
            // Pail refuses the same file twice in a library. Here every save is a version of its own, back to earlier content included.
            fingerprint: s.to_hex(s.crypto_generichash(32, concat([s.randombytes_buf(32), utf8(source.contentHash)]), null)),
            wrappedFileKey: toB64(await wrap(e.fileKey, key, "file-key")),
            wrappedPreviewKey: toB64(await wrap(e.previewKey, key, "preview-key")),
            meta: toB64(e.meta),
            series: await seriesIn(key, source.path),
          },
        ],
      });
      await sendFiles(
        items.map(({ itemId, ...slot }) => ({ id: itemId, ...slot })),
        [{ ...e, file: { ...file, meta }, upload: e.sizes }],
        fetchPut(doFetch),
        {
          parts: (id, parts) => call(`/uploads/instant/${id}/parts`, { parts }),
          complete: (itemIds) => call("/uploads/instant/complete", { itemIds }),
          cancel: (itemIds) => call("/uploads/instant/cancel", { itemIds }),
        },
      );
      return items[0]!.itemId;
    },
  };
}

export type FolderClient = ReturnType<typeof createFolderClient>;

/** The newest version of each file. */
export function newest(files: readonly FolderFile[]) {
  const seen = new Set<string>();
  return files.filter((f) => !seen.has(f.path) && seen.add(f.path));
}
