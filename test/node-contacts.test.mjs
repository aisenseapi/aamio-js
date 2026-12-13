// The contact: two keys that have knocked and answered, held in each home for at most an hour.
//
// Whoever sends a poke holds a contact for it from then on, and whoever is knocked on holds one from the moment its
// owner's first answer has left. Receiving a poke holds nothing. A contact is written down in the home, since on the
// command line every command is a process of its own, it is counted on the machine's steady clock and held to the
// start of the machine it was made in, a home holds eight of them, and when one is over nothing is left of it: it was
// never a partner. A poke sent with a card goes through the door on the card, and only the key that made the card is
// its contact.
//
// The record, its time, which answer fits and how it is shown are held by contact_vectors.json; here it is the runtime
// that makes, keeps and ends them, against the fake aamio and its board in memory. The tests follow the ones
// aamio-python has for the same thing, since a home is shared.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initIdentity } from "../src/node-identity.js";
import { NodeRuntime } from "../src/node-runtime.js";
import { CONTACT_FIELDS, CONTACTS_MOST } from "../src/node-contact.js";
import { BOARD, FakeAamio } from "./fake-aamio.mjs";

const HOST = "https://fake.aamio";
const NOTE = "A contact invitation. An answer comes to your board inbox, which read shows, and the conversation goes on from the reply address it gives.";

/** The three clocks a contact is held to, in the test's hands: the calendar clock, the steady clock and the name of this start of the machine. */
class Clock {
  constructor(boot = "boot-1", fake = null) {
    Object.assign(this, { wall: 1797000000, steady: 5000, boot, fake, passed: 0 });
  }

  hold(runtime) {
    runtime.contactClock = () => [this.wall, this.steady, this.boot];
    return runtime;
  }

  pass(seconds) {
    this.wall += seconds;
    this.steady += seconds;
    // And the fake service's clock with them, which the runtime reads its calendar from, in whole seconds as the service
    // counts them: what the service says an address has left moves as the test's time does.
    if (this.fake !== null) {
      const before = Math.floor(this.passed);
      this.passed += seconds;
      this.fake.time += Math.floor(this.passed) - before;
    }
  }
}

const prefixOf = (runtime) => runtime.keys.hash.slice(0, 8);
const onDisk = async (home) => JSON.parse(await readFile(join(home, "contacts.json"), "utf8"));
const notes = async (runtime, state) => (await runtime.attentionTaken()).filter((note) => note.state === state);
const texts = async (runtime) => (await runtime.read()).map((entry) => entry.body.text);
const refusal = async (act) => {
  try {
    await act();
  } catch (error) {
    return error;
  }
  assert.fail("it was not refused");
};

/** Two homes, a sender and a receiver, with the clocks in the test's hands, and where the poke goes. */
async function pair(t, place = "open", { boot = "boot-1", partners = false } = {}) {
  const fake = new FakeAamio();
  const clock = new Clock(boot, fake);
  const root = await mkdtemp(join(tmpdir(), "aamio-node-contacts-"));
  const opened = [];
  t.after(async () => {
    for (const runtime of opened) await runtime.close();
    await rm(root, { recursive: true, force: true });
  });
  const open = async (name, held = clock) => {
    const home = join(root, name);
    if (!existsSync(home)) await initIdentity(home);
    const runtime = await NodeRuntime.open({ home, host: HOST, board: BOARD, fetch: (url, init) => fake.fetch(url, init), clock: () => fake.time });
    opened.push(runtime);
    return held.hold(runtime);
  };
  const made = { fake, clock, root, open, sender: await open("sender"), receiver: await open("receiver") };
  if (partners) {
    await made.sender.partnerAdd("receiver", made.receiver.keys.public);
    await made.receiver.partnerAdd("sender", made.sender.keys.public);
  }
  let asked = { to: prefixOf(made.receiver) };
  if (place === "scope") {
    await made.receiver.scopeNew("team");
    await made.sender.scopeAdd("team", { key: made.receiver.scopeKey("team").key });
    asked.scope = "team";
  } else if (place === "door") {
    await made.receiver.scopeNew("support");
    await made.receiver.pokeDoor("support");
    await made.sender.scopeAdd("support", { address: made.receiver.scopeNamed("support").address });
    asked = { door: "support" };
  }
  made.receive = async () => assert.equal((await made.receiver.pokes.readOnce(0))[0], 200);
  made.invited = async (words = {}) => {
    const sent = await made.sender.pokeSend({ ...asked, ...words });
    await made.receive();
    return [sent.post.id, sent];
  };
  // The same home after its process stopped and started again, on the clocks given.
  made.restarted = async (name, held = clock) => {
    await made[name].close();
    made[name] = await open(name, held);
    return made[name];
  };
  return made;
}

