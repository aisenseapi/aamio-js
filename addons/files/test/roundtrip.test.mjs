// Whole transfers with the program aamio-files, each side a process of its own, against the fake aamio from aamio-js's
// tests over HTTP on the loopback. Node to Node always; Node to Python and Python to Node with AAMIO_TEST_PYTHON and
// AAMIO_PYTHON_CHECKOUT, a checkout of aamio-python whose src and addons/files/python/src the Python side runs from.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createSocket } from "node:dgram";
import { createServer } from "node:http";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeAamio } from "../../../test/fake-aamio.mjs";
import { serveFake } from "../../../test/serve-fake.mjs";

const CORE = fileURLToPath(new URL("../../../", import.meta.url));
const ADDON = fileURLToPath(new URL("../", import.meta.url));
const PROGRAM = join(ADDON, "bin", "aamio-files.js");
const PYTHON = process.env.AAMIO_TEST_PYTHON;
const CHECKOUT = process.env.AAMIO_PYTHON_CHECKOUT;

/** This add-on in the home, as npm install --prefix leaves it, without running npm. */
function install(home) {
  const root = join(home, "addon-packages", "npm");
  const dir = join(root, "node_modules", "aamio-files");
  mkdirSync(dir, { recursive: true });
  for (const name of ["package.json", "aamio-addon.json", "process.js", "src"]) cpSync(join(ADDON, name), join(dir, name), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { "aamio-files": "0.6.0" } }));
}

/** The lan transport from aamio-js in the home as well, as npm install --prefix leaves it. */
function installLan(home) {
  const root = join(home, "addon-packages", "npm");
  const dir = join(root, "node_modules", "aamio-lan");
  mkdirSync(dir, { recursive: true });
  for (const name of ["package.json", "aamio-addon.json", "transport.js"]) cpSync(join(CORE, "addons", "lan", name), join(dir, name));
  const top = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  top.dependencies["aamio-lan"] = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
  writeFileSync(join(root, "package.json"), JSON.stringify(top));
}

/** A UDP port on 127.0.0.1 that nothing holds now, as the system gives one. */
function freeUdpPort() {
  return new Promise((resolve, reject) => {
    const socket = createSocket("udp4");
    socket.once("error", reject);
    socket.bind(0, "127.0.0.1", () => {
      const { port } = socket.address();
      socket.close(() => resolve(port));
    });
  });
}

/** A process that runs to its end: its exit code and what it wrote. */
function finished(child) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}

/** The first line of a process's output that has text in it, or what it wrote by the time it ended. */
function lineWith(child, text, seconds = 40) {
  return new Promise((resolve, reject) => {
    let seen = "";
    const timer = setTimeout(() => reject(new Error(`no line with ${text} in ${seconds} s: ${seen}`)), seconds * 1000);
    const look = (chunk) => {
      seen += chunk;
      if (seen.includes(text)) {
        clearTimeout(timer);
        child.stdout.off("data", look);
        resolve(seen);
      }
    };
    child.stdout.on("data", look);
  });
}

