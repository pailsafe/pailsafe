// Encrypting files and sending them with an upload token. The token carries the
// owner's public key, so there's no need to trust the server for it: each file's
// keys are sealed to that key, and only the owner's own devices can open them.
// These are all the calls the token is good for. None of them lists, reads,
// changes or deletes anything that has arrived. (An AI folder has its own key and
// its own calls: ai-folder.ts.)
//
// Nothing here needs Node: Pail's web app sends files with the same code.

import { createContentHasher, createEncryptStream, encryptBytes, encryptedSize, generateKey, openJson, sealJson, sealKeyTo } from "./crypto";

export interface SignedRequest {
  url: string;
  headers: Record<string, string>;
}

/** One signed PUT, or numbered parts whose URLs are fetched as the upload goes. */
export type UploadPlan = { kind: "single"; request: SignedRequest } | { kind: "multipart"; partSize: number; parts: number };

export class PailApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly body: Record<string, unknown>,
  ) {
    super(message);
    this.name = "PailApiError";
  }
}

export const toB64 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export const fromB64 = (s: string) => {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

// ── Files ─────────────────────────────────────────────────────────────────

/** What an item's encrypted metadata holds. Only the user's devices can read it. */
export interface ItemMeta {
  name: string;
  type: string;
  kind: "photo" | "video" | "other";
  takenAt?: string;
  modifiedAt?: string;
  width?: number;
  height?: number;
  durationSeconds?: number;
  /** BLAKE2b-256 of the original, so it can be fingerprinted for any library it moves into. */
  contentHash?: string;
  /** For files saved from a folder: where in it, with forward slashes. Files added in the app have none. */
  path?: string;
  /** Added through a collect link: the name the guest gave, if they gave one. */
  from?: string;
  /** Left by a guest as a message, for the guest book, rather than as a photo of the day. */
  message?: "text" | "voice" | "video";
  /** What a written message says. The file holds the same words. */
  text?: string;
  /** Which of the owner's ideas for photos this one answers. */
  idea?: string;
  /** Saved in an AI folder: which program did it, as it calls itself. */
  by?: string;
  /** It can be run as a program, on computers where a file has to say so. */
  executable?: true;
  /** Only its owner could read it, on a computer where a file has to say so. */
  private?: true;
  /** There's nothing in the file. Pail keeps at least one byte, which isn't part of it. */
  empty?: true;
}

/**
 * An item's details. Of one that was moved, whoever moved it only says what it's called
 * now, where it is and who they are. What's in it is what it was before, whatever they
 * wrote, and so is the rest if they wrote nonsense.
 */
export async function metaOf({ meta, movedMeta }: { meta: Uint8Array; movedMeta?: Uint8Array | null }, previewKey: Uint8Array): Promise<ItemMeta> {
  const was = movedMeta ? await openJson<ItemMeta>(movedMeta, previewKey).catch(() => null) : null;
  if (!was) return openJson<ItemMeta>(meta, previewKey);
  const now = await openJson<ItemMeta | null>(meta, previewKey).catch(() => null);
  if (typeof now?.path !== "string") return was;
  const { by: _, ...same } = was;
  return { ...same, name: now.name, path: now.path, ...(now.by === undefined ? {} : { by: now.by }) };
}

/**
 * A file name that is only ever a name: no directories, no control characters,
 * nothing a file system treats specially. Metadata is written by whoever added
 * an item, so in a shared library it's another person's input.
 */
export function safeName(name: unknown): string {
  const base = String(name ?? "")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .split(/[\\/]/)
    .pop()!
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 200);
  return base && base !== "." && base !== ".." ? base : "untitled";
}

/**
 * What an AI calls itself. Null if it doesn't say, or says that it's the person:
 * Pail knows which of the two saved something, but not what the name should be.
 */
export function nameOfAi(by: unknown): string | null {
  if (typeof by !== "string") return null;
  const name = safeName(by).slice(0, 80);
  return name === "untitled" || /^(you|me|yourself|the owner|pail|pailsafe)$/i.test(name.normalize("NFKC").replace(/[^\p{L}\p{N} ]/gu, "").trim()) ? null : name;
}

/** A relative path that can't escape the folder it's restored into. */
export function safePath(path: unknown): string | undefined {
  if (typeof path !== "string") return undefined;
  const parts = path
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .split(/[\\/]/)
    .map((p) => p.trim())
    .filter((p) => p && p !== "." && p !== "..");
  return parts.length ? parts.map((p) => p.slice(0, 200)).join("/").slice(0, 1024) : undefined;
}

/** A 1×1 transparent PNG: files that aren't photos still need a preview, and this is the smallest one. */
export const BLANK_PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="),
  (c) => c.charCodeAt(0),
);

