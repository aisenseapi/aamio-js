import assert from "node:assert/strict";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { frameOf, Link, NotReady, parse, READY_ANSWERS, READY_DECLINES, READY_TOTAL, Refused, response, Usage } from "../src/transfer.js";

const key = "P".repeat(43);
const reply = "q".repeat(20);
const another = "r".repeat(20);
const occupied = "s".repeat(20);
const otherKey = "M".repeat(43);
const tiny = { v: 1, kind: "offer", id: "a".repeat(32), sha256: "b".repeat(64), name: "f.txt", size: 16 };
const large = { ...tiny, v: 3, size: 16777216, provider: "aisense" };

function entry(seq, frame, address = reply) {
  return { verified: true, encrypted: true, signed: true, from_key: key, seq,
    body: { reply_to: address, data: { files: frame } } };
}

function fixture(count = 2) {
  const channel = { w: "w".repeat(20), label: "test" };
  const sent = [], saved = [];
  const peers = { [occupied]: otherKey };
  const runtime = {
    home: join(tmpdir(), "aamio-node-readiness-unit-test"), state: { peers },
    partnerByKey: () => ({ key, name: "Ada" }),
    transportService: () => ({ config: { routes: () => [] } }),
    async saveState() {}, async saveJson(path, event) { saved.push(event); },
    async addressFor() { return reply; },
    async sendTo({ w }, { data }) { sent.push([w, data.files]); },
  };
  const link = new Link(runtime, Error, key, channel, 30);
  link.ask = async () => [200, { count, messages: [] }];
  return { link, sent, saved, peers };
}

test("ready is opt-in on either command and takes no inline argument", () => {
  for (const cmd of ["send", "receive"]) {
    assert.equal(parse([cmd, "test", "."]).ready, false);
    assert.equal(parse([cmd, "test", ".", "--ready"]).ready, true);
    assert.throws(() => parse([cmd, "--ready=true", "test", "."]), Usage);
  }
});

