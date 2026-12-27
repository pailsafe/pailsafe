// What a command could delete that there's no copy of (commands.mjs): asked about
// when it does, and not when it doesn't. The same on Windows and elsewhere, wherever
// this runs, because it only reads the commands.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { settings } from "./commands.mjs";

let folder;
const on = {};
before(async () => {
  folder = await mkdtemp(join(tmpdir(), "pailsafe-deletes-"));
  for (const [system, platform] of [["windows", "win32"], ["linux", "linux"]]) {
    const outfile = join(folder, `${system}.mjs`);
    await build({ entryPoints: [fileURLToPath(new URL("../src/threat.ts", import.meta.url))], bundle: true, platform: "node", format: "esm", outfile, define: { "process.platform": JSON.stringify(platform) }, logLevel: "error" });
    on[system] = (await import(pathToFileURL(outfile).href)).threatened;
  }
});
after(() => rm(folder, { recursive: true, force: true }));

const asked = (command, { system, shell, folder: root, at, uncopied, ignored = true }) => {
  const sep = system === "windows" ? "\\" : "/";
  const all = uncopied.split(",").map((name) => ({ path: root + sep + name.replaceAll("/", sep), isFolder: !name.includes(".sqlite"), isIgnored: ignored }));
  return on[system](command, at, all, shell).map((u) => u.path.slice(root.length + 1).replaceAll("\\", "/")).join(",");
};

test("a command that could delete something there's no copy of is asked about, and no other", () => {
  const wrong = settings.flatMap((s) => s.commands.map(([what, command]) => ({ command, where: `${s.system}, ${s.shell}, in ${s.at}, no copy of ${s.uncopied}`, "should ask about": what, "asks about": asked(command, s) }))).filter((r) => r["should ask about"] !== r["asks about"]);
  assert.deepEqual(wrong, []);
  assert.ok(settings.reduce((n, s) => n + s.commands.length, 0) > 1_000);
});

test("what Git doesn't ignore goes with a plain git clean, and what it does stays", () => {
  const clean = (command, isIgnored) => on.linux(command, "/p", [{ path: "/p/data", isFolder: true, isIgnored }]).length;
  assert.deepEqual([clean("git clean -fd", false), clean("git clean -fd", true), clean("git clean -fdX", false), clean("git clean -fdX", true), clean("git clean -fdx", false)], [1, 0, 0, 1, 1]);
  // Nor does it ever delete its own history, only that of a project inside this one, when it's told twice.
  const history = (command) => on.linux(command, "/p", [{ path: "/p/.git", isFolder: true }, { path: "/p/inside/.git", isFolder: true }]).map((u) => u.path);
  assert.deepEqual([history("git clean -fdx"), history("git clean -ffdx")], [[], ["/p/inside/.git"]]);
});

test("a very long command, or one that's made to be hard, takes no time and stops nothing", () => {
  const all = Array.from({ length: 200 }, (_, i) => ({ path: `/p/packages/${"a".repeat(60)}${i}/.git`, isFolder: true }));
  const hard = {
    "many files": `rm -rf ${Array.from({ length: 2000 }, (_, i) => `packages/p/f${i}.ts`).join(" ")}`,
    "many commands": Array.from({ length: 2000 }, (_, i) => `rm -rf packages/x/f${i}`).join("\n"),
    "many wildcards": `rm -rf packages/${"*a".repeat(30)}b`,
    "one long name": `rm -rf ${"a".repeat(1e6)}`,
    "a big file in the command": `cat > x <<'EOF'\n${"use git and find here\n".repeat(30_000)}EOF\nrm x`,
    "brackets in brackets": `rm -rf ${"$(".repeat(2e4)}`,
    "choices in choices": `rm -rf packages/x${"{a,b}".repeat(40)}/y`,
    "a long text in Python": `python3 - <<'E'\nimport os\nprint("a",\n${Array.from({ length: 60 }, (_, i) => `            "line ${i} of the help"`).join("\n")}\n  x)\nos.remove("x")\nE`,
    "names in code": `node -e 'const fs=require("fs"); ${Array.from({ length: 300 }, (_, i) => `const a${i + 1}=a${i}+a${i};`).join(" ")} fs.rmSync(a300)'`,
    "a name that's added to": `node -e 'const fs=require("fs"); let a="x"; ${"a=a+a+b; b=a+b;".repeat(300)} fs.rmSync(a)'`,
    "a pattern full of signs": `find . -regex '${"\\\\.".repeat(60)}[(' -delete`,
    "choices in a pattern": `find . -regex '${"(a|b)".repeat(40)}' -delete`,
    "deep in brackets": `${"( ".repeat(200)}rm -rf packages${" )".repeat(200)}`,
    "a name twice as long each time": `a=xxxxxxxxxxxxxxxx; ${Array.from({ length: 40 }, () => 'a="$a$a";').join(" ")} rm -rf "src/$a"`,
    "a list twice as long each time": `a=(x y); ${Array.from({ length: 40 }, () => 'a+=("${a[@]}" "${a[@]}");').join(" ")} rm -rf "\${a[@]}"`,
    "a function that calls itself": "f() { f; f; rm -rf src; }; f",
    "loops in loops": `${Array.from({ length: 12 }, (_, i) => `for x${i} in a b c d e f g h; do`).join(" ")} rm -rf src/$x0/$x1/$x2/$x3 ${"; done".repeat(12)}`,
    "names in names": `a=x; ${Array.from({ length: 40 }, () => "a=$a$a;").join(" ")} rm -rf src/$a`,
  };
  const slow = [];
  for (const [what, command] of Object.entries(hard)) {
    const from = performance.now();
    try {
      on.linux(command, "/p", all);
    } catch (err) {
      // Too deep to follow. The owner is asked about everything then (hook.ts).
      assert.ok(err instanceof RangeError, String(err));
    }
    if (performance.now() - from > 5_000) slow.push(`${what}: ${Math.round(performance.now() - from)} ms`);
    if (process.env.SHOW_TIMES) console.log(what, Math.round(performance.now() - from), "ms");
  }
  assert.deepEqual(slow, []);
});
