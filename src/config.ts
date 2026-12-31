// What this program keeps on the computer: its keys, and which folders to save by themselves.

import { open, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Keys } from "./connection";
import { parseFolderKey } from "./ai-folder";
import { keep, kept } from "./keep";
import { Problem } from "./look";
import { parseUploadToken } from "./upload";

export { Problem };

/** Where the keys are kept on this computer. */
export const configDir = () => process.env.PAIL_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "pail");
const uploadTokenPath = () => join(configDir(), "upload-token");
/** For all AIs on this computer, or for one that has a folder of its own. */
const folderKeyPath = (ai = "") => {
  const name = ai.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
  return join(configDir(), `ai-folder-key${name && `-of-${name}`}`);
};
/** What it notes for itself as it goes: which files are saved, and where sessions got to. */
export const stateDir = () => join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "pail");
export const protectedPath = () => join(configDir(), "protected.json");
/** What its owner said about what to copy (rules.ts). */
export const rulesPath = () => join(configDir(), "rules.json");

export const server = () => (process.env.PAIL_SERVER ?? "https://pailsafe.com").replace(/\/$/, "");

const NOT_CONNECTED = "This computer isn't connected to Pail yet. Use the connect tool, or run: npx pailsafe connect";

const read = async (path: string) => ((await kept(path)) ?? "").trim();

export async function uploadToken() {
  const found = (process.env.PAIL_UPLOAD_TOKEN ?? (await read(uploadTokenPath()))).trim();
  if (!found) throw new Problem(NOT_CONNECTED);
  parseUploadToken(found);
  return found;
}

/** The connection an AI uses: its own if it has one, or the one for this whole computer. */
export async function folderKey(ai?: string) {
  const found = (process.env.PAIL_FOLDER_KEY ?? ((ai && (await read(folderKeyPath(ai)))) || (await read(folderKeyPath())))).trim();
  if (!found) throw new Problem((await read(uploadTokenPath())) ? "This computer can save copies to Pail, but it isn't connected to an AI folder yet. Use the connect tool, or run: npx pailsafe connect" : NOT_CONNECTED);
  parseFolderKey(found);
  return found;
}

/** `ai`: the one that asked for them. */
export async function saveKeys(keys: Keys, ai?: string) {
  if (keys.uploadToken) await keep(uploadTokenPath(), keys.uploadToken);
  if (!keys.folderKey) return;
  await keep(folderKeyPath(keys.onlyAsker ? ai : ""), keys.folderKey);
  // Theirs for all AIs now, so what this one had by itself is over.
  if (!keys.onlyAsker && ai) await rm(folderKeyPath(ai), { force: true });
}

/** Whether a script runs this AI, and not a person who's there to read what's said. Claude Code tells its hooks so. */
let isScript = process.env.CLAUDE_CODE_ENTRYPOINT?.startsWith("sdk") ?? false;
export const isScripted = () => isScript;
/** Codex has it at the top of a session's record. */
export async function askRecord(path: string | null | undefined) {
  if (!path) return;
  const file = await open(path).catch(() => null);
  const { buffer, bytesRead } = (await file?.read({ buffer: Buffer.alloc(4096) }).catch(() => null)) ?? { buffer: Buffer.alloc(0), bytesRead: 0 };
  await file?.close();
  isScript = buffer.subarray(0, bytesRead).toString().split("\n")[0]!.includes('"source":"exec"');
}

export interface ProtectedFolder {
  folder: string;
  /** What it's called in Pail. */
  name: string;
}

/** Folders their owner asked to have saved by themselves. */
export async function protectedFolders(): Promise<ProtectedFolder[]> {
  const text = await read(protectedPath());
  if (!text) return [];
  try {
    return JSON.parse(text) as ProtectedFolder[];
  } catch {
    throw new Problem(`${protectedPath()} is damaged, so Pail can't tell which folders to save by themselves. Remove that file, then choose them again: npx pailsafe protect "folder"`);
  }
}
export const setProtected = (folders: ProtectedFolder[]) => keep(protectedPath(), `${JSON.stringify(folders, null, 1)}\n`);