async function world(t, { broken = false } = {}) {
  const fake = new FakeAamio({ now: Math.floor(Date.now() / 1000) });
  const failed = [];
  if (broken) {
    // Every other read that waits on a channel fails, the first of them too: dropped, and then a proxy's 502.
    const answer = fake.answer.bind(fake);
    const reads = new Map();
    fake.answer = async (url, init) => {
      const at = init.method === "GET" && /^\/([a-z2-7]{20})\/.*wait\//.exec(url.pathname)?.[1];
      if (!at) return answer(url, init);
      reads.set(at, (reads.get(at) ?? 0) + 1);
      if (reads.get(at) % 2 === 0) return answer(url, init);
      failed.push(at);
      if (reads.get(at) % 4 === 1) throw new Error("the connection is dropped here");
      return new Response("<html>Bad gateway</html>", { status: 502, headers: { "Content-Type": "text/html" } });
    };
  }
  const { env, cli } = await serveFake(t, fake);
  for (const name of Object.keys(env)) if (/^AAMIO_(STORAGE_|BIG_FILES_STORAGE)/.test(name)) delete env[name];
  const root = mkdtempSync(join(tmpdir(), "aamio-files-roundtrip-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const nodeEnv = { ...env, AAMIO_FILES_CORE: CORE, NO_PROXY: "127.0.0.1,localhost" };
  const pythonEnv = PYTHON && CHECKOUT ? {
    ...env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1", NO_PROXY: "127.0.0.1,localhost", AAMIO_ADDONS: "aamio_files,aamio_lan",
    PYTHONPATH: [join(CHECKOUT, "src"), join(CHECKOUT, "addons", "files", "python", "src"), join(CHECKOUT, "addons", "lan", "src"), env.PYTHONPATH].filter(Boolean).join(delimiter),
  } : null;
  const node = async (home, ...words) => {
    const done = await cli(home, ...words);
    assert.equal(done.status, 0, done.stderr + done.stdout);
    return JSON.parse(done.stdout);
  };
  // Never spawnSync: the fake answers from this process, and a blocked loop would leave the command waiting for it.
  const python = async (home, ...words) => {
    const done = await finished(spawn(PYTHON, ["-m", "aamio", "--home", home, ...words], { env: pythonEnv, stdio: ["ignore", "pipe", "pipe"] }));
    assert.equal(done.status, 0, done.stderr + done.stdout);
    return JSON.parse(done.stdout);
  };
  /** A home of the runtime's kind, with this add-on in it and enabled. */
  const home = async (name, kind = "node", env = {}) => {
    const dir = join(root, name);
    if (kind === "node") {
      const made = await node(dir, "init");
      install(dir);
      await node(dir, "addon", "enable", "files");
      return { dir, kind, env, key: made.key, cli: (...words) => node(dir, ...words) };
    }
    const made = await python(dir, "init");
    return { dir, kind, env, key: made.key, cli: (...words) => python(dir, ...words) };
  };
  const files = (at, ...words) => {
    const [command, args, environment] = at.kind === "node"
      ? [process.execPath, [PROGRAM, "--home", at.dir, "--timeout", "25", ...words], nodeEnv]
      : [PYTHON, ["-u", "-m", "aamio_files", "--home", at.dir, "--timeout", "25", ...words], pythonEnv];
    return spawn(command, args, { env: { ...environment, ...at.env }, stdio: ["pipe", "pipe", "pipe"] });
  };
  return { root, home, files, failed };
}

/** null selects --accept-if. Otherwise consent is exactly what the receiver types, including Enter if present. */
async function transfer(t, senderKind, receiverKind, { consent = null, open = false, broken = false } = {}) {
  const { root, home, files, failed } = await world(t, { broken });
  const card = await home("card", senderKind);
  const pc = await home("pc", receiverKind);
  await pc.cli("partner", "add", "card", card.key);
  await card.cli("partner", "add", "pc", pc.key);
  const source = join(root, "måling.bin");
  writeFileSync(source, Buffer.from(Array.from({ length: 16384 }, (_, i) => i % 256)));
  const folder = join(root, "out");
  mkdirSync(folder);
  const rule = consent === null ? ["--accept-if", "name=måling.bin,max-bytes=16384"] : [];
  const receive = files(pc, "receive", "card", folder, ...rule);
  const received = finished(receive);
  await lineWith(receive, "Waiting for a file offer from");
  const send = files(card, "send", "pc", source);
  const sent = finished(send);
  if (consent !== null) await lineWith(receive, "Accept and save this file? [y/N]");
  if (open) receive.stdin.write(consent);
  else receive.stdin.end(consent ?? "");
  const [from, to] = await Promise.all([sent, received]);
  return { from, to, source, folder, failed };
}

test("a file of 16 KiB goes from Node to Node, taken by the owner's rule, checked and saved", async (t) => {
  const { from, to, source, folder } = await transfer(t, "node", "node");
  assert.equal(from.status, 0, from.stdout + from.stderr + to.stdout + to.stderr);
  assert.equal(to.status, 0, to.stdout + to.stderr);
  assert.match(from.stdout, /Offer sent to pc: måling\.bin \(16384 bytes\), transfer [0-9a-f]{32}\./);
  assert.match(from.stdout, /Received by pc: måling\.bin {2}SHA-256 [0-9a-f]{64}/);
  assert.match(to.stdout, /Accepted: rule 1 fits/);
  assert.match(to.stdout, /Saved and checked:/);
  assert.deepEqual(readFileSync(join(folder, "måling.bin")), readFileSync(source));
});

test("a no on the terminal declines, both ends say so with code 2, and nothing is saved", async (t) => {
  const { from, to, folder } = await transfer(t, "node", "node", { consent: "nei\n" });
  assert.equal(from.status, 2, from.stdout + from.stderr);
  assert.equal(to.status, 2, to.stdout + to.stderr);
  assert.match(from.stdout, /The receiver declined\. No file content was sent\./);
  assert.match(to.stdout, /Declined\./);
  assert.deepEqual(readdirSync(folder), []);
});

test("a yes on the terminal takes the file", async (t) => {
  const { from, to, source, folder } = await transfer(t, "node", "node", { consent: "ja\n" });
  assert.equal(from.status, 0, from.stdout + from.stderr + to.stdout + to.stderr);
  assert.equal(to.status, 0, to.stdout + to.stderr);
  assert.deepEqual(readFileSync(join(folder, "måling.bin")), readFileSync(source));
});

for (const [answer, expected] of [["y\n", 0], [" YES \t\r\n", 0], ["\ufeffy\r\n", 0], ["\n", 2], ["", 2], ["yes", 2], ["yesterday\n", 2]]) {
  test(`terminal consent: ${JSON.stringify(answer)}`, async (t) => {
    const { from, to, folder, source } = await transfer(t, "node", "node", { consent: answer });
    assert.deepEqual([from.status, to.status], [expected, expected], from.stderr + to.stderr);
    if (expected === 0) assert.deepEqual(readFileSync(join(folder, "måling.bin")), readFileSync(source));
    else assert.deepEqual(readdirSync(folder), []);
  });
}

test("a program that answers and keeps the pipe open is not waited for", { timeout: 40_000 }, async (t) => {
  // Up to 0.5.0 the receiver saved the file, sent the receipt and then stood there until the pipe was closed.
  for (const [answer, expected] of [["y\n", 0], ["n\n", 2]]) {
    const { from, to } = await transfer(t, "node", "node", { consent: answer, open: true });
    assert.deepEqual([from.status, to.status], [expected, expected], from.stderr + to.stderr);
  }
});

test("an offer sent before the receiver started is passed over and said so, and the same file sent again is taken", { timeout: 120_000 }, async (t) => {
  // The receiver marks what its inbox held when it started by the count the service gives with every read. The fake
  // answered without that count, so here, and nowhere else, an offer from before was taken for a new one.
  const { root, home, files } = await world(t);
  const card = await home("card");
  const pc = await home("pc");
  await pc.cli("partner", "add", "card", card.key);
  await card.cli("partner", "add", "pc", pc.key);
  const source = join(root, "måling.bin");
  writeFileSync(source, Buffer.from(Array.from({ length: 16384 }, (_, i) => i % 256)));
  const folder = join(root, "out");
  mkdirSync(folder);
  const receiving = (...before) => {
    const receive = files(pc, ...before, "receive", "card", folder, "--accept-if", "name=måling.bin,max-bytes=16384");
    receive.stdin.end();
    return receive;
  };
  // pc listens once and gives up, so card knows where its inbox is. The last --timeout given is the one that counts.
  const once = await finished(receiving("--timeout", "1"));
  assert.equal(once.status, 1, once.stdout + once.stderr);
  assert.match(once.stderr, /Timed out waiting for offer\./);
  // Nobody listens now. The offer is in the inbox when the sender says it is sent, and the sender waits three seconds.
  const early = files(card, "--timeout", "3", "send", "pc", source);
  const gaveUp = finished(early);
  await lineWith(early, "Offer sent to pc");
  const receive = receiving("--timeout", "60");
  const received = finished(receive);
  await lineWith(receive, "Skipped an offer that came before this receive started");
  const first = await gaveUp;
  assert.equal(first.status, 1, first.stdout + first.stderr);
  assert.match(first.stderr, /Timed out waiting for accept\/decline\./);
  const id = /Offer sent to pc: måling\.bin \(16384 bytes\), transfer ([0-9a-f]{32})\./.exec(first.stdout)[1];
  assert.deepEqual(readdirSync(folder), [], "nothing is saved from the offer that was passed over");
  const [from, to] = await Promise.all([finished(files(card, "send", "pc", source)), received]);
  assert.deepEqual([from.status, to.status], [0, 0], from.stdout + from.stderr + to.stdout + to.stderr);
  assert.ok(to.stdout.includes(`Skipped an offer that came before this receive started: transfer ${id}. The sender can send it again.`), to.stdout);
  assert.match(from.stdout, /Received by pc: måling\.bin {2}SHA-256 [0-9a-f]{64}/);
  assert.ok(!from.stdout.includes(id), "the file sent again is a transfer of its own");
  assert.match(to.stdout, /Accepted: rule 1 fits/);
  assert.deepEqual(readFileSync(join(folder, "måling.bin")), readFileSync(source));
});

const python = !(PYTHON && CHECKOUT) && "AAMIO_TEST_PYTHON and AAMIO_PYTHON_CHECKOUT name the Python edition";

for (const [sender, receiver] of [["node", "node"], ["node", "python"], ["python", "node"]]) {
  test(`a file from ${sender} to ${receiver} comes through a network that breaks every other read, and both ends are told`,
    { skip: (sender === "python" || receiver === "python") && python }, async (t) => {
      const { from, to, source, folder, failed } = await transfer(t, sender, receiver, { broken: true });
      assert.deepEqual([from.status, to.status], [0, 0], from.stdout + from.stderr + to.stdout + to.stderr);
      assert.match(from.stdout, /Received by pc: måling\.bin/);
      assert.deepEqual(readFileSync(join(folder, "måling.bin")), readFileSync(source));
      assert.equal(new Set(failed).size, 2, "a read failed on both sides");
      for (const side of [from, to]) assert.match(side.stderr, /No answer from aamio \(no connection\)\. Trying again\./);
    });
}

/** A storage API on loopback, with no access to the file name, partner, key or plaintext. */
async function storageHost(t) {
  const seen = [];
  const object = randomUUID();
  const token = createHash("sha256").update(object).digest("hex");
  let blob, hash, last;
  const server = createServer(async (req, res) => {
    seen.push(req.method);
    if (req.url === "/files/max_downloads/3" && req.method === "POST") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      try {
        const form = await new Response(Buffer.concat(chunks), { headers: req.headers }).formData();
        const file = form.get("file");
        if ([...form.keys()].length !== 1 || file?.name !== "blob.bin" || file.type !== "application/octet-stream") {
          return res.writeHead(400).end();
        }
        blob = Buffer.from(await file.arrayBuffer());
      } catch {
        return res.writeHead(400).end();
      }
      hash = createHash("sha256").update(blob).digest("hex");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ storage_id: object, sha256_hash: hash, bytes: blob.length, delete_token: token }));
    } else if (blob && req.url === `/files/${object}/delete` && req.method === "POST" && req.headers.authorization === "Bearer " + token) {
      [last, blob] = [blob, undefined];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, id: object, deleted: true }));
    } else if (req.method === "GET" && blob && req.url === `/files/${object}/sha256/${hash}`) {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(blob);
    } else {
      res.writeHead(400).end();
    }
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const env = { AAMIO_BIG_FILES_STORAGE: "custom", AAMIO_STORAGE_URL: `http://127.0.0.1:${server.address().port}/files` };
  return { env, seen, blob: () => blob, deleted: () => last, token };
}

