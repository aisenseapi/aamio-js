// What a program built on this runtime needs to send files, as aamio-files does with aamio-python: the runtime and the
// add-on list to import, a reply address of its own on a send, and what a partner's transport takes and turned away.
// From 0.8.13. Against the fake aamio in memory, and a carrier over a stub medium put where a running transport's is.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keys } from "../src/aamio.js";
import * as carry from "../src/carry.js";
import { ANSWER_BYTES, Carrier, MESSAGE_BYTES, SLACK } from "../src/node-carrier.js";
import { CarryState, profile } from "../src/node-carry-state.js";
import { initIdentity } from "../src/node-identity.js";
import { NodeRuntime } from "../src/node-runtime.js";
import { profileAdd } from "../src/node-transports.js";
import { BOARD, FakeAamio } from "./fake-aamio.mjs";

const HOST = "https://fake.aamio";
const NOWHERE = "http://127.0.0.1:9";
const SEALED_OVERHEAD = 147; // the outer part, the inner head, the signature and the box's tag of a sealed envelope
const READABLE_OVERHEAD = 97; // the head and the signature of a readable one
const parties = JSON.parse(readFileSync(new URL("./carry_v1_vectors.json", import.meta.url), "utf8")).parties;
const keys = (name) => Keys.fromSeedHex(parties[name].seed);
const unhex = (text) => Uint8Array.from(text.match(/../g) ?? [], (pair) => parseInt(pair, 16));
const pk = (name) => unhex(parties[name].pk);

class Medium {
  name = "stub";
  heard = [];
  constructor(frame = 255, rate = 4000) {
    this.properties = { max_frame_up: frame, max_frame_down: frame, rate_up: rate, rate_down: rate };
  }
  async poll() { return []; }
  room() { return 0; }
  waiting() { return false; }
  checkTime() {}
  waitingForRoom() {}
}

const carrierOver = (frame, rate) => new Carrier(new CarryState(keys("A")), new Medium(frame, rate), profile({ mode: "sealed" }), [pk("B")], {
  clock: () => 1000, wall: () => 1_794_700_000, log: () => {}, nameOf: () => "bob", attention: () => {},
});

async function home(t, host = NOWHERE, fake = null) {
  const root = await mkdtemp(join(tmpdir(), "aamio-files-support-"));
  const opened = [];
  t.after(async () => {
    for (const runtime of opened) await runtime.close();
    await rm(root, { recursive: true, force: true });
  });
  const open = async (name) => {
    const dir = join(root, name);
    await initIdentity(dir);
    const options = { home: dir, host };
    if (fake) Object.assign(options, { board: BOARD, fetch: (url, init) => fake.fetch(url, init), clock: () => fake.time });
    const runtime = await NodeRuntime.open(options);
    opened.push(runtime);
    return runtime;
  };
  return { open };
}

/** A home whose partner bob is bound to the stub transport under profileName, with a carrier of that frame running. */
async function bound(t, { frame = 255, rate = 4000, profileName = "sealed", made = null } = {}) {
  const { open } = await home(t);
  const runtime = await open("a");
  await runtime.partnerAdd("bob", keys("B").public);
  if (made) profileAdd(runtime, profileName, made);
  const service = runtime.transportService();
  service.config.bind(keys("B").public, "stub", profileName);
  // Nothing to start in a test: the carrier stands where a running transport's would.
  service.start = async () => service;
  const carrier = carrierOver(frame, rate);
  service.running.set("stub", { carrier, process: null, down: null, next: 0 });
  return { runtime, service, carrier };
}

test("the runtime and the add-on list are exported for a program of an add-on's own", async () => {
  const runtime = await import("aamio/runtime");
  const addons = await import("aamio/addons");
  assert.equal(runtime.NodeRuntime, NodeRuntime);
  assert.equal(typeof addons.loaded, "function");
  assert.equal(typeof addons.enabledNames, "function");
});

test("a send names the reply address it is given, and a reply address that is no write address is refused", async (t) => {
  const fake = new FakeAamio();
  const { open } = await home(t, HOST, fake);
  const [alice, bob] = [await open("alice"), await open("bob")];
  await alice.partnerAdd("bob", bob.keys.public);
  await bob.partnerAdd("alice", alice.keys.public);
  await bob.ensureInbox();
  await bob.publishPresence(true);
  const target = await alice.recipient("bob");
  const reply = "abcdefghijklmnopqrst";

  await assert.rejects(alice.sendTo(target, { text: "x", replyTo: "not-an-address" }), (error) => error.code === "invalid_arguments");
  await alice.sendTo(target, { text: "files", data: { files: { v: 1 } }, replyTo: reply });
  await alice.sendTo(target, { text: "chat" });

  const read = await bob.read();
  const bodies = read.map((message) => message.body);
  assert.equal(bodies.length, 2, JSON.stringify(read));
  assert.equal(bodies[0].reply_to, reply, "the address given");
  assert.deepEqual(bodies[0].data, { files: { v: 1 } });
  assert.equal(bodies[1].reply_to, (await alice.ensureInbox()).w, "the inbox, as before, when none is given");
});

