# pailsafe

Keep an encrypted copy of a folder that AI agents can add to but can't read, change or delete.

AI coding agents (Claude Code, Codex, Pi and others) run with your permissions, so they can delete anything you can,
including a backup on the same computer. `pailsafe` holds a key that only adds. Files are encrypted on your computer and
kept in your [Pail](https://pailsafe.com). Getting them back takes you, signed in, and never the key on this computer.

## Set up

1. Make an account at https://pailsafe.com (the first 5 GB are free, no card) and an upload token under Agents.
2. Save the token on this computer, then save a folder:

```sh
npx pailsafe setup
npx pailsafe save ~/Photos
npx pailsafe check ~/Photos   # exit code 0: all saved, 1: something isn't, 2: couldn't check
```

## Connect an AI

```sh
claude mcp add --scope user pailsafe -- npx -y pailsafe mcp   # Claude Code
codex mcp add pailsafe -- npx -y pailsafe mcp                 # Codex
pi install npm:pailsafe                                       # Pi (a skill that runs the commands)
```

MCP tools: `check_copy` says whether every file in a folder is saved, and `save_copy` saves what's new or changed.

## What it does and doesn't do

- The token can't list, read, change or delete anything. The worst an agent could do is add files you don't want, up to a limit you set.
- Changed files are kept as new versions. You choose how long the older ones stay.
- It can't stop an agent from deleting files on your computer. You still have them afterwards, as they were last saved.
- Any kind of file works. One that changes while it's being saved is sent as it was at one moment, or reported as not saved.
- For a database, save an export (`pg_dump`, `mysqldump`, `sqlite3 app.db ".backup copy.db"`), not the files a running server is using.
  Those only make sense together, and each is saved on its own.
- `.git` and `node_modules` folders and empty files are left out.
- It's an early version. Needs Node.js 22 or newer, on Windows, macOS or Linux.

Everything else, including prices and how to get a folder back as it was: https://pailsafe.com/agents/setup

## What leaves your computer

Only to pailsafe.com and the storage addresses it hands out:

- each file, encrypted with a key of its own, and its size
- its name, folder and date, encrypted
- both keys, sealed to your public key, which is part of the token. This program never has the secret half.
- a code that's the same for each version of one file, so old versions can be cleared. It says nothing about the name.

There's no telemetry. What it has sent is remembered in a small file on your computer (`~/.local/state/pail`), and the
token is in `~/.config/pail`.

The code is short enough to read: [`src/upload.ts`](https://github.com/pailsafe/pailsafe/blob/main/src/upload.ts) has every call it can make,
[`src/crypto.ts`](https://github.com/pailsafe/pailsafe/blob/main/src/crypto.ts) the encryption (libsodium), and
[`test/pailsafe.test.mjs`](https://github.com/pailsafe/pailsafe/blob/main/test/pailsafe.test.mjs) opens what was sent with nothing but libsodium.

## Check it yourself

The program is one file. Building this code gives the same file, byte for byte, as the one on npm and at
https://pailsafe.com/pailsafe.mjs:

```sh
npm ci && npm test
node -e "console.log(require('crypto').createHash('sha256').update(require('fs').readFileSync('dist/pailsafe.mjs')).digest('hex'))"
curl -s https://pailsafe.com/pailsafe.mjs | shasum -a 256
```

What the server does with a token can't be checked from here. You can try it: ask it to list or delete with your own token.

## About this repository

It holds the uploader. Pail itself (the website, the server and getting files back) isn't open source. Changes are made
in Pail's own repository and copied here with each version, so please open an issue rather than a pull request.
Found a security problem? See [SECURITY.md](https://github.com/pailsafe/pailsafe/blob/main/SECURITY.md).

MIT licence.