export type ByteSource = AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>;

export interface SourceFile {
  originalBytes: number;
  open(): ByteSource;
  preview: Uint8Array;
  thumb: Uint8Array;
  meta: ItemMeta;
  /** The file's fingerprint in the library it's going into (`existingIn` works it out). */
  fingerprint: string;
  contentHash?: string;
  /** In an AI folder: which file this is a version of (`seriesIn`). */
  series?: string;
}

export const iterate = (source: ByteSource): AsyncIterable<Uint8Array> =>
  Symbol.asyncIterator in source ? source : (source as unknown as AsyncIterable<Uint8Array>);

/** The file isn't what it was when it was first read. What was sent of it is no use. */
export class FileChangedError extends Error {
  override name = "FileChangedError";
}

/**
 * Streams a prepared file's original through encryption into `write`. Throws
 * if it isn't the file that was hashed: one that's written to on the way would
 * otherwise be kept as a mix of two moments, which for a database is a broken one.
 */
export async function encryptOriginal(
  item: { file: Pick<SourceFile, "originalBytes" | "open" | "meta" | "contentHash">; fileKey: Uint8Array; upload: { length: number } },
  write: (chunk: Uint8Array) => Promise<void>,
) {
  let plainBytes = 0;
  let length = 0;
  const hasher = await createContentHasher();
  const source = iterate(item.file.open());
  const counted = new ReadableStream<Uint8Array>({
    async start(controller) {
      for await (const chunk of source) {
        plainBytes += chunk.length;
        hasher.update(chunk);
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
  for await (const chunk of counted.pipeThrough(createEncryptStream(item.fileKey)) as unknown as AsyncIterable<Uint8Array>) {
    length += chunk.length;
    await write(chunk);
  }
  if (plainBytes !== item.file.originalBytes || length !== item.upload.length) {
    throw new FileChangedError(`${item.file.meta.name} changed while it was being uploaded (expected ${item.file.originalBytes} bytes, read ${plainBytes})`);
  }
  if (item.file.contentHash && hasher.digest() !== item.file.contentHash) throw new FileChangedError(`${item.file.meta.name} changed while it was being uploaded`);
}

/** Sends one object to a signed URL, reporting bytes sent so far. */
export type PutFn = (request: SignedRequest, body: Uint8Array | Blob, size: number, onProgress?: (loaded: number) => void) => Promise<void>;

export const fetchPut =
  (doFetch: typeof fetch): PutFn =>
  async (request, body, size, onProgress) => {
    const res = await doFetch(request.url, { method: "PUT", headers: { ...request.headers }, body: body as BodyInit });
    if (!res.ok) throw new Error(`Upload failed (${res.status}) for ${size} bytes`);
    onProgress?.(size);
  };

const RETRIES = 4;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function withRetries(work: () => Promise<void>) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (err) {
      if (attempt >= RETRIES) throw err;
      await pause(1000 * 2 ** (attempt - 1));
    }
  }
}

export interface ObjectWriter {
  write(chunk: Uint8Array): Promise<void>;
  /** Sends whatever is left. The object then holds exactly `size` bytes. */
  close(): Promise<void>;
}

/**
 * Writes one object as it is encrypted. A small object is held until close and
 * sent in one PUT; a large one goes in parts, so at most one part is ever in
 * memory, and a failed part is retried without starting over.
 */
export function objectWriter(options: {
  plan: UploadPlan;
  size: number;
  put: PutFn;
  signParts: (partNumbers: number[]) => Promise<SignedRequest[]>;
  onSent?: (bytes: number) => void;
}): ObjectWriter {
  const { plan, size, put, onSent = () => {} } = options;
  let written = 0;

  if (plan.kind === "single") {
    const chunks: Uint8Array[] = [];
    return {
      async write(chunk) {
        chunks.push(chunk);
        written += chunk.length;
      },
      async close() {
        if (written !== size) throw new Error(`Upload is ${written} bytes, expected ${size}`);
        const body = new Blob(chunks as BlobPart[]);
        await withRetries(() => put(plan.request, body, size, onSent));
      },
    };
  }

  const { partSize, parts } = plan;
  const lengthOf = (n: number) => (n < parts ? partSize : size - partSize * (parts - 1));
  const signed = new Map<number, SignedRequest>();
  let buffer = new Uint8Array(lengthOf(1));
  let filled = 0;
  let part = 1;
  let sentBefore = 0;

  async function flush() {
    const n = part;
    if (!signed.has(n)) {
      const batch = Array.from({ length: Math.min(8, parts - n + 1) }, (_, i) => n + i);
      (await options.signParts(batch)).forEach((request, i) => signed.set(batch[i]!, request));
    }
    const body = buffer.subarray(0, filled);
    await withRetries(async () => {
      try {
        await put(signed.get(n)!, body, body.length, (loaded) => onSent(sentBefore + loaded));
      } catch (err) {
        // The signature may have expired while waiting to retry.
        signed.clear();
        (await options.signParts([n])).forEach((request) => signed.set(n, request));
        throw err;
      }
    });
    signed.delete(n);
    sentBefore += body.length;
    part++;
    filled = 0;
    if (part <= parts && lengthOf(part) !== buffer.length) buffer = new Uint8Array(lengthOf(part));
  }

  return {
    async write(chunk) {
      written += chunk.length;
      if (written > size) throw new Error(`Upload is over ${size} bytes`);
      let offset = 0;
      while (offset < chunk.length) {
        const take = Math.min(buffer.length - filled, chunk.length - offset);
        buffer.set(chunk.subarray(offset, offset + take), filled);
        filled += take;
        offset += take;
        if (filled === buffer.length) await flush();
      }
    },
    async close() {
      if (written !== size || part !== parts + 1) throw new Error(`Upload is ${written} bytes, expected ${size}`);
    },
  };
}

// ── The token, and what it can do ─────────────────────────────────────────

const text = new TextEncoder();

/** `pailup.<secret>.<public key>`: the secret authenticates, the public key is what uploads are sealed to. */
export const formatUploadToken = (secret: string, publicKey: Uint8Array) => `pailup.${secret}.${toB64(publicKey)}`;

export function parseUploadToken(token: string) {
  const m = /^pailup\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/.exec(token.trim());
  if (!m) throw new Error("That isn't a Pail upload token (they start with pailup.)");
  return { secret: m[1]!, publicKey: fromB64(m[2]!) };
}

export interface DepositSlot {
  depositId: string;
  original: UploadPlan;
  preview: SignedRequest;
  thumb: SignedRequest;
}

/** Calls the upload API with a token, or a collect link's secret, instead of a session. */
export function createDepositClient(options: { baseUrl: string; fetch?: typeof fetch } & ({ token: string } | { secret: string; publicKey: Uint8Array })) {
  const { secret, publicKey } = "token" in options ? parseUploadToken(options.token) : options;
  const doFetch: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  async function call<T>(path: string, json?: unknown): Promise<T> {
    const res = await doFetch(`${options.baseUrl}/api/deposit${path}`, {
      method: json === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${secret}`, ...(json === undefined ? {} : { "content-type": "application/json" }) },
      body: json === undefined ? undefined : JSON.stringify(json),
    });
    if (res.status === 204) return undefined as T;
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new PailApiError(res.status, String(body.error ?? "error"), String(body.message ?? res.statusText), body);
    return body as T;
  }
  return {
    secret,
    publicKey,
    fetch: doFetch,
    status: () => call<{ maxBytes: number; keepDays: number; waitingBytes: number }>(""),
    /** The same for a collect link: what its page shows, still encrypted with the link's key. */
    page: async () => {
      const p = await call<{ page: string; cover?: string | null; expiresAt: string | null; ended: boolean; taking: boolean }>("");
      return { ...p, page: fromB64(p.page), cover: p.cover ? fromB64(p.cover) : null };
    },
    create: (items: DepositUpload[]) =>
      call<{ items: DepositSlot[]; expiresAt: string }>("/uploads", {
        items: items.map((i) => ({ ...i, sealedFileKey: toB64(i.sealedFileKey), sealedPreviewKey: toB64(i.sealedPreviewKey), meta: toB64(i.meta) })),
      }),
    parts: (depositId: string, parts: number[]) => call<{ parts: SignedRequest[] }>(`/uploads/${depositId}/parts`, { parts }),
    complete: (ids: string[]) => call<{ deposits: number; originalBytes: number }>("/uploads/complete", { ids }),
    cancel: (ids: string[]) => call<void>("/uploads/cancel", { ids }),
  };
}

export type DepositClient = ReturnType<typeof createDepositClient>;

export interface DepositUpload {
  length: number;
  originalBytes: number;
  previewBytes: number;
  thumbBytes: number;
  sealedFileKey: Uint8Array;
  sealedPreviewKey: Uint8Array;
  meta: Uint8Array;
  /** Left out by guests. */
  series?: string;
}

export interface DepositOptions {
  /** Adding through a collect link: no versions, and no content hash, which the owner's device wouldn't trust. */
  guest?: boolean;
  /** Encrypted bytes of originals sent so far in this call. */
  onSent?: (bytes: number) => void;
}

/** The same for every version of one path, and meaningless without the token's secret. */
export async function seriesOf(secret: string, path: string) {
  const digest = await crypto.subtle.digest("SHA-256", text.encode(`pail-series:${secret}:${path}`));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A file's fresh keys, its previews and metadata encrypted with them, and the sizes to reserve for it. */
export async function encryptFile(file: Pick<SourceFile, "originalBytes" | "preview" | "thumb">, meta: ItemMeta) {
  const fileKey = await generateKey();
  const previewKey = await generateKey();
  const encryptedPreview = await encryptBytes(file.preview, previewKey);
  const encryptedThumb = await encryptBytes(file.thumb, previewKey);
  const sizes = { length: encryptedSize(file.originalBytes), originalBytes: file.originalBytes, previewBytes: encryptedPreview.length, thumbBytes: encryptedThumb.length };
  return { fileKey, previewKey, encryptedPreview, encryptedThumb, sizes, meta: await sealJson(meta, previewKey) };
}

interface Reserved {
  id: string;
  original: UploadPlan;
  preview: SignedRequest;
  thumb: SignedRequest;
}
type Prepared = Parameters<typeof encryptOriginal>[0] & { encryptedPreview: Uint8Array; encryptedThumb: Uint8Array };

const SMALL = 1024 * 1024;
/** At the same time, and none is still on its way when it's over, also when one of them failed. */
async function all(these: (() => Promise<void>)[]) {
  const failed = (await Promise.allSettled(these.map((f) => f()))).find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
}

/**
 * Sends files into the places reserved for them, each as its own object. If one
 * fails, those that had arrived whole are still kept, and the rest are cancelled.
 */
export async function sendFiles<T>(
  slots: readonly Reserved[],
  prepared: readonly Prepared[],
  put: PutFn,
  calls: { parts: (id: string, parts: number[]) => Promise<{ parts: SignedRequest[] }>; complete: (ids: string[]) => Promise<T>; cancel: (ids: string[]) => Promise<unknown> },
  onSent: (bytes: number) => void = () => {},
): Promise<T> {
  const finished: string[] = [];
  let sentBefore = 0;
  try {
    for (const [i, slot] of slots.entries()) {
      const p = prepared[i]!;
      const writer = objectWriter({
        plan: slot.original,
        size: p.upload.length,
        put,
        signParts: (n) => calls.parts(slot.id, n).then((r) => r.parts),
        onSent: (bytes) => onSent(sentBefore + bytes),
      });
      const original = async () => {
        await encryptOriginal(p, (chunk) => writer.write(chunk));
        await writer.close();
      };
      const pictures = [() => withRetries(() => put(slot.preview, p.encryptedPreview, p.encryptedPreview.length)), () => withRetries(() => put(slot.thumb, p.encryptedThumb, p.encryptedThumb.length))];
      // With a small file they go along. A big one could fail on the way, and they'd have gone for nothing.
      if (p.upload.length > SMALL) await original();
      await all([...(p.upload.length > SMALL ? [] : [original]), ...pictures]);
      sentBefore += p.upload.length;
      finished.push(slot.id);
    }
    return await calls.complete(finished);
  } catch (err) {
    const unfinished = slots.map((s) => s.id).filter((id) => !finished.includes(id));
    if (finished.length > 0) await calls.complete(finished).catch(() => {});
    if (unfinished.length > 0) await calls.cancel(unfinished).catch(() => {});
    throw err;
  }
}

/** A file to send. It gets its fingerprint when one of the owner's devices takes it in. */
export type DepositSource = Omit<SourceFile, "fingerprint">;

/**
 * Encrypts and uploads files with a token, instant tier. Each needs
 * `contentHash` (so a device can fingerprint it later) and `meta.path` (its
 * series), unless a guest is sending them. Nothing here can be read back with the token.
 */
export async function depositFiles(dep: DepositClient, put: PutFn, files: readonly DepositSource[], { guest = false, onSent = () => {} }: DepositOptions = {}) {
  const prepared = await Promise.all(
    files.map(async (file) => {
      if (!guest && !file.contentHash) throw new Error(`${file.meta.name}: a content hash is needed`);
      const e = await encryptFile(file, guest ? file.meta : { ...file.meta, contentHash: file.contentHash });
      const upload: DepositUpload = {
        ...e.sizes,
        sealedFileKey: await sealKeyTo(e.fileKey, dep.publicKey, "deposit-file-key"),
        sealedPreviewKey: await sealKeyTo(e.previewKey, dep.publicKey, "deposit-preview-key"),
        meta: e.meta,
        ...(guest ? {} : { series: await seriesOf(dep.secret, file.meta.path ?? file.meta.name) }),
      };
      return { ...e, file, upload };
    }),
  );
  const { items } = await dep.create(prepared.map((p) => p.upload));
  return sendFiles(items.map(({ depositId, ...slot }) => ({ id: depositId, ...slot })), prepared, put, dep, onSent);
}
