// Pairing: two keys in contact become partners, when each owner has said the six digits the other side shows.
//
// The steps, the code and what each side makes of a step are held by pair_vectors.json. Here it is the runtime that
// keeps the pairing with its contact, sends and reads the steps, takes each owner's word and writes the partner,
// against the fake aamio and its board in memory. The tests follow the ones aamio-python has for the same thing, since
// the two sides of a pairing may run any two of the runtimes, and a home is shared.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { Keys } from "../src/aamio.js";
import { initIdentity } from "../src/node-identity.js";
import { serveMcp } from "../src/node-mcp.js";
import { MAX_PARTNERS, NodeRuntime, outboxOutcome } from "../src/node-runtime.js";
import { CONTACT_FIELDS } from "../src/node-contact.js";
import { PAIR_FIELDS, PAIR_TEXT, pairCode, pairCommitment } from "../src/node-pair.js";
import { BOARD, FakeAamio } from "./fake-aamio.mjs";
import { serveFake } from "./serve-fake.mjs";

const HOST = "https://fake.aamio";
const NEW_NAME = "a new partner's name is 1 to 32 letters, digits, dots, dashes and underscores, starting with a letter or a digit. "
  + "A name that is in the address book already stays as it is, and is given exactly to replace its key";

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
const onDisk = async (runtime) => JSON.parse(await readFile(join(runtime.home, "contacts.json"), "utf8"));
const kept = async (runtime, postId) => (await onDisk(runtime)).contacts.find((one) => one.id === postId).pair;
const notes = async (runtime, state) => (await runtime.attentionTaken()).filter((note) => note.state === state);
/** The steps of a pairing a read hands over, as whoever reads the messages sees them. */
const steps = async (runtime) => (await runtime.read()).filter((entry) => entry.body.data && typeof entry.body.data === "object" && "aamio_pair" in entry.body.data).map((entry) => entry.body.data.aamio_pair);
const taken = async (runtime) => (await steps(runtime)).map((one) => one.taken);
const refusal = async (act) => {
  try {
    await act();
  } catch (error) {
    return error;
  }
  assert.fail("it was not refused");
};
const code = async (act) => (await refusal(act)).code;

/** Two homes, a sender and a receiver, with the clocks in the test's hands. */
async function pair(t) {
  const fake = new FakeAamio();
  const clock = new Clock("boot-1", fake);
  const root = await mkdtemp(join(tmpdir(), "aamio-node-pairing-"));
  const opened = [];
  t.after(async () => {
    for (const runtime of opened) await runtime.close();
    await rm(root, { recursive: true, force: true });
  });
  const open = async (name) => {
    const home = join(root, name);
    if (!existsSync(home)) await initIdentity(home);
    const runtime = await NodeRuntime.open({ home, host: HOST, board: BOARD, fetch: (url, init) => fake.fetch(url, init), clock: () => fake.time });
    opened.push(runtime);
    return clock.hold(runtime);
  };
  const made = { fake, clock, root, open, sender: await open("sender"), receiver: await open("receiver") };
  made.receive = async () => assert.equal((await made.receiver.pokes.readOnce(0))[0], 200);
  // The same home after its process stopped and started again.
  made.restarted = async (name) => {
    await made[name].close();
    made[name] = await open(name);
    return made[name];
  };
  return made;
}

/** Two homes in contact: the sender knocked, the receiver answered, and the sender has read the answer. */
async function inContact(t, knock = null, { answerAfter = 0 } = {}) {
  const two = await pair(t);
  const sent = await two.sender.pokeSend(knock === null ? { to: prefixOf(two.receiver) } : await knock(two));
  await two.receive();
  two.postId = sent.post.id;
  two.sent = sent;
  if (answerAfter) two.clock.pass(answerAfter);
  two.answer = await two.receiver.pokeAnswer(two.postId, "Hi.");
  await two.sender.read();
  await two.sender.attentionTaken();
  return two;
}

/** Two in contact with the six digits known on both sides. */
async function toTheCode(t, starter = "knocker", answerAfter = 0) {
  const two = await inContact(t, null, { answerAfter });
  const [first, second] = starter === "knocker" ? [two.sender, two.receiver] : [two.receiver, two.sender];
  assert.equal((await first.pokePair(two.postId)).did, "asked");
  assert.deepEqual(await taken(second), ["asked"]);
  assert.equal((await second.pokePair(two.postId)).did, "joined");
  assert.deepEqual(await taken(first), ["answered"]);
  two.code = (await first.pokePair(two.postId)).contact.pair.code;
  assert.deepEqual(await taken(second), ["code"]);
  for (const runtime of [first, second]) await runtime.attentionTaken();
  return two;
}

/** A step written straight at the other side's board inbox, sealed and signed, as any client could write it. */
const stepFrom = (two, from, step) => {
  const [sender, recipient, w] = from === "receiver" ? [two.receiver, two.sender, two.sent.inbox] : [two.sender, two.receiver, two.answer.reply_to];
  return sender.client.send(w, { from: prefixOf(sender), text: PAIR_TEXT, data: { aamio_pair: { v: 1, ...step } } }, { sign: true, encryptTo: recipient.keys.public });
};

const NOT_BEGUN = { state: "invited", started_by: "you", code: null, you: null, they: null, name: null, bound: null, why: null };

test("two in contact become partners when both owners say the digits the other side shows", async (t) => {
  const two = await inContact(t);
  const { sender: knocker, receiver: answerer, postId, fake } = two;

  // The one who starts is A: its number is locked in a commitment before the other side shows its own.
  const asked = await knocker.pokePair(postId);
  assert.deepEqual([asked.did, asked.contact.pair, "outbox" in asked], ["asked", NOT_BEGUN, false]);
  assert.equal(asked.note, `You asked to become partners. Nothing more happens until they join: a read brings their number in, and aamio poke pair ${postId} then shows the six digits.`);
  const mine = await kept(knocker, postId);
  assert.deepEqual(Object.keys(mine), PAIR_FIELDS);
  assert.deepEqual([mine.role, mine.commit, mine.mine.length, mine.out.step], ["a", pairCommitment(postId, knocker.keys.public, answerer.keys.public, mine.mine), 32, "commit"]);
  assert.ok(Object.hasOwn(knocker.outbox, mine.out.id));
  assert.deepEqual(Object.keys((await onDisk(knocker)).contacts[0]), [...CONTACT_FIELDS, "pair"], "the pairing is kept with its contact, after the fields a contact has");
  const waiting = await knocker.pokePair(postId);
  assert.deepEqual([waiting.did, waiting.contact.pair.state], ["nothing", "invited"], "asked again it waits, and sends nothing");

  // A read on the other side takes the step and sends nothing: joining is its owner's to do.
  const [came, ...rest] = await steps(answerer);
  assert.deepEqual([came, rest], [{ id: postId, step: "commit", taken: "asked", note: `They ask to become partners. aamio poke pair ${postId} joins, and nothing is sent before you do.` }, []]);
  const [said, ...more] = await notes(answerer, "pair_asked");
  assert.deepEqual([said.channel, said.what, more], ["contact " + postId, `Pairing with the contact ${postId}: ${came.note}`, []]);
  assert.deepEqual(await steps(knocker), [], "nothing went back, and the one waiting sent nothing more");
  assert.deepEqual([(await kept(answerer, postId)).state, (await kept(answerer, postId)).mine, (await answerer.pokeList()).contacts[0].pair.state], ["asked", null, "asked"]);
  const joined = await answerer.pokePair(postId);
  assert.deepEqual([joined.did, joined.contact.pair.state, joined.contact.pair.started_by], ["joined", "joined", "them"]);
  assert.equal(joined.note, `You joined. A read brings their number in, and aamio poke pair ${postId} then shows the six digits.`);

  // A has their number, shows its own, and knows the six digits. B knows them when it has checked the number against the commitment.
  assert.deepEqual([await taken(knocker), (await notes(knocker, "pair_step")).length], [["answered"], 1]);
  const shown = await knocker.pokePair(postId);
  const theirs = (await kept(answerer, postId)).mine;
  const digits = pairCode(postId, knocker.keys.public, answerer.keys.public, mine.mine, theirs);
  assert.deepEqual([shown.did, shown.contact.pair.state, shown.contact.pair.code], ["showed", "code", digits]);
  assert.equal(shown.note, `This side shows ${digits}. Get the six digits the other side shows by a way you trust, side by side or read aloud, and never in a message through this contact. `
    + `When they are the same: aamio poke pair ${postId} --code DIGITS --name NAME, with their digits and the name you want them under. `
    + `When they differ, somebody may stand between you: aamio poke pair ${postId} --no ends it, and nobody is added.`);
  assert.deepEqual(await taken(answerer), ["code"]);
  const seen = await answerer.pokePair(postId);
  assert.deepEqual([seen.did, seen.contact.pair.code], ["nothing", digits], "both sides show the same six digits");

  // Each owner says the digits the other side shows. Nobody is a partner before both have.
  const yes = await knocker.pokePair(postId, { code: digits, name: "kari" });
  assert.deepEqual([yes.did, yes.contact.pair.you, yes.contact.pair.state, knocker.partners], ["said_yes", "yes", "code", []]);
  assert.equal(yes.note, "You have said yes. When their yes has come, which a read brings in, kari is written as your partner.");
  assert.equal((await knocker.pokePair(postId, { code: digits, name: "kari" })).did, "nothing", "said again it is the same yes");
  assert.deepEqual([await taken(answerer), answerer.partners], [["heard_yes"], []], "their yes alone writes nobody");
  const done = await answerer.pokePair(postId, { code: digits.slice(0, 3) + " " + digits.slice(3), name: "ola" });
  assert.deepEqual([done.did, done.contact.pair], ["said_yes", { state: "done", started_by: "them", code: null, you: "yes", they: "yes", name: "ola", bound: null, why: null }]);
  assert.deepEqual(answerer.partnerList(), [{ name: "ola", key: knocker.keys.public, hash_prefix: prefixOf(knocker) }]);
  assert.equal(done.note, "ola is your partner now, in the address book. The contact ends at its time, and the partner stays.");
  assert.deepEqual(knocker.partners, [], "and the one who said yes first waits for the other one's");
  assert.deepEqual(await taken(knocker), ["agreed"]);
  assert.deepEqual(knocker.partnerList(), [{ name: "kari", key: answerer.keys.public, hash_prefix: prefixOf(answerer) }], "written as the read ended");
  const [told, ...others] = await notes(knocker, "pair_done");
  assert.deepEqual([told.what, others], [`The contact ${postId} is your partner now, as kari in the address book.`, []]);
  assert.deepEqual([(await kept(knocker, postId)).state, (await kept(answerer, postId)).state], ["done", "done"]);
  assert.deepEqual((await knocker.pokeList()).contacts[0].pair, { state: "done", started_by: "you", code: null, you: "yes", they: "yes", name: "kari", bound: null, why: null });
  // The partners write to each other by name from here, as any partners do: the inbox of each names the other's key.
  for (const [runtime, other] of [[knocker, answerer], [answerer, knocker]]) {
    assert.ok(fake.threads.get(runtime.channel("inbox").w).allow.includes(other.keys.public));
  }
  // And the contact goes on to its end, with its one pairing behind it.
  assert.deepEqual([(await knocker.pokePair(postId)).did, await taken(answerer)], ["nothing", []]);
});

test("the one who was knocked on can start, and the keys are counted with the starter's first", async (t) => {
  const two = await toTheCode(t, "answerer");
  const { sender, receiver, postId, code: digits } = two;
  const [mine, theirs] = [await kept(receiver, postId), await kept(sender, postId)];
  assert.deepEqual([mine.role, theirs.role], ["a", "b"]);
  assert.equal(digits, pairCode(postId, receiver.keys.public, sender.keys.public, mine.mine, theirs.mine), "the one who started first, whoever knocked");
  assert.deepEqual([theirs.code, mine.code], [digits, digits]);
  assert.equal((await sender.pokePair(postId, { code: digits, name: "kari" })).did, "said_yes");
  assert.deepEqual(await taken(receiver), ["heard_yes"]);
  assert.equal((await receiver.pokePair(postId, { code: digits, name: "ola" })).contact.pair.state, "done");
  assert.deepEqual(await taken(sender), ["agreed"]);
  assert.deepEqual([sender.partners.map((p) => p.name), receiver.partners.map((p) => p.name)], [["kari"], ["ola"]]);
});

test("when both start at once, the key that sorts first stays and the other gives way", async (t) => {
  const two = await inContact(t);
  const { postId } = two;
  assert.deepEqual([(await two.sender.pokePair(postId)).did, (await two.receiver.pokePair(postId)).did], ["asked", "asked"]);
  const [stays, yields] = [two.sender, two.receiver].sort((a, b) => (a.keys.public < b.keys.public ? -1 : 1));
  const locked = (await kept(yields, postId)).mine;
  const [held] = await steps(stays);
  assert.deepEqual([held.taken, held.note], ["kept", "Both of you asked at once, and their side gives way. Nothing is to be done until their number comes."]);
  assert.deepEqual([(await kept(stays, postId)).state, await notes(stays, "pair_asked")], ["invited", []]);
  const [gave] = await steps(yields);
  assert.deepEqual([gave.taken, gave.note], ["gave_way", `Both of you asked at once, and this side gives way: aamio poke pair ${postId} joins theirs.`]);
  const after = await kept(yields, postId);
  assert.deepEqual([after.role, after.state, after.mine, after.commit, after.out], ["b", "asked", null, (await kept(stays, postId)).commit, null], "its own number is forgotten: nobody saw it");
  assert.equal((await yields.pokePair(postId)).did, "joined");
  assert.notEqual((await kept(yields, postId)).mine, locked, "and it answers with a number of its own");
  assert.deepEqual(await taken(stays), ["answered"]);
  const digits = (await stays.pokePair(postId)).contact.pair.code;
  assert.deepEqual([await taken(yields), (await yields.pokePair(postId)).contact.pair.code], [["code"], digits]);
  assert.equal(digits, pairCode(postId, stays.keys.public, yields.keys.public, (await kept(stays, postId)).mine, (await kept(yields, postId)).mine));
});