for (const offer of [tiny, large]) {
  const request = response("ready_request", offer);
  const ready = response("ready", request);
  test(`v${offer.v} control messages require exact shape and verified partner, and replies bind to one identity`, () => {
    assert.deepEqual(request, { v: offer.v, kind: "ready_request", id: offer.id, sha256: offer.sha256 });
    assert.deepEqual(ready, { ...request, kind: "ready" });
    for (const control of [request, ready]) {
      const expected = control === ready ? offer : null;
      const read = (value) => frameOf(value, key, [control.kind], expected);
      assert.deepEqual(read(entry(3, control)), control);
      for (const patch of [{ verified: false }, { encrypted: false }, { signed: false }, { from_key: otherKey },
        { replay: true }, { replay_unknown: true }]) {
        assert.equal(read({ ...entry(3, control), ...patch }), null);
      }
      for (const patch of [{ v: 2 }, { id: 1 }, { id: "X".repeat(32) }, { sha256: "A".repeat(64) },
        { sha256: null }, { extra: "payload" }, { kind: "saved" }]) {
        assert.equal(read(entry(3, { ...control, ...patch })), null);
      }
    }
    assert.equal(frameOf(entry(3, ready), key, ["ready"]), null);
    for (const patch of [{ v: offer.v === 1 ? 3 : 1 }, { id: "e".repeat(32) }, { sha256: "c".repeat(64) }]) {
      assert.equal(frameOf(entry(3, { ...ready, ...patch }), key, ["ready"], offer), null);
    }
  });

  test(`v${offer.v} sender skips stale, misaddressed or mismatched replies before binding`, async () => {
    const { link, sent, peers } = fixture();
    link.pending.push(entry(2, ready), entry(3, ready, another), entry(4, { ...ready, extra: true }),
      entry(5, { ...ready, id: "f".repeat(32) }), entry(6, ready));
    await link.requestReady(offer, 1);
    assert.deepEqual(sent, [[reply, request]]);
    assert.equal(link.pending.length, 0);
    assert.deepEqual(peers, { [occupied]: otherKey, [reply]: key });
  });

  // A sender that starts again asks with a new id and is answered in place of the one that went away: until the review of
  // 1 January 2027 the first request held the receive for the rest of its wait.
  test(`v${offer.v} receiver takes the offer of the request it answered last, and declines one nobody asked for`, async (t) => {
    const { link, sent, saved, peers } = fixture();
    t.mock.method(process.stderr, "write", () => true);
    const again = { ...request, id: "c".repeat(32) };
    await link.startFresh(performance.now() / 1000 + 5);
    link.pending.push(entry(1, request),                       // from before the receive started
      entry(3, request, "bad"), entry(4, request, occupied),   // no address to answer at, and one another key holds
      entry(5, request),                                       // answered
      entry(6, { ...offer, name: "../wrong" }),                // no offer at all: passed over without a word
      entry(7, again),                                         // the sender started again, and takes over
      entry(8, offer),                                         // the offer of the one that went away
      entry(9, request, another),                              // the first again, now from another address
      entry(10, offer, another));                              // and its offer is the one taken
    assert.deepEqual(await link.waitForReadyOffer(performance.now() / 1000 + 5), offer);
    assert.deepEqual(sent, [[reply, ready], [reply, { ...again, kind: "ready" }], [reply, response("decline", offer)], [another, ready]]);
    assert.deepEqual(peers, { [occupied]: otherKey, [reply]: key, [another]: key });
    assert.deepEqual(saved.map((x) => x.seq), [10]);
    assert.equal(link.address, another);
  });

  // The sender's own inbox can be renewed between its request and its offer. The id is random and sealed to this key, so
  // the offer is the one asked for whatever address it names.
  test(`v${offer.v} an offer may name another reply address than its request`, async () => {
    const { link, sent } = fixture();
    await link.startFresh(performance.now() / 1000 + 5);
    link.pending.push(entry(3, request), entry(4, offer, another));
    assert.deepEqual(await link.waitForReadyOffer(performance.now() / 1000 + 5), offer);
    assert.deepEqual(sent, [[reply, ready]]);
    assert.equal(link.address, another);
  });

  // The partner sends without --ready, or with an aamio-files from before 0.6: it is told at once, and so is the owner
  // here. Until the review of 1 January 2027 both waited out their time without a word.
  test(`v${offer.v} an offer nobody asked for is declined at the address it named, and the wait goes on`, async (t) => {
    const { link, sent, saved, peers } = fixture();
    // What the program says is kept and let through: the test runner reports on this stream too.
    const said = [];
    const write = process.stdout.write;
    t.mock.method(process.stdout, "write", function (text, ...rest) { said.push(String(text)); return write.call(this, text, ...rest); });
    await link.startFresh(performance.now() / 1000 + 5);
    const unasked = Array.from({ length: 5 }, (_, n) => ({ ...offer, id: n.toString(16).padStart(32, "0") }));
    link.pending.push(...unasked.map((frame, n) => entry(3 + n, frame, another)));
    await assert.rejects(link.waitForReadyOffer(performance.now() / 1000 + 0.4), /Timed out/);
    assert.deepEqual(sent, unasked.slice(0, READY_DECLINES).map((frame) => [another, response("decline", frame)]));
    assert.equal(said.filter((line) => line.includes("Declined an offer from Ada that came without a ready request")).length, READY_DECLINES);
    assert.equal(link.address, null);
    assert.deepEqual(peers, { [occupied]: otherKey });
    assert.deepEqual(saved, []);
  });
}

test("a decline that cannot be sent does not end the receive", async (t) => {
  const { link, sent } = fixture();
  const errors = [];
  t.mock.method(process.stderr, "write", (text) => { errors.push(String(text)); return true; });
  const sendTo = link.runtime.sendTo;
  let failed = false;
  link.runtime.sendTo = async (...args) => {
    if (!failed) { failed = true; throw new Error("no route"); }
    return sendTo(...args);
  };
  await link.startFresh(performance.now() / 1000 + 5);
  link.pending.push(entry(3, tiny), entry(4, response("ready_request", tiny)), entry(5, tiny));
  assert.deepEqual(await link.waitForReadyOffer(performance.now() / 1000 + 5), tiny);
  assert.deepEqual(sent, [[reply, response("ready", tiny)]]);
  assert.ok(errors.some((line) => line.includes("was not told of it")), errors.join(""));
});

