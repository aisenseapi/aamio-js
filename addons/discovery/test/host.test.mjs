/**
 * discovery through the core of aamio-js beside it, as a user has it: installed in the home's folder for add-ons, listed
 * from its manifest, enabled with the probe, and each command run in a process of its own. Only the loopback is used.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import dgram from "node:dgram";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const core = fileURLToPath(new URL("../../../", import.meta.url));
const bin = join(core, "bin", "aamio.js");
const here = fileURLToPath(new URL("../", import.meta.url));
const pack = JSON.parse(readFileSync(join(here, "package.json"), "utf8"));
const skip = existsSync(bin) && existsSync(join(core, "src", "node-addons.js")) ? false : "the core is not beside the package";
const PROOFS = JSON.parse(readFileSync(new URL("../../../test/card_vectors.json", import.meta.url), "utf8")).proof;
const SIGNED = PROOFS.cases.find((one) => one.id === "valid");

// One command of the core's command line, in a process of its own.
function cli(home, ...args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, "--home", home, ...args], { env: { ...process.env, AAMIO_HOST: "http://127.0.0.1:9", AAMIO_BOARD: "http://127.0.0.1:9" }, stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    const err = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    const timer = setTimeout(() => child.kill(), 120_000);
    child.once("error", reject);
    child.once("close", (status) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString("utf8");
      let said = null;
      try {
        said = JSON.parse(stdout);
      } catch {
        // Help, or nothing: not JSON.
      }
      resolve({ status, stdout, stderr: Buffer.concat(err).toString("utf8"), said });
    });
  });
}

async function freePort() {
  const probe = dgram.createSocket("udp4");
  await new Promise((resolve) => probe.bind(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

test("the core lists discovery from its manifest, enables it with the probe, and runs each command in a process of its own", { skip }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "aamio-discovery-host-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const home = join(root, "home");
  const made = await cli(home, "init");
  assert.equal(made.status, 0, made.stderr);
  const state = readFileSync(join(home, "state.json"));

  // As npm install leaves it: the files package.json names, and the folder's own package.json naming the package.
  const folder = join(home, "addon-packages", "npm");
  const installed = join(folder, "node_modules", pack.name);
  for (const name of ["package.json", ...pack.files]) {
    mkdirSync(dirname(join(installed, name)), { recursive: true });
    copyFileSync(join(here, name), join(installed, name));
  }
  writeFileSync(join(folder, "package.json"), JSON.stringify({ private: true, dependencies: { [pack.name]: pack.version } }));

  let listed = await cli(home, "addon", "list");
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(listed.said.addons, [{ name: "discovery", version: pack.version, distribution: "aamio-discovery", enabled: false, contract: 2, fix: "aamio addon enable discovery" }],
    "from the manifest alone");
  const enabled = await cli(home, "addon", "enable", "discovery");
  assert.equal(enabled.status, 0, enabled.stderr);
  listed = await cli(home, "addon", "list");
  const row = listed.said.addons[0];
  assert.deepEqual([row.enabled, row.commands, row.mcp_tools], [true, ["announce", "knock", "listen"], ["aamio_addon_discovery_announce", "aamio_addon_discovery_listen"]]);

  const quiet = await cli(home, "addon", "discovery", "listen", "--bind", "127.0.0.1", "--port", String(await freePort()), "--seconds", "1");
  assert.deepEqual([quiet.status, quiet.said?.status, quiet.said?.cards], [3, "nothing_heard", []], quiet.stderr);
  const outward = await cli(home, "addon", "discovery", "announce", SIGNED.card, SIGNED.proof, "--to", "8.8.8.8");
  assert.deepEqual([outward.status, outward.said?.reason], [2, "invalid_to"], "a public address is refused before anything is sent");
  assert.ok(readFileSync(join(home, "state.json")).equals(state), "no command of the add-on wrote the home's state");
});
