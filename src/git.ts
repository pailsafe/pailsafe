// Asking Git about a project, without letting the project have a say in what runs.

import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

/** On Windows a program that's asked for by its name is looked for in the current folder first, and a project can have a git.exe of its own in there. */
let program: Promise<string> | undefined;
const findGit = () =>
  (program ??= (async () => {
    if (process.platform !== "win32") return "git";
    for (const dir of (process.env.PATH ?? process.env.Path ?? "").split(";").map((d) => d.replace(/^"|"$/g, ""))) {
      if (!isAbsolute(dir)) continue;
      const at = join(dir, "git.exe");
      if (await access(at).then(() => true, () => false)) return at;
    }
    return "";
  })());

export interface GitSaid {
  out: string;
  /** What it ended with. Null if it didn't get to run, or to the end. */
  code: number | null;
  /** Why there's no answer. "none": this isn't in a repository. */
  trouble: "none" | "no Git" | "too slow" | "not trusted" | "failed" | null;
}

/** Runs Git in a folder. What a repository's own settings could make it start is turned off. */
export async function git(folder: string, args: string[], { timeout = 5_000, maxBuffer = 4 * 1024 * 1024, input }: { timeout?: number; maxBuffer?: number; input?: string } = {}): Promise<GitSaid> {
  const at = await findGit();
  if (!at) return { out: "", code: null, trouble: "no Git" };
  return new Promise((done) => {
    const child = execFile(at, ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.quotepath=false", "-C", folder, ...args], { timeout, maxBuffer, windowsHide: true, env: { ...process.env, LC_ALL: "C" } }, (err, out, said) => {
      if (!err) return done({ out, code: 0, trouble: null });
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return done({ out: "", code: null, trouble: "no Git" });
      if (err.killed) return done({ out, code: null, trouble: "too slow" });
      done({ out, code: typeof err.code === "number" ? err.code : null, trouble: /not a git repository/i.test(said) ? "none" : /dubious ownership/i.test(said) ? "not trusted" : "failed" });
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
  });
}
