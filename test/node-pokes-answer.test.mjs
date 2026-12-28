// The one first answer to a poke, from the Node runtime, against the fake aamio and its board in memory: sealed to the
// poke's sender, signed by the one that answers, sent to the inbox the poke named, with a reply address in it. One for
// each invitation, whatever happens around it: asked for again with the same words it is the same message and its
// outcome, after a restart and after outbox forget too, and other words are a conflict. The tests follow the ones
// aamio-python has for the same operation, since a home is shared and the answer must be one there as well.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GateStop } from "../src/aamio.js";
import { initIdentity } from "../src/node-identity.js";
import { ANSWER_MARGIN, NodeRuntime, numbersBack, numbersKept } from "../src/node-runtime.js";
import { actionKey, fingerprint, textDigest } from "../src/node-contact.js";
import { BOARD, FakeAamio } from "./fake-aamio.mjs";

const HOST = "https://fake.aamio";

async function fixture(t, fake, ...names) {
  const root = await mkdtemp(join(tmpdir(), "aamio-node-poke-answer-"));
  const opened = [];
  t.after(async () => {
    for (const runtime of opened) await runtime.close();
    await rm(root, { recursive: true, force: true });
  });
  const made = { root };
  for (const name of names) {
    made[name] = join(root, name);
    await initIdentity(made[name]);
  }
  // board and fetch are given by a test of a home whose process was given the same board under another name.
  const open = async (home, { board = BOARD, fetch = (url, init) => fake.fetch(url, init) } = {}) => {
    const runtime = await NodeRuntime.open({ home, host: HOST, board, fetch, clock: () => fake.time });
    opened.push(runtime);
    return runtime;
  };
  return { ...made, open };
}

const prefixOf = (runtime) => runtime.keys.hash.slice(0, 8);
const onDisk = async (home, file) => JSON.parse(await readFile(join(home, file), "utf8"));
const bodies = (fake, w) => (fake.threads.get(w)?.messages ?? []).map((message) => message.body);
const refusal = async (act) => {
  try {
    await act();
  } catch (error) {
    return error;
  }
  assert.fail("it was not refused");
};

/**
 * Two homes, a sender and a receiver, and where the poke goes: the open board, a scope both read, or a door.
 * invited() is a poke sent and kept by the receiver: [post id, what poke send answered].
 */
async function pair(t, place = "open", fake = new FakeAamio()) {
  const { sender: homeSender, receiver: homeReceiver, root, open } = await fixture(t, fake, "sender", "receiver");
  const sender = await open(homeSender);
  const receiver = await open(homeReceiver);
  let asked = { to: prefixOf(receiver) };
  if (place === "scope") {
    await receiver.scopeNew("team");
    await sender.scopeAdd("team", { key: receiver.scopeKey("team").key });
    asked.scope = "team";
  } else if (place === "door") {
    await receiver.scopeNew("support");
    await receiver.pokeDoor("support");
    // Whoever knocks holds the address to post with, and nothing that reads the scope.
    await sender.scopeAdd("support", { address: receiver.scopeNamed("support").address });
    asked = { door: "support" };
  }
  const made = { fake, root, sender, receiver, homeSender, homeReceiver, open };
  made.invited = async (words = {}) => {
    const sent = await sender.pokeSend({ ...asked, ...words });
    const [status] = await made.receiver.pokes.readOnce(0);
    assert.equal(status, 200);
    return [sent.post.id, sent];
  };
  // The same home after its process stopped and started again.
  made.restarted = async () => {
    await made.receiver.close();
    made.receiver = await open(homeReceiver);
    return made.receiver;
  };
  return made;
}

const answersOf = async (runtime, postId) => (await runtime.read()).filter((entry) => entry.body?.post === postId);
const DELIVERED = "Delivered to the sender's inbox, which is not the same as read. A reply comes to your board inbox at reply_to, and read shows it.";

