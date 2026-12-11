/**
 * The listener for pokes: one stream of the board for all the places, opened again where the last one got to, and a
 * wait where the board has no stream to hold.
 *
 * The board is a test double that answers what a test says and keeps what it was asked, so a test can say how many
 * streams were opened, from which cursor, how long the listener paused between them, and that nothing but the board
 * was asked. A stream is a list of lines, as the service writes them. The same cases as the listener's in
 * aamio-python's tests/test_pokes.py.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FILE, Lines, LINE_MOST, Pokes, Stop, pauseOf } from "../src/node-pokes.js";

const VECTORS = JSON.parse(readFileSync(new URL("./poke_vectors.json", import.meta.url), "utf8"));
const OWN = VECTORS.own;
const STRANGER = VECTORS.consider[0].post.key;
const NOW = VECTORS.consider[0].now;
const TEAM = { name: "team", address: "b2c3d4e5f6g7h2j3k4m5", key: "the key that reads team" };

/** An open answer that ends in an error and not at the end of the connection: silence, or a network that cut it. */
class Broken {
  constructor(lines, error) {
    this.lines = lines;
    this.error = error;
  }
}

class Home {
  constructor({ scopes = [], answers = [], files = new Map() } = {}) {
    this.keys = { public: OWN.key, hash: OWN.hash };
    this.scopes = scopes;
    this.partners = [];
    this.answers = [...answers];
    this.files = files;
    this.asked = [];
    this.notes = [];
    this.logged = [];
    this.opened = [];
    this.closed = false;
    this.stop = null;
  }

  now() {
    return NOW;
  }

  async loadJson(name, fallback) {
    return this.files.has(name) ? JSON.parse(this.files.get(name)) : fallback;
  }

  async saveJson(name, value) {
    this.files.set(name, JSON.stringify(value));
  }

  kept() {
    return JSON.parse(this.files.get(FILE));
  }

  partnerByKey() {
    return null;
  }

  note(where, state, what) {
    this.notes.push({ where, state, what });
  }

  log(line) {
    this.logged.push(line);
  }

  next() {
    if (!this.answers.length) {
      // The board has no more to say: the test is over, and the listener is asked to stop while it is on the network.
      if (this.stop) this.stop.set();
      return [0, { error: "no response" }, {}];
    }
    return this.answers.shift();
  }

  async boardWatchStream(request, silent) {
    this.asked.push(["stream", JSON.parse(JSON.stringify(request)), silent]);
    const [status, got, headers] = this.next();
    if (!Array.isArray(got) && !(got instanceof Broken)) return [status, got, headers];
    const lines = [...(Array.isArray(got) ? got : got.lines)];
    const open = { closed: false };
    this.opened.push(open);
    return [status, {
      readLine: async () => {
        if (lines.length) return lines.shift();
        if (got instanceof Broken) throw got.error;
        return null;
      },
      close: async () => {
        open.closed = true;
      },
    }, headers];
  }

  async boardWatch(request, wait) {
    this.asked.push(["watch", JSON.parse(JSON.stringify(request)), wait]);
    const [status, got] = this.next();
    return [status, got];
  }
}

const post = (id, changes = {}) => ({ id, seq: 1, kind: "need", key: STRANGER, tags: [OWN.tag], expire_at: NOW + 600, title: "Contact wanted", text: "Please write back", w: "w".repeat(20), ...changes });
const page = (places, next = 9) => ({ count: 0, next, more: false, places: places.map(([posts, scope]) => ({ posts, ...(scope ? { scope } : {}) })) });
const silence = () => Object.assign(new Error("nothing came"), { silent: true });

/** The lines of a stream: each event as [name, data, id], and a comment as a string. */
function sse(...events) {
  const lines = [];
  for (const event of events) {
    if (typeof event === "string") {
      lines.push(event, "");
      continue;
    }
    const [name, data, id] = event;
    lines.push(`event: ${name}`, `data: ${JSON.stringify(data)}`);
    if (id !== null) lines.push(`id: ${id}`);
    lines.push("");
  }
  return lines;
}

/** serve's listener, run until the board has no more answers. What was asked, and the pauses it took. */
async function listening(home, answers, onPoke = null) {
  const stop = new Stop();
  const waits = [];
  stop.wait = async (seconds) => {
    waits.push(seconds);
  };
  home.answers = [...answers];
  home.asked = [];
  home.stop = stop;
  await new Pokes(home).run(stop, onPoke);
  return { asked: home.asked, waits };
}