test("a no ends the pairing on both sides, and the contact takes no new one", async (t) => {
  const two = await toTheCode(t);
  const { sender, receiver, postId, code: digits } = two;
  const said = await receiver.pokePair(postId, { refuse: true });
  assert.deepEqual([said.did, said.contact.pair], ["said_no", { state: "over", started_by: "them", code: null, you: "no", they: null, name: null, bound: null, why: "refused_here" }]);
  assert.equal(said.note, "You said no, so the pairing is over and nobody was added. This contact takes no new one: a new pairing needs a new poke.");
  const [came] = await steps(sender);
  assert.deepEqual([came.taken, came.note], ["refused", "They said no, so the pairing is over and nobody is added. This contact takes no new one: a new pairing needs a new poke."]);
  assert.equal((await notes(sender, "pair_over")).length, 1);
  const theirs = await kept(sender, postId);
  assert.deepEqual([theirs.state, theirs.why, theirs.heard], ["over", "refused_there", "no"]);

  // One pairing for each contact: asked again nothing is sent, the digits say nothing any more, and a new commitment is not taken.
  for (const runtime of [sender, receiver]) {
    const again = await runtime.pokePair(postId);
    assert.deepEqual([again.did, again.contact.pair.state], ["nothing", "over"]);
    assert.deepEqual([(await runtime.pokePair(postId, { code: digits, name: "kari" })).did, (await runtime.pokePair(postId, { refuse: true })).did], ["nothing", "nothing"]);
  }
  assert.equal((await sender.pokePair(postId)).note, "They said no, so the pairing is over and nobody was added. This contact takes no new one: a new pairing needs a new poke.");
  assert.deepEqual([await steps(sender), await steps(receiver)], [[], []]);
  await stepFrom(two, "sender", { id: postId, step: "commit", commit: "ab".repeat(32) });
  const [late] = await steps(receiver);
  assert.deepEqual([late.taken, late.note], ["over", "The pairing with this contact is over, so this changes nothing."]);
  assert.deepEqual([sender.partners, receiver.partners, (await sender.contactList())[0].state], [[], [], "open"], "the contact goes on to its end, as a contact");
});

test("digits that are not this side's say nothing, and the right ones can still be said", async (t) => {
  const two = await toTheCode(t);
  const { sender, receiver, postId, code: digits } = two;
  const other = String((Number(digits) + 1) % 1000000).padStart(6, "0");
  const refused = await refusal(() => sender.pokePair(postId, { code: other, name: "kari" }));
  assert.equal(refused.code, "pair_code_differs");
  assert.equal(refused.message, "those are not the six digits this side shows, so nothing was said. If they were typed wrong, give them again. If the other side really shows other "
    + `digits than this side, somebody may stand between you: aamio poke pair ${postId} --no ends it, and nobody is added`);
  assert.deepEqual([(await kept(sender, postId)).said, await steps(receiver)], [null, []], "nothing was said, and nothing went");
  assert.equal((await sender.pokePair(postId, { code: digits, name: "kari" })).did, "said_yes");
});

test("what poke pair refuses before anything is begun", async (t) => {
  const two = await inContact(t);
  const { sender: knocker, receiver, postId } = two;
  assert.equal(await code(() => knocker.pokePair("0".repeat(32))), "contact_not_found");
  // Counted in characters, as aamio-python and aamio-php count it: 200 of them outside the first plane are 400 units of
  // a JavaScript string, and an id still (a review of 12 December 2026).
  assert.equal(await code(() => knocker.pokePair(String.fromCodePoint(0x1d51e).repeat(200))), "contact_not_found");
  for (const bad of ["", 7, null, undefined, "x".repeat(257), "half \ud83d"]) assert.equal(await code(() => knocker.pokePair(bad)), "invalid_pair", String(bad));
  for (const bad of ["12345", "1234567", "abcdef", 123456, "12 34", ""]) assert.equal(await code(() => knocker.pokePair(postId, { code: bad })), "invalid_pair", String(bad));
  assert.equal(await code(() => knocker.pokePair(postId, { name: "kari" })), "invalid_pair", "a name is given with the code");
  assert.equal(await code(() => knocker.pokePair(postId, { refuse: true, code: "123456" })), "invalid_pair");
  assert.equal(await code(() => knocker.pokePair(postId, { refuse: "yes" })), "invalid_pair");
  assert.equal(await code(() => knocker.pokePair(postId, { refuse: true })), "pair_not_begun");
  assert.equal(await code(() => knocker.pokePair(postId, { code: "123456" })), "pair_no_code", "there are no digits before both numbers are out");
  assert.deepEqual(["pair" in (await onDisk(knocker)).contacts[0], await steps(receiver)], [false, []], "and none of it began a pairing");
  await knocker.pokePair(postId);
  assert.equal(await code(() => knocker.pokePair(postId, { code: "123456" })), "pair_no_code", "nor while this side waits for their number");
  assert.deepEqual([await taken(receiver), await code(() => receiver.pokePair(postId, { code: "123456" }))], [["asked"], "pair_no_code"]);
});

test("a poke that has not been answered is nobody to pair with", async (t) => {
  const two = await pair(t);
  const sent = await two.sender.pokeSend({ to: prefixOf(two.receiver) });
  await two.receive();
  const refused = await refusal(() => two.sender.pokePair(sent.post.id));
  assert.equal(refused.code, "pair_not_open");
  assert.match(refused.message, /has not been answered yet/);
  assert.equal(await code(() => two.receiver.pokePair(sent.post.id)), "contact_not_found", "and whoever received it holds no contact before it answers");
});

test("the name of the partner is the owner's, and never takes another partner's", async (t) => {
  const two = await toTheCode(t);
  const { sender, receiver: answerer, postId, code: digits } = two;
  const other = Keys.generate().public;
  await answerer.partnerAdd("ola", other);
  for (const bad of ["Ola Nordmann", "x".repeat(33), "-ola", "ola!", "_ola", "tab\there"]) {
    const refused = await refusal(() => answerer.pokePair(postId, { code: digits, name: bad }));
    assert.deepEqual([refused.code, refused.message], ["invalid_name", NEW_NAME], bad);
  }
  assert.equal(await code(() => answerer.pokePair(postId, { code: digits })), "pair_name_needed", "nothing names them here: no card, and no entry in the address book");
  const takenName = await refusal(() => answerer.pokePair(postId, { code: digits, name: "ola" }));
  assert.deepEqual([takenName.code, takenName.message], ["pair_name_taken", "ola is in the address book with another key, and a pairing never takes a name from a partner. Give another name"]);
  assert.deepEqual([(await kept(answerer, postId)).said, await steps(sender)], [null, []], "none of them was a yes");
  assert.equal((await answerer.pokePair(postId, { code: digits, name: "K\u00e5re.2" })).contact.pair.name, "K\u00e5re.2", "letters are letters in every alphabet");
  assert.deepEqual(answerer.partners.map((p) => [p.name, p.key]), [["ola", other]], "and nobody is added by one yes");
});

/** The address book as full as it may be, of partners who are nobody here. */
const fill = (runtime) => { runtime.partnersFile = Array.from({ length: MAX_PARTNERS }, (_, number) => ({ name: `p${number}`, key: Keys.generate().public })); };

test("a full address book is said before the yes goes", async (t) => {
  const two = await toTheCode(t);
  const { sender, receiver: answerer, postId, code: digits } = two;
  fill(answerer);
  const refused = await refusal(() => answerer.pokePair(postId, { code: digits, name: "ola" }));
  assert.deepEqual([refused.code, refused.message], ["partners_full", "the address book holds 100 partners, and an inbox names at most 100, so there is no room for this one and nothing was sent. "
    + "Take out one you no longer need with aamio partner remove NAME, then do this again"]);
  assert.equal(await code(async () => answerer.pokePairName(postId, "ola")), "partners_full", "an app that asks the user for the digits hears it before it asks");
  assert.deepEqual([(await kept(answerer, postId)).said, await steps(sender)], [null, []], "so the other side writes no partner this one could not");
  // The key the contact is with is in the book already: the pairing adds nobody.
  answerer.partnersFile[0] = { name: "naboen", key: sender.keys.public };
  assert.equal((await answerer.pokePair(postId, { code: digits })).contact.pair.name, "naboen");
  await sender.pokePair(postId, { code: digits, name: "kari" });
  assert.deepEqual([await taken(answerer), (await kept(answerer, postId)).state, answerer.partners.length], [["agreed"], "done", 100]);
});

test("an address book that filled up after the yes is said, and the partner written when there is room", async (t) => {
  const two = await toTheCode(t);
  const { sender, receiver, postId, code: digits } = two;
  await receiver.pokePair(postId, { code: digits, name: "ola" });
  fill(receiver);
  await sender.pokePair(postId, { code: digits, name: "kari" });
  assert.deepEqual([await taken(receiver), receiver.partners.some((p) => p.name === "ola")], [["agreed"], false]);
  const [told] = await notes(receiver, "pair_not_finished");
  assert.equal(told.what, `Both of you have said yes in the pairing with the contact ${postId}, and the partner could not be written: the address book holds 100 partners, and an inbox names at most 100, `
    + `so ola was not added. Take out one you no longer need with aamio partner remove NAME, then do this again. aamio poke pair ${postId} tries again while the contact lives; `
    + "aamio partner add NAME KEY adds them by hand.");
  await receiver.partnerRemove("p0");
  assert.deepEqual([(await receiver.pokePair(postId)).contact.pair.state, receiver.partners.find((p) => p.name === "ola")?.key], ["done", sender.keys.public]);
});

/** The media two machines have, as their transports' manifests would say them. */
const withTransports = (runtime, names = [["lan", "lan"], ["radio", "bt"]]) => {
  const service = runtime.transportService();
  service.manifests = async () => new Map(names.map(([name, medium]) => [name, { medium }]));
  return service;
};

/** Two in contact over a signed card: the receiver made it, and the sender knocked on it. */
const carded = (t, { via = null, name = "stue-tv", once = false } = {}) => inContact(t, async (two) => {
  two.made = await two.receiver.scopeNew("stue");
  if (via !== null) {
    withTransports(two.sender);
    withTransports(two.receiver).hereForAddons = async () => [{ transport: "lan", medium: "lan", here: ["lan:192.0.2.7:47474"], at: 0 }];
  }
  two.card = await two.receiver.scopeCard("stue", { name, via, once });
  return { card: two.card.card, proof: two.card.proof };
});

/** The whole pairing, the sender first: what each side answered to its yes. */
async function through(two, names = ["kari", "ola"]) {
  const { sender, receiver, postId } = two;
  assert.equal((await sender.pokePair(postId)).did, "asked");
  assert.deepEqual(await taken(receiver), ["asked"]);
  assert.equal((await receiver.pokePair(postId)).did, "joined");
  assert.deepEqual(await taken(sender), ["answered"]);
  const digits = (await sender.pokePair(postId)).contact.pair.code;
  assert.deepEqual(await taken(receiver), ["code"]);
  const first = await sender.pokePair(postId, { code: digits, name: names[0] });
  assert.deepEqual(await taken(receiver), ["heard_yes"]);
  const second = await receiver.pokePair(postId, { code: digits, name: names[1] });
  assert.deepEqual(await taken(sender), ["agreed"]);
  return [first, second];
}

test("the card names the partner when the owner gives no name, and a partner keeps the name it has", async (t) => {
  const two = await carded(t);
  await two.receiver.partnerAdd("gamle-ola", two.sender.keys.public);
  const [first, second] = await through(two, [null, null]);
  assert.equal(first.contact.pair.name, "stue-tv", "the name on the card, which the one who made it chose");
  assert.deepEqual(second.contact.pair, { state: "done", started_by: "them", code: null, you: "yes", they: "yes", name: "gamle-ola", bound: null, why: null });
  assert.deepEqual([two.sender.partners.map((p) => p.name), two.receiver.partners.map((p) => p.name)], [["stue-tv"], ["gamle-ola"]]);
});

test("the medium the card named is bound when both machines have a transport for it", async (t) => {
  const two = await carded(t, { via: ["lan", "internet"], name: null });
  const { sender, receiver, postId } = two;
  assert.deepEqual((await sender.contactList())[0].via, ["lan:192.0.2.7:47474", "internet"]);
  const [, second] = await through(two);
  assert.deepEqual((await kept(sender, postId)).via, ["lan"], "the one who knocked offers what the card named, of what this machine has");
  assert.deepEqual([(await kept(receiver, postId)).via, (await kept(receiver, postId)).their_via], [["lan", "bt"], ["lan"]], "and the other what its machine has, by transport name");
  assert.equal(second.contact.pair.bound, "lan");
  assert.equal(second.note, "ola is your partner now, in the address book, bound to lan: messages to them go over it, and aamio transport unbind takes that back. The contact ends at its time, and the partner stays.");
  const [told] = await notes(sender, "pair_done");
  assert.equal(told.what, `The contact ${postId} is your partner now, as kari in the address book, bound to lan: messages to them go over it, and aamio transport unbind takes that back.`);
  const [theirs, ours] = [sender.transportService().config, receiver.transportService().config];
  assert.deepEqual([theirs.routes(receiver.keys.public), ours.routes(sender.keys.public)], [[{ transport: "lan", profile: "sealed" }], [{ transport: "lan", profile: "sealed" }]]);
  assert.equal(theirs.addresses()[receiver.keys.public].lan.address, "lan:192.0.2.7:47474", "the one who knocked has where the card said its owner is reached");
  assert.ok(!Object.hasOwn(ours.addresses(), sender.keys.public), "and the other side learns it from the first envelope that comes");
  assert.deepEqual([(await kept(sender, postId)).bound, (await sender.pokeList()).contacts[0].pair.bound], ["lan", "lan"]);
});

