#!/usr/bin/env node
// `pailsafe`: the program anyone can download, on its own so that a computer with
// an AI on it never holds anything that opens the rest of its owner's Pail. It has
// at most two keys: an upload token, which adds copies of folders and does nothing
// else, and the key to one AI folder, which reads and adds there. Built into one
// file by build.mjs and served at https://pailsafe.com/pailsafe.mjs.

import { stdin, stderr, stdout } from "node:process";
import { pipeline } from "node:stream/promises";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { takeKeys, startConnecting } from "./connect";
import { configDir, Problem, protectedFolders, server } from "./config";
import { parseSetupCode } from "./connection";
import { check, protect, rules, save, unprotect } from "./copies";
import { openFolder } from "./files";
import { hook } from "./hook";
import { serve } from "./mcp";
import { readNotes, turnNotes } from "./notes";
import type { Change, Said } from "./rules";
import { about, readRules } from "./own-rules";
import { searchFiles } from "./searching";
import { atLogin, runSync, startSync, stopSync, sync, syncNow, syncStatus } from "./syncing";
import { changes, turnUndo, undo } from "./undo";
import { createDepositClient, PailApiError } from "./upload";

/** Filled in by the build, from package.json. */
declare const PAILSAFE_VERSION: string | undefined;
const VERSION = typeof PAILSAFE_VERSION === "string" ? PAILSAFE_VERSION : "dev";

const HELP = `pailsafe ${VERSION}: private storage for your AIs, and copies of your folders that they can't delete

  pailsafe connect            connect this computer to your Pail, in the browser
  pailsafe setup              the same with a code you paste (Pail, under Backups & agents)
  pailsafe about              which account and folder that is, who else uses it, and how it's kept safe
  pailsafe my-rules           the rules you wrote in Pail for all of your AIs, as they get them

What AIs changed in a project on this computer (the plugin keeps this; no account needed):
  pailsafe changes [name]     what each request changed, the last first; with a name, line by line
  pailsafe undo [name]        put it back: the last request, or the one with this name
  --since                     with a name: that one and everything after it
  --only <path>               only this file or folder; can be given more than once
  --anyway                    also files that somebody has changed since
  --in <folder>               the project, if it isn't the folder you're in
  pailsafe undo off           keep nothing for this, and delete what was kept; "on" to have it again

Your AI folder, shared by you and your AIs:
  pailsafe files [name]       list it, or only paths with this in them; --after 2026-12-30 for what's new since then
  pailsafe open <path>        show a file; with --to <file>, save it on this computer (--replace: over what's there, which is kept beside it)
  pailsafe search <words>     find words in the files, or in their names
  pailsafe put <file>         save a file or a whole folder there; --as <path> to name it, --replace to save over what's there
  pailsafe move <from> <to>   move or rename a file or a folder there; with a / at the end, <to> is a folder to put it in

A folder that's the same on all your computers, such as notes, or instructions and skills for your AIs:
  pailsafe sync <folder>      keep it the same as in your AI folder; run it on each computer
                              --as <name> to call it something else there, "/" for the whole AI folder
                              --join if there's one by that name already and they belong together
                              --with-settings to also bring what programs run by themselves, such as hooks,
                              from your other computers; without it you're told about those instead
  pailsafe sync               show which folders are, and what's going on
  pailsafe sync stop <folder> stop; the files stay here and in Pail
  pailsafe sync at-login on   start by itself when you log in; "off" to stop that
  --gone remove, --gone keep  with a folder, when a lot of its files have vanished and it asks
  --once                      do it once and stop, for a server or a schedule of your own

Where your AIs got to in a project (the plugin for Claude Code and Codex keeps this, for the next session):
  pailsafe notes [folder]     show it, for this folder or another
  pailsafe notes off          leave none, and delete those on this computer; "on" to have them again

Copies of folders on this computer:
  pailsafe save <folder>      save every file that's new or has changed
  pailsafe check <folder>     say whether everything is saved; sends nothing
                              exit code 0: all saved, 1: something isn't, 2: couldn't check
  pailsafe protect [folder]   save it now, and let the plugin keep it saved; no folder: list them
  pailsafe unprotect <folder> stop doing that; what's in Pail stays
  --name <name>               what the folder is called in Pail (by default this computer's name and the full path)

What goes into a copy. Small things Git ignores do, such as .env files. Big ones wait until you've said what they are.
With save and protect this is kept for next time, and with check you see how it would turn out:
  --rebuildable <what>        a tool makes it again: left out, and free to delete, like .next/ or "*.log"
  --leave-out <what>          no copy wanted; you're asked before an AI's command deletes it
  --copy <what>               copy it all the same
  --forget <what>             drop what was said about it
  --everywhere                say it for every folder on this computer
  pailsafe rules [folder]     list what was said

  pailsafe mcp                all of it as tools for Claude, Codex and other MCP clients

Copies can only be added from here. To get those files back, sign in at https://pailsafe.com.
Everything is encrypted here before it's sent. .git and node_modules folders, temporary files and empty ones are left out, and so are
folders that tools mark as theirs to make again (CACHEDIR.TAG).
Keys in PAIL_UPLOAD_TOKEN and PAIL_FOLDER_KEY are used in place of the saved ones.
`;

