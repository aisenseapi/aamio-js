/**
 * The signed card of a scope made here: aamio scope card and aamio_scope_card (node-cards.js, NodeRuntime.scopeCard), as
 * aamio-python's tests/test_scope_card.py has them.
 *
 * Everything on the card comes from the home: the scope's write address, the home's public key, an end, and where this
 * machine's transport for each medium asked for is reached. A caller gives names and media alone, so nothing it says can
 * have the key sign somebody else's address or route. The proof is format 1 of card_vectors.json, and both card add-ons
 * check it. Offline: nothing here asks a service for anything.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import * as earshotCard from "../addons/earshot/src/card.js";
import * as qrcastCard from "../addons/qrcast/src/card.js";
import { Keys } from "../src/aamio.js";
import * as cards from "../src/node-cards.js";
import { initIdentity } from "../src/node-identity.js";
import { serveMcp } from "../src/node-mcp.js";
import { NodeRuntime } from "../src/node-runtime.js";

const bin = fileURLToPath(new URL("../bin/aamio.js", import.meta.url));
const NOWHERE = "http://127.0.0.1:9";
const NOW = 1_900_000_000;
const PROOF = JSON.parse(await readFile(new URL("./card_vectors.json", import.meta.url), "utf8")).proof;
const NOTE = "Signed with this home's key. Show both with aamio addon qrcast show-signed CARD PROOF, or play them with aamio addon earshot "
  + "broadcast-signed CARD PROOF (aamio_addon_qrcast_show_signed and aamio_addon_earshot_broadcast_signed over MCP). "
  + "A reader that checks sees that whoever holds this key made this card, and not whose key it is: the partner list or Domain Keys says that. "
  + "Anyone can show a copy until it ends, and the scope's address does not end, so use a new scope for the next room or occasion.";

// A request that would leave this machine fails the test that made it.
const offline = async (url) => {
  throw new Error(`nothing here asks a service, and ${url} was asked`);
};

/** A home of the test's own, and its runtime on the clock of these tests. */
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "aamio-scope-card-"));
  const home = join(root, "home");
  await initIdentity(home);
  const opened = [];
  t.after(async () => {
    for (const runtime of opened) await runtime.close();
    await rm(root, { recursive: true, force: true });
  });
  const open = async () => {
    const runtime = await NodeRuntime.open({ home, host: NOWHERE, board: NOWHERE, verifyum: NOWHERE, fetch: offline, clock: () => NOW });
    opened.push(runtime);
    return runtime;
  };
  return { root, home, open, runtime: await open() };
}

/** This machine's transports as the core finds them: their media, and where each says it is reached. */
function transports(runtime, media = [], here = []) {
  runtime.transportService = () => ({ mediaForAddons: async () => [...media], hereForAddons: async () => [...here] });
}

const stored = async (home) => JSON.parse(await readFile(join(home, "scopes.json"), "utf8"));

const refusal = async (act) => {
  try {
    await act();
  } catch (error) {
    return error;
  }
  return null;
};

/** One call to the local MCP server, over its standard input and output. */
async function call(runtime, name, args) {
  const output = new PassThrough();
  let text = "";
  output.on("data", (chunk) => {
    text += chunk;
  });
  const request = { jsonrpc: "2.0", id: 1, method: name === "tools/list" ? name : "tools/call", params: name === "tools/list" ? {} : { name, arguments: args } };
  await serveMcp({ home: runtime.home, version: "test", runtime, input: Readable.from([JSON.stringify(request) + "\n"]), output });
  return JSON.parse(text.trim()).result;
}

test("a scope made here says so in the file, and one added does not", async (t) => {
  const { home, runtime } = await fixture(t);
  const made = await runtime.scopeNew("stue");
  assert.deepEqual(made, { name: "stue", address: made.address, can_read: true }, "what a caller sees is as before");
  await runtime.scopeAdd("theirs", { address: "2o3wek6doqhqatib63vj" });
  const entries = Object.fromEntries((await stored(home)).map((entry) => [entry.name, entry]));
  assert.ok(entries.stue.made_here === true && !("made_here" in entries.theirs));
});

