// Runs before commands and edits, so it has to be quick for everyone who hasn't
// chosen a folder to look after: it only reads one small file, and stops there.
// With a folder chosen, the program in this plugin does the rest (src/hook.ts in
// https://github.com/pailsafe/pailsafe).

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const config = process.env.PAIL_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "pail");
let any = true;
try {
  any = JSON.parse(readFileSync(join(config, "protected.json"), "utf8")).length > 0;
} catch (err) {
  // None chosen yet. If it's there and can't be read, the program says so.
  if (err.code === "ENOENT") any = false;
}
if (any) await import("../pailsafe.mjs");
