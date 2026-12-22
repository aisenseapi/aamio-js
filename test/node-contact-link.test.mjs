/**
 * aamio contact show and aamio contact inspect, on the command line and over MCP, against testdata/contact_vectors.json:
 * what tools/contact-vectors.py in the service's repository wrote, the file every client is tested against. Each
 * inspect case goes to the command line as bytes on standard input, and to the server as a string unless it is
 * cli_only. Each show case runs in a home made for it, which has to be left as it was found, and over MCP as well when a
 * runtime can hold that home. Every command here has a home in a temporary folder, and every default home and the
 * user's home point into that folder too, so nothing here can reach a home in use.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DEFAULT_BASE, DEFAULT_BOARD, Keys, b64url, hashPrefix, unhex } from "../src/aamio.js";
import { CONTACT_LIMIT, INSPECT_NOTE, SHOW_NOTE, SMALL_ORDER, inspectContact } from "../src/node-contact-link.js";
import { serveMcp } from "../src/node-mcp.js";
import { NodeRuntime } from "../src/node-runtime.js";

const VECTORS = JSON.parse(readFileSync(new URL("../testdata/contact_vectors.json", import.meta.url), "utf8"));
const PKG = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const bin = fileURLToPath(new URL("../bin/aamio.js", import.meta.url));
const ALICE = VECTORS.show[0];
const LINK = Buffer.from(VECTORS.inspect[0].input_hex, "hex");
const refusal = (expect) => Object.hasOwn(expect, "error_code");
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/** A folder of the test's own, gone when the test is. */
function folder(t) {
  const root = mkdtempSync(join(tmpdir(), "aamio-contact-link-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** The environment of one command: no service but the one the case names, and the default home and the user's home in root, where nothing is. */
function environment(root, named = {}) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^AAMIO_(HOST|BOARD|HOME)$/i.test(name)) delete env[name];
  return { ...env, AAMIO_HOME: join(root, "default-home"), HOME: join(root, "user"), USERPROFILE: join(root, "user"), ...named };
}

/** Every name under root with its kind, size and time of change, and root's own time: what a command that makes nothing leaves as it was. */
function snapshot(root) {
  const seen = { ".": lstatSync(root).mtimeMs };
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir).sort()) {
      const stat = lstatSync(join(dir, name));
      seen[prefix + name] = [stat.isDirectory() ? "folder" : stat.isFile() ? "file" : "other", stat.isDirectory() ? 0 : stat.size, stat.mtimeMs];
      if (stat.isDirectory()) walk(join(dir, name), `${prefix}${name}/`);
    }
  };
  walk(root, "");
  return seen;
}

/**
 * The snapshot once two of them a fifth of a second apart agree. A file system may say a folder changed a moment after
 * it did: under WSL 1 the rename that writes a runtime's pid file showed in the home's time after NodeRuntime.open had
 * returned. Taken so before a command and after it, a change the command made is seen when it is said within the five
 * seconds this waits at most.
 */
async function settled(root) {
  let last = snapshot(root);
  for (let i = 0; i < 25; i++) {
    await sleep(200);
    const now = snapshot(root);
    if (JSON.stringify(now) === JSON.stringify(last)) return now;
    last = now;
  }
  return last;
}

/**
 * One command, with input written to its standard input, which is closed after it unless open says to leave it open:
 * its status, what it said and its errors. stdin can be a descriptor to give it in place of a pipe.
 */
