// A message to an inbox that has closed is not sent, and the sender is told so.
//
// A write to an address nobody has open makes a new inbox there, with its own lifetime and no list, and the service
// answers it 201. So a message to an inbox its owner had closed, or that had expired more than about a minute before,
// was told as delivered, while it lay in a thread nobody reads. aisense found it in the browser extension on 28
// December 2026, and it was the same in this client, in aamio-python, in aamio-php and in aamio-cli.
//
// Now the gate is asked before each message whether the inbox is there. When the service says it is gone, the send
// ends as it does when the service refuses the write with 410: nothing is posted, nothing is left open, and what is
// said next is what can be done. Only two answers count as gone: 410, and 404 that names the address. Anything else
// says nothing about the inbox, and the message goes as before. The tests follow the ones aamio-python has.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { Aamio, GateStop, Keys } from "../src/aamio.js";
import { initIdentity } from "../src/node-identity.js";
import { serveMcp } from "../src/node-mcp.js";
import { NodeRuntime, outboxOutcome, sendAdvice } from "../src/node-runtime.js";
import { BOARD, FakeAamio } from "./fake-aamio.mjs";
import { serveFake } from "./serve-fake.mjs";

const HOST = "https://fake.aamio";
const GONE = "The inbox has closed or expired.";
const FIX = "The inbox at that address has closed or expired, or was never opened, so the message was not delivered and will not be. Send it as a new message: to the partner by name once they are online, or to a new address from the owner. There is nothing to retry.";

/** Two homes that are each other's partners, each with its inbox open and online: a writes, and b's inbox is the one that closes. */
async function pair(t, fake = new FakeAamio()) {
  const root = await mkdtemp(join(tmpdir(), "aamio-node-closed-"));
  const opened = [];
  t.after(async () => {
    for (const runtime of opened) await runtime.close();
    await rm(root, { recursive: true, force: true });
  });
  const open = async (name) => {
    const home = join(root, name);
    await initIdentity(home);
    const runtime = await NodeRuntime.open({ home, host: HOST, board: BOARD, fetch: (url, init) => fake.fetch(url, init), clock: () => fake.time });
    opened.push(runtime);
    return runtime;
  };
  const a = await open("a");
  const b = await open("b");
  await a.partnerAdd("b", b.keys.public);
  await b.partnerAdd("a", a.keys.public);
  await a.read();
  await b.read();
  // The way an address comes to somebody: in the reply_to of a message they read.
  await b.send("a", { text: "write back to me here" });
  await a.read();
  return { fake, a, b, w: b.channel("inbox").w, homeA: join(root, "a") };
}

/** The inbox at w as it is once its owner has closed it: the service has nothing there. */
const closed = (fake, w) => fake.threads.delete(w);
/** The inbox at w in the minute after its time ran out: the service still knows it, and takes no more writes. */
const expired = (fake, w) => { fake.threads.get(w).expire_at = fake.time - 1; };

/** What was asked of the service about w from here on, in the order it came: "gate" or "post". */
function watched(fake, w) {
  const from = fake.requests.length;
  return () => fake.requests.slice(from).map((line) => (line === `GET /${w}/gate` ? "gate" : line === `POST /${w}` ? "post" : null)).filter(Boolean);
}

async function refusal(act) {
  try {
    await act();
  } catch (error) {
    return error;
  }
  return assert.fail("it was not refused");
}

/** The message ended as one the service refused with 410. */
async function refused(act) {
  const error = await refusal(act);
  assert.deepEqual([error.code, error.outcome, error.status, error.retryable, error.fix], ["send_failed", "refused", 410, false, FIX]);
  return error;
}

async function call(runtime, name, args) {
  const output = new PassThrough();
  let text = "";
  output.on("data", (chunk) => { text += chunk; });
  await serveMcp({ home: runtime.home, version: "test", runtime, input: Readable.from([JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) + "\n"]), output });
  return JSON.parse(text.trim()).result;
}

// ------------------------------------------------------------------ an address

