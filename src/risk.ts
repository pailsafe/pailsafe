// How much a command could matter to files, from a quick look at its words. The
// plugin asks this before every command there is, so it's in a file of its own that
// loads in no time (build.mjs puts it next to guard.mjs).

/** Commands whose point is to delete, move or overwrite. Too many is fine: one that isn't costs a quick check. With two, the second has to come after the first. */
const DESTRUCTIVE: [RegExp, RegExp?][] = [
  [/(^|[\s;&|(){}`"'/\\])(rm|rmdir|unlink|shred|trash|trash-put|mv|dd|truncate|del|erase|rd|ri|move|mi|ren|rni|rimraf|del-cli)(\.exe)?(?=$|[\s;&|)"'`])/i],
  [/\b(remove|move|rename|clear)-(item|content)\b/i],
  [/\bfind\b/i, /\s-(delete|exec|execdir|ok|okdir)\b/i],
  [/\bxargs\b/i],
  [/\brsync\b/i, /--(del|remove-source)/i],
  [/\brobocopy\b/i, /\/(mir|purge|mov|move)\b/i],
  [/\brclone\s+(sync|move|delete|purge)/i],
  [/\baws\b/i, /\bs3\s+sync\b[^]*--delete/i],
  [/\bg(sutil|cloud)\b/i, /\brsync\b[^]*\s-(\w*d|-delete)/i],
  [/\bgit\b/i, /\b(clean|reset|checkout|restore|switch|stash|rm|worktree)\b/i],
  [/\b(sed|perl|ruby)\b/, /\s-\w*i/],
  [/\b(rmtree|rmSync|rmdirSync|unlinkSync|removeSync|removedirs|remove_dir_all|remove_file|RemoveAll|emptyDir(Sync)?|rm_rf|rm_r|rm_f|os\.remove|fs\.rm|shutil\.move)\b|(\.|::)(unlink|delete)\(|\brm\(/i],
];
const isDestructive = (command: string) =>
  DESTRUCTIVE.some(([first, then]) => {
    const m = first.exec(command);
    return m !== null && (!then || then.test(command.slice(m.index)));
  });
const READS = new Set("ls dir cat type head tail less more wc grep egrep fgrep rg ag find fd tree pwd cd echo printf date whoami which where file stat du df ps uname true sleep get-childitem get-content select-string get-item test-path get-location measure-object".split(" "));

/** How a command could matter to files: not at all, maybe, or by its nature. */
export function risk(command: string): "none" | "some" | "high" {
  if (isDestructive(command)) return "high";
  const parts = command.split(/[;&|\n]+/).map((p) => p.trim()).filter(Boolean);
  return !command.includes(">") && parts.every((p) => READS.has(p.split(/\s/)[0]!.toLowerCase())) ? "none" : "some";
}

/** What an AI's program says it's about to do, however it puts that. */
export interface Asked {
  tool_name?: string;
  tool_input?: { command?: unknown; file_path?: unknown; notebook_path?: unknown };
}

/** The files it's about to write, and the command it's about to run. One or the other. */
export function nextStep({ tool_name: tool, tool_input: given = {} }: Asked): { files: string[]; command: string; isPowerShell: boolean } {
  const command = Array.isArray(given.command) ? given.command.join(" ") : typeof given.command === "string" ? given.command : "";
  // Codex writes files with a patch, which names each of them on a line of its own.
  if (tool === "apply_patch") return { files: [...command.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$/gm)].map((m) => m[1]!), command: "", isPowerShell: false };
  const file = given.file_path ?? given.notebook_path;
  return { files: typeof file === "string" ? [file] : [], command: typeof file === "string" ? "" : command, isPowerShell: tool === "PowerShell" };
}