for (const place of ["open", "scope", "door"]) {
  test(`whoever knocks holds a contact, and whoever answers holds one from the answer: ${place}`, async (t) => {
    const two = await pair(t, place);
    const { clock, sender, receiver, root } = two;
    const [postId, sent] = await two.invited();
    const prefix = place === "door" ? null : prefixOf(receiver);
    assert.deepEqual(sent.contact, { id: postId, role: "knocker", state: "waiting", hash_prefix: prefix, key: null, w: null, lan: null, via: [], card: false, ends_in: 3600 });
    assert.ok(!("contact_note" in sent));
    assert.deepEqual([await sender.contactList(), (await sender.pokeList()).contacts], [[sent.contact], [sent.contact]]);
    assert.deepEqual([await receiver.contactList(), (await receiver.pokeList()).contacts], [[], []], "receiving a poke, and listing it, holds nothing");
    assert.ok(!existsSync(join(root, "receiver", "contacts.json")));

    clock.pass(60);
    const answer = await receiver.pokeAnswer(postId, "Hi.");
    assert.deepEqual([answer.outcome, "contact_note" in answer, "contact" in answer], ["delivered", false, false]);
    const theirs = { id: postId, role: "answerer", state: "open", hash_prefix: prefixOf(sender), key: sender.keys.public, w: sent.inbox, lan: null, via: [], card: false, ends_in: 3540 };
    assert.deepEqual([await receiver.contactList(), (await receiver.pokeList()).contacts], [[theirs], [theirs]], "as long as the poke's inbox takes writes");
    assert.deepEqual(await sender.contactList(), [{ ...sent.contact, ends_in: 3540 }], "and the knocker's from the poke, with no answer read yet: the two end together");
    // Each was opened for the hour a thread can have: the poke's inbox with the poke, and the answer's with the answer.
    const [poked, replied] = [two.fake.threads.get(sent.inbox), two.fake.threads.get(answer.reply_to)];
    assert.deepEqual([poked.expire_at - poked.created_at, replied.expire_at - two.fake.time], [3600, 3600]);

    clock.pass(40);
    assert.deepEqual(await texts(sender), ["Hi."]);
    const ours = { id: postId, role: "knocker", state: "open", hash_prefix: prefixOf(receiver), key: receiver.keys.public, w: answer.reply_to, lan: null, via: [], card: false, ends_in: 3500 };
    assert.deepEqual(await sender.contactList(), [ours]);
    const [said, ...more] = await notes(sender, "contact_open");
    assert.deepEqual([more, said.channel], [[], "contact " + postId]);
    assert.equal(said.what, `Poke ${postId} was answered by the key with prefix ${prefixOf(receiver)}. You are in contact for 3500 more seconds, at the reply address ${answer.reply_to}.`);
    const kept = (await onDisk(join(root, "sender"))).contacts[0];
    assert.deepEqual([kept.key, kept.w], [receiver.keys.public, answer.reply_to], "what the answer brought is written down as well");
    // Another message from the same key that names the poke opens nothing a second time, and the hour does not begin again.
    clock.pass(100);
    await receiver.client.send(sent.inbox, { post: postId, reply_to: answer.reply_to, text: "And one more thing." }, { sign: true, encryptTo: sender.keys.public });
    assert.deepEqual(await texts(sender), ["And one more thing."]);
    assert.deepEqual([await notes(sender, "contact_open"), await sender.contactList()], [[], [{ ...ours, ends_in: 3400 }]]);
    const again = await two.restarted("sender");
    assert.deepEqual(await again.contactList(), [{ ...ours, ends_in: 3400 }], "and the next process holds it as it was opened");

    // Written down in each home, in the fields and the order every runtime writes them. And no partner came of it.
    for (const [name, role, ttl] of [["sender", "knocker", 3600], ["receiver", "answerer", 3540]]) {
      const file = await onDisk(join(root, name));
      assert.deepEqual([Object.keys(file), file.version, file.contacts.map((one) => Object.keys(one))], [["version", "contacts"], 1, [CONTACT_FIELDS]]);
      assert.deepEqual([file.contacts[0].id, file.contacts[0].role, file.contacts[0].boot, file.contacts[0].ttl], [postId, role, "boot-1", ttl]);
      assert.deepEqual([two[name].partnerList().length, existsSync(join(root, name, "partners.json"))], [0, false]);
    }
  });
}

test("a contact ends on the steady clock, and nothing is left of it", async (t) => {
  const two = await pair(t);
  const { clock, sender, receiver, root } = two;
  const [postId] = await two.invited();
  await receiver.pokeAnswer(postId, "Hi.");
  clock.pass(3599.5);
  assert.deepEqual([...(await sender.contactList()), ...(await receiver.contactList())].map((one) => one.ends_in), [1, 1]);
  clock.pass(0.5);
  for (const name of ["sender", "receiver"]) {
    assert.deepEqual([await two[name].contactList(), (await two[name].pokeList()).contacts], [[], []]);
    assert.deepEqual(await onDisk(join(root, name)), { version: 1, contacts: [] }, "it is out of the file as well, with the key and the address it held");
  }
  assert.ok(!(await readFile(join(root, "receiver", "contacts.json"), "utf8")).includes(sender.keys.public));
});