function run(root, args, { input = null, env = {}, open = false, ms = 30_000, stdin = "pipe" } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { env: environment(root, env), stdio: [stdin, "pipe", "pipe"], windowsHide: true });
    const out = [];
    const err = [];
    child.stdout.on("data", (part) => out.push(part));
    child.stderr.on("data", (part) => err.push(part));
    // A command that has read what it takes may be gone before the rest is written, which is no failure here.
    child.stdin?.on("error", () => {});
    const timer = setTimeout(() => child.kill(), ms);
    child.on("error", reject);
    child.on("close", (status) => {
      clearTimeout(timer);
      child.stdin?.destroy();
      resolve({ status, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
    if (child.stdin) {
      if (input !== null) child.stdin.write(input);
      if (!open) child.stdin.end();
    }
  });
}

/** The one line of JSON a command answers with. */
function answer(said, where) {
  assert.ok(said.stdout.endsWith("\n") && !said.stdout.slice(0, -1).includes("\n"), `${where}: one line, ${JSON.stringify(said.stdout)}`);
  return JSON.parse(said.stdout);
}

/**
 * What a case expects: the whole object for an answer, and for a refusal its code, with words of this client's own that
 * repeat nothing of what was read: no run of eight characters a key or a prefix is made of.
 */
function expectAnswer(said, expect, read, where) {
  if (!refusal(expect)) {
    assert.deepEqual(said, expect, where);
    return;
  }
  assert.deepEqual(Object.keys(said).sort(), ["error", "error_code"], where);
  assert.equal(said.error_code, expect.error_code, where);
  assert.ok(typeof said.error === "string" && said.error.length > 20, where);
  for (const run of read.match(/[A-Za-z0-9_-]{8,}/g) ?? []) assert.ok(!said.error.includes(run), `${where}: the words repeat ${run.slice(0, 50)}`);
}

/** Calls to the server on this runtime, or to the one with no runtime, each answer found by its id. */
async function mcp(runtime, calls, home = runtime?.home) {
  let text = "";
  const output = new Writable({ write(chunk, encoding, done) { text += chunk.toString("utf8"); done(); } });
  const lines = calls.map((params, index) => JSON.stringify({ jsonrpc: "2.0", id: index + 1, method: params.method ?? "tools/call", params: params.method ? {} : params }) + "\n");
  await serveMcp({ home, version: "test", runtime, input: Readable.from(lines), output });
  const replies = new Map(text.split("\n").filter(Boolean).map((line) => JSON.parse(line)).map((reply) => [reply.id, reply]));
  return calls.map((_, index) => replies.get(index + 1));
}

/**
 * A runtime holding a home with this key, on the service and board named, with a fetch that counts what would have
 * gone to the network. Closed before its folder goes: a held owner.lock cannot be removed on Windows.
 */
async function held(t, keyFile = ALICE.key_file, { host = DEFAULT_BASE, board = DEFAULT_BOARD } = {}) {
  const root = mkdtempSync(join(tmpdir(), "aamio-contact-link-"));
  const home = join(root, "home");
  mkdirSync(home);
  writeFileSync(join(home, "key"), keyFile);
  const asked = [];
  const fetch = async (url) => {
    asked.push(String(url));
    throw new Error("nothing here goes to the network");
  };
  const runtime = await NodeRuntime.open({ home, host, board, fetch });
  t.after(async () => {
    await runtime.close();
    rmSync(root, { recursive: true, force: true });
    assert.deepEqual(asked, [], "nothing went to the network");
  });
  return Object.assign(runtime, { root });
}

test("the vectors are the ones this client reads, and stay out of the package", () => {
  assert.equal(VECTORS.version, 1);
  assert.deepEqual([VECTORS.limit_bytes, VECTORS.show_note, VECTORS.inspect_note], [CONTACT_LIMIT, SHOW_NOTE, INSPECT_NOTE]);
  assert.ok(VECTORS.inspect.length >= 40 && VECTORS.show.length >= 12);
  assert.ok(!PKG.files.some((file) => file.startsWith("testdata")), "testdata/ is the tests', not the package's");
  assert.ok(PKG.files.includes("src/node-contact-link.js"));
});

test("contact inspect on the command line answers every case of the vectors, and opens no home", async (t) => {
  const root = folder(t);
  await Promise.all(VECTORS.inspect.map(async (one, index) => {
    const own = join(root, String(index));
    mkdirSync(own);
    const home = join(own, "home");
    const before = await settled(own);
    const bytes = Buffer.from(one.input_hex, "hex");
    const said = await run(own, ["--home", home, "contact", "inspect"], { input: bytes });
    assert.equal(said.status, refusal(one.expect) ? 1 : 0, `${one.name}: ${said.stderr}`);
    assert.equal(said.stderr, "", one.name);
    expectAnswer(answer(said, one.name), one.expect, bytes.toString("latin1"), one.name);
    assert.deepEqual(await settled(own), before, `${one.name}: nothing is made`);
    assert.equal(existsSync(home), false, one.name);
  }));
});

test("contact show on the command line answers every case of the vectors, and leaves the home as it was", async (t) => {
  const root = folder(t);
  await Promise.all(VECTORS.show.map(async (one, index) => {
    assert.ok(one.home === "missing" || one.home === "empty" || Object.hasOwn(one, "key_file"), one.name);
    const own = join(root, String(index));
    mkdirSync(own);
    const home = join(own, "home");
    if (one.home !== "missing") {
      mkdirSync(home);
      if (Object.hasOwn(one, "key_file")) writeFileSync(join(home, "key"), one.key_file);
    }
    const before = await settled(own);
    const said = await run(own, ["--home", home, "contact", "show"], { env: one.env ?? {} });
    assert.equal(said.status, refusal(one.expect) ? 1 : 0, `${one.name}: ${said.stderr}`);
    assert.equal(said.stderr, "", one.name);
    expectAnswer(answer(said, one.name), one.expect, one.key_file ?? "", one.name);
    assert.deepEqual(await settled(own), before, `${one.name}: nothing is made or changed`);
    if (one.home === "missing") assert.equal(existsSync(home), false, `${one.name}: and no home is made`);
  }));
});

test("aamio_contact_inspect answers every case of the vectors a string can carry, as the command line does", async (t) => {
  const runtime = await held(t);
  const cases = VECTORS.inspect.filter((one) => !one.cli_only);
  assert.equal(VECTORS.inspect.length - cases.length, 2, "a NUL and bytes that are not UTF-8 are the command line's alone");
  const replies = await mcp(runtime, cases.map((one) => ({ name: "aamio_contact_inspect", arguments: { contact: Buffer.from(one.input_hex, "hex").toString("utf8") } })));
  for (const [index, one] of cases.entries()) {
    const result = replies[index]?.result;
    assert.ok(result, `${one.name}: ${JSON.stringify(replies[index])}`);
    assert.equal(result.isError, refusal(one.expect), one.name);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent, one.name);
    expectAnswer(result.structuredContent, one.expect, Buffer.from(one.input_hex, "hex").toString("latin1"), one.name);
  }
});