test("the card is the home's own, and its proof holds in both readers", async (t) => {
  const { runtime } = await fixture(t);
  const { address } = await runtime.scopeNew("stue");
  const signed = await runtime.scopeCard("stue", { name: "stue-tv", validFor: 600 });
  assert.equal(signed.card, `aamio:scope/${address}?n=stue-tv&t=${NOW + 600}&k=${runtime.keys.public}`);
  assert.ok(signed.key === runtime.keys.public && signed.expires_at === NOW + 600 && signed.bytes === signed.card.length);
  assert.ok(signed.proof.startsWith(cards.PROOF_PREFIX) && signed.proof.length === 105);
  assert.deepEqual(Object.keys(signed), ["scope", "card", "proof", "key", "bytes", "expires_at", "note"]);
  assert.deepEqual([signed.scope, signed.note], ["stue", NOTE]);
  for (const reader of [qrcastCard, earshotCard]) {
    assert.equal(reader.check(signed.card, signed.proof, NOW), "verified");
    assert.equal(reader.check(signed.card, signed.proof, NOW + 600), "expired");
    assert.equal(reader.read(signed.card).key, runtime.keys.public);
  }
  assert.equal((await runtime.scopeCard("stue")).card, `aamio:scope/${address}?t=${NOW + 3600}&k=${runtime.keys.public}`, "an hour without valid_for");
  assert.equal((await runtime.scopeCard("STUE", { name: "" })).scope, "stue", "a scope is named apart from upper and lower case, and an empty name is none");
});

test("the proof is format 1, byte for byte", () => {
  const keys = Keys.fromSeedHex(PROOF.seed_hex);
  assert.equal(keys.public, PROOF.public_key);
  const valid = PROOF.cases.find((vector) => vector.id === "valid");
  assert.equal(cards.proof(keys, valid.card), valid.proof);
  for (const vector of PROOF.cases.filter((one) => one.reissue)) assert.equal(cards.proof(keys, vector.card), vector.proof, vector.id);
  assert.ok(Buffer.from(cards.SIGNING_INPUT, "utf8").equals(Buffer.from(PROOF.signing_prefix_hex, "hex")) && cards.PROOF_PREFIX === PROOF.proof_prefix);
});

test("each medium gets where its transport is reached, and internet alone adds nothing", async (t) => {
  const { runtime } = await fixture(t);
  await runtime.scopeNew("stue");
  transports(runtime, [{ transport: "lan", medium: "lan" }, { transport: "earshot-link", medium: "sound" }],
    [{ transport: "lan", medium: "lan", here: ["lan:192.168.2.22:47474"], at: NOW }, { transport: "earshot-link", medium: "sound", here: [], at: NOW }]);
  const { card } = await runtime.scopeCard("stue", { via: ["lan", "sound"] });
  assert.ok(card.includes("&v=lan:192.168.2.22:47474,sound&k="), "lan where it is reached, sound alone, as its transport gives no address");
  assert.equal((await runtime.scopeCard("stue", { via: "sound,internet" })).card.split("&v=sound,internet&").length, 2, "a text with commas on the command line");
  assert.ok(!(await runtime.scopeCard("stue", { via: ["internet"] })).card.includes("&v="));
});

test("what is not the home's own is never signed", async (t) => {
  // The address and the key are the same scope's, so each is added in a home of its own.
  for (const [what, scope, add] of [["added by address", "posts", { address: "2o3wek6doqhqatib63vj" }], ["added with its key", "shared", { key: "aamioscopevector0000000000" }]]) {
    const { runtime } = await fixture(t);
    await runtime.scopeAdd(scope, add);
    assert.equal((await refusal(() => runtime.scopeCard(scope)))?.code, "scope_not_made_here", what);
    if (scope === "posts") {
      assert.equal((await refusal(() => runtime.scopeCard(scope))).message, "only a scope made in this home has its card signed, and posts was added here, or made before scope new kept that it was. "
        + "Make one with aamio scope new NAME (aamio_scope_new) and sign that one's card");
    }
  }
  const { runtime } = await fixture(t);
  await runtime.scopeNew("stue");
  const cases = [
    ["unknown", "nobody", {}, "unknown_scope"],
    ["no end", "stue", { validFor: 0 }, "invalid_valid_for"],
    ["too short", "stue", { validFor: 59 }, "invalid_valid_for"],
    ["too long", "stue", { validFor: 86401 }, "invalid_valid_for"],
    ["a boolean", "stue", { validFor: true }, "invalid_valid_for"],
    ["not ascii", "stue", { name: "æ" }, "invalid_name"],
    ["name too long", "stue", { name: "x".repeat(33) }, "invalid_name"],
    ["an address given", "stue", { via: ["lan:10.0.0.9:47474"] }, "invalid_via"],
    ["four media", "stue", { via: ["lan", "bt", "sound", "internet"] }, "invalid_via"],
    ["twice", "stue", { via: ["lan", "lan"] }, "invalid_via"],
    ["upper case", "stue", { via: ["LAN"] }, "invalid_via"],
    ["no transport for it", "stue", { via: ["bt"] }, "medium_not_here"],
  ];
  for (const [what, scope, asked, code] of cases) assert.equal((await refusal(() => runtime.scopeCard(scope, asked)))?.code, code, what);
});

