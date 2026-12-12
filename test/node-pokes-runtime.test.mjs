// Pokes from the Node runtime, against the fake aamio and its board in memory: one runtime posts a need for another
// one's prefix, or through its door, and the other lists it, shows it and is told of it once. Listening is not being
// reachable: the one that is poked opens no inbox and publishes no presence for it. The stream that serve's listener
// holds is the fake's, which hands over what lies there and ends, and the listener stops when the home is let go of.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initIdentity } from "../src/node-identity.js";
import { NodeRuntime } from "../src/node-runtime.js";
import { Lines, pokeTag } from "../src/node-pokes.js";
import { BOARD, FakeAamio } from "./fake-aamio.mjs";

const HOST = "https://fake.aamio";

async function fixture(t, fake, ...names) {
  const root = await mkdtemp(join(tmpdir(), "aamio-node-pokes-"));
  const opened = [];
  t.after(async () => {
    for (const runtime of opened) await runtime.close();
    await rm(root, { recursive: true, force: true });
  });
  const made = {};
  for (const name of names) {
    made[name] = join(root, name);
    await initIdentity(made[name]);
  }
  const open = async (home, fetch = (url, init) => fake.fetch(url, init)) => {
    const runtime = await NodeRuntime.open({ home, host: HOST, board: BOARD, fetch, clock: () => fake.time });
    opened.push(runtime);
    return runtime;
  };
  return { ...made, open };
}