for (const scenario of ["direct", "large", "declined"]) {
  test(`--ready: sender starts first, ${scenario}, one offer and no extra upload`, { timeout: 60_000 }, async (t) => {
    const { root, home, files } = await world(t);
    const store = await storageHost(t);
    const card = await home("card", "node", { ...store.env });
    const pc = await home("pc", "node", { ...store.env });
    await pc.cli("partner", "add", "card", card.key);
    await card.cli("partner", "add", "pc", pc.key);
    const source = join(root, "sample.bin");
    const dest = join(root, "out");
    mkdirSync(dest);
    const bytes = Buffer.alloc(scenario === "direct" ? 16384 : 16777216, 71);
    writeFileSync(source, bytes);
    // Leave one address published. The first request there will be below the reader floor.
    if (scenario === "direct") {
      const earlier = files(pc, "--timeout", "1", "receive", "card", dest, "--ready");
      earlier.stdin.end();
      const result = await finished(earlier);
      assert.equal(result.status, 1, result.stdout + result.stderr);
    }
    const send = files(card, "send", "pc", source, "--allow-storage", "--ready");
    send.stdin.end();
    const sent = finished(send);
    await lineWith(send, scenario === "direct" ? "Waiting for ready from pc (request sent)" : "Waiting for ready from pc (offline)");
    assert.deepEqual(store.seen, []);
    const rule = scenario === "declined" ? "name=other.bin" : "name=sample.bin";
    const receive = files(pc, "receive", "card", dest, "--ready", "--allow-storage", "--accept-if", rule);
    receive.stdin.end();
    const [from, to] = await Promise.all([sent, finished(receive)]);
    const expected = scenario === "declined" ? 2 : 0;
    assert.deepEqual([from.status, to.status], [expected, expected], from.stdout + from.stderr + to.stdout + to.stderr);
    assert.equal(from.stdout.match(/Offer sent to pc/g)?.length, 1);
    assert.deepEqual(store.seen, scenario === "large" ? ["POST", "GET", "POST"] : []);
    if (scenario === "declined") assert.deepEqual(readdirSync(dest), []);
    else assert.deepEqual(readFileSync(join(dest, "sample.bin")), bytes);
  });
}

