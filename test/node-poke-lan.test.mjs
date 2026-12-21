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
import * as cards from "../src/node-cards.js";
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
  const onWindows = process.platform === "win32";
  let stdout = null;
  if (!netstatHangs) {
    try {
      ({ stdout } = await runFile("netstat", ["-an", "-p", "udp"], { windowsHide: true, timeout: onWindows ? 3000 : 30000 }));
    } catch (error) {
      if (!onWindows) throw error;
      netstatHangs = true;
    }
  }
  if (stdout === null) {
    const asked = "[System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveUdpListeners() | ForEach-Object { \"$_ \" }";
    ({ stdout } = await runFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", asked], { windowsHide: true, timeout: 30000 }));
  }
  return stdout.split(/\r?\n/).some((line) => line.includes(`127.0.0.1:${port} `) || line.includes(`127.0.0.1.${port} `));
}

/**
 * netstat took half a minute to answer on a Windows PC where several suites ran at once (21 December 2026), and by then
 * the listening it was asked about was over: eleven tests failed with nothing wrong. Past three seconds it is asked no
 * more, and Windows is asked another way.
 */
let netstatHangs = false;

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

test("an answer on the local network is the same one when the board has another name", async (t) => {
  // A review of 14 December 2026: the mark of a first answer is kept under a key that holds the board's address as the
  // process was given it. Under another name for the same board the mark was not found, and a second answer was made.
  const { a, b, ports } = await meet(t);
  const poke = await heardFromA(a, b, ports);
  const service = b.transportService();
  const calls = [];
  service.send = async (pk, content) => {
    calls.push(Buffer.from(content).toString("utf8"));
    if (calls.length === 1) throw Object.assign(new Error("the partner did not answer on lan within 30 seconds, so nothing was sent."), { code: "carry_not_sent" });
    return { via: "lan", profile: "sealed", mark: `${Buffer.from(a.keys.publicRaw).toString("hex")}:1:1`, status: "confirmed", sha256: "0".repeat(64), bytes: 1, sealed: true, waited: 0, ended: null };
  };
  await assert.rejects(b.pokeAnswer(poke.id, "Ja, her er jeg."), (error) => error.code === "carry_not_sent");
  const marksOf = () => Object.entries(b.effects).filter(([, mark]) => mark?.action_kind === "contact_reply").map(([key]) => key);
  const [madeUnder] = marksOf();
  const given = b.client.board.base;
  t.after(() => { b.client.board.base = given; });
  b.client.board.base = `${given}:443`;
  await assert.rejects(b.pokeAnswer(poke.id, "Andre ord."), (error) => error.code === "contact_conflict");
  assert.equal(calls.length, 1, "the first words hold the poke's one answer under any name");
  const went = await b.pokeAnswer(poke.id, "Ja, her er jeg.");
  assert.deepEqual([went.outcome, went.reused, calls.length, calls[0] === calls[1], went.action_id], ["delivered", false, 2, true, madeUnder]);
  assert.deepEqual(marksOf(), [madeUnder], "one mark, under the key it was made under");
  assert.equal((await b.pokeAnswer(poke.id, "Ja, her er jeg.")).reused, true);
  assert.equal(calls.length, 2);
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
  // Whether this machine's clock is trusted: shown when nothing is given, and said by its owner (step 4d).
  [status, said, err] = cli("poke", "clock");
  assert.deepEqual([status, said?.clock], [0, "trusted"], err);
  [status, said, err] = cli("poke", "clock", "untrusted");
  assert.ok(status === 0 && said?.clock === "untrusted" && said.note.includes("from when it came"), err);
  assert.equal(cli("poke", "clock")[1]?.clock, "untrusted");
  assert.equal(cli("poke", "clock", "sometimes")[0], 2, "poke clock takes trusted or untrusted");
  assert.equal(cli("poke", "clock", "trusted")[1]?.clock, "trusted");
  // An error the runtime gives with its code is said with it, as the other two runtimes say it: a card with no place on the
  // local network was said as a failure of the runtime, with nothing of why.
  const other = await homeWithBoth(dir, "d");
  const at = (where, ...words) => {
    const done = spawnSync(process.execPath, [bin, "--home", where, ...words], { encoding: "utf8", timeout: 120_000,
      env: { ...process.env, AAMIO_HOST: NOWHERE, AAMIO_BOARD: NOWHERE, AAMIO_DISCOVERY_PORT: String(port), LOCALAPPDATA: join(dir, "state"), XDG_STATE_HOME: join(dir, "state") } });
    return [done.status, JSON.parse(done.stdout || "null"), done.stderr];
  };
  assert.equal(at(other, "scope", "new", "porch")[0], 0);
  const [made, porch, porchErr] = at(other, "scope", "card", "porch");
  assert.ok(made === 0 && porch?.card && !porch.card.includes("v="), porchErr);
  [status, said, err] = cli("poke", "send", "--card", porch.card, "--proof", porch.proof, "--over", "lan");
  assert.deepEqual([status, said?.error_code], [1, "card_not_on_lan"], err);
  assert.ok(said.error.includes("names no place on the local network"), said.error);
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

// ------------------------------------------------------------------------------- pairing on the local network (4c)

/**
 * Two homes that met on the local network: a knocked on b's card, b heard it and answered over aamio-lan, and a read the
 * answer, so both hold the contact there. Both run their transports, as serve does, so a step over aamio-lan reaches them.
 */
async function metOnLan(t) {
  const met = await meet(t);
  const { a, b, ports } = met;
  const card = await doorCard(b, ports);
  const [heard, sent] = await hearWhile(b, () => a.pokeSend({ card: card.card, proof: card.proof, over: "lan", text: "Hei" }));
  const postId = sent.post.id;
  assert.deepEqual(heard.pokes.map((one) => one.id), [postId]);
  await a.startTransports();
  await b.startTransports();
  assert.equal((await b.pokeAnswer(postId, "Ja")).outcome, "delivered");
  assert.deepEqual((await a.read({ wait: 10 })).map((one) => one.body.text), ["Ja"]);
  for (const runtime of [a, b]) await runtime.attentionTaken();
  return { ...met, postId };
}

/** The steps of a pairing that came over aamio-lan, as a read hands them over. */
async function lanTaken(runtime, wait = 10) {
  return (await runtime.read({ wait }))
    .filter((entry) => entry?.body?.data && typeof entry.body.data === "object" && "aamio_pair" in entry.body.data)
    .map((entry) => entry.body.data.aamio_pair.taken);
}

function keptPair(runtime, postId) {
  return JSON.parse(readFileSync(join(runtime.home, "contacts.json"), "utf8")).contacts.find((one) => one.id === postId)?.pair ?? null;
}

/** The rest of a pairing over aamio-lan from where first has asked and second has taken it, with the partner written on both sides. */
async function pairedOn(first, second, postId) {
  assert.equal((await second.pokePair(postId)).did, "joined");
  assert.deepEqual(await lanTaken(first), ["answered"]);
  const code = (await first.pokePair(postId)).contact.pair.code;
  assert.deepEqual(await lanTaken(second), ["code"]);
  assert.equal((await first.pokePair(postId, { code, name: "kari" })).did, "said_yes");
  assert.deepEqual(await lanTaken(second), ["heard_yes"]);
  assert.equal((await second.pokePair(postId, { code, name: "ola" })).did, "said_yes");
  assert.deepEqual(await lanTaken(first), ["agreed"]);
  assert.deepEqual([first.partnerList().map((p) => p.name), second.partnerList().map((p) => p.name)], [["kari"], ["ola"]]);
  assert.deepEqual([keptPair(first, postId).state, keptPair(second, postId).state], ["done", "done"]);
}

for (const starter of ["knocker", "answerer"]) {
  test(`two homes that met on the local network pair over it (the ${starter} starts)`, async (t) => {
    // Step 4c: the steps of poke pair go over aamio-lan to a contact with no reply address at the service, the six digits
    // are said on both sides, and both become partners bound to aamio-lan, the one knocked on to where the poke came from.
    const { a, b, ports, postId } = await metOnLan(t);
    const [first, second] = starter === "knocker" ? [a, b] : [b, a];
    const asked = await first.pokePair(postId);
    const out = keptPair(first, postId).out;
    assert.deepEqual([asked.did, "lan" in asked, "outbox" in asked], ["asked", false, false]);
    assert.deepEqual([out.step, out.over, out.delivered, out.tries, out.status], ["commit", "lan", true, [out.id], "confirmed"]);
    assert.deepEqual(await lanTaken(second), ["asked"]);
    await pairedOn(first, second, postId);
    for (const [runtime, other, port] of [[a, b, ports[1]], [b, a, ports[0]]]) {
      const config = runtime.transportService().config;
      assert.deepEqual(config.routes(other.keys.public).map((route) => route.transport), ["lan"]);
      assert.equal(config.addresses()[other.keys.public]?.lan?.address, `lan:127.0.0.1:${port}`, "bound to where the other is reached");
    }
  });
}

test("a step the other machine did not take goes again at the next poke pair", async (t) => {
  // A step over aamio-lan reaches the other side only while its aamio runs: with it stopped, nothing went, the pairing says
  // how to send it again, and the next poke pair sends it once the other machine runs again.
  const met = await metOnLan(t);
  const { a, postId, open } = met;
  await met.b.close();
  a.workBudget = 3;
  await assert.rejects(() => a.pokePair(postId), (error) => error.code === "carry_not_sent" && error.message.includes(`aamio poke pair ${postId} sends it again`));
  assert.deepEqual(keptPair(a, postId).out, { step: "commit", id: null }, "nothing went, and nothing of a try is kept");
  const b = await open("b");
  a.workBudget = null;
  await b.startTransports();
  assert.equal((await a.pokePair(postId)).did, "sent_again");
  assert.deepEqual(await lanTaken(b), ["asked"]);
  await pairedOn(a, b, postId);
});

for (const cut of ["before the pairing wrote it", "while the receipt was waited for"]) {
  test(`a stop around a step on the local network makes one partner on each side (${cut})`, async (t) => {
    // A stop right after the carrier took the step and before the pairing wrote its mark sends the step once more as a new
    // message, which the other side takes as the same; a stop while its receipt was waited for sends nothing more. Each
    // counted: the messages that carried the step, their marks, and the partners (a review of 13 December 2026).
    const met = await metOnLan(t);
    const { b, postId, open } = met;
    let a = met.a;
    const service = a.transportService();
    const marks = [];
    const send = service.send.bind(service);
    service.send = async (pk, content, wait, stretch, queued) => send(pk, content, wait, stretch, async (mark) => {
      marks.push(mark);
      if (cut === "while the receipt was waited for") await queued(mark);
      throw new Error("the process ended here");
    });
    await assert.rejects(() => a.pokePair(postId), /the process ended here/);
    delete service.send;
    const out = keptPair(a, postId).out;
    assert.equal(out.id === null || out.id === undefined, cut === "before the pairing wrote it");
    // The carrier has the message, and a, whose transports run, sends it: b takes it.
    assert.deepEqual(await lanTaken(b), ["asked"]);
    await a.close();
    a = await open("a");
    await a.startTransports();
    const again = await a.pokePair(postId);
    const after = keptPair(a, postId).out;
    if (cut === "before the pairing wrote it") {
      assert.deepEqual([again.did, await lanTaken(b)], ["sent_again", ["same"]], "the step went once more, and was taken as the same");
      assert.deepEqual([new Set([...marks, ...after.tries]).size, after.delivered], [2, true]);
    } else {
      assert.deepEqual([again.did, await lanTaken(b, 2)], ["nothing", []], "its receipt came, and nothing more went");
      assert.deepEqual([after.tries, after.delivered], [marks, true]);
    }
    await pairedOn(a, b, postId);
    assert.deepEqual([a.partnerList().length, b.partnerList().length], [1, 1]);
  });
}

test("an answer whose outcome was open is asked of the carrier before a pairing", async (t) => {
  // The one knocked on pairs only once its answer has reached them. An answer on the local network whose receipt came after
  // its send returned is asked of the carrier again, and its mark becomes delivered; one the carrier knows nothing of keeps
  // the pairing from starting, and says why.
  const { a, b, postId } = await metOnLan(t);
  const [action, mark] = Object.entries(b.effects).find(([, value]) => value && typeof value === "object" && value.post_id === postId && value.over === "lan");
  b.effects[action] = { ...mark, outcome: "unknown", message_id: `${"00".repeat(32)}:${"00".repeat(16)}:1` };
  await assert.rejects(() => b.pokePair(postId), (error) => error.code === "pair_not_open" && error.message.includes("on the local network"));
  assert.deepEqual(await lanTaken(a, 2), []);
  b.effects[action] = { ...mark, outcome: "unknown" };
  assert.equal((await b.pokePair(postId)).did, "asked");
  assert.equal(b.effects[action].outcome, "delivered");
  assert.deepEqual(await lanTaken(a), ["asked"]);
  await pairedOn(b, a, postId);
});

test("a machine whose clock is not trusted counts a poke from when it came", async (t) => {
  // Step 4d of first contact: with aamio poke clock untrusted, the time a poke carries is the sender's clock and judged by
  // none here, so the poke lives its time from when it came. The card it knocks on was made here, by this clock, and must
  // not have ended by it. Without the owner saying so, the same pokes are turned down as before.
  const { a, b, ports } = await meet(t);
  const card = await doorCard(b, ports);
  const now = Math.floor(Date.now() / 1000);
  const made = (madeAt, ttl = 600) => Buffer.from(knock.make(a.keys, card.card, `lan:127.0.0.1:${ports[0]}`, "Hei", "Hallo", madeAt, ttl)).toString("utf8");
  const texts = [made(now - 4000), made(now + 3600)];
  heardOnly(b, texts);
  assert.deepEqual((await b.pokeHear({ bind: "127.0.0.1" })).refused, { knock_expired: 1, knock_ahead: 1 }, "a clock that is trusted judges the time a poke carries");

  assert.equal((await b.pokeClock()).clock, "trusted");
  let said = await b.pokeClock("untrusted");
  assert.ok(said.clock === "untrusted" && said.note.includes("from when it came"));
  await assert.rejects(b.pokeClock("sometimes"), (error) => error.code === "invalid_clock");
  said = await b.pokeHear({ bind: "127.0.0.1" });
  assert.deepEqual([said.refused, said.pokes.length], [{}, 2]);
  assert.ok(said.note.includes("since this machine's clock is not trusted"), said.note);
  for (const one of said.pokes) {
    const kept = (await b.pokes.record(one.id)).expire_at;
    // The listening's length is rounded up, so a poke never lives longer than it asked: a second less at most.
    assert.ok(kept >= now + 599 && kept <= Math.floor(Date.now() / 1000) + 600, "its time counted from when it came");
  }

  // Every write of pokes.json keeps what the owner said.
  await b.pokeListen(false);
  assert.equal(JSON.parse(readFileSync(join(b.home, "pokes.json"), "utf8")).clock, "untrusted");
  assert.equal((await b.pokeClock()).clock, "untrusted");

  // The card was made by this clock: once it has ended by it, no poke comes through it, whatever the poke says.
  const expires = cards.read(card.card).expires_at;
  texts.splice(0, texts.length, made(expires - 30));
  const clock = b.clock;
  b.clock = () => expires + 5;
  try {
    assert.deepEqual((await b.pokeHear({ bind: "127.0.0.1" })).refused, { card_expired: 1 }, "the card has ended by the clock that made it");
  } finally {
    b.clock = clock;
  }

  await b.pokeClock("trusted");
  texts.splice(0, texts.length, made(now - 4000), made(now + 3600));
  assert.deepEqual((await b.pokeHear({ bind: "127.0.0.1" })).refused, { knock_expired: 1, knock_ahead: 1 }, "trusted again, it judges as before");
});

test("a card ended by this clock is knocked on over the local network only when the clock is not trusted", async (t) => {
  // The machine that made the card judges its end by its own clock, so one whose owner does not trust its clock leaves it
  // to that machine on the local network. Through the board the card is judged here as before.
  const { a, b, ports } = await meet(t);
  const card = await doorCard(b, ports);
  const expires = cards.read(card.card).expires_at;
  const calls = [];
  a.discoveryCall = async (name) => {
    calls.push(name);
    return { status: "sent", to: `127.0.0.1:${ports[2]}`, datagrams: 3 };
  };
  const clock = a.clock;
  a.clock = () => expires + 60;
  try {
    await assert.rejects(a.pokeSend({ card: card.card, proof: card.proof, over: "lan", text: "Hei" }), (error) => error.code === "card_expired");
    assert.deepEqual(calls, []);
    await a.pokeClock("untrusted");
    await assert.rejects(a.pokeSend({ card: card.card, proof: card.proof, text: "Hei" }), (error) => error.code === "card_expired", "through the board the end is judged here");
    assert.deepEqual(calls, []);
    const said = await a.pokeSend({ card: card.card, proof: card.proof, over: "lan", text: "Hei" });
    assert.deepEqual([calls, said.post.over], [["knock"], "lan"]);
    assert.ok(said.poke.note.includes("clock is not trusted"), said.poke.note);
  } finally {
    a.clock = clock;
  }
});

test("poke hear tells the add-on whether the clock is trusted", async (t) => {
  // The add-on hears the cards as well, and judges their end only when the core does not say its clock is untrusted.
  const { b, ports } = await meet(t);
  const told = [];
  b.discoveryRun = async (manifest, kind, name, args, options) => {
    told.push([name, options.clockUntrusted]);
    return { result: { status: "nothing_heard", cards: [], bound: [`127.0.0.1:${ports[2]}`], seconds: 1 }, exit_code: 3, is_error: false };
  };
  await b.pokeHear({ bind: "127.0.0.1" });
  await b.pokeClock("untrusted");
  await b.pokeHear({ bind: "127.0.0.1" });
  assert.deepEqual(told, [["listen", false], ["listen", true]]);
});

test("two machines whose clocks stand near 1970 meet on the local network", async (t) => {
  // A machine with no clock starts at 1970, and its card ends at a time of a few digits, written as nine, which every reader
  // takes. With the clock not trusted on both, a poke goes from one to the other on the local network and is kept (a review
  // of 13 December 2026).
  const { a, b, ports } = await meet(t);
  const clocks = [a.clock, b.clock];
  a.clock = () => 5;
  b.clock = () => 5;
  try {
    const card = await doorCard(b, ports);
    assert.ok(card.card.includes("t=000003605"), card.card);
    assert.deepEqual([cards.read(card.card).expires_at, cards.check(card.card, card.proof, null), cards.check(card.card, card.proof, 3605)], [3605, "verified", "expired"]);
    await a.pokeClock("untrusted");
    await b.pokeClock("untrusted");
    const sent = [];
    a.discoveryCall = async (name, args) => {
      sent.push(args.knock);
      return { status: "sent", to: `127.0.0.1:${ports[2]}`, datagrams: 3 };
    };
    await a.pokeSend({ card: card.card, proof: card.proof, over: "lan", text: "Hei" });
    heardOnly(b, sent);
    const said = await b.pokeHear({ bind: "127.0.0.1" });
    assert.deepEqual([sent.length, said.refused, said.pokes.length], [1, {}, 1]);
  } finally {
    [a.clock, b.clock] = clocks;
  }
});

for (const jump of [0, -600, 600]) test(`on a machine whose clock is not trusted a poke counts from when the add-on heard it (the calendar clock set by ${jump} s)`, async (t) => {
  // A poke heard at the start of a long listening is not given the time the listening ended: it counts from when the add-on
  // heard it, counted back from the end by the steady clock to before the listening began, and one the add-on gives no time
  // for counts from the start. One whose time ran out while the listening went on is turned down. A calendar clock set while
  // the listening went on moves nothing, and when it came is kept with the poke (a review of 13 December 2026).
  const { a, b, ports } = await meet(t);
  const card = await doorCard(b, ports);
  await b.pokeClock("untrusted");
  let wall = Math.floor(Date.now() / 1000);
  let steady = 5000;
  const start = wall;
  const [clock, contactClock] = [b.clock, b.contactClock];
  b.clock = () => wall;
  b.contactClock = () => [wall, steady, "steady-test"];
  const made = (words, ttl) => Buffer.from(knock.make(a.keys, card.card, `lan:127.0.0.1:${ports[0]}`, "Hei", words, start, ttl)).toString("utf8");
  const knocks = [[made("tidlig", 60), 2000], [made("sent", 60), 30500], [made("uten tid", 600), null]];
  b.discoveryCall = async () => {
    steady += 65;
    wall += 65 + jump;
    return { status: "heard", cards: [], bound: [`127.0.0.1:${ports[2]}`], seconds: 60,
      knocks: knocks.map(([text, after]) => ({ knock: text, heard_from: ["127.0.0.1:1"], ...(after !== null ? { heard_after_ms: after } : {}) })) };
  };
  try {
    const said = await b.pokeHear({ bind: "127.0.0.1" });
    const kept = {};
    for (const one of said.pokes) {
      const record = await b.pokes.record(one.id);
      kept[record.text] = [record.came, record.expire_at];
    }
    const now = start + 65 + jump;
    assert.deepEqual([said.refused, kept], [{ knock_expired: 1 }, { sent: [now - 35, now + 25], "uten tid": [now - 65, now + 535] }]);
  } finally {
    [b.clock, b.contactClock] = [clock, contactClock];
  }
});

test("a late yes after a stop is said as a step of a pairing that is over", async (t) => {
  // A stop right after the carrier took the last yes, before the pairing wrote its mark: the other side became a partner on
  // that yes, and the yes that goes again at the next poke pair comes from a partner. It is looked at as a step, said as one
  // of a pairing that is over, and is no ordinary message (a review of 13 December 2026).
  const met = await metOnLan(t);
  const { a, postId, open } = met;
  let b = met.b;
  assert.equal((await a.pokePair(postId)).did, "asked");
  assert.deepEqual(await lanTaken(b), ["asked"]);
  assert.equal((await b.pokePair(postId)).did, "joined");
  assert.deepEqual(await lanTaken(a), ["answered"]);
  const code = (await a.pokePair(postId)).contact.pair.code;
  assert.deepEqual(await lanTaken(b), ["code"]);
  assert.equal((await a.pokePair(postId, { code, name: "kari" })).did, "said_yes");
  assert.deepEqual(await lanTaken(b), ["heard_yes"]);
  const service = b.transportService();
  const send = service.send.bind(service);
  service.send = async (pk, content, wait, stretch) => send(pk, content, wait, stretch, async () => {
    throw new Error("the process ended here");
  });
  await assert.rejects(() => b.pokePair(postId, { code, name: "ola" }), /the process ended here/);
  delete service.send;
  assert.deepEqual([await lanTaken(a), a.partnerList().map((p) => p.name)], [["agreed"], ["kari"]]);
  await b.close();
  b = await open("b");
  await b.startTransports();
  assert.equal((await b.pokePair(postId)).did, "sent_again");
  assert.deepEqual(await lanTaken(a), ["over"], "the yes that went again is a step of a pairing that is over");
  assert.deepEqual([a.partnerList().map((p) => p.name), b.partnerList().map((p) => p.name)], [["kari"], ["ola"]]);
});

test("an answer from a key that is a partner already opens the contact of its poke", async (t) => {
  // Two that are partners already, bound to aamio-lan, meet over a poke on the local network once more. The answer comes
  // over the transport bound to the partner, and is looked at for the contact as an answer over the service is. It came as
  // any message from that partner, the contact of the poke waited, and poke pair said it had not been answered (the field
  // test of 13 December 2026).
  const { a, b, ports, postId } = await metOnLan(t);
  assert.equal((await a.pokePair(postId)).did, "asked");
  assert.deepEqual(await lanTaken(b), ["asked"]);
  await pairedOn(a, b, postId);
  const card = await b.scopeCard("hall", { via: ["lan"] });
  const [heard, sent] = await hearWhile(b, () => a.pokeSend({ card: card.card, proof: card.proof, over: "lan", text: "Igjen" }));
  const again = sent.post.id;
  assert.deepEqual(heard.pokes.map((one) => one.id), [again]);
  assert.equal((await b.pokeAnswer(again, "Ja igjen")).outcome, "delivered");
  assert.deepEqual((await a.read({ wait: 10 })).map((one) => one.body.text), ["Ja igjen"]);
  const held = (await a.contactList()).filter((one) => one.id === again).map((one) => [one.role, one.state]);
  assert.deepEqual(held, [["knocker", "open"]], "the answer from a partner opens the contact of the poke it answers");
  assert.ok((await a.attentionTaken()).some((one) => String(one.what ?? "").startsWith(`Poke ${again} was answered`)));
});

test("two identical knocks at once keep the way back of the one that went", async (t) => {
  // Two calls at once with the same card and words in the same second make the same knock, with the same id. The one that
  // failed with nothing sent must not take out the contact the other holds for the answer its knock brings (a review of 13
  // December 2026).
  const { a, b, ports } = await meet(t);
  const card = await doorCard(b, ports);
  const fixed = Math.floor(Date.now() / 1000);
  const clock = a.clock;
  a.clock = () => fixed;
  let release;
  const went = new Promise((resolve) => {
    release = resolve;
  });
  const calls = [];
  a.discoveryCall = async (name) => {
    const first = calls.length === 0;
    calls.push(name);
    if (first) {
      // The first stops before its datagram goes, until the second has sent, or as long as a turn keeps the second from
      // starting, and then nothing went.
      await Promise.race([went, new Promise((resolve) => setTimeout(resolve, 3000))]);
      throw Object.assign(new Error("no datagram left this machine (test)"), { code: "not_sent", nothing_went: true });
    }
    release();
    return { status: "sent", to: `127.0.0.1:${ports[2]}`, datagrams: 3 };
  };
  try {
    const results = await Promise.allSettled([1, 2].map(() => a.pokeSend({ card: card.card, proof: card.proof, over: "lan", text: "Hei" })));
    const sent = results.filter((one) => one.status === "fulfilled").map((one) => one.value);
    assert.deepEqual([results.map((one) => one.status).sort(), sent.length, calls.length], [["fulfilled", "rejected"], 1, 2]);
    const held = (await a.contactList()).filter((one) => one.id === sent[0].post.id).map((one) => [one.role, one.state]);
    assert.deepEqual(held, [["knocker", "waiting"]], "the knock that went keeps its way back");
  } finally {
    a.clock = clock;
  }
});

async function heardWaiting(a, b, ports, card, clocks) {
  // b hears one poke from a on the local network, with the clocks in the test's hands, and keeps it.
  b.clock = () => clocks.wall;
  b.contactClock = () => [clocks.wall, clocks.steady, clocks.boot];
  const text = Buffer.from(knock.make(a.keys, card.card, `lan:127.0.0.1:${ports[0]}`, "Hei", "Venter", clocks.wall, 600)).toString("utf8");
  b.discoveryCall = async () => ({ status: "heard", cards: [], bound: [`127.0.0.1:${ports[2]}`], seconds: 1, knocks: [{ knock: text, heard_from: ["127.0.0.1:1"], heard_after_ms: 0 }] });
  const [poke] = (await b.pokeHear({ bind: "127.0.0.1" })).pokes;
  return poke;
}

for (const setBy of [95400, -3600]) test(`a poke heard while the clock is not trusted lives its time on the steady clock (the calendar clock set by ${setBy} s)`, async (t) => {
  // Step 4d, A: a poke heard on the local network on a machine whose clock is not trusted is kept with where the steady
  // clock stood when it came and the name of this start of the machine, and lives its time on that clock. The calendar
  // clock set while it waits neither ends it nor brings it back, and an answer counts the contact's time from when it came
  // (13 December 2026).
  const { a, b, ports } = await meet(t);
  const card = await doorCard(b, ports);
  await b.pokeClock("untrusted");
  const clocks = { wall: Math.floor(Date.now() / 1000), steady: 5000, boot: "boot-one" };
  const [clock, contactClock] = [b.clock, b.contactClock];
  try {
    const poke = await heardWaiting(a, b, ports, card, clocks);
    const record = await b.pokes.record(poke.id);
    assert.deepEqual([record.steady, record.boot], [5000, "boot-one"]);
    clocks.steady += 100;
    clocks.wall += 100 + setBy;
    const [listed] = (await b.pokeList()).pokes;
    assert.deepEqual([listed.id, listed.expire_at], [poke.id, clocks.wall + 500], "the clock set: 500 seconds left on the steady clock");
    // The contact in the view ends where the poke does: in aamio-python it kept the end by the clock as it stood when the
    // poke came, and a field test with the clock set 26 hours forward showed it a day in the past (13 December 2026).
    assert.equal(listed.contact.expires_at, listed.expire_at, "the contact in the view ends where the poke does");
    assert.equal((await b.pokeShow(poke.id)).contact.expires_at, clocks.wall + 500);
    let held = null;
    b.contactHold = async (postId, role, then, who = {}) => {
      held = who.ttl;
      throw new Error("the process ended here");
    };
    await assert.rejects(() => b.pokeAnswer(poke.id, "Ja"), /the process ended here/);
    assert.equal(held, 3500, "the contact's time counts from when the poke came, on the steady clock");
    clocks.steady += 500;
    clocks.wall -= 7200;
    assert.deepEqual((await b.pokeList()).pokes, [], "its time on the steady clock is over, whatever the calendar clock says");
    await assert.rejects(() => b.pokeShow(poke.id), (error) => error.code === "poke_not_found");
  } finally {
    [b.clock, b.contactClock] = [clock, contactClock];
    delete b.contactHold;
  }
});

test("a poke heard while the clock is not trusted ends with a new start of the machine", async (t) => {
  // A new start of the machine ends a poke kept on the steady clock, as it ends a contact: how long the machine was off
  // cannot be told by a clock that is not trusted. One heard while the clock is trusted is kept by the calendar clock, as
  // before (13 December 2026).
  const { a, b, ports } = await meet(t);
  const card = await doorCard(b, ports);
  await b.pokeClock("untrusted");
  const clocks = { wall: Math.floor(Date.now() / 1000), steady: 5000, boot: "boot-one" };
  const [clock, contactClock] = [b.clock, b.contactClock];
  try {
    const poke = await heardWaiting(a, b, ports, card, clocks);
    Object.assign(clocks, { boot: "boot-two", steady: 150, wall: clocks.wall + 60 });
    assert.deepEqual([(await b.pokeList()).pokes, await b.pokes.record(poke.id)], [[], null], "a new start of the machine ends it");
  } finally {
    [b.clock, b.contactClock] = [clock, contactClock];
  }
  await b.pokeClock("trusted");
  const text = Buffer.from(knock.make(a.keys, card.card, `lan:127.0.0.1:${ports[0]}`, "Hei", "Klokken stemmer", Math.floor(Date.now() / 1000), 600)).toString("utf8");
  b.discoveryCall = async () => ({ status: "heard", cards: [], bound: [`127.0.0.1:${ports[2]}`], seconds: 1, knocks: [{ knock: text, heard_from: ["127.0.0.1:1"] }] });
  const [trusted] = (await b.pokeHear({ bind: "127.0.0.1" })).pokes;
  assert.ok(!Object.hasOwn(await b.pokes.record(trusted.id), "steady"), "kept by the calendar clock while it is trusted");
});

test("local status records a LAN request while poke hear uses the discovery add-on on loopback", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "aamio-poke-hear-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const [port] = await freePorts(1);
  const home = await homeWithBoth(dir, "monitored");
  const bin = fileURLToPath(new URL("../bin/aamio.js", import.meta.url));
  const result = await runFile(process.execPath, [bin, "--home", home, "poke", "hear", "--bind", "127.0.0.1", "--seconds", "1", "--monitor"],
    { windowsHide: true, timeout: 30000, env: { ...process.env, AAMIO_HOST: NOWHERE, AAMIO_BOARD: NOWHERE,
      AAMIO_DISCOVERY_PORT: String(port), LOCALAPPDATA: join(dir, "state"), XDG_STATE_HOME: join(dir, "state") } });
  assert.equal(JSON.parse(result.stdout).heard, 0);
  const snapshot = JSON.parse(readFileSync(join(home, "local-status.json"), "utf8"));
  assert.equal(snapshot.owner, "stopped");
  assert.deepEqual(snapshot.listeners, { board: "off", lan: "requested" });
  assert.equal(snapshot.presence, "off");
});
