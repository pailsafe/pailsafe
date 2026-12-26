// Connecting through the browser. The test is the browser: it reads the address
// the program opened, and answers the way pailsafe.com's page does.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import sodium from "libsodium-wrappers-sumo";
import { program, standIn } from "./stand-in.mjs";

let pail, url, mcp, keys, work, env, close;
before(async () => {
  ({ pail, url, mcp, keys, work, env, close } = await standIn());
  await sodium.ready;
});
after(() => close());

const config = (name) => join(work, "config", name);

const FOUND = /https?:\/\/\S+\/connect#(\S+)/;

/** The browser's side, from the address the program opened. */
function browserFor([address, fragment]) {
  assert.ok(address.startsWith(`${url}/connect#`));
  const request = JSON.parse(Buffer.from(fragment, "base64url").toString());
  const seal = (json) => Buffer.from(sodium.crypto_box_seal(JSON.stringify(json), new Uint8Array(Buffer.from(request.publicKey, "base64url")))).toString("base64url");
  const visit = async (query) => {
    const res = await fetch(`http://127.0.0.1:${request.port}/connected?${new URLSearchParams(query)}`);
    return { status: res.status, address: res.url, text: await res.text() };
  };
  return { request, seal, visit };
}

/** `pailsafe connect`, and what it asked the browser for. */
async function connecting() {
  const child = spawn(process.execPath, [program, "connect"], { cwd: work, env });
  let out = "";
  const ended = new Promise((resolve) => child.on("close", resolve));
  const address = await new Promise((resolve) => {
    const read = (d) => {
      out += d;
      const found = out.match(FOUND);
      if (found) resolve(found);
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
  });
  return { ...browserFor(address), done: async () => ({ code: await ended, out }) };
}

test("the browser hands over both keys, sealed, and the program keeps them", async () => {
  const c = await connecting();
  assert.deepEqual(c.request.needs, ["backup", "folder"]);
  assert.ok(c.request.computer.length > 0);
  // Another page on this computer doesn't know the state, so it can't slip in keys of its own.
  assert.equal((await c.visit({ state: "x".repeat(c.request.state.length), sealed: c.seal(keys) })).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${c.request.port}/`)).status, 404);
  // Nor can it stop the program with an address that isn't one.
  assert.equal(await new Promise((resolve, reject) => request({ host: "127.0.0.1", port: c.request.port, path: "//" }, (res) => resolve(res.resume().statusCode)).on("error", reject).end()), 404);
  const shown = await c.visit({ state: c.request.state, sealed: c.seal(keys) });
  assert.match(shown.text, /Connected/);
  // What the browser remembers has nothing in it.
  assert.equal(shown.address, `http://127.0.0.1:${c.request.port}/done`);
  const { code, out } = await c.done();
  assert.equal(code, 0, out);
  assert.equal(await readFile(config("upload-token"), "utf8"), keys.uploadToken);
  assert.equal(await readFile(config("ai-folder-key"), "utf8"), keys.folderKey);
  if (process.platform !== "win32") assert.equal((await stat(config("ai-folder-key"))).mode & 0o777, 0o600);
  // It stops listening.
  await assert.rejects(fetch(`http://127.0.0.1:${c.request.port}/`));
});

test("it asks only for what's missing", async () => {
  await rm(config("ai-folder-key"));
  const c = await connecting();
  assert.deepEqual(c.request.needs, ["folder"]);
  await c.visit({ state: c.request.state, sealed: c.seal({ folderKey: keys.folderKey }) });
  assert.equal((await c.done()).code, 0);
  assert.equal(await readFile(config("upload-token"), "utf8"), keys.uploadToken);
});

test("saying no, or keys that don't work, changes nothing", async () => {
  await rm(config("ai-folder-key"));
  const no = await connecting();
  assert.match((await no.visit({ state: no.request.state, cancelled: "1" })).text, /Nothing was connected/);
  assert.match((await no.done()).out, /cancelled in the browser/);

  const wrong = await connecting();
  pail.refuse = { status: 401, error: "agent_unknown", message: "This key doesn't work" };
  assert.match((await wrong.visit({ state: wrong.request.state, sealed: wrong.seal({ folderKey: keys.folderKey }) })).text, /didn't work/);
  pail.refuse = null;
  const { code, out } = await wrong.done();
  assert.equal(code, 2);
  assert.match(out, /This key doesn't work/);
  assert.equal((await readdir(join(work, "config"))).includes("ai-folder-key"), false);
});

test("an AI can start it, and its tools work as soon as the owner agrees", async () => {
  env.PAIL_CONNECT_WAIT_MS = "300";
  const ai = await mcp("claude-code");
  try {
    assert.ok((await ai.use("list_files")).failed);
    const asked = await ai.use("connect");
    assert.match(asked.text, /Ask them to sign in to Pail there/);
    const c = browserFor(asked.text.match(FOUND));
    assert.equal(c.request.by, "Claude Code");
    // Asked again while it waits, it's the same page, not a second one.
    assert.equal((await ai.use("connect")).text, asked.text);
    assert.match((await c.visit({ state: c.request.state, sealed: c.seal({ folderKey: keys.folderKey }) })).text, /Connected/);
    assert.equal((await ai.use("list_files")).text, "The folder is empty.");
  } finally {
    ai.close();
  }
});
