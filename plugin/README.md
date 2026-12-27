# Pail

![Pail](./logo.png)

Claude carries on where the last session stopped, on any of your computers, and your files stay yours:

- **Notes that carry on.** When a session stops, a short note is left on its project: what you asked and where Claude got to.
  The next session reads it when it starts. It works from the first minute, with no account. Connect Pail and it works
  between your computers, and for Codex and other AIs too. The notes move, the project's own files don't: keep those in Git,
  or have Claude put them in your AI folder.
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

- Stop for the day. Tomorrow, start Claude in the same project and say "carry on"
- "Save this report in my AI folder"
- "Protect my Photos folder"

You need [Node.js](https://nodejs.org) 22 or newer. It works in Claude Code, and in Cowork when the session runs on your
own computer.

## What it runs

- `pailsafe.mjs mcp`: the tools `list_files`, `open_file`, `download_file`, `save_file`, `read_notes`, `leave_note`,
  `check_copy`, `save_copy`, `protect_folder` and `connect`.
- `hooks/guard.mjs`, for the notes: when a session starts, when you send a message, and after each answer. The note is made
  of what was said, without asking a model for anything. What looks like a password or a key is left out, which can't
  catch everything. You're told about notes when your first session starts, and nothing is written down before that. To have
  none, and delete what was noted on this computer: `npx pailsafe notes off`.
- `hooks/guard.mjs`, for your folders: when a session starts, and before each shell command and file edit. Until you protect a folder it
  reads one small settings file and stops. After that it saves what changed in the folders you chose, if the command could
  touch them. If the copy can't be made, it asks you before a command that deletes, moves or overwrites. It never approves
  a command, and it doesn't send your commands anywhere.
- `connect` listens on 127.0.0.1 for up to 15 minutes, so the page in your browser can hand over the keys. They're
  encrypted for this program alone.

It also asks before a command deletes something there's no copy of: what you left out, what's big and you haven't decided
about yet, and `.git`, which holds commits you may not have pushed. What a tool can make again can go without asking.

The hook goes by what a command says, so a script that deletes files without its command showing it can get past.
What's already saved is safe either way.

## What it sends, and where

Only to pailsafe.com and the storage addresses it hands out (Amazon S3 and CloudFront, and Backblaze B2):

- the files you or Claude save, encrypted, and their sizes
- their names, folders and dates, and which AI saved a file, encrypted
- once you've connected: the notes on your sessions, as files in your AI folder, encrypted the same way
- a code that's the same for each version of a file, so old versions can be cleared. It says nothing about the name.

There's no telemetry. On your computer, it keeps its keys, the list of folders you protect and what you said to leave out in `~/.config/pail`, and
the notes and what it has already sent in `~/.local/state/pail`. The key to the AI folder opens that folder and nothing else in your Pail.
The key for copies only adds. You can stop either one at https://pailsafe.com, under Backups & agents.

## Privacy policy

https://pailsafe.com/privacy covers what is collected, how it's used and stored, who else handles it, how long it's kept
and how to reach us: hello@pailsafe.com.

## The code

`pailsafe.mjs` is built from https://github.com/pailsafe/pailsafe, which says how to build the same file and compare. It
isn't minified. The licences of the packages inside are in `licenses.txt`. MIT licence.