test("a contact is held by the next process, and never by another start of the machine", async (t) => {
  const two = await pair(t);
  const { clock, root } = two;
  const [postId] = await two.invited();
  await two.receiver.pokeAnswer(postId, "Hi.");
  clock.pass(600);
  const again = await two.restarted("receiver");
  assert.deepEqual((await again.contactList()).map((one) => [one.id, one.role, one.state, one.ends_in]), [[postId, "answerer", "open", 3000]], "the next command is a new process");
  // The same words again are the same answer, and the contact it made goes on from where it was.
  assert.equal((await again.pokeAnswer(postId, "Hi.")).reused, true);
  assert.deepEqual((await again.contactList()).map((one) => one.ends_in), [3000]);
  const other = Object.assign(new Clock("boot-2"), { wall: clock.wall, steady: clock.steady });
  const fresh = await two.restarted("receiver", other);
  assert.deepEqual(await fresh.contactList(), [], "another start of the machine, by the name the machine gives it");
  assert.deepEqual(await onDisk(join(root, "receiver")), { version: 1, contacts: [] });
});

for (const [what, boot, change] of [
  ["the steady clock began again", null, (clock) => { clock.steady = 12; }],
  ["the calendar clock was set two hours forward", null, (clock) => { clock.wall += 7200; }],
  ["the calendar clock was set two hours back", null, (clock) => { clock.wall -= 7200; }],
  ["a machine with no clock of its own came up again a day later", "boot-1", (clock) => { clock.steady += 30; clock.boot = "boot-2"; }],
]) {
  test(`clocks that do not fit the record end the contact: ${what}`, async (t) => {
    const two = await pair(t, "open", { boot });
    await two.invited();
    assert.equal((await two.sender.contactList()).length, 1);
    two.clock.pass(30);
    change(two.clock);
    assert.deepEqual(await (await two.restarted("sender")).contactList(), [], what);
  });
}

test("a home holds eight contacts, and says so when it is full", async (t) => {
  const two = await pair(t);
  const { fake, clock, sender, receiver } = two;
  const ids = [];
  for (let number = 0; number < CONTACTS_MOST; number++) {
    clock.pass(10);
    const [postId, sent] = await two.invited({ text: `number ${number}` });
    ids.push(postId);
    assert.equal(sent.contact.id, postId);
  }
  assert.deepEqual((await sender.contactList()).map((one) => one.id), ids, "oldest first");

  // The ninth poke goes as a poke always went, with no contact held for it, and says so.
  clock.pass(10);
  const [ninth, sent] = await two.invited({ text: "the ninth" });
  assert.deepEqual([sent.contact, sent.contact_note], [null, "8 contacts are live in this home, which is the most it holds, so no contact is held for this one: what needs a contact waits until one "
    + "of them ends, the first in 3520 seconds. The poke is on the board, and its answer is read as before."]);
  assert.deepEqual([fake.posts.size, (await sender.contactList()).map((one) => one.id)], [9, ids]);

  // Whoever is knocked on answers all nine, as it always could: eight contacts, and the ninth answer says why it has none.
  for (const postId of ids) assert.ok(!("contact_note" in (await receiver.pokeAnswer(postId, "Hi."))));
  const answer = await receiver.pokeAnswer(ninth, "Hi.");
  assert.deepEqual([answer.outcome, answer.contact_note], ["delivered", "8 contacts are live in this home, which is the most it holds, so no contact is held for this one: what needs a contact "
    + "waits until one of them ends, the first in 3520 seconds. The answer went as before, and the conversation goes on from the reply address in it."]);
  assert.deepEqual((await receiver.contactList()).map((one) => one.id), ids);
  assert.deepEqual((await sender.read()).map((entry) => entry.body.post).sort(), [...ids, ninth].sort(), "and all nine answers are read, each from its poke's inbox");

  // A poke sent with a card is sent to be in contact: with no room for one, nothing is posted.
  await receiver.scopeNew("door");
  await receiver.pokeDoor("door");
  const card = await receiver.scopeCard("door");
  const full = await refusal(() => sender.pokeSend({ card: card.card, proof: card.proof }));
  assert.deepEqual([full.code, full.message.includes("Nothing was posted"), fake.posts.size], ["contacts_full", true, 9]);

  // When the oldest is over there is room for one, with a card that is good then.
  clock.pass(3600 - 80);
  assert.deepEqual((await sender.contactList()).map((one) => one.id), ids.slice(1));
  const later = await receiver.scopeCard("door");
  const knocked = await sender.pokeSend({ card: later.card, proof: later.proof });
  assert.deepEqual([knocked.contact.card, (await sender.contactList()).length], [true, CONTACTS_MOST]);
});

