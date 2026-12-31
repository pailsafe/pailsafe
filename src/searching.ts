// Searching the AI folder from this computer. The text of its files is kept here, only
// encrypted with the folder's own key, so each version is fetched once. What's in a
// folder that's kept the same on this computer isn't even fetched: it's read from there.

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { createFolderClient, newest, parseFolderKey, type FolderFile } from "./ai-folder";
import { folderKey, Problem, server, stateDir } from "./config";
import { concat, contentHashOf, unwrap, utf8, wrap } from "./crypto";
import { mapLimit } from "./folder";
import { patiently } from "./keep";
import { isInside, sayFound } from "./look";
import { mayHaveText, search, termsOf, textIn } from "./search";
import { localPaths } from "./sync";
import { PailApiError, safePath } from "./upload";

/** Fetched for one search at most, and kept here at most. The person's month of free downloads isn't for this alone. */
const MOST_FETCH_BYTES = Number(process.env.PAIL_SEARCH_BYTES ?? 60 * 1024 * 1024);
const LABEL = "search-text";

interface Doc {
  id: string;
  path: string;
  text: string;
  file: FolderFile;
}

const keptPath = (library: string) => join(stateDir(), "search", `${library}.bin`);
/** By version: what's in it. Null for one that isn't text. */
type Texts = Map<string, string | null>;

async function readKept(library: string, key: Uint8Array): Promise<Texts> {
  try {
    const sealed = await readFile(keptPath(library));
    return new Map(JSON.parse(new TextDecoder().decode(inflateRawSync(await unwrap(sealed, key, LABEL)))) as [string, string | null][]);
  } catch {
    // Not there yet, or damaged. It's only what can be fetched again.
    return new Map();
  }
}
async function keepTexts(library: string, key: Uint8Array, texts: Texts) {
  const path = keptPath(library);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temp, await wrap(deflateRawSync(utf8(JSON.stringify([...texts])), { level: 1 }), key, LABEL), { mode: 0o600 });
    await patiently(() => rename(temp, path));
  } catch (err) {
    await rm(temp, { force: true }).catch(() => {});
    throw err;
  }
}

/** What one program remembers between two searches. */
let last: { library: string; texts: Texts; docs: Map<string, Doc> } | undefined;

export async function searchFiles(query: string, { within, by }: { within?: string; by?: string } = {}) {
  if (termsOf(query).length === 0) throw new Problem("What should it look for? Give a word or two.");
  const code = await folderKey(by);
  const { libraryId, key } = parseFolderKey(code);
  const client = createFolderClient({ baseUrl: server(), folderKey: code });
  const inside = safePath(within ?? "");
  const listed = await client.list().catch(async (err: unknown) => {
    // Its owner cut this computer off. What's in their files isn't for it any more.
    if (err instanceof PailApiError && err.status === 401) await forgetTexts(libraryId);
    throw err;
  });
  const files = newest(listed).filter((f) => isInside(f.path, inside));
  if (files.length === 0) return inside ? `There's nothing in ${inside}.` : "The folder is empty.";
  if (last?.library !== libraryId) last = { library: libraryId, texts: await readKept(libraryId, key), docs: new Map() };
  const { texts, docs } = last;

  const local = await localPaths(libraryId);
  const missing = files.filter((f) => !f.archived && mayHaveText(f) && !texts.has(f.id));
  let bytes = 0;
  // The newest first, which is what somebody looks for most often.
  const toGet: FolderFile[] = [];
  const left: FolderFile[] = [];
  for (const f of missing) {
    const own = local.get(f.path);
    const mine = own?.id === f.id ? await readFile(own.absolute).catch(() => null) : null;
    if (mine && (await contentHashOf(mine)) === f.contentHash) texts.set(f.id, textIn(mine));
    else if ((bytes += f.bytes) <= MOST_FETCH_BYTES) toGet.push(f);
    else left.push(f);
  }
  let failure: unknown;
  await mapLimit(toGet, 12, async (f) => {
    if (failure) return void left.push(f);
    try {
      const parts: Uint8Array[] = [];
      for await (const chunk of (await client.open(f)) as unknown as AsyncIterable<Uint8Array>) parts.push(chunk);
      texts.set(f.id, textIn(concat(parts)));
    } catch (err) {
      failure = err;
      left.push(f);
    }
  });
  if (missing.length > 0) {
    // Without what's no longer the newest version of anything, unless this was only about a part of the folder.
    if (!inside) {
      const wanted = new Set(files.map((f) => f.id));
      for (const id of texts.keys()) if (!wanted.has(id)) texts.delete(id);
    }
    await keepTexts(libraryId, key, texts);
  }

  const all = files.map((f) => {
    const known = docs.get(f.id);
    const text = texts.get(f.id) ?? "";
    if (known && known.path === f.path && known.text === text) return known;
    const doc: Doc = { id: f.id, path: f.path, text, file: f };
    docs.set(f.id, doc);
    return doc;
  });
  return sayFound(search(all, query), files.length, left, ` yet${failure instanceof Error ? ` (${failure.message})` : ""}`);
}

/** Goes with the connection to the folder. */
export async function forgetTexts(library: string) {
  if (last?.library === library) last = undefined;
  await rm(keptPath(library), { force: true });
}
