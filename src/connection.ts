// How a program gets its keys without anyone copying them. It opens pailsafe.com
// in the owner's browser and says what it needs and a one-time public key, after
// the # of the address, which browsers don't send to the server. The owner signs
// in and approves. The page then makes the keys, seals them to that public key,
// and hands them back by opening an address on this same computer. Pail's server
// and the browser's history only ever see them sealed.
//
// Nothing here needs Node: the page at the other end uses the same code.

import { openSealed, sealToPublicKey, utf8 } from "./crypto";
import { parseFolderKey } from "./ai-folder";
import { fromB64, parseUploadToken, safeName, toB64 } from "./upload";

/** `backup`: adding copies of folders on this computer. `folder`: reading and adding in the owner's AI folder. */
export type Need = "backup" | "folder";

export interface ConnectRequest {
  /** Where on this computer the program is listening. */
  port: number;
  publicKey: Uint8Array;
  /** Proves the answer comes from the page this program opened. */
  state: string;
  /** This computer's name and the program that asked, to show the owner. */
  computer: string;
  by: string;
  needs: Need[];
  /** Whether it can keep a folder's key for only the AI that asks. Programs from before can't. */
  apart?: boolean;
}

const b64Json = (value: unknown) => toB64(utf8(JSON.stringify(value)));

export const formatConnectRequest = (r: ConnectRequest) => b64Json({ ...r, publicKey: toB64(r.publicKey) });

/** Null for anything that isn't one: it comes from the address bar, so anyone could have written it. */
export function parseConnectRequest(text: string): ConnectRequest | null {
  try {
    const r = JSON.parse(new TextDecoder().decode(fromB64(text))) as Record<string, unknown>;
    const publicKey = fromB64(String(r.publicKey));
    const needs = (["backup", "folder"] as const).filter((n) => Array.isArray(r.needs) && r.needs.includes(n));
    const port = Number(r.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || publicKey.length !== 32 || needs.length === 0) return null;
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(String(r.state))) return null;
    return { port, publicKey, state: String(r.state), computer: safeName(r.computer).slice(0, 60), by: safeName(r.by).slice(0, 40), needs, apart: r.apart === true };
  } catch {
    return null;
  }
}

export interface Keys {
  uploadToken?: string;
  folderKey?: string;
  /** The folder is for the AI that asked, and not for the others on that computer. */
  onlyAsker?: boolean;
}

/** The address that hands the keys to the program, or tells it the owner said no. Only ever on this computer. */
export async function answerUrl(request: ConnectRequest, keys: Keys | null) {
  const answer: Record<string, string> = keys ? { sealed: toB64(await sealToPublicKey(utf8(JSON.stringify(keys)), request.publicKey)) } : { cancelled: "1" };
  return `http://127.0.0.1:${request.port}/connected?${new URLSearchParams({ state: request.state, ...answer })}`;
}

export async function openAnswer(sealed: string, pair: { publicKey: Uint8Array; secretKey: Uint8Array }): Promise<Keys> {
  return checkKeys(JSON.parse(new TextDecoder().decode(await openSealed(fromB64(sealed), pair.publicKey, pair.secretKey))) as Keys);
}

/** The same keys as text, to paste into `pailsafe setup` when the browser is on another computer. */
export const formatSetupCode = (keys: Keys) => [keys.uploadToken, keys.folderKey].filter(Boolean).join(" ");

export function parseSetupCode(text: string): Keys {
  const keys: Keys = {};
  for (const part of text.trim().split(/\s+/)) {
    if (part.startsWith("pailai.")) keys.folderKey = part;
    else keys.uploadToken = part;
  }
  return checkKeys(keys);
}

function checkKeys({ uploadToken, folderKey, onlyAsker }: Keys): Keys {
  if (uploadToken !== undefined) parseUploadToken(uploadToken);
  if (folderKey !== undefined) parseFolderKey(folderKey);
  if (uploadToken === undefined && folderKey === undefined) throw new Error("There were no keys in that");
  return { ...(uploadToken === undefined ? {} : { uploadToken }), ...(folderKey === undefined ? {} : { folderKey }), ...(folderKey !== undefined && onlyAsker === true ? { onlyAsker } : {}) };
}