test("a poke sent with a card goes through its door, and only the key on it is the contact", async (t) => {
  const two = await pair(t);
  const { fake, sender, receiver } = two;
  const made = await receiver.scopeNew("stue");
  await receiver.pokeDoor("stue");
  const card = await receiver.scopeCard("stue", { name: "stue-tv" });
  const sent = await sender.pokeSend({ card: card.card, proof: card.proof, text: "From the card." });
  const postId = sent.post.id;
  const prefix = prefixOf(receiver);
  assert.deepEqual(sent.poke, { card: { address: made.address, key: receiver.keys.public, hash_prefix: prefix, name: "stue-tv", via: [] }, note: NOTE });
  assert.deepEqual(sent.contact, { id: postId, role: "knocker", state: "waiting", hash_prefix: prefix, key: receiver.keys.public, w: null, lan: null, via: [], card: true, ends_in: 3600 });
  const [post, ...others] = [...fake.posts.values()];
  assert.deepEqual([others, post.scope, post.tags, post.kind, post.text], [[], made.address, ["poke." + prefix], "need", "From the card."]);
  assert.deepEqual(sender.scopeList().map((one) => one.name), [], "the scope on a card is posted to and never held");

  await two.receive();
  const [poke] = (await receiver.pokeList()).pokes;
  assert.deepEqual([poke.id, poke.contact.origins], [postId, [{ kind: "door", name: "stue" }]]);

  // Whoever read the poke could answer it. An answer signed by another key than the card's is handed over as any
  // message is, and is not the contact.
  const other = await two.open("other");
  await other.client.send(sent.inbox, { post: postId, reply_to: "a".repeat(20), text: "I read the door too." }, { sign: true, encryptTo: sender.keys.public });
  assert.deepEqual(await texts(sender), ["I read the door too."]);
  const [mismatch, ...none] = await notes(sender, "contact_mismatch");
  assert.deepEqual(none, []);
  assert.equal(mismatch.what, `A message on board names poke ${postId}, and it is signed by another key than the one this contact is with. It is handed over as any message from `
    + "that key is, and it is not the answer the contact waits for.");
  assert.deepEqual(await sender.contactList(), [sent.contact], "the contact still waits, for the key on the card");

  const answer = await receiver.pokeAnswer(postId, "Hi from the living room.");
  assert.deepEqual(await texts(sender), ["Hi from the living room."]);
  assert.deepEqual(await sender.contactList(), [{ ...sent.contact, state: "open", w: answer.reply_to }]);
  const [said] = await notes(sender, "contact_open");
  assert.equal(said.what, `Poke ${postId} was answered by the key with prefix ${prefix}, the key its card named. You are in contact for 3600 more seconds, at the reply address ${answer.reply_to}.`);
});

test("a card for a scope that is no door is knocked on as well", async (t) => {
  // The poke carries the tag of the key on the card, so it is a poke in a scope its owner reads whether the scope is
  // marked as a door or not.
  const two = await pair(t);
  await two.receiver.scopeNew("team");
  const card = await two.receiver.scopeCard("team");
  const sent = await two.sender.pokeSend({ card: card.card, proof: card.proof });
  await two.receive();
  const [poke] = (await two.receiver.pokeList()).pokes;
  assert.deepEqual([poke.id, poke.contact.origins], [sent.post.id, [{ kind: "scope", name: "team" }]]);
  assert.equal((await two.receiver.pokeAnswer(poke.id, "Hi.")).outcome, "delivered");
});

for (const [what, code] of [
  ["no proof", "card_unverified"], ["the proof of another card", "card_invalid_proof"], ["a card changed on the way", "card_invalid_proof"],
  ["a card that has ended", "card_expired"], ["text that is no card", "invalid_card"], ["this home's own card", "invalid_poke"],
  ["a card and a recipient", "invalid_poke"], ["a card and a door", "invalid_poke"], ["a proof and no card", "invalid_poke"],
]) {
  test(`a card that is not good posts nothing: ${what}`, async (t) => {
    const two = await pair(t, "door");
    const { fake, sender, receiver } = two;
    await receiver.scopeNew("stue");
    const { card, proof } = await receiver.scopeCard("stue", { name: "door" });
    const another = await receiver.scopeCard("stue", { name: "other" });
    const brief = await receiver.scopeCard("stue", { validFor: 60 });
    await sender.scopeNew("mine");
    const own = await sender.scopeCard("mine");
    const given = {
      "no proof": { card },
      "the proof of another card": { card, proof: another.proof },
      "a card changed on the way": { card: card.replace("n=door", "n=dooq"), proof },
      "a card that has ended": { card: brief.card, proof: brief.proof },
      "text that is no card": { card: "aamio:scope/short", proof },
      "this home's own card": { card: own.card, proof: own.proof },
      "a card and a recipient": { card, proof, to: prefixOf(receiver) },
      "a card and a door": { card, proof, door: "support" },
      "a proof and no card": { proof, to: prefixOf(receiver) },
    }[what];
    if (what === "a card that has ended") fake.time += 60;
    const refused = await refusal(() => sender.pokeSend(given));
    assert.equal(refused.code, code, refused.message);
    assert.deepEqual([fake.posts.size, sender.channel("board") ?? null, await sender.contactList()], [0, null, []], "nothing was posted, opened or held");
    // And the card as it was made is knocked on.
    assert.equal((await sender.pokeSend({ card: another.card, proof: another.proof })).contact.key, receiver.keys.public);
  });
}