test("aamio_contact_show answers from the runtime's own key and service, in every case a runtime can hold the home of", async (t) => {
  // A home with no key, or one whose key does not read, is never held by a runtime, so those cases are the command line's.
  const cases = VECTORS.show.filter((one) => /^[0-9a-f]{64}\s*$/.test(one.key_file ?? "") && one.home === undefined);
  assert.ok(cases.length >= 6, String(cases.length));
  for (const one of cases) {
    const runtime = await held(t, one.key_file, { host: one.env?.AAMIO_HOST || DEFAULT_BASE, board: one.env?.AAMIO_BOARD || DEFAULT_BOARD });
    const before = await settled(runtime.root);
    const [reply] = await mcp(runtime, [{ name: "aamio_contact_show", arguments: {} }]);
    assert.equal(reply.result.isError, refusal(one.expect), one.name);
    assert.deepEqual(JSON.parse(reply.result.content[0].text), reply.result.structuredContent, one.name);
    expectAnswer(reply.result.structuredContent, one.expect, one.key_file, one.name);
    assert.deepEqual(await settled(runtime.root), before, `${one.name}: the home is not written to`);
  }
});

test("the two tools are in the full profile as the contract words them, and the profile without a runtime still has whoami alone", async (t) => {
  const runtime = await held(t);
  const [listed] = await mcp(runtime, [{ method: "tools/list" }]);
  const names = listed.result.tools.map((tool) => tool.name);
  assert.deepEqual(names.slice(names.indexOf("aamio_poke_pair"), names.indexOf("aamio_poke_pair") + 3), ["aamio_poke_pair", "aamio_contact_show", "aamio_contact_inspect"]);
  assert.deepEqual(listed.result.tools.find((tool) => tool.name === "aamio_contact_show"), {
    name: "aamio_contact_show",
    description: "This home's contact link, https://poke.aamio.at/PREFIX#key=KEY, made here from its key. Anyone who has it can ask you to get in touch with a poke. Reads nothing but the key and asks nothing of the network; refuses with public_service_only when this runtime uses another service.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
  });
  assert.deepEqual(listed.result.tools.find((tool) => tool.name === "aamio_contact_inspect"), {
    name: "aamio_contact_inspect",
    description: "Check a contact link or a public key someone gave you, here and without the network: whether it is well formed and its key matches its prefix. It does not say who holds the key, opens no inbox, sends nothing and trusts nothing.",
    inputSchema: { type: "object", properties: { contact: { type: "string", minLength: 1, maxLength: 4096 } }, required: ["contact"], additionalProperties: false },
    annotations: READ_ONLY,
  });
  const root = folder(t);
  const [restricted, shown, inspected] = await mcp(null, [{ method: "tools/list" }, { name: "aamio_contact_show", arguments: {} }, { name: "aamio_contact_inspect", arguments: { contact: LINK.toString("utf8") } }], join(root, "missing"));
  assert.deepEqual(restricted.result.tools.map((tool) => tool.name), ["aamio_whoami"]);
  for (const unknown of [shown, inspected]) assert.deepEqual([unknown.error.code, unknown.error.message], [-32602, "Unknown tool"]);
  assert.equal(existsSync(join(root, "missing")), false);
});

