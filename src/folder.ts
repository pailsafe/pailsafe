// Reading a folder the way a backup wants it: every file, minus what nobody
// would want kept.

import { readdir, realpath, stat } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";

/** Folders nobody wants backed up, and Obsidian's per-window state, which changes on every click. */
export const SKIP_DIRS = new Set([".git", ".hg", ".svn", "node_modules", ".trash", ".Trash", ".Trashes", "@eaDir", ".Spotlight-V100", ".fseventsd", "$RECYCLE.BIN"]);
const SKIP_FILES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);
export const skipFile = (rel: string) => SKIP_FILES.has(basename(rel)) || /^\.obsidian\/workspace(-mobile)?\.json$/.test(rel) || /~$|\.(tmp|swp|part|crdownload)$/i.test(rel);

export interface SyncedFile {
  /** Relative to the folder, with forward slashes: the file's name in Pail. */
  path: string;
  absolute: string;
  size: number;
  modifiedAt: Date;
  /** Changes whenever the file is written to, whatever its dates are set to afterwards: enough to know it's as it was without reading it. */
  stamp: string;
  /** Its permissions, where the project was read (project.ts). */
  mode?: number;
}

export const toPosix = (p: string) => p.split(sep).join("/");

/** Runs `fn` over the items, a few at a time. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, i: number) => Promise<R>) {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!, i);
      }
    }),
  );
  return out;
}

/**
 * Every file under the folder, minus what nobody would want. A folder that
 * can't be opened (Windows keeps a few such links inside Documents) stops the
 * scan, unless `onUnreadable` is there to be told about it.
 */
export async function scanFolder(dir: string, onUnreadable?: (path: string, reason: string) => void): Promise<SyncedFile[]> {
  const root = resolve(dir);
  const found: SyncedFile[] = [];
  // Links are followed, so a link back up the tree would go round for ever.
  const visited = new Set<string>();
  const visit = async (path: string) => {
    const info = await stat(path).catch(() => null);
    if (!info) return;
    if (info.isDirectory()) {
      if (path !== root && SKIP_DIRS.has(basename(path))) return;
      try {
        const real = await realpath(path);
        if (visited.has(real)) return;
        visited.add(real);
        for (const entry of (await readdir(path)).sort()) await visit(join(path, entry));
      } catch (err) {
        if (!onUnreadable) throw err;
        onUnreadable(toPosix(relative(root, path)) || ".", err instanceof Error ? err.message : String(err));
      }
    } else if (info.isFile() && info.size > 0) {
      const rel = toPosix(relative(root, path));
      if (!skipFile(rel)) found.push({ path: rel, absolute: path, size: info.size, modifiedAt: info.mtime, stamp: `${info.size}:${info.mtimeMs}:${info.ctimeMs}` });
    }
  };
  await visit(root);
  return found;
}

