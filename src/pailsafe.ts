#!/usr/bin/env node
// `pailsafe`: the uploader anyone can download, on its own so that a computer
// with an AI on it never holds anything that opens the owner's Pail. All it has
// is an upload token, which adds files and does nothing else. Built into one
// file by build.mjs and served at https://pailsafe.com/pailsafe.mjs.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { stdin, stderr } from "node:process";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import { configDir } from "./config";
import { toPosix } from "./folder";
import { checkFolder, depositFolder } from "./save";
import { createDepositClient, PailApiError, parseUploadToken } from "./upload";

/** Filled in by the build, from package.json. */
declare const PAILSAFE_VERSION: string | undefined;
const VERSION = typeof PAILSAFE_VERSION === "string" ? PAILSAFE_VERSION : "dev";

const HELP = `pailsafe ${VERSION}: keep an encrypted copy of a folder that nothing on this computer can delete

  pailsafe setup            save your upload token on this computer (make one in Pail, under Agents)
  pailsafe save <folder>    save every file that's new or has changed
  pailsafe check <folder>   say whether everything is saved; sends nothing
                            exit code 0: all saved, 1: something isn't, 2: couldn't check
  pailsafe mcp              the same two as tools for Claude, Codex and other MCP clients

  --name <name>             what the folder is called in Pail (by default this computer's name and the full path)

The token can only add. It can't list, read, change or delete what's in Pail, so it's safe on a
computer an AI works on. To get files back, sign in at https://pailsafe.com.
Files are encrypted here before they're sent. .git and node_modules folders and empty files are left out.
A token in PAIL_UPLOAD_TOKEN is used in place of the saved one.
`;

class Problem extends Error {}

const tokenPath = () => join(configDir(), "upload-token");
const server = () => (process.env.PAIL_SERVER ?? "https://pailsafe.com").replace(/\/$/, "");

async function token() {
  const found = process.env.PAIL_UPLOAD_TOKEN ?? (await readFile(tokenPath(), "utf8").catch(() => ""));
  if (!found.trim()) throw new Problem("There's no upload token on this computer yet. Make one at https://pailsafe.com (Agents, then Upload tokens) and run: pailsafe setup");
  parseUploadToken(found);
  return found.trim();
}

/** "LAPTOP/Users/Sam/Photos": two folders that share a last name, or two computers, never mix. */
export const defaultName = (folder: string, host = hostname()) => `${host}/${toPosix(resolve(folder)).replace(/^([A-Za-z]):/, "$1").replace(/^\/+/, "")}`;

const home = (folder: string) => (folder === "~" || /^~[\\/]/.test(folder) ? join(homedir(), folder.slice(1)) : folder);
const files = (n: number) => `${n.toLocaleString("en")} ${n === 1 ? "file" : "files"}`;
const at = (iso: string | null) => (iso ? `${iso.slice(0, 16).replace("T", " ")} UTC` : null);

interface Outcome {
  text: string;
  allSaved: boolean;
}

async function check(folder: string, name?: string): Promise<Outcome> {
  const path = resolve(home(folder));
  const r = await checkFolder({ folder: path, token: await token(), prefix: name ?? defaultName(path) });
  const missing = [...r.unsaved, ...r.unreadable.map((u) => `${u.path} (can't be read: ${u.reason})`)];
  if (missing.length === 0) return { allSaved: true, text: `All ${files(r.files)} in ${path} are saved in Pail${r.savedAt ? `, last on ${at(r.savedAt)}` : ""}.` };
  const shown = missing.slice(0, 20).map((p) => `  ${p}`);
  if (missing.length > shown.length) shown.push(`  and ${files(missing.length - shown.length)} more`);
  return { allSaved: false, text: `${files(missing.length)} of ${files(r.files + r.unreadable.length)} in ${path} ${missing.length === 1 ? "isn't" : "aren't"} saved in Pail:\n${shown.join("\n")}` };
}