async function setup() {
  let typed: string;
  if (stdin.isTTY) {
    const rl = createInterface({ input: stdin, output: stderr });
    typed = await rl.question("Paste your setup code (it starts with pailup. or pailai.): ");
    rl.close();
  } else {
    const chunks: Buffer[] = [];
    for await (const c of stdin) chunks.push(c as Buffer);
    typed = Buffer.concat(chunks).toString("utf8");
  }
  const keys = parseSetupCode(typed);
  await takeKeys(keys);
  console.log(`It works, and is saved in ${configDir()}.`);
  if (keys.uploadToken) {
    const { maxBytes, keepDays } = await createDepositClient({ baseUrl: server(), token: keys.uploadToken }).status();
    console.log(`Copies: older versions of a changed file are kept for ${keepDays} days. Up to ${Math.round(maxBytes / 1024 ** 3) || "under 1"} GB can wait until you next open Pail.
Next: pailsafe save <folder>`);
  }
  if (keys.folderKey) console.log("Your AI folder: try pailsafe files");
}

async function connect() {
  const { url, done } = await startConnecting("pailsafe");
  stderr.write(`Approve the connection in your browser, and leave this open until the page says Connected. If the page didn't open, this is the address, for a browser on this computer:\n${url}\n\nIs your browser on another computer? Make a setup code there (https://pailsafe.com, under Backups & agents) and run: pailsafe setup\n`);
  await done;
  console.log("Connected. Try: pailsafe files, or pailsafe save <folder>");
}

const folder = openFolder(() => "the pailsafe command");

async function open(path: string, to?: string, replace?: boolean) {
  if (to) return console.log(await folder.download(path, to, undefined, replace));
  if (!stdout.isTTY) return pipeline(await folder.bytes(path), stdout);
  const shown = await folder.show(path);
  if (!("text" in shown)) throw new Problem(`${shown.about} Use --to <file>.`);
  console.log(shown.text);
}