test("a medium only one of them has is not bound, and the partners go over the internet", async (t) => {
  const two = await carded(t, { via: ["lan"], name: null });
  withTransports(two.sender, [["radio", "bt"]]);
  const [, second] = await through(two);
  assert.deepEqual([(await kept(two.sender, two.postId)).via, second.contact.pair.bound], [[], null]);
  assert.deepEqual([two.sender.transportService().config.bindings(), two.receiver.transportService().config.bindings()], [{}, {}]);
  assert.deepEqual([two.sender.partners.map((p) => p.name), two.receiver.partners.map((p) => p.name)], [["kari"], ["ola"]]);
});

test("a transport that cannot be bound costs the binding and never the partner", async (t) => {
  const two = await carded(t, { via: ["lan"], name: null });
  two.receiver.transportService().config.bind = () => {
    throw Object.assign(new Error("bindings.json could not be replaced"), { code: "not_saved" });
  };
  const [, second] = await through(two);
  assert.deepEqual([second.contact.pair.state, second.contact.pair.bound, two.receiver.partners.map((p) => p.name)], ["done", null, ["ola"]]);
  const [told] = await notes(two.receiver, "pair_done");
  assert.equal(told.what, `The contact ${two.postId} is your partner now, as ola in the address book. ola could not be bound to lan (bindings.json could not be replaced), so messages to them `
    + "go over the internet: aamio transport bind ola lan binds it by hand.");
});

test("a number that is not the one locked ends the pairing, and nobody is added", async (t) => {
  const two = await inContact(t);
  const { sender: knocker, receiver: other, postId } = two;
  // The other side locks one number and shows another: what a side does that wants the digits to come out its way.
  await stepFrom(two, "receiver", { id: postId, step: "commit", commit: pairCommitment(postId, other.keys.public, knocker.keys.public, "11".repeat(16)) });
  assert.deepEqual([await taken(knocker), (await knocker.pokePair(postId)).did], [["asked"], "joined"]);
  await stepFrom(two, "receiver", { id: postId, step: "reveal", number: "22".repeat(16) });
  const [came] = await steps(knocker);
  assert.deepEqual([came.taken, came.note], ["mismatch", "The number they showed is not the one they locked at the start, so the pairing is over and nobody is added. This contact takes no new one."]);
  const held = await kept(knocker, postId);
  assert.deepEqual([held.state, held.why, held.code, held.theirs, (await notes(knocker, "pair_over")).length], ["over", "reveal_mismatch", null, null, 1]);
  assert.match((await knocker.pokePair(postId)).note, /^The number they showed is not the one they locked at the start, so the pairing is over and nobody was added\./);
  await stepFrom(two, "receiver", { id: postId, step: "reveal", number: "11".repeat(16) });
  assert.deepEqual([await taken(knocker), (await kept(knocker, postId)).state, knocker.partners], [["over"], "over", []], "and the number it did lock comes too late");
});

test("a step sent again with other content ends the pairing, and the same again changes nothing", async (t) => {
  let two = await inContact(t);
  let { sender: knocker, receiver: other, postId } = two;
  const commit = pairCommitment(postId, other.keys.public, knocker.keys.public, "11".repeat(16));
  await stepFrom(two, "receiver", { id: postId, step: "commit", commit });
  await stepFrom(two, "receiver", { id: postId, step: "commit", commit });
  const [first, again] = await steps(knocker);
  assert.deepEqual([first.taken, again.taken, again.note], ["asked", "same", "This step came before, and changes nothing."]);
  await stepFrom(two, "receiver", { id: postId, step: "commit", commit: "ab".repeat(32) });
  assert.deepEqual([await taken(knocker), (await kept(knocker, postId)).why, (await notes(knocker, "pair_over")).length], [["changed"], "changed", 1]);

  // And the side that started: it takes the first number, and a second one that differs ends it.
  two = await inContact(t);
  ({ sender: knocker, receiver: other, postId } = two);
  await knocker.pokePair(postId);
  await stepFrom(two, "receiver", { id: postId, step: "number", number: "33".repeat(16) });
  await stepFrom(two, "receiver", { id: postId, step: "number", number: "33".repeat(16) });
  assert.deepEqual([await taken(knocker), (await kept(knocker, postId)).theirs], [["answered", "same"], "33".repeat(16)]);
  await stepFrom(two, "receiver", { id: postId, step: "number", number: "44".repeat(16) });
  assert.deepEqual([await taken(knocker), (await kept(knocker, postId)).state], [["changed"], "over"]);
  assert.match((await knocker.pokePair(postId)).note, /^They sent a step again with other content than the first time/);
});

test("a step that cannot follow changes nothing", async (t) => {
  const two = await inContact(t);
  const { sender: knocker, postId } = two;
  for (const step of [{ step: "number", number: "33".repeat(16) }, { step: "reveal", number: "33".repeat(16) }, { step: "yes", via: [] }, { step: "no" }]) {
    await stepFrom(two, "receiver", { id: postId, ...step });
  }
  assert.deepEqual([await taken(knocker), "pair" in (await onDisk(knocker)).contacts[0]], [["unexpected", "unexpected", "unexpected", "unexpected"], false], "with no pairing begun here, only a commitment begins one");
  await knocker.pokePair(postId);
  for (const step of [{ step: "reveal", number: "33".repeat(16) }, { step: "yes", via: [] }]) await stepFrom(two, "receiver", { id: postId, ...step });
  const [first, second] = await steps(knocker);
  assert.deepEqual([first.taken, second.taken, first.note], ["unexpected", "unexpected", "This step cannot follow where the pairing stands here, so it changes nothing."]);
  assert.deepEqual([(await kept(knocker, postId)).state, (await kept(knocker, postId)).heard], ["invited", null], "a yes before this side's number is out is a yes to nothing");
});

test("only a sealed step from the contact's key for a live contact is taken", async (t) => {
  const two = await inContact(t);
  const { sender: knocker, receiver: other, postId, sent } = two;
  const commit = pairCommitment(postId, other.keys.public, knocker.keys.public, "11".repeat(16));
  const stranger = await two.open("stranger");
  const write = (from, pairing, sealed = true) => from.client.send(sent.inbox, { data: { aamio_pair: pairing } }, { sign: true, ...(sealed ? { encryptTo: knocker.keys.public } : {}) });
  await write(stranger, { v: 1, id: postId, step: "commit", commit });
  await write(other, { v: 1, id: "a".repeat(20), step: "commit", commit });
  await write(other, { v: 2, id: postId, step: "commit", commit });
  await write(other, "commit");
  await write(other, { v: 1, id: postId, step: "commit", commit: "zz" });
  await write(other, { v: 1, id: postId, step: "commit", commit }, false);
  assert.deepEqual(await steps(knocker), [
    { id: postId, step: "commit", taken: "not_the_contact", note: "It is not from the key the contact it names is with, so it changes nothing." },
    { id: "a".repeat(20), step: "commit", taken: "no_contact", note: "It names no live contact of this home, so it changes nothing." },
    { id: postId, step: "commit", taken: "not_read", note: "Not a step of a pairing this version reads (not_this_version), so it changes nothing." },
    { id: null, step: null, taken: "not_read", note: "Not a step of a pairing this version reads (not_an_object), so it changes nothing." },
    { id: postId, step: "commit", taken: "not_read", note: "Not a step of a pairing this version reads (invalid_commit), so it changes nothing." },
    { id: postId, step: "commit", taken: "not_sealed", note: "A step of a pairing is taken only sealed, and this one was not, so it changes nothing." },
  ]);
  assert.deepEqual(["pair" in (await onDisk(knocker)).contacts[0], await notes(knocker, "pair_asked")], [false, []]);

  // The same bytes twice are one step: the second is a replay, whatever it carries.
  const envelope = other.keys.seal(knocker.keys.public, JSON.stringify({ data: { aamio_pair: { v: 1, id: postId, step: "commit", commit } } }));
  for (let turn = 0; turn < 2; turn++) await other.client.send(sent.inbox, envelope, { sign: true });
  const [first, second] = await steps(knocker);
  assert.deepEqual([first.taken, second.taken, second.note], ["asked", "replay", "These bytes came before, so they change nothing."]);
});

test("when the contact ends its pairing ends with it, and nobody is added", async (t) => {
  // Answered ten minutes after the poke: both contacts end with the poke's inbox, and the answer's inbox is read ten
  // minutes longer, so a step can come to a home whose contact is over.
  const two = await toTheCode(t, "knocker", 600);
  const { sender, receiver, postId, code: digits, clock } = two;
  assert.equal((await sender.pokePair(postId, { code: digits, name: "kari" })).did, "said_yes");
  clock.pass(3000);
  assert.deepEqual(await taken(receiver), ["no_contact"], "the yes comes to a home whose contact is over");
  assert.equal(await code(() => receiver.pokePair(postId, { code: digits, name: "ola" })), "contact_not_found");
  assert.equal(await code(() => sender.pokePair(postId)), "contact_not_found");
  assert.deepEqual([sender.partners, receiver.partners], [[], []]);
  for (const runtime of [sender, receiver]) assert.deepEqual(await onDisk(runtime), { version: 1, contacts: [] }, "and nothing is left of the numbers");
});

test("every step can be the work of another process", async (t) => {
  const two = await inContact(t);
  const { postId } = two;
  await two.sender.pokePair(postId);
  await two.restarted("sender");
  assert.deepEqual(await taken(two.receiver), ["asked"]);
  await two.restarted("receiver");
  assert.equal((await two.receiver.pokePair(postId)).did, "joined");
  await two.restarted("receiver");
  assert.deepEqual(await taken(two.sender), ["answered"]);
  await two.restarted("sender");
  const digits = (await two.sender.pokePair(postId)).contact.pair.code;
  await two.restarted("sender");
  assert.equal((await two.sender.pokePair(postId)).contact.pair.code, digits, "the next process shows the same six digits");
  assert.deepEqual(await taken(two.receiver), ["code"]);
  await two.restarted("receiver");
  assert.equal((await two.sender.pokePair(postId, { code: digits, name: "kari" })).did, "said_yes");
  await two.restarted("sender");
  assert.deepEqual(await taken(two.receiver), ["heard_yes"]);
  await two.restarted("receiver");
  assert.equal((await two.receiver.pokePair(postId, { code: digits, name: "ola" })).contact.pair.state, "done");
  assert.deepEqual(await taken(two.sender), ["agreed"]);
  await two.restarted("sender");
  assert.deepEqual([two.sender.partnerList().map((p) => p.name), (await two.sender.pokeList()).contacts[0].pair.state], [["kari"], "done"]);
});

test("a pairing that cannot be written down is not begun, and nothing is sent", async (t) => {
  const two = await inContact(t);
  const { sender, receiver, postId } = two;
  // The file is made a folder: nothing can be put in its place.
  const file = join(sender.home, "contacts.json");
  const was = await readFile(file);
  await rm(file);
  await mkdir(file);
  const refused = await refusal(() => sender.pokePair(postId));
  assert.equal(refused.code, "not_saved");
  assert.match(refused.message, /so nothing was sent and the pairing is as it was/);
  assert.deepEqual([await steps(receiver), "pair" in sender.contacts[0]], [[], false], "on the command line the next command would know nothing of the number");
  await rmdir(file);
  await writeFile(file, was);
  assert.equal((await sender.pokePair(postId)).did, "asked");
  assert.deepEqual(await taken(receiver), ["asked"]);
  // A step of the other side's that cannot be written down is not taken: the read stops before it and says why, and the
  // next read takes it, of this process or the next. Taken in memory alone, it was lost to the next process, since its
  // bytes were a replay from then on (a review of 12 December 2026).
  const theirs = join(receiver.home, "contacts.json");
  const held = await readFile(theirs);
  await rm(theirs);
  await mkdir(theirs);
  await stepFrom(two, "sender", { id: postId, step: "no" });
  assert.deepEqual([await taken(receiver), (await receiver.contactList())[0].pair.state], [[], "asked"]);
  assert.equal((await notes(receiver, "contact_unsaved")).length, 1);
  assert.deepEqual(await taken(receiver), [], "held back as long as it cannot be written");
  await receiver.close();
  await rmdir(theirs);
  await writeFile(theirs, held);
  two.receiver = await two.open("receiver");
  assert.deepEqual([await taken(two.receiver), (await two.receiver.contactList())[0].pair.state], [["refused"], "over"]);
});

test("a step that could not be delivered is in the outbox, and goes again as the same bytes", async (t) => {
  const two = await inContact(t);
  const { sender, receiver, postId, fake } = two;
  fake.failNext("network");
  const failed = await refusal(() => sender.pokePair(postId));
  assert.equal(failed.code, "send_failed");
  const held = await kept(sender, postId);
  assert.deepEqual([held.state, held.out], ["invited", { step: "commit", id: failed.message_id }], "the number is locked, and the step is in the outbox");
  assert.equal((await sender.pokeList()).contacts[0].pair.state, "invited");
  const again = await sender.pokePair(postId);
  assert.deepEqual([again.did, "outbox" in again], ["sent_again", false], "the next poke pair sends the same bytes again");
  assert.deepEqual([(await kept(sender, postId)).commit, (await kept(sender, postId)).out.id], [held.commit, failed.message_id], "no second commitment is made");
  assert.deepEqual([await taken(receiver), (await sender.pokePair(postId)).did], [["asked"], "nothing"]);
  assert.equal(outboxOutcome(sender.outbox[failed.message_id]), "delivered");
});

test("a step written down that never left goes at the next call", async (t) => {
  // The process ended between the two: the number is locked and written down, and no message was made.
  const two = await inContact(t);
  const { sender, receiver, postId } = two;
  const real = sender.sendTo;
  sender.sendTo = async () => {
    throw new Error("the process ended here");
  };
  await assert.rejects(() => sender.pokePair(postId), /the process ended here/);
  sender.sendTo = real;
  const held = await kept(sender, postId);
  assert.deepEqual([held.state, held.out, await steps(receiver)], ["invited", { step: "commit", id: null }, []]);
  const again = await sender.pokePair(postId);
  assert.deepEqual([again.did, (await kept(sender, postId)).commit, (await kept(sender, postId)).out.id !== null], ["sent_again", held.commit, true]);
  const [came] = await steps(receiver);
  assert.deepEqual([came.taken, (await kept(receiver, postId)).commit], ["asked", held.commit], "the same commitment, over the number that was locked");
  assert.equal((await sender.pokePair(postId)).did, "nothing");
});