async function save(folder: string, name?: string, onProgress: (line: string) => void = () => {}): Promise<Outcome> {
  const path = resolve(home(folder));
  const problems: string[] = [];
  const r = await depositFolder({
    folder: path,
    token: await token(),
    baseUrl: server(),
    prefix: name ?? defaultName(path),
    progress: (e) => {
      if (e.type === "checked" && e.fresh > 0) onProgress(`Sending ${files(e.fresh)}, ${files(e.unchanged)} already saved`);
      if (e.type === "uploaded") onProgress(`${e.files} of ${e.of}`);
      if (e.type === "failed") problems.push(`  ${e.path}: ${e.reason}`);
    },
  });
  if (r.scanned === 0 && r.failed === 0) return { allSaved: true, text: `There are no files in ${path}, so there was nothing to save.` };
  const lines = [`Saved ${files(r.uploaded)} from ${path}. ${files(r.unchanged)} had been saved already.`];
  if (r.failed > 0) lines.push(`${files(r.failed)} NOT saved${r.stopped ? `: ${r.stopped}` : ":"}`, ...problems.slice(0, 20));
  return { allSaved: r.failed === 0, text: lines.join("\n") };
}

async function setup() {
  let typed: string;
  if (stdin.isTTY) {
    const rl = createInterface({ input: stdin, output: stderr });
    typed = await rl.question("Paste your upload token (it starts with pailup.): ");
    rl.close();
  } else {
    const chunks: Buffer[] = [];
    for await (const c of stdin) chunks.push(c as Buffer);
    typed = Buffer.concat(chunks).toString("utf8");
  }
  const value = typed.trim();
  parseUploadToken(value);
  const { maxBytes, keepDays } = await createDepositClient({ baseUrl: server(), token: value }).status();
  await mkdir(configDir(), { recursive: true, mode: 0o700 });
  await writeFile(tokenPath(), value, { mode: 0o600 });
  await chmod(tokenPath(), 0o600);
  console.log(`The token works and is saved in ${tokenPath()}.
Older versions of a changed file are kept for ${keepDays} days. Up to ${Math.round(maxBytes / 1024 ** 3) || "under 1"} GB can wait until you next open Pail.
Next: pailsafe save <folder>`);
}

async function serve() {
  const mcp = new McpServer({ name: "pailsafe", version: VERSION }, { instructions: "Keeps an encrypted copy of folders in the user's own Pail. You can add to that copy and check that it's current; you can't read, change or delete it. Only the user can get files back, at https://pailsafe.com." });
  const answer = (work: Promise<Outcome>) =>
    work.then(
      (r) => ({ content: [{ type: "text" as const, text: r.text }], isError: !r.allSaved && r.text.includes("NOT saved") }),
      (err: unknown) => ({ content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }], isError: true }),
    );
  const folder = z.string().describe("The folder's full path on this computer");
  mcp.registerTool(
    "check_copy",
    { title: "Check a folder's copy", description: "Says whether every file in a folder is saved in the user's Pail, and lists those that aren't. Sends nothing. Worth doing before deleting, moving or rewriting many files.", inputSchema: { folder }, annotations: { readOnlyHint: true, openWorldHint: false } },
    ({ folder }) => answer(check(folder)),
  );
  mcp.registerTool(
    "save_copy",
    { title: "Save a folder's copy", description: "Encrypts and saves every new or changed file in a folder to the user's Pail. It only ever adds; earlier versions stay. The user pays for what's stored, so use it for folders they've asked to keep safe.", inputSchema: { folder }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } },
    ({ folder }) => answer(save(folder)),
  );
  await mcp.connect(new StdioServerTransport());
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { name: { type: "string" }, help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" } } });
  const [command, ...folders] = positionals;
  if (values.version) return console.log(VERSION);
  if (values.help || !command) return console.log(HELP);
  if (command === "setup") return setup();
  if (command === "mcp") return serve();
  if (command !== "save" && command !== "check") throw new Problem(`There's no "${command}". Try: pailsafe --help`);
  if (folders.length === 0) throw new Problem(`Which folder? pailsafe ${command} ~/Photos`);
  if (folders.length > 1 && values.name) throw new Problem("--name is for one folder at a time");
  for (const folder of folders) {
    const r = command === "save" ? await save(folder, values.name, (line) => stderr.write(`${line}\n`)) : await check(folder, values.name);
    (r.allSaved ? console.log : console.error)(r.text);
    if (!r.allSaved) process.exitCode = 1;
  }
}

// Only the built file runs itself: the tests import this one for its helpers.
if (typeof PAILSAFE_VERSION === "string") {
  main().catch((err: unknown) => {
    console.error(err instanceof Problem || err instanceof PailApiError ? err.message : `pailsafe: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 2;
  });
}
