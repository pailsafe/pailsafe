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

/**
 * What a repository's own settings could make Git start is turned off: a program that's
 * told what has changed, one that checks signatures, its hooks, and whatever fetches what
 * isn't there yet. Those settings aren't cloned, but they can be in a folder somebody sent.
 */
const OFF = ["core.fsmonitor=false", "core.hooksPath=/dev/null", "log.showSignature=false", "protocol.allow=never", ...["ext", "file", "git", "http", "https", "ssh"].map((p) => `protocol.${p}.allow=never`)].flatMap((s) => ["-c", s]);
const QUIET = { LC_ALL: "C", GIT_ALLOW_PROTOCOL: "none", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" };

/** For what compares files with what's committed: programs the repository's own settings have the files go through. */
export async function withoutFilters(folder: string): Promise<string[] | null> {
  const said = await git(folder, ["config", "--includes", "--show-scope", "--name-only", "-z", "--get-regexp", "^filter\\..*\\.(clean|smudge|process|required)$"]);
  // 1 is that there are none.
  if (said.code !== 0 && said.code !== 1) return null;
  const all = said.out.split("\0");
  const own = all.flatMap((scope, i) => (i % 2 === 0 && /^(local|worktree)$/.test(scope) ? [all[i + 1]!] : []));
  // Git takes everything up to the first = for the name.
  if (own.some((name) => name.includes("="))) return null;
  return own.flatMap((name) => ["-c", `${name}=${/\.required$/i.test(name) ? "false" : ""}`]);
}

/** Runs Git in a folder. */
export async function git(folder: string, args: string[], { timeout = 5_000, maxBuffer = 4 * 1024 * 1024, input }: { timeout?: number; maxBuffer?: number; input?: string } = {}): Promise<GitSaid> {
  const at = await findGit();
  if (!at) return { out: "", code: null, trouble: "no Git" };
  return new Promise((done) => {
    const child = execFile(at, ["--no-optional-locks", ...OFF, "-c", "core.quotepath=false", "-C", folder, ...args], { timeout, maxBuffer, windowsHide: true, env: { ...process.env, ...QUIET } }, (err, out, said) => {
      if (!err) return done({ out, code: 0, trouble: null });
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return done({ out: "", code: null, trouble: "no Git" });
      if (err.killed) return done({ out, code: null, trouble: "too slow" });
      done({ out, code: typeof err.code === "number" ? err.code : null, trouble: /not a git repository/i.test(said) ? "none" : /dubious ownership/i.test(said) ? "not trusted" : "failed" });
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
  });
}