for (const place of ["open", "scope", "door"]) {
  test(`a poke is answered once, sealed to its sender, and the conversation goes on from the reply address: ${place}`, async (t) => {
    const two = await pair(t, place);
    const { fake, sender, receiver } = two;
    const [postId, sent] = await two.invited({ text: "Hello, I would like to talk to you." });

    const contact = (await receiver.pokeShow(postId)).contact;
    assert.deepEqual(contact.reply, { available: true, w: sent.inbox, seal_to: sender.keys.public });
    assert.deepEqual(contact.origins.map((one) => one.kind), [place]);

    const first = await receiver.pokeAnswer(postId, "Hello! Write here.");
    assert.deepEqual(Object.keys(first), ["post_id", "action_id", "message_id", "outcome", "reply_to", "reused", "reply_to_expires_at", "note"]);
    assert.deepEqual([first.post_id, first.outcome, first.reused, first.note], [postId, "delivered", false, DELIVERED]);
    assert.equal(first.action_id, actionKey(receiver.keys.hash, BOARD, postId), "the key of the action is the one every runtime makes for this home, board and post");
    assert.match(first.action_id, /^cr-[0-9a-f]{64}$/);
    assert.deepEqual([first.reply_to, first.reply_to_expires_at], [receiver.channel("board").w, receiver.channel("board").expire_at]);
    assert.ok(first.reply_to_expires_at >= sent.post.expire_at + ANSWER_MARGIN - 60, "the address to write back to outlives the poke it answers, so its sender can answer after reading it late");
    const again = await receiver.pokeAnswer(postId, "Hello! Write here.");
    assert.deepEqual([again.message_id, again.action_id, again.reused, again.outcome], [first.message_id, first.action_id, true, "delivered"]);
    assert.equal(bodies(fake, sent.inbox).length, 1, "one envelope, however often it is asked for");
    assert.equal(fake.posts.size, 1, "the answer is a message to the sender's inbox, never a new post");
    assert.equal(fake.presence.size, 0, "nothing here publishes presence");

    // What is kept with the message, in the one save that keeps its bytes: what finds the action again.
    const entry = (await onDisk(two.homeReceiver, "outbox.json"))[first.message_id];
    const record = await receiver.pokes.record(postId);
    assert.deepEqual([entry.action_key, entry.action_kind, entry.post_id, entry.contact_reply_to, entry.contact_reply_expires_at, entry.request_text_sha256, entry.action_fingerprint],
      [first.action_id, "contact_reply", postId, first.reply_to, first.reply_to_expires_at, textDigest("Hello! Write here."), fingerprint(record, "Hello! Write here.")]);
    assert.deepEqual([entry.w, entry.to_key, entry.summary], [sent.inbox, sender.keys.public, { post: postId, reply_to: first.reply_to }]);

    const got = await answersOf(sender, postId);
    assert.equal(got.length, 1);
    assert.deepEqual([got[0].body.text, got[0].body.reply_to, got[0].body.from, got[0].verified, got[0].encrypted, got[0].from_key],
      ["Hello! Write here.", first.reply_to, prefixOf(receiver), true, true, receiver.keys.public]);

    // The conversation goes on with ordinary messages, both ways.
    await sender.send(first.reply_to, { text: "Thanks, here are the details." });
    const back = (await receiver.read()).filter((one) => one.body?.text === "Thanks, here are the details.");
    assert.deepEqual([back.length, back[0].verified], [1, true]);
    await receiver.send(back[0].body.reply_to, { text: "Good, talk soon." });
    assert.deepEqual((await sender.read()).map((one) => one.body?.text), ["Good, talk soon."]);

    // And the archive has the answer, with the action it is the one answer of.
    const archived = (await readFile(join(two.homeReceiver, "archive", "board.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line)).filter((row) => row.kind === "answered");
    assert.deepEqual(archived.map((row) => [row.post, row.w, row.status, row.message_id, row.outcome, row.contact, row.body.text]),
      [[postId, sent.inbox, 201, first.message_id, "delivered", first.action_id, "Hello! Write here."]]);
  });
}

test("only the one that sent the invitation can open its answer, and the words are held to what an inbox takes", async (t) => {
  const two = await pair(t);
  const { fake, sender, receiver } = two;
  const [postId, sent] = await two.invited();
  const long = "A long and careful greeting. ".repeat(100);
  const answered = await receiver.pokeAnswer(postId, long);
  assert.equal(answered.outcome, "delivered", "nothing shorter than an inbox's own limit holds an owner's answer");
  const [envelope] = bodies(fake, sent.inbox);
  const homeOther = join(two.root, "other");
  await initIdentity(homeOther);
  const other = await two.open(homeOther);
  assert.throws(() => other.keys.open(receiver.keys.public, envelope));
  assert.equal(JSON.parse(new TextDecoder().decode(sender.keys.open(receiver.keys.public, envelope))).text, long);

  const [second, sentAgain] = await two.invited({ title: "Another" });
  const huge = await refusal(() => receiver.pokeAnswer(second, "x".repeat(65536)));
  assert.equal(huge.code, "too_large");
  // Each poke has an inbox of its own: the first answer is in the first one's, and the second one's has nothing.
  assert.deepEqual([bodies(fake, sent.inbox).length, bodies(fake, sentAgain.inbox).length], [1, 0], "what an inbox takes, as every message: nothing more was sent");
  assert.equal((await receiver.pokeAnswer(second, "Shorter.")).outcome, "delivered", "a refused size sends nothing and leaves the poke open");
});

test("an answer that names no poke, has no words, or half a character, is refused before anything is looked up", async (t) => {
  const two = await pair(t);
  const { fake, receiver } = two;
  const [postId, sent] = await two.invited();
  const half = String.fromCharCode(0xd800);
  for (const [id, text, said] of [
    [null, "Hi.", /post_id is the id of a poke, as poke list shows it/], ["", "Hi.", /post_id is the id of a poke/], [7, "Hi.", /post_id is the id of a poke/],
    ["p".repeat(257), "Hi.", /post_id is the id of a poke/], [`p${half}`, "Hi.", /post_id is the id of a poke/],
    [postId, null, /the answer to a poke is text; the conversation goes on with ordinary messages to the reply address it gives/], [postId, "", /the answer to a poke is text/],
    [postId, "  \n ", /the answer to a poke is text/], [postId, 5, /the answer to a poke is text/],
    [postId, `Hi ${half}`, /the answer holds half of a UTF-16 surrogate pair.*so nothing was sent/],
  ]) {
    const refused = await refusal(() => receiver.pokeAnswer(id, text));
    assert.equal(refused.code, "invalid_answer", JSON.stringify([id, text]));
    assert.match(refused.message, said);
  }
  const unknown = await refusal(() => receiver.pokeAnswer("p-not-here", "Hi."));
  assert.equal(unknown.code, "poke_not_found");
  assert.match(unknown.message, /no live poke with id p-not-here here, so nothing was sent\. aamio poke list shows the ones there are/);
  assert.deepEqual([bodies(fake, sent.inbox).length, Object.keys(receiver.outbox).length, receiver.channel("board") ?? null], [0, 0, null], "nothing was sent, kept or opened");
  assert.equal((await receiver.pokeAnswer(postId, "Hi.")).reused, false);
});

test("the same words again are the same message, and other words are a conflict, also after a restart", async (t) => {
  const two = await pair(t);
  const { fake } = two;
  const [postId, sent] = await two.invited();
  const first = await two.receiver.pokeAnswer(postId, "Hi.");
  const again = await two.restarted();
  assert.equal((await again.pokeAnswer(postId, "Hi.")).message_id, first.message_id);
  const conflict = await refusal(() => again.pokeAnswer(postId, "Hi again."));
  assert.equal(conflict.code, "contact_conflict");
  assert.equal(conflict.message, `poke ${postId} has its first answer already, message ${first.message_id}, with other words, so nothing more was sent. Go on with an ordinary message to the reply address that answer gave`);
  // Nothing is normalized: the exact bytes of the words are what was answered.
  assert.equal((await refusal(() => again.pokeAnswer(postId, "Hi. "))).code, "contact_conflict");
  assert.equal(bodies(fake, sent.inbox).length, 1);
});

test("answers asked for at once make one message", async (t) => {
  const two = await pair(t);
  const { fake, receiver } = two;
  const [postId, sent] = await two.invited();
  const real = receiver.post.bind(receiver);
  let entered;
  let open;
  const inside = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { open = resolve; });
  receiver.post = async (...args) => {
    entered();
    await gate;
    return real(...args);
  };
  const asked = [1, 2, 3].map(() => receiver.pokeAnswer(postId, "At once."));
  await inside;
  await new Promise((resolve) => setTimeout(resolve, 50));
  open();
  const results = await Promise.all(asked);
  assert.equal(new Set(results.map((one) => one.message_id)).size, 1);
  assert.deepEqual(results.map((one) => one.reused).sort(), [false, true, true]);
  assert.deepEqual([bodies(fake, sent.inbox).length, Object.keys(receiver.outbox).length], [1, 1]);
});

test("an answer that could not be written down sends nothing and leaves the poke open", async (t) => {
  const two = await pair(t);
  const { fake, receiver } = two;
  const [postId, sent] = await two.invited();
  const real = receiver.saveOutbox;
  receiver.saveOutbox = async () => { throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" }); };
  const failed = await refusal(() => receiver.pokeAnswer(postId, "Hi."));
  assert.equal(failed.code, "not_sent");
  receiver.saveOutbox = real;
  assert.deepEqual([bodies(fake, sent.inbox), receiver.outbox], [[], {}]);
  assert.equal((await receiver.pokeAnswer(postId, "Hi.")).reused, false);
});

test("an answer written down whose process stopped as it was sent is the same message after the restart, and goes again as the same bytes", async (t) => {
  const two = await pair(t, "scope");
  const { fake } = two;
  const [postId, sent] = await two.invited();
  class Crash extends Error {}
  two.receiver.post = async () => { throw new Crash("the process stopped here"); };
  await assert.rejects(() => two.receiver.pokeAnswer(postId, "Hi."), Crash);
  const [entry] = Object.values(await onDisk(two.homeReceiver, "outbox.json"));
  const again = await two.restarted();
  const reused = await again.pokeAnswer(postId, "Hi.");
  assert.deepEqual([reused.message_id, reused.reused, reused.outcome], [entry.id, true, "unknown"]);
  assert.equal(reused.note, `Whether it arrived is unknown. aamio outbox retry --id ${entry.id} sends the same bytes again; a new answer is never sealed for this poke.`);
  assert.deepEqual(bodies(fake, sent.inbox), []);
  await again.outboxRetry(entry.id);
  assert.deepEqual(bodies(fake, sent.inbox), [entry.envelope]);
  assert.equal((await again.pokeAnswer(postId, "Hi.")).outcome, "delivered");
});

test("an answer that was stored while its own answer was lost is unknown, and its retry sends the exact bytes", async (t) => {
  const two = await pair(t, "scope");
  const { fake, sender } = two;
  const [postId, sent] = await two.invited();
  fake.failNext("lost");
  const first = await two.receiver.pokeAnswer(postId, "Hi.");
  assert.deepEqual([first.outcome, first.reused], ["unknown", false]);
  assert.ok(first.note.includes(`outbox retry --id ${first.message_id}`));
  const envelope = two.receiver.outbox[first.message_id].envelope;
  const again = await two.restarted();
  const reused = await again.pokeAnswer(postId, "Hi.");
  assert.deepEqual([reused.message_id, reused.reused, reused.outcome], [first.message_id, true, "unknown"]);
  assert.equal(bodies(fake, sent.inbox).length, 1);
  await again.outboxRetry(first.message_id);
  assert.deepEqual(bodies(fake, sent.inbox), [envelope, envelope], "the same bytes, which the reader marks a replay");
  assert.equal(again.outbox[first.message_id].envelope, envelope);
  assert.equal((await again.pokeAnswer(postId, "Hi.")).outcome, "delivered");
  const got = await answersOf(sender, postId);
  assert.equal(new Set(got.map((one) => one.sha256)).size, 1, "one logical message");
});

test("a first answer goes again under the turn it is made under, and one forgotten meanwhile is not sent", async (t) => {
  const two = await pair(t);
  const { fake, receiver } = two;
  const [postId, sent] = await two.invited();
  fake.failNext("network");
  const first = await receiver.pokeAnswer(postId, "Hi.");
  assert.equal(first.outcome, "unknown");
  // A retry and a second call for the same answer at once: the entry is sent by one of them, once.
  const [retried, asked] = await Promise.all([receiver.outboxRetry(first.message_id), receiver.pokeAnswer(postId, "Hi.")]);
  assert.deepEqual([retried.map((row) => [row.id, row.status, row.http]), asked.message_id, asked.reused], [[[first.message_id, "delivered", 201]], first.message_id, true]);
  assert.equal(bodies(fake, sent.inbox).length, 1);

  const [other, sentOther] = await two.invited({ title: "Another" });
  fake.failNext("network");
  const open = await receiver.pokeAnswer(other, "Hi.");
  // The retry waits for its turn behind an answer under way, and the entry is forgotten before the turn comes.
  let let_go;
  const held = receiver.contactTurn(open.action_id, () => new Promise((resolve) => { let_go = resolve; }));
  const retry = receiver.outboxRetry(open.message_id);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const forgotten = await receiver.outboxForget(open.message_id);
  let_go();
  await held;
  assert.deepEqual([await retry, forgotten.forgotten, forgotten.outcome], [[], true, "unknown"]);
  // Each poke has an inbox of its own: the first one's holds the answer to it, and the other one's nothing.
  assert.notEqual(sentOther.inbox, sent.inbox);
  assert.deepEqual([bodies(fake, sent.inbox).length, bodies(fake, sentOther.inbox).length], [1, 0], "nothing was sent for an entry that was forgotten");
});

test("forgetting the entry of a first answer leaves a mark, so the same answer is found and no new one is sealed", async (t) => {
  const two = await pair(t);
  const { fake } = two;
  const [postId, sent] = await two.invited();
  const first = await two.receiver.pokeAnswer(postId, "Hi.");
  const entry = { ...two.receiver.outbox[first.message_id] };
  const forgotten = await two.receiver.outboxForget(first.message_id);
  assert.deepEqual([forgotten.forgotten, forgotten.already_sending, forgotten.outcome, two.receiver.outbox], [true, true, "delivered", {}]);
  const mark = (await onDisk(two.homeReceiver, "effects.json"))[first.action_id];
  assert.deepEqual(mark, { action_kind: "contact_reply", action_key: first.action_id, post_id: postId, message_id: first.message_id, request_text_sha256: textDigest("Hi."),
    action_fingerprint: entry.action_fingerprint, contact_reply_to: first.reply_to, contact_reply_expires_at: first.reply_to_expires_at, w: sent.inbox, created_at: entry.created_at,
    outcome: "delivered", at: fake.time });
  assert.deepEqual(Object.keys(mark), ["action_kind", "action_key", "post_id", "message_id", "request_text_sha256", "action_fingerprint", "contact_reply_to", "contact_reply_expires_at", "w", "created_at", "outcome", "at"],
    "in the order aamio-python writes them");
  const again = await two.restarted();
  const reused = await again.pokeAnswer(postId, "Hi.");
  assert.deepEqual(reused, { post_id: postId, action_id: first.action_id, message_id: first.message_id, outcome: "delivered", reply_to: first.reply_to, reused: true, reply_to_expires_at: first.reply_to_expires_at, note: DELIVERED });
  const conflict = await refusal(() => again.pokeAnswer(postId, "Something else."));
  assert.equal(conflict.code, "contact_conflict");
  assert.ok(conflict.message.includes(`message ${first.message_id}`));
  assert.equal(bodies(fake, sent.inbox).length, 1);

  // The poke read from the board again, as when the same post is seen after it was let go of here: the same contact.
  const state = await onDisk(two.homeReceiver, "pokes.json");
  await again.close();
  await writeFile(join(two.homeReceiver, "pokes.json"), JSON.stringify({ ...state, pokes: {}, told: [], places: "from the start" }));
  const later = await two.open(two.homeReceiver);
  await later.pokes.readOnce(0);
  assert.notEqual(await later.pokes.record(postId), null);
  assert.equal((await later.pokeAnswer(postId, "Hi.")).reused, true);
  assert.equal((await refusal(() => later.pokeAnswer(postId, "Hi, again."))).code, "contact_conflict");
  assert.equal(bodies(fake, sent.inbox).length, 1);
});

test("a forgotten first answer whose outcome was open says so, and is not sent again", async (t) => {
  const two = await pair(t);
  const { fake, receiver } = two;
  const [postId, sent] = await two.invited();
  fake.failNext("lost");
  const first = await receiver.pokeAnswer(postId, "Hi.");
  await receiver.outboxForget(first.message_id);
  const reused = await receiver.pokeAnswer(postId, "Hi.");
  assert.deepEqual([reused.message_id, reused.outcome, reused.reused], [first.message_id, "unknown", true]);
  assert.equal(reused.note, "Its entry was forgotten with aamio outbox forget, so it is not sent again, and whether it arrived is unknown; a new answer is never sealed for this poke.");
  assert.deepEqual([await receiver.outboxRetry(first.message_id), bodies(fake, sent.inbox).length], [[], 1]);
});

test("a mark that cannot be written forgets nothing, and a stop between the mark and the outbox finds the same answer", async (t) => {
  const two = await pair(t);
  const { fake, receiver } = two;
  const [postId, sent] = await two.invited();
  const first = await receiver.pokeAnswer(postId, "Hi.");
  const full = async () => { throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" }); };

  const saveEffects = receiver.saveEffects;
  receiver.saveEffects = full;
  const unmarked = await refusal(() => receiver.outboxForget(first.message_id));
  assert.equal(unmarked.code, "not_saved");
  assert.match(unmarked.message, /effects\.json could not be written \(ENOSPC\).*nothing was dropped/);
  assert.deepEqual([unmarked.message_id, unmarked.outcome], [first.message_id, "delivered"]);
  assert.ok(first.message_id in receiver.outbox && !(first.action_id in receiver.effects), "the entry never left the outbox, and no mark is held");
  receiver.saveEffects = saveEffects;

  // The mark is written before the outbox: a process that stops between the two keeps both on disk.
  const saveOutbox = receiver.saveOutbox;
  receiver.saveOutbox = full;
  assert.equal((await refusal(() => receiver.outboxForget(first.message_id))).code, "not_saved");
  receiver.saveOutbox = saveOutbox;
  const home = join(two.root, "after-the-stop");
  await cp(two.homeReceiver, home, { recursive: true, filter: (source) => !source.endsWith("owner.lock") });
  assert.ok(first.message_id in (await onDisk(home, "outbox.json")));
  assert.equal((await onDisk(home, "effects.json"))[first.action_id].message_id, first.message_id);
  await receiver.close();
  const again = await two.open(home);
  const reused = await again.pokeAnswer(postId, "Hi.");
  assert.deepEqual([reused.message_id, reused.reused], [first.message_id, true]);
  assert.equal((await refusal(() => again.pokeAnswer(postId, "Something else."))).code, "contact_conflict");
  assert.equal(bodies(fake, sent.inbox).length, 1);
});

test("an answer asked for while its entry is being forgotten is the same answer, and none is sent after it", async (t) => {
  const two = await pair(t);
  const { fake, receiver } = two;
  const [postId, sent] = await two.invited();
  const first = await receiver.pokeAnswer(postId, "The same first greeting.");
  // The mark is on its way to the disk, and the answer is asked for before it is there.
  const real = receiver.saveEffects.bind(receiver);
  let reached;
  let go;
  const writing = new Promise((resolve) => { reached = resolve; });
  const allowed = new Promise((resolve) => { go = resolve; });
  receiver.saveEffects = async () => {
    reached();
    await allowed;
    return real();
  };
  const forgetting = receiver.outboxForget(first.message_id);
  await writing;
  const during = await receiver.pokeAnswer(postId, "The same first greeting.");
  go();
  const forgotten = await forgetting;
  const after = await receiver.pokeAnswer(postId, "The same first greeting.");
  for (const second of [during, after]) assert.deepEqual([second.action_id, second.message_id, second.reused, second.outcome], [first.action_id, first.message_id, true, "delivered"]);
  assert.deepEqual([forgotten.forgotten, receiver.outbox, receiver.effects[first.action_id].message_id], [true, {}, first.message_id]);
  assert.equal(bodies(fake, sent.inbox).length, 1, "one envelope reached the sender's inbox, not two");
});

test("forgetting the entry before it is sent stops a first answer, and the poke is not answered by another", async (t) => {
  for (const when of ["written down", "counted as an attempt"]) {
    const two = await pair(t);
    const { fake, receiver } = two;
    const [postId, sent] = await two.invited();
    const real = receiver.saveOutbox.bind(receiver);
    let calls = 0;
    let reached;
    let go;
    const there = new Promise((resolve) => { reached = resolve; });
    const allowed = new Promise((resolve) => { go = resolve; });
    // The first save is the entry written down, before any attempt; the second is the attempt counted, before the post.
    const pauseAt = when === "written down" ? 1 : 2;
    receiver.saveOutbox = async () => {
      calls += 1;
      if (calls !== pauseAt) return real();
      await real();
      reached();
      await allowed;
    };
    const answering = receiver.pokeAnswer(postId, "Hi.").then((value) => value, (error) => error);
    await there;
    const [entry] = Object.values(receiver.outbox);
    const forgotten = await receiver.outboxForget(entry.id);
    go();
    const outcome = await answering;
    assert.deepEqual([forgotten.forgotten, forgotten.already_sending, forgotten.outcome], when === "written down" ? [true, false, "never_sent"] : [true, true, "attempted"], when);
    assert.ok(outcome instanceof Error, when);
    assert.deepEqual([outcome.code, outcome.message_id], ["not_sent", entry.id], when);
    assert.match(outcome.message, /was dropped before it was sent, so nothing was sent/);
    assert.deepEqual(bodies(fake, sent.inbox), [], "nothing left this machine");
    const later = await receiver.pokeAnswer(postId, "Hi.");
    assert.deepEqual([later.message_id, later.reused, later.outcome], [entry.id, true, forgotten.outcome], when);
    assert.match(later.note, /Its entry was forgotten with aamio outbox forget, so it is not sent again/);
    assert.equal((await refusal(() => receiver.pokeAnswer(postId, "Other words."))).code, "contact_conflict");
    assert.deepEqual(bodies(fake, sent.inbox), []);
    await receiver.close();
    await two.sender.close();
  }
});

test("an answer made before the poke expired is found after it, and an answer does not move when the reply inbox is replaced", async (t) => {
  const two = await pair(t);
  const { fake, receiver } = two;
  const [postId, sent] = await two.invited({ ttl: 600 });
  fake.failNext("network");
  const first = await receiver.pokeAnswer(postId, "Hi.");
  assert.equal(first.outcome, "unknown");
  const envelope = receiver.outbox[first.message_id].envelope;
  // The reply inbox is replaced by a later one: the answer still names the one it was sealed with.
  receiver.channel("board").expire_at = fake.time + 5;
  await receiver.ensureBoardInbox(600);
  assert.notEqual(receiver.channel("board").w, first.reply_to);
  const reused = await receiver.pokeAnswer(postId, "Hi.");
  assert.deepEqual([reused.reply_to, receiver.outbox[first.message_id].envelope, Object.keys(receiver.outbox).length], [first.reply_to, envelope, 1]);
  fake.time += 700;
  assert.equal(await receiver.pokes.record(postId), null, "the poke has expired");
  const later = await receiver.pokeAnswer(postId, "Hi.");
  assert.deepEqual([later.outcome, later.message_id, later.reused], ["unknown", first.message_id, true]);
  assert.equal((await refusal(() => receiver.pokeAnswer("p-another-that-expired", "Hi."))).code, "poke_not_found");
  assert.deepEqual(bodies(fake, sent.inbox), []);
});

test("an answer whose reply inbox cannot be opened keeps nothing, and a poke kept without a reply address is not answered as a contact", async (t) => {
  const two = await pair(t);
  const { fake, sender, receiver } = two;
  const [postId, sent] = await two.invited();
  fake.openFailures.push(503);
  const unopened = await refusal(() => receiver.pokeAnswer(postId, "Hi!"));
  assert.equal(unopened.code, "board_inbox_unavailable");
  assert.match(unopened.message, /Nothing was posted or sent/);
  assert.deepEqual([receiver.outbox, bodies(fake, sent.inbox)], [{}, []]);
  const answered = await receiver.pokeAnswer(postId, "Hi!");
  assert.deepEqual([answered.outcome, answered.reused], ["delivered", false], "nothing was kept by the first try");
  assert.deepEqual((await answersOf(sender, postId)).map((one) => one.body.text), ["Hi!"]);

  // A poke as a version before the reply address kept it, which is no longer on the board when it is read again.
  const [older] = await two.invited({ title: "Kept by an older version" });
  const state = await onDisk(two.homeReceiver, "pokes.json");
  delete state.pokes[older].w;
  delete state.pokes[older].origins;
  await receiver.close();
  await writeFile(join(two.homeReceiver, "pokes.json"), JSON.stringify(state));
  fake.posts.delete(older);
  const again = await two.open(two.homeReceiver);
  const none = await refusal(() => again.pokeAnswer(older, "Hi."));
  assert.equal(none.code, "contact_not_available");
  assert.equal(none.message, `poke ${older} has no reply address here, so it cannot be answered as a contact, and nothing was sent: a version from before 0.7.9 kept it and it was not on the board when this home read it again, or the runtime that sent it named none. A poke back reaches its sender: aamio poke send --to ${prefixOf(sender)}`);
  assert.equal(Object.keys(again.outbox).length, 1, "and nothing more was kept than the answer to the first");
});

test("a poke kept without its reply address is read from the board again before it is answered, and a board that cannot be read is said", async (t) => {
  const two = await pair(t);
  const { fake, sender } = two;
  const [postId, sent] = await two.invited();
  const state = await onDisk(two.homeReceiver, "pokes.json");
  delete state.pokes[postId].w;
  delete state.pokes[postId].origins;
  // The places are not the ones this version keeps them for, so the board is read from the start again.
  state.places = "as an older version signed them";
  await two.receiver.close();
  await writeFile(join(two.homeReceiver, "pokes.json"), JSON.stringify(state));
  const again = await two.open(two.homeReceiver);
  fake.watchFailures.push({ status: 503, body: { error: "busy" } });
  const unread = await refusal(() => again.pokeAnswer(postId, "Hi."));
  assert.equal(unread.code, "contact_not_available");
  assert.equal(unread.message, `poke ${postId} was kept without its reply address, and reading the board again to find it did not finish (the board answered 503), so nothing was sent. Ask again: the reading goes on where it stopped`);
  const answered = await again.pokeAnswer(postId, "Hi.");
  assert.deepEqual([answered.outcome, answered.reused], ["delivered", false]);
  assert.deepEqual((await answersOf(sender, postId)).map((one) => one.body.text), ["Hi."]);
  assert.equal(bodies(fake, sent.inbox).length, 1);
});

test("an answer stopped at the gate of the inbox says why beside its outcome, and nothing leaves", async (t) => {
  const two = await pair(t);
  const { fake, receiver } = two;
  const [postId, sent] = await two.invited();
  // An inbox that asks for more work than a tool call is given time for: estimated past the time, and done in about
  // a second where it may take what it needs.
  fake.gates.set(sent.inbox, { require: { pow: { bits: 18, covers: 1 } } });
  receiver.workBudget = 0.000001;
  const stopped = await receiver.pokeAnswer(postId, "Hi.");
  assert.deepEqual(Object.keys(stopped), ["post_id", "action_id", "message_id", "outcome", "reply_to", "reused", "reply_to_expires_at", "note", "stopped"]);
  assert.deepEqual([stopped.outcome, stopped.reused], ["never_sent", false]);
  assert.equal(stopped.note, `It has not left this machine. aamio outbox retry --id ${stopped.message_id} sends it; a new answer is never sealed for this poke.`);
  assert.match(stopped.stopped, /proof of work of 18 bits.*so the work was not started/);
  assert.deepEqual([bodies(fake, sent.inbox), receiver.outbox[stopped.message_id].status], [[], "stopped"]);
  // What its note says is so: a retry sends it. Under the same time it stops again, kept as it was, and where the
  // work has the time it needs, the command line, it goes.
  const again = await refusal(() => receiver.outboxRetry(stopped.message_id));
  assert.ok(again instanceof GateStop);
  assert.deepEqual([again.message_id, again.outcome, receiver.outbox[stopped.message_id].status, bodies(fake, sent.inbox)], [stopped.message_id, "never_sent", "stopped", []]);
  assert.match(again.fix, new RegExp(`aamio outbox retry --id ${stopped.message_id} on the command line sends them again`));
  receiver.workBudget = null;
  const retried = await receiver.outboxRetry(stopped.message_id);
  assert.deepEqual(retried.map((row) => [row.id, row.status, row.http]), [[stopped.message_id, "delivered", 201]]);
  assert.equal(bodies(fake, sent.inbox).length, 1);
  assert.deepEqual([(await receiver.pokeAnswer(postId, "Hi.")).outcome, await receiver.outboxRetry(stopped.message_id)], ["delivered", []]);
});

for (const [cause, asked] of [["the disk was full as it was sent", "by its id"], ["the disk was full as it was sent", "with the others"], ["the process stopped before it was sent", "by its id"]]) {
  test(`a first answer that never left the machine goes with outbox retry: ${cause}, asked for ${asked}`, async (t) => {
    // It could never be sent: the same words gave the entry back, a new answer is never sealed for the poke, and
    // outbox retry passed it by as a message that never left, while its own note said that retry sends it.
    const two = await pair(t);
    const { fake } = two;
    const [postId, sent] = await two.invited();
    let receiver = two.receiver;
    if (cause.startsWith("the disk")) {
      const real = receiver.saveOutbox.bind(receiver);
      let saves = 0;
      // The first write is the entry written down. The second is the attempt counted, before the post.
      receiver.saveOutbox = async () => {
        saves += 1;
        if (saves === 2) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
        return real();
      };
      const failed = await refusal(() => receiver.pokeAnswer(postId, "Hi."));
      assert.equal(failed.code, "not_sent");
      receiver.saveOutbox = real;
    } else {
      class Crash extends Error {}
      receiver.deliver = async () => { throw new Crash("the process stopped here"); };
      await assert.rejects(() => receiver.pokeAnswer(postId, "Hi."), Crash);
      receiver = await two.restarted();
    }
    const [entry] = Object.values(receiver.outbox);
    assert.deepEqual([entry.status, bodies(fake, sent.inbox)], ["stopped", []]);
    const same = await receiver.pokeAnswer(postId, "Hi.");
    assert.deepEqual([same.message_id, same.reused, same.outcome], [entry.id, true, "never_sent"]);
    assert.equal(same.note, `It has not left this machine. aamio outbox retry --id ${entry.id} sends it; a new answer is never sealed for this poke.`);
    assert.equal((await refusal(() => receiver.pokeAnswer(postId, "Other words."))).code, "contact_conflict");
    const retried = await receiver.outboxRetry(asked === "by its id" ? entry.id : null);
    assert.deepEqual(retried.map((row) => [row.id, row.status, row.http]), [[entry.id, "delivered", 201]]);
    assert.deepEqual(bodies(fake, sent.inbox), [entry.envelope], "the bytes that were written down, and no new ones");
    const after = await receiver.pokeAnswer(postId, "Hi.");
    assert.deepEqual([after.message_id, after.reused, after.outcome], [entry.id, true, "delivered"]);
    assert.deepEqual(await receiver.outboxRetry(entry.id), [], "and once it is delivered, a retry sends nothing");
    assert.deepEqual((await answersOf(two.sender, postId)).map((one) => one.body.text), ["Hi."]);
  });
}

test("a message that never left and is no first answer is not sent by a retry, as before", async (t) => {
  // Whoever sent it sends it again: a retry sends only what was attempted.
  const two = await pair(t);
  const { fake, sender, receiver } = two;
  await sender.partnerAdd("receiver", receiver.keys.public);
  await receiver.partnerAdd("sender", sender.keys.public);
  await sender.read();
  const real = receiver.saveOutbox.bind(receiver);
  let saves = 0;
  receiver.saveOutbox = async () => {
    saves += 1;
    if (saves === 2) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    return real();
  };
  const failed = await refusal(() => receiver.send("sender", { text: "an ordinary message" }));
  assert.equal(failed.code, "not_sent");
  receiver.saveOutbox = real;
  const [entry] = Object.values(receiver.outbox);
  assert.deepEqual([entry.status, entry.action_key ?? null], ["stopped", null]);
  assert.deepEqual([await receiver.outboxRetry(entry.id), await receiver.outboxRetry()], [[], []]);
  assert.deepEqual(bodies(fake, sender.channel("inbox").w), []);
});

test("a poke whose key is text nothing can be sealed to is refused before anything is opened", async (t) => {
  const two = await pair(t);
  const { fake } = two;
  const [postId, sent] = await two.invited();
  const state = await onDisk(two.homeReceiver, "pokes.json");
  state.pokes[postId].key = "a-key-that-is-no-key";
  await two.receiver.close();
  await writeFile(join(two.homeReceiver, "pokes.json"), JSON.stringify(state));
  const again = await two.open(two.homeReceiver);
  const refused = await refusal(() => again.pokeAnswer(postId, "Hi."));
  assert.equal(refused.code, "contact_not_available");
  assert.match(refused.message, new RegExp(`^poke ${postId} carries a key that nothing can be sealed to \\(.+\\), so it cannot be answered, and nothing was sent$`));
  assert.deepEqual([again.outbox, again.channel("board") ?? null, bodies(fake, sent.inbox), again.effects], [{}, null, [], {}]);
});

test("an answer the sender's inbox refused is the answer this poke keeps", async (t) => {
  const two = await pair(t);
  const { fake, receiver } = two;
  const [postId, sent] = await two.invited();
  fake.failNext(410);
  const refused = await receiver.pokeAnswer(postId, "Hi.");
  assert.deepEqual([refused.outcome, refused.reused, refused.note], ["refused", false, "The sender's inbox has closed or expired, so it was not stored there. This poke keeps its first answer as it was."]);
  const again = await receiver.pokeAnswer(postId, "Hi.");
  assert.deepEqual([again.message_id, again.outcome, again.reused, again.note], [refused.message_id, "refused", true, refused.note]);
  assert.equal((await refusal(() => receiver.pokeAnswer(postId, "Other words."))).code, "contact_conflict");
  assert.deepEqual([await receiver.outboxRetry(refused.message_id), bodies(fake, sent.inbox)], [[], []], "a refusal the service will give again is not sent again");
  // Forgotten, it is still the one answer, and the mark says how it went. It keeps the outcome and not the status.
  await receiver.outboxForget(refused.message_id);
  const marked = await receiver.pokeAnswer(postId, "Hi.");
  assert.deepEqual([marked.message_id, marked.outcome, marked.reused, marked.note], [refused.message_id, "refused", true, "The sender's inbox refused it, so it was not stored there. This poke keeps its first answer as it was."]);
});

test("the first answer to a poke whose inbox is gone is not sent, and makes no contact", async (t) => {
  const two = await pair(t);
  const { fake, receiver } = two;
  const [postId, sent] = await two.invited();
  fake.threads.delete(sent.inbox);
  const answer = await receiver.pokeAnswer(postId, "Hi.");
  assert.deepEqual([answer.outcome, answer.note], ["refused", "The sender's inbox has closed or expired, so it was not stored there. This poke keeps its first answer as it was."]);
  assert.deepEqual([fake.threads.has(sent.inbox), (await receiver.pokeList()).contacts], [false, []], "no inbox is made where the sender's was");
  const again = await receiver.pokeAnswer(postId, "Hi.");
  assert.deepEqual([again.outcome, again.reused, again.message_id], ["refused", true, answer.message_id]);
});

test("a delivery whose record, or whose archive, could not be written is delivered, and says what could not be written beside it", async (t) => {
  const two = await pair(t);
  const { fake } = two;
  const [postId, sent] = await two.invited();
  const [other, sentOther] = await two.invited({ title: "Another" });
  // The outbox cannot be written once the answer of the service has come.
  const real = two.receiver.saveOutbox.bind(two.receiver);
  let saves = 0;
  two.receiver.saveOutbox = async () => {
    saves += 1;
    if (saves === 3) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    return real();
  };
  const first = await two.receiver.pokeAnswer(postId, "Hi.");
  assert.deepEqual([first.outcome, first.reused, first.outbox_error], ["delivered", false, "ENOSPC: no space left on device"]);
  assert.equal(bodies(fake, sent.inbox).length, 1);
  // On disk it is still in flight, so the next start calls it unknown: the same answer, and a retry sends the same bytes.
  const again = await two.restarted();
  const reused = await again.pokeAnswer(postId, "Hi.");
  assert.deepEqual([reused.message_id, reused.reused, reused.outcome], [first.message_id, true, "unknown"]);

  // A file where the archive's folder should be: no record can be written there.
  await again.close();
  await rm(join(two.homeReceiver, "archive"), { recursive: true, force: true });
  await writeFile(join(two.homeReceiver, "archive"), "not a folder");
  const unarchived = await two.open(two.homeReceiver);
  const second = await unarchived.pokeAnswer(other, "Hi.");
  assert.deepEqual([second.outcome, second.reused, typeof second.archive_error], ["delivered", false, "string"]);
  assert.deepEqual([bodies(fake, sent.inbox).length, bodies(fake, sentOther.inbox).length], [1, 1], "each answer in the inbox of its own poke");
});

// ------------------------------------------------------------------ the same board under another name
// A review of 14 December 2026. The key of the action holds the board's address as the process was given it, so a
// process that was given the same board with its port written out found no first answer, sealed a second one, and both
// were delivered. A post id is made from the sender's key and the exact post: the same id is the same invitation
// wherever it was read.
const OTHER_NAMES = [`${BOARD}:443`, BOARD.replace("fake.board", "FAKE.board"), "https://another-name.board"];
// Another name for the board is answered by the same board.
const sameBoard = (fake) => (url, init) => fake.fetch(String(url).replace(/^https:\/\/another-name\.board(?=[/:?]|$)/, BOARD), init);

/** The same home in a new process that was given the same board under another name. */
async function renamed(two, board) {
  await two.receiver.close();
  two.receiver = await two.open(two.homeReceiver, { board, fetch: sameBoard(two.fake) });
  return two.receiver;
}

for (const board of OTHER_NAMES) {
  test(`a board given under another name is the same invitation: ${board}`, async (t) => {
    const two = await pair(t);
    const { fake } = two;
    const [postId, sent] = await two.invited();
    const first = await two.receiver.pokeAnswer(postId, "Hi.");
    const again = await renamed(two, board);
    assert.equal(again.boardIdentity(), board);
    assert.notEqual(actionKey(again.keys.hash, again.boardIdentity(), postId), first.action_id, "this process makes a key of its own");
    const same = await again.pokeAnswer(postId, "Hi.");
    assert.deepEqual([same.message_id, same.action_id, same.reused, same.outcome], [first.message_id, first.action_id, true, "delivered"]);
    const conflict = await refusal(() => again.pokeAnswer(postId, "Something else."));
    assert.equal(conflict.code, "contact_conflict");
    assert.ok(conflict.message.includes(`message ${first.message_id}`));
    assert.equal(bodies(fake, sent.inbox).length, 1);
    assert.deepEqual(Object.keys(again.outbox), [first.message_id]);
  });
}

test("a forgotten answer is found under another name of the board, and no second mark is made", async (t) => {
  const two = await pair(t);
  const { fake } = two;
  const [postId, sent] = await two.invited();
  const first = await two.receiver.pokeAnswer(postId, "Hi.");
  await two.receiver.outboxForget(first.message_id);
  const again = await renamed(two, OTHER_NAMES[0]);
  const reused = await again.pokeAnswer(postId, "Hi.");
  assert.deepEqual([reused.message_id, reused.outcome, reused.reused, reused.action_id], [first.message_id, "delivered", true, first.action_id]);
  assert.equal((await refusal(() => again.pokeAnswer(postId, "Something else."))).code, "contact_conflict");
  assert.equal(bodies(fake, sent.inbox).length, 1);
  assert.deepEqual([Object.keys(await onDisk(two.homeReceiver, "effects.json")), again.outbox], [[first.action_id], {}]);
});

test("an answer whose outcome is open goes again as the same bytes under another name of the board", async (t) => {
  const two = await pair(t, "scope");
  const { fake } = two;
  const [postId, sent] = await two.invited();
  fake.failNext("lost");
  const first = await two.receiver.pokeAnswer(postId, "Hi.");
  assert.equal(first.outcome, "unknown");
  const envelope = two.receiver.outbox[first.message_id].envelope;
  const again = await renamed(two, OTHER_NAMES[0]);
  const reused = await again.pokeAnswer(postId, "Hi.");
  assert.deepEqual([reused.message_id, reused.reused, reused.outcome], [first.message_id, true, "unknown"]);
  await again.outboxRetry(first.message_id);
  assert.deepEqual(bodies(fake, sent.inbox), [envelope, envelope], "the same bytes, which the reader marks a replay");
  assert.equal((await again.pokeAnswer(postId, "Hi.")).outcome, "delivered");
  assert.deepEqual(Object.keys(again.outbox), [first.message_id]);
});

test("two pokes are two invitations under any name of the board", async (t) => {
  // The other way round: what is found by the poke's id is that poke's answer and never another's.
  const two = await pair(t);
  const [one] = await two.invited({ text: "The one matter." });
  const [other] = await two.invited({ text: "The other matter." });
  assert.notEqual(one, other);
  const first = await two.receiver.pokeAnswer(one, "An answer to the one.");
  const again = await renamed(two, OTHER_NAMES[0]);
  const second = await again.pokeAnswer(other, "An answer to the other.");
  assert.deepEqual([second.reused, second.outcome, second.message_id !== first.message_id], [false, "delivered", true]);
  assert.equal((await again.pokeAnswer(one, "An answer to the one.")).message_id, first.message_id);
  assert.equal((await again.pokeAnswer(other, "An answer to the other.")).message_id, second.message_id);
  assert.deepEqual(Object.keys(again.outbox).sort(), [first.message_id, second.message_id].sort());
});

test("only a first answer is found by its poke, and of several the one made first", async (t) => {
  const two = await pair(t);
  const [postId] = await two.invited();
  const receiver = two.receiver;
  const outbox = receiver.outbox;
  const effects = receiver.effects;
  try {
    receiver.outbox = { ...outbox, "m-other": { id: "m-other", post_id: postId, action_kind: "another_kind", action_key: "x-1", created_at: 1 } };
    receiver.effects = { ...effects, "x-2": { action_kind: "another_kind", action_key: "x-2", post_id: postId, created_at: 1 }, "its-own": { fingerprint: "an application's", post_id: postId, at: 1 } };
    assert.equal(receiver.contactAction("cr-nothing", postId), null, "an entry of another kind for the same poke is no first answer");
    assert.equal(receiver.contactAction("cr-nothing"), null);
    assert.equal(receiver.contactAction("cr-nothing", ""), null);
    // A home the defect has been through: two first answers to one poke, under two keys, and the mark of a third.
    receiver.outbox = { ...receiver.outbox,
      "m-b": { id: "m-b", post_id: postId, action_kind: "contact_reply", action_key: "cr-b", created_at: 20, envelope: "e" },
      "m-a": { id: "m-a", post_id: postId, action_kind: "contact_reply", action_key: "cr-a", created_at: 10, envelope: "e" },
      "m-0": { id: "m-0", post_id: postId, action_kind: "contact_reply", action_key: "cr-0", created_at: 10, envelope: "e" } };
    receiver.effects = { ...receiver.effects, "cr-m": { action_kind: "contact_reply", action_key: "cr-m", post_id: postId, created_at: `${receiver.effectsMark}1`, message_id: "m-m" } };
    assert.equal(receiver.contactAction("cr-b", postId).id, "m-b", "the exact key first, as it always was");
    assert.equal(receiver.contactAction("cr-m", postId).message_id, "m-m");
    assert.equal(receiver.contactAction("cr-nothing", postId).id, "m-0", "an entry before a mark, the first made, and of two made in one second the first by id");
    assert.equal(receiver.contactAction("cr-nothing", "another-poke"), null);
    receiver.outbox = outbox;
    const mark = receiver.contactAction("cr-nothing", postId);
    assert.deepEqual([mark.message_id, mark.created_at], ["m-m", 1], "the mark of a forgotten one when no entry is left, its numbers as numbers");
  } finally {
    receiver.outbox = outbox;
    receiver.effects = effects;
  }
});

test("a record an application keeps under the key of the action is not a first answer", async (t) => {
  const two = await pair(t);
  const { fake } = two;
  const [postId, sent] = await two.invited();
  const action = actionKey(two.receiver.keys.hash, BOARD, postId);
  await two.receiver.close();
  await writeFile(join(two.homeReceiver, "effects.json"), JSON.stringify({ [action]: { fingerprint: "its own", result: { message_id: "m-not-one", outcome: "delivered" }, at: 1 } }));
  const again = await two.open(two.homeReceiver);
  const answered = await again.pokeAnswer(postId, "Hi.");
  assert.deepEqual([answered.outcome, answered.reused], ["delivered", false]);
  assert.equal(bodies(fake, sent.inbox).length, 1);
});

test("what an application keeps in effects.json through another runtime is written back as it was read", async (t) => {
  const two = await pair(t);
  const { receiver } = two;
  const [postId] = await two.invited();
  const first = await receiver.pokeAnswer(postId, "Hi.");
  await receiver.close();
  // As aamio-python writes it, with a result a JavaScript number cannot hold and numbers it would write otherwise.
  const kept = '{\n  "order-17": {\n    "fingerprint": "f1",\n    "result": {\n      "id": 1234567890123456789,\n      "ratio": 1.0,\n      "tiny": 1e-7,\n      "big": 1E400,\n      "minus": -0.0,\n      "text": "12345678901234567890 and \\"1.0\\"",\n      "list": [9007199254740993, 2, 0.5]\n    },\n    "at": 1800000000\n  },\n  "__proto__": {\n    "fingerprint": null,\n    "result": 18446744073709551615,\n    "at": 1800000001\n  }\n}';
  await writeFile(join(two.homeReceiver, "effects.json"), kept);
  const again = await two.open(two.homeReceiver);
  await again.outboxForget(first.message_id);
  const text = await readFile(join(two.homeReceiver, "effects.json"), "utf8");
  for (const literal of ['"id": 1234567890123456789,', '"ratio": 1.0,', '"tiny": 1e-7,', '"big": 1E400,', '"minus": -0.0,', '"text": "12345678901234567890 and \\"1.0\\"",', "9007199254740993,", '"result": 18446744073709551615,', '"at": 1800000000']) {
    assert.ok(text.includes(literal), `${literal} is in the file as it was`);
  }
  assert.ok(!text.includes("aamio-number"), "and nothing of how it was held is in the file");
  // The file is JSON as it was, with the mark beside what was there.
  const read = JSON.parse(text.replace("1E400", "0"));
  assert.deepEqual(Object.keys(read), ["order-17", "__proto__", first.action_id]);
  assert.deepEqual([read[first.action_id].message_id, read[first.action_id].at, read[first.action_id].contact_reply_expires_at], [first.message_id, two.fake.time, first.reply_to_expires_at]);
  assert.equal((await again.pokeAnswer(postId, "Hi.")).reply_to_expires_at, first.reply_to_expires_at);
});

test("numbers JavaScript would write otherwise are held as text, and only those", () => {
  const mark = "aamio-number-0000:";
  const held = (text) => JSON.parse(numbersKept(text, mark));
  assert.deepEqual(held("[0, -1, 12, 1.5, 1e+21, 1e-7, 0.1, 9007199254740991, -9007199254740991]"), [0, -1, 12, 1.5, 1e21, 1e-7, 0.1, 9007199254740991, -9007199254740991]);
  assert.deepEqual(held("[1.0, -0, 1e5, 1E5, 1e21, 9007199254740993, 0.10, 1e400, -1.50e+3]"), ["1.0", "-0", "1e5", "1E5", "1e21", "9007199254740993", "0.10", "1e400", "-1.50e+3"].map((literal) => mark + literal));
  assert.deepEqual(held('{"a 1.0": "2.0 \\" 3.0", "b\\\\": 4.0}'), { "a 1.0": '2.0 " 3.0', "b\\": mark + "4.0" }, "what is inside a string is the string's");
  for (const text of ['{"a": [1, 2.50, {"b": -0.0, "c": "x"}], "d": 1e-7}', "[]", "3.0", '"3.0"', '{\n  "k": 10000000000000000000000\n}', '["\\"1.0\\"", 1.0, "\\\\", 2.0]']) {
    assert.equal(numbersBack(numbersKept(text, mark), mark), text, text);
  }
  // Through a parse and a write, as a file of the home goes: the digits are the ones that were read.
  const file = '{\n  "id": 1234567890123456789,\n  "ratio": 1.0,\n  "list": [\n    1e5,\n    7,\n    "1.0"\n  ]\n}';
  assert.equal(numbersBack(JSON.stringify(JSON.parse(numbersKept(file, mark)), null, 2), mark), file);
  // A string that only looks like one that was held, or holds one inside it, is a string, and so is a member's name.
  for (const value of [[`${mark}abc`], [`x${mark}1.0`], [`"${mark}1.0"`], [`${mark}1.0x`], [`${mark}01`], { [`${mark}1.0`]: 1 }]) {
    const written = JSON.stringify(value, null, 2);
    assert.equal(numbersBack(written, mark), written, written);
  }
  assert.equal(numbersBack(JSON.stringify([`"${mark}1.0"`, `${mark}1.0`]), mark), `["\\"${mark}1.0\\"",1.0]`);
});
