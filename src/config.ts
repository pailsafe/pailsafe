// What this program keeps on the computer: its two keys, and which folders to save by themselves.

import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Keys } from "./connection";
import { parseFolderKey } from "./ai-folder";
import { parseUploadToken } from "./upload";

/** Where the keys are kept on this computer. */
export const configDir = () => process.env.PAIL_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "pail");
const uploadTokenPath = () => join(configDir(), "upload-token");
const folderKeyPath = () => join(configDir(), "ai-folder-key");
export const protectedPath = () => join(configDir(), "protected.json");

export const server = () => (process.env.PAIL_SERVER ?? "https://pailsafe.com").replace(/\/$/, "");

/** Something the person or the AI can put right, said in a way they can act on. */
export class Problem extends Error {
  override name = "Problem";
}

const NOT_CONNECTED = "This computer isn't connected to Pail yet. Use the connect tool, or run: npx pailsafe connect";

/** Readable by this user only, and never half written. */
export async function keep(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(`${path}.tmp`, text, { mode: 0o600 });
  await chmod(`${path}.tmp`, 0o600);
  await rename(`${path}.tmp`, path);
}

const read = async (path: string) => (await readFile(path, "utf8").catch(() => "")).trim();

export async function uploadToken() {
  const found = (process.env.PAIL_UPLOAD_TOKEN ?? (await read(uploadTokenPath()))).trim();
  if (!found) throw new Problem(NOT_CONNECTED);
  parseUploadToken(found);
  return found;
}

export async function folderKey() {
  const found = (process.env.PAIL_FOLDER_KEY ?? (await read(folderKeyPath()))).trim();
  if (!found) throw new Problem((await read(uploadTokenPath())) ? "This computer can save copies to Pail, but it isn't connected to an AI folder yet. Use the connect tool, or run: npx pailsafe connect" : NOT_CONNECTED);
  parseFolderKey(found);
  return found;
}

export async function saveKeys(keys: Keys) {
  if (keys.uploadToken) await keep(uploadTokenPath(), keys.uploadToken);
  if (keys.folderKey) await keep(folderKeyPath(), keys.folderKey);
}

export interface ProtectedFolder {
  folder: string;
  /** What it's called in Pail. */
  name: string;
}

/** Folders their owner asked to have saved by themselves. */
export async function protectedFolders(): Promise<ProtectedFolder[]> {
  const text = await read(protectedPath());
  return text ? (JSON.parse(text) as ProtectedFolder[]) : [];
}
export const setProtected = (folders: ProtectedFolder[]) => keep(protectedPath(), `${JSON.stringify(folders, null, 1)}\n`);