test("transports that cannot be read cost the binding, and that is said", async (t) => {
  const two = await toTheCode(t);
  two.sender.transportService = () => {
    throw new Error("unreadable");
  };
  const said = await two.sender.pokePair(two.postId, { code: two.code, name: "kari" });
  assert.deepEqual([said.did, (await kept(two.sender, two.postId)).via], ["said_yes", []]);
  assert.deepEqual((await notes(two.sender, "pair_failed")).map((one) => [one.channel, one.what]),
    [["transports", "The transports of this home could not be read (Error), so the pairing offers the internet alone."]]);
});

test("the partner is not written before this side's yes has left", async (t) => {
  const two = await toTheCode(t);
  const { sender, postId, code: digits } = two;
  await sender.pokePair(postId, { code: digits, name: "kari" });
  assert.deepEqual(await taken(two.receiver), ["heard_yes"]);
  two.receiver.sendTo = async () => {
    throw new Error("the network is away");
  };
  await assert.rejects(two.receiver.pokePair(postId, { code: digits, name: "ola" }), /the network is away/);
  const held = await kept(two.receiver, postId);
  assert.deepEqual([held.state, held.said, held.out], ["agreed", "yes", { step: "yes", id: null }]);
  assert.deepEqual([await taken(two.receiver), two.receiver.partnerList(), (await kept(two.receiver, postId)).state], [[], [], "agreed"],
    "a read does not write a partner the other side has heard no yes for");
  assert.deepEqual([await taken(sender), sender.partnerList()], [[], []]);
  await two.restarted("receiver");
  const receiver = two.receiver;
  assert.deepEqual([await taken(receiver), receiver.partnerList(), (await receiver.pokeList()).contacts[0].pair.state], [[], [], "agreed"], "nor does another process");
  const again = await receiver.pokePair(postId);
  assert.deepEqual([again.did, again.contact.pair.state, receiver.partnerList().map((p) => p.name)], ["sent_again", "done", ["ola"]]);
  assert.notEqual((await kept(receiver, postId)).out.id, null);
  assert.deepEqual([await taken(sender), sender.partnerList().map((p) => p.name)], [["agreed"], ["kari"]], "the yes goes at the next call, and both become partners");
});

test("a partner that could not be written is written by the next finish", async (t) => {
  const two = await toTheCode(t);
  const { sender, receiver, postId, code: digits } = two;
  await sender.pokePair(postId, { code: digits, name: "kari" });
  assert.deepEqual(await taken(receiver), ["heard_yes"]);
  // partners.json is made a folder: nothing can be put in its place.
  const file = join(receiver.home, "partners.json");
  const was = existsSync(file) ? await readFile(file) : null;
  if (was !== null) await rm(file);
  await mkdir(file);
  const said = await receiver.pokePair(postId, { code: digits, name: "ola" });
  assert.deepEqual([said.did, said.contact.pair.state, receiver.partners], ["said_yes", "agreed", []]);
  assert.equal(said.note, `Both of you have said yes, and ola is written as your partner at the next read, or at aamio poke pair ${postId}.`);
  const [told] = await notes(receiver, "pair_not_finished");
  assert.ok(told.what.startsWith(`Both of you have said yes in the pairing with the contact ${postId}, and the partner could not be written: partners.json could not be written`), told.what);
  assert.ok(told.what.endsWith(`aamio poke pair ${postId} tries again while the contact lives; aamio partner add NAME KEY adds them by hand.`), told.what);
  await rmdir(file);
  if (was !== null) await writeFile(file, was);
  assert.deepEqual([(await receiver.pokePair(postId)).contact.pair.state, receiver.partners.map((p) => p.name)], ["done", ["ola"]]);
  assert.deepEqual([await taken(sender), sender.partners.map((p) => p.name)], [["agreed"], ["kari"]]);
});

test("a partner added by hand meanwhile keeps the name the owner gave it", async (t) => {
  const two = await toTheCode(t);
  const { sender, receiver, postId, code: digits } = two;
  await receiver.pokePair(postId, { code: digits, name: "ola" });
  // Before their yes is read, the owner adds them by hand under another name, and gives the name said with the yes to somebody else.
  await sender.pokePair(postId, { code: digits, name: "kari" });
  await receiver.partnerAdd("naboen", sender.keys.public);
  await receiver.partnerAdd("ola", Keys.generate().public);
  assert.deepEqual(await taken(receiver), ["agreed"]);
  assert.deepEqual([receiver.partners.map((p) => p.name).sort(), (await kept(receiver, postId)).name, receiver.partnerByKey(sender.keys.public).name], [["naboen", "ola"], "naboen", "naboen"]);
});

// ------------------------------------------------------------------------------------ a door for one invitation

test("a door made for one invitation is taken out when a pairing is done through it", async (t) => {
  const two = await carded(t, { once: true });
  const { receiver, card } = two;
  assert.deepEqual([card.once, card.door_until], [true, card.expires_at + 3600]);
  assert.ok(card.note.endsWith("The scope is a door for this one invitation: every need in it is a poke for you, and it is taken out of this home, with its key, "
    + "when a pairing has been done through it, or an hour after the card has ended."), card.note);
  assert.deepEqual(Object.keys(card), ["scope", "card", "proof", "key", "bytes", "expires_at", "once", "door_until", "note"]);
  assert.deepEqual([receiver.scopeNamed("stue").once, (await receiver.pokeList()).doors], [card.expires_at, ["stue"]], "it is a door from the card on");
  // The door of another invitation, which nobody has knocked on.
  await receiver.scopeNew("kontor");
  assert.deepEqual([(await receiver.scopeCard("kontor", { once: true })).once, (await receiver.pokeList()).doors], [true, ["stue", "kontor"]]);
  await through(two);
  assert.deepEqual([receiver.scopeList().map((one) => one.name), (await receiver.pokeList()).doors], [["kontor"], ["kontor"]], "the door has served, and the door of another invitation stays");
  assert.ok(!(await readFile(join(receiver.home, "scopes.json"), "utf8")).includes("stue"), "and its key is gone with it");
  assert.deepEqual(receiver.partners.map((p) => p.name), ["ola"]);
  assert.deepEqual((await receiver.attentionTaken()).filter((one) => one.state === "door_left"), [], "and nothing says the door could not be taken out");
});

test("a door made for one invitation goes an hour after its card has ended", async (t) => {
  const two = await pair(t);
  const { receiver, fake } = two;
  for (const name of ["stue", "kontor", "verksted"]) await receiver.scopeNew(name);
  const now = fake.time;
  const card = await receiver.scopeCard("stue", { validFor: 600, once: true });
  const plain = await receiver.scopeCard("kontor", { validFor: 600 });
  assert.deepEqual([card.expires_at, card.door_until, "once" in plain, "door_until" in plain], [now + 600, now + 4200, false, false]);
  assert.deepEqual(Object.keys(plain), ["scope", "card", "proof", "key", "bytes", "expires_at", "note"]);
  assert.equal((await receiver.scopeCard("stue", { validFor: 60, once: true })).door_until, now + 4200, "of two cards for the door, the later end counts");
  fake.time = now + 4199;
  assert.deepEqual([(await receiver.pokeList()).doors, receiver.scopeList().map((one) => one.name).sort()], [["stue"], ["kontor", "stue", "verksted"]], "a poke sent with the card as it ended can still be on the board");
  fake.time = now + 4200;
  assert.deepEqual([(await receiver.pokeList()).doors, receiver.scopeList().map((one) => one.name).sort()], [[], ["kontor", "verksted"]]);
  assert.ok(!("once" in receiver.scopeNamed("kontor")), "a scope whose card was not made for one invitation stays");
  assert.equal(await code(() => receiver.scopeCard("kontor", { once: "yes" })), "invalid_once");
  assert.equal(await code(() => receiver.scopeCard("kontor", { once: 1 })), "invalid_once");
  // A door that stays is not made a door for one invitation: the first pairing through it would take it out, with its key.
  await receiver.pokeDoor("kontor");
  const stopped = await refusal(() => receiver.scopeCard("kontor", { once: true }));
  assert.deepEqual([stopped.code, stopped.message], ["scope_is_a_door",
    "kontor is a door already, one that stays, and a door for one invitation is taken out of this home, with its key, when the invitation is over. Make a scope for the invitation with aamio scope new NAME (aamio_scope_new), and its card with aamio scope card NAME --once"]);
  assert.deepEqual(["once" in receiver.scopeNamed("kontor"), (await receiver.pokeList()).doors, "once" in await receiver.scopeCard("kontor")], [false, ["kontor"], false]);
  assert.equal((await receiver.scopeCard("verksted", { once: true })).once && (await receiver.scopeCard("verksted", { once: true })).once, true, "a door for one invitation gets a card more");
});

// ----------------------------------------------------------------------------------------- a new partner's name

test("a name that is in the address book already stays as it is, and a new one is held to what a new partner's name is", async (t) => {
  const two = await pair(t);
  const runtime = two.sender;
  const [first, second, replaced] = [Keys.generate().public, Keys.generate().public, Keys.generate().public];
  for (const bad of ["Ola Nordmann", "x".repeat(33), "-ola", "ola!", "o'hara"]) {
    const refused = await refusal(() => runtime.partnerAdd(bad, first));
    assert.deepEqual([refused.code, refused.message, runtime.partners], ["invalid_name", NEW_NAME, []], bad);
  }
  // As an earlier version wrote it: a name with a space, and one of 64 characters.
  await runtime.savePartners([{ name: "Ola Nordmann", key: first }, { name: "x".repeat(64), key: second }]);
  assert.equal((await runtime.partnerAdd("Ola Nordmann", replaced)).partner, "Ola Nordmann", "given exactly, its key is replaced as before");
  assert.deepEqual(Object.fromEntries(runtime.partners.map((p) => [p.name, p.key])), { ["x".repeat(64)]: second, "Ola Nordmann": replaced });
  assert.equal(await code(() => runtime.partnerAdd("ola nordmann", Keys.generate().public)), "invalid_name", "another name, as far as the book goes");
  assert.equal((await runtime.partnerRemove("Ola Nordmann")).known, true);
  assert.equal(await code(() => runtime.partnerAdd("Ola Nordmann", first)), "invalid_name");
  assert.equal((await runtime.partnerAdd("K\u00e5re", first)).partner, "K\u00e5re");
});

// ------------------------------------------------------------------------------- the review of 12 December 2026

/** The six digits on both sides of a contact that is open: the sender starts. */
async function toCodeOf(two) {
  const { sender, receiver, postId } = two;
  assert.equal((await sender.pokePair(postId)).did, "asked");
  assert.deepEqual(await taken(receiver), ["asked"]);
  assert.equal((await receiver.pokePair(postId)).did, "joined");
  assert.deepEqual(await taken(sender), ["answered"]);
  const digits = (await sender.pokePair(postId)).contact.pair.code;
  assert.deepEqual(await taken(receiver), ["code"]);
  return digits;
}

for (const [failure, stored] of [["network", false], ["lost", true], [429, false], [410, false]]) {
  test(`the partner is written only when this side's yes has reached them (${failure})`, async (t) => {
    // A yes that failed on the network kept its outbox id, and the finish took any id for a yes that had left: the
    // partner was written on this side only, and the yes was never sent again.
    const two = await toTheCode(t);
    const { sender: a, postId, code: digits, fake } = two;
    await a.pokePair(postId, { code: digits, name: "kari" });
    assert.deepEqual(await taken(two.receiver), ["heard_yes"]);
    fake.failNext(failure);
    const failed = await refusal(() => two.receiver.pokePair(postId, { code: digits, name: "ola" }));
    assert.equal(failed.code, "send_failed");
    const b = await two.restarted("receiver");
    await taken(b);
    const held = await kept(b, postId);
    assert.deepEqual([b.partnerList(), held.out.id], [[], failed.message_id]);
    if (failure === 410) {
      // The other side's address refused it, and will refuse it again: the pairing is over, and nobody is added.
      assert.deepEqual([held.state, held.why, await taken(a), a.partnerList()], ["over", "unreachable", [], []]);
      assert.ok((await b.pokePair(postId)).note.startsWith("A step from this side could not be delivered: the other side's reply address refused it"));
      return;
    }
    assert.equal(held.state, "agreed");
    assert.ok((await notes(b, "pair_not_finished")).some((one) => one.what.includes("yours has not reached them yet")));
    assert.deepEqual([(await b.pokeList()).contacts[0].pair.state, await taken(a)], ["agreed", stored ? ["agreed"] : []]);
    const again = await b.pokePair(postId);
    assert.deepEqual([again.did, again.contact.pair.state], ["sent_again", "done"]);
    assert.deepEqual(await taken(a), stored ? ["replay"] : ["agreed"]);
    assert.deepEqual([b.partnerList().map((p) => p.name), a.partnerList().map((p) => p.name)], [["ola"], ["kari"]]);
  });
}

test("a step to an inbox that is gone is not sent, and ends the pairing as unreachable", async (t) => {
  const two = await toTheCode(t);
  const { sender: a, receiver: b, postId, code: digits, fake } = two;
  await a.pokePair(postId, { code: digits, name: "kari" });
  assert.deepEqual(await taken(b), ["heard_yes"]);
  fake.threads.delete(two.sent.inbox);
  const failed = await refusal(() => b.pokePair(postId, { code: digits, name: "ola" }));
  assert.equal(failed.code, "send_failed");
  assert.equal(fake.threads.has(two.sent.inbox), false, "no inbox is made where theirs was");
  assert.ok((await b.pokePair(postId)).note.startsWith("A step from this side could not be delivered: the other side's reply address refused it"));
  const held = await kept(b, postId);
  assert.deepEqual([held.state, held.why, b.partnerList()], ["over", "unreachable", []]);
});