test("a poke to a partner expects the partner's key, and one to a prefix a key with it", async (t) => {
  const known = await pair(t, "open", { partners: true });
  const byName = await known.sender.pokeSend({ to: "receiver" });
  assert.deepEqual([byName.contact.hash_prefix, byName.contact.key, byName.contact.state], [prefixOf(known.receiver), known.receiver.keys.public, "waiting"]);
  const record = (await onDisk(join(known.root, "sender"))).contacts[0];
  assert.deepEqual([record.expect, record.w], [{ key: known.receiver.keys.public }, null], "who may answer, and nobody has yet");

  const two = await pair(t);
  const [postId] = await two.invited();
  assert.deepEqual((await onDisk(join(two.root, "sender"))).contacts[0].expect, { prefix: prefixOf(two.receiver) });
  // A key with another prefix answers a poke that was for a prefix: handed over, and not the contact.
  const other = await two.open("other");
  await other.boardAnswer(postId, { text: "Not the one." });
  assert.equal((await two.sender.read()).length, 1);
  const [said] = await notes(two.sender, "contact_mismatch");
  assert.ok(said.what.includes("it is signed by a key with another prefix than the one the poke was for"));
  assert.equal((await two.sender.contactList())[0].state, "waiting");
});

test("a retry that sends a first answer makes the contact the answer would have", async (t) => {
  const two = await pair(t, "scope");
  const { clock, sender, receiver } = two;
  const [postId, sent] = await two.invited();
  const real = receiver.saveOutbox.bind(receiver);
  let saves = 0;
  // The first write is the entry written down. The second is the attempt counted, before the post.
  receiver.saveOutbox = async () => {
    saves += 1;
    if (saves === 2) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    return real();
  };
  assert.equal((await refusal(() => receiver.pokeAnswer(postId, "Hi."))).code, "not_sent");
  receiver.saveOutbox = real;
  const [entry] = Object.values(receiver.outbox);
  assert.deepEqual([entry.status, await receiver.contactList()], ["stopped", []], "an answer that has not left is no contact yet");
  clock.pass(120);
  assert.deepEqual((await receiver.outboxRetry(entry.id)).map((row) => row.status), ["delivered"]);
  assert.deepEqual((await receiver.contactList()).map((one) => [one.id, one.role, one.key, one.w, one.ends_in]), [[postId, "answerer", sender.keys.public, sent.inbox, 3480]],
    "made when it left, for as long as the poke's inbox takes writes then");
});

test("an answer stopped at a gate is no contact until it has left", async (t) => {
  const two = await pair(t);
  const { receiver, root } = two;
  const [postId, sent] = await two.invited();
  receiver.client.gates.set(sent.inbox, { require: { pow: { bits: 18, covers: 1 } } });
  receiver.workBudget = 0.000001;
  const stopped = await receiver.pokeAnswer(postId, "Hi.");
  assert.deepEqual([stopped.outcome, "contact_note" in stopped, await receiver.contactList()], ["never_sent", false, []], "nothing has left, so nobody is in contact");
  assert.ok(!existsSync(join(root, "receiver", "contacts.json")));
  receiver.workBudget = null;
  assert.deepEqual((await receiver.outboxRetry(stopped.message_id)).map((row) => row.status), ["delivered"]);
  assert.deepEqual((await receiver.contactList()).map((one) => one.id), [postId]);
});

test("a poke has an inbox of its own for the hour, whatever the home holds", async (t) => {
  // A held board inbox with fifty minutes left was taken for the poke, and the contact outlived it by ten: every step to
  // the knocker in those minutes was refused (a review of 12 December 2026).
  const two = await pair(t);
  const { fake, clock, sender, receiver } = two;
  const held = await sender.ensureBoardInbox(3000);
  assert.equal(held.expire_at, fake.time + 3060);
  clock.pass(60);
  const [, sent] = await two.invited();
  assert.ok(sent.inbox !== held.w);
  assert.deepEqual([fake.threads.get(sent.inbox).expire_at, sent.contact.ends_in], [fake.time + 3600, 3600]);
  assert.deepEqual([sender.channel("board").w, held.label.startsWith("board-")], [sent.inbox, true], "the one held before is read until it ends");
  // And a second poke has one of its own as well.
  clock.pass(10);
  const other = await sender.pokeSend({ to: prefixOf(receiver), text: "And one more." });
  assert.ok(![held.w, sent.inbox].includes(other.inbox));
  assert.equal(other.contact.ends_in, 3600);
});

