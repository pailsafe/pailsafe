// Small files this program keeps for itself, which several copies of it may use at the same moment.

import { createHash } from "node:crypto";
import { chmod, link, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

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

/** Changes whenever somebody writes to a file, whatever its dates are set to afterwards. */
export const stampOf = (info: { size: number; mtimeMs: number; ctimeMs: number }) => `${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
export const isAbsent = (err: unknown) => ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "");
/** What's there: "nothing", or a stamp for a file, or "other" for anything else, or what can't be looked at. */
export async function lookAt(path: string) {
  try {
    const info = await lstat(path);
    return info.isFile() ? stampOf(info) : "other";
  } catch (err) {
    return isAbsent(err) ? "nothing" : "other";
  }
}
/** What `whileStill` calls a file as well for as long as it takes. A program that's stopped halfway leaves it there. */
export const secondNameOf = (path: string) => join(dirname(path), `.pail-${createHash("sha256").update(basename(path)).digest("hex").slice(0, 12)}.tmp`);
/**
 * Replaces or takes away a file, as long as it's still what it was when somebody looked.
 * A program that has it open can keep this waiting for seconds, and save it in that
 * time, so it's looked at again before every try. That program lets go of it right after
 * saving, which can be between a look and a try. So the file has a second name meanwhile:
 * whatever was saved at the last moment is still there by that, and goes back.
 */
export async function whileStill<T>(path: string, was: string, work: () => Promise<T>, changed: () => Error): Promise<T> {
  if ((await lookAt(path)) !== was) throw changed();
  const second = secondNameOf(path);
  const isFile = was.includes(":");
  // From the last time, if the file was still in use when that gave up.
  if (isFile) await rm(second, { force: true }).catch(() => {});
  // Not every disk can do this. Then it's only looked at.
  const hasSecond = isFile && (await link(path, second).then(() => true, () => false));
  const isStill = (stamp: string) => (hasSecond ? withoutChange(stamp) === withoutChange(was) : stamp === was);
  try {
    const done = await patiently(async () => {
      if (!isStill(await lookAt(path))) throw changed();
      return work();
    });
    const last = hasSecond ? await lookAt(second) : was;
    if (last.includes(":") && !isStill(last)) {
      await patiently(() => rename(second, path));
      throw changed();
    }
    return done;
  } finally {
    if (hasSecond) await rm(second, { force: true }).catch(() => {});
  }
}
/** A stamp without the time that also changes when a file gets another name. */
const withoutChange = (stamp: string) => stamp.replace(/:[^:]*$/, "");

/** Replaces the file in one go, so nobody ever reads half of it. Only its owner can read it. With `flush` it's also there after the power goes. */
export async function keep(path: string, text: string, flush = false) {
  const fresh = `${path}.${process.pid}.tmp`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    await writeFile(fresh, text, { mode: 0o600, flush });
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
