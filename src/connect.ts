// Asking for keys through the owner's browser: the half that runs on this
// computer. See connection.ts for how it works and what it never shows.

import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { hostname, release } from "node:os";
import { join } from "node:path";
import { createFolderClient } from "./ai-folder";
import { configDir, folderKey, Problem, saveKeys, server, uploadToken } from "./config";
import { keep } from "./keep";
import { formatConnectRequest, openAnswer, type Keys, type Need } from "./connection";
import { generateKeyPair } from "./crypto";
import { createDepositClient } from "./upload";

const WAIT_MS = 15 * 60 * 1000;

/** Asks Pail whether the keys work, then keeps them. `by`: the AI that asked. */
export async function takeKeys(keys: Keys, by?: string) {
  if (keys.uploadToken) await createDepositClient({ baseUrl: server(), token: keys.uploadToken }).status();
  if (keys.folderKey) await createFolderClient({ baseUrl: server(), folderKey: keys.folderKey }).list();
  await saveKeys(keys, by);
}

const works = (key: Promise<unknown>) => key.then(() => true).catch(() => false);
/** What this computer still has to ask for. Everything, if it has it all already and is asking again. */
async function missing(by: string): Promise<Need[]> {
  const [backup, folder] = await Promise.all([works(uploadToken()), works(folderKey(by))]);
  return backup === folder ? ["backup", "folder"] : backup ? ["folder"] : ["backup"];
}

// The address is enough to answer in the owner's place, with keys to somebody else's
// Pail. On a computer with several accounts, the others can read what a program was
// started with, and that includes the address a browser is sent to. Windows
// doesn't show them that. On Linux the answer has to come from a program of the
// same person's (`fromSamePerson`). Elsewhere the browser is given a file only they can read.

const pagePath = () => join(configDir(), "connect.html");
const escaped = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

async function openInBrowser(url: string) {
  if (process.env.BROWSER === "none") return;
  const direct = process.platform === "win32" || process.platform === "linux";
  if (!direct) await keep(pagePath(), `<!doctype html><meta charset="utf-8"><title>Pail</title><meta http-equiv="refresh" content="0;url=${escaped(url)}"><a href="${escaped(url)}">Connect to Pail</a>\n`);
  // By its full name: otherwise Windows looks in the current folder first, and a project can have a program by that name.
  const [command, ...args] = process.platform === "win32" ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32", "rundll32.exe"), "url.dll,FileProtocolHandler", url] : [process.platform === "darwin" ? "open" : "xdg-open", direct ? url : pagePath()];
  // If there's no browser here, the address is in what the program says.
  spawn(command!, args, { detached: true, stdio: "ignore" })
    .on("error", () => {})
    .unref();
}

/** Whose end of a connection within this computer it is, from Linux's list of them (/proc/net/tcp): the user id, or null if it isn't there. */
export function userOf(list: string, from: number, to: number) {
  const port = (n: number) => `:${n.toString(16).toUpperCase().padStart(4, "0")}`;
  const row = list
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .find((c) => c[1]?.endsWith(port(from)) && c[2]?.endsWith(port(to)));
  return row ? Number(row[7]) : null;
}

/** Whether what's asking runs as the same user as this. Only Linux says, and not inside Windows, where browsers come in from outside it. */
async function fromSamePerson({ remotePort, localPort }: Socket) {
  if (process.platform !== "linux" || /microsoft/i.test(release()) || !remotePort || !localPort) return true;
  const lists = await Promise.all(["tcp", "tcp6"].map((f) => readFile(`/proc/net/${f}`, "utf8").catch(() => "")));
  return lists.every((l) => !l) || userOf(lists.join("\n"), remotePort, localPort) === process.getuid!();
}

const page = (title: string, text: string) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:17px/1.5 system-ui,sans-serif;background:#f4f7f8;color:#12242b}main{max-width:26rem;padding:2rem;text-align:center}h1{font-size:1.6rem;margin:0 0 .5rem}p{margin:0;color:#52656d}</style>
<main><h1>${title}</h1><p>${text}</p></main></html>`;

export interface Connecting {
  url: string;
  done: Promise<void>;
}

let current: Connecting | null = null;

/** Opens the page and waits for its answer in the background. Asked again while it waits, it opens the same page. */
export async function startConnecting(by: string): Promise<Connecting> {
  if (current) {
    await openInBrowser(current.url);
    return current;
  }
  const pair = await generateKeyPair();
  const state = randomBytes(24).toString("base64url");
  let settle!: { resolve: () => void; reject: (err: Error) => void };
  const done = new Promise<void>((resolve, reject) => (settle = { resolve, reject }));

  const reply = (res: ServerResponse, status: number, title: string, text: string) =>
    res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", connection: "close", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" }).end(page(title, text));
  let outcome: [status: number, title: string, text: string] | null = null;
  let answering = false;

  const listener = createServer((req, res) => {
    // Anything on this computer can ask for anything, "//" included, which isn't an address.
    const asked = req.url ?? "/";
    const url = URL.canParse(asked, "http://127.0.0.1") ? new URL(asked, "http://127.0.0.1") : new URL("http://127.0.0.1/");
    if (outcome && url.pathname === "/done") {
      res.on("finish", () => finish());
      return reply(res, ...outcome);
    }
    const given = Buffer.from(url.searchParams.get("state") ?? "");
    if (req.method !== "GET" || outcome || url.pathname !== "/connected" || given.length !== state.length || !timingSafeEqual(given, Buffer.from(state))) {
      return reply(res, 404, "Nothing here", "This address only answers the page that pailsafe opened.");
    }
    const sealed = url.searchParams.get("sealed");
    void (async () => {
      if (!(await fromSamePerson(req.socket))) return reply(res, 403, "Nothing here", "This was sent from another account on this computer.");
      if (answering) return reply(res, 404, "Nothing here", "This has been answered already.");
      answering = true;
      try {
        if (!sealed) throw new Problem("The connection was cancelled in the browser.");
        await takeKeys(await openAnswer(sealed, pair), by);
        outcome = [200, "Connected", "You can close this tab and go back to your AI."];
        settle.resolve();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        outcome = sealed ? [500, "That didn't work", "Your AI has the details. You can close this tab."] : [200, "Nothing was connected", "You can close this tab."];
        settle.reject(err instanceof Problem ? err : new Problem(`Connecting didn't work: ${message}`));
      }
      // Sent on to an address without the answer in it, so that's what the browser remembers.
      res.writeHead(303, { location: "/done", "cache-control": "no-store", connection: "close" }).end();
    })();
  });
  const late = setTimeout(() => {
    settle.reject(new Problem("Nobody approved the connection within 15 minutes. Start again when you're ready."));
    finish();
  }, WAIT_MS);
  let mine: Connecting | null = null;
  /** The next one asked for starts afresh, unless it has already. */
  const forget = () => {
    if (current !== mine) return;
    current = null;
    void rm(pagePath(), { force: true }).catch(() => {});
  };
  let closing = false;
  const finish = () => {
    if (closing) return;
    closing = true;
    clearTimeout(late);
    forget();
    listener.close();
  };
  const stop = () => {
    forget();
    // Long enough for the browser to be shown how it went.
    setTimeout(finish, 5000).unref();
  };
  done.then(stop, stop);

  await new Promise<void>((resolve, reject) => listener.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = listener.address() as AddressInfo;
  const url = `${server()}/connect#${formatConnectRequest({ port, publicKey: pair.publicKey, state, computer: hostname(), by, needs: await missing(by), apart: by !== "pailsafe" })}`;
  current = mine = { url, done };
  await openInBrowser(url);
  return mine;
}