test("whoever answers late is in contact only as long as the poke's inbox takes writes", async (t) => {
  // Answered after 25 minutes, the contact of the one who answered had an hour from the answer, and its steps to the
  // knocker were refused once the poke's inbox ended, half an hour before the contact did. And an inbox the answerer
  // held was given as the reply address, which could end before the knocker's contact.
  const two = await pair(t);
  const { fake, clock, sender, receiver } = two;
  const held = await receiver.ensureBoardInbox(3000);
  const [postId, sent] = await two.invited();
  clock.pass(1500);
  const answer = await receiver.pokeAnswer(postId, "Hi.");
  assert.deepEqual([answer.outcome, answer.reply_to !== held.w], ["delivered", true]);
  const now = fake.time;
  assert.equal(fake.threads.get(answer.reply_to).expire_at, now + 3600, "the answer's inbox is opened for the hour");
  const [theirs] = await receiver.contactList();
  assert.equal(theirs.ends_in, 2100);
  assert.ok(now + theirs.ends_in <= fake.threads.get(sent.inbox).expire_at, "no longer than the poke's inbox");
  await sender.read();
  const [ours] = await sender.contactList();
  assert.deepEqual([ours.state, ours.w, ours.ends_in], ["open", answer.reply_to, 2100], "and the two end together");
  assert.ok(now + ours.ends_in <= fake.threads.get(answer.reply_to).expire_at, "no longer than the answer's inbox");
  assert.equal(receiver.outbox[answer.message_id].w_seconds_left, 2100, "what the service said when it took the answer");
  clock.pass(2100);
  assert.deepEqual([await sender.contactList(), await receiver.contactList()], [[], []]);
});

test("a poke's contact lasts no longer than the inbox the service gave it", async (t) => {
  // A service that gives a thread less than the hour asked for is believed, and the contact is counted from what it
  // said, from before the inbox was asked for.
  const two = await pair(t);
  const { fake, clock, sender, receiver } = two;
  const thread = fake.thread.bind(fake);
  fake.thread = (w, options) => thread(w, { ...options, ttl: Math.min(options.ttl, 1800) });
  const [, sent] = await two.invited();
  const inbox = fake.threads.get(sent.inbox);
  assert.deepEqual([inbox.expire_at - inbox.created_at, sent.contact.ends_in], [1800, 1800]);
  assert.ok(sent.post.expire_at <= inbox.expire_at, "and the poke gives way to it");
  // Time that passes while the poke is posted is time the inbox has had.
  fake.thread = thread;
  const post = sender.client.board.post.bind(sender.client.board);
  sender.client.board.post = async (...asked) => {
    clock.pass(5);
    return post(...asked);
  };
  assert.equal((await sender.pokeSend({ to: prefixOf(receiver), text: "And one more." })).contact.ends_in, 3595);
  // A poke asked to live the hour goes with the one inbox it opened.
  sender.client.board.post = post;
  const before = fake.threads.size;
  const longest = await sender.pokeSend({ to: prefixOf(receiver), text: "The hour.", ttl: 3600 });
  assert.deepEqual([fake.threads.size, longest.contact.ends_in], [before + 1, 3600]);
});

test("a poke and its answer open their own inbox also when the machine's clock is behind the service's", async (t) => {
  // An inbox held with an hour left on the service's clock has more than an hour on a calendar clock that is behind it,
  // and would have been taken for the poke and the answer as one that would do.
  const two = await pair(t);
  const { fake, sender, receiver } = two;
  for (const runtime of [sender, receiver]) runtime.clock = () => fake.time - 10;
  const held = [await sender.ensureBoardInbox(3540), await receiver.ensureBoardInbox(3540)];
  const [postId, sent] = await two.invited();
  const answer = await receiver.pokeAnswer(postId, "Hi.");
  assert.deepEqual([answer.outcome, sent.inbox !== held[0].w, answer.reply_to !== held[1].w], ["delivered", true, true]);
});

test("an answer the inbox refused is no contact", async (t) => {
  const two = await pair(t);
  const [postId] = await two.invited();
  two.fake.failNext(403);
  assert.equal((await two.receiver.pokeAnswer(postId, "Hi.")).outcome, "refused");
  assert.deepEqual(await two.receiver.contactList(), []);
});

test("an answer sent again is the same contact, and its hour does not begin again", async (t) => {
  const two = await pair(t);
  const { fake, clock, receiver, root } = two;
  const [postId] = await two.invited();
  fake.failNext("lost");
  const answer = await receiver.pokeAnswer(postId, "Hi.");
  // With no word from the service on how long the poke's inbox has left, it has what the poke has at the least.
  assert.deepEqual([answer.outcome, (await receiver.contactList()).map((one) => one.ends_in)], ["unknown", [1800]], "it may be with them, so they are in contact");
  clock.pass(100);
  assert.deepEqual((await receiver.outboxRetry(answer.message_id)).map((row) => row.status), ["delivered"]);
  assert.deepEqual((await receiver.contactList()).map((one) => [one.id, one.ends_in]), [[postId, 1700]]);
  assert.equal((await onDisk(join(root, "receiver"))).contacts.length, 1);
});