async function main() {
  const many = { type: "string", multiple: true } as const;
  const { values, positionals, tokens } = parseArgs({
    allowPositionals: true,
    tokens: true,
    options: { rebuildable: many, "leave-out": many, copy: many, forget: many, everywhere: { type: "boolean" }, name: { type: "string" }, to: { type: "string" }, as: { type: "string" }, replace: { type: "boolean" }, since: { type: "boolean" }, after: { type: "string" }, only: many, anyway: { type: "boolean" }, in: { type: "string" }, join: { type: "boolean" }, "with-settings": { type: "boolean" }, gone: { type: "string" }, once: { type: "boolean" }, help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" } },
  });
  const [command, ...rest] = positionals;
  if (values.version) return console.log(VERSION);
  if (values.help || !command) return console.log(HELP);
  const [first] = rest;
  // In the order they were typed, because the last one counts.
  const typed = tokens.flatMap((t) => (t.kind === "option" && t.value !== undefined ? [{ what: t.value, said: t.name }] : []));
  const change: Change = { say: typed.filter((t): t is { what: string; said: Said } => ["rebuildable", "leave-out", "copy"].includes(t.said)), forget: values.forget, everywhere: values.everywhere };
  if ((change.say!.length || change.forget || change.everywhere) && !["save", "protect", "check"].includes(command)) throw new Problem("What to leave out or copy goes with save, protect or check. pailsafe --help shows how.");
  if (change.everywhere && !change.say!.length && !change.forget) throw new Problem("--everywhere goes with --rebuildable, --leave-out, --copy or --forget");
  const only = (what: string) => {
    if (!first || rest.length > 1) throw new Problem(`${what} pailsafe --help shows how.`);
    return first;
  };
  switch (command) {
    case "connect":
      return connect();
    case "setup":
      return setup();
    case "mcp":
      return serve(VERSION);
    case "hook":
      await hook(rest, VERSION);
      // The copy may still be going, in a program of its own.
      return process.exit(0);
    case "notes":
      return console.log(await (first === "on" || first === "off" ? turnNotes(first === "on") : readNotes(first ?? ".")));
    case "changes":
      return console.log(await changes(values.in ?? ".", first));
    case "undo":
      if (rest.length > 1) throw new Problem(`One name at a time, so nothing has been undone. For only some of its files: pailsafe undo ${first} --only "${rest[1]}"`);
      if (first === "on" || first === "off") return console.log(await turnUndo(first === "on"));
      return console.log(await undo(values.in ?? ".", { id: first, since: values.since, files: values.only, anyway: values.anyway }));
    case "about":
      return console.log(await about());
    case "my-rules":
      return console.log(await readRules());
    case "files":
      return console.log(await folder.list({ name: first, since: values.after }));
    case "move":
      if (rest.length !== 2) throw new Problem("What, and where to? pailsafe move launch.md plans/");
      return console.log(await folder.move([{ from: rest[0]!, to: rest[1]! }]));
    case "open":
      return open(only("Which file?"), values.to, values.replace);
    case "search":
      if (rest.length === 0) throw new Problem('What should it look for? pailsafe search "opening hours"');
      return console.log(await searchFiles(rest.map((w) => (/\s/.test(w) && rest.length > 1 ? `"${w}"` : w)).join(" "), { within: values.in }));
    case "put":
      return console.log(await folder.save({ file: only("Which file or folder?"), path: values.as, replace: values.replace }));
    case "sync": {
      const tell = (line: string) => stderr.write(`${line}\n`);
      if (first === "run") return runSync(VERSION).then(() => process.exit(0));
      if (first === "start") return void (await startSync(VERSION));
      if (first === "at-login") {
        if (rest[1] !== "on" && rest[1] !== "off") throw new Problem("pailsafe sync at-login on, or off");
        return console.log(await atLogin(VERSION, rest[1] === "on"));
      }
      if (first === "stop") {
        if (rest.length !== 2) throw new Problem('Which folder? pailsafe sync stop "folder"');
        return console.log(await stopSync(rest[1]!));
      }
      if (rest.length > 1) throw new Problem("One folder at a time. If its name has spaces, put it in quotes.");
      if (values.once) {
        const { text, isAllDone } = await syncNow(tell, first, { as: values.as, join: values.join, gone: values.gone, settings: values["with-settings"] });
        if (!isAllDone) process.exitCode = 1;
        return console.log(text);
      }
      if (first) return console.log(await sync(VERSION, first, { as: values.as, join: values.join, gone: values.gone, settings: values["with-settings"] }, tell));
      await startSync(VERSION);
      return console.log(await syncStatus());
    }
    case "rules":
      return console.log(await rules(first));
    case "unprotect":
      return console.log(await unprotect(only("Which folder?")));
    case "protect":
      if (!first) {
        const all = await protectedFolders();
        return console.log(all.length ? all.map((p) => p.folder).join("\n") : "No folders are saved by themselves yet. Add one: pailsafe protect <folder>");
      }
  }
  const work = { save, protect, check: (f: string, name?: string) => check(f, name, change) }[command];
  if (!work) throw new Problem(`There's no "${command}". Try: pailsafe --help`);
  if (!first) throw new Problem(`Which folder? pailsafe ${command} ~/Photos`);
  if (rest.length > 1 && values.name) throw new Problem("--name is for one folder at a time");
  for (const f of rest) {
    const r = await work(f, values.name, (line: string) => stderr.write(`${line}\n`), change);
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
