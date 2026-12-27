// Working in the AI folder from this computer: what the tools and the commands do.

import { createWriteStream } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createFolderClient, newest, type FolderClient, type FolderFile, type FolderSource } from "./ai-folder";
import { folderKey, Problem, server } from "./config";
import { concat, contentHashOf } from "./crypto";
import { mapLimit } from "./folder";
import { readProject } from "./project";
import { allRules } from "./rules";
import { contentHash, MAX_FILE_BYTES, readChunks, stops, withSteadyCopy } from "./save";
import { FileChangedError, safePath } from "./upload";

/** Most text to hand over at once: about 15,000 tokens. */
const MAX_TEXT = 60_000;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
/** Beyond this it isn't worth fetching just to look at it. */
const MAX_LOOK_BYTES = 8 * 1024 * 1024;

export const home = (path: string) => (path === "~" || /^~[\\/]/.test(path) ? join(homedir(), path.slice(1)) : path);
export const plural = (n: number, what = "file") => `${n.toLocaleString("en")} ${what}${n === 1 ? "" : "s"}`;
export const utc = (at: Date) => `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
export const size = (bytes: number) => {
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let n = bytes;
  let u = 0;
  while (n >= 1024 && u < units.length - 1) [n, u] = [n / 1024, u + 1];
  return `${u === 0 || n >= 100 ? Math.round(n) : n.toFixed(1)} ${units[u]}`;
};
const saidBy = (f: FolderFile) => (f.by ? `saved by ${f.by}` : "added by the person");

/**
 * A name from the folder as this computer can have it. On Windows a colon would
 * write into another file, some names are devices, and dots or spaces at the end vanish.
 */
function localName(name: string) {
  if (process.platform !== "win32") return name;
  const plain = name.replace(/[<>:"|?*\\/\u0000-\u001f]/g, "_").replace(/[. ]+$/, "") || "_";
  return /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\.|$)/i.test(plain) ? `_${plain}` : plain;
}

function imageType(bytes: Uint8Array) {
  const starts = (...b: number[]) => b.every((x, i) => bytes[i] === x);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0x52, 0x49, 0x46, 0x46) && String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP") return "image/webp";
  return null;
}

/** The file as text, or null if it isn't any. */
function asText(bytes: Uint8Array) {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

const KEPT_CHANGING = "It kept changing while it was being saved. If it's a database, save an export of it instead.";

export type Shown = { about: string } & ({ text: string } | { image: { data: string; type: string } } | { neither: true });

/**
 * One AI's (or one command's) time in the folder. It remembers which version of
 * each file was opened, so nobody saves over work they haven't seen: with
 * several AIs in one folder, that's how one would undo another's.
 */
export function openFolder(by: () => string) {
  const seen = new Map<string, string>();
  const client = async () => createFolderClient({ baseUrl: server(), folderKey: await folderKey() });

  const find = async (path: string, version?: string) => {
    const wanted = safePath(path) ?? "";
    const folder = await client();
    const all = await folder.list();
    const versions = all.filter((f) => f.path === wanted);
    const file = version ? versions.find((f) => f.id === version) : versions[0];
    if (!file) {
      if (versions.length > 0) throw new Problem(`${wanted} has no version ${version}. List it with its versions to see which there are.`);
      const near = newest(all).filter((f) => basename(f.path).toLowerCase() === basename(wanted).toLowerCase());
      throw new Problem(`There's no ${wanted || "file by that name"} in the folder.${near.length ? ` Did you mean ${near.map((f) => f.path).slice(0, 5).join(" or ")}?` : ""}`);
    }
    if (file.archived) throw new Problem(`${wanted} is in deep archive. Its owner has to bring it back up in Pail first, which takes hours.`);
    return { folder, file, isNewest: file === versions[0] };
  };
  /** Encrypts and saves a file that's on this computer. Its id there, or null if it kept changing. */
  const sendLocal = async (folder: FolderClient, path: string, local: { path: string; size: number; hash: string; modifiedAt: Date }) => {
    const send = (from: Pick<FolderSource, "open" | "bytes" | "contentHash">) => folder.save({ ...from, path, by: by(), modifiedAt: local.modifiedAt });
    try {
      return await send({ bytes: local.size, contentHash: local.hash, open: () => readChunks(local.path) });
    } catch (err) {
      if (!(err instanceof FileChangedError)) throw err;
      return withSteadyCopy(local.path, (copy) => send({ bytes: copy.size, contentHash: copy.hash, open: () => readChunks(copy.path) }));
    }
  };
  const about = (f: FolderFile, isNewest: boolean) => `${f.path}, ${size(f.bytes)}, ${saidBy(f)} on ${utc(f.savedAt)}${isNewest ? "" : " (an earlier version)"}`;

  /** A whole folder from this computer. What's there already and the same isn't sent again, so one that was cut short can be run again. */
  const saveAll = async (local: string, target: string, replace: boolean) => {
    const { files, leftOut, unreadable, links } = await readProject(local, await allRules());
    const failed = [
      ...unreadable.map((u) => `${u.path}: ${u.reason}`),
      ...leftOut.filter((l) => l.why === "undecided").map((l) => `${l.path}: it's big, and Git ignores it or couldn't say. To save it all the same, put it by itself`),
    ];
    const again = [...leftOut.filter((l) => l.why !== "undecided").map((l) => l.path), ...links.map((l) => `${l.path} (a link to ${l.to})`)];
    if (files.length === 0 && failed.length === 0) throw new Problem(`There's nothing to save in ${local}${again.length ? `: ${again.slice(0, 10).join(", ")} ${again.length === 1 ? "is" : "are"} left out, because a tool can make it again or a rule says so` : ""}.`);
    const folder = await client();
    const there = new Map(newest(await folder.list()).map((f) => [f.path, f]));
    const differ: string[] = [];
    let [saved, bytes, same] = [0, 0, 0];
    let stopped: Error | null = null;
    /** Two names can come out the same: Pail leaves out spaces around one. */
    const taken = new Map<string, string>();
    await mapLimit(files, 4, async (f) => {
      if (stopped) return;
      const path = safePath(`${target}/${f.path}`)!;
      if (taken.has(path)) return void failed.push(`${f.path}: it would have the same name there as ${taken.get(path)}`);
      taken.set(path, f.path);
      const before = there.get(path);
      try {
        const hash = await contentHash(f.absolute);
        if (before?.contentHash === hash) return void same++;
        if (before && !replace && seen.get(path) !== before.id) return void differ.push(path);
        const id = await sendLocal(folder, path, { path: f.absolute, size: f.size, hash, modifiedAt: f.modifiedAt });
        if (!id) return void failed.push(`${f.path}: ${KEPT_CHANGING}`);
        seen.set(path, id);
        saved++;
        bytes += f.size;
      } catch (err) {
        if (stops(err)) stopped = err;
        else failed.push(`${f.path}: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    const some = (paths: string[]) => `${paths.slice(0, 10).join("\n")}${paths.length > 10 ? `\nand ${paths.length - 10} more` : ""}`;
    const said = [
      `Saved ${plural(saved)} in ${target}, ${size(bytes)}.${same ? ` ${plural(same)} ${same === 1 ? "was" : "were"} there already.` : ""}`,
      ...(again.length ? [`Left out: ${again.slice(0, 10).join(", ")}${again.length > 10 ? ` and ${again.length - 10} more` : ""}.`] : []),
      ...(differ.length ? [`${plural(differ.length)} left alone, because there's a different one in the folder. Save with replace to put yours in its place; the earlier version is kept.\n${some(differ)}`] : []),
      ...(failed.length ? [`${plural(failed.length)} NOT saved:\n${some(failed)}`] : []),
      ...(stopped ? [`Then it stopped: ${(stopped as Error).message} Run it again to save the rest: what's there isn't sent twice.`] : []),
    ].join("\n");
    if (failed.length || stopped) throw new Problem(said);
    return said;
  };

  return {
    async list({ within, name, versions = false }: { within?: string; name?: string; versions?: boolean } = {}) {
      const all = await (await client()).list();
      const inside = safePath(within ?? "");
      const shown = (versions ? all : newest(all)).filter((f) => (!inside || f.path === inside || f.path.startsWith(`${inside}/`)) && (!name || f.path.toLowerCase().includes(name.toLowerCase())));
      if (all.length === 0) return "The folder is empty.";
      if (shown.length === 0) return `Nothing matches. There ${newest(all).length === 1 ? "is" : "are"} ${plural(newest(all).length)} in the folder.`;
      const lines = shown.slice(0, 200).map((f) => `${f.path}  ${size(f.bytes)}, ${saidBy(f)} on ${utc(f.savedAt)}${versions ? `, version ${f.id}` : ""}${f.archived ? ", in deep archive" : ""}`);
      if (shown.length > lines.length) lines.push(`and ${shown.length - lines.length} more. Ask for part of a name, or a folder, to see fewer.`);
      return `${versions ? plural(shown.length, "version") : plural(shown.length)}, newest first:\n${lines.join("\n")}`;
    },

    async show(path: string, version?: string): Promise<Shown> {
      const { folder, file, isNewest } = await find(path, version);
      const what = about(file, isNewest);
      if (file.bytes > MAX_LOOK_BYTES) return { about: `${what}. It's too big to show: download it instead.`, neither: true };
      const parts: Uint8Array[] = [];
      for await (const chunk of (await folder.open(file)) as unknown as AsyncIterable<Uint8Array>) parts.push(chunk);
      const bytes = concat(parts);
      const image = imageType(bytes);
      const text = image ? null : asText(bytes);
      if (image ? bytes.length > MAX_IMAGE_BYTES : text === null) return { about: `${what}. It isn't text${image ? " and is too big to show" : ""}: download it to use it.`, neither: true };
      if (text !== null && text.length > MAX_TEXT) return { about: `${what}. Only its first ${MAX_TEXT.toLocaleString("en")} characters of ${text.length.toLocaleString("en")} are here: download it for the rest.`, text: text.slice(0, MAX_TEXT) };
      if (isNewest) seen.set(file.path, file.id);
      return image ? { about: what, image: { data: Buffer.from(bytes).toString("base64"), type: image } } : { about: what, text: text! };
    },

    /** The newest version as it is, for a command whose output goes into another. */
    async bytes(path: string) {
      const { folder, file } = await find(path);
      return Readable.fromWeb((await folder.open(file)) as import("node:stream/web").ReadableStream);
    },

    /** Writes a new file on this computer. Never over one that's there. */
    async download(path: string, to: string, version?: string) {
      const { folder, file, isNewest } = await find(path, version);
      let target = resolve(home(to));
      if ((await stat(target).catch(() => null))?.isDirectory()) target = join(target, localName(basename(file.path)));
      else if (localName(basename(target)) !== basename(target)) throw new Problem(`Windows can't have a file called ${basename(target)}. Choose another name.`);
      if (await stat(target).catch(() => null)) throw new Problem(`There's already something at ${target}. Choose another name.`);
      if (!(await stat(dirname(target)).catch(() => null))?.isDirectory()) throw new Problem(`There's no folder ${dirname(target)}.`);
      const stream = await folder.open(file);
      try {
        await pipeline(Readable.fromWeb(stream as import("node:stream/web").ReadableStream), createWriteStream(target, { flags: "wx" }));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") await rm(target, { force: true });
        throw err;
      }
      if (isNewest) seen.set(file.path, file.id);
      return `${about(file, isNewest)}. It's now at ${target}.`;
    },

    async save({ path, text, file, replace = false }: { path?: string; text?: string; file?: string; replace?: boolean }) {
      if ((text === undefined) === (file === undefined)) throw new Problem("Give either the text to save or a file on this computer, not both.");
      const local = file === undefined ? null : resolve(home(file));
      const target = safePath(path ?? (local ? basename(local) : ""));
      if (!target) throw new Problem("What should it be called? Give a path, like plans/launch.md");
      const info = local ? await stat(local).catch(() => null) : null;
      if (local && info?.isDirectory()) return saveAll(local, target, replace);
      if (local && !info?.isFile()) throw new Problem(`There's no file at ${local}.`);

      const folder = await client();
      const all = await folder.list();
      const before = all.filter((f) => f.path === target);
      const [latest] = before;

      const bytes = text === undefined ? null : new TextEncoder().encode(text);
      if ((bytes?.length ?? info!.size) === 0) throw new Problem("It's empty, so there's nothing to save.");
      if (info && info.size > MAX_FILE_BYTES) throw new Problem("It's too big for Pail.");
      const hash = bytes ? await contentHashOf(bytes) : await contentHash(local!);
      if (latest?.contentHash === hash) {
        seen.set(target, latest.id);
        return `${target} is already saved, exactly like this.`;
      }
      if (latest && !replace && seen.get(target) !== latest.id) {
        throw new Problem(`${target} is already in the folder, ${saidBy(latest)} on ${utc(latest.savedAt)}, and you haven't opened that version. Open it first so nothing in it is lost, or save with replace if you mean to put yours in its place.`);
      }

      const id = bytes
        ? await folder.save({ path: target, by: by(), modifiedAt: new Date(), bytes: bytes.length, contentHash: hash, open: () => new Blob([bytes as BlobPart]).stream() as ReadableStream<Uint8Array> })
        : await sendLocal(folder, target, { path: local!, size: info!.size, hash, modifiedAt: info!.mtime });
      if (!id) throw new Problem(KEPT_CHANGING);
      seen.set(target, id);
      const known = new Set([id, ...before.map((f) => f.id)]);
      const meanwhile = (await folder.list()).find((f) => f.path === target && !known.has(f.id));
      return [
        `Saved ${target}, ${size(bytes?.length ?? info!.size)}.${latest ? " The version before it is kept too." : ""}`,
        ...(meanwhile ? [`${meanwhile.by ?? "Someone"} saved the same file at the same moment. Both are kept, as versions: open ${meanwhile.id} to see theirs, and put the two together if they differ.`] : []),
      ].join("\n");
    },
  };
}

export type OpenFolder = ReturnType<typeof openFolder>;
