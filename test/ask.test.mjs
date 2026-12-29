// aamio ask: one question to an open model partner, asked as a key made for it, with nothing but aamio. Against the
// fake aamio in memory, with a partner written here that speaks the partner protocol as an aamio-ollama worker does:
// it greets the poke with its door, takes the sealed question there and answers under its id. The same against the real
// worker, with aamio-python and aamio-php asking too, is in code/php/tools/check-ask-across-clients.py.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Aamio, Keys, hashPrefix } from "../src/aamio.js";
import { ALIAS, AskFailed, answers, ask, greets, linkOf, partnerKey, specOf } from "../src/node-ask.js";
import { BOARD, FakeAamio } from "./fake-aamio.mjs";

const HOST = "https://fake.aamio";
const bin = fileURLToPath(new URL("../bin/aamio.js", import.meta.url));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** A partner as an aamio-ollama worker in open mode: greets one poke, answers one question, with re as given. */
function partner(fake, { answer = "33", re = null, greetPost = null } = {}) {
  const fetch = (url, init) => fake.fetch(url, init);
  const keys = Keys.generate();
  const client = new Aamio({ base: HOST, board: BOARD, keys, fetch });
  const tag = "poke." + hashPrefix(keys.public);
  const run = (async () => {
    const door = await client.open({ ttl: 900, allow: ["*"] });
    let post;
    for (let i = 0; i < 400 && !post; i++) {
      post = ((await client.board.find({ tags: [tag] })).posts || [])[0];
      if (!post) await sleep(10);
    }
    await client.send(post.w, { text: "Ask me at my door.", post: greetPost ?? post.id, reply_to: door.w, data: { ollama: { v: 1, kind: "hello" } } },
      { sign: true, encryptTo: post.key });
    let asked;
    for (let i = 0; i < 400 && !asked; i++) {
      asked = ((await client.read(door, {})).messages || []).find((one) => one.encrypted && typeof one.plain === "string");
      if (!asked) await sleep(10);
    }
    if (!asked) return null;
    const question = JSON.parse(asked.plain);
    await client.send(question.reply_to, { text: answer, re: re ?? asked.sha256, data: { ollama: { v: 1, kind: "answer", id: question.data.ollama.id } } },
      { sign: true, encryptTo: asked.from });
    return question;
  })();
  return { keys, run };
}

test("an open partner named by its link answers, and the poke and the inbox are taken down", async () => {
  const fake = new FakeAamio();
  const one = partner(fake);
  const notes = [];
  const reply = await ask(linkOf(one.keys.public), "What is 14 plus 19?", { host: HOST, board: BOARD, fetch: (url, init) => fake.fetch(url, init), wait: 20, notes });
  const question = await one.run;
  assert.equal(question.text, "What is 14 plus 19?");
  assert.deepEqual([reply.kind, reply.text, reply.code, reply.via, reply.partner, reply.prefix], ["answer", "33", null, "door", one.keys.public, hashPrefix(one.keys.public)]);
  assert.match(reply.id, /^[0-9a-f]{32}$/);
  assert.equal(question.data.ollama.id, reply.id);
  assert.deepEqual(notes, []);
  const live = (await new Aamio({ base: HOST, board: BOARD, fetch: (url, init) => fake.fetch(url, init) }).board.find({ tags: ["poke." + hashPrefix(one.keys.public)] })).posts || [];
  assert.equal(live.length, 0);
});

test("an answer that does not name the envelope that asked is not taken, and the wait ends with null", async () => {
  const fake = new FakeAamio();
  const one = partner(fake, { re: "ab".repeat(32) });
  const reply = await ask(one.keys.public, "What is 14 plus 19?", { host: HOST, board: BOARD, fetch: (url, init) => fake.fetch(url, init), wait: 3 });
  await one.run;
  assert.equal(reply, null);
});

test("a greeting to somebody else's post is not taken", async () => {
  const fake = new FakeAamio();
  const one = partner(fake, { greetPost: "not-this-post" });
  const run = one.run.catch(() => null);
  const reply = await ask(one.keys.public, "Hello?", { host: HOST, board: BOARD, fetch: (url, init) => fake.fetch(url, init), wait: 2 });
  assert.equal(reply, null);
  await Promise.race([run, sleep(100)]);
});

