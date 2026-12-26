// Runs before commands and edits, so it has to be quick for everyone who hasn't
// chosen a folder to look after: it only reads one small file, and stops there.
// With a folder chosen, the program in this plugin does the rest (src/hook.ts in
// https://github.com/pailsafe/pailsafe).

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const config = process.env.PAIL_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "pail");
let chosen = [];
try {
  chosen = JSON.parse(readFileSync(join(config, "protected.json"), "utf8"));
} catch {
  // None chosen yet.
}
if (chosen.length > 0) await import("../pailsafe.mjs");
