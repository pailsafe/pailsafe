// Encrypting files and sending them with an upload token. The token carries the
// owner's public key, so there's no need to trust the server for it: each file's
// keys are sealed to that key, and only the owner's own devices can open them.
// These are all the calls the token is good for. None of them lists, reads,
// changes or deletes anything that has arrived.
//
// Nothing here needs Node: Pail's web app sends files with the same code.

import { createContentHasher, createEncryptStream, encryptBytes, encryptedSize, generateKey, sealJson, sealKeyTo } from "./crypto";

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
      const p = await call<{ page: string; expiresAt: string | null; ended: boolean; taking: boolean }>("");
      return { ...p, page: fromB64(p.page) };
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
      const fileKey = await generateKey();
      const previewKey = await generateKey();
      const encryptedPreview = await encryptBytes(file.preview, previewKey);
      const encryptedThumb = await encryptBytes(file.thumb, previewKey);
      const upload: DepositUpload = {
        length: encryptedSize(file.originalBytes),
        originalBytes: file.originalBytes,
        previewBytes: encryptedPreview.length,
        thumbBytes: encryptedThumb.length,
        sealedFileKey: await sealKeyTo(fileKey, dep.publicKey, "deposit-file-key"),
        sealedPreviewKey: await sealKeyTo(previewKey, dep.publicKey, "deposit-preview-key"),
        meta: await sealJson(guest ? file.meta : { ...file.meta, contentHash: file.contentHash }, previewKey),
        ...(guest ? {} : { series: await seriesOf(dep.secret, file.meta.path ?? file.meta.name) }),
      };
      return { file, fileKey, upload, encryptedPreview, encryptedThumb };
    }),
  );
  const { items: slots } = await dep.create(prepared.map((p) => p.upload));
  const finished: string[] = [];
  let sentBefore = 0;
  try {
    for (const [i, slot] of slots.entries()) {
      const p = prepared[i]!;
      const writer = objectWriter({
        plan: slot.original,
        size: p.upload.length,
        put,
        signParts: (n) => dep.parts(slot.depositId, n).then((r) => r.parts),
        onSent: (bytes) => onSent(sentBefore + bytes),
      });
      await encryptOriginal(p, (chunk) => writer.write(chunk));
      await writer.close();
      await withRetries(() => put(slot.preview, p.encryptedPreview, p.encryptedPreview.length));
      await withRetries(() => put(slot.thumb, p.encryptedThumb, p.encryptedThumb.length));
      sentBefore += p.upload.length;
      finished.push(slot.depositId);
    }
    return await dep.complete(finished);
  } catch (err) {
    const unfinished = slots.map((s) => s.depositId).filter((id) => !finished.includes(id));
    if (finished.length > 0) await dep.complete(finished).catch(() => {});
    if (unfinished.length > 0) await dep.cancel(unfinished).catch(() => {});
    throw err;
  }
}