test("--ready: a legacy receiver never gets a premature offer", { timeout: 30_000 }, async (t) => {
  const { root, home, files } = await world(t);
  const card = await home("card");
  const pc = await home("pc");
  await pc.cli("partner", "add", "card", card.key);
  await card.cli("partner", "add", "pc", pc.key);
  const source = join(root, "sample.bin");
  const dest = join(root, "out");
  mkdirSync(dest);
  writeFileSync(source, "no fallback");
  const receive = files(pc, "--timeout", "4", "receive", "card", dest, "--accept-if", "name=sample.bin");
  const received = finished(receive);
  receive.stdin.end();
  await lineWith(receive, "Waiting for a file offer from");
  const send = files(card, "--timeout", "2", "send", "pc", source, "--ready");
  send.stdin.end();
  const [from, to] = await Promise.all([finished(send), received]);
  assert.deepEqual([from.status, to.status], [2, 1], from.stdout + from.stderr + to.stdout + to.stderr);
  assert.doesNotMatch(from.stdout, /Offer sent/);
  assert.match(from.stderr, /No ready signal from pc within 2 s\. No file offer was sent/);
  assert.deepEqual(readdirSync(dest), []);
});

/** Two homes that know each other, a file to send and a folder to take it in. */
async function readyPair(t) {
  const { root, home, files } = await world(t);
  const card = await home("card");
  const pc = await home("pc");
  await pc.cli("partner", "add", "card", card.key);
  await card.cli("partner", "add", "pc", pc.key);
  const source = join(root, "sample.bin");
  const dest = join(root, "out");
  mkdirSync(dest);
  const bytes = Buffer.alloc(4096, 53);
  writeFileSync(source, bytes);
  /** One command with --ready unless told otherwise: what it has written so far, and its end. */
  const run = (at, seconds, words, ready = true) => {
    const child = files(at, "--timeout", String(seconds), ...words, ...(ready ? ["--ready"] : []));
    child.stdin.end();
    const all = { text: "" };
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { all.text += chunk; });
    const wrote = async (words, within = 40) => {
      const until = Date.now() + within * 1000;
      while (!all.text.includes(words)) {
        assert.ok(Date.now() < until && child.exitCode === null, `never wrote ${words}: ${all.text}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    return { child, all, wrote, done: finished(child) };
  };
  const send = (seconds, ready = true) => run(card, seconds, ["send", "pc", source], ready);
  const receive = (seconds) => run(pc, seconds, ["receive", "card", dest, "--accept-if", "name=sample.bin,max-bytes=16384"]);
  /** The home gets an inbox, and takes it to have 180 s and seconds left: the runtime renews one with 180 or less. */
  const renewsSoon = async (at, partner, seconds) => {
    await run(at, 1, ["receive", partner, dest, "--accept-if", "name=none.bin"]).done;
    const path = join(at.dir, "state.json");
    const state = JSON.parse(readFileSync(path, "utf8"));
    const inbox = state.channels.filter((channel) => channel.label === "inbox");
    assert.equal(inbox.length, 1);
    inbox[0].expire_at = Math.floor(Date.now() / 1000) + 180 + seconds;
    writeFileSync(path, JSON.stringify(state));
  };
  return { card, pc, source, dest, bytes, send, receive, renewsSoon };
}

// The review of 1 January 2027. The reader of a renewed inbox had no floor, so no ready frame counted there: the program
// wrote that the inbox was renewed, and heard nobody for the rest of its wait.
for (const side of ["receive", "send"]) {
  test(`--ready: a ${side} whose inbox is renewed during the wait still takes the handshake`, { timeout: 90_000 }, async (t) => {
    const { card, pc, dest, bytes, send, receive, renewsSoon } = await readyPair(t);
    let from;
    let to;
    if (side === "receive") {
      await renewsSoon(pc, "card", 4);
      to = receive(40);
      await to.wrote("The inbox is renewed");
      from = send(20);
    } else {
      // The receiver has been up before, so its address is published: the sender asks there, and waits for the answer.
      await receive(1).done;
      await renewsSoon(card, "pc", 3);
      from = send(30);
      await from.wrote("The inbox is renewed");
      to = receive(30);
    }
    const [sent, taken] = await Promise.all([from.done, to.done]);
    assert.deepEqual([sent.status, taken.status], [0, 0], from.all.text + to.all.text);
    assert.deepEqual(readFileSync(join(dest, "sample.bin")), bytes);
  });
}

// The first request held the receive for the rest of its wait: a sender that asked, stopped before its offer and was
// started again got no answer, while the receiver stood there waiting.
test("--ready: a sender that starts again is answered", { timeout: 60_000 }, async (t) => {
  const { card, source, dest, bytes, send, receive } = await readyPair(t);
  const to = receive(30);
  await to.wrote("Waiting for a file offer");
  // What a sender that asked and went away left behind: its request, as the program writes it.
  const gone = { v: 1, kind: "ready_request", id: "ab".repeat(16), sha256: createHash("sha256").update(readFileSync(source)).digest("hex") };
  await card.cli("send", "pc", "aamio-files ready_request", "--data", JSON.stringify({ files: gone }));
  const from = send(15);
  const [sent, taken] = await Promise.all([from.done, to.done]);
  assert.deepEqual([sent.status, taken.status], [0, 0], from.all.text + to.all.text);
  assert.deepEqual(readFileSync(join(dest, "sample.bin")), bytes);
});

// A sender without --ready, as aamio-files 0.5.2 sends: both waited out their time without a word.
test("--ready: an offer without a ready request is declined, and both are told why", { timeout: 60_000 }, async (t) => {
  const { dest, send, receive } = await readyPair(t);
  const to = receive(12);
  await to.wrote("Waiting for a file offer");
  const began = Date.now();
  const from = send(10, false);
  const sent = await from.done;
  assert.equal(sent.status, 2, from.all.text);
  assert.ok(Date.now() - began < 8000, from.all.text);
  assert.match(from.all.text, /The receiver declined/);
  const taken = await to.done;
  assert.equal(taken.status, 1, to.all.text);
  assert.match(to.all.text, /came without a ready request/);
  assert.deepEqual(readdirSync(dest), []);
});

// A read begun as the wait ended was cut by its own deadline and said as a connection that failed.
test("--ready: a sender that waits for the receiver says nothing of a lost connection", { timeout: 60_000 }, async (t) => {
  const { dest, bytes, send, receive } = await readyPair(t);
  const from = send(30);
  await from.wrote("Waiting for ready from pc");
  await new Promise((resolve) => setTimeout(resolve, 6500));
  const to = receive(30);
  const [sent, taken] = await Promise.all([from.done, to.done]);
  assert.deepEqual([sent.status, taken.status], [0, 0], from.all.text + to.all.text);
  assert.doesNotMatch(from.all.text + to.all.text, /No answer from aamio/);
  assert.deepEqual(readFileSync(join(dest, "sample.bin")), bytes);
});

for (const [sender, receiver] of [["node", "node"], ["node", "python"], ["python", "node"]]) {
  test(`a large file from ${sender} to ${receiver} goes through the selected storage only after consent`,
    { skip: (sender === "python" || receiver === "python") && python }, async (t) => {
      const { root, home, files } = await world(t);
      const store = await storageHost(t);
      const card = await home("card", sender, { ...store.env });
      const pc = await home("pc", receiver, { ...store.env });
      await pc.cli("partner", "add", "card", card.key);
      await card.cli("partner", "add", "pc", pc.key);
      const source = join(root, "large.bin");
      const folder = join(root, "out");
      mkdirSync(folder);
      const data = Buffer.alloc(65536, 73);
      writeFileSync(source, data);
      const attempt = async (rule = true) => {
        const receive = files(pc, "receive", "card", folder, ...(rule ? ["--accept-if", "name=large.bin"] : []));
        const received = finished(receive);
        await lineWith(receive, "Waiting for a file offer from");
        receive.stdin.end(rule ? "" : "yes\n");
        const send = files(card, "send", "pc", source, "--allow-storage");
        send.stdin.end();
        return Promise.all([finished(send), received]);
      };
      if (sender === "node" && receiver === "node") {
        const send = files(card, "send", "pc", source);
        send.stdin.end("y\n");
        const refused = await finished(send);
        assert.equal(refused.status, 2, refused.stdout + refused.stderr);
        assert.doesNotMatch(refused.stdout, /Offer sent/);
        assert.deepEqual(store.seen, [], "a piped sender cannot approve an upload");
        pc.env.AAMIO_STORAGE_PARTNER_KEY = pc.key;
        const [from, to] = await attempt();
        assert.equal(from.status, 2, from.stderr + from.stdout);
        assert.equal(to.status, 2, to.stderr + to.stdout);
        assert.deepEqual(store.seen, [], "a rule and a grant for someone else do not authorize fetching");
        assert.deepEqual(readdirSync(folder), []);
        pc.env.AAMIO_STORAGE_PARTNER_KEY = card.key;
        const [pipedSender, pipedReceiver] = await attempt(false);
        assert.equal(pipedSender.status, 2);
        assert.equal(pipedReceiver.status, 2);
        assert.deepEqual(store.seen, [], "a piped answer cannot approve on someone's behalf");
        assert.deepEqual(readdirSync(folder), []);
      }
      pc.env.AAMIO_STORAGE_PARTNER_KEY = card.key;
      const [from, to] = await attempt();
      assert.equal(from.status, 0, from.stdout + from.stderr + to.stdout + to.stderr);
      assert.equal(to.status, 0, to.stdout + to.stderr);
      assert.deepEqual(store.seen, ["POST", "GET", "POST"]);
      assert.equal(store.blob(), undefined, "the sender has deleted it");
      assert.match(from.stdout, /The encrypted file is deleted from the storage service\./);
      assert.ok(![from.stdout, from.stderr, to.stdout, to.stderr].some((text) => text.includes(store.token)));
      assert.equal(store.deleted().length, data.length + 40);
      assert.ok(!store.deleted().includes(data.subarray(0, 32)));
      assert.deepEqual(readFileSync(join(folder, "large.bin")), data);
      assert.match(from.stdout, /Received by pc/);
    });
}

test("a file goes from Node to Python's aamio-files, and is saved there", { skip: python }, async (t) => {
  const { from, to, source, folder } = await transfer(t, "node", "python");
  assert.equal(from.status, 0, from.stdout + from.stderr + to.stdout + to.stderr);
  assert.equal(to.status, 0, to.stdout + to.stderr);
  assert.match(from.stdout, /Received by pc/);
  assert.deepEqual(readFileSync(join(folder, "måling.bin")), readFileSync(source));
});

test("a file goes from Python's aamio-files to Node, and is saved here", { skip: python }, async (t) => {
  const { from, to, source, folder } = await transfer(t, "python", "node");
  assert.equal(from.status, 0, from.stdout + from.stderr + to.stdout + to.stderr);
  assert.equal(to.status, 0, to.stdout + to.stderr);
  assert.match(from.stdout, /Received by pc/);
  assert.deepEqual(readFileSync(join(folder, "måling.bin")), readFileSync(source));
});

/** card sends a file to pc over the lan transport on 127.0.0.1, each home of its runtime's kind. */
async function overLan(t, senderKind, receiverKind) {
  const { root, home, files } = await world(t);
  const [atCard, atPc] = [await freeUdpPort(), await freeUdpPort()];
  const lan = (own, peer) => ({ AAMIO_LAN_PORT: String(own), AAMIO_LAN_BIND: "127.0.0.1", AAMIO_LAN_BROADCAST: "none", AAMIO_LAN_PEERS: `127.0.0.1:${peer}` });
  const card = await home("card", senderKind, lan(atCard, atPc));
  const pc = await home("pc", receiverKind, lan(atPc, atCard));
  for (const at of [card, pc]) {
    if (at.kind !== "node") continue;
    installLan(at.dir);
    await at.cli("addon", "enable", "lan");
  }
  await pc.cli("partner", "add", "card", card.key);
  await card.cli("partner", "add", "pc", pc.key);
  await pc.cli("transport", "bind", "card", "lan");
  await card.cli("transport", "bind", "pc", "lan");
  const source = join(root, "rapport.txt");
  writeFileSync(source, "over lokalnettet\n".repeat(400));
  const folder = join(root, "out");
  mkdirSync(folder);
  const receive = files(pc, "receive", "card", folder, "--accept-if", "name=rapport.txt");
  const received = finished(receive);
  await lineWith(receive, "Waiting for a file offer from");
  const send = files(card, "send", "pc", source);
  const [from, to] = await Promise.all([finished(send), received]);
  receive.stdin.end();
  return { from, to, source, folder };
}

for (const [senderKind, receiverKind] of [["node", "node"], ["node", "python"], ["python", "node"]]) {
  const named = { node: "Node", python: "Python" };
  const between = senderKind === receiverKind ? "two Node homes" : `${named[senderKind]} and ${named[receiverKind]}`;
  test(`a file goes over the local network from ${named[senderKind]} to ${named[receiverKind]}, ${between} bound to the lan transport`,
    { skip: (senderKind === "python" || receiverKind === "python") && python }, async (t) => {
      const { from, to, source, folder } = await overLan(t, senderKind, receiverKind);
      assert.equal(from.status, 0, from.stdout + from.stderr + to.stdout + to.stderr);
      assert.equal(to.status, 0, to.stdout + to.stderr);
      assert.match(from.stdout, /Over lan: the frames take less than one second on the medium/);
      assert.match(from.stdout, /Received by pc: rapport\.txt/);
      assert.match(to.stdout, /Via: lan, less than one second on the medium/);
      assert.match(to.stdout, /card has acknowledged that the file is saved\./);
      assert.deepEqual(readFileSync(join(folder, "rapport.txt")), readFileSync(source));
    });
}