for (const [how, end] of [["closed by its owner", closed], ["expired", expired]]) {
  test(`a message to an inbox that is gone is not sent and says so: ${how}`, async (t) => {
    const { fake, a, w } = await pair(t);
    end(fake, w);
    const seen = watched(fake, w);

    const error = await refused(() => a.send(w, { text: "an answer to a closed inbox" }));

    assert.deepEqual(seen(), ["gate"]);
    assert.ok(error.message.includes(GONE) && !error.message.includes("open one"));
    assert.deepEqual(fake.threads.get(w)?.messages ?? [], [], "nothing was put at the address");
    const [entry] = Object.values(a.outbox);
    assert.deepEqual([entry.status, entry.last_status, outboxOutcome(entry)], ["refused", 410, "refused"]);
    assert.deepEqual([a.outboxPending(), await a.outboxRetry(entry.id)], [[], []], "it is settled, and there is nothing to send again");
  });
}

test("the gate is asked before every message and not once for an address", async (t) => {
  // The case from the field: the first message went, the owner closed the inbox, and the second was told as delivered on
  // the word of a gate read before that.
  const { fake, a, w } = await pair(t);
  const seen = watched(fake, w);
  assert.equal((await a.send(w, { text: "the first" })).seq, 1);
  assert.deepEqual(seen(), ["gate", "post"], "one read of the gate for one message");
  closed(fake, w);

  await refused(() => a.send(w, { text: "the second" }));

  assert.deepEqual([seen(), fake.threads.has(w)], [["gate", "post", "gate"], false]);
});

