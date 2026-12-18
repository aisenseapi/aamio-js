// A read that waits on several channels: every one is waited on at once, and a reply on any of them ends the wait.
// From 17 December 2026, as in aamio-python and aamio-php. Before, only the inbox waited, and a reply on a private
// channel came at the end of the inbox's wait. Against the fake aamio in memory, with a fetch in front of it that holds
// a read with a wait as the service does: until a message past the cursor is there, the wait is up, or the read is let
// go.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Aamio } from "../src/aamio.js";
import { initIdentity } from "../src/node-identity.js";
import { NodeRuntime } from "../src/node-runtime.js";
import { Service } from "../src/node-transports.js";
import { BOARD, FakeAamio } from "./fake-aamio.mjs";

const HOST = "https://fake.aamio";
const NOTE = "The service is holding as many waits as it can; ask again shortly.";

/**
 * The fake's reads, held as aamio holds them, every wait written down and the ones held counted. The fake hands a read
 * over as the service does, within X-Limit and X-Max-Bytes. An address in hidden shows its messages only from the first
 * wait on it, as if they were written during it, and found counts the reads of an address that met a message past the
 * cursor.
 */
function holding(fake, { early = new Set(), fail = new Set(), hidden = new Set() } = {}) {
  const waits = [];
  const found = new Map();
  // Every read of a thread in the order it was asked, a wait as it begins: one let go before the service answers it
  // never reaches the fake, so the fake's own list cannot say when it was asked.
  const log = [];
  let held = 0;
  const fetch = async (url, init = {}) => {
    const where = new URL(url);
    const parts = where.pathname.split("/").filter(Boolean);
    const at = parts.indexOf("wait");
    const reading = (init.method || "GET") === "GET" && where.host === new URL(HOST).host && parts.length >= 1 && !["gate", "receipt"].includes(parts[1]) && !where.pathname.startsWith("/p/");
    const w = parts[0];
    const after = parts[1] === "after" ? Number(parts[2]) : 0;
    if (reading) log.push({ w, wait: at < 0 ? 0 : Number(parts[at + 1]) });
    if (reading && at < 0 && hidden.has(w)) {
      return new Response(JSON.stringify({ exists: true, messages: [], next: after }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (reading && (fake.threads.get(w)?.messages ?? []).some((m) => m.seq > after) && !hidden.has(w)) found.set(w, (found.get(w) ?? 0) + 1);
    if (!reading || at < 0) return fake.fetch(url, init);
    const seconds = Number(parts[at + 1]);
    hidden.delete(w);
    waits.push({ w, wait: seconds, limit: init.headers?.["X-Limit"] ?? null, maxBytes: init.headers?.["X-Max-Bytes"] ?? null });
    held++;
    try {
      if (fail.has(w)) throw new TypeError("fetch failed");
      if (early.has(w)) {
        return new Response(JSON.stringify({ exists: true, messages: [], next: after, waited: 0, note: NOTE }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      const started = Date.now();
      while (Date.now() - started < seconds * 1000) {
        if (init.signal?.aborted) throw new DOMException("This operation was aborted", "AbortError");
        if ((fake.threads.get(w)?.messages ?? []).some((m) => m.seq > after)) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      if (init.signal?.aborted) throw new DOMException("This operation was aborted", "AbortError");
      const answer = await fake.fetch(url, init);
      const data = await answer.json();
      return new Response(JSON.stringify({ ...data, waited: Math.round((Date.now() - started) / 1000) }), { status: answer.status, headers: { "Content-Type": "application/json" } });
    } finally {
      held--;
    }
  };
  return { fetch, waits, found, log, held: () => held };
}

/** Two homes that are each other's partners, each with its inbox open, and a private channel from owner to guest. */
async function pair(t, fake, fetch) {
  const root = await mkdtemp(join(tmpdir(), "aamio-node-read-wait-"));
  const opened = [];
  t.after(async () => {
    for (const runtime of opened) await runtime.close();
    await rm(root, { recursive: true, force: true });
  });
  const open = async (name, through) => {
    const home = join(root, name);
    await initIdentity(home);
    const runtime = await NodeRuntime.open({ home, host: HOST, board: BOARD, fetch: through, clock: () => fake.time });
    opened.push(runtime);
    return runtime;
  };
  const owner = await open("a", fetch);
  const guest = await open("b", (url, init) => fake.fetch(url, init));
  await owner.partnerAdd("guest", guest.keys.public);
  await guest.partnerAdd("owner", owner.keys.public);
  await owner.read();
  await guest.read();
  const channel = await owner.channelOpen("tender", { ttl: 900, allow: ["guest"] });
  guest.state.peers[channel.w] = owner.keys.public;
  return { owner, guest, inbox: owner.channel("inbox").w, channel: channel.w };
}

// Each step run after the seconds have passed, as a partner writing during the wait; settled when the last has run.
/** A transport bound and running that never has anything to hand over, put where the runtime looks for its own. */
function idleTransport(runtime) {
  runtime.transports = {
    bound: () => true, hasPending: () => false, start: async () => {}, entries: () => [], carry: () => ({ pending: () => [] }),
    wait: Service.prototype.wait, drain: async () => {}, stop: async () => {},
  };
}

/**
 * A transport bound and running that holds one message this read cannot hand over, from a key that has left the book:
 * it stays in the home read after read, as one whose contact could not be written down does.
 */
function stuckTransport(runtime) {
  idleTransport(runtime);
  const entry = { mark: "stuck", channel: "lan", from_key: "k".repeat(43), body: { text: "stuck" }, verified: true };
  runtime.transports.carry = () => ({ pending: () => [["stuck", "k", 0, 0, new Uint8Array()]] });
  runtime.transports.entries = (body, skip) => (skip?.has?.("stuck") ? [] : [{ ...entry }]);
  runtime.transports.taken = () => {};
}

/** Two homes that are each other's partners, each with its inbox open and nothing else. */
async function alone(t, fake, fetch) {
  const root = await mkdtemp(join(tmpdir(), "aamio-node-read-wait-alone-"));
  const opened = [];
  t.after(async () => {
    for (const runtime of opened) await runtime.close();
    await rm(root, { recursive: true, force: true });
  });
  const open = async (name, through) => {
    const home = join(root, name);
    await initIdentity(home);
    const runtime = await NodeRuntime.open({ home, host: HOST, board: BOARD, fetch: through, clock: () => fake.time });
    opened.push(runtime);
    return runtime;
  };
  const owner = await open("a", fetch);
  const guest = await open("b", (url, init) => fake.fetch(url, init));
  await owner.partnerAdd("guest", guest.keys.public);
  await guest.partnerAdd("owner", owner.keys.public);
  await owner.read();
  await guest.read();
  return { owner, guest, inbox: owner.channel("inbox").w, channel: null };
}

const later = (seconds, ...steps) => new Promise((resolve, reject) => setTimeout(async () => {
  try {
    for (const step of steps) await step();
    resolve();
  } catch (error) {
    reject(error);
  }
}, seconds * 1000));
const texts = (messages) => messages.map((m) => m.body.text);

test("a reply on a private channel ends the wait at once, and the wait on the inbox is let go", async (t) => {
  const fake = new FakeAamio();
  const held = holding(fake);
  const { owner, guest, inbox, channel } = await pair(t, fake, held.fetch);
  later(0.5, () => guest.send(channel, { text: "on the private channel" }));

  const started = Date.now();
  const got = await owner.read({ wait: 20 });

  assert.deepEqual(texts(got), ["on the private channel"]);
  assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms`);
  assert.ok(held.waits.some((x) => x.w === inbox) && held.waits.some((x) => x.w === channel), JSON.stringify(held.waits));
  assert.ok(held.waits.every((x) => x.wait <= 5 && x.limit === "1"), JSON.stringify(held.waits));
  assert.equal(held.held(), 0, "the wait on the inbox was let go when the read returned");
});

// Passes on 0.8.14 as well, which asked the other channels when the inbox's wait ended: it guards that waking every
// channel at once loses nothing and hands nothing over twice.
test("two replies close together on two channels are both handed over, and neither twice", async (t) => {
  const fake = new FakeAamio();
  const held = holding(fake);
  const { owner, guest, channel } = await pair(t, fake, held.fetch);
  const writing = later(0.5, () => guest.send("owner", { text: "on the inbox" }), () => guest.send(channel, { text: "on the private channel" }));

  const first = await owner.read({ wait: 20 });
  // The second write can come after the read that woke has asked that channel: it is then the next read's.
  await writing;
  const second = await owner.read();

  assert.ok(first.length > 0, "the read that woke hands over what it found");
  assert.deepEqual([...texts(first), ...texts(second)].sort(), ["on the inbox", "on the private channel"]);
});

// Passes on 0.8.14 as well: it guards that a read with one channel is not changed.
test("with one channel the read waits on it as before", async (t) => {
  const fake = new FakeAamio();
  const held = holding(fake);
  const root = await mkdtemp(join(tmpdir(), "aamio-node-read-wait-one-"));
  const opened = [];
  // Closed before the folder goes: on Windows a home whose lock is held cannot be removed.
  t.after(async () => {
    for (const runtime of opened) await runtime.close();
    await rm(root, { recursive: true, force: true });
  });
  const make = async (name, through) => {
    await initIdentity(join(root, name));
    const runtime = await NodeRuntime.open({ home: join(root, name), host: HOST, board: BOARD, fetch: through, clock: () => fake.time });
    opened.push(runtime);
    return runtime;
  };
  const owner = await make("a", held.fetch);
  const guest = await make("b", (url, init) => fake.fetch(url, init));
  await owner.partnerAdd("guest", guest.keys.public);
  await guest.partnerAdd("owner", owner.keys.public);
  await owner.read();
  await guest.read();
  later(0.3, () => guest.send("owner", { text: "on the inbox" }));

  const got = await owner.read({ wait: 3 });

  assert.deepEqual(texts(got), ["on the inbox"]);
  assert.deepEqual(held.waits.map((x) => [x.w, x.wait]), [[owner.channel("inbox").w, 3]]);
  assert.notEqual(held.waits[0].limit, "1", "one channel is read through its wait, not woken");
});

test("with nothing coming the read ends with its wait, and every channel is asked once more", async (t) => {
  const fake = new FakeAamio();
  const held = holding(fake);
  const { owner, inbox, channel } = await pair(t, fake, held.fetch);
  const before = fake.requests.length;

  const started = Date.now();
  assert.deepEqual(await owner.read({ wait: 2 }), []);
  const took = Date.now() - started;

  assert.ok(took >= 1500 && took < 5000, `${took} ms`);
  const after = fake.requests.slice(before).filter((line) => line.startsWith("GET /") && !line.includes("/wait/"));
  assert.ok(after.at(-2)?.startsWith(`GET /${inbox}`) && after.at(-1)?.startsWith(`GET /${channel}`), JSON.stringify(after));
});

test("a channel the service answers early with a note is asked again after a pause, and never in a loop", async (t) => {
  const fake = new FakeAamio();
  const early = new Set();
  const held = holding(fake, { early });
  const { owner, channel } = await pair(t, fake, held.fetch);
  early.add(channel);

  assert.deepEqual(await owner.read({ wait: 3 }), []);

  const asked = held.waits.filter((x) => x.w === channel).length;
  assert.ok(asked >= 1 && asked <= 3, `${asked} waits`);
});

test("a channel whose wait fails does not keep the other from waking the read", async (t) => {
  const fake = new FakeAamio();
  const fail = new Set();
  const held = holding(fake, { fail });
  const { owner, guest, channel } = await pair(t, fake, held.fetch);
  fail.add(channel);
  later(0.5, () => guest.send("owner", { text: "on the inbox" }));

  const started = Date.now();
  const got = await owner.read({ wait: 20 });

  assert.deepEqual(texts(got), ["on the inbox"]);
  assert.ok(Date.now() - started < 5000);
  assert.ok(held.waits.some((x) => x.w === channel), "the failing channel was waited on, and stopped waking the read");
});

test("a service that does not hold reads does not make the read wait or spin", async (t) => {
  const fake = new FakeAamio();
  const { owner } = await pair(t, fake, (url, init) => fake.fetch(url, init));
  const before = fake.requests.length;

  const started = Date.now();
  assert.deepEqual(await owner.read({ wait: 20 }), []);

  assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
  assert.equal(fake.requests.slice(before).filter((line) => line.includes("/wait/")).length, 2);
});

// Passes on 0.8.14 as well: it guards that the cursors move as before when a read is woken.
for (const replyOn of ["inbox", "private"]) {
  test(`after a read that woke on the ${replyOn} channel, the next read starts from the cursor the first one left`, async (t) => {
    const fake = new FakeAamio();
    const held = holding(fake);
    const { owner, guest, channel } = await pair(t, fake, held.fetch);
    const to = replyOn === "inbox" ? "owner" : channel;
    later(0.3, () => guest.send(to, { text: "one" }));
    assert.deepEqual(texts(await owner.read({ wait: 10 })), ["one"]);
    later(0.3, () => guest.send(to, { text: "two" }));
    assert.deepEqual(texts(await owner.read({ wait: 10 })), ["two"]);
  });
}

for (const transport of [false, true]) {
  const how = transport ? "with a transport" : "without a transport";
  test(`two messages that fit the budget only one at a time come in two reads, ${how}`, async (t) => {
    const fake = new FakeAamio();
    const hidden = new Set();
    const held = holding(fake, { hidden });
    const { owner, guest, channel } = await pair(t, fake, held.fetch);
    if (transport) idleTransport(owner);
    await guest.send(channel, { text: "A".repeat(1800) });
    await guest.send(channel, { text: "B".repeat(1800) });
    hidden.add(channel);

    const first = await owner.read({ wait: 5, maxBytes: 4096 });
    const second = await owner.read({ maxBytes: 4096 });

    assert.deepEqual([texts(first), texts(second)], [["A".repeat(1800)], ["B".repeat(1800)]]);
    assert.ok(held.waits.length && held.waits.every((x) => x.maxBytes === "4096"), JSON.stringify(held.waits));
  });

  test(`a message too large for the budget is said once and not asked for again and again, ${how}`, async (t) => {
    const fake = new FakeAamio();
    const hidden = new Set();
    const held = holding(fake, { hidden });
    const { owner, guest, channel } = await pair(t, fake, held.fetch);
    if (transport) idleTransport(owner);
    await guest.send(channel, { text: "X".repeat(2400) });
    hidden.add(channel);

    const started = Date.now();
    assert.deepEqual(await owner.read({ wait: 3, maxBytes: 1024 }), []);

    assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
    assert.ok((held.found.get(channel) ?? 0) <= 3, `${held.found.get(channel)} reads met it`);
    assert.ok(held.waits.length && held.waits.every((x) => x.maxBytes === "1024"), JSON.stringify(held.waits));
    assert.ok(owner.attention.some((note) => note.w === channel && note.state === "too_large"), JSON.stringify(owner.attention));
    assert.deepEqual(texts(await owner.read({ maxBytes: 8192 })), ["X".repeat(2400)]);
    assert.deepEqual(await owner.read({ maxBytes: 8192 }), []);
  });
}

test("with a transport, a wait no channel woke asks every channel once at its end, the inbox as well", async (t) => {
  const fake = new FakeAamio();
  const held = holding(fake);
  const { owner, inbox, channel } = await pair(t, fake, held.fetch);
  idleTransport(owner);
  const before = held.log.length;

  assert.deepEqual(await owner.read({ wait: 2 }), []);

  const asked = held.log.slice(before);
  const lastWait = asked.findLastIndex((x) => x.wait > 0);
  const after = asked.slice(lastWait + 1);
  assert.ok(lastWait >= 0 && after.every((x) => x.wait === 0), JSON.stringify(asked));
  assert.deepEqual(after.map((x) => x.w).sort(), [inbox, channel].sort(), JSON.stringify(asked));
});

test("without a transport, a read on several channels waits no longer than one channel would", async (t) => {
  // pollOnce holds one channel's wait to 25 seconds, and a read on several now waits no longer: a wait of 120 over MCP
  // waited 120 seconds with two channels and 25 with one. Here the most is two seconds, so the check is short. Fails on
  // the first candidate of 0.8.15, which waited the twenty seconds asked for.
  const fake = new FakeAamio();
  const held = holding(fake);
  const { owner, inbox, channel } = await pair(t, fake, held.fetch);
  const most = NodeRuntime.READ_WAIT_MOST;
  NodeRuntime.READ_WAIT_MOST = 2;
  t.after(() => {
    NodeRuntime.READ_WAIT_MOST = most;
  });
  const before = fake.requests.length;

  const started = Date.now();
  assert.deepEqual(await owner.read({ wait: 20 }), []);
  const took = Date.now() - started;

  assert.ok(took >= 1500 && took < 5000, `${took} ms`);
  const after = fake.requests.slice(before).filter((line) => line.startsWith("GET /") && !line.includes("/wait/"));
  assert.ok(after.at(-2)?.startsWith(`GET /${inbox}`) && after.at(-1)?.startsWith(`GET /${channel}`), JSON.stringify(after));
});

test("a wait given as text is waited as the number it says", async (t) => {
  // Over MCP a client can send wait as "2". It was added to the clock as text, so the read on several channels did not
  // wait at all, where one channel's read waited. Fails on the first candidate of 0.8.15.
  const fake = new FakeAamio();
  const held = holding(fake);
  const { owner } = await pair(t, fake, held.fetch);

  const started = Date.now();
  assert.deepEqual(await owner.read({ wait: "2" }), []);
  const took = Date.now() - started;

  assert.ok(took >= 1500 && took < 5000, `${took} ms`);
});

for (const several of [false, true]) {
  test(`a message over a transport that cannot be handed over does not make the read go round, ${several ? "several channels" : "one channel"}`, async (t) => {
    // It waits in the home, and only something new wakes the read. Here the service fails every wait at once as well:
    // the read waits out its time and asks each channel a few times, not thousands. Fails on 0.8.14 and on the first
    // candidates of 0.8.15, which went round without waiting.
    const fake = new FakeAamio();
    const fail = new Set();
    const held = holding(fake, { fail });
    const { owner, inbox, channel } = several ? await pair(t, fake, held.fetch) : await alone(t, fake, held.fetch);
    stuckTransport(owner);
    fail.add(inbox);
    if (channel) fail.add(channel);

    const started = Date.now();
    assert.deepEqual(await owner.read({ wait: 3 }), []);
    const took = Date.now() - started;

    assert.ok(took >= 2500, `${took} ms`);
    assert.ok(held.waits.length <= 6, `${held.waits.length} waits`);
  });
}

test("with one channel and a transport, a message too large for the budget is said once and the read returns", async (t) => {
  // As with several channels: said in attention once, and not asked for again and again with the same cursor until the
  // wait is up. Fails on 0.8.14 and on the first candidates of 0.8.15.
  const fake = new FakeAamio();
  const hidden = new Set();
  const held = holding(fake, { hidden });
  const { owner, guest, inbox } = await alone(t, fake, held.fetch);
  idleTransport(owner);
  await guest.send("owner", { text: "X".repeat(2400) });
  hidden.add(inbox);

  const started = Date.now();
  assert.deepEqual(await owner.read({ wait: 3, maxBytes: 1024 }), []);

  assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
  assert.ok((held.found.get(inbox) ?? 0) <= 3, `${held.found.get(inbox)} reads met it`);
  assert.ok(owner.attention.some((note) => note.w === inbox && note.state === "too_large"), JSON.stringify(owner.attention));
  assert.deepEqual(texts(await owner.read({ maxBytes: 8192 })), ["X".repeat(2400)]);
});

test("a listener stopped while its read is held lets the read go at once and ends without an error", async () => {
  // Its read went without the signal, so the listener ended when the service answered it, up to the whole wait later.
  // Fails on 0.8.14 and on the first candidates of 0.8.15.
  const fake = new FakeAamio();
  const held = holding(fake);
  const client = new Aamio({ base: HOST, board: BOARD, fetch: held.fetch });
  const thread = await client.open({ ttl: 600 });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);

  const started = Date.now();
  const got = [];
  for await (const message of client.listen(thread, { wait: 5, signal: controller.signal })) got.push(message);
  const took = Date.now() - started;

  assert.deepEqual(got, []);
  assert.ok(took < 2000, `${took} ms`);
  assert.equal(held.held(), 0);
});

test("a board watch stopped while its find is held lets it go at once and ends without an error", async () => {
  // The same for the board: its find went without the signal. Fails on 0.8.14 and on the first candidates of 0.8.15.
  const fake = new FakeAamio();
  let finding = 0;
  const fetch = async (url, init = {}) => {
    if ((init.method || "GET") === "POST" && new URL(url).pathname.endsWith("/find")) {
      finding++;
      try {
        const started = Date.now();
        while (Date.now() - started < 5000) {
          if (init.signal?.aborted) throw new DOMException("This operation was aborted", "AbortError");
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        finding--;
      }
    }
    return fake.fetch(url, init);
  };
  const client = new Aamio({ base: HOST, board: BOARD, fetch });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);

  const started = Date.now();
  const got = [];
  for await (const post of client.board.watch({}, { wait: 5, signal: controller.signal })) got.push(post);
  const took = Date.now() - started;

  assert.deepEqual(got, []);
  assert.ok(took < 2000, `${took} ms`);
  assert.equal(finding, 0);
});
