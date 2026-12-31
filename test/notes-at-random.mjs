// Not one of the tests, but for when the way notes are put together changes: two
// computers and an owner who write, change and delete at random moments, over a
// connection that drops. Nothing may get lost, and nothing deleted may come back.
//   node build.mjs && node test/notes-at-random.mjs 1 2 3 4
// Without numbers it does nothing.
// Each number is a run of its own, about 30 seconds, all at the same time. What
// went on in one that fails is written to a file. With KEEP_LINE=1 nobody takes out
// the line that's there for Pail. If they do while a computer saves, which version
// they had in front of them is a guess, and something they never saw can go with it.

import { randomInt } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { standIn } from "./stand-in.mjs";

async function round(name) {
  const { pail, run, keys, work, env, openInFolder, close } = await standIn();
  const chance = (p) => Math.random() < p;
  const computer = async (n) => {
    const home = join(work, n);
    await mkdir(join(home, "p"), { recursive: true });
    return { n, cwd: join(home, "p"), options: { env: { ...env, HOME: home, USERPROFILE: home, PAIL_CONFIG_DIR: join(home, "c"), XDG_STATE_HOME: join(home, "s"), PAIL_NOTES_QUIET_MS: "300", PAIL_NOTES_APART_MS: "0", PAIL_UNDO: "off" } } };
  };
  const computers = [await computer("a"), await computer("b")];
  const hook = (c, event, id, more) => run(["hook", "session"], JSON.stringify({ hook_event_name: event, session_id: id, cwd: c.cwd, ...more }), c.options);
  for (const c of computers) {
    await run(["setup"], keys.folderKey, c.options);
    await hook(c, "SessionStart", "x", { source: "startup" });
  }
  const versions = () => [...pail.uploads.values()].filter((u) => u.folder && u.done).map((u) => ({ u, text: openInFolder(u).bytes.toString() }));
  const newest = () => versions().at(-1)?.text ?? "";
  const drop = () => {
    if (!chance(0.15)) return;
    pail.refuse = { status: 503, error: "down", message: "Down for a moment" };
    setTimeout(() => (pail.refuse = null), 300);
  };
  /** The version the owner has in front of them. */
  let inFront;
  pail.onUpload = async (items) => {
    // Only the owner's save says --replace. The page where they write it saves on top of what they saw, and nothing else.
    if (items[0].base === undefined) items[0].base = inFront;
    await pause(randomInt(700));
  };
  pail.onSaved = drop;

  const [sessions, removed, log] = [new Map(), new Set(), []];
  const note = (what) => log.push(`${new Date().toISOString().slice(14)} ${what}`);
  let isOver = false;
  async function talk(c) {
    for (let i = 0; i < 7; i++) {
      const id = `${c.n}s${randomInt(3)}`;
      const n = (sessions.get(id) ?? 0) + 1;
      if (n > 4) continue;
      sessions.set(id, n);
      await hook(c, "UserPromptSubmit", id, { prompt: `Q${id}n${n}.` });
      await hook(c, "Stop", id, { last_assistant_message: `T${id}n${n}.` });
      note(`${id} said ${n}`);
      await pause(randomInt(900));
    }
  }
  async function owner() {
    while (!isOver) {
      await pause(200 + randomInt(800));
      const text = newest();
      inFront = [...pail.uploads].filter(([, u]) => u.folder && u.done).at(-1)?.[0];
      const parts = (text.match(/^## [^]*?(?=^## |<!--)/gm) ?? []).filter((p) => /[QT]\w+n\d\./.test(p));
      if (parts.length === 0) continue;
      const part = parts[randomInt(parts.length)];
      let changed = text.replace(part, chance(0.5) ? "" : part.replace(/[QT]\w+n\d\./g, "(x)"));
      if (!process.env.KEEP_LINE && chance(0.3)) changed = changed.replace(/<!--.*-->/, "");
      await pause(randomInt(400));
      const file = join(work, "edited.md");
      await writeFile(file, changed);
      await run(["put", file, "--as", "notes/p.md", "--replace"], undefined, computers[1].options);
      const its = versions().findLast((v) => v.text === changed);
      if (!its) continue;
      its.u.byAgent = false;
      for (const said of part.match(/[QT]\w+n\d\./g)) removed.add(said);
      note(`the owner took out ${part.match(/[QT]\w+n\d\./g).join(" ")}${changed.includes("<!--") ? "" : " and the line"}`);
    }
  }
  const owning = owner();
  await Promise.all(computers.map(talk));
  isOver = true;
  await owning;
  Object.assign(pail, { onUpload: null, onSaved: null, refuse: null });
  await pause(3_000);
  for (const _ of [1, 2]) {
    for (const c of computers) {
      await hook(c, "Stop", `${c.n}end`, { last_assistant_message: "The end." });
      await hook(c, "SessionEnd", `${c.n}end`);
      await pause(2_500);
    }
  }
  const text = newest();
  const wrong = [...removed].filter((said) => text.includes(said)).map((said) => `${said} came back`);
  for (const [id, n] of sessions) {
    const all = [`T${id}n${n}.`, ...Array.from({ length: n }, (_, i) => `Q${id}n${i + 1}.`)].filter((said) => !removed.has(said));
    for (const said of all) if (text.split(said).length !== 2) wrong.push(`${said} is there ${text.split(said).length - 1} times`);
  }
  console.log(`${name}: ${versions().length} versions, ${removed.size} things removed. ${wrong.join(", ") || "All as it should be."}`);
  if (wrong.length > 0) {
    process.exitCode = 1;
    const file = join(tmpdir(), `notes-at-random-${name}.txt`);
    await writeFile(file, `${log.join("\n")}\n\n${versions().map(({ u, text }, i) => `######## ${i} ${u.byAgent === false ? "OWNER " : ""}${u.at}\n${text}`).join("\n")}`);
    console.log(`  What went on: ${file}`);
  }
  await close();
}
await Promise.all(process.argv.slice(2).map(round));