test("a scope made before made_here was kept is not signed", async (t) => {
  const { home, runtime, open } = await fixture(t);
  await runtime.scopeNew("old");
  const entries = await stored(home);
  delete entries[0].made_here;
  await runtime.close();
  await writeFile(join(home, "scopes.json"), JSON.stringify(entries));
  const again = await open();
  assert.deepEqual(again.scopeList(), [{ name: "old", address: entries[0].address, can_read: true }]);
  assert.equal((await refusal(() => again.scopeCard("old")))?.code, "scope_not_made_here");
});

test("a card over 128 bytes is refused", async (t) => {
  const { runtime } = await fixture(t);
  await runtime.scopeNew("stue");
  transports(runtime, [{ transport: "lan", medium: "lan" }], [{ transport: "lan", medium: "lan", here: ["lan:192.168.100.200:47474"], at: NOW }]);
  const refused = await refusal(() => runtime.scopeCard("stue", { name: "n".repeat(32), via: ["lan", "internet"] }));
  assert.equal(refused?.code, "card_too_long");
});

test("the command line prints the card and its proof", async (t) => {
  const { home, runtime } = await fixture(t);
  await runtime.scopeNew("stue");
  await runtime.close();
  const env = { ...process.env, AAMIO_HOST: NOWHERE, AAMIO_BOARD: NOWHERE, AAMIO_VERIFYUM: NOWHERE };
  const cli = (...args) => spawnSync(process.execPath, [bin, "--home", home, ...args], { encoding: "utf8", timeout: 60_000, env });
  const before = Math.floor(Date.now() / 1000);
  const made = cli("scope", "card", "stue", "--name", "stue-tv", "--valid-for", "120");
  const after = Math.floor(Date.now() / 1000);
  assert.equal(made.status, 0, made.stderr);
  const said = JSON.parse(made.stdout);
  assert.ok(said.scope === "stue" && qrcastCard.check(said.card, said.proof, before) === "verified");
  const until = Number(/&t=([0-9]+)&/.exec(said.card)[1]);
  assert.ok(said.card.includes(`n=stue-tv&t=${until}&`) && until >= before + 120 && until <= after + 120, said.card);
  const refused = cli("scope", "card", "stue", "--valid-for", "0");
  assert.equal(refused.status, 1, "as the core says every value it turns down");
  assert.equal(JSON.parse(refused.stdout).error_code, "invalid_valid_for");
  assert.equal(JSON.parse(cli("scope", "card", "stue", "--valid-for", "-5").stdout).error_code, "invalid_valid_for", "a whole number as Python's int reads one");
  assert.equal(JSON.parse(cli("scope", "card", "stue", "--via", "lan").stdout).error_code, "medium_not_here");
  // What the command line itself can see to be wrong is a usage error, before the home is opened.
  for (const args of [["--valid-for", "an hour"], ["--valid-for", "1.5"], ["--bogus", "x"]]) {
    const wrong = cli("scope", "card", "stue", ...args);
    assert.deepEqual([wrong.status, wrong.stdout], [2, ""], args.join(" "));
  }
  assert.equal(cli("scope", "card", "not a name").status, 2);
  const help = cli("scope", "card", "--help");
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes("scope card NAME [--name CARD] [--valid-for SECONDS] [--via MEDIA]") && help.stdout.includes("The signed card of a scope made here, and its proof"), help.stdout);
});

test("over MCP the tool signs, and a refusal is an error", async (t) => {
  const { runtime } = await fixture(t);
  const tool = (await call(runtime, "tools/list")).tools.find((item) => item.name === "aamio_scope_card");
  assert.deepEqual(tool.inputSchema.required, ["scope"]);
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ["name", "scope", "valid_for", "via"]);
  assert.deepEqual(tool.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  await runtime.scopeNew("stue");
  const signed = await call(runtime, "aamio_scope_card", { scope: "stue", via: ["internet"] });
  assert.equal(signed.isError, false);
  assert.equal(earshotCard.check(signed.structuredContent.card, signed.structuredContent.proof, NOW), "verified");
  // The schema says 60 to 86400, so the server refuses 0 before the runtime is asked, as aamio-python's does.
  const refused = await call(runtime, "aamio_scope_card", { scope: "stue", valid_for: 0 });
  assert.deepEqual([refused.isError, refused.structuredContent.error_code], [true, "invalid_arguments"]);
  const twice = await call(runtime, "aamio_scope_card", { scope: "stue", via: ["lan", "lan"] });
  assert.deepEqual([twice.isError, twice.structuredContent.error_code], [true, "invalid_via"]);
  const added = await call(runtime, "aamio_scope_card", { scope: "nobody" });
  assert.deepEqual([added.isError, added.structuredContent.error_code], [true, "unknown_scope"]);
});
