# Pail

![Pail](./logo.png)

For Claude Code and Codex. Say "undo that", carry on where the last session stopped, and keep your files yours:

- **Undo.** Every file goes back to how it was before you asked, also when a command changed or deleted it. It works from the
  first minute with no account, and everything for it stays on your computer.
- **Notes that carry on.** When a session stops, a short note is left on its project: what you asked and where the AI got to.
  The next session reads it when it starts. No account needed. Connect Pail and it works between your computers, and
  between Claude Code, Codex and other AIs. The notes move, the project's own files don't: keep those in Git, or in a folder you sync.
- **An AI folder.** Files you and all of your AIs share. Start something in Claude Code and go on with it in Codex or on
  another computer, or put a file there yourself for them to use. Any AI you connect can find, search, open and save files there.
  None of them can delete one, and saving over a file keeps the earlier version for 30 days.
- **Your rules.** Write once, in Pail, how you want things done. Every session starts with it, and no AI can change it.
- **The same folder on every computer.** Your notes, or the instructions and skills your AIs use, kept the same through your AI folder.
- **Copies of your folders.** Backups that nothing on your computer can delete, change or read, an AI included. Choose a
  folder once, and what changed in it is saved before the AI runs a command that could delete or change its files.

Everything is encrypted before it leaves your computer. The first 5 GB are free and don't need a card. Prices after that:
https://pailsafe.com/pricing

## Start

In Claude Code:

```
/plugin install pailsafe --marketplace pailsafe/pailsafe
```

For Codex, in a terminal. Then type `/hooks` in Codex and trust the ones from Pail, which it asks for once more after an update:

```
codex plugin marketplace add pailsafe/pailsafe
codex plugin add pailsafe@pailsafe
```

Undo and notes work now. For the rest, ask your AI to connect Pail. A page opens in your browser: sign in or make an account, and
press Connect. Then try:

- "What did you just change?" and "Undo that"
- Stop for the day. Tomorrow, start it in the same project and say "carry on"
- "Save this report in my AI folder"
- "Protect my Photos folder"

You need [Node.js](https://nodejs.org) 22 or newer. It works in Claude Code, in Cowork when the session runs on your
own computer, and in Codex on the command line and in its desktop app.

## What it runs

- `pailsafe.mjs mcp`: the tools `list_changes`, `undo_changes`, `list_files`, `search_files`, `open_file`, `download_file`,
  `save_file`, `move_files`, `read_rules`, `read_notes`, `leave_note`, `sync_folder`, `check_copy`, `save_copy`, `protect_folder`,
  `about_pail` and `connect`.
- `hooks/guard.mjs`, for your rules: when a session starts, and after a conversation was emptied or summed up. If you've connected
  Pail, it asks for the rules you wrote there and gives them to the AI. They're kept in `~/.local/state/pail` for when you're offline.
- `hooks/guard.mjs`, for undo: when you send a message, before each shell command and file edit, and after each answer. It keeps
  what the project's files looked like, for 14 days and on this computer only. You're told when your first session starts, and
  nothing is kept before that. To keep nothing, and delete what was kept: `npx pailsafe undo off`.
- `hooks/guard.mjs`, for the notes: when a session starts, when you send a message, and after each answer. The note is made
  of what was said, without asking a model for anything. What looks like a password or a key is left out, which can't
  catch everything. You're told about notes when your first session starts, and nothing is written down before that. To have
  none, and delete what was noted on this computer: `npx pailsafe notes off`.
- `hooks/guard.mjs`, for your folders: when a session starts, and before each shell command and file edit. Until you protect a folder it
  reads one small settings file and stops. After that it saves what changed in the folders you chose, if the command could
  touch them. If the copy can't be made, it asks you before a command that deletes, moves or overwrites. A hook in Codex can't
  ask, so there the command is refused, Codex asks you, and it goes through once you've answered. It never approves
  a command, and it doesn't send your commands anywhere.
- `pailsafe.mjs sync`, only once you've chosen a folder to keep the same: it goes on in the background until you turn it off.
- `connect` listens on 127.0.0.1 for up to 15 minutes, so the page in your browser can hand over the keys. They're
  encrypted for this program alone.

It also asks before a command deletes something there's no copy of: what you left out, what's big and you haven't decided
about yet, and `.git`, which holds commits you may not have pushed. What a tool can make again can go without asking.

The hook goes by what a command says, so a script that deletes files without its command showing it can get past.
What's already saved is safe either way.

## What it sends, and where

What undo keeps isn't sent anywhere. Everything else goes only to pailsafe.com and the storage addresses it hands out (Amazon S3 and CloudFront, and Backblaze B2):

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