test(`one request is answered at most ${READY_ANSWERS} times, and one receive answers at most ${READY_TOTAL} times`, async (t) => {
  let ms = 0;
  t.mock.method(performance, "now", () => ms);
  const request = response("ready_request", tiny);
  for (const [frames, count] of [[Array(19).fill(request), READY_ANSWERS],
    [Array.from({ length: 40 }, (_, n) => ({ ...request, id: n.toString(16).padStart(32, "0") })), READY_TOTAL]]) {
    ms = 0;
    const { link, sent } = fixture();
    await link.startFresh(5);
    link.pending.push(...frames.map((frame, n) => entry(3 + n, frame)));
    link.readBatch = async (end) => { ms = end * 1000; return "empty"; };
    await assert.rejects(link.waitForReadyOffer(1), /Timed out/);
    assert.equal(sent.length, count);
  }
});

// The review of 1 January 2027: the reader of a renewed inbox had no floor, every ready frame there was passed over, and
// a receive whose inbox was renewed answered nobody for the rest of its wait.
test("an inbox renewed during the wait takes the handshake", async (t) => {
  t.mock.method(process.stderr, "write", () => true);
  const request = response("ready_request", tiny);
  const ready = response("ready", tiny);
  for (const sending of [false, true]) {
    const { link } = fixture();
    await link.startFresh(performance.now() / 1000 + 5);
    link.followsInbox = true;
    const renewed = { w: "n".repeat(20), label: "inbox", after: 0, instance: null };
    link.runtime.ensureInbox = async () => renewed;
    link.runtime.publishPresence = async () => {};
    const frames = sending ? [ready] : [request, tiny];
    link.readBatch = async () => {
      const reader = link.readers.at(-1);
      assert.equal(reader.channel, renewed);
      assert.equal(reader.floor, 0);
      link.pending.push(...frames.map((frame, n) => ({ ...entry(n + 1, frame), _reader: reader })));
      link.readBatch = async () => "empty";
      return "messages";
    };
    if (sending) {
      link.address = reply;
      assert.deepEqual(await link.wait(["ready"], 5, tiny, (frame, to) => to === link.address), ready);
    } else {
      assert.deepEqual(await link.waitForReadyOffer(performance.now() / 1000 + 5), tiny);
    }
    assert.equal(link.readers.length, 2);
  }
});

// A receiver that answered in the last second of its wait was gone when the offer came, and both ended without knowing
// (the review of 1 January 2027). Having answered, it waits ten seconds more, for the offer only.
test("an answer holds the receive for the offer, ten seconds and no longer", async (t) => {
  let ms = 0;
  t.mock.method(performance, "now", () => ms);
  const request = response("ready_request", tiny);
  const scripted = (link, steps) => {
    link.readBatch = async () => {
      const [at, items] = steps.shift();
      ms = at * 1000;
      link.pending.push(...items);
      return items.length ? "messages" : "empty";
    };
  };
  {
    const { link, sent } = fixture();
    await link.startFresh(5);
    scripted(link, [[1.5, [entry(3, request)]],                           // asked half a second before the wait of 2 s ends
      [4, []],                                                            // the wait asked for is over
      [6, [entry(4, { ...request, id: "2".repeat(32) })]],                // nobody new is answered now
      [8, [entry(5, tiny)]]]);                                            // the offer, 6.5 s after the answer
    assert.deepEqual(await link.waitForReadyOffer(2), tiny);
    assert.deepEqual(sent, [[reply, response("ready", tiny)]]);
  }
  ms = 0;
  {
    const { link, saved } = fixture();
    await link.startFresh(5);
    scripted(link, [[1.5, [entry(3, request)]], [11.4, []], [11.6, [entry(4, tiny)]]]);
    await assert.rejects(link.waitForReadyOffer(2), /Timed out/);
    assert.deepEqual(saved, []);
  }
  ms = 0;
  {
    // Without a request the wait is the one asked for.
    const { link, sent } = fixture();
    await link.startFresh(5);
    scripted(link, [[1, []], [2.5, [entry(3, request)]]]);
    await assert.rejects(link.waitForReadyOffer(2), /Timed out/);
    assert.deepEqual(sent, []);
  }
});

