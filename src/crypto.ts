// How a file is encrypted before it leaves the computer, with libsodium.
//
// Every file gets its own random 32-byte keys: one for the original, one for its
// name and other metadata. Both are sealed (X25519 + XSalsa20-Poly1305) to the
// owner's public key, which is part of the upload token. This program never has
// the secret half, so it can't open what it has sent.
//
// An AI folder is different: it's there to be read. It has a key of its own,
// which the owner's browser gives this program, and the same file keys are wrapped
// with that. It opens nothing outside the folder.
//
// An encrypted file is: version (1 byte) ‖ stream header (24) ‖ chunks, with
// XChaCha20-Poly1305 (libsodium's secretstream). Each chunk is up to 1 MiB of the
// file plus a 17-byte tag. The last chunk is marked final, so a file that was cut
// short or added to fails to decrypt.

import sodiumModule from "libsodium-wrappers-sumo";

export type Sodium = typeof sodiumModule;

let ready: Promise<Sodium> | undefined;

/** libsodium loads WebAssembly asynchronously; everything here awaits this first. */
export function sodium(): Promise<Sodium> {
  ready ??= sodiumModule.ready.then(() => sodiumModule);
  return ready;
}

export const utf8 = (s: string) => new TextEncoder().encode(s);

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** FIFO of byte chunks that avoids re-copying the whole buffer on every write. */
export class ByteQueue {
  private chunks: Uint8Array[] = [];
  length = 0;

  push(chunk: Uint8Array) {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.length += chunk.length;
  }

  take(n: number): Uint8Array {
    if (n > this.length) throw new Error("ByteQueue underflow");
    const out = new Uint8Array(n);
    let filled = 0;
    while (filled < n) {
      const head = this.chunks[0]!;
      const need = n - filled;
      if (head.length <= need) {
        out.set(head, filled);
        filled += head.length;
        this.chunks.shift();
      } else {
        out.set(head.subarray(0, need), filled);
        this.chunks[0] = head.subarray(need);
        filled += need;
      }
    }
    this.length -= n;
    return out;
  }
}

// ── Keys ──────────────────────────────────────────────────────────────────

export const KEY_BYTES = 32;
export const WRAP_VERSION = 1;

export async function generateKey(): Promise<Uint8Array> {
  const s = await sodium();
  return s.randombytes_buf(KEY_BYTES);
}

/** version (1) ‖ nonce (24) ‖ XChaCha20-Poly1305 ciphertext, with the context bound as associated data. */
export async function wrap(plaintext: Uint8Array, key: Uint8Array, context: string): Promise<Uint8Array> {
  const s = await sodium();
  const nonce = s.randombytes_buf(s.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const ciphertext = s.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, utf8(`pail:${context}`), null, nonce, key);
  return concat([Uint8Array.of(WRAP_VERSION), nonce, ciphertext]);
}

export class DecryptionError extends Error {
  override name = "DecryptionError";
}

export async function unwrap(blob: Uint8Array, key: Uint8Array, context: string): Promise<Uint8Array> {
  const s = await sodium();
  const nonceBytes = s.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
  if (blob[0] !== WRAP_VERSION || blob.length < 1 + nonceBytes + s.crypto_aead_xchacha20poly1305_ietf_ABYTES) {
    throw new DecryptionError("Unsupported or damaged key blob");
  }
  try {
    return s.crypto_aead_xchacha20poly1305_ietf_decrypt(null, blob.subarray(1 + nonceBytes), utf8(`pail:${context}`), blob.subarray(1, 1 + nonceBytes), key);
  } catch {
    throw new DecryptionError("Wrong key, or the data has been altered");
  }
}

export async function openJson<T>(blob: Uint8Array, key: Uint8Array): Promise<T> {
  return JSON.parse(new TextDecoder().decode(await unwrap(blob, key, "metadata"))) as T;
}

export async function sealJson(value: unknown, key: Uint8Array): Promise<Uint8Array> {
  return wrap(utf8(JSON.stringify(value)), key, "metadata");
}

/** X25519 key pair. The public half is stored as is; the secret half only wrapped by the library key. */
export async function generateKeyPair() {
  const s = await sodium();
  const pair = s.crypto_box_keypair();
  return { publicKey: pair.publicKey, secretKey: pair.privateKey };
}

/** Encrypts to someone's public key. Only their secret key opens it. */
export async function sealToPublicKey(message: Uint8Array, publicKey: Uint8Array): Promise<Uint8Array> {
  const s = await sodium();
  return s.crypto_box_seal(message, publicKey);
}

export async function openSealed(sealed: Uint8Array, publicKey: Uint8Array, secretKey: Uint8Array): Promise<Uint8Array> {
  const s = await sodium();
  try {
    return s.crypto_box_seal_open(sealed, publicKey, secretKey);
  } catch {
    throw new DecryptionError("This key wasn't sealed for you, or has been altered");
  }
}

/** Purposes a key sealed to a public key can be opened for. Invitations seal bare keys, so no sealed key opens as the other. */
export type SealContext = "deposit-file-key" | "deposit-preview-key";