test("a carrier's bare time is the frames' time on the medium with their headers, as aamio-python's carrier gives it", () => {
  const carrier = carrierOver(255, 50);
  const frames = (size) => Math.ceil(size / (255 - carry.FRAME_HEADER));
  for (const size of [0, 100, 246, 247, 20_000]) {
    assert.ok(Math.abs(carrier.bare(size) - (255 / 50) * (size + carry.FRAME_HEADER * frames(size)) / 255) < 1e-9, String(size));
  }
  assert.equal(carrierOver(255, 0).bare(1000), 0, "nothing on a medium that gives no rate");
});

for (const frame of [255, 64]) {
  test(`limits says the route's transport, its frame of ${frame} bytes and the most a sealed message carries`, async (t) => {
    const { service, carrier } = await bound(t, { frame });
    const said = await service.limits(pk("B"));
    assert.deepEqual([said.via, said.profile, said.sealed, said.frame], ["stub", "sealed", true, frame]);
    assert.equal(said.max_content, carry.MOST_FRAMES * (frame - 9) - SEALED_OVERHEAD);
    assert.equal(said.seconds, carrier.patience(0));
    assert.equal(said.least, carrier.bare(SEALED_OVERHEAD));
  });
}

test("a profile's own most wins when it is smaller, and a readable one says so", async (t) => {
  const small = await bound(t, { profileName: "small", made: { maxContent: 5000 } });
  assert.equal((await small.service.limits(pk("B"))).max_content, 5000);
  const open = await bound(t, { frame: 64, profileName: "open", made: { readable: true } });
  const said = await open.service.limits(pk("B"));
  assert.equal(said.sealed, false);
  assert.equal(said.profile, "open");
  assert.equal(said.max_content, carry.MOST_FRAMES * (64 - 9) - READABLE_OVERHEAD);
});

test("the time a send waits is the carrier's patience and grows with the size", async (t) => {
  const { service } = await bound(t, { rate: 4000 });
  const [small, big] = [(await service.limits(pk("B"), 100)).seconds, (await service.limits(pk("B"), 20_000)).seconds];
  const frames = (size) => Math.ceil(size / (255 - carry.FRAME_HEADER));
  const expected = SLACK * (255 / 4000) * (4 * frames(ANSWER_BYTES) + frames(20_000 + MESSAGE_BYTES));
  assert.ok(small > 0 && small < big && Math.abs(big - expected) < 1e-9, `${small} ${big} ${expected}`);
});

test("a partner without a transport is refused, and a transport that does not come up says so", async (t) => {
  const { open } = await home(t);
  const runtime = await open("a");
  await runtime.partnerAdd("bob", keys("B").public);
  await assert.rejects(runtime.transportService().limits(pk("B")), (error) => error.code === "transport_unbound");

  const { service } = await bound(t);
  service.running.set("stub", { carrier: null, process: null, down: null, next: 0 });
  await assert.rejects(service.limits(pk("B"), 0, 0.2), (error) => error.code === "transport_down" && error.message.includes("did not come up within 0 seconds"));
});

test("refused lists what was turned away from a partner, each once, with whether a receipt went back", async (t) => {
  const { service, carrier } = await bound(t);
  const hexOf = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const [alice, carol] = [hexOf(pk("A")), hexOf(pk("C"))];
  for (const [who, session, code, answered] of [[alice, "bb", "carry_session_expired", true], [alice, "aa", "carry_nonce_unknown", false], [carol, "cc", "carry_too_large", false]]) {
    const said = `${who}:${session}:${code}`;
    carrier.refusalsSaid.add(said);
    if (answered) carrier.refusalsAnswered.add(said);
  }
  assert.deepEqual(service.refused(pk("A")), [
    { session: "aa", code: "carry_nonce_unknown", answered: false },
    { session: "bb", code: "carry_session_expired", answered: true },
  ]);
  assert.deepEqual(service.refused(pk("B")), []);
});