/** A stream that says ready and caught_up and then breaks off, with the retry field the service sends first. */
const saidThenBroke = (retry = null) => [...(retry === null ? [] : [`retry: ${retry}`, ""]), ...sse(["ready", { stream: 1, next: 0, keepalive: 20, max_seconds: 100 }, null], ["caught_up", { next: 0, live: [0] }, 0])];
const saidReadyThenBroke = (retry = 5000) => [`retry: ${retry}`, "", ...sse(["ready", { stream: 1, next: 0, keepalive: 20, max_seconds: 100 }, null])];

test("a stream keeps the pokes for this key and no other post", async () => {
  const home = new Home();
  const told = [];
  const stream = sse(["ready", { stream: 1, next: 0 }, null],
    ["post", { places: [0], post: post("p1", { seq: 3 }) }, 3],
    ["post", { places: [0], post: post("p2", { tags: [OWN.tag + ".x"], seq: 4 }) }, 4],
    ["post", { places: [0], post: post("p3", { kind: "offer", seq: 5 }) }, 5],
    ["post", { places: [0], post: post("p4", { key: OWN.key, seq: 6 }) }, 6],
    ["post", { places: [0], post: post("p5", { expire_at: NOW - 5, seq: 7 }) }, 7],
    ": ka",
    ["caught_up", { next: 8, live: [5] }, 8],
    ["bye", { reason: "lifetime", retry: 0, next: 8 }, null]);
  const { asked } = await listening(home, [[200, stream, {}]], (one) => told.push(one));
  assert.deepEqual(told.map((one) => one.id), ["p1"], "a sub-tag, an offer, our own post and an expired one are no pokes");
  assert.deepEqual(asked[0], ["stream", { places: [{ kind: "need", tags: [OWN.tag] }], after: 0 }, 45]);
  assert.equal(asked[1][1].after, 8, "after bye the next stream goes on from the cursor the last one gave");
  assert.deepEqual([home.kept().cursor, Object.keys(home.kept().pokes), home.kept().read_again], [8, ["p1"], false]);
  assert.ok(home.opened.every((open) => open.closed), "every answer that was opened is closed");
});

test("listening asks the board for a stream and nothing else", async () => {
  const home = new Home();
  const { asked } = await listening(home, [[200, sse(["post", { places: [0], post: post("p1") }, 3]), {}]]);
  assert.deepEqual([...new Set(asked.map((one) => one[0]))], ["stream"]);
  assert.deepEqual([...home.files.keys()], [FILE], "nothing but the pokes is written");
});

test("a poke in two places of one stream is kept once with both", async () => {
  const home = new Home({ scopes: [TEAM] });
  const told = [];
  await listening(home, [[200, sse(["post", { places: [0, 1], post: post("p1") }, 3]), {}]], (one) => told.push(one));
  assert.equal(told.length, 1);
  assert.deepEqual(told[0].places, ["open", "team"]);
});

test("a reset reads from 0 and keeps what comes", async () => {
  const home = new Home();
  const told = [];
  await listening(home, [[200, sse(["caught_up", { next: 90, live: [0] }, 90], ["reset", { next: 0, reset: { after: 90 } }, 0],
    ["post", { places: [0], post: post("p1", { seq: 2 }) }, 2], ["caught_up", { next: 3, live: [1] }, 3]), {}]], (one) => told.push(one));
  assert.deepEqual(told.map((one) => one.id), ["p1"]);
  assert.equal(home.kept().cursor, 3);
});

test("a stream ends the read from 0 only once it has caught up", async () => {
  const older = { id: "p1", key: STRANGER, expire_at: NOW + 600, places: ["open"], title: "t", text: "x", tags: [OWN.tag], came: NOW - 60 };
  const home = new Home({ files: new Map([[FILE, JSON.stringify({ listen: true, doors: [], places: "kept by an older version", cursor: 9, pokes: { p1: older }, told: ["p1"] })]]) });
  await listening(home, [[200, sse(["post", { places: [0], post: post("p1", { seq: 3 }) }, 3]), {}]]);
  assert.deepEqual([home.kept().pokes.p1.w, home.kept().read_again, home.kept().cursor], ["w".repeat(20), true, 3]);
  const { asked } = await listening(home, [[200, sse(["caught_up", { next: 5, live: [1] }, 5]), {}]]);
  assert.equal(asked[0][1].after, 3, "the next stream goes on from the cursor, not from 0 again");
  assert.deepEqual([home.kept().read_again, home.kept().cursor], [false, 5]);
});

