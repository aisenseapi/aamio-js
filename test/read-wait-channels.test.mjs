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
import { initIdentity } from "../src/node-identity.js";
import { NodeRuntime } from "../src/node-runtime.js";
import { BOARD, FakeAamio } from "./fake-aamio.mjs";

const HOST = "https://fake.aamio";
const NOTE = "The service is holding as many waits as it can; ask again shortly.";

/** The fake's reads, held as aamio holds them, every wait written down and the ones held counted. */
function holding(fake, { early = new Set(), fail = new Set() } = {}) {
  const waits = [];
  let held = 0;
  const fetch = async (url, init = {}) => {
    const where = new URL(url);
    const parts = where.pathname.split("/").filter(Boolean);
    const at = parts.indexOf("wait");
    if ((init.method || "GET") !== "GET" || at < 0 || where.host !== new URL(HOST).host) return fake.fetch(url, init);
    const w = parts[0];
    const seconds = Number(parts[at + 1]);
    const after = parts[1] === "after" ? Number(parts[2]) : 0;
    waits.push({ w, wait: seconds, limit: init.headers?.["X-Limit"] ?? null });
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
  return { fetch, waits, held: () => held };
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
