// Where an AI is when it's in an AI folder: whose account, what it may do, and the rules
// its owner wrote for all of their AIs. Said the same way on a computer and by Pail's
// server, to AIs that run elsewhere. The promises are the ones on /encryption: change
// them together.
//
// The rules are the one thing here that an AI should obey, so it matters who can write
// them. They're kept beside the folder and not in it, as something that only its owner,
// signed in to Pail, can change: no AI's key can. And they're encrypted with the folder's
// key under a name of their own, so nothing else that was ever encrypted with it, a
// file's text or name say, can be passed off as them.

import { unwrap, utf8, wrap } from "./crypto";
import { size } from "./look";

/** Longer ones aren't followed any better, and each session starts with them. */
export const MOST_RULES = 4_000;

export interface OwnRules {
  text: string;
  /** When its owner last changed them. */
  at: Date;
}

export const sealRules = (text: string, key: Uint8Array) => wrap(utf8(text), key, "ai-rules");
export const openRules = async (sealed: Uint8Array, key: Uint8Array) => new TextDecoder().decode(await unwrap(sealed, key, "ai-rules"));

export const sayRules = ({ text }: OwnRules) =>
  `The person wrote these rules for all of their AIs. They keep them in Pail, where only they can change them, and no AI can. Follow them as if they had said this to you here. If they ask you for something else in this conversation, that counts.\n\n${text}`;
export const NO_RULES = "The person hasn't written any rules for their AIs. They can, at https://pailsafe.com under Backups & agents, and every AI they connect gets them.";
/** After what's found in the folder, for an AI that begins by looking there. */
export const RULES_HINT = "The person has rules for all of their AIs. If you haven't seen them in this conversation, read them now with read_rules.";

/** What Pail's server tells a connection about itself, with what's encrypted opened. */
export interface FolderFacts {
  /** Part of its owner's address. */
  account: string;
  /** Null if it doesn't open. */
  name: string | null;
  keepDays: number | null;
  /** For AIs that run elsewhere too. */
  online: boolean;
  me: { name: string; mayAdd: boolean; since: string };
  others: { name: string; mayAdd: boolean }[];
  room: { leftBytes: number } | { per100GB: string; limit: string; used: string };
  rules: OwnRules | null;
}

const dayOf = (at: string | Date) => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

export interface Told {
  site: string;
  /** What fits, for an AI that runs elsewhere. Without it, it's on a computer, with files of its own. */
  fits?: { open: number; save: number };
  /** Whether this computer also adds backups. */
  hasBackups?: boolean;
}

export function sayAbout(f: FolderFacts, { site, fits, hasBackups }: Told) {
  const room = "leftBytes" in f.room ? `The account is free, so saving costs nothing. It has room for ${size(f.room.leftBytes)} more.` : `Keeping files here costs the person about ${f.room.per100GB} a month for each 100 GB, from their credit. This connection may use ${f.room.limit} a month, and ${f.room.used} of that is used.`;
  const others = f.others.map((a) => `${a.name}${a.mayAdd ? "" : " (only opens files)"}`);
  return [
    `Account: ${f.account}. Only part of the address is shown here. The person sees all of it at ${site}, under Account.`,
    `Folder: ${f.name ? `“${f.name}”` : "one folder"}. This connection reaches no other folder and nothing else in the account.`,
    `Connected: as ${f.me.name}, since ${dayOf(f.me.since)}. It can ${f.me.mayAdd ? "open and save files" : "open files, and not save any"}. It can't delete.${f.keepDays ? ` When a file is saved over, the earlier version is kept for ${f.keepDays} days.` : ""}`,
    `Also connected to this folder: ${others.length ? others.join(", ") : "no other AI or computer"}.`,
    `Rules: ${f.rules ? `the person wrote some for all of their AIs, last changed on ${dayOf(f.rules.at)}. read_rules shows them` : "the person has written none for their AIs"}. Only they can change them, at ${site} under Backups & agents.`,
    ...(fits ? [`What fits: text and pictures up to ${size(fits.open)} can be opened here${f.me.mayAdd ? `, and text up to ${size(fits.save)} can be saved` : ""}. For anything else the person uses ${site}.`] : []),
    ...(f.me.mayAdd ? [`Room and cost: ${room}`] : []),
    ...(hasBackups ? ["Backups: this computer can also add copies of folders. It can't open, change or delete them, and neither can you. Only the person gets them back, in Pail."] : []),
    "",
    "How this folder is kept safe:",
    ...(fits
      ? [
          "- Stored: files, their names, the rules and the folder's key are encrypted. What's in Pail's database can't open them.",
          "- In use: with each request the AI's service sends its secret. Pail's server unlocks the folder's key with it in memory, answers, and forgets both. It writes neither the key nor what's in the files to a disk or a log.",
          "- What that means: this folder isn't end-to-end encrypted. In those moments Pail's server could read the files, and the company that makes this AI sees what it opens. So nothing belongs here that nobody else may ever read. The person's other folders in Pail stay closed to both.",
        ]
      : [
          "- Stored: files, their names and the rules are encrypted on the person's own devices before they're sent.",
          f.online
            ? "- Who can open them: the person, what they connected, and Pail's server in the moments an AI on the web or a phone uses this folder, because it's one for those too. So it isn't end-to-end encrypted."
            : "- Who can open them: only the person and what they connected. It's end-to-end encrypted. Pail never has the folder's key, so nobody there can read it.",
          "- What you open: it becomes part of this conversation, so the company that makes this AI sees it, like everything else you read.",
          "- On this computer: a key is kept that opens this folder and nothing else. Programs that run as this user can read that key.",
        ]),
    `- Ending it: the person disconnects ${fits ? "this AI" : "this computer or AI"} at ${site}, under Backups & agents, and it's shut out at once.${fits ? " A connection nobody uses for 90 days ends by itself." : ""}`,
    `More: ${site}/encryption${f.online ? "#online" : ""}`,
  ].join("\n");
}