// A read begun with a millisecond left was cut by its own deadline and said as "no connection" to an owner whose service
// answered every time (the review of 1 January 2027).
test("a read is not begun when its wait is over, and the deadline of the wait is not a connection that failed", async (t) => {
  const { link } = fixture();
  delete link.ask;
  // The fixture's link takes every Error for the core's own. Here only the core's is.
  link.AamioError = class extends Error {};
  const errors = [];
  t.mock.method(process.stderr, "write", (text) => { errors.push(String(text)); return true; });
  let calls = 0;
  // A real request holds a socket until it ends. This one holds a timer, because the timer of the deadline does not keep
  // the process: without it Node 20 on Linux ended the run here, with this test and the four after it unfinished.
  link.runtime.client = { request: (method, path, { signal }) => new Promise((resolve, reject) => {
    calls++;
    const held = setInterval(() => {}, 1000);
    signal.addEventListener("abort", () => { clearInterval(held); reject(signal.reason); });
  }) };
  const reader = link.readers[0];
  assert.equal(await link.ask(reader, 0, 1, performance.now() / 1000 - 1), null);
  assert.equal(calls, 0);
  assert.equal(await link.ask(reader, 0, 1, performance.now() / 1000 + 0.03), null);
  assert.equal(calls, 1);
  assert.deepEqual(errors, []);
  // A connection that is refused is still said, once.
  link.runtime.client = { request: async () => { throw Object.assign(new TypeError("fetch failed"), { cause: new Error("ECONNREFUSED") }); } };
  assert.equal(await link.ask(reader, 0, 1, performance.now() / 1000 + 5), null);
  assert.equal(await link.ask(reader, 0, 1, performance.now() / 1000 + 5), null);
  assert.deepEqual(errors, ["No answer from aamio (no connection). Trying again.\n"]);
});

test("a missing, invalid or negative count cannot open a ready window", async () => {
  for (const count of [null, "0", -1, 1.5]) {
    const { link, sent } = fixture(count);
    await assert.rejects(link.requestReady(tiny, 1), /fresh ready window/);
    assert.deepEqual(sent, []);
  }
});

// A partner that starts a moment after the sender is asked again after one second, not five, and never later than every
// fifth second.
test("ready requests use one ID, come after 1, 3 and 5 seconds and then every fifth, within 30 seconds, with no offer on timeout", async (t) => {
  let ms = 0;
  t.mock.method(performance, "now", () => ms);
  for (const [seconds, asked] of [[180, [0, 1, 3, 5, 10, 15, 20, 25]], [9, [0, 1, 3, 5]], [2, [0, 1]]]) {
    const { link, sent } = fixture();
    const start = ms;
    const times = [];
    const sendTo = link.runtime.sendTo;
    link.runtime.sendTo = async (...args) => { times.push(Math.round(ms - start) / 1000); return sendTo(...args); };
    link.readBatch = async (end) => { ms = end * 1000; return "messages"; };
    await assert.rejects(link.requestReady(tiny, seconds), (error) => error instanceof NotReady && error instanceof Refused
      && error.message.includes(`within ${Math.min(seconds, 30)} s`) && error.message.includes("No file offer was sent"));
    assert.equal(Math.round(ms - start), Math.min(seconds, 30) * 1000);
    assert.deepEqual(times, asked);
    assert.deepEqual(sent, Array(asked.length).fill([reply, response("ready_request", tiny)]));
  }
});

test("a service that does not answer ends the send before anything is sent, as no ready signal", async () => {
  const { link, sent } = fixture();
  link.ask = async () => null;
  await assert.rejects(link.requestReady(tiny, 0.2), (error) => error instanceof NotReady
    && error.message === "Timed out waiting for aamio to answer. No file offer was sent and nothing was uploaded.");
  assert.deepEqual(sent, []);
});

test("a failed send or unknown partner is not a retryable offline lookup", async () => {
  for (const method of ["sendTo", "addressFor"]) {
    let calls = 0;
    const { link } = fixture();
    link.runtime[method] = async () => {
      calls++;
      throw Object.assign(new Error("refused"), { code: method === "sendTo" ? "partner_offline" : "unknown_partner" });
    };
    await assert.rejects(link.requestReady(tiny, 30), /refused/);
    assert.equal(calls, 1);
  }
});
