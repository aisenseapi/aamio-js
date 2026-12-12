/**
 * A first contact on the local network, with no service between (step 4 of first contact), in the Node runtime: a card
 * with a place on the local network, a poke sent there as one signed datagram, heard and checked by the home that made
 * the card, answered once over aamio-lan, and read by whoever knocked, whose contact opens with it. Two homes in this
 * process, each with aamio-lan and aamio-discovery installed as npm leaves them, on 127.0.0.1 with no broadcast and no
 * peer named: a frame reaches the other home only at the address of a contact. The same as aamio-python's
 * tests/test_poke_lan.py.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createSocket } from "node:dgram";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Keys } from "../src/aamio.js";
import { probe } from "../src/node-addon-process.js";
import { enable } from "../src/node-addons.js";
import { initIdentity } from "../src/node-identity.js";
import * as knock from "../src/node-knock.js";
import { NodeRuntime, discoveryPort } from "../src/node-runtime.js";
import { profileRecord } from "../src/node-transports.js";

const NOWHERE = "http://127.0.0.1:9";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const runFile = promisify(execFile);
const packages = {
  "aamio-lan": fileURLToPath(new URL("../addons/lan/", import.meta.url)),
  "aamio-discovery": fileURLToPath(new URL("../addons/discovery/", import.meta.url)),
};

async function freePorts(count) {
  const sockets = [];
  for (let i = 0; i < count; i++) {
    const socket = createSocket("udp4");
    await new Promise((resolve) => socket.bind(0, "127.0.0.1", resolve));
    sockets.push(socket);
  }
  const ports = sockets.map((socket) => socket.address().port);
  await Promise.all(sockets.map((socket) => new Promise((resolve) => socket.close(resolve))));
  return ports;
}

const lanVariables = (port) => ({ AAMIO_LAN_PORT: String(port), AAMIO_LAN_BIND: "127.0.0.1", AAMIO_LAN_BROADCAST: "none", AAMIO_LAN_PEERS: "" });

/** A home with aamio-lan and aamio-discovery as npm leaves them in its folder for add-ons, both enabled with the probe. */
async function homeWithBoth(dir, name) {
  const home = join(dir, name);
  await initIdentity(home);
  const root = join(home, "addon-packages", "npm");
  const dependencies = {};
  for (const [pkgName, source] of Object.entries(packages)) {
    const pack = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
    const target = join(root, "node_modules", pkgName);
    for (const file of ["package.json", ...(pack.files ?? ["aamio-addon.json", "transport.js"])]) {
      try {
        mkdirSync(dirname(join(target, file)), { recursive: true });
        copyFileSync(join(source, file), join(target, file));
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
    }
    dependencies[pkgName] = pack.version;
  }
  writeFileSync(join(root, "package.json"), JSON.stringify({ private: true, dependencies }));
  await enable(home, "lan", { probe });
  await enable(home, "discovery", { probe });
  return home;
}

/** Homes a and b, open in this process, and three ports: a's transport, b's transport, and the one pokes go to. */
async function meet(t) {
  const dir = mkdtempSync(join(tmpdir(), "aamio-poke-lan-"));
  const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_STATE_HOME: process.env.XDG_STATE_HOME, AAMIO_DISCOVERY_PORT: process.env.AAMIO_DISCOVERY_PORT };
  const opened = [];
  t.after(async () => {
    for (const runtime of opened) await runtime.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  process.env.LOCALAPPDATA = join(dir, "state");
  process.env.XDG_STATE_HOME = join(dir, "state");
  const ports = await freePorts(3);
  process.env.AAMIO_DISCOVERY_PORT = String(ports[2]);
  const at = { a: await homeWithBoth(dir, "a"), b: await homeWithBoth(dir, "b") };
  const open = async (name) => {
    const runtime = await NodeRuntime.open({ home: at[name], host: NOWHERE, board: NOWHERE, archive: true });
    opened.push(runtime);
    runtime.transportService().environ = { ...process.env, ...lanVariables(name === "a" ? ports[0] : ports[1]) };
    return runtime;
  };
  return { a: await open("a"), b: await open("b"), ports, open };
}

async function doorCard(b, ports) {
  await b.scopeNew("hall");
  await b.pokeDoor("hall", true);
  const card = await b.scopeCard("hall", { via: ["lan"] });
  assert.ok(card.card.includes(`v=lan:127.0.0.1:${ports[1]}`), card.card);
  return card;
}

/**
 * Whether a socket is bound to this UDP port, read from the system's own table and never by binding it. Windows does not
 * tell Node that a datagram went to a port nobody holds, so the way the Python test asks does not work here.
 */
async function udpBound(port) {
  if (process.platform === "linux") {
    const end = `:${port.toString(16).toUpperCase().padStart(4, "0")}`;
    return ["/proc/net/udp", "/proc/net/udp6"].some((file) => {
      try {
        return readFileSync(file, "utf8").split("\n").slice(1).some((line) => (line.trim().split(/\s+/)[1] ?? "").endsWith(end));
      } catch {
        return false;
      }
    });
  }
  const { stdout } = await runFile("netstat", ["-an", "-p", "udp"], { windowsHide: true, timeout: 30000 });
  return stdout.split(/\r?\n/).some((line) => line.includes(`127.0.0.1:${port} `) || line.includes(`127.0.0.1.${port} `));
}

let seesPorts = null;

/**
 * Whether udpBound tells a port held from a free one on this system, tried once on a socket of this process's own:
 * WSL 1 lists no socket in /proc/net/udp, and there a wait of a few seconds has to do.
 */
async function canSeePorts() {
  if (seesPorts === null) {
    const holder = createSocket("udp4");
    await new Promise((resolve) => holder.bind(0, "127.0.0.1", resolve));
    const port = holder.address().port;
    const held = await udpBound(port).catch(() => false);
    await new Promise((resolve) => holder.close(resolve));
    seesPorts = held && !(await udpBound(port).catch(() => true));
  }
  return seesPorts;
}

/**
 * b hears on the poke port for seconds while act runs, once b's listening is bound. Under load the add-on's process can
 * take seconds to start, and a fixed wait of two seconds with a window of six lost the knocks when the suites of two
 * runtimes ran at once.
 */
async function hearWhile(b, act, seconds = 12) {
  const hearing = b.pokeHear({ bind: "127.0.0.1", seconds });
  let settled = false;
  hearing.then(() => (settled = true), () => (settled = true));
  if (await canSeePorts()) {
    const until = Date.now() + 60000;
    while (!settled && Date.now() < until && !(await udpBound(discoveryPort()))) await sleep(50);
  } else {
    await sleep(3000);
  }
  const done = await act();
  return [await hearing, done];
}

const heardOnly = (b, texts) => {
  b.discoveryCall = async () => ({ status: "heard", cards: [], knocks: texts.map((text) => ({ knock: text, heard_from: ["127.0.0.1:1"] })), bound: ["127.0.0.1:1"], seconds: 1 });
};

test("two homes meet on the local network with no service between", async (t) => {
  const { a, b, ports } = await meet(t);
  const card = await doorCard(b, ports);
  const [heard, sent] = await hearWhile(b, () => a.pokeSend({ card: card.card, proof: card.proof, over: "lan", text: "Hei, er du der?" }));
  const postId = sent.post.id;
  assert.deepEqual([sent.post.over, sent.post.to, sent.poke.reach], ["lan", `127.0.0.1:${ports[2]}`, `lan:127.0.0.1:${ports[0]}`]);
  assert.deepEqual([sent.contact.role, sent.contact.state, sent.contact.key, sent.contact.lan], ["knocker", "waiting", b.keys.public, null]);
  assert.deepEqual([heard.pokes.map((one) => one.id), heard.refused, heard.heard], [[postId], {}, 1], "three datagrams, one poke");
  const shown = await b.pokeShow(postId);
  assert.deepEqual(shown.contact.reply, { available: true, over: "lan", reach: `lan:127.0.0.1:${ports[0]}`, seal_to: a.keys.public });
  assert.deepEqual([shown.contact.recipient, shown.contact.origins.map((one) => one.kind)], [{ mode: "door" }, ["lan"]]);

  await a.startTransports();
  const answer = await b.pokeAnswer(postId, "Ja, her er jeg.");
  assert.deepEqual([answer.over, answer.outcome, answer.reused, answer.reach], ["lan", "delivered", false, `lan:127.0.0.1:${ports[0]}`], JSON.stringify(answer));
  const [theirs] = await b.contactList();
  assert.deepEqual([theirs.role, theirs.state, theirs.key, theirs.lan, theirs.w], ["answerer", "open", a.keys.public, `lan:127.0.0.1:${ports[0]}`, null]);

  const got = await a.read({ wait: 10 });
  assert.deepEqual([got.map((message) => message.body.text), got[0].from_key, got[0].encrypted], [["Ja, her er jeg."], b.keys.public, true]);
  const [ours] = await a.contactList();
  assert.deepEqual([ours.state, ours.lan, ours.key], ["open", `lan:127.0.0.1:${ports[1]}`, b.keys.public]);
  const said = (await a.attentionTaken()).filter((note) => note.state === "contact_open");
  assert.equal(said.length, 1);
  assert.ok(said[0].what.endsWith(`, on the local network at lan:127.0.0.1:${ports[1]}.`), said[0].what);

  assert.equal((await b.pokeAnswer(postId, "Ja, her er jeg.")).reused, true);
  await assert.rejects(b.pokeAnswer(postId, "Noe helt annet."), (error) => error.code === "contact_conflict");
  for (const runtime of [a, b]) {
    assert.deepEqual(runtime.partnerList(), []);
    assert.deepEqual([runtime.transportService().config.bindings(), runtime.transportService().config.addresses()], [{}, {}], "no binding or address of a contact");
  }
});

test("an answer the other machine does not take goes nowhere and holds no contact", async (t) => {
  const { a, b, ports } = await meet(t);
  const card = await doorCard(b, ports);
  const [heard, sent] = await hearWhile(b, () => a.pokeSend({ card: card.card, proof: card.proof, over: "lan" }));
  assert.deepEqual(heard.pokes.map((one) => one.id), [sent.post.id]);
  // a is not running, so nothing answers b's ask on the local network; a short budget waits less.
  b.workBudget = 3;
  await assert.rejects(b.pokeAnswer(sent.post.id, "Hallo?"), (error) => error.code === "carry_not_sent" && error.message.includes("no contact is held for it"));
  assert.deepEqual(await b.contactList(), []);
  const mark = Object.values(b.effects).find((value) => value?.post_id === sent.post.id);
  assert.deepEqual([mark.outcome, mark.over, mark.message_id], ["never_sent", "lan", null]);
});

test("hear takes in only what it checked here", async (t) => {
  const { a, b, ports } = await meet(t);
  const card = await doorCard(b, ports);
  const stranger = Keys.fromSeedHex("40".repeat(32));
  const now = Math.floor(Date.now() / 1000);
  const made = ({ keys = a.keys, on = card.card, madeAt = now } = {}) => Buffer.from(knock.make(keys, on, `lan:127.0.0.1:${ports[0]}`, "Hei", "Hallo", madeAt, 1800)).toString("utf8");
  await b.scopeNew("kitchen");
  const otherCard = (await b.scopeCard("kitchen", { via: ["lan"] })).card;
  await a.scopeNew("porch");
  const notOurs = (await a.scopeCard("porch")).card;
  const texts = [made(), made(), made({ on: otherCard }), made({ madeAt: now - 4000 }), made({ madeAt: now + 3600 }), made().replace("Hallo", "Hallå"), made({ keys: b.keys }),
    `AK1\nnot json\n${"s".repeat(86)}`, made({ keys: stranger, on: notOurs }), made({ keys: stranger })];
  heardOnly(b, texts);
  const said = await b.pokeHear({ bind: "127.0.0.1" });
  assert.equal(said.heard, texts.length);
  assert.deepEqual(said.pokes.map((one) => one.hash_prefix).sort(), [a.keys.hash.slice(0, 8), stranger.hash.slice(0, 8)].sort());
  assert.deepEqual(said.refused, { not_a_door: 1, knock_expired: 1, knock_ahead: 1, bad_signature: 1, own_knock: 1, invalid_knock: 1, not_our_card: 1 });
  assert.deepEqual((await b.pokeList()).pokes.map((one) => one.id).sort(), said.pokes.map((one) => one.id).sort(), "a poke heard twice is kept once");
  const again = await b.pokeHear({ bind: "127.0.0.1" });
  assert.deepEqual([again.pokes, again.refused], [[], said.refused], "heard again, nothing new is kept");
});

async function heardFromA(a, b, ports) {
  const card = await doorCard(b, ports);
  heardOnly(b, [Buffer.from(knock.make(a.keys, card.card, `lan:127.0.0.1:${ports[0]}`, "Hei", "Hallo", Math.floor(Date.now() / 1000), 1800)).toString("utf8")]);
  const [poke] = (await b.pokeHear({ bind: "127.0.0.1" })).pokes;
  return poke;
}

test("an answer whose home stopped while it was sent is never made again", async (t) => {
  const { a, b, ports } = await meet(t);
  const poke = await heardFromA(a, b, ports);
  const service = b.transportService();
  const calls = [];
  service.send = async () => {
    calls.push(1);
    throw new Error("stopped");
  };
  await assert.rejects(b.pokeAnswer(poke.id, "Ja, her er jeg."), /stopped/);
  // As after a restart: what effects.json kept is all there is.
  b.effects = JSON.parse(readFileSync(join(b.home, "effects.json"), "utf8"));
  const again = await b.pokeAnswer(poke.id, "Ja, her er jeg.");
  assert.equal(calls.length, 1, "the transport was called once, and never again for this poke");
  assert.deepEqual([again.outcome, again.reused, again.over, again.message_id], ["attempted", true, "lan", null]);
  assert.ok(again.note.includes("whether it went is unknown"));
  await assert.rejects(b.pokeAnswer(poke.id, "Andre ord."), (error) => error.code === "contact_conflict");
  const [held] = await b.contactList();
  assert.deepEqual([held.role, held.key, held.lan], ["answerer", a.keys.public, `lan:127.0.0.1:${ports[0]}`], "it may have gone, so the contact stays");
});

test("an answer the transport refused before anything went tries once more with the same words", async (t) => {
  const { a, b, ports } = await meet(t);
  const poke = await heardFromA(a, b, ports);
  const service = b.transportService();
  const calls = [];
  service.send = async (pk, content) => {
    calls.push(Buffer.from(content).toString("utf8"));
    if (calls.length === 1) throw Object.assign(new Error("the partner did not answer on lan within 30 seconds, so nothing was sent."), { code: "carry_not_sent" });
    assert.deepEqual(b.lanRoutesNow(), { [a.keys.public]: `lan:127.0.0.1:${ports[0]}` }, "the transport knows the key while the answer goes");
    return { via: "lan", profile: "sealed", mark: `${Buffer.from(a.keys.publicRaw).toString("hex")}:1:1`, status: "confirmed", sha256: "0".repeat(64), bytes: 1, sealed: true, waited: 0, ended: null };
  };
  await assert.rejects(b.pokeAnswer(poke.id, "Ja, her er jeg."), (error) => error.code === "carry_not_sent");
  assert.deepEqual([await b.contactList(), b.lanRoutesNow()], [[], {}]);
  await assert.rejects(b.pokeAnswer(poke.id, "Andre ord."), (error) => error.code === "contact_conflict");
  assert.equal(calls.length, 1, "the first words hold the poke's one answer");
  const went = await b.pokeAnswer(poke.id, "Ja, her er jeg.");
  assert.deepEqual([went.outcome, went.reused, calls.length, calls[0] === calls[1]], ["delivered", false, 2, true]);
  assert.equal((await b.pokeAnswer(poke.id, "Ja, her er jeg.")).reused, true);
  assert.equal(calls.length, 2);
  const [held] = await b.contactList();
  assert.ok(held.state === "open" && held.ends_in <= 3600);
});

test("a home started again before the answer came takes it", async (t) => {
  const { a, b, ports, open } = await meet(t);
  const card = await doorCard(b, ports);
  const [heard, sent] = await hearWhile(b, () => a.pokeSend({ card: card.card, proof: card.proof, over: "lan", text: "Hei" }));
  assert.deepEqual(heard.pokes.map((one) => one.id), [sent.post.id]);
  await a.close();
  const again = await open("a");
  await again.startTransports();
  const answer = await b.pokeAnswer(sent.post.id, "Hei!");
  const got = await again.read({ wait: 10 });
  assert.deepEqual([answer.outcome, got.map((message) => message.body.text)], ["delivered", ["Hei!"]], JSON.stringify(answer));
  const [ours] = await again.contactList();
  assert.deepEqual([ours.state, ours.lan], ["open", `lan:127.0.0.1:${ports[1]}`]);
});

test("only a poke sent on the local network opens a way in there", async (t) => {
  const { a, b, ports } = await meet(t);
  const place = `lan:127.0.0.1:${ports[1]}`;
  const now = [Date.now() / 1000, 1000.5];
  a.contactClock = () => [now[0], now[1], "the-same-boot"];
  await a.contactHold("a".repeat(32), "knocker", "", { key: b.keys.public, expect: { key: b.keys.public }, via: [place], card: true });
  assert.deepEqual(a.lanRoutesNow(), {});
  await a.contactHold("b".repeat(32), "knocker", "", { key: b.keys.public, expect: { key: b.keys.public }, w: "w7sender2inbox3addr4", pending_lan: place, via: [place], card: true });
  assert.deepEqual(a.lanRoutesNow(), {}, "answered at a reply address on the service, it is reached there");
  await a.contactHold("c".repeat(32), "knocker", "", { key: b.keys.public, expect: { key: b.keys.public }, pending_lan: place, via: [place], card: true });
  assert.deepEqual(a.lanRoutesNow(), { [b.keys.public]: place });
  await a.transportService().manifests();
  assert.equal(a.transportService().bound(), true);
  const waiting = (await a.contactList()).find((one) => one.id === "c".repeat(32));
  assert.deepEqual([waiting.state, waiting.lan], ["waiting", null]);
  now[0] += 3601;
  now[1] += 3601;
  assert.deepEqual(a.lanRoutesNow(), {}, "over when its contact is, without the contacts being read again");
});

test("a poke that may have gone keeps the way back, and one that surely did not does not", async (t) => {
  const { a, b, ports } = await meet(t);
  const card = await doorCard(b, ports);
  a.discoveryCall = async () => {
    throw Object.assign(new Error("the add-on stopped before it answered"), { code: "addon_failed" });
  };
  await assert.rejects(a.pokeSend({ card: card.card, proof: card.proof, over: "lan" }), (error) => error.code === "addon_failed");
  const [kept] = await a.contactList();
  assert.equal(kept.role, "knocker");
  assert.deepEqual(a.lanRoutesNow(), { [b.keys.public]: `lan:127.0.0.1:${ports[1]}` });
  a.discoveryCall = async () => {
    throw Object.assign(new Error("no datagram left this machine"), { code: "not_sent", nothing_went: true });
  };
  await assert.rejects(a.pokeSend({ card: card.card, proof: card.proof, over: "lan", text: "En gang til" }), (error) => error.code === "not_sent");
  assert.deepEqual((await a.contactList()).map((one) => one.id), [kept.id], "the one that surely went nowhere is taken out, and only that one");
});

test("a contact is sealed whatever a profile here of that name says", async (t) => {
  const { a, b, ports } = await meet(t);
  const service = b.transportService();
  service.config.addProfile(profileRecord("sealed", { mode: "readable" }));
  await b.contactHold("s".repeat(32), "answerer", "", { key: a.keys.public, lan: `lan:127.0.0.1:${ports[0]}` });
  await service.manifests();
  const pk = new Uint8Array(Buffer.from(a.keys.public, "base64url"));
  assert.equal(service.routeOf(pk).contact, true);
  assert.equal(service.profileFor(pk).mode, "sealed");
});

test("a poke over the local network needs a card with a place there", async (t) => {
  const { a, b } = await meet(t);
  await b.scopeNew("hall");
  await b.pokeDoor("hall", true);
  const plain = await b.scopeCard("hall");
  await assert.rejects(a.pokeSend({ card: plain.card, proof: plain.proof, over: "lan" }), (error) => error.code === "card_not_on_lan");
  await assert.rejects(a.pokeSend({ to: b.keys.hash.slice(0, 8), over: "lan" }), (error) => error.code === "invalid_poke");
  await assert.rejects(a.pokeSend({ card: plain.card, proof: plain.proof, over: "bt" }), (error) => error.code === "invalid_poke");
  assert.deepEqual(await a.contactList(), [], "nothing was sent, so nobody is in contact");
});

test("on the command line", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "aamio-poke-lan-cli-"));
  const saved = process.env.AAMIO_DISCOVERY_PORT;
  t.after(() => {
    if (saved === undefined) delete process.env.AAMIO_DISCOVERY_PORT;
    else process.env.AAMIO_DISCOVERY_PORT = saved;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const [port] = await freePorts(1);
  const home = await homeWithBoth(dir, "c");
  const { spawnSync } = await import("node:child_process");
  const bin = fileURLToPath(new URL("../bin/aamio.js", import.meta.url));
  const cli = (...words) => {
    const done = spawnSync(process.execPath, [bin, "--home", home, ...words], { encoding: "utf8", timeout: 120_000,
      env: { ...process.env, AAMIO_HOST: NOWHERE, AAMIO_BOARD: NOWHERE, AAMIO_DISCOVERY_PORT: String(port), LOCALAPPDATA: join(dir, "state"), XDG_STATE_HOME: join(dir, "state") } });
    let said = null;
    try {
      said = JSON.parse(done.stdout);
    } catch {
      // Usage goes to standard error.
    }
    return [done.status, said, done.stderr];
  };
  let [status, said, err] = cli("poke", "hear", "--bind", "127.0.0.1", "--seconds", "1");
  assert.deepEqual([status, said?.heard, said?.pokes, said?.refused], [0, 0, [], {}], err);
  assert.ok(said.note.includes("No new poke"));
  [status, said, err] = cli("poke", "send", "--to", "a1b2c3d4", "--over", "lan");
  assert.deepEqual([status, said?.error_code], [1, "invalid_poke"], err);
  [status, said, err] = cli("poke", "hear");
  assert.equal(status, 2, "poke hear takes --bind");
});

for (const [said, code, nothing] of [
  [{ result: { status: "invalid", reason: "invalid_to", fix: "to is ..." }, exit_code: 2 }, "invalid_to", true],
  [{ result: { status: "unreachable", reason: "not_sent", fix: "...", datagrams: 0 }, exit_code: 5 }, "not_sent", true],
  [{ result: { status: "unreachable", reason: "partial_send", fix: "...", datagrams: 2 }, exit_code: 5 }, "partial_send", false],
  [{ result: { status: "unreachable", reason: "not_sent", fix: "..." }, exit_code: 5 }, "not_sent", false],
  [{ result: { status: "unreachable", reason: "addon_failed", fix: "it stopped", addon: "discovery" }, exit_code: 5 }, "addon_failed", false],
  [{ raw: Buffer.from("no json"), exit_code: 1 }, "discovery_failed", false],
]) {
  test(`only what the add-on says itself is sure to have gone nowhere: ${code}, ${nothing}`, async (t) => {
    const { a } = await meet(t);
    a.discoveryRun = async () => said;
    await assert.rejects(a.discoveryCall("knock", { knock: "AK1", to: "127.0.0.1" }), (error) => error.code === code && error.nothing_went === nothing);
    a.discoveryRun = async () => ({ result: { status: "sent", to: "127.0.0.1:1", datagrams: 3 }, exit_code: 0 });
    assert.equal((await a.discoveryCall("knock", { knock: "AK1", to: "127.0.0.1" })).datagrams, 3);
  });
}