test("a board without streams is read with a wait", async () => {
  const home = new Home();
  const told = [];
  const { asked } = await listening(home, [[200, page([[[post("p1")], null]]), {}], [200, page([[[], null]], 12), {}]], (one) => told.push(one));
  assert.deepEqual(told.map((one) => one.id), ["p1"]);
  assert.deepEqual([asked[0][0], asked[1][0], asked[1][2], asked[1][1].wait], ["stream", "watch", 25, 25], "after a JSON answer the board is waited on");
  assert.equal(asked[1][1].after, 9);
});

test("a stream that cannot be held gives way to the wait", async () => {
  const home = new Home();
  const { asked } = await listening(home, [[200, sse(["bye", { reason: "limit", retry: 0, next: 4 }, null]), {}], [200, page([[[], null]]), {}]]);
  const kinds = asked.map((one) => one[0]);
  assert.deepEqual(kinds.slice(0, 2), ["stream", "watch"]);
  assert.ok(!kinds.slice(1).includes("stream"), "and no stream is tried again");
  assert.equal(asked[1][1].after, 4);
});

test("a board that will not answer a stream as one is waited on", async () => {
  const home = new Home();
  const { asked, waits } = await listening(home, [[406, { error: "not acceptable" }, {}], [200, page([[[], null]]), {}]]);
  assert.deepEqual(asked.map((one) => one[0]).slice(0, 2), ["stream", "watch"]);
  assert.deepEqual(waits.slice(0, 1), [5], "the first pause is the one after an answer at once with nothing");
});

test("a refusal waits as long as it says", async () => {
  const { waits } = await listening(new Home(), [[429, { error: "too many" }, { "retry-after": "25" }], [503, { error: "busy" }, {}], [429, { error: "too many" }, { "retry-after": "soon" }], [503, { error: "busy" }, { "retry-after": "7" }]]);
  assert.deepEqual(waits.slice(0, 4), [25, 5, 25, 7]);
});

test("a board without watch is not listened to, and says so", async () => {
  const home = new Home();
  const { asked } = await listening(home, [[404, { error: "no route" }, {}], [200, page([[[], null]]), {}]]);
  assert.equal(asked.length, 1);
  assert.deepEqual(home.notes, [{ where: "pokes", state: "stopped", what: "the board has no watch, which came with the service 0.7.58, so pokes are not listened for. aamio poke list reads them when asked" }]);
});

test("a stream that breaks off at once backs off", async () => {
  const { waits } = await listening(new Home(), [[200, [], {}], [200, [], {}], [0, { error: "no response" }, {}]]);
  assert.deepEqual(waits.slice(0, 3), [2, 5, 15]);
});

test("a stream that breaks off after it said something waits as it asked", async () => {
  const { asked, waits } = await listening(new Home(), Array.from({ length: 4 }, () => [200, saidThenBroke(5000), {}]));
  assert.deepEqual(asked.map((one) => one[0]).slice(0, 4), ["stream", "stream", "stream", "stream"]);
  assert.deepEqual(waits.slice(0, 4), [5, 5, 5, 5]);
});

test("the pause after a break is five seconds unsaid, and never under a second or over a minute", async () => {
  const { waits } = await listening(new Home(), [[200, saidThenBroke(), {}], [200, saidThenBroke(0), {}], [200, saidThenBroke(3600000), {}]]);
  assert.deepEqual(waits.slice(0, 3), [5, 1, 60]);
  assert.deepEqual([pauseOf(5000), pauseOf(0), pauseOf(0, 1), pauseOf(3600000), pauseOf(1500)], [5, 0, 1, 60, 1.5]);
});

test("a stream gone silent or cut by the network after it said something waits too", async () => {
  const { asked, waits } = await listening(new Home(), [[200, new Broken(saidThenBroke(2000), silence()), {}], [200, new Broken(saidThenBroke(3000), new Error("reset by peer")), {}]]);
  assert.deepEqual(asked.map((one) => one[0]).slice(0, 2), ["stream", "stream"]);
  assert.deepEqual(waits.slice(0, 2), [2, 3]);
});

test("a listener asked to stop while it waits after a break opens nothing more", async () => {
  const home = new Home({ answers: Array.from({ length: 3 }, () => [200, saidThenBroke(5000), {}]) });
  const stop = new Stop();
  const paused = [];
  stop.wait = async (seconds) => {
    paused.push(seconds);
    stop.set();
  };
  const pokes = new Pokes(home);
  await pokes.run(stop);
  assert.deepEqual([home.asked.length, paused, home.notes, home.logged, pokes.running], [1, [5], [], [], false]);
});

