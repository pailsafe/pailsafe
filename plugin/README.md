# Pail

![Pail](./logo.png)

Private storage for you and your AIs, in two parts:

- **An AI folder.** Files you and all of your AIs share. Start something in Claude Code and go on with it in Codex or on
  another computer, or put a file there yourself for Claude to use. Any AI you connect can find, open and save files there.
  None of them can delete one, and saving over a file keeps the earlier version for 30 days.
- **Copies of your folders.** Backups that nothing on your computer can delete, change or read, an AI included. Choose a
  folder once, and what changed in it is saved before Claude runs a command that could delete or change its files.

Everything is encrypted on your computer. The first 5 GB are free and don't need a card. Prices after that:
https://pailsafe.com/pricing

## Start

```
/plugin install pailsafe --marketplace pailsafe/pailsafe
```

Then ask Claude to connect Pail. A page opens in your browser: sign in or make an account, and press Connect. Then try:

- "Save these notes in my AI folder"
- "What was I working on? Look in my AI folder"
- "Protect my Photos folder"

You need [Node.js](https://nodejs.org) 22 or newer. It works in Claude Code, and in Cowork when the session runs on your
own computer.

## What it runs

- `pailsafe.mjs mcp`: the tools `list_files`, `open_file`, `download_file`, `save_file`, `check_copy`, `save_copy`,
  `protect_folder` and `connect`.
- `hooks/guard.mjs`: when a session starts, and before each shell command and file edit. Until you protect a folder it
  reads one small settings file and stops. After that it saves what changed in the folders you chose, if the command could
  touch them. If the copy can't be made, it asks you before a command that deletes, moves or overwrites. It never approves
  a command, and it doesn't send your commands anywhere.
- `connect` listens on 127.0.0.1 for up to 15 minutes, so the page in your browser can hand over the keys. They're
  encrypted for this program alone.

The hook goes by what a command says, so a script that deletes files without its command showing it can get past.
What's already saved is safe either way.

## What it sends, and where

Only to pailsafe.com and the storage addresses it hands out (Amazon S3 and CloudFront, and Backblaze B2):

- the files you or Claude save, encrypted, and their sizes
- their names, folders and dates, and which AI saved a file, encrypted
- a code that's the same for each version of a file, so old versions can be cleared. It says nothing about the name.

There's no telemetry. On your computer, it keeps its keys and the list of folders you protect in `~/.config/pail`, and
what it has already sent in `~/.local/state/pail`. The key to the AI folder opens that folder and nothing else in your Pail.
The key for copies only adds. You can stop either one at https://pailsafe.com, under Backups & agents.

## Privacy policy

https://pailsafe.com/privacy covers what is collected, how it's used and stored, who else handles it, how long it's kept
and how to reach us: hello@pailsafe.com.

## The code

`pailsafe.mjs` is built from https://github.com/pailsafe/pailsafe, which says how to build the same file and compare. It
isn't minified. The licences of the packages inside are in `licenses.txt`. MIT licence.
