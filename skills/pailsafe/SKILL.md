---
name: pailsafe
description: Save an encrypted copy of a folder that can't be deleted from this computer, or check that the copy is current. Use before deleting, moving, renaming or rewriting many of the user's files, when the user asks for a backup an AI can't delete, or when files have been lost and they use Pail.
---

# Saving a folder before risky work

`pailsafe` adds encrypted copies of files to the user's own Pail. It can't read, change or delete what's there.

1. Check the folder: `npx -y pailsafe check <folder>`. Exit code 0 means everything is saved.
2. If something isn't: `npx -y pailsafe save <folder>`. Go on only if it exits with 0.
3. If it says there's no upload token, stop and tell the user. They make an account and a token themselves at
   https://pailsafe.com/agents/setup, then run `npx pailsafe setup`.

Storage past the free allowance costs the user money. Before saving a folder for the first time, tell them how big it is and ask.
Never ask for their Pail recovery phrase.

# Getting files back

You can't do this for them, by design. The user signs in at https://pailsafe.com, chooses Show files in their library, and
uses "Get a folder back" with the folder and a time. Tell them roughly when the files were last right.