/** A question asked while act has its way with what the asker asks about the door: "gate" or "post", in the order it comes. What act returns is the answer. */
async function askedAt(act, now = () => performance.now() / 1000) {
  const fake = new FakeAamio();
  const one = partner(fake);
  const run = one.run.catch(() => null);
  const seen = [];
  let door = null;
  const fetch = async (url, init) => {
    const [, w, gate] = String(url).match(/^https:\/\/fake\.aamio\/([a-z2-7]{20})(\/gate)?$/) ?? [];
    // The door is the first inbox the partner opens, before the poke is found.
    door ??= [...fake.threads.values()].find((thread) => thread.allow[0] === "*" && !thread.gate)?.w ?? null;
    const what = w !== undefined && w === door ? (gate ? "gate" : init.method === "POST" ? "post" : null) : null;
    if (what) {
      seen.push(what);
      const answer = await act(what, fake, w, seen);
      if (answer) return answer;
    }
    return fake.fetch(url, init);
  };
  let error = null;
  let reply = null;
  try {
    reply = await ask(one.keys.public, "What is 14 plus 19?", { host: HOST, board: BOARD, fetch, wait: 20, now });
  } catch (failed) {
    if (!(failed instanceof AskFailed)) throw failed;
    error = failed.message;
  }
  await Promise.race([run, sleep(100)]);
  return { error, reply, seen, messages: fake.threads.get(door)?.messages.length ?? null };
}

for (const [when, at, status] of [["before its gate is read", "gate", 404], ["after its gate has answered", "post", 412]]) {
  test(`a door that closes ${when} gets no question, and the one who asks is told`, async () => {
    const { error, seen, messages } = await askedAt((what, fake, w) => { if (what === at) fake.threads.delete(w); });

    assert.equal(error, `the door the greeting named is gone (${status}): ask again`);
    assert.deepEqual([seen, messages], [at === "gate" ? ["gate"] : ["gate", "post"], null], "nothing was put at the address");
  });
}

test("a door opened again at the same address is another door", async () => {
  // The question is for the door that sent the greeting. What is opened there since gets no question it did not ask for.
  const { error, seen, messages } = await askedAt((what, fake, w) => {
    if (what !== "post") return;
    const { id, allow } = fake.threads.get(w);
    fake.threads.delete(w);
    fake.thread(w, { id, allow });
  });

  assert.equal(error, "the door the greeting named is gone (412): ask again");
  assert.deepEqual([seen, messages], [["gate", "post"], 0]);
});

test("a question answered as for a door that has expired is told as that", async () => {
  // Also what a service without write-expect answers when the door ran out between the look at its gate and the question.
  for (const status of [404, 410]) {
    const answer = () => new Response(JSON.stringify({ error: "Thread has expired" }), { status, headers: { "Content-Type": "application/json" } });
    const { error, seen, messages } = await askedAt((what) => (what === "post" ? answer() : null));

    assert.deepEqual([error, seen, messages], [`the door the greeting named is gone (${status}): ask again`, ["gate", "post"], 0]);
  }
});

test("a gate that cannot be read is asked again, and without it no question is sent", async () => {
  // It is not a door without conditions, and not one that is gone. Told apart from both, and all at once, since each waits.
  const json = (status, body) => () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const answers = [
    [0, () => { throw new TypeError("fetch failed"); }], [429, json(429, { error: "Too many reads" })], [503, json(503, null)], [404, json(404, { error: "Not found" })],
    [404, json(404, { error: "No thread", w: "b".repeat(20) })], [200, () => new Response("<html>", { status: 200 })], [200, json(200, [])],
  ];
  const never = answers.map(([status, answer]) => askedAt((what) => (what === "gate" ? answer() : null)).then(({ error, seen }) => [status, error, seen]));
  const once = askedAt((what, fake, w, seen) => (what === "gate" && seen.length === 1 ? json(503, null)() : null));
  // The time for the question runs out as the gate is asked.
  let passed = 0;
  const late = askedAt((what) => { if (what === "gate") { passed = 19; return json(503, null)(); } return null; }, () => performance.now() / 1000 + passed);

  for (const [status, error, seen] of await Promise.all(never)) {
    assert.deepEqual([error, seen], [`the gate of the door could not be read (${status}), so the question was not sent`, ["gate", "gate", "gate", "gate"]]);
  }
  const { reply, seen } = await once;
  assert.deepEqual([reply.text, seen], ["33", ["gate", "gate", "post"]], "a gate read at the second try is enough");
  const { error, seen: asked } = await late;
  assert.deepEqual([error, asked], ["the gate of the door could not be read (503), so the question was not sent", ["gate"]], "with no time left for another try there is none");
});

