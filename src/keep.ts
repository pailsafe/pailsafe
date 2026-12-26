// Small files this program keeps for itself, which several copies of it may use at the same moment.

import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const IN_USE = ["EPERM", "EACCES", "EBUSY"];

/**
 * Windows refuses to replace, remove or open a file in the moment another
 * program has it open or is replacing it. That passes, so try again. Mostly
 * straight away: programs that wait are all woken on the same tick of its clock,
 * and would only be in each other's way again.
 */
export async function patiently<T>(work: () => Promise<T>): Promise<T> {
  const until = Date.now() + 5_000;
  for (let tries = 1; ; tries++) {
    try {
      return await work();
    } catch (err) {
      const { code = "" } = err as NodeJS.ErrnoException;
      if (process.platform !== "win32" || !IN_USE.includes(code) || Date.now() > until) throw err;
      if (tries % 20 === 0) await pause(10 + Math.random() * 30);
    }
  }
}

/** Replaces the file in one go, so nobody ever reads half of it. Only its owner can read it. */
export async function keep(path: string, text: string) {
  const fresh = `${path}.${process.pid}.tmp`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    await writeFile(fresh, text, { mode: 0o600 });
    await chmod(fresh, 0o600);
    await patiently(() => rename(fresh, path));
  } catch (err) {
    await rm(fresh, { force: true }).catch(() => {});
    throw err;
  }
}

/** What's in it, or null if there's no such file. One that is there but can't be read is an error: taking it for empty would lose what's in it. */
export async function kept(path: string): Promise<string | null> {
  try {
    return await patiently(() => readFile(path, "utf8"));
  } catch (err) {
    if (["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) return null;
    throw err;
  }
}
