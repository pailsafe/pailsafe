// The rules a person wrote for all of their AIs (about.ts), on this computer. The plugin
// gives them to each session when it starts. Others ask with a tool. They're kept here as
// they last were, so a session without a connection has them too.

import { rm } from "node:fs/promises";
import { join } from "node:path";
import { NO_RULES, sayAbout, sayRules, type OwnRules } from "./about";
import { createFolderClient, parseFolderKey } from "./ai-folder";
import { folderKey, server, stateDir, uploadToken } from "./config";
import { keep, kept } from "./keep";
import { PailApiError } from "./upload";

/** As long as somebody who asked waits. */
const ASKED_PATIENCE_MS = 20_000;
/** As long as something waits that they come along with. */
const START_PATIENCE_MS = 4_000;

async function askAbout(key: string, patience: number) {
  const at = join(stateDir(), "own-rules", parseFolderKey(key).libraryId);
  const facts = await createFolderClient({ baseUrl: server(), folderKey: key }).about(AbortSignal.timeout(patience));
  // Not being able to keep them is no reason not to have them now.
  await (facts.rules ? keep(at, JSON.stringify(facts.rules)) : rm(at, { force: true })).catch(() => {});
  return facts;
}

/** As they are now. If Pail can't be reached, as they last were. Null if there are none. */
async function rulesNow(ai: string, patience: number): Promise<OwnRules | null> {
  const key = await folderKey(ai);
  try {
    return (await askAbout(key, patience)).rules;
  } catch (err) {
    const at = join(stateDir(), "own-rules", parseFolderKey(key).libraryId);
    // Its owner ended the connection, so what came with it is over.
    if (err instanceof PailApiError && [401, 403].includes(err.status)) await rm(at, { force: true });
    if (err instanceof PailApiError && err.status < 500) throw err;
    const last = await kept(at).catch(() => null);
    if (!last) throw err;
    const { text, at: changed } = JSON.parse(last) as { text: string; at: string };
    return { text, at: new Date(changed) };
  }
}

/** For the tool and the command. `ai`: whose connection. */
export const readRules = async (ai = "") => {
  const rules = await rulesNow(ai, ASKED_PATIENCE_MS);
  return rules ? sayRules(rules) : NO_RULES;
};

/** Where nobody asked, such as at the start of a session: nothing if there are none, or they can't be had. */
export const rulesUnasked = (ai: string) =>
  rulesNow(ai, START_PATIENCE_MS).then(
    (rules) => (rules ? sayRules(rules) : undefined),
    () => undefined,
  );

/** Which account and folder this computer, or this AI, is connected to, and how that's kept safe. */
export async function about(ai = "") {
  const [facts, hasBackups] = await Promise.all([
    folderKey(ai).then((key) => askAbout(key, ASKED_PATIENCE_MS)),
    uploadToken().then(
      () => true,
      () => false,
    ),
  ]);
  return sayAbout(facts, { site: server(), hasBackups });
}