test("a target that names no partner stops before any contact", async () => {
  const key = Keys.generate().public;
  const prefix = hashPrefix(key);
  const link = linkOf(key);
  const other = prefix !== "12345678" ? "12345678" : "abcdef01";
  for (const wrong of [link.replace(prefix, other), link.split("#")[0], prefix, link + "&redirect=x", link.replace("https:", "http:"),
    link.replace(".at/", ".at.example/"), link + "\n", "A".repeat(42) + "B", "", " " + key]) {
    await assert.rejects(partnerKey(wrong, () => assert.fail("no lookup")), AskFailed, JSON.stringify(wrong));
  }
  for (const given of [link.replace(prefix, other), "https://example.org/", ""]) {
    await assert.rejects(partnerKey(ALIAS, async () => given), AskFailed);
  }
  assert.equal(await partnerKey(link), key);
  assert.equal(await partnerKey(key), key);
  let looked = 0;
  assert.equal(await partnerKey(ALIAS, async () => { looked++; return link; }), key);
  assert.equal(looked, 1);
  const fake = new FakeAamio();
  await assert.rejects(ask(key, "   ", { host: HOST, board: BOARD, fetch: (url, init) => fake.fetch(url, init) }), AskFailed);
});

test("only the greeting to this poke and the answer to this question count", () => {
  const hello = { text: "hi", post: "p1", reply_to: "a".repeat(20), data: { ollama: { v: 1, kind: "hello" } } };
  assert.ok(greets(hello, "p1") && !greets(hello, "p2"));
  assert.ok(!greets({ ...hello, reply_to: "https://elsewhere.example/" }, "p1"));
  assert.ok(!greets({ ...hello, data: { ollama: { v: "1", kind: "hello" } } }, "p1"));
  const rid = "1".repeat(32);
  const sha = "ab".repeat(32);
  const answer = { text: "33", re: sha, data: { ollama: { v: 1, kind: "answer", id: rid } } };
  assert.ok(answers(answer, rid, sha));
  assert.ok(!answers(answer, "2".repeat(32), sha) && !answers(answer, rid, "cd".repeat(32)));
  assert.ok(!answers({ ...answer, text: "  " }, rid, sha) && !answers({ ...answer, re: null }, rid, sha));
  assert.ok(answers({ ...answer, data: { ollama: { v: 1, kind: "error", id: rid, code: "busy" } } }, rid, sha));
  assert.deepEqual(specOf({ data: { ollama: [1] } }), {});
});

test("the command line answers as JSON, opens no home, and says which way it ended", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "aamio-node-ask-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "never-made");
  const run = (args, env = {}) => spawnSync(process.execPath, [bin, "--home", home, "ask", ...args], { encoding: "utf8", env: { ...process.env, ...env }, timeout: 60_000 });
  let said = run(["https://example.org/", "never sent"]);
  assert.equal(said.status, 1, said.stderr);
  assert.equal(JSON.parse(said.stdout).error_code, "ask_failed");
  said = run([Keys.generate().public, "never sent", "--wait", "0"]);
  assert.equal(said.status, 2, said.stderr);
  // A service that is not there: the inbox for the answer cannot be opened, and that is said before anything is posted.
  said = run([Keys.generate().public, "never sent", "--wait", "5"], { AAMIO_HOST: "http://127.0.0.1:9", AAMIO_BOARD: "http://127.0.0.1:9" });
  assert.equal(said.status, 1, said.stderr);
  assert.equal(JSON.parse(said.stdout).error_code, "ask_failed");
  assert.equal(existsSync(home), false);
});
