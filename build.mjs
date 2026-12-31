// Builds dist/: the program as one file that needs only Node, and everything the
// npm package and the MCP registry want with it. The plugin for Claude Code and Codex gets the program too. The same source gives the same
// file, byte for byte, on any computer, so anyone can check that the program they
// were given is this code (README.md, "Check it yourself").
//   node build.mjs [folder that should get the program and the licences too]

import { build } from "esbuild";
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "dist");
const read = (path) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");
const pkg = JSON.parse(read(join(here, "package.json")));
if (pkg.description.length > 100) throw new Error("The MCP registry takes descriptions of up to 100 characters");

const result = await build({
  absWorkingDir: here,
  entryPoints: ["src/pailsafe.ts"],
  bundle: true,
  write: false,
  metafile: true,
  platform: "node",
  format: "esm",
  target: "node22",
  charset: "utf8",
  define: { PAILSAFE_VERSION: JSON.stringify(pkg.version) },
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
});
// esbuild notes where each package was on this disk, which depends on what installed it.
const code = result.outputFiles[0].text.replace(/(?:\.\.\/)*node_modules\/(?:\.pnpm\/[^/\s"]+\/node_modules\/)?/g, "node_modules/");

// The licences of everything that ended up in the file.
const roots = new Set();
for (const [input, { bytesInOutput }] of Object.entries(Object.values(result.metafile.outputs)[0].inputs)) {
  const at = input.lastIndexOf("node_modules/");
  if (at < 0 || bytesInOutput === 0) continue;
  const [scope, name] = input.slice(at + "node_modules/".length).split("/");
  roots.add(join(here, input.slice(0, at), "node_modules", scope.startsWith("@") ? join(scope, name) : scope));
}
const licences = [...roots]
  .map((root) => {
    const { name, version, license } = JSON.parse(read(join(root, "package.json")));
    const file = readdirSync(root).find((f) => /^(licen[cs]e|copying)/i.test(f));
    return `${name} ${version} (${license})\n\n${file ? read(join(root, file)).trim() : "No licence file in the package."}\n`;
  })
  .sort();
const notices = `pailsafe ${pkg.version} contains the packages below.\n\n${licences.join(`\n${"-".repeat(72)}\n\n`)}`;

mkdirSync(dist, { recursive: true });
writeFileSync(join(dist, "pailsafe.mjs"), code);
writeFileSync(join(dist, "licenses.txt"), notices);
writeFileSync(join(here, "plugin", "pailsafe.mjs"), code);
writeFileSync(join(here, "plugin", "licenses.txt"), notices);
// What guard.mjs asks before every command, without loading the rest.
const small = await build({ absWorkingDir: here, entryPoints: ["src/risk.ts"], write: false, format: "esm", target: "node22", charset: "utf8", banner: { js: "// Made from src/risk.ts by build.mjs." } });
writeFileSync(join(here, "plugin", "hooks", "risk.mjs"), small.outputFiles[0].text);
writeFileSync(join(here, "plugin", "LICENSE"), read(join(here, "LICENSE")));
for (const kind of [".claude-plugin", ".codex-plugin"]) {
  const plugin = JSON.parse(read(join(here, "plugin", kind, "plugin.json")));
  if (plugin.version !== pkg.version || plugin.description !== pkg.description) throw new Error(`${kind} says it's ${plugin.version}, "${plugin.description}", and this is ${pkg.version}, "${pkg.description}"`);
}
for (const f of ["README.md", "LICENSE", "skills"]) cpSync(join(here, f), join(dist, f), { recursive: true });

// Everything is inside the one file, so the package asks npm for nothing else.
const { private: _, exports: __, scripts: ___, dependencies: ____, devDependencies: _____, ...listed } = pkg;
const published = { ...listed, bin: { pailsafe: "pailsafe.mjs" }, files: ["pailsafe.mjs", "licenses.txt", "skills"] };
writeFileSync(join(dist, "package.json"), `${JSON.stringify(published, null, 2)}\n`);

// The entry for the official MCP registry, where agents and their makers look servers up.
const entry = {
  $schema: "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
  name: pkg.mcpName,
  title: "Pail",
  description: pkg.description,
  version: pkg.version,
  websiteUrl: pkg.homepage,
  repository: { url: "https://github.com/pailsafe/pailsafe", source: "github" },
  packages: [
    {
      registryType: "npm",
      identifier: pkg.name,
      version: pkg.version,
      transport: { type: "stdio" },
      packageArguments: [{ type: "positional", value: "mcp" }],
      environmentVariables: [
        { name: "PAIL_UPLOAD_TOKEN", description: "Adds copies of folders. Not needed once `pailsafe connect` has saved one.", isRequired: false, isSecret: true },
        { name: "PAIL_FOLDER_KEY", description: "Opens one AI folder. Not needed once `pailsafe connect` has saved one.", isRequired: false, isSecret: true },
      ],
    },
  ],
};
writeFileSync(join(dist, "server.json"), `${JSON.stringify(entry, null, 2)}\n`);

const also = process.argv[2];
if (also) {
  mkdirSync(also, { recursive: true });
  writeFileSync(join(resolve(also), "pailsafe.mjs"), code);
  writeFileSync(join(resolve(also), "pailsafe-licenses.txt"), notices);
}
console.log(`pailsafe ${pkg.version}: ${Math.round(code.length / 1024)} KB, ${roots.size} packages inside`);