test("aamio_contact_inspect counts the bytes of the string, says the contract's codes for its length, and refuses what does not fit", async (t) => {
  const runtime = await held(t);
  const text = LINK.toString("utf8");
  const calls = [
    [{ contact: "é".repeat(2049) }, "contact_too_long", "2049 characters are 4098 bytes"],
    [{ contact: "é".repeat(2048) }, "contact_unknown", "4096 bytes are read"],
    [{ contact: "A".repeat(4097) }, "contact_too_long", "too long for the schema, and said as the contract says it"],
    [{ contact: "" }, "contact_empty", "too short for the schema, and said as the contract says it"],
    [{ contact: `${text.slice(0, 30)}\u0000${text.slice(30)}` }, "contact_unknown", "a NUL a string can carry here"],
    [{ contact: `${text}\ufeff` }, "contact_unknown", "a byte order mark is dropped before the link and nowhere else"],
    [{ contact: "\ud800" }, "invalid_arguments", "half a surrogate pair is refused before any tool runs, as every argument is"],
    [{}, "invalid_arguments", "no contact"],
    [{ contact: 43 }, "invalid_arguments", "a contact that is no string"],
    [{ contact: text, also: true }, "invalid_arguments", "more than the contact"],
    [{ contact: "", also: true }, "invalid_arguments", "more than the contact, empty or not"],
  ];
  const replies = await mcp(runtime, [...calls.map(([args]) => ({ name: "aamio_contact_inspect", arguments: args })),
    { name: "aamio_contact_show", arguments: { extra: 1 } }, { name: "aamio_contact_inspect", arguments: [text] }]);
  for (const [index, [, code, why]] of calls.entries()) {
    const result = replies[index].result;
    assert.deepEqual([result.isError, result.structuredContent.error_code], [true, code], why);
    if (code !== "invalid_arguments") assert.deepEqual(Object.keys(result.structuredContent).sort(), ["error", "error_code"], why);
  }
  assert.deepEqual([replies[calls.length].result.isError, replies[calls.length].result.structuredContent.error_code], [true, "invalid_arguments"]);
  assert.equal(replies[calls.length + 1].error.code, -32602, "arguments that are no object are a protocol error, as for every tool");
});