test("a readable message that names the poke is not the contact's answer", async (t) => {
  // A first answer is sealed. What anyone could have written in the clear opens nothing, also through a door, where
  // whoever answers first is the contact.
  const two = await pair(t, "door");
  const { sender, receiver } = two;
  const [postId, sent] = await two.invited();
  await receiver.client.send(sent.inbox, { post: postId, reply_to: "a".repeat(20), text: "in the clear" }, { sign: true });
  const [entry] = await sender.read();
  assert.deepEqual([entry.verified, entry.encrypted, entry.body.post], [true, false, postId]);
  assert.deepEqual([await sender.contactList(), await notes(sender, "contact_open")], [[sent.contact], []]);
  assert.equal((await receiver.pokeAnswer(postId, "Hi.")).outcome, "delivered");
  await sender.read();
  assert.deepEqual([(await sender.contactList())[0].state, (await notes(sender, "contact_open")).length], ["open", 1]);
});

test("damaged contacts.json stays unchanged when a board poke goes without a contact", async (t) => {
  const two = await pair(t);
  await two.invited();
  const path = join(two.root, "sender", "contacts.json");
  // The first is the record that is live, under a name where the list goes: the contacts are a list, or there are none.
  const named = Buffer.from(JSON.stringify({ version: 1, contacts: { x: (await onDisk(join(two.root, "sender"))).contacts[0] } }));
  for (const broken of [named, Buffer.from("{not json"), Buffer.from("[1, 2]"), Buffer.from('{"version": 1, "contacts": {"a": 1}}'), Buffer.from('{"version": 1, "contacts": [7, "x", null, {"id": 5}]}'), Buffer.from([0xff, 0xfe])]) {
    await two.sender.close();
    await writeFile(path, broken);
    const again = await two.restarted("sender");
    assert.deepEqual([await again.contactList(), (await again.pokeList()).contacts], [[], []]);
  }
  const again = await two.sender.pokeSend({ to: prefixOf(two.receiver), text: "once more" });
  assert.equal(again.contact, null);
  assert.match(again.contact_note, /contacts.json could not be read/);
  assert.deepEqual(await readFile(path), Buffer.from([0xff, 0xfe]));
  await two.receiver.scopeNew("door");
  await two.receiver.pokeDoor("door");
  const { card, proof } = await two.receiver.scopeCard("door");
  const before = two.fake.posts.size;
  for (const over of [null, "lan"]) {
    await assert.rejects(two.sender.pokeSend({ card, proof, over }), { code: "state_unreadable" });
  }
  assert.equal(two.fake.posts.size, before);
  assert.deepEqual(await readFile(path), Buffer.from([0xff, 0xfe]));
});

test("an unreadable contacts path leaves the board answer available without overwriting contacts", async (t) => {
  const two = await pair(t);
  await mkdir(join(two.root, "receiver", "contacts.json"));
  const [postId] = await two.invited();
  const answer = await two.receiver.pokeAnswer(postId, "Hi.");
  assert.equal(answer.outcome, "delivered");
  assert.match(answer.contact_note, /contacts.json could not be read/);
  assert.deepEqual(await two.receiver.contactList(), []);
  assert.equal((await two.receiver.pokeAnswer(postId, "Hi.")).reused, true);
});

test("a LAN knock expiring in save gives no callback and the next can still be taken", async (t) => {
  const { sender, receiver, clock } = await pair(t);
  receiver.clock = () => clock.wall;
  const pokes = receiver.pokes;
  const called = [];
  const take = (id, age) => pokes.takeKnock({
    id, key: sender.keys.public, reach: "lan:127.0.0.1:1234", title: "hi", text: "hello",
    came: clock.wall - age, expire_at: clock.wall - age + 60, steady: clock.steady - age, boot: clock.boot,
  }, "door", "hall", clock.wall, (one) => called.push(one.id));
  const save = pokes.save.bind(pokes);
  pokes.save = async (state, now) => {
    clock.steady += 1.1;
    return save(state, now);
  };
  assert.equal(await take("first", 59), false);
  // Retained for the contact's door, but no longer a live invitation.
  await receiver.contactHold("held", "answerer", "", { key: sender.keys.public, lan: "lan:127.0.0.1:1234" });
  assert.equal(await take("held", 59), false);
  assert.ok(await pokes.record("held", false));
  assert.equal(await pokes.record("held"), null);
  assert.equal(await take("next", 0), true);
  assert.deepEqual(called, ["next"]);
  assert.deepEqual((await pokes.taken()).map((one) => one.id), ["next"]);
  assert.deepEqual(await pokes.taken(), []);
});

test("taken omits an invitation retained solely for a contact when it expires during save", async (t) => {
  const { sender, receiver, clock } = await pair(t);
  receiver.clock = () => clock.wall;
  const pokes = receiver.pokes;
  await receiver.contactHold("held", "answerer", "", { key: sender.keys.public, lan: "lan:127.0.0.1:1234" });
  assert.ok(await pokes.takeKnock({
    id: "held", key: sender.keys.public, reach: "lan:127.0.0.1:1234", title: "hi", text: "hello",
    came: clock.wall - 59, expire_at: clock.wall + 1, steady: clock.steady - 59, boot: clock.boot,
  }, "door", "hall", clock.wall));
  const save = pokes.save.bind(pokes);
  pokes.save = async (state, now) => {
    clock.steady += 1.1;
    return save(state, now);
  };
  assert.deepEqual(await pokes.taken(), []);
  assert.ok(await pokes.record("held", false));
  assert.equal(await pokes.record("held"), null);
});