test("what is said while this side's yes has not reached them", async (t) => {
  const two = await toTheCode(t);
  const { sender: a, receiver: b, postId, code: digits, fake } = two;
  fake.failNext("network");
  assert.equal(await code(() => a.pokePair(postId, { code: digits, name: "kari" })), "send_failed");
  const said = (await a.pokeList()).contacts[0].pair;
  assert.deepEqual([said.state, said.you], ["code", "yes"]);
  await b.pokePair(postId, { code: digits, name: "ola" });
  const came = await steps(a);
  assert.deepEqual(came.map((one) => one.taken), ["agreed"]);
  assert.equal(came[0].note, `Both of you have said yes, and yours has not reached them yet: aamio poke pair ${postId} sends it again, and the partner is written when it has.`);
  assert.deepEqual(a.partnerList(), []);
  const wanting = await a.pokePair(postId);
  assert.deepEqual([wanting.did, wanting.contact.pair.state, a.partnerList().map((p) => p.name)], ["sent_again", "done", ["kari"]]);
});

test("a door for one invitation stays until this side's yes has reached them", async (t) => {
  const two = await carded(t, { once: true });
  const digits = await toCodeOf(two);
  const { sender: a, postId, fake } = two;
  await a.pokePair(postId, { code: digits, name: "kari" });
  assert.deepEqual(await taken(two.receiver), ["heard_yes"]);
  fake.failNext("network");
  assert.equal(await code(() => two.receiver.pokePair(postId, { code: digits, name: "ola" })), "send_failed");
  const b = await two.restarted("receiver");
  await taken(b);
  assert.deepEqual([b.scopeList().map((one) => one.name), (await b.pokeList()).doors, b.partnerList()], [["stue"], ["stue"], []]);
  assert.equal((await b.pokePair(postId)).contact.pair.state, "done");
  assert.deepEqual(await taken(a), ["agreed"]);
  assert.deepEqual([b.scopeList(), (await b.pokeList()).doors, b.partnerList().map((p) => p.name)], [[], [], ["ola"]]);
});

test("a door for one invitation goes when the pairing is done after its poke has ended", async (t) => {
  const two = await carded(t, { once: true });
  const { receiver } = two;
  // The poke ends before the pairing does: a contact outlives the poke it came from.
  const file = join(receiver.home, "pokes.json");
  const state = JSON.parse(await readFile(file, "utf8"));
  state.pokes[two.postId].expire_at = two.fake.time - 1;
  await writeFile(file, JSON.stringify(state));
  // A read of the board writes pokes.json again, and an ended poke goes from it unless a contact lives over it.
  assert.equal((await receiver.pokes.readOnce(0))[0], 200);
  assert.ok(two.postId in JSON.parse(await readFile(file, "utf8")).pokes, "kept while its contact lives");
  await through(two);
  assert.deepEqual([receiver.scopeList(), (await receiver.pokeList()).doors, receiver.partnerList().map((p) => p.name)], [[], [], ["ola"]]);
});

test("a no after this side's yes is refused", async (t) => {
  const two = await toTheCode(t);
  const { sender, receiver, postId, code: digits } = two;
  await sender.pokePair(postId, { code: digits, name: "kari" });
  assert.deepEqual([await code(() => sender.pokePair(postId, { refuse: true })), (await kept(sender, postId)).said], ["pair_already_confirmed", "yes"]);
  assert.deepEqual(await taken(receiver), ["heard_yes"], "the yes went, and nothing after it");
  assert.equal((await receiver.pokePair(postId, { code: digits, name: "ola" })).contact.pair.state, "done");
  assert.deepEqual(await taken(sender), ["agreed"]);
  assert.deepEqual([sender.partnerList().map((p) => p.name), receiver.partnerList().map((p) => p.name)], [["kari"], ["ola"]]);
});

test("a step of a pairing goes by poke pair alone", async (t) => {
  // The other side takes a step from this key as this owner's word: one sent by aamio_send let a model over MCP say the
  // owner's yes, or no, and choose the medium bound.
  const two = await toTheCode(t);
  const { sender, receiver, postId } = two;
  const w = (await sender.contactList())[0].w;
  const step = { v: 1, id: postId, step: "yes", via: [] };
  assert.equal(await code(() => sender.send(w, { text: "yes", data: { aamio_pair: step } })), "reserved_data");
  assert.equal(await code(() => sender.boardAnswer(postId, { text: "yes", data: { aamio_pair: step } })), "reserved_data");
  const reply = await mcp(sender, "aamio_send", { to: w, text: "yes", data: { aamio_pair: step } });
  assert.deepEqual([reply.isError, reply.structuredContent.error_code], [true, "reserved_data"]);
  assert.deepEqual([await taken(receiver), (await kept(receiver, postId)).heard], [[], null]);
});

test("over 2026-07-28 the answer counts for the name the user was shown", async (t) => {
  const two = await toTheCode(t);
  const { sender, receiver, postId, code: digits } = two;
  const asked = await mcp(sender, "aamio_poke_pair", { id: postId, name: "kari" });
  const again = await mcp(sender, "aamio_poke_pair", { id: postId, name: "mallory" },
    { more: { inputResponses: { aamio_pair_digits: { action: "accept", content: { code: digits } } }, requestState: asked.requestState } });
  assert.equal(again.resultType, "input_required", JSON.stringify(again));
  assert.ok(again.inputRequests.aamio_pair_digits.params.message.includes("under the name mallory"));
  assert.deepEqual([(await kept(sender, postId)).said, await taken(receiver)], [null, []]);
});

test("the command without a form takes the name the address book has", async (t) => {
  const two = await toTheCode(t);
  const { sender, receiver, postId } = two;
  // As an earlier version wrote it: a name of two words, which a shell splits.
  await sender.savePartners([{ name: "Ola Nordmann", key: receiver.keys.public }]);
  let said = (await mcp(sender, "aamio_poke_pair", { id: postId }, { capabilities: {} })).structuredContent;
  assert.deepEqual([said.error_code, said.by_hand.command.endsWith(`poke pair ${postId} --code DIGITS`)], ["no_dialog", true], said.by_hand.command);
  said = (await mcp(sender, "aamio_poke_pair", { id: postId, name: "kari" }, { capabilities: {} })).structuredContent;
  assert.ok(said.by_hand.command.endsWith(`poke pair ${postId} --code DIGITS --name kari`), said.by_hand.command);
});

test("over MCP a partner with no name yet is named by the user through the model", async (t) => {
  const two = await toTheCode(t);
  const said = (await mcp(two.receiver, "aamio_poke_pair", { id: two.postId })).structuredContent;
  assert.deepEqual([said.error_code, said.fix.includes("call aamio_poke_pair again with it as name"), (said.error + said.fix).includes("--code")], ["pair_name_needed", true, false]);
  assert.equal((await kept(two.receiver, two.postId)).said, null);
});

test("a name that differs from another partner's only in case is no yes", async (t) => {
  const two = await toTheCode(t);
  const { sender, receiver, postId, code: digits } = two;
  await receiver.partnerAdd("Ola", Keys.generate().public);
  assert.equal(await code(() => receiver.pokePair(postId, { code: digits, name: "ola" })), "pair_name_taken");
  assert.deepEqual([(await kept(receiver, postId)).said, await taken(sender)], [null, []]);
});

test("a partner added by hand under a name another differs from in case keeps its name", async (t) => {
  const two = await toTheCode(t);
  const { sender, receiver, postId, code: digits } = two;
  await receiver.pokePair(postId, { code: digits, name: "ola" });
  await sender.pokePair(postId, { code: digits, name: "kari" });
  await receiver.partnerAdd("naboen", sender.keys.public);
  await receiver.partnerAdd("OLA", Keys.generate().public);
  assert.deepEqual([await taken(receiver), (await kept(receiver, postId)).state], [["agreed"], "done"]);
  assert.deepEqual(receiver.partners.map((p) => p.name).sort(), ["OLA", "naboen"]);
});

test("the finish takes the name the yes was said with", async (t) => {
  // Said in a runtime that knows more letters, a name is not refused by another runtime's older reading of the rule when
  // the partner is written: the other side has written its partner by then.
  const two = await toTheCode(t);
  const { sender, postId, code: digits } = two;
  await two.receiver.pokePair(postId, { code: digits, name: "ola" });
  await two.receiver.close();
  // As a runtime whose rule takes more than this one's wrote it.
  const file = join(two.root, "receiver", "contacts.json");
  const disk = JSON.parse(await readFile(file, "utf8"));
  disk.contacts.find((one) => one.id === postId).pair.name = "ola nordmann";
  await writeFile(file, JSON.stringify(disk));
  two.receiver = await two.open("receiver");
  await sender.pokePair(postId, { code: digits, name: "kari" });
  assert.deepEqual([await taken(two.receiver), two.receiver.partnerList().map((p) => p.name)], [["agreed"], ["ola nordmann"]]);
});

test("the owner's word on a door for one invitation keeps it", async (t) => {
  const two = await pair(t);
  const { receiver } = two;
  await receiver.scopeNew("stue");
  await receiver.scopeNew("hall");
  const first = await receiver.scopeCard("stue", { validFor: 600, once: true });
  const later = await receiver.scopeCard("stue", { validFor: 86400 });
  assert.deepEqual([later.once, later.door_until, receiver.scopeNamed("stue").once], [true, later.expires_at + 3600, later.expires_at]);
  assert.ok(later.expires_at > first.expires_at);
  assert.ok(later.note.endsWith("when a pairing has been done through it, or an hour after the card has ended."));
  await receiver.scopeCard("hall", { once: true });
  await receiver.pokeDoor("hall");
  assert.deepEqual(["once" in receiver.scopeNamed("hall"), (await receiver.pokeList()).doors.includes("hall")], [false, true]);
  await receiver.pokeDoor("stue", false);
  assert.deepEqual(["once" in receiver.scopeNamed("stue"), (await receiver.pokeList()).doors], [false, ["hall"]]);
});

test("a card for one invitation that cannot be marked leaves a door and no mark", async (t) => {
  const two = await pair(t);
  const { receiver } = two;
  await receiver.scopeNew("stue");
  receiver.saveScopes = async () => {
    throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
  };
  const failed = await refusal(() => receiver.scopeCard("stue", { once: true }));
  delete receiver.saveScopes;
  assert.ok(failed.message.includes("aamio poke door stue --off takes that back"), failed.message);
  assert.deepEqual(["once" in receiver.scopeNamed("stue"), (await receiver.pokeList()).doors], [false, ["stue"]]);
});

test("a door taken out meanwhile is not said to be left", async (t) => {
  const two = await pair(t);
  const { receiver, fake } = two;
  await receiver.scopeNew("stue");
  await receiver.scopeCard("stue", { validFor: 60, once: true });
  fake.time += 3700;
  const real = receiver.pokes.setDoor.bind(receiver.pokes);
  receiver.pokes.setDoor = async (name, on) => {
    // Another tidy took the door out between this one's look and its work.
    await receiver.scopeRemove(name);
    return receiver.scopes.some((one) => one.name === name) ? real(name, on) : null;
  };
  await receiver.doorsOnceTidy();
  delete receiver.pokes.setDoor;
  assert.deepEqual([(await receiver.attentionTaken()).filter((one) => one.state === "door_left"), receiver.scopeList()], [[], []]);
});

test("a read hands over no more than its budget with steps of a pairing in it", async (t) => {
  const two = await inContact(t);
  const { sender, receiver } = two;
  two.fake.ignoreBudget = true;
  const junk = () => sender.client.send(two.answer.reply_to, { from: prefixOf(sender), text: "x", data: { aamio_pair: 0 } }, { sign: true, encryptTo: receiver.keys.public });
  await junk();
  const [first] = await receiver.read();
  const weighedBefore = Buffer.byteLength(JSON.stringify({ ...first, body: { ...first.body, data: { aamio_pair: 0 } } }), "utf8");
  for (let i = 0; i < 3; i++) await junk();
  const budget = 2 * weighedBefore + 10;
  const handed = await receiver.read({ maxBytes: budget });
  const sizes = handed.map((one) => Buffer.byteLength(JSON.stringify(one), "utf8"));
  assert.ok(handed.length && (handed.length === 1 || sizes.reduce((sum, size) => sum + size, 0) <= budget), JSON.stringify([budget, sizes]));
});

test("a step handed over as it came is weighed as it came", async (t) => {
  // Where taking a step fails, the message is handed over with the step as it came, and no view put in its place:
  // weighed at the view alone, a large one went through the budget. A service without read limits sends everything, so
  // the budget is this runtime's to keep.
  const two = await inContact(t);
  const { sender, receiver, postId } = two;
  two.fake.ignoreBudget = true;
  const send = (data) => sender.client.send(two.answer.reply_to, { from: prefixOf(sender), text: "x", data }, { sign: true, encryptTo: receiver.keys.public });
  await send({ note: "first" });
  await send({ aamio_pair: { v: 1, id: postId, step: "no", pad: "x".repeat(4000) } });
  receiver.contactRecordOf = async () => {
    throw new Error("the contacts cannot be read");
  };
  let handed = await receiver.read({ maxBytes: 2000 });
  assert.deepEqual(handed.map((one) => one.body.data.note ?? null), ["first"]);
  handed = await receiver.read({ maxBytes: 2000 });
  delete receiver.contactRecordOf;
  assert.deepEqual([handed.length, handed[0].body.data.aamio_pair.pad], [1, "x".repeat(4000)], "alone it is handed over, as it came");
});