test("the table of keys nobody holds is the one strictVerify checks against, and all 14 encodings are refused", () => {
  const core = readFileSync(new URL("../src/aamio.js", import.meta.url), "utf8");
  const table = /const SMALL_ORDER = \[([^\]]*)\]/.exec(core)?.[1].match(/[0-9a-f]{64}/g);
  assert.deepEqual([...SMALL_ORDER], table, "the two tables are one");
  assert.equal(new Set(SMALL_ORDER).size, 7);
  for (const encoded of SMALL_ORDER) {
    for (const sign of [0, 0x80]) {
      const raw = unhex(encoded);
      raw[31] |= sign;
      const key = b64url(raw);
      for (const given of [key, `https://poke.aamio.at/${hashPrefix(key)}#key=${key}\n`]) {
        assert.throws(() => inspectContact(Buffer.from(given)), { code: "contact_key_nobody_holds" }, given);
      }
    }
  }
  // And a key somebody holds is what it is, as a key and as its link.
  for (let i = 0; i < 50; i++) {
    const key = Keys.generate().public;
    const link = `https://poke.aamio.at/${hashPrefix(key)}#key=${key}`;
    const expected = { kind: "key", link, key, hash_prefix: hashPrefix(key), note: INSPECT_NOTE };
    assert.deepEqual(inspectContact(Buffer.from(key)), expected);
    assert.deepEqual(inspectContact(Buffer.from(link + "\r\n")), { ...expected, kind: "poke_link" });
  }
});

test("the byte order marks in front of a link are dropped, one or two of them, as Windows PowerShell 5.1 sends them", async (t) => {
  const root = folder(t);
  const mark = Buffer.from([0xef, 0xbb, 0xbf]);
  const plain = inspectContact(LINK);
  // One when its window is UTF-8, and two when $OutputEncoding is as well.
  for (const marks of [1, 2]) {
    const marked = Buffer.concat([...Array(marks).fill(mark), LINK, Buffer.from("\r\n")]);
    assert.deepEqual(inspectContact(marked), plain);
    const said = await run(root, ["--home", join(root, "home"), "contact", "inspect"], { input: marked });
    assert.deepEqual([said.status, answer(said, `${marks} marks`)], [0, plain]);
  }
  assert.throws(() => inspectContact(Buffer.concat([mark, Buffer.from(" "), mark, LINK])), { code: "contact_unknown" });
});

test("contact inspect reads at most 4097 bytes: it says too long without waiting for the rest", async (t) => {
  const root = folder(t);
  const home = join(root, "home");
  // Standard input left open: the answer comes once there is more than a contact can be, not at the end.
  const open = await run(root, ["--home", home, "contact", "inspect"], { input: Buffer.alloc(CONTACT_LIMIT + 1, 0x41), open: true, ms: 20_000 });
  assert.deepEqual([open.status, answer(open, "open").error_code], [1, "contact_too_long"], open.stderr);
  const large = await run(root, ["--home", home, "contact", "inspect"], { input: Buffer.alloc(1 << 20, 0x41) });
  assert.deepEqual([large.status, answer(large, "large").error_code], [1, "contact_too_long"], large.stderr);
  assert.equal(existsSync(home), false);
});

test("--help and arguments that do not fit are answered without reading standard input, which is left open", async (t) => {
  const root = folder(t);
  const home = join(root, "home");
  for (const topic of ["show", "inspect"]) {
    const said = await run(root, ["--home", home, "contact", topic, "--help"], { open: true, ms: 20_000 });
    assert.equal(said.status, 0, said.stderr);
    assert.match(said.stdout, new RegExp(`^Usage: aamio .*\\n\\n  contact ${topic} `));
    assert.doesNotMatch(said.stdout, /poke send/, "the command's own entry only");
  }
  // A contact never comes as an argument: a shell keeps one in its history, and other processes can see it.
  for (const args of [["inspect", LINK.toString("utf8")], ["inspect", "--", "x"], ["inspect", "--contact", "x"], ["inspect", "-"], ["show", "extra"], [], ["check"]]) {
    const said = await run(root, ["--home", home, "contact", ...args], { open: true, ms: 20_000 });
    assert.equal(said.status, 2, `contact ${args.join(" ")}: ${said.stderr}`);
    assert.equal(said.stdout, "");
    assert.notEqual(said.stderr, "");
  }
  assert.equal(existsSync(home), false);
});