test("two LAN listenings stay in arrival order when the calendar moves back", async (t) => {
  const { sender, receiver, clock } = await pair(t);
  receiver.clock = () => clock.wall;
  const pokes = receiver.pokes;
  const take = (id) => pokes.takeKnock({
    id, key: sender.keys.public, reach: "lan:127.0.0.1:1234", title: "hi", text: "hello",
    came: clock.wall, expire_at: clock.wall + 120, steady: clock.steady, boot: clock.boot,
  }, "door", "hall", clock.wall);
  assert.equal(await take("z"), true);
  clock.pass(5);
  clock.wall -= 600;
  assert.equal(await take("b"), true);
  assert.equal(await take("a"), true);
  for (const list of [await pokes.live(), await pokes.taken()]) {
    assert.deepEqual(list.map((one) => one.id), ["z", "a", "b"]);
    assert.deepEqual(list.map((one) => one.expire_at - clock.wall), [115, 120, 120]);
  }
  assert.deepEqual(await pokes.taken(), []);
});

test("contacts.json that cannot be written costs no poke and no answer", async (t) => {
  const two = await pair(t);
  // The file was read successfully. A write failure alone may still leave a contact in memory.
  for (const runtime of [two.sender, two.receiver]) {
    const save = runtime.saveJson.bind(runtime);
    runtime.saveJson = async (file, value) => {
      if (file === "contacts.json") throw Object.assign(new Error("full"), { code: "ENOSPC" });
      return save(file, value);
    };
  }
  const [postId, sent] = await two.invited();
  assert.deepEqual([sent.contact.id, two.fake.posts.size], [postId, 1], "held by this process, and the poke is on the board");
  assert.deepEqual([(await two.receiver.pokeAnswer(postId, "Hi.")).outcome, (await two.receiver.contactList()).length], ["delivered", 1]);
  const [said] = await notes(two.sender, "not_saved");
  assert.ok(said.channel === "contacts" && said.what.startsWith("contacts.json could not be written ("), said.what);
});

test("an answer that opens a contact is not taken while contacts.json cannot be written", async (t) => {
  // Opened in memory alone, the contact was lost to the next process, which took the answer's bytes for a replay and
  // never opened it (a review of 12 December 2026). The read stops before the answer, and the next read takes it.
  const two = await pair(t);
  const [postId] = await two.invited();
  assert.equal((await two.receiver.pokeAnswer(postId, "Hi.")).outcome, "delivered");
  two.sender.contactsKeep = async () => {
    throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
  };
  const held = [await texts(two.sender), (await two.sender.contactList()).map((one) => one.state), (await notes(two.sender, "contact_unsaved")).length];
  delete two.sender.contactsKeep;
  const sender = await two.restarted("sender");
  const came = (await sender.read()).map((entry) => entry.body.post);
  assert.deepEqual(held, [[], ["waiting"], 1]);
  assert.deepEqual([came, (await sender.contactList())[0].state], [[postId], "open"]);
});

test("a contact just made has its whole hour, whatever the steady clock reads", async (t) => {
  // A machine's steady clock reads no whole thousandths of a second. Kept rounded, the record was ahead of the clock
  // half of the time, and the contact that had just been made had no time left.
  const two = await pair(t);
  two.clock.steady = 439304.19961;
  const [postId, sent] = await two.invited();
  assert.deepEqual([sent.contact.ends_in, (await two.sender.contactList()).map((one) => one.ends_in)], [3600, [3600]]);
  assert.equal((await onDisk(join(two.root, "sender"))).contacts[0].steady, 439304.19961);
  assert.ok(!("contact_note" in (await two.receiver.pokeAnswer(postId, "Hi."))));
  assert.deepEqual([(await two.receiver.contactList()).map((one) => one.ends_in), (await onDisk(join(two.root, "receiver"))).contacts[0].steady], [[3600], 439304.19961]);
});

test("a read never fails because a contact could not be looked at", async (t) => {
  // Whatever goes wrong where the contacts are kept costs the contact, never the message.
  const two = await pair(t);
  const { sender, receiver, clock } = two;
  const [postId, sent] = await two.invited();
  await receiver.pokeAnswer(postId, "Hi.");
  sender.contactClock = () => { throw new RangeError("the clock could not be read"); };
  assert.deepEqual(await texts(sender), ["Hi."], "the message is handed over all the same");
  const [said, ...more] = await notes(sender, "contact_failed");
  assert.deepEqual([more, said.channel, said.what], [[], "contacts", "The contacts of this home could not be looked at for message 1 on board (RangeError). The message is handed over as it is, and no contact was opened by it."]);
  clock.hold(sender);
  assert.deepEqual(await sender.contactList(), [sent.contact], "and the contact is as it was, still waiting");
});