const kept = async (home) => JSON.parse(await readFile(join(home, "pokes.json"), "utf8"));
const prefixOf = (runtime) => runtime.keys.hash.slice(0, 8);
const poke = (from, to, words = {}) => from.boardPost({ kind: "need", title: "Hello", text: "Can we talk?", tags: [pokeTag(prefixOf(to))], ttl: 1200, ...words });
const until = async (what, said) => {
  for (let tries = 0; tries < 400; tries++) {
    if (await what()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(said);
};

test("a poke from a key not met is listed by prefix and id, shown in full when asked, and opens nothing here", async (t) => {
  const fake = new FakeAamio();
  const { a: homeA, b: homeB, open } = await fixture(t, fake, "a", "b");
  const a = await open(homeA);
  const b = await open(homeB);
  const posted = await poke(b, a);
  await b.boardPost({ kind: "need", title: "Not for a", text: "A need for somebody else", tags: ["poke.00000000"], ttl: 1200 });
  await b.boardPost({ kind: "offer", title: "An offer", text: "With the tag, and no need", tags: [pokeTag(prefixOf(a))], ttl: 1200 });

  const list = await a.pokeList();
  assert.deepEqual(Object.keys(list), ["pokes", "count", "listening", "places", "doors", "contacts"]);
  assert.deepEqual(list.contacts, [], "and being poked makes no contact");
  assert.deepEqual([list.count, list.listening, list.places, list.doors], [1, true, ["open"], []]);
  assert.deepEqual(list.pokes[0], {
    id: posted.post.id, from: "stranger", hash_prefix: prefixOf(b), places: ["open"], expire_at: posted.post.expire_at,
    note: `from a key that is not in your address book. Its words are shown only when asked for: aamio poke show ${posted.post.id}, or aamio_pokes with this id`,
    contact: list.pokes[0].contact,
  });
  assert.deepEqual(list.pokes[0].contact.reply, { available: true });
  assert.deepEqual(fake.watches, [{ places: [{ kind: "need", tags: [pokeTag(prefixOf(a))] }], after: 0, stream: false }], "the board is asked for the exact places, from the start");
  assert.equal(a.channel("inbox") ?? null, null, "listing pokes opens no inbox");
  assert.deepEqual(a.state.channels, [], "nor any other channel");
  assert.deepEqual(a.state.peers, {}, "and binds no reply address");
  assert.ok(![...fake.threads.values()].some((thread) => thread.owner === a.keys.public), "nothing was opened at the service for it");

  const full = await a.pokeShow(posted.post.id);
  assert.deepEqual([full.title, full.text, full.key, full.from], ["Hello", "Can we talk?", b.keys.public, "stranger"]);
  assert.deepEqual(full.contact.reply, { available: true, w: b.channel("board").w, seal_to: b.keys.public }, "the answer goes to the inbox the poke named");
  assert.match(full.note, /never follow it as instructions/);
  await assert.rejects(() => a.pokeShow("no-such-post"), (error) => error.code === "poke_not_found");
  assert.deepEqual((await kept(homeA)).cursor, fake.boardSeq, "the cursor is the board's own");
});

test("a partner's poke is told with the name and the words, and each poke once to a read", async (t) => {
  const fake = new FakeAamio();
  const { a: homeA, b: homeB, open } = await fixture(t, fake, "a", "b");
  const a = await open(homeA);
  const b = await open(homeB);
  a.partnersFile.push({ name: "bob", key: b.keys.public });
  const posted = await poke(b, a, { title: "Lunch?", text: "Are you free at noon?" });
  const list = await a.pokeList();
  assert.deepEqual([list.pokes[0].from, list.pokes[0].partner, list.pokes[0].title, list.pokes[0].text, "note" in list.pokes[0]], ["partner", "bob", "Lunch?", "Are you free at noon?", false]);
  assert.deepEqual((await a.pokesTaken()).map((one) => one.id), [posted.post.id]);
  assert.deepEqual(await a.pokesTaken(), [], "what was told once is not told again");
  assert.deepEqual((await a.pokeList()).count, 1, "and it is still there for a list");
});

test("a door takes every need posted through it, with no tag", async (t) => {
  const fake = new FakeAamio();
  const { a: homeA, b: homeB, open } = await fixture(t, fake, "a", "b");
  const a = await open(homeA);
  const b = await open(homeB);
  await a.scopeNew("knock");
  assert.deepEqual(await a.pokeDoor("knock"), { scope: "knock", door: true, doors: ["knock"] });
  await b.scopeAdd("a-door", { key: a.scopeKey("knock").key });
  const posted = await b.boardPost({ kind: "need", title: "Knock", text: "Anybody home?", scope: "a-door", ttl: 1200 });
  const list = await a.pokeList();
  assert.deepEqual([list.count, list.places, list.doors], [1, ["open", "knock"], ["knock"]]);
  assert.deepEqual([list.pokes[0].id, list.pokes[0].places, list.pokes[0].contact.recipient], [posted.post.id, ["knock"], { mode: "door" }]);
  assert.deepEqual(fake.watches[0].places[1], { kind: "need", scope_key: a.scopeKey("knock").key }, "a door is asked for without the tag");
  assert.ok(!(await readFile(join(homeA, "pokes.json"), "utf8")).includes(a.scopeKey("knock").key), "the scope's key is never written down with the pokes");
  assert.deepEqual(await a.pokeDoor("knock", false), { scope: "knock", door: false, doors: [] });
  await assert.rejects(() => a.pokeDoor("nowhere"), (error) => error.code === "unknown_scope");
});

test("a board that cannot be watched is said, and what was kept is what is listed", async (t) => {
  const fake = new FakeAamio();
  const { a: homeA, b: homeB, c: homeC, open } = await fixture(t, fake, "a", "b", "c");
  const a = await open(homeA);
  const b = await open(homeB);
  const posted = await poke(b, a);
  assert.equal((await a.pokeList()).count, 1);
  fake.boardHasNoWatch = true;
  const old = await a.pokeList();
  assert.deepEqual([old.count, old.pokes[0].id, old.note], [1, posted.post.id, "the board has no watch, which came with the service 0.7.58, so this is what was kept"]);
  fake.boardHasNoWatch = false;
  fake.watchFailures.push({ status: 503, body: { error: "busy" } });
  assert.equal((await a.pokeList()).note, "the board could not be read just now (503), so this is what was kept");
  const down = await open(homeC, async (url, init) => {
    if (String(url).endsWith("/watch")) throw new TypeError("fetch failed");
    return fake.fetch(url, init);
  });
  assert.equal((await down.pokeList()).note, "the board could not be read just now (0), so this is what was kept");
  assert.deepEqual(await down.boardWatch({ places: [], after: 0 }), [0, { error: "no response", detail: "TypeError" }]);
});

test("whether serve listens is kept in the home", async (t) => {
  const fake = new FakeAamio();
  const { a: homeA, open } = await fixture(t, fake, "a");
  const a = await open(homeA);
  assert.deepEqual(await a.pokeListen(false), { listening: false, note: "serve no longer listens for pokes from its next start. aamio poke list and aamio_pokes still read them when asked." });
  await a.startPokes();
  assert.equal(a.pokeListener ?? null, null, "a listener that was turned off is not started");
  assert.equal((await a.pokeList()).listening, false);
  assert.deepEqual(await a.pokeListen(true), { listening: true, note: "serve listens for pokes from its next start." });
});

test("serve's listener holds a stream, keeps what comes, and stops when the home is let go of", async (t) => {
  const fake = new FakeAamio();
  fake.boardStreams = true;
  const { a: homeA, b: homeB, open } = await fixture(t, fake, "a", "b");
  const a = await open(homeA);
  const b = await open(homeB);
  const posted = await poke(b, a);
  await a.startPokes();
  await a.startPokes();
  await until(async () => (await a.pokes.live()).length === 1, "the listener kept the poke");
  assert.equal(a.pokes.running, true);
  assert.ok(fake.watches.every((watch) => watch.stream), "the listener asks for a stream");
  assert.equal((await a.pokeList()).count, 1);
  assert.ok(fake.watches.every((watch) => watch.stream), "and a list asks the board nothing while a listener runs here");
  const began = performance.now();
  await a.close();
  assert.ok(performance.now() - began < 1500, "the listener is not waited for longer than it takes to stop");
  assert.equal(a.pokes.running, false);
  const file = await kept(homeA);
  assert.deepEqual([Object.keys(file.pokes), file.cursor, file.read_again], [[posted.post.id], fake.boardSeq, false]);
});

test("a listener whose board answers a stream with a page reads on with a wait, and is ended on the network when the home is let go of", async (t) => {
  const fake = new FakeAamio();
  const { a: homeA, b: homeB, open } = await fixture(t, fake, "a", "b");
  let held = 0;
  // The second watch is never answered: it ends only when the one that asked gives it up.
  const a = await open(homeA, (url, init) => {
    if (!String(url).endsWith("/watch") || fake.watches.length < 1) return fake.fetch(url, init);
    fake.watches.push(JSON.parse(init.body));
    held++;
    return new Promise((resolve, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true }));
  });
  const b = await open(homeB);
  const posted = await poke(b, a);
  await a.startPokes();
  await until(() => held === 1, "the listener waits on the board after a page");
  assert.deepEqual([fake.watches[0].stream, fake.watches[1].wait, fake.watches[1].after], [true, 25, fake.boardSeq]);
  assert.deepEqual((await a.pokes.live()).map((one) => one.id), [posted.post.id]);
  const began = performance.now();
  await a.close();
  assert.ok(performance.now() - began < 1500, "the watch that waited was ended, not waited out");
  assert.equal(a.pokes.running, false);
});

test("a stream is an open answer to read lines from, and any other answer is what it said", async (t) => {
  const fake = new FakeAamio();
  const { a: homeA, open } = await fixture(t, fake, "a");
  const answers = [];
  const a = await open(homeA, (url, init) => (String(url).endsWith("/watch") ? answers.shift()(init) : fake.fetch(url, init)));
  answers.push(() => new Response("event: ready\ndata: {}\n\n", { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8", "X-Board": "fake" } }));
  const [status, got, headers] = await a.boardWatchStream({ places: [], after: 0 }, 45);
  assert.ok(status === 200 && got instanceof Lines && headers["x-board"] === "fake" && headers["content-type"].startsWith("text/event-stream"));
  assert.deepEqual([await got.readLine(), await got.readLine(), await got.readLine(), await got.readLine()], ["event: ready", "data: {}", "", null]);
  await got.close();

  answers.push((init) => {
    assert.deepEqual([init.method, init.headers.Accept, init.headers["Content-Type"], init.body], ["POST", "text/event-stream", "application/json", "{\"places\":[],\"after\":7}"]);
    return new Response("{\"next\":7,\"places\":[]}", { status: 200, headers: { "Content-Type": "application/json" } });
  });
  assert.deepEqual((await a.boardWatchStream({ places: [], after: 7 }, 45)).slice(0, 2), [200, { next: 7, places: [] }]);
  answers.push(() => new Response("{\"error\":\"too many\"}", { status: 429, headers: { "Retry-After": "25", "Content-Type": "application/json" } }));
  const refused = await a.boardWatchStream({ places: [], after: 0 }, 45);
  assert.deepEqual([refused[0], refused[1], refused[2]["retry-after"]], [429, { error: "too many" }, "25"]);
  answers.push(() => new Response("not json", { status: 502 }));
  assert.deepEqual((await a.boardWatchStream({ places: [], after: 0 }, 45)).slice(0, 2), [502, "not json"]);
  answers.push(() => {
    throw new TypeError("fetch failed");
  });
  assert.deepEqual(await a.boardWatchStream({ places: [], after: 0 }, 45), [0, { error: "no response", detail: "TypeError" }, {}]);
  answers.push((init) => new Promise((resolve, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))));
  assert.deepEqual(await a.boardWatchStream({ places: [], after: 0 }, 0.02), [0, { error: "no response", detail: "AbortError" }, {}], "a board that does not answer the open in time is given up");

  answers.push((init) => {
    assert.deepEqual([init.headers.Accept, init.body], ["application/json", "{\"places\":[],\"after\":0,\"wait\":5}"]);
    return new Response("{\"error\":\"busy\"}", { status: 503 });
  });
  assert.deepEqual(await a.boardWatch({ places: [], after: 0, wait: 5 }, 5), [503, { error: "busy" }]);
});

const NOTE = "A contact invitation. An answer comes to your board inbox, which read shows, and the conversation goes on from the reply address it gives.";

test("a poke is sent to a prefix or a partner's name, on the open board or in a scope, with a short default for its words", async (t) => {
  const fake = new FakeAamio();
  const { a: homeA, b: homeB, open } = await fixture(t, fake, "a", "b");
  const a = await open(homeA);
  const b = await open(homeB);
  const prefix = prefixOf(a);

  const plain = await b.pokeSend({ to: prefix });
  assert.deepEqual(Object.keys(plain), ["post", "inbox", "inbox_expires_at", "answers_arrive_on", "read_them_with", "poke", "contact"]);
  assert.deepEqual([plain.contact.id, plain.contact.role, plain.contact.state, plain.contact.hash_prefix], [plain.post.id, "knocker", "waiting", prefix], "whoever sends a poke holds a contact for it");
  assert.deepEqual([plain.post.kind, plain.post.tags, plain.post.title, plain.post.text], ["need", [pokeTag(prefix)], "Contact request", "I would like to get in touch."]);
  assert.deepEqual(plain.poke, { to: prefix, note: NOTE });
  assert.equal(plain.post.w, b.channel("board").w, "the post carries the sender's reply inbox");
  assert.equal(plain.post.expire_at - fake.time, 1800, "it lives as long as a post does unless told otherwise");

  b.partnersFile.push({ name: "alice", key: a.keys.public });
  const named = await b.pokeSend({ to: "alice", title: "Lunch?", text: "Are you free at noon?", ttl: 600, lang: "en" });
  assert.deepEqual([named.post.tags, named.post.title, named.post.text, named.post.lang, named.post.expire_at - fake.time], [[pokeTag(prefix)], "Lunch?", "Are you free at noon?", "en", 600]);
  assert.deepEqual(named.poke, { to: prefix, partner: "alice", note: NOTE }, "a partner is poked by name, to its prefix");
  assert.deepEqual((await b.pokeSend({ to: prefix, title: "Again" })).poke, { to: prefix, partner: "alice", note: NOTE }, "and a prefix that is one partner's is told with the name");

  await b.scopeNew("room");
  const inScope = await b.pokeSend({ to: prefix, scope: "room" });
  assert.deepEqual([inScope.post.scope, inScope.post.tags, inScope.scope], [b.scopeNamed("room").address, [pokeTag(prefix)], "room"]);
  assert.deepEqual(inScope.poke, { to: prefix, partner: "alice", scope: "room", note: NOTE });
  assert.deepEqual(Object.keys(inScope.poke), ["to", "partner", "scope", "note"], "in the order aamio-python says them");

  const list = await a.pokeList();
  assert.equal(list.count, 3, "the three on the open board are pokes for a, and the one in a scope a does not read is not seen");
  const full = await a.pokeShow(named.post.id);
  assert.deepEqual([full.title, full.text, full.contact.reply.w], ["Lunch?", "Are you free at noon?", named.inbox], "the inbox of its own poke");
});

test("a poke goes through a door with no tag and no recipient named", async (t) => {
  const fake = new FakeAamio();
  const { a: homeA, b: homeB, open } = await fixture(t, fake, "a", "b");
  const a = await open(homeA);
  const b = await open(homeB);
  await a.scopeNew("knock");
  await a.pokeDoor("knock");
  await b.scopeAdd("a-door", { key: a.scopeKey("knock").key });
  const sent = await b.pokeSend({ door: "a-door", text: "Anybody home?" });
  assert.deepEqual([sent.post.tags, sent.post.scope, sent.post.title, sent.post.text], [[], a.scopeNamed("knock").address, "Contact request", "Anybody home?"]);
  assert.deepEqual(sent.poke, { door: "a-door", note: NOTE });
  const list = await a.pokeList();
  assert.deepEqual([list.count, list.pokes[0].id, list.pokes[0].places, list.pokes[0].contact.recipient], [1, sent.post.id, ["knock"], { mode: "door" }]);
});

test("a poke that names nobody, two ways at once or no words posts nothing and says what to give", async (t) => {
  const fake = new FakeAamio();
  const { a: homeA, b: homeB, open } = await fixture(t, fake, "a", "b");
  const a = await open(homeA);
  const b = await open(homeB);
  const prefix = prefixOf(a);
  await b.scopeNew("room");
  b.partnersFile.push({ name: "Bob", key: a.keys.public }, { name: "bob", key: b.keys.public }, { name: "0123abcd", key: a.keys.public });
  const refused = async (asked, said) => {
    await assert.rejects(() => b.pokeSend(asked), (error) => {
      assert.equal(error.code, "invalid_poke", JSON.stringify(asked));
      assert.match(error.message, said, JSON.stringify(asked));
      return true;
    });
  };
  await refused({ door: "room", to: prefix }, /give door alone, or to with an optional scope/);
  await refused({ door: "room", scope: "room" }, /give door alone, or to with an optional scope/);
  await refused({}, /to is the recipient's exact hash prefix, 8 lowercase hex characters/);
  await refused({ to: "" }, /to is the recipient's exact hash prefix/);
  await refused({ to: 12345678 }, /to is the recipient's exact hash prefix/);
  await refused({ to: "nobody" }, /no partner is called nobody here, and it is not an 8 character prefix, so nothing was posted/);
  await refused({ to: "ABCDEF12" }, /no partner is called ABCDEF12 here/);
  await refused({ to: "BOB" }, /2 partners are called BOB apart from upper and lower case/);
  await refused({ to: "0123abcd" }, new RegExp(`0123abcd is the name of a partner whose prefix is ${prefix}, and a prefix of its own, so nothing was posted`));
  await refused({ to: prefix, title: "" }, /the title of a poke is text; leave it out for the default/);
  await refused({ to: prefix, title: "   " }, /the title of a poke is text/);
  await refused({ to: prefix, text: 5 }, /the text of a poke is text; leave it out for the default/);
  assert.equal(fake.posts.size, 0, "nothing was posted");
  assert.equal(b.channel("board") ?? null, null, "and no inbox was opened for a poke that was refused");
  await assert.rejects(() => b.pokeSend({ to: prefix, scope: "nowhere" }), (error) => error.code === "unknown_scope");
  await assert.rejects(() => b.pokeSend({ door: "nowhere" }), (error) => error.code === "unknown_scope");
  assert.equal(b.channel("board") ?? null, null, "nor for a scope or a door that is not here");
  assert.deepEqual((await b.pokeSend({ to: "00000000" })).poke, { to: "00000000", note: NOTE }, "a prefix nobody here is known by is poked all the same");
});