test("a stream that says ready and breaks off before it hands over backs off, and says so", async () => {
  const home = new Home();
  const { waits } = await listening(home, [[200, new Broken(saidReadyThenBroke(), silence()), {}], [200, new Broken(saidReadyThenBroke(), silence()), {}], [200, saidReadyThenBroke(), {}]]);
  assert.deepEqual(waits.slice(0, 3), [5, 5, 15], "the pause it asked for at least, and longer as it goes on");
  assert.deepEqual(home.notes.map((note) => note.what), ["listening for pokes keeps failing and tries again: the stream broke off before it handed over what lay there"]);
});

test("a stream that hands over posts and breaks off before caught_up keeps them and backs off", async () => {
  const home = new Home();
  const told = [];
  const { asked, waits } = await listening(home, [[200, ["retry: 5000", "", ...sse(["post", { places: [0], post: post("p1", { seq: 3 }) }, 3])], {}], [200, saidThenBroke(5000), {}]], (one) => told.push(one));
  assert.deepEqual(told.map((one) => one.id), ["p1"]);
  assert.equal(asked[1][1].after, 3, "what came is kept, and the next goes on from it");
  assert.deepEqual(waits.slice(0, 2), [5, 5]);
});

test("a bye that asks for a long pause waits a minute at most", async () => {
  const { waits } = await listening(new Home(), [[200, sse(["bye", { reason: "restart", retry: 3600000, next: 4 }, null]), {}]]);
  assert.equal(waits[0], 60);
});

test("a board that cannot hold a wait is not asked in a ring", async () => {
  const { waits } = await listening(new Home(), [[200, sse(["bye", { reason: "limit", retry: 0, next: 4 }, null]), {}], [200, page([[[], null]]), {}], [200, page([[[], null]]), {}]]);
  assert.deepEqual(waits.slice(0, 2), [5, 5], "an answer at once with nothing is asked again after a pause");
});

test("a page that says more is waiting is asked for again at once", async () => {
  const { asked, waits } = await listening(new Home(), [[200, sse(["bye", { reason: "limit", retry: 0, next: 4 }, null]), {}], [200, { ...page([[[], null]], 5), more: true }, {}], [200, page([[[], null]], 6), {}]]);
  assert.deepEqual(asked.map((one) => one[1].after).slice(0, 3), [0, 4, 5]);
  assert.deepEqual(waits, [5], "the only pause is after the page with nothing more");
});

test("a reset puts the cursor back at once, also when the stream breaks off after it", async () => {
  const home = new Home();
  await listening(home, [[200, sse(["caught_up", { next: 90, live: [0] }, 90], ["reset", { next: 0, reset: { after: 90 } }, 0]), {}]]);
  assert.equal(home.kept().cursor, 0);
  await listening(home, [[200, sse(["caught_up", { next: 90, live: [0] }, 90], ["reset", { next: 0, reset: { after: 90 } }, 0], ["post", { places: [0], post: post("p1", { seq: 2 }) }, 2]), {}]]);
  assert.equal(home.kept().cursor, 2, "what comes after a reset is numbered from 0 again");
});

test("a board that keeps failing says so once, and is asked more and more seldom up to a minute", async () => {
  const home = new Home();
  const { waits } = await listening(home, Array.from({ length: 7 }, () => [0, { error: "no response" }, {}]));
  assert.deepEqual(waits, [2, 5, 15, 30, 60, 60, 60]);
  assert.equal(home.notes.length, 1);
  assert.deepEqual(home.logged, ["pokes: listening for pokes keeps failing and tries again: the board did not answer"]);
});

test("a stream that says bye as it opens is not opened again at once", async () => {
  const { waits } = await listening(new Home(), [[200, sse(["bye", { reason: "restart", retry: 0, next: 4 }, null]), {}]]);
  assert.equal(waits[0], 2);
});

test("a listener asked to stop on the network says nothing more", async () => {
  const home = new Home();
  const stop = new Stop();
  const waits = [];
  stop.wait = async (seconds) => {
    waits.push(seconds);
  };
  home.boardWatchStream = async () => {
    // The process is ending while this call is out, as at the end of serve.
    stop.set();
    return [0, { error: "no response" }, {}];
  };
  await new Pokes(home).run(stop);
  assert.deepEqual([home.notes, home.logged, waits], [[], [], []], "and it does not count as a failure to wait after");
});

test("the listener says when it works again after saying it keeps failing", async () => {
  const home = new Home();
  const failed = [0, { error: "no response" }, {}];
  const working = () => [200, sse(["ready", { stream: 1, next: 0, keepalive: 20, max_seconds: 100 }, null], ["caught_up", { next: 0 }, null], ["bye", { reason: "lifetime", retry: 0, next: 0 }, null]), {}];
  const { waits } = await listening(home, [failed, failed, failed, working(), failed, working()]);
  assert.deepEqual(home.logged, ["pokes: listening for pokes keeps failing and tries again: the board did not answer", "pokes: listening for pokes works again"], "said once each, and one failure after that is not trouble");
  assert.deepEqual(waits, [2, 5, 15, 2, 2, 2], "and the pauses start from the shortest again once it has worked");
});