/** Seals a key to someone's public key, labelled so it can only be opened for the same purpose. */
export async function sealKeyTo(key: Uint8Array, publicKey: Uint8Array, context: SealContext): Promise<Uint8Array> {
  return sealToPublicKey(concat([utf8(`pail:${context}:`), key]), publicKey);
}

/** Unkeyed BLAKE2b-256 of a file's contents. Kept only inside encrypted metadata. */
export async function createContentHasher() {
  const s = await sodium();
  const state = s.crypto_generichash_init(null, 32);
  return {
    update: (chunk: Uint8Array) => s.crypto_generichash_update(state, chunk),
    digest: () => s.to_hex(s.crypto_generichash_final(state, 32)),
  };
}

/** The same for something that's all here already. */
export async function contentHashOf(bytes: Uint8Array) {
  const hasher = await createContentHasher();
  hasher.update(bytes);
  return hasher.digest();
}

// ── Files ─────────────────────────────────────────────────────────────────

export const CHUNK_BYTES = 1024 * 1024;
export const ENTRY_VERSION = 1;
export const HEADER_BYTES = 24;
export const TAG_BYTES = 17;

/** Exact encrypted size of `plaintextBytes`, so upload slots can be sized before encrypting. */
export function encryptedSize(plaintextBytes: number): number {
  const chunks = Math.max(1, Math.ceil(plaintextBytes / CHUNK_BYTES));
  return 1 + HEADER_BYTES + plaintextBytes + chunks * TAG_BYTES;
}

export function createEncryptStream(key: Uint8Array): TransformStream<Uint8Array, Uint8Array> {
  const pending = new ByteQueue();
  let push: ((chunk: Uint8Array, final: boolean) => Uint8Array) | undefined;

  return new TransformStream({
    async start(controller) {
      const s = await sodium();
      const { state, header } = s.crypto_secretstream_xchacha20poly1305_init_push(key);
      push = (chunk, final) =>
        s.crypto_secretstream_xchacha20poly1305_push(
          state,
          chunk,
          null,
          final ? s.crypto_secretstream_xchacha20poly1305_TAG_FINAL : s.crypto_secretstream_xchacha20poly1305_TAG_MESSAGE,
        );
      controller.enqueue(concat([Uint8Array.of(ENTRY_VERSION), header]));
    },
    transform(chunk, controller) {
      pending.push(chunk);
      // Keep at least one byte back: only flush knows which chunk is last.
      while (pending.length > CHUNK_BYTES) controller.enqueue(push!(pending.take(CHUNK_BYTES), false));
    },
    flush(controller) {
      controller.enqueue(push!(pending.take(pending.length), true));
    },
  });
}

export function createDecryptStream(key: Uint8Array): TransformStream<Uint8Array, Uint8Array> {
  const pending = new ByteQueue();
  let pull: ((chunk: Uint8Array) => { message: Uint8Array; final: boolean }) | undefined;
  let finished = false;

  const ensureStarted = async () => {
    if (pull || pending.length < 1 + HEADER_BYTES) return;
    const s = await sodium();
    const prefix = pending.take(1 + HEADER_BYTES);
    if (prefix[0] !== ENTRY_VERSION) throw new DecryptionError("Unsupported file format");
    const state = s.crypto_secretstream_xchacha20poly1305_init_pull(prefix.subarray(1), key);
    pull = (chunk) => {
      const result = s.crypto_secretstream_xchacha20poly1305_pull(state, chunk, null);
      if (!result) throw new DecryptionError("Wrong key, or the file has been altered");
      return { message: result.message, final: result.tag === s.crypto_secretstream_xchacha20poly1305_TAG_FINAL };
    };
  };

  const open = (chunk: Uint8Array) => {
    if (finished) throw new DecryptionError("Unexpected data after the end of the file");
    try {
      const { message, final } = pull!(chunk);
      finished = final;
      return message;
    } catch (err) {
      throw err instanceof DecryptionError ? err : new DecryptionError("Wrong key, or the file has been altered");
    }
  };

  return new TransformStream({
    async transform(chunk, controller) {
      pending.push(chunk);
      await ensureStarted();
      if (!pull) return;
      while (pending.length > CHUNK_BYTES + TAG_BYTES) controller.enqueue(open(pending.take(CHUNK_BYTES + TAG_BYTES)));
    },
    async flush(controller) {
      await ensureStarted();
      if (!pull) throw new DecryptionError("File is truncated");
      if (pending.length > 0) controller.enqueue(open(pending.take(pending.length)));
      if (!finished) throw new DecryptionError("File is truncated");
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const part of stream as unknown as AsyncIterable<Uint8Array>) parts.push(part);
  return concat(parts);
}

const single = (bytes: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });

/** Runs bytes that are already in memory through a stream. */
export const through = (bytes: Uint8Array, stream: TransformStream<Uint8Array, Uint8Array>) => collect(single(bytes).pipeThrough(stream));

export const encryptBytes = (bytes: Uint8Array, key: Uint8Array) => through(bytes, createEncryptStream(key));
export const decryptBytes = (bytes: Uint8Array, key: Uint8Array) => through(bytes, createDecryptStream(key));