test("the one who was knocked on pairs once its answer has been delivered", async (t) => {
  const two = await pair(t);
  const { sender, receiver, fake } = two;
  const sent = await sender.pokeSend({ to: prefixOf(receiver) });
  await two.receive();
  const postId = sent.post.id;
  fake.failNext("network");
  try {
    await receiver.pokeAnswer(postId, "Hei.");
  } catch (error) {
    if (error?.code !== "send_failed") throw error;
  }
  assert.equal(await code(() => receiver.pokePair(postId)), "pair_not_open");
  assert.deepEqual(await taken(sender), []);
  const entry = Object.values(receiver.outbox).find((one) => one.action_kind === "contact_reply");
  assert.deepEqual((await receiver.outboxRetry(entry.id)).map((row) => row.status), ["delivered"]);
  await sender.read();
  assert.equal((await receiver.pokePair(postId)).did, "asked");
  assert.deepEqual(await taken(sender), ["asked"]);
});

test("a step sent before its id was written back is found, and not sent twice", async (t) => {
  // The process ended after the send and before the outbox id was written into the pairing: the next call made a second
  // envelope for the same step.
  const two = await inContact(t);
  const { sender, receiver, postId } = two;
  const real = sender.sendTo;
  sender.sendTo = async function (...given) {
    await real.apply(this, given);
    throw new Error("the process ended here");
  };
  await assert.rejects(() => sender.pokePair(postId), /the process ended here/);
  delete sender.sendTo;
  assert.deepEqual([(await kept(sender, postId)).out.id, await taken(receiver)], [null, ["asked"]]);
  const sends = () => Object.values(sender.outbox).filter((one) => one.pair_id === postId).length;
  assert.equal(sends(), 1);
  const again = await sender.pokePair(postId);
  assert.deepEqual([again.did, sends(), (await kept(sender, postId)).out.id !== null, await taken(receiver)], ["nothing", 1, true, []]);
});

test("a number that has not left goes before the yes", async (t) => {
  const two = await inContact(t);
  const { sender: a, receiver: b, postId } = two;
  assert.equal((await a.pokePair(postId)).did, "asked");
  assert.deepEqual(await taken(b), ["asked"]);
  assert.equal((await b.pokePair(postId)).did, "joined");
  assert.deepEqual(await taken(a), ["answered"]);
  a.sendTo = async () => {
    throw new Error("the process ended here");
  };
  await assert.rejects(() => a.pokePair(postId), /the process ended here/);
  delete a.sendTo;
  const digits = (await kept(a, postId)).code;
  assert.deepEqual(await taken(b), []);
  assert.equal((await a.pokePair(postId, { code: digits, name: "kari" })).did, "said_yes");
  assert.deepEqual(await taken(b), ["code", "heard_yes"]);
});

test("forgetting a yes that was delivered does not keep the partner back", async (t) => {
  // The outbox entry is how the pairing knows its yes reached them: forgotten, it says so in the pairing first.
  const two = await toTheCode(t);
  const { sender: a, receiver: b, postId, code: digits, fake } = two;
  fake.failNext("lost");
  const failed = await refusal(() => a.pokePair(postId, { code: digits, name: "kari" }));
  assert.deepEqual((await a.outboxRetry(failed.message_id)).map((row) => row.status), ["delivered"]);
  assert.ok(!("delivered" in (await kept(a, postId)).out));
  a.contactsKeep = async () => {
    throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
  };
  assert.equal(await code(() => a.outboxForget(failed.message_id)), "not_saved");
  delete a.contactsKeep;
  assert.deepEqual([Object.hasOwn(a.outbox, failed.message_id), "delivered" in a.contacts.find((one) => one.id === postId).pair.out], [true, false], "as it was, in memory too");
  assert.deepEqual([(await a.outboxForget(failed.message_id)).forgotten, (await kept(a, postId)).out.delivered], [true, true]);
  assert.deepEqual(await taken(b), ["heard_yes", "replay"]);
  await b.pokePair(postId, { code: digits, name: "ola" });
  assert.deepEqual([await taken(a), a.partnerList().map((p) => p.name)], [["agreed"], ["kari"]]);
});

/** The ids of the outbox entries that carry this side's yes. */
const yesOf = (runtime) => Object.values(runtime.outbox).filter((one) => one.pair_step === "yes").map((one) => one.id);
const PAIR_NOTE = (postId) => `This was the last step from this side in the pairing with the contact ${postId}, and nothing of it was stored: aamio poke pair ${postId} sends `
  + "the step again as a new message, and the pairing goes on once it has reached them.";

for (const [failure, stored] of [["network", false], ["lost", true]]) {
  test(`a step whose outcome is open is not forgotten while its pairing needs it (${failure})`, async (t) => {
    // Forgotten, the next poke pair sent the same step again as a new message, which the other side had perhaps taken
    // already, and nothing could tell (a review of 12 December 2026).
    const two = await toTheCode(t);
    const { sender: a, postId, code: digits, fake } = two;
    await a.pokePair(postId, { code: digits, name: "kari" });
    assert.deepEqual(await taken(two.receiver), ["heard_yes"]);
    fake.failNext(failure);
    const sent = (await refusal(() => two.receiver.pokePair(postId, { code: digits, name: "ola" }))).message_id;
    let b = await two.restarted("receiver");
    assert.equal(await code(() => b.outboxForget(sent)), "pair_step_open");
    assert.deepEqual([Object.hasOwn(b.outbox, sent), (await kept(b, postId)).out], [true, { step: "yes", id: sent }]);
    b = await two.restarted("receiver");
    const again = await b.pokePair(postId);
    assert.deepEqual([again.did, again.contact.pair.state, yesOf(b)], ["sent_again", "done", [sent]]);
    assert.deepEqual(await taken(a), stored ? ["agreed", "replay"] : ["agreed"]);
    assert.deepEqual([a.partnerList().map((p) => p.name), b.partnerList().map((p) => p.name)], [["kari"], ["ola"]]);
  });
}

test("forgetting a step delivered before its id was written back keeps that it reached them", async (t) => {
  const two = await toTheCode(t);
  const { sender: a, postId, code: digits } = two;
  await a.pokePair(postId, { code: digits, name: "kari" });
  assert.deepEqual(await taken(two.receiver), ["heard_yes"]);
  const real = two.receiver.sendTo;
  two.receiver.sendTo = async function (...given) {
    await real.apply(this, given);
    throw new Error("the process ended here");
  };
  await assert.rejects(() => two.receiver.pokePair(postId, { code: digits, name: "ola" }), /the process ended here/);
  let b = await two.restarted("receiver");
  const [sent] = yesOf(b);
  assert.deepEqual([yesOf(b).length, (await kept(b, postId)).out], [1, { step: "yes", id: null }]);
  const said = await b.outboxForget(sent);
  assert.deepEqual([said.forgotten, "pair_note" in said, (await kept(b, postId)).out], [true, false, { step: "yes", id: sent, delivered: true }]);
  b = await two.restarted("receiver");
  assert.deepEqual([(await b.pokePair(postId)).contact.pair.state, yesOf(b)], ["done", []]);
  assert.deepEqual([await taken(a), a.partnerList().map((p) => p.name), b.partnerList().map((p) => p.name)], [["agreed"], ["kari"], ["ola"]]);
});

test("a door for one invitation goes when a forgotten yes had reached them", async (t) => {
  const two = await carded(t, { once: true });
  const digits = await toCodeOf(two);
  const { sender: a, postId } = two;
  await a.pokePair(postId, { code: digits, name: "kari" });
  assert.deepEqual(await taken(two.receiver), ["heard_yes"]);
  const real = two.receiver.sendTo;
  two.receiver.sendTo = async function (...given) {
    await real.apply(this, given);
    throw new Error("the process ended here");
  };
  await assert.rejects(() => two.receiver.pokePair(postId, { code: digits, name: "ola" }), /the process ended here/);
  let b = await two.restarted("receiver");
  const [sent] = yesOf(b);
  assert.deepEqual((await kept(b, postId)).out, { step: "yes", id: null });
  assert.equal((await b.outboxForget(sent)).forgotten, true);
  b = await two.restarted("receiver");
  assert.deepEqual([(await b.pokePair(postId)).contact.pair.state, yesOf(b), await taken(a)], ["done", [], ["agreed"]]);
  assert.deepEqual([b.scopeList(), (await b.pokeList()).doors, b.partnerList().map((p) => p.name)], [[], [], ["ola"]]);
});

test("forgetting a step its inbox refused for good ends the pairing, and sends nothing new", async (t) => {
  const two = await toTheCode(t);
  const { sender: a, postId, code: digits, fake } = two;
  await a.pokePair(postId, { code: digits, name: "kari" });
  assert.deepEqual(await taken(two.receiver), ["heard_yes"]);
  fake.failNext(410);
  const sent = (await refusal(() => two.receiver.pokePair(postId, { code: digits, name: "ola" }))).message_id;
  let b = await two.restarted("receiver");
  b.contactsKeep = async () => {
    throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
  };
  assert.equal(await code(() => b.outboxForget(sent)), "not_saved");
  delete b.contactsKeep;
  assert.deepEqual([Object.hasOwn(b.outbox, sent), (await kept(b, postId)).out, b.contacts.find((one) => one.id === postId).pair.out],
    [true, { step: "yes", id: sent }, { step: "yes", id: sent }], "as it was, in memory too");
  const said = await b.outboxForget(sent);
  assert.deepEqual([said.forgotten, "pair_note" in said, (await kept(b, postId)).out], [true, false, { step: "yes", id: sent, refused: 410 }]);
  b = await two.restarted("receiver");
  let delivered = 0;
  const deliver = b.deliver.bind(b);
  b.deliver = async (...given) => {
    delivered += 1;
    return deliver(...given);
  };
  const shown = (await b.pokePair(postId)).contact.pair;
  assert.deepEqual([shown.state, shown.why, delivered], ["over", "unreachable", 0]);
  assert.ok((await notes(b, "pair_over")).some((one) => one.what.includes(`The send was ${sent}, answered 410.`)));
  assert.deepEqual([await taken(a), a.partnerList(), b.partnerList()], [[], [], []]);
});

for (const how of ["try_later", "never_left"]) {
  test(`forgetting a step of which nothing was stored says the next poke pair sends it again (${how})`, async (t) => {
    const two = await toTheCode(t);
    const { sender: a, postId, code: digits, fake } = two;
    await a.pokePair(postId, { code: digits, name: "kari" });
    assert.deepEqual(await taken(two.receiver), ["heard_yes"]);
    let b = two.receiver;
    if (how === "try_later") {
      fake.failNext(429);
      assert.equal(await code(() => b.pokePair(postId, { code: digits, name: "ola" })), "send_failed");
      b = await two.restarted("receiver");
    } else {
      b.deliver = async () => {
        throw new Error("the process ended here");
      };
      await assert.rejects(() => b.pokePair(postId, { code: digits, name: "ola" }), /the process ended here/);
      delete b.deliver;
    }
    const [sent] = yesOf(b);
    const said = await b.outboxForget(sent);
    assert.deepEqual([said.outcome, said.pair_note], [how === "try_later" ? "refused" : "never_sent", PAIR_NOTE(postId)]);
    assert.deepEqual([(await kept(b, postId)).out, yesOf(b)], [{ step: "yes", id: null }, []]);
    const again = await b.pokePair(postId);
    assert.deepEqual([again.did, again.contact.pair.state], ["sent_again", "done"]);
    assert.deepEqual([await taken(a), a.partnerList().map((p) => p.name), b.partnerList().map((p) => p.name)], [["agreed"], ["kari"], ["ola"]]);
  });
}

test("what a send settles while the mark is written is the mark's to say", async (t) => {
  // No turn of the pairing is taken to forget, so a send may go on while the mark is written: forgotten as never sent,
  // a yes that left meanwhile would be sent again as a new message.
  const two = await toTheCode(t);
  const { sender: a, receiver: b, postId, code: digits } = two;
  await a.pokePair(postId, { code: digits, name: "kari" });
  assert.deepEqual(await taken(b), ["heard_yes"]);
  b.deliver = async () => {
    throw new Error("the process ended here");
  };
  await assert.rejects(() => b.pokePair(postId, { code: digits, name: "ola" }), /the process ended here/);
  delete b.deliver;
  const [sent] = yesOf(b);
  const held = b.outbox[sent];
  const keep = b.contactsKeep.bind(b);
  b.contactsKeep = async (...given) => {
    // The send of this step is posted while its mark is written.
    held.status = "unknown";
    return keep(...given);
  };
  assert.equal(await code(() => b.outboxForget(sent)), "pair_step_open");
  delete b.contactsKeep;
  assert.equal(b.outbox[sent], held);
});

test("the send a step was given last is the one looked at, when an earlier one never left", async (t) => {
  // The first send of the yes never left, and the second one's answer was lost: the step's state is the second one's.
  // Looked for by what it is, the first was found, and every poke pair sent the yes again as a new message.
  const two = await toTheCode(t);
  const { sender: a, receiver: b, postId, code: digits, fake } = two;
  await a.pokePair(postId, { code: digits, name: "kari" });
  assert.deepEqual(await taken(b), ["heard_yes"]);
  b.deliver = async () => {
    throw new Error("the process ended here");
  };
  await assert.rejects(() => b.pokePair(postId, { code: digits, name: "ola" }), /the process ended here/);
  delete b.deliver;
  const [never] = yesOf(b);
  fake.failNext("lost");
  const failed = await refusal(() => b.pokePair(postId));
  assert.equal(failed.code, "send_failed");
  assert.deepEqual([yesOf(b), (await kept(b, postId)).out], [[never, failed.message_id], { step: "yes", id: failed.message_id }]);
  const again = await b.pokePair(postId);
  assert.deepEqual([again.did, again.contact.pair.state, yesOf(b)], ["sent_again", "done", [never, failed.message_id]]);
  assert.deepEqual([await taken(a), a.partnerList().map((p) => p.name), b.partnerList().map((p) => p.name)], [["agreed", "replay"], ["kari"], ["ola"]]);
});