test("contact inspect refuses a terminal as a usage error, and reads nothing from it", async (t) => {
  // The terminal this test runs in, when it has one: a console on Windows, the controlling terminal elsewhere.
  let terminal;
  try {
    terminal = openSync(process.platform === "win32" ? "\\\\.\\CONIN$" : "/dev/tty", "r+");
  } catch {
    t.skip("no terminal here to hand to the command");
    return;
  }
  t.after(() => closeSync(terminal));
  const root = folder(t);
  const said = await run(root, ["--home", join(root, "home"), "contact", "inspect"], { stdin: terminal, ms: 20_000 });
  assert.equal(said.status, 2, `${said.status}: ${said.stderr}`);
  assert.equal(said.stdout, "");
  assert.match(said.stderr, /standard input/);
  assert.equal(existsSync(join(root, "home")), false);
});

test("neither command makes the default home, or anything else, when no home is named", async (t) => {
  const root = folder(t);
  const before = await settled(root);
  const inspected = await run(root, ["contact", "inspect"], { input: LINK });
  assert.deepEqual([inspected.status, answer(inspected, "inspect").kind], [0, "poke_link"], inspected.stderr);
  const shown = await run(root, ["contact", "show"]);
  assert.deepEqual([shown.status, answer(shown, "show").error_code], [1, "identity_required"], shown.stderr);
  assert.deepEqual(await settled(root), before);
  assert.equal(existsSync(join(root, "default-home")), false);
});

test("contact show takes --host before AAMIO_HOST, an empty one as none, a slash at the end as nothing, and the public service alone", async (t) => {
  const root = folder(t);
  const home = join(root, "home");
  mkdirSync(home);
  writeFileSync(join(home, "key"), ALICE.key_file);
  const before = await settled(root);
  const asked = [
    [["--host", "https://aamio.at/"], {}, null],
    [["--host=https://aamio.at"], { AAMIO_HOST: "http://127.0.0.1:9" }, null],
    [["--host", "http://127.0.0.1:9"], { AAMIO_HOST: "https://aamio.at" }, "public_service_only"],
    [[], { AAMIO_HOST: "", AAMIO_BOARD: "" }, null],
    [[], { AAMIO_HOST: "https://aamio.at//", AAMIO_BOARD: "https://board.aamio.at/" }, null],
    [[], { AAMIO_HOST: "HTTPS://AAMIO.AT" }, "public_service_only"],
    [[], { AAMIO_HOST: "https://aamio.at:443" }, "public_service_only"],
    [[], { AAMIO_BOARD: "https://aamio.at" }, "public_service_only"],
    [["--host", "http://127.0.0.1:9", "--home", join(root, "missing")], {}, "public_service_only"],
  ];
  const said = await Promise.all(asked.map(([args, env]) => run(root, [...(args.includes("--home") ? [] : ["--home", home]), ...args, "contact", "show"], { env })));
  for (const [index, [args, env, code]] of asked.entries()) {
    const where = `${args.join(" ")} ${JSON.stringify(env)}`;
    assert.equal(said[index].status, code ? 1 : 0, `${where}: ${said[index].stderr}`);
    expectAnswer(answer(said[index], where), code ? { error_code: code } : ALICE.expect, ALICE.key_file, where);
  }
  assert.deepEqual(await settled(root), before);
});

test("contact show answers beside the process that holds the home, and takes nothing from it", async (t) => {
  const runtime = await held(t);
  const key = join(runtime.home, "key");
  const before = await settled(runtime.root);
  const said = await run(runtime.root, ["--home", runtime.home, "contact", "show"]);
  assert.equal(said.status, 0, said.stderr);
  assert.deepEqual(answer(said, "held"), ALICE.expect);
  assert.deepEqual(await settled(runtime.root), before, "no lock is taken, and nothing is written");
  assert.equal(readFileSync(key, "utf8"), ALICE.key_file);
});
