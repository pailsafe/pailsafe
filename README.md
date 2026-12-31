# pailsafe

**Undo for what your AI did, notes that carry on, one folder for all of your AIs, and backups they can't delete.**
A plugin for Claude Code and Codex, an MCP server and a command line program, for [Pail](https://pailsafe.com/agents). Undo and
notes work on your computer without an account. The rest is free up to 5 GB, no card.

- **Undo what an AI did.** Say "undo that". Every file goes back to how it was before you asked, also when a command changed or
  deleted it. Everything for this stays on your computer.
- **Carry on where the last session stopped.** Each session leaves a short note on its project: what you asked and where it got
  to. The next one reads it when it starts,
  [on this computer or another one](https://pailsafe.com/agents/claude-code-multiple-computers), in Claude Code or in Codex.
- **Share files between AIs.** Start in Claude Code, [go on in Codex](https://pailsafe.com/agents/share-files-between-agents) or on
  another computer. Any AI you connect can find, open and save files in your AI folder. None of them can delete one, and saving over
  a file keeps the earlier version for 30 days.
- **Say it once.** Write how you want things done in Pail, and Claude Code and Codex start with it. Other AIs can look it up, and none can change it.
- **Keep a folder the same on every computer.** Your notes, or the instructions and skills your AIs use.
- **Keep a backup your AI can't delete.** AI coding agents run with your permissions, so they can delete anything you can, including
  a backup on the same computer. Copies in Pail can only be added from here. Getting them back takes you, signed in.

Everything is encrypted on your computer before it leaves it, and this program never gives Pail the key.

## Set up

In Claude Code:

```
/plugin install pailsafe --marketplace pailsafe/pailsafe
```

For Codex, in a terminal:

```sh
codex plugin marketplace add pailsafe/pailsafe
codex plugin add pailsafe@pailsafe
```

Codex runs a plugin's hooks only after you've looked at them. Type `/hooks` the first time and trust the ones from Pail, and again
after an update. Without that you have the tools, and no undo or automatic notes.

That's all for undo and notes. For everything else, connect it to your Pail: ask your AI to, or run

```sh
npx pailsafe connect      # opens your browser: sign in, press Connect
```

Only the tools, without the plugin:

```sh
claude mcp add --scope user pailsafe -- npx -y pailsafe mcp   # Claude Code
codex mcp add pailsafe -- npx -y pailsafe mcp                 # Codex, and the ChatGPT desktop app
pi install npm:pailsafe                                       # Pi (a skill that runs the commands)
```

The Claude desktop app, Gemini CLI, Grok Build (formerly Cursor) and others that take local MCP servers have a settings file for them:

```json
{ "mcpServers": { "pailsafe": { "command": "npx", "args": ["-y", "pailsafe", "mcp"] } } }
```

An AI with the tools can start the connection itself: ask it to connect Pail. If your browser is on another computer, make a
setup code at https://pailsafe.com under Backups & agents, and paste it into `npx pailsafe setup`.

ChatGPT and Claude in a browser or on a phone can open a folder too, one that's only for them:
https://pailsafe.com/agents/chatgpt-and-claude

## Undo

```sh
npx pailsafe changes           # what each request changed in this project, the last first
npx pailsafe changes t3gq      # that one, line by line
npx pailsafe undo              # put the last one back, or: undo t3gq
npx pailsafe undo off          # keep nothing for this, and delete what was kept; "on" to have it again
```

As tools: `list_changes`, `undo_changes`. The plugin does the noting by itself:

- Before each request, and again before a command that deletes, it notes what the project's files look like. So it covers what
  shell commands, scripts and helpers do, and not only what the AI edits. It doesn't need Git, and changes nothing in it.
- Files outside the project are kept when an edit or a deleting command names them.
- What somebody changed since is left alone and listed, unless you say `--anyway`. So is what changed after you stopped the AI
  halfway, because that may have been you. An undo can be undone.
- It keeps 14 days, on this computer (`~/.local/state/pail/undo`), and at most about 1 GB for each project: the oldest goes first when
  it is full. Files over 50 MB, what's in
  `node_modules`, and big things Git ignores aren't kept. It says so when it couldn't keep something.
- It can't undo what happened somewhere else, such as in a database or on a website.
- It's on the same computer as your AI, so it isn't a backup. For that there are copies, below.

## The AI folder

```sh
npx pailsafe files                    # what's there, who saved it and when
npx pailsafe search opening hours     # find words in the files, or in their names
npx pailsafe open plans/launch.md     # show it; --to <file> saves it on this computer
npx pailsafe put report.pdf           # save a file there, or a whole folder
npx pailsafe move drafts/ archive/    # move or rename a file or a folder there
npx pailsafe files --after 2026-12-30 # what's new since then
npx pailsafe about                    # which account and folder this is, who else uses it, how it's kept safe
```

As tools: `list_files`, `search_files`, `open_file`, `download_file`, `save_file`, `move_files`, `about_pail`. An AI that hasn't opened the newest version of a
file is stopped before it saves over it, so two of them don't undo each other's work. Searching happens on your computer, because
Pail can't read the files.

When you connect an AI you choose what it gets: this folder or one of its own, and whether it may save there or only read. What's
for one AI on a computer is kept apart from the others there. They all run as you, though, so one that goes looking could find it.

Moving sends nothing again, whatever the size. It never replaces a file that's there, and all of the moves happen or none. For 30
days a file is at its old place too, among what was taken away, so a move can be undone in Pail.

## Your rules

Write them in Pail, under Backups & agents: how you like your answers, what to ask you first, which words you never use.

```sh
npx pailsafe my-rules                 # them, the way your AIs get them
```

As a tool: `read_rules`. With the plugin, each session in Claude Code and Codex starts with them, also after the conversation was
emptied or summed up. Other AIs are told that they're there. They're encrypted with your AI folder's key, and only you can change
them, signed in: an AI's key can read them and nothing more. An AI follows them the way it follows you in a chat, which is mostly.

## The same folder on every computer

```sh
npx pailsafe sync ~/Notes                                 # keep it the same as in your AI folder; run it on each computer
npx pailsafe sync ~/.claude/skills --as skills            # under another name there
npx pailsafe sync ~/.agents/skills --as skills --join     # Codex's, from the same place: both have the same skills now
npx pailsafe sync                                         # which folders are, and what's going on
npx pailsafe sync at-login on                             # start by itself when you log in
```

As a tool: `sync_folder`.

- A change is there within seconds on the computers that are on, and on the others when they come back.
- Change different lines of a note in two places and you get both. Change the same line, and you get both versions, side by side.
- Nothing is lost by it: what's deleted or replaced stays in Pail for 30 days. Of a file that's saved again and again within minutes, one version for every ten minutes is kept after a day, and one an hour after a week. When a lot of files vanish at once, it stops and asks.
- Hooks, settings and other files that programs run by themselves aren't put on a computer unasked: you're told about them. `--with-settings` lets those from your own computers come along.
- What an AI saved there with a tool waits until you've looked at it if AIs or programs would obey it: a skill, a `CLAUDE.md`, or anything in a hidden folder. Those you or your AIs write in the folder itself go along.
- It leaves out `.git`, `node_modules`, and what tools make again. For code, Git does this better.

## Notes that carry on

```sh
npx pailsafe notes          # where your AIs got to in the project in this folder
npx pailsafe notes off      # leave none, and delete what was noted on this computer; "on" to have them again
```

As tools: `read_notes`, `leave_note`. The plugin for Claude Code and Codex does it by itself, without asking a model for anything:

- A note has what you asked, the AI's last answer, the project's folder, and what Git says has changed. You're told about notes
  when your first session starts, and nothing is written down before that.
- A project goes by the address of its Git repository, or else by where it is in your home folder. Without Git, keep it in the
  same place on each computer.
- What looks like a password or a key is left out. That can't catch everything, so don't paste secrets into a session.
- Notes are kept on this computer (`~/.local/state/pail/notes`). If it's connected, they're also saved in your AI folder,
  encrypted, as `notes/<project>.md`: when a session ends, or after two quiet minutes and at most every 15 while it goes on.
- To change a note, open it in Pail and edit it. What you change or delete stays that way.
- The notes move between computers. The project's own files don't: keep those in Git, or in a folder you sync.
- The last 8 sessions of the last 30 days are in it. Scripts that run an AI leave none, unless they set `PAIL_NOTES=on`.

## Copies

```sh
npx pailsafe save ~/Photos      # everything that's new or changed
npx pailsafe check ~/Photos     # exit code 0: all saved, 1: something isn't, 2: couldn't check
npx pailsafe protect ~/Photos   # with the plugin: saved before any command that could delete or change it
```

As tools: `save_copy`, `check_copy`, `protect_folder`.

- Changed files are kept as new versions. You choose how long the older ones stay.
- It can't stop an AI from deleting files on your computer. You still have them afterwards, as they were last saved.
- Any kind of file works. One that changes while it's being saved is sent as it was at one moment, or reported as not saved.
- For a database, save an export (`pg_dump`, `mysqldump`, `sqlite3 app.db ".backup copy.db"`), not the files a running server is using.
  Those only make sense together, and each is saved on its own.

### What goes in

Nobody wants a gigabyte of build output backed up, and nobody wants to find out that something was skipped. So the project
says what's what, and you have the last word:

- Left out: `.git`, `node_modules`, empty and temporary files (`*.tmp`, `*.part`, `*.swp`, `*~`), and folders that a tool marks as
  its own to make again (with a [CACHEDIR.TAG](https://bford.info/cachedir/), as Cargo does).
- What Git ignores is copied when it's small, because it can be the only one there is, like a `.env` file. When it's over
  25 MB, or when Git can't say, it waits until you've said what it is. The first time, nothing is sent before that.
- You can say it for a folder, or for all of them with `--everywhere`, written as in a `.gitignore`:

```sh
npx pailsafe check ~/code/shop --rebuildable .next/ --leave-out .pgdata/     # how it would turn out; sends and keeps nothing
npx pailsafe protect ~/code/shop --rebuildable .next/ --leave-out .pgdata/   # do it, and remember that
npx pailsafe protect ~/code/shop --copy uploads/                             # copy it, whatever Git says
npx pailsafe rules                                                           # what you've said so far
```

`.next/` or `*.log` is about that name anywhere in the folder, and `/dist/` or `apps/web/public/` about that one place. Of two rules
about the same thing the last one counts, and one for a folder counts for more than one for them all.

Every save says what it left out. With the plugin you're asked before a command deletes something there's no copy
of, `.git` included, unless it's `rebuildable`. In Codex the command is refused and Codex asks you, because a hook can't. It reads the command as Bash or PowerShell would, with its pipes, loops and
variables, but it can't see what a script does by itself, or that a program writes over a file.

It's an early version. Needs Node.js 22 or newer, on Windows, macOS or Linux. Everything else, including prices and how to get
a folder back as it was: https://pailsafe.com/agents/setup

## Two keys, and what each can do

| | The key for copies (`pailup.`) | The key to an AI folder (`pailai.`) |
|---|---|---|
| Add files | yes, up to a limit you set | yes, up to a monthly allowance you set, or not at all |
| List and open files | no | only in that folder |
| Delete, or bring back what was deleted | no | no; what you delete in a folder you `sync` is kept in Pail for 30 days |
| Anything else in your Pail | no | no |

Whoever has the second one can read what's in that folder, so don't keep passwords there. You can stop either key at once, under
Backups & agents. Both are kept in `~/.config/pail`.

## What leaves your computer

Only to pailsafe.com and the storage addresses it hands out:

- each file, encrypted with a key of its own, and its size
- its name, folder and date, and which AI saved or moved it, encrypted
- both keys to a copy, sealed to your public key, which is part of the key for copies. This program never has the secret half.
- both keys to a file in the AI folder, encrypted with the folder's key. Pail's server never gets that one.
- with the plugin, the notes on your sessions, as files in your AI folder, encrypted the same way
- a code that's the same for each version of one file, so old versions can be cleared. It says nothing about the name.

There's no telemetry. What it has sent is remembered on your computer (`~/.local/state/pail`), and so are the notes and what undo needs.

The code is short enough to read: [`src/upload.ts`](https://github.com/pailsafe/pailsafe/blob/main/src/upload.ts) and
[`src/ai-folder.ts`](https://github.com/pailsafe/pailsafe/blob/main/src/ai-folder.ts) have every call it can make,
[`src/crypto.ts`](https://github.com/pailsafe/pailsafe/blob/main/src/crypto.ts) the encryption (libsodium),
[`src/connection.ts`](https://github.com/pailsafe/pailsafe/blob/main/src/connection.ts) how the browser hands over the keys, and
[`test/stand-in.mjs`](https://github.com/pailsafe/pailsafe/blob/main/test/stand-in.mjs) opens what was sent with nothing but libsodium.

## Check it yourself

The program is one file. Building a version of this code gives the same file, byte for byte, as the one in the plugin and the one
npm has for that version:

```sh
npm ci && npm test
node -e "console.log(require('crypto').createHash('sha256').update(require('fs').readFileSync('dist/pailsafe.mjs')).digest('hex'))"
curl -sL https://unpkg.com/pailsafe/pailsafe.mjs | shasum -a 256
```

What the server does with a key can't be checked from here. You can try it: ask it to list or delete with your own.

## About this repository

It holds the program that runs on your computer. Pail itself (the website and the server) isn't open source. Changes are made
in Pail's own repository and copied here with each version, so please open an issue rather than a pull request.
Found a security problem? See [SECURITY.md](https://github.com/pailsafe/pailsafe/blob/main/SECURITY.md).

MIT licence.