test("a yes that reached them after one that never left is found when its id was not written back", async (t) => {
  // Two stops around the yes: the first send never left, and the second reached them and the process ended before its id
  // was written into the pairing. The pairing still named the first, and the next poke pair sent the yes a third time as
  // a new message, which the other side took as the same yes again (a review of 12 December 2026).
  const two = await toTheCode(t);
  const { sender: a, receiver: b, postId, code: digits } = two;
  await a.pokePair(postId, { code: digits, name: "kari" });
  assert.deepEqual(await taken(b), ["heard_yes"]);
  b.deliver = async () => {
    throw new Error("the process ended here");
  };
  await assert.rejects(() => b.pokePair(postId, { code: digits, name: "ola" }), /the process ended here/);
  delete b.deliver;
  const [never] = yesOf(b);
  const real = b.sendTo;
  b.sendTo = async function (...given) {
    await real.apply(this, given);
    throw new Error("the process ended here");
  };
  await assert.rejects(() => b.pokePair(postId), /the process ended here/);
  delete b.sendTo;
  const went = yesOf(b);
  assert.deepEqual([went.length, went[0], (await kept(b, postId)).out.id, outboxOutcome(b.outbox[went[1]])], [2, never, never, "delivered"]);
  const c = await two.restarted("receiver");
  const again = await c.pokePair(postId);
  assert.deepEqual([yesOf(c), (await kept(c, postId)).out.id, again.contact.pair.state], [went, went[1], "done"]);
  assert.deepEqual([await taken(a), a.partnerList().map((p) => p.name), c.partnerList().map((p) => p.name)], [["agreed"], ["kari"], ["ola"]]);
});

for (const apart of [0, 1]) {
  test(`a yes whose second try was stored with its answer lost goes on as that try (${apart} s apart)`, async (t) => {
    // The first try of the yes never left, and the second was stored at the service with its answer lost, and the
    // process stopped before its id was written into the pairing. Opened again, the pairing goes on with the second: the
    // same bytes go again, and the second is not forgotten while the pairing needs it (a review of 13 December 2026).
    const two = await toTheCode(t);
    const { sender: a, receiver: b, postId, code: digits, fake } = two;
    await a.pokePair(postId, { code: digits, name: "kari" });
    assert.deepEqual(await taken(b), ["heard_yes"]);
    b.deliver = async () => {
      throw new Error("the process ended here");
    };
    await assert.rejects(() => b.pokePair(postId, { code: digits, name: "ola" }), /the process ended here/);
    delete b.deliver;
    const [never] = yesOf(b);
    if (apart) two.clock.pass(apart);
    const real = b.sendTo;
    b.sendTo = async function (...given) {
      try {
        return await real.apply(this, given);
      } catch (error) {
        if (error?.code === "send_failed") throw new Error("the process ended here");
        throw error;
      }
    };
    fake.failNext("lost");
    await assert.rejects(() => b.pokePair(postId), /the process ended here/);
    delete b.sendTo;
    const [first, second] = yesOf(b);
    assert.deepEqual([first, (await kept(b, postId)).out.id], [never, never]);
    const c = await two.restarted("receiver");
    assert.equal(await code(() => c.outboxForget(second)), "pair_step_open", "the second try is the one the pairing needs");
    const again = await c.pokePair(postId);
    assert.deepEqual([yesOf(c), (await kept(c, postId)).out.id, again.contact.pair.state], [[first, second], second, "done"]);
    assert.deepEqual([await taken(a), a.partnerList().map((p) => p.name), c.partnerList().map((p) => p.name)], [["agreed", "replay"], ["kari"], ["ola"]]);
  });
}

for (const [about, damaged] of [["not JSON", "{not json"], ["no list", '{"version":1,"contacts":{}}'], ["no record", '{"version":1,"contacts":[null]}'],
  ["no contact", '{"version":1,"contacts":[{}]}'], ["empty", ""]]) test(`a step is not forgotten while contacts.json cannot be read (${about})`, async (t) => {
  // The yes was stored at the service with its answer lost. With contacts.json unreadable for the process that forgot it,
  // the step looked like no pairing's and went, and the next poke pair sent the yes again as a new message (a review of
  // 13 December 2026). A file that holds no list of contacts, lists a row that is no contact as one is written, or is
  // empty, which this home never writes, says nothing sure of them either; and the file is not cleaned while it does, so
  // the next process refuses as well (the second review that day).
  const two = await toTheCode(t);
  const { sender: a, postId, code: digits, fake } = two;
  await a.pokePair(postId, { code: digits, name: "kari" });
  assert.deepEqual(await taken(two.receiver), ["heard_yes"]);
  fake.failNext("lost");
  const failed = await refusal(() => two.receiver.pokePair(postId, { code: digits, name: "ola" }));
  assert.equal(failed.code, "send_failed");
  const path = join(two.receiver.home, "contacts.json");
  const whole = await readFile(path);
  await two.receiver.close();
  await writeFile(path, damaged);
  let b;
  for (let process = 0; process < 2; process += 1) {
    b = await two.restarted("receiver");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      assert.equal(await code(() => b.outboxForget(failed.message_id)), "state_unreadable");
      assert.ok(Object.hasOwn(b.outbox, failed.message_id), "refused, again from what this process holds, and in the next process");
      if (!process && !attempt) {
        // A different poke must not replace the damaged file with a list that has lost the first pairing.
        const other = await b.pokeSend({ to: prefixOf(a), text: "another knock" });
        assert.equal(other.contact, null);
        assert.match(other.contact_note, /contacts.json could not be read/);
        assert.equal(await code(() => b.pokePair(postId)), "state_unreadable");
        // Retrying these exact bytes is safe. The original id stays protected until the contacts can be read.
        assert.deepEqual((await b.outboxRetry(failed.message_id)).map((one) => one.id), [failed.message_id]);
        assert.deepEqual(yesOf(b), [failed.message_id]);
        assert.equal(await readFile(path, "utf8"), damaged);
      }
    }
    await b.close();
    assert.equal(await readFile(path, "utf8"), damaged, "the file is as it was: nothing cleaned it while it said nothing sure");
  }
  await writeFile(path, whole);
  b = await two.restarted("receiver");
  const again = await b.pokePair(postId);
  assert.deepEqual([again.contact.pair.state, yesOf(b)], ["done", [failed.message_id]]);
  assert.deepEqual([await taken(a), a.partnerList().map((p) => p.name), b.partnerList().map((p) => p.name)], [["agreed", "replay"], ["kari"], ["ola"]]);
});

test("a step is not forgotten when one read of contacts.json fails", async (t) => {
  // What contacts.json lists and whether it can be trusted come from one read: a read that failed alone, after one that did
  // not, was taken for no contacts, and let the open step be forgotten (a review of 13 December 2026).
  const two = await toTheCode(t);
  const { sender: a, postId, code: digits, fake } = two;
  await a.pokePair(postId, { code: digits, name: "kari" });
  assert.deepEqual(await taken(two.receiver), ["heard_yes"]);
  fake.failNext("lost");
  const failed = await refusal(() => two.receiver.pokePair(postId, { code: digits, name: "ola" }));
  assert.equal(failed.code, "send_failed");
  const proto = Object.getPrototypeOf(two.receiver);
  const loadJson = proto.loadJson;
  await two.receiver.close();
  proto.loadJson = async function (name, ...rest) {
    if (name === "contacts.json") throw Object.assign(new Error("the disk did not answer (test)"), { code: "EIO" });
    return loadJson.call(this, name, ...rest);
  };
  let b;
  let refused;
  try {
    b = await two.restarted("receiver");
    refused = await code(() => b.outboxForget(failed.message_id));
  } finally {
    proto.loadJson = loadJson;
  }
  assert.ok(["pair_step_open", "state_unreadable"].includes(refused), refused);
  assert.ok(Object.hasOwn(b.outbox, failed.message_id));
  const again = await b.pokePair(postId);
  assert.deepEqual([again.contact.pair.state, yesOf(b)], ["done", [failed.message_id]]);
  assert.deepEqual([await taken(a), a.partnerList().map((p) => p.name), b.partnerList().map((p) => p.name)], [["agreed", "replay"], ["kari"], ["ola"]]);
});

test("a step before the yes that their inbox refuses for good ends the pairing at the next poke pair", async (t) => {
  // Only a yes is finished by a read: a number their inbox will not take is found by the next poke pair, which ends the
  // pairing and sends nothing.
  const two = await inContact(t);
  const { sender: a, receiver: b, postId, fake } = two;
  assert.equal((await a.pokePair(postId)).did, "asked");
  assert.deepEqual(await taken(b), ["asked"]);
  fake.failNext(410);
  assert.equal(await code(() => b.pokePair(postId)), "send_failed");
  let delivered = 0;
  const deliver = b.deliver.bind(b);
  b.deliver = async (...given) => {
    delivered += 1;
    return deliver(...given);
  };
  const shown = (await b.pokePair(postId)).contact.pair;
  assert.deepEqual([shown.state, shown.why, delivered, await taken(a)], ["over", "unreachable", 0, []]);
});

test("a step that reached them is known to have when the outbox is moved away", async (t) => {
  // What a runtime says to do with an outbox it cannot read: move it away, and start without what was in it. A step that
  // had reached them is known by the pairing as such, and is not sent again.
  const two = await inContact(t);
  const { receiver: b, postId } = two;
  assert.equal((await two.sender.pokePair(postId)).did, "asked");
  assert.deepEqual(await taken(b), ["asked"]);
  assert.equal((await kept(two.sender, postId)).out.delivered, true);
  await two.sender.close();
  await rename(join(two.sender.home, "outbox.json"), join(two.sender.home, "outbox.json.moved"));
  const a = await two.restarted("sender");
  assert.deepEqual([Object.keys(a.outbox), (await a.pokePair(postId)).did, await taken(b)], [[], "nothing", []]);
});

test("an entry of the same step to another key is not taken for the one this side sent", async (t) => {
  const two = await inContact(t);
  const { sender, postId } = two;
  const real = sender.sendTo;
  sender.sendTo = async function (...given) {
    await real.apply(this, given);
    throw new Error("the process ended here");
  };
  await assert.rejects(() => sender.pokePair(postId), /the process ended here/);
  delete sender.sendTo;
  const [entry] = Object.values(sender.outbox).filter((one) => one.pair_id === postId);
  entry.to_key = Keys.generate().public;
  await sender.pokePair(postId);
  const out = (await kept(sender, postId)).out;
  assert.deepEqual([Object.values(sender.outbox).filter((one) => one.pair_id === postId).length, out.id !== null && out.id !== entry.id], [2, true]);
});

test("forgetting an earlier step leaves the pairing as it is", async (t) => {
  const two = await toTheCode(t);
  const { sender: a, postId } = two;
  const before = await kept(a, postId);
  const [commit] = Object.values(a.outbox).filter((one) => one.pair_id === postId && one.pair_step === "commit").map((one) => one.id);
  assert.equal(before.out.step, "reveal");
  assert.equal((await a.outboxForget(commit)).forgotten, true);
  assert.deepEqual(await kept(a, postId), before);
});

test("a step of a pairing that is over is forgotten as any message", async (t) => {
  const two = await toTheCode(t);
  const { sender: a, receiver: b, postId, code: digits, fake } = two;
  fake.failNext("network");
  const failed = await refusal(() => a.pokePair(postId, { code: digits, name: "kari" }));
  await b.pokePair(postId, { refuse: true });
  assert.deepEqual([await taken(a), (await kept(a, postId)).state], [["refused"], "over"]);
  const said = await a.outboxForget(failed.message_id);
  assert.deepEqual([said.forgotten, said.outcome, "pair_note" in said], [true, "unknown", false]);
});

test("the listener's tidy of the doors takes its turn with the calls a server answers", async (t) => {
  // Run beside a call that writes the scopes, the two writes of scopes.json could each undo the other: a scope lost, or
  // a door back (a review of 12 December 2026).
  const two = await pair(t);
  const { receiver, fake } = two;
  await receiver.scopeNew("stue");
  await receiver.scopeCard("stue", { validFor: 60, once: true });
  fake.time += 3700;
  let release;
  const call = receiver.serial(() => new Promise((resolve) => {
    release = resolve;
  }));
  let tidied = false;
  const real = receiver.doorsOnceTidy.bind(receiver);
  receiver.doorsOnceTidy = async (...given) => {
    tidied = true;
    return real(...given);
  };
  const begun = receiver.pokes.begin(true);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(tidied, false, "not while a call has its turn");
  release();
  await call;
  await begun;
  delete receiver.doorsOnceTidy;
  assert.deepEqual([tidied, receiver.scopeList()], [true, []]);
  // A read made in a call's own turn tidies in that turn: waiting for another turn would wait for itself.
  await receiver.scopeNew("hall");
  await receiver.scopeCard("hall", { validFor: 60, once: true });
  fake.time += 3700;
  assert.deepEqual([(await receiver.serial(() => receiver.pokeList())).doors, receiver.scopeList()], [[], []]);
});

test("a contact held while another ends is kept", async (t) => {
  // An older contact that ended between the two looks contactHold takes put a new list in place of the one it held, and
  // the contact it added to the old one was never kept (a review of 12 December 2026).
  const two = await inContact(t);
  const { sender, clock } = two;
  clock.pass((await sender.contactList())[0].ends_in - 5);
  let looked = 0;
  sender.contactClock = () => {
    looked += 1;
    return [clock.wall + 2 * looked, clock.steady + 2 * looked, clock.boot];
  };
  const [shown] = await sender.contactHold("p-later", "knocker", "Nothing more.", {});
  assert.equal(shown.id, "p-later");
  assert.deepEqual([sender.contacts.map((one) => one.id), (await onDisk(sender)).contacts.map((one) => one.id)], [["p-later"], ["p-later"]]);
});

// ------------------------------------------------------------------------------------------------------- MCP

const MODERN = "2026-07-28";
const VERSION = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";

