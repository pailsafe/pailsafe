// Runs before commands and edits and around every answer, so it has to be quick.
// Before a command, for everyone who hasn't chosen a folder to look after, it only
// reads one small file and stops there. What was asked and answered is handed to a
// program of its own: nobody waits for that, and it's written down also when the
// session ends right after. The rest is in the program in this plugin (src/hook.ts
// and src/notes.ts in https://github.com/pailsafe/pailsafe).

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const config = process.env.PAIL_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "pail");
const what = process.argv.slice(3);

/** Whether the owner chose any folders. If the list is there and can't be read, the program says so. */
function anyFolders() {
  try {
    return JSON.parse(readFileSync(join(config, "protected.json"), "utf8")).length > 0;
  } catch (err) {
    return err.code !== "ENOENT";
  }
}

if (what[0] !== "notes") {
  if (anyFolders()) await import("../pailsafe.mjs");
} else if (!existsSync(join(config, "notes-off"))) {
  if (what[1] === "read") await import("../pailsafe.mjs");
  else {
    const program = fileURLToPath(new URL("../pailsafe.mjs", import.meta.url));
    const apart = spawn(process.execPath, [program, "hook", "notes"], { detached: true, windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
    apart.on("error", () => {});
    apart.stdin.on("error", () => {});
    apart.stdin.end(readFileSync(0), () => apart.unref());
  }
}