const json = (status, body) => new Response(body === undefined ? "" : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
for (const [what, answer] of [
  ["no answer at all", "network"], ["a rate window", json(429, { error: "Too many reads" })], ["an error", json(500, { error: "boom" })], ["an error with no body", json(503)],
  ["404 with no address", json(404, { error: "Not found" })], ["404 about another address", json(404, { error: "No thread", w: "b".repeat(20) })],
  ["404 with no body", json(404)], ["404 that is a page", new Response("<html>", { status: 404 })], ["404 that is a list", json(404, [])], ["200 that is no gate", json(200, "text")],
]) {
  test(`an answer that does not say the inbox is gone stops nothing: ${what}`, async (t) => {
    const { fake, a, w } = await pair(t);
    fake.gateFailures.push(answer);

    assert.equal((await a.send(w, { text: "goes as before" })).seq, 1);
    assert.equal(fake.threads.get(w).messages.length, 1);
  });
}

test("a gate that could not be read this time leaves what was read before", async (t) => {
  // A gate never changes while its inbox lives, so what an earlier read found is still the best there is to go on.
  const { fake, a, w } = await pair(t);
  fake.gates.set(w, { advise: { pow: { bits: 4, covers: 1 } } });
  await a.planTo(w);
  const works = [];
  const real = a.post.bind(a);
  a.post = (to, envelope, headers) => {
    works.push(headers["X-Work"] ?? null);
    return real(to, envelope, headers);
  };
  fake.gateFailures.push(json(429, { error: "Too many reads" }), json(429, { error: "Too many reads" }));

  await a.send(w, { text: "with the work it asked for" });

  assert.deepEqual(works.map((one) => typeof one), ["string"]);
});

test("a gate whose time has run out is not held against whatever is there now", async (t) => {
  const { fake, a, w } = await pair(t);
  fake.gates.set(w, { require: { pow: { bits: 60, covers: 1 } } });
  assert.ok((await refusal(() => a.send(w, { text: "too much work" }))) instanceof GateStop);
  a.client.gateLeft.set(w, [0, Date.now()]);
  fake.gates.delete(w);
  fake.gateFailures.push(json(429, { error: "Too many reads" }));

  assert.equal((await a.send(w, { text: "the old terms are not asked" })).seq, 1);
});

// ------------------------------------------------------------------ a partner

test("a partner who has a new inbox gets the message there", async (t) => {
  const { fake, a, b, w: old } = await pair(t);
  // The partner opens a new inbox right after the first answer, which still named the old one.
  const look = a.addressFor.bind(a);
  let lookups = 0;
  a.addressFor = async (partner) => {
    const found = await look(partner);
    if (++lookups === 1) {
      closed(fake, old);
      b.state.channels = b.state.channels.filter((channel) => channel.label !== "inbox");
      await b.ensureInbox();
      await b.publishPresence();
    }
    return found;
  };
  const seen = watched(fake, old);

  const sent = await a.send("b", { text: "hello" });

  assert.deepEqual([sent.w === old, sent.w === b.channel("inbox").w, seen(), fake.threads.has(old), lookups], [false, true, ["gate"], false, 2]);
  const [first, second] = Object.values(a.outbox);
  assert.deepEqual([first.status, first.last_status, second.status, second.replaces], ["refused", 410, "delivered", first.id]);
});

test("a partner whose presence still names the closed inbox gets nothing, and the sender hears it", async (t) => {
  const { fake, a, w } = await pair(t);
  closed(fake, w);
  const seen = watched(fake, w);

  await refused(() => a.send("b", { text: "hello" }));

  assert.deepEqual([seen(), fake.threads.has(w), a.outboxPending()], [["gate", "gate"], false, []]);
});

// ------------------------------------------------------------------ what is said of it

test("the advice says the inbox is gone and what to do", () => {
  assert.deepEqual(sendAdvice("refused", 410), [false, FIX]);
  // An earlier attempt may have arrived, so what is said of that one stays.
  assert.notDeepEqual(sendAdvice("attempted", 410), [false, FIX]);
  assert.notEqual(sendAdvice("refused", 403)[1], FIX);
});

test("over MCP it is said the same way", async (t) => {
  const { fake, a, w } = await pair(t);
  closed(fake, w);

  const answer = await call(a, "aamio_send", { to: w, text: "hello" });

  const told = answer.structuredContent;
  assert.deepEqual([answer.isError, told.error_code, told.outcome, told.status, told.retryable, told.fix], [true, "send_failed", "refused", 410, false, FIX]);
  assert.ok(told.error.includes(GONE) && !fake.threads.has(w));
});

test("the command line says it the same way", async (t) => {
  const { fake, a, w, homeA } = await pair(t, new FakeAamio({ now: Math.floor(Date.now() / 1000) }));
  await a.close();
  closed(fake, w);
  const { cli } = await serveFake(t, fake);

  const run = await cli(homeA, "send", w, "hello");

  const said = JSON.parse(run.stdout || run.stderr);
  assert.deepEqual([run.status, said.error_code, said.outcome, said.status, said.retryable, said.fix], [1, "send_failed", "refused", 410, false, FIX]);
  assert.ok(!fake.threads.has(w));
});

test("a message dropped after its inbox was gone is not said to have left", async (t) => {
  const { fake, a, w } = await pair(t);
  closed(fake, w);
  const error = await refused(() => a.send(w, { text: "hello" }));

  const said = await a.outboxForget(error.message_id);

  assert.deepEqual([said.outcome, said.note], ["refused", "the inbox at that address has closed or expired, so it was not stored, and nothing will be sent now"]);
});

// ------------------------------------------------------------------ the outbox

test("a message that may have arrived stays open when its inbox is gone", async (t) => {
  const { fake, a, w } = await pair(t);
  fake.failNext("network");
  const { message_id } = await refusal(() => a.send(w, { text: "no answer to this one" }));
  closed(fake, w);
  const seen = watched(fake, w);

  const rows = await a.outboxRetry(message_id);

  assert.deepEqual([rows.map((row) => [row.status, row.http]), seen(), fake.threads.has(w)], [[["attempted", 410]], ["gate"], false]);
  assert.deepEqual(a.outboxPending().map((one) => one.message_id), [message_id], "nothing here says that the first attempt never landed");
});

test("a message held back by a rate window is settled when its inbox is gone", async (t) => {
  const { fake, a, w } = await pair(t);
  fake.failNext(429);
  const { message_id } = await refusal(() => a.send(w, { text: "too many at once" }));
  closed(fake, w);
  const seen = watched(fake, w);

  const rows = await a.outboxRetry(message_id);

  assert.deepEqual([rows.map((row) => [row.status, row.http]), seen(), await a.outboxRetry(message_id)], [[["refused", 410]], ["gate"], []]);
});

// ------------------------------------------------------------------ proof of work first

/** The inbox at w closes while the work for a message to it is done. */
function closingDuringTheWork(runtime, fake, w) {
  const work = runtime.client.work.bind(runtime.client);
  runtime.client.work = (...given) => {
    const nonce = work(...given);
    closed(fake, w);
    fake.gates.delete(w);
    return nonce;
  };
}

test("an inbox that closed while the work was done gets nothing", async (t) => {
  const { fake, a, w } = await pair(t);
  fake.gates.set(w, { require: { pow: { bits: 4, covers: 1 } } });
  closingDuringTheWork(a, fake, w);
  const seen = watched(fake, w);

  await refused(() => a.send(w, { text: "after its work" }));

  assert.deepEqual([seen(), fake.threads.has(w)], [["gate", "gate"], false]);
});

/** The gate cannot be read before the first post, and a 428 then says what the inbox asks. What comes back is the work of each post, null for one without. */
function askedByA428(a, fake) {
  const asks = { require: { pow: { bits: 4, covers: 1 } } };
  fake.gateFailures.push(json(429, { error: "Too many reads" }));
  const real = a.post.bind(a);
  const posted = [];
  a.post = async (to, envelope, headers) => {
    posted.push(headers["X-Work"] ?? null);
    return headers["X-Work"] ? real(to, envelope, headers) : { status: 428, result: { error: "work required", gate: asks, seconds_left: 500 } };
  };
  return posted;
}

test("an inbox that closed while the work a 428 asked for was done gets nothing more", async (t) => {
  const { fake, a, w } = await pair(t);
  const posted = askedByA428(a, fake);
  closingDuringTheWork(a, fake, w);

  const error = await refused(() => a.send(w, { text: "after its work" }));

  assert.deepEqual([posted, fake.threads.has(w), a.outbox[error.message_id].attempts], [[null], false, 2]);
});

test("a message with work asks once before the work and once after", async (t) => {
  const { fake, a, w } = await pair(t);
  fake.gates.set(w, { require: { pow: { bits: 4, covers: 1 } } });
  const seen = watched(fake, w);

  await a.send(w, { text: "with its work" });

  assert.deepEqual(seen(), ["gate", "gate", "post"]);
});

test("a message forgotten while the gate is asked after its work is not sent", async (t) => {
  // The moment between the answer of the gate and the post is not one a forget can fall into.
  const { fake, a, w } = await pair(t);
  fake.gates.set(w, { require: { pow: { bits: 4, covers: 1 } } });
  const ask = a.client.gateNow.bind(a.client);
  let asked = 0;
  a.client.gateNow = async (to) => {
    const answer = await ask(to);
    if (++asked === 2) await a.outboxForget(Object.keys(a.outbox)[0]);
    return answer;
  };

  const error = await refusal(() => a.send(w, { text: "forgotten" }));

  assert.deepEqual([error.code, error.outcome, fake.threads.get(w).messages.length], ["not_sent", "never_sent", 0]);
});

test("a message forgotten while the gate is asked after the work of a 428 is not sent again", async (t) => {
  const { fake, a, w } = await pair(t);
  const posted = askedByA428(a, fake);
  const ask = a.client.gateNow.bind(a.client);
  a.client.gateNow = async (to) => {
    const answer = await ask(to);
    if (to === w && posted.length) await a.outboxForget(Object.keys(a.outbox)[0]);
    return answer;
  };

  const error = await refusal(() => a.send(w, { text: "forgotten" }));

  assert.deepEqual([error.code, posted, fake.threads.get(w).messages.length, a.outbox], ["not_sent", [null], 0, {}]);
});

// ------------------------------------------------------------------ readable, board, handover

test("a readable message to an inbox that is gone is not sent", async (t) => {
  const { fake, a } = await pair(t);
  const w = "q".repeat(20);
  const seen = watched(fake, w);

  await refused(() => a.send(w, { text: "to an owner who holds no key", readable: true }));

  assert.deepEqual([seen(), fake.threads.has(w)], [["gate"], false]);
});

test("an answer to a post whose inbox is gone is refused", async (t) => {
  const { fake, a, b } = await pair(t);
  const posted = await a.boardPost({ kind: "need", title: "a quote", text: "within the hour", ttl: 600 });
  const { id, w } = posted.post;
  closed(fake, w);
  const seen = watched(fake, w);

  await refused(() => b.boardAnswer(id, { text: "here is one" }));

  assert.deepEqual([seen(), fake.threads.has(w)], [["gate"], false]);
});

test("a channel is not opened for an address that is gone", async (t) => {
  const { fake, a, b, w } = await pair(t);
  closed(fake, w);
  const [threads, labels] = [[...fake.threads.keys()], a.state.channels.map((channel) => channel.label)];

  for (const act of [() => a.channelOpenWith(b.keys.public, { ttl: 600, replyTo: w }), () => a.channelOpen("tender", { ttl: 600, to: "b" })]) {
    const stop = await refusal(act);
    assert.ok(stop instanceof GateStop);
    assert.equal(stop.reason, `the inbox at ${w} has closed or expired, so no channel was opened. Nothing was sent.`);
    assert.deepEqual([stop.fix, stop.opened], ["Ask its owner for a new address, or hand the channel over to the partner by name once they are online.", undefined]);
  }
  assert.deepEqual([[...fake.threads.keys()], a.state.channels.map((channel) => channel.label)], [threads, labels]);
});

test("a channel opened just before the other inbox closed says nobody has its address", async (t) => {
  const { fake, a, w } = await pair(t);
  const real = a.openChannelThread.bind(a);
  a.openChannelThread = async (...given) => {
    closed(fake, w);
    return real(...given);
  };
  const seen = watched(fake, w);

  const error = await refusal(() => a.channelOpen("tender", { ttl: 600, to: "b" }));

  assert.deepEqual([error.code, error.outcome, error.status, error.opened.label], ["send_failed", "refused", 410, "tender"]);
  assert.match(error.fix, /so nobody has been given the address of tender\. Close it with channel close tender/);
  assert.deepEqual([seen(), fake.threads.has(w)], [["gate", "gate"], false]);
});

// ------------------------------------------------------------------ several at once, and the library

test("messages sent at the same time to an inbox that is gone are all refused", async (t) => {
  const { fake, a, w } = await pair(t);
  closed(fake, w);

  const ended = await Promise.all([1, 2, 3, 4].map((n) => refusal(() => a.send(w, { text: `message ${n}` }))));

  assert.deepEqual(ended.map((error) => [error.outcome, error.status]), [["refused", 410], ["refused", 410], ["refused", 410], ["refused", 410]]);
  assert.ok(!fake.threads.has(w));
});

test("the library says whether an inbox is gone when it is asked, and still opens a thread with a first message", async () => {
  const fake = new FakeAamio();
  const client = new Aamio({ base: HOST, keys: Keys.generate(), fetch: fake.fetch });
  const w = "q".repeat(20);
  assert.deepEqual(await client.gateNow(w), { gate: {}, gone: true });
  assert.equal((await client.send(w, "the first message there")).seq, 1, "a first message opens a thread, as the service has it");
  assert.deepEqual([await client.gateNow(w), client.secondsLeft(w) > 590], [{ gate: {}, gone: false }, true]);
  expired(fake, w);
  assert.deepEqual([await client.gateNow(w), client.secondsLeft(w), client.gates.has(w)], [{ gate: {}, gone: true }, null, false]);
});

// ------------------------------------------------------------------ the inbox of this home
//
// A sender that asks whether an inbox is there sends nothing to one the service has lost, as when its machine has been
// started again. So the read that finds its own inbox gone opens a new one and publishes it, and does not leave that to
// the next command: until then every partner who looks this home up is told that its inbox is closed. A server nobody
// asks for anything reads nothing, so it asks the gate before it publishes.

/** The service when its machine has been started again: it holds no inbox and no presence. */
function lost(fake) {
  fake.threads.clear();
  fake.presence.clear();
}

const states = async (runtime) => (await runtime.attentionTaken()).map((note) => note.state);
const textsOf = (messages) => messages.map((message) => message.body.text).sort();

/** The same service, with something done before it answers a read of w that waits, or of any inbox when w is null. */
function whileItWaits(fake, act) {
  const real = fake.fetch.bind(fake);
  fake.fetch = async (url, init) => {
    const [, w] = String(url).match(/\/([a-z2-7]{20})\/after\/\d+\/wait\/[1-9]/) ?? [];
    if (w) await act(w);
    return real(url, init);
  };
}

test("the read that finds its inbox gone opens a new one and publishes it", async (t) => {
  const { fake, a, b, w } = await pair(t);
  await b.attentionTaken();
  lost(fake);

  assert.deepEqual(await b.read(), []);

  const now = b.channel("inbox");
  assert.ok(now.w !== w && fake.threads.has(now.w) && !now.gone);
  assert.equal(fake.presence.get(b.keys.public).w, now.w);
  assert.deepEqual(new Set(await states(b)), new Set(["gone"]));
  // A partner gets through by name at once, and what somebody writes to the old address is read as well.
  assert.equal((await a.send("b", { text: "by name" })).w, now.w);
  fake.thread(w);
  await a.send(w, { text: "at the old address" });
  assert.deepEqual(textsOf(await b.read()), ["at the old address", "by name"]);
});

test("a read that opened the inbox again waits on the new one", async (t) => {
  const { fake, a, b } = await pair(t);
  const old = new Set(b.state.channels.map((channel) => channel.w));
  lost(fake);
  let sent = null;
  whileItWaits(fake, async (w) => {
    if (!old.has(w)) await (sent ??= a.send("b", { text: "while it waits" }));
  });
  const began = Date.now();

  assert.deepEqual(textsOf(await b.read({ wait: 20 })), ["while it waits"]);
  assert.ok(Date.now() - began < 10_000);
});

test("an inbox lost while the read waits is opened again before it ends", async (t) => {
  const { fake, b, w } = await pair(t);
  await b.attentionTaken();
  let gone = false;
  whileItWaits(fake, () => {
    if (!gone) lost(fake);
    gone = true;
  });

  assert.deepEqual(await b.read({ wait: 1 }), []);

  const now = b.channel("inbox").w;
  assert.ok(gone && now !== w && fake.threads.has(now));
  assert.equal(fake.presence.get(b.keys.public).w, now);
  assert.deepEqual(new Set(await states(b)), new Set(["gone"]));
});

for (const wait of [0, 1]) {
  test(`when no new inbox can be opened the read says so and hands over the rest: wait ${wait}`, async (t) => {
    const { fake, a, b, w: older } = await pair(t);
    await b.partnerAdd("carol", Keys.generate().public);
    const w = b.channel("inbox").w;
    await a.send(older, { text: "at the older inbox" });
    await b.attentionTaken();
    closed(fake, w);
    const real = fake.fetch.bind(fake);
    fake.fetch = async (url, init) => (init?.method === "PUT" && !String(url).includes("/p/") ? json(503, { error: "Service unavailable" }) : real(url, init));

    assert.deepEqual(textsOf(await b.read({ wait })), ["at the older inbox"]);

    assert.deepEqual(await states(b), ["gone", "rotation_failed"]);
    assert.equal(b.channel("inbox").w, w);
    assert.deepEqual([await b.inboxAgain(), await b.inboxAgain(), await states(b)], [null, null, ["rotation_failed"]], "said once however often it is tried");
  });
}

test("a server nobody asks for anything finds out that its inbox is gone before it says where it is", async (t) => {
  const { fake, a, b, w } = await pair(t);
  await b.attentionTaken();
  lost(fake);
  const published = [];
  const real = b.client.presence.publish.bind(b.client.presence);
  b.client.presence.publish = (given) => {
    published.push(given.w);
    return real(given);
  };
  const from = fake.requests.length;
  await b.keepReachable();
  assert.deepEqual(fake.requests.slice(from), [], "nothing is asked before presence is due");

  fake.time += 61;
  await b.keepReachable();

  const now = b.channel("inbox").w;
  assert.ok(now !== w && fake.threads.has(now));
  assert.deepEqual([published, await states(b)], [[now], ["gone"]], "the address that is gone is not published again");
  assert.equal((await a.send("b", { text: "by name" })).w, now);
});

test("a server whose inbox is there asks once and publishes as before, and so it does when the answer says nothing", async (t) => {
  const { fake, b, w } = await pair(t);
  for (const answer of [null, json(503, { error: "Service unavailable" }), json(404, { error: "Not found" })]) {
    if (answer) fake.gateFailures.push(answer);
    fake.time += 61;
    const from = fake.requests.length;
    await b.keepReachable();
    assert.deepEqual(fake.requests.slice(from), [`GET /${w}/gate`, `PUT /p/${b.keys.public}`]);
    assert.deepEqual([b.channel("inbox").w, fake.presence.get(b.keys.public).w], [w, w]);
  }
});

for (const [who, goes] of [["a server nobody asks for anything", (runtime) => runtime.keepReachable()], ["a send", (runtime) => runtime.send("a", { text: "hello" })]]) {
  test(`${who} asks for the inbox before presence goes out again, also when the service spoke of it less than a minute ago`, async (t) => {
    const { fake, a, b, w } = await pair(t);
    // A read publishes presence first, and hears of the inbox a moment later.
    fake.time += 61;
    const real = fake.fetch;
    fake.fetch = async (url, init) => {
      if (String(url).includes(`/${w}`)) fake.time += 2;
      return real.call(fake, url, init);
    };
    await b.read();
    fake.fetch = real;
    lost(fake);
    await a.read();
    const published = [];
    const publish = b.client.presence.publish.bind(b.client.presence);
    b.client.presence.publish = (given) => {
      published.push(given.w);
      return publish(given);
    };

    fake.time += 59;
    await goes(b);

    const now = b.channel("inbox").w;
    assert.ok(now !== w && fake.threads.has(now));
    assert.deepEqual(published, [now], "the address that is gone is not published again");
  });
}

/** The runtime as a new process has it: it has not heard of its inboxes yet. */
const asACommandOfItsOwn = (runtime) => { runtime.state.channels = runtime.state.channels.map((channel) => ({ ...channel })); };

test("a send asks whether the inbox of this home is there before it gives its address", async (t) => {
  const { fake, a, b } = await pair(t);
  const old = a.channel("inbox").w;
  lost(fake);
  await b.read();
  asACommandOfItsOwn(a);
  const from = fake.requests.length;

  const sent = await a.send("b", { text: "a question" });

  const now = a.channel("inbox").w;
  assert.deepEqual(fake.requests.slice(from).filter((line) => line.endsWith("/gate") || line.startsWith("POST /" + sent.w)), [`GET /${sent.w}/gate`, `GET /${old}/gate`, `POST /${sent.w}`]);
  const [question] = await b.read();
  assert.equal(question.body.reply_to, now);
  assert.ok(now !== old && fake.presence.get(a.keys.public).w === now);
  await b.send(now, { text: "the answer" });
  assert.deepEqual(textsOf(await a.read()), ["the answer"]);
  assert.ok((await states(a)).includes("gone"));
});

test("the inbox of this home is asked about once a minute at most", async (t) => {
  const { fake, a, w } = await pair(t);
  const own = a.channel("inbox").w;
  const from = fake.requests.length;
  const gates = () => fake.requests.slice(from).filter((line) => line.endsWith("/gate")).map((line) => (line.includes(own) ? "own" : "other"));
  await a.send(w, { text: "it was read just now" });
  assert.deepEqual(gates(), ["other"]);
  fake.time += 61;
  await a.send(w, { text: "a minute later" });
  await a.send(w, { text: "right after that" });
  await a.sendTo({ w, key: null, partner: null }, { text: "answered on a channel of its own", replyTo: "c".repeat(20) });
  assert.deepEqual(gates(), ["other", "other", "own", "other", "other"]);
  fake.time += 61;
  await a.read();
  await a.send(w, { text: "and a read says it too" });
  assert.deepEqual(gates(), ["other", "other", "own", "other", "other", "other"]);
  assert.equal(a.channel("inbox").w, own);
});

for (const [what, answer] of [["no answer", new TypeError("fetch failed")], ["a rate window", json(429, { error: "Too many reads" })], ["an error", json(503, { error: "Service unavailable" })], ["404 with no address", json(404, { error: "Not found" })]]) {
  test(`an answer that says nothing about the inbox of this home changes nothing: ${what}`, async (t) => {
    const { fake, a, b } = await pair(t);
    const own = a.channel("inbox").w;
    await a.attentionTaken();
    asACommandOfItsOwn(a);
    const real = fake.fetch.bind(fake);
    fake.fetch = async (url, init) => {
      if (!String(url).endsWith(`/${own}/gate`)) return real(url, init);
      if (answer instanceof Error) throw answer;
      return answer;
    };

    await a.send("b", { text: "goes as before" });

    const [message] = await b.read();
    assert.deepEqual([message.body.reply_to, a.channel("inbox").w, await states(a)], [own, own, []]);
  });
}

test("a send that cannot give an address that is there sends nothing", async (t) => {
  const { fake, a, w } = await pair(t);
  closed(fake, a.channel("inbox").w);
  asACommandOfItsOwn(a);
  const real = fake.fetch.bind(fake);
  fake.fetch = async (url, init) => (init?.method === "PUT" && !String(url).includes("/p/") ? json(503, { error: "Service unavailable" }) : real(url, init));
  const seen = watched(fake, w);

  const error = await refusal(() => a.send("b", { text: "a question" }));

  assert.equal(error.code, "inbox_unavailable");
  assert.deepEqual([seen(), Object.keys(a.outbox)], [["gate"], []]);
});

test("the board inbox is asked about before its address is given", async (t) => {
  const { fake, a } = await pair(t);
  const old = (await a.ensureBoardInbox()).w;
  const seen = watched(fake, old);
  assert.equal((await a.ensureBoardInbox()).w, old);
  assert.deepEqual(seen(), []);
  asACommandOfItsOwn(a);
  assert.equal((await a.ensureBoardInbox()).w, old);
  assert.deepEqual(seen(), ["gate"]);
  await a.attentionTaken();
  lost(fake);
  asACommandOfItsOwn(a);

  const now = (await a.ensureBoardInbox()).w;

  assert.ok(now !== old && a.channel("board").w === now && fake.threads.has(now));
  assert.deepEqual(await states(a), ["gone"]);
});

test("a service that did not answer is asked again at the next send", async (t) => {
  const { fake, a, b } = await pair(t);
  const own = a.channel("inbox").w;
  asACommandOfItsOwn(a);
  const real = fake.fetch.bind(fake);
  fake.fetch = async (url, init) => {
    if (String(url).endsWith(`/${own}/gate`)) throw new TypeError("fetch failed");
    return real(url, init);
  };
  await a.send("b", { text: "while the service is being started again" });
  fake.fetch = real;
  lost(fake);
  await b.read();

  await a.send("b", { text: "a question" });

  const [question] = await b.read();
  assert.ok(question.body.reply_to === a.channel("inbox").w && a.channel("inbox").w !== own);
});