/** One call to the server serve starts, as a client of 2026-07-28 makes it: what it answered. */
async function mcp(runtime, name, args = {}, { capabilities = { elicitation: { form: {} } }, more = {} } = {}) {
  const output = new PassThrough();
  let text = "";
  output.on("data", (chunk) => {
    text += chunk;
  });
  const meta = { [VERSION]: MODERN, [CAPABILITIES]: capabilities };
  const request = { jsonrpc: "2.0", id: 1, method: name === "tools/list" ? name : "tools/call", params: name === "tools/list" ? { _meta: meta } : { name, arguments: args, _meta: meta, ...more } };
  await serveMcp({ home: runtime.home, version: "test", runtime, input: Readable.from([JSON.stringify(request) + "\n"]), output });
  return JSON.parse(text.trim()).result;
}

/** A call, and the call made again with what the user answered to the question it came back with. */
async function answered(runtime, args, answer) {
  const asked = await mcp(runtime, "aamio_poke_pair", args);
  assert.equal(asked.resultType, "input_required", JSON.stringify(asked));
  const done = await mcp(runtime, "aamio_poke_pair", args, { more: { inputResponses: { aamio_pair_digits: answer }, requestState: asked.requestState } });
  return [done.isError, done.structuredContent, asked];
}

test("over MCP the steps are the model's, and the digits and the yes are the user's", async (t) => {
  const two = await inContact(t);
  const { sender: knocker, receiver: answerer, postId } = two;
  let said = await mcp(knocker, "aamio_poke_pair", { id: postId });
  assert.deepEqual([said.resultType, said.isError, said.structuredContent.did, said.structuredContent.contact.pair.state], ["complete", false, "asked", "invited"], "a step asks the user nothing");
  assert.equal(said.structuredContent.note, `You asked to become partners. Nothing more happens until they join: a read brings their number in, and aamio_poke_pair with id ${postId} then shows the six digits.`);
  assert.deepEqual(await taken(answerer), ["asked"]);
  assert.equal((await mcp(answerer, "aamio_poke_pair", { id: postId })).structuredContent.did, "joined");
  assert.deepEqual(await taken(knocker), ["answered"]);

  // The digits are known: the call comes back with a question that shows this side's, and asks for the other side's.
  const asked = await mcp(knocker, "aamio_poke_pair", { id: postId, name: "kari" });
  const digits = (await kept(knocker, postId)).code;
  assert.deepEqual([asked.resultType, Object.keys(asked).sort()], ["input_required", ["inputRequests", "requestState", "resultType"]]);
  const question = asked.inputRequests.aamio_pair_digits;
  assert.deepEqual([question.method, question.params.mode], ["elicitation/create", "form"]);
  assert.deepEqual(question.params.requestedSchema, { type: "object", properties: { code: {
    type: "string", title: "The six digits the other side shows", description: "six digits, as the other side shows them", minLength: 6, maxLength: 7 } }, required: ["code"] });
  assert.ok(question.params.message.startsWith(`Your agent asks to make the contact ${postId}, the key with prefix ${prefixOf(answerer)}, your aamio partner under the name kari.`), question.params.message);
  assert.ok(question.params.message.includes(`This side shows the six digits ${digits}.`) && question.params.message.includes("never from this agent or in a message"));
  assert.deepEqual([(await kept(knocker, postId)).said, knocker.partners], [null, []], "nothing is said by asking");

  const other = String((Number(digits) + 1) % 1000000).padStart(6, "0");
  let [wrong, told] = await answered(knocker, { id: postId, name: "kari" }, { action: "accept", content: { code: other } });
  assert.deepEqual([wrong, told.error_code, told.error], [true, "pair_code_differs", "the digits the user gave are not the six this side shows, so nothing was said"]);
  assert.equal((await kept(knocker, postId)).said, null);
  [wrong, told] = await answered(knocker, { id: postId, name: "kari" }, { action: "accept", content: { code: digits.slice(0, 3) + " " + digits.slice(3) } });
  assert.deepEqual([wrong, told.did, told.contact.pair.you, knocker.partners], [false, "said_yes", "yes", []]);
  const waits = await mcp(knocker, "aamio_poke_pair", { id: postId, name: "kari" });
  assert.deepEqual([waits.resultType, waits.structuredContent.did, waits.structuredContent.contact.pair.you], ["complete", "nothing", "yes"],
    "the yes is said once: while theirs is awaited, the call made again asks nothing");
  assert.deepEqual(await taken(answerer), ["code", "heard_yes"]);
  [wrong, told] = await answered(answerer, { id: postId, name: "ola" }, { action: "accept", content: { code: digits } });
  assert.deepEqual([wrong, told.contact.pair.state, answerer.partners.map((p) => p.name)], [false, "done", ["ola"]]);
  assert.deepEqual([await taken(knocker), knocker.partners.map((p) => p.name)], [["agreed"], ["kari"]]);
  // The yes is said, so the call made again asks nothing and says where it stands.
  said = await mcp(knocker, "aamio_poke_pair", { id: postId, name: "kari" });
  assert.deepEqual([said.resultType, said.structuredContent.did, said.structuredContent.contact.pair.state], ["complete", "nothing", "done"]);
});

test("over MCP no digits, no yes and no no are taken from the model", async (t) => {
  const two = await toTheCode(t);
  const { sender, postId, code: digits } = two;
  for (const given of [{ code: digits }, { refuse: true }, { yes: true }, { code: digits, name: "kari" }]) {
    const said = await mcp(sender, "aamio_poke_pair", { id: postId, ...given });
    const extra = Object.keys(given).filter((field) => field !== "name").sort();
    assert.deepEqual([said.resultType, said.isError, said.structuredContent.given], ["complete", true, extra], JSON.stringify(given));
    assert.ok(said.structuredContent.error.startsWith("aamio_poke_pair takes an id and a name and nothing else, and was given "));
    assert.ok(said.structuredContent.fix.includes("come from the user, in the question this server puts to them, never from the conversation"));
  }
  assert.equal((await kept(sender, postId)).said, null, "and none of it was a word of the user's");
  for (const bad of ["Ola Nordmann", "x".repeat(33), 7, ""]) {
    const said = (await mcp(sender, "aamio_poke_pair", { id: postId, name: bad })).structuredContent;
    assert.ok(said.error.startsWith("name must be 1 to 32 letters") && said.given === bad, JSON.stringify(said));
  }
  assert.equal((await mcp(sender, "aamio_poke_pair", { name: "kari" })).structuredContent.error_code, "invalid_pair");
  const tool = (await mcp(sender, "tools/list")).tools.find((one) => one.name === "aamio_poke_pair");
  assert.deepEqual([Object.keys(tool.inputSchema.properties), tool.inputSchema.required], [["id", "name"], ["id"]]);
  assert.deepEqual([tool.annotations.readOnlyHint, tool.annotations.destructiveHint], [false, true]);
  assert.ok(tool.description.includes("this tool takes no digits, no yes and no no from you"));
});

test("over MCP declining is the user's no, and closing the question says nothing", async (t) => {
  const two = await toTheCode(t);
  const { sender, receiver, postId } = two;
  let [wrong, said] = await answered(sender, { id: postId, name: "kari" }, { action: "cancel" });
  assert.deepEqual([wrong, said.action, said.contact.pair.state, said.contact.pair.you], [false, "cancel", "code", null]);
  assert.equal(said.note, "The user closed the question without answering, so nothing was said. Call aamio_poke_pair again when they are ready, while the contact lives.");
  assert.deepEqual(await steps(receiver), []);
  for (const answer of [{ action: "accept", content: { code: "12345" } }, { action: "accept", content: {} }, { action: "accept", content: { code: 123456 } }]) {
    [wrong, said] = await answered(sender, { id: postId, name: "kari" }, answer);
    assert.deepEqual([wrong, said.error, (await kept(sender, postId)).said], [true, "what the user gave is not six digits, so nothing was said", null]);
  }
  [wrong, said] = await answered(sender, { id: postId, name: "kari" }, { action: "decline" });
  assert.deepEqual([wrong, said.action, said.did, said.contact.pair.why], [false, "decline", "said_no", "refused_here"]);
  assert.deepEqual([await taken(receiver), sender.partners], [["refused"], []]);
  const after = await mcp(sender, "aamio_poke_pair", { id: postId, name: "kari" });
  assert.deepEqual([after.resultType, after.structuredContent.contact.pair.state], ["complete", "over"], "a pairing that is over asks the user nothing");
});

test("over MCP an app that cannot show the question gets the command line's way", async (t) => {
  let two = await toTheCode(t);
  let said = await mcp(two.sender, "aamio_poke_pair", { id: two.postId, name: "kari" }, { capabilities: {} });
  assert.deepEqual([said.isError, said.structuredContent.error_code, said.structuredContent.contact.pair.code], [true, "no_dialog", two.code]);
  assert.equal(said.structuredContent.error, "this app did not say it can show the user a form (the elicitation capability of MCP), so the user was not asked and nothing was said for them");
  assert.ok(said.structuredContent.by_hand.command.endsWith(`poke pair ${two.postId} --code DIGITS --name kari`) && said.structuredContent.by_hand.command.includes(two.sender.home));
  assert.ok(said.structuredContent.fix.includes("with the six digits the other side shows in place of DIGITS"));
  assert.equal((await kept(two.sender, two.postId)).said, null);
  // An answer with no question of this server's is no word of the user's.
  const forged = await mcp(two.receiver, "aamio_poke_pair", { id: two.postId, name: "ola" }, { more: { inputResponses: { aamio_pair_digits: { action: "accept", content: { code: two.code } } }, requestState: "e30.0000" } });
  assert.deepEqual([forged.isError, forged.structuredContent.error_code, (await kept(two.receiver, two.postId)).said], [true, "no_dialog", null]);
  // With no name to call them, the user is not asked: the name is in the question.
  said = await mcp(two.receiver, "aamio_poke_pair", { id: two.postId });
  assert.deepEqual([said.resultType, said.isError, said.structuredContent.error_code], ["complete", true, "pair_name_needed"]);
  // The steps before the digits need no question, so they are done whatever the app can show.
  two = await inContact(t);
  said = await mcp(two.sender, "aamio_poke_pair", { id: two.postId }, { capabilities: {} });
  assert.deepEqual([said.isError, said.structuredContent.did, (await kept(two.sender, two.postId)).state], [false, "asked", "invited"]);
});

// A door is the owner's to make, on the command line, and the card tool says of itself that it changes nothing: one that
// marked a scope to be taken out of the home, with its key, would say something untrue.
test("over MCP no door is made for one invitation", async (t) => {
  const two = await pair(t);
  await two.receiver.scopeNew("stue");
  const tool = (await mcp(two.receiver, "tools/list")).tools.find((one) => one.name === "aamio_scope_card");
  assert.deepEqual([Object.keys(tool.inputSchema.properties), tool.annotations.readOnlyHint], [["scope", "name", "valid_for", "via"], true]);
  for (const given of [true, false, "yes"]) {
    const refused = await mcp(two.receiver, "aamio_scope_card", { scope: "stue", once: given });
    assert.deepEqual([refused.isError, refused.structuredContent.error_code], [true, "invalid_arguments"], String(given));
  }
  const made = await mcp(two.receiver, "aamio_scope_card", { scope: "stue" });
  assert.deepEqual([made.isError, "once" in made.structuredContent, "once" in two.receiver.scopeNamed("stue"), (await two.receiver.pokeList()).doors], [false, false, false, []]);
});

// ---------------------------------------------------------------------------------------------- the command line

test("the command line takes the step, the digits, the name and the no, each command a process of its own", async (t) => {
  const fake = new FakeAamio({ now: Math.floor(Date.now() / 1000) });
  const { cli } = await serveFake(t, fake);
  const root = await mkdtemp(join(tmpdir(), "aamio-node-pairing-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [a, b] = [join(root, "a"), join(root, "b")];
  const json = (done) => JSON.parse(done.stdout);
  const prefix = json(await cli(b, "init")).hash_prefix;
  json(await cli(a, "init"));
  const postId = json(await cli(a, "poke", "send", "--to", prefix)).post.id;
  json(await cli(b, "poke", "list"));
  assert.equal(json(await cli(b, "poke", "answer", postId, "--text", "Hi.")).outcome, "delivered");
  json(await cli(a, "read"));
  assert.equal(json(await cli(a, "poke", "pair", postId)).did, "asked");
  assert.deepEqual(json(await cli(b, "read")).messages.map((entry) => entry.body.data.aamio_pair.taken), ["asked"]);
  assert.equal(json(await cli(b, "poke", "pair", postId)).did, "joined");
  json(await cli(a, "read"));
  const shown = json(await cli(a, "poke", "pair", postId));
  const digits = shown.contact.pair.code;
  assert.deepEqual([shown.did, /^[0-9]{6}$/.test(digits)], ["showed", true]);
  json(await cli(b, "read"));
  const wrong = await cli(a, "poke", "pair", postId, "--code", String((Number(digits) + 1) % 1000000).padStart(6, "0"), "--name", "kari");
  assert.deepEqual([wrong.status, json(wrong).error_code], [1, "pair_code_differs"]);
  assert.equal(json(await cli(a, "poke", "pair", postId, "--code", digits, "--name", "kari")).did, "said_yes");
  json(await cli(b, "read"));
  const done = json(await cli(b, "poke", "pair", postId, "--code", digits, "--name", "ola"));
  assert.deepEqual([done.did, done.contact.pair.state, done.contact.pair.name], ["said_yes", "done", "ola"]);
  const read = json(await cli(a, "read"));
  assert.deepEqual([read.messages.map((entry) => entry.body.data.aamio_pair.taken), read.attention.filter((note) => note.state === "pair_done").length], [["agreed"], 1]);
  assert.deepEqual([json(await cli(a, "partner", "list")).partners.map((p) => p.name), json(await cli(b, "partner", "list")).partners.map((p) => p.name)], [["kari"], ["ola"]]);
  const no = await cli(a, "poke", "pair", postId, "--no", "--code", digits);
  assert.deepEqual([no.status, json(no).error_code], [1, "invalid_pair"]);
  const card = json(await cli(b, "scope", "new", "stue")) && json(await cli(b, "scope", "card", "stue", "--once"));
  assert.deepEqual([card.once, json(await cli(b, "poke", "list")).doors], [true, ["stue"]]);
});