test("a board that fails in a way no answer says is tried again, and what it failed with is said", async () => {
  const home = new Home();
  let calls = 0;
  const stop = new Stop();
  const waits = [];
  stop.wait = async (seconds) => {
    waits.push(seconds);
  };
  home.boardWatchStream = async () => {
    calls++;
    if (calls > 3) stop.set();
    throw new TypeError("fetch failed");
  };
  await new Pokes(home).run(stop);
  assert.deepEqual(waits, [2, 5, 15]);
  assert.deepEqual(home.notes.map((note) => note.what), ["listening for pokes keeps failing and tries again: TypeError: fetch failed"]);
});

test("serve's listener starts unless listening was turned off, and the home says while one runs", async () => {
  const home = new Home();
  const pokes = new Pokes(home);
  await pokes.setListen(false);
  // Already set, so a listener started by mistake ends at once and the test fails on what start gave, not on a wait.
  const off = new Stop();
  off.set();
  assert.equal(await pokes.start(off), null);
  assert.equal(home.asked.length, 0, "the board is not asked");
  await pokes.setListen(true);
  const stop = new Stop();
  let seen = null;
  home.boardWatchStream = async () => {
    seen = pokes.running;
    stop.set();
    return [0, { error: "no response" }, {}];
  };
  const started = await pokes.start(stop);
  await started.stopped;
  assert.deepEqual([seen, pokes.running], [true, false]);
});

test("a wait on what ends a listener ends when it is set, and at once from then on", async () => {
  const stop = new Stop();
  const began = performance.now();
  const waited = stop.wait(30);
  setTimeout(() => stop.set(), 20);
  await waited;
  await stop.wait(30);
  assert.ok(performance.now() - began < 5000 && stop.stopped && stop.waiting.size === 0);
  const short = new Stop();
  await short.wait(0.01);
  assert.deepEqual([short.stopped, short.waiting.size], [false, 0], "a wait that ran out leaves nothing behind");
});

const pieces = (...parts) => {
  const queue = parts.map((part) => (typeof part === "string" ? Buffer.from(part, "utf8") : part));
  const reader = { cancelled: false, read: async () => (queue.length ? { done: false, value: queue.shift() } : { done: true, value: undefined }), cancel: async () => { reader.cancelled = true; } };
  return reader;
};
const all = async (lines) => {
  const read = [];
  for (let line = await lines.readLine(); line !== null; line = await lines.readLine()) read.push(line);
  return read;
};

test("lines come out of the pieces of an answer whole, whatever way it was cut", async () => {
  assert.deepEqual(await all(new Lines(pieces("event: post\nda", "ta: {\"a\":1}\r\n", "\n", ": ka\n\nlast"))), ["event: post", "data: {\"a\":1}", "", ": ka", "", "last"]);
  assert.deepEqual(await all(new Lines(pieces())), []);
  assert.deepEqual(await all(new Lines(pieces("\n\n"))), ["", ""]);
  const wave = Buffer.from("data: " + String.fromCodePoint(0x1f44b) + "\n", "utf8");
  assert.deepEqual(await all(new Lines(pieces(wave.subarray(0, 8), wave.subarray(8)))), ["data: " + String.fromCodePoint(0x1f44b)], "a character cut in two by the pieces is one character");
  assert.deepEqual(await all(new Lines(pieces(Buffer.from([0x64, 0x61, 0x74, 0x61, 0x3a, 0xff, 0x0a])))), ["data:" + String.fromCodePoint(0xfffd)], "a byte that is no UTF-8 is read as the replacement character");
});

test("a stream that says nothing for too long is given up, and one line is never longer than an event can be", async () => {
  const never = { read: () => new Promise(() => {}), cancel: async () => {} };
  await assert.rejects(() => new Lines(never, 0.02).readLine(), (error) => error.silent === true);
  const endless = { read: async () => ({ done: false, value: Buffer.alloc(65536, 0x61) }), cancel: async () => {} };
  await assert.rejects(() => new Lines(endless).readLine(), (error) => error.silent !== true && error.message.includes(String(LINE_MOST)));
  const reader = pieces("a\n");
  const lines = new Lines(reader);
  await lines.close();
  assert.equal(reader.cancelled, true, "closing lets go of the answer");
});
