// Receipts of kind 3 and 4, and a new session when the last is young, through the carrier.
//
// Contract 3, A7.1 and A7.2, decided 28 November 2026. In the field a device that had started again refused messages in a
// session it had forgotten, and the sender went on in it for about four minutes over LoRa. Now the receiver answers such
// a message with a receipt of kind 4, and one in a session that expired for good with one of kind 3; the sender closes
// its own session at the first of them, gives up what waited in it as the kind says, and tells the user once. And an ask
// from a partner whose last session is young is taken as a restart there, so the next message goes in a new session.
// The same as aamio-python's test_carrier_session_unknown.py.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keys } from "../src/aamio.js";
import * as carry from "../src/carry.js";
import { Carrier } from "../src/node-carrier.js";
import { CarryState, profile } from "../src/node-carry-state.js";

const parties = JSON.parse(readFileSync(new URL("./carry_v1_vectors.json", import.meta.url), "utf8")).parties;
const keys = (name) => Keys.fromSeedHex(parties[name].seed);
const unhex = (text) => Uint8Array.from(text.match(/../g) ?? [], (pair) => parseInt(pair, 16));
const pk = (name) => unhex(parties[name].pk);
const same = (one, other) => one.length === other.length && one.every((byte, index) => byte === other[index]);
const text = (value) => new TextEncoder().encode(value);
const PROFILE = profile({ mode: "sealed" });
const YOUNG = PROFILE.lifetime - PROFILE.challengeWindow;
const NOW = 1_794_700_000;
const NAMES = [["A", "alice"], ["B", "bob"], ["C", "carol"]];

// What a carrier asks of its transport, with frames handed to it as if they had been heard. Nothing goes out.
class Medium {
  name = "stub";
  properties = { max_frame_up: 4096, max_frame_down: 4096 };
  heard = [];

  async poll() {
    const heard = this.heard;
    this.heard = [];
    return heard.map((frame) => ["received", "there", frame]);
  }

  room() { return 0; }
  checkTime() {}
  waitingForRoom() {}
}

// One home's state with a carrier on a stub medium, and what the carrier said.
function side(name, known, clock, profileIn = PROFILE) {
  const at = { keys: keys(name), state: new CarryState(keys(name)), medium: new Medium(), lines: [], notes: [], attention: [] };
  at.carrier = new Carrier(at.state, at.medium, profileIn, known.map(pk), {
    clock: () => clock.now, wall: () => NOW, log: (line) => at.lines.push(line), note: (line) => at.notes.push(line),
    nameOf: (key) => (NAMES.find(([party]) => same(pk(party), key)) ?? [null, "someone"])[1],
    attention: (state, said) => at.attention.push([state, said]),
  });
  return at;
}

async function hear(at, envelope) {
  at.medium.heard.push(...carry.split(envelope, at.medium.properties.max_frame_up));
  await at.carrier.pump(0);
}

const queued = (at) => at.carrier.queue.map(([frames, to]) => [carry.reassemble(frames), to]);
const kindOf = (envelope) => carry.read(envelope, keys("B"), [pk("A")]).kind;

// alice's carrier asked bob for a session and took bob's challenge: bob's state and the session.
async function openedAt(alice, profileIn = PROFILE) {
  const bob = new CarryState(keys("B"));
  const session = alice.carrier.open(pk("B"));
  const ask = queued(alice).at(-1)[0];
  const [, challenge] = bob.deliver(ask, [pk("A")], profileIn, 0, NOW);
  await hear(alice, challenge);
  assert.ok(same(alice.carrier.usableSession(pk("B"), YOUNG), session));
  return { bob, session };
}

test("a device that forgot the session answers with kind 4, and the sender stops at once", async () => {
  const clock = { now: 1000 };
  const alice = side("A", ["B"], clock);
  const { bob, session } = await openedAt(alice);
  const first = alice.carrier.send(pk("B"), session, text("en"));
  const second = alice.carrier.send(pk("B"), session, text("to"));
  const sent = queued(alice).slice(-2).map(([envelope]) => envelope);

  // bob started again with nothing kept, as a device with its sessions in memory: a new state, and a carrier on it.
  const forgot = side("B", ["A"], { now: 1000 });
  await hear(forgot, sent[1]);
  assert.deepEqual(forgot.carrier.refused, ["carry_session_unknown"]);
  const answers = queued(forgot);
  assert.equal(answers.length, 1);
  assert.equal(answers[0][1], "there", "the receipt goes back where the frame came from");
  assert.deepEqual(carry.read(answers[0][0], keys("A"), [pk("B")]).content, carry.receiptBody(carry.SESSION_UNKNOWN, session, 2, sent[1]));
  assert.ok(forgot.lines.some((line) => line.endsWith("carry_session_unknown, answered with a receipt of kind 4 1")), forgot.lines.join("\n"));
  await hear(forgot, sent[1]);
  assert.equal(queued(forgot).length, 1, "a copy within 10 seconds gets none");

  await hear(alice, answers[0][0]);

  assert.equal(alice.state.outcome(first), "unknown");
  assert.equal(alice.state.outcome(second), "unknown", "neither is sent again");
  assert.equal(alice.carrier.messages.size, 0);
  assert.equal(alice.carrier.usableSession(pk("B"), YOUNG), null, "the next message asks for a new session");
  assert.equal(alice.state.sendable(pk("B"), session), false);
  assert.equal(alice.notes.length, 1, alice.notes.join("\n"));
  assert.ok(alice.notes[0].includes("bob did not know the session") && alice.notes[0].includes("1 other message that waited in the session"), alice.notes[0]);
  await hear(alice, answers[0][0]);
  assert.equal(alice.notes.length, 1, "the same receipt again is not said again");
  // A late receipt of kind 1 for the first still confirms it, and opens nothing.
  await hear(alice, bob.deliver(sent[0], [pk("A")], PROFILE, 1, NOW)[1]);
  assert.equal(alice.state.outcome(first), "confirmed");
  assert.equal(alice.carrier.usableSession(pk("B"), YOUNG), null);
});

test("a stranger with alice's hint gets bob to answer, and alice takes nothing from it", async () => {
  const readable = profile({ mode: "readable" });
  const clock = { now: 1000 };
  const alice = side("A", ["B"], clock, readable);
  const { session } = await openedAt(alice, readable);
  alice.carrier.send(pk("B"), session, text("en"));

  const forged = carry.write(keys("C"), pk("B"), carry.READABLE, carry.MESSAGE, carry.BOUND, new Uint8Array(8), 1, 0, text("hei"),
    { binding: new Uint8Array(16) });
  forged.set(carry.hint(pk("A")), 11);
  let answer = null;
  try {
    new CarryState(keys("B")).deliver(forged, [pk("A")], readable, 0, NOW);
  } catch (error) {
    assert.equal(error.code, "carry_session_unknown");
    assert.equal(error.reading, null, "the sender could not be verified");
    assert.equal(error.answers.length, 1);
    assert.ok(same(error.answers[0][0], pk("A")));
    answer = error.answers[0][1];
  }
  assert.ok(answer !== null, "taken");

  await hear(alice, answer);

  assert.deepEqual(alice.carrier.refused, ["carry_receipt_unknown"], "the hash matches nothing in alice's outbox");
  assert.ok(same(alice.carrier.usableSession(pk("B"), YOUNG), session));
  assert.deepEqual(alice.notes, []);
});

test("kind 3 closes the session, and the others that wait each get their own answer", async () => {
  const clock = { now: 1000 };
  const alice = side("A", ["B"], clock);
  const { bob, session } = await openedAt(alice);
  // bob takes the open alice queued, and the first message, then starts again and loses the anchor.
  const opening = queued(alice).map(([envelope]) => envelope).find((envelope) => kindOf(envelope) === carry.OPEN);
  assert.equal(bob.deliver(opening, [pk("A")], PROFILE, 0, NOW)[0], "accepted");
  const first = alice.carrier.send(pk("B"), session, text("en"));
  const second = alice.carrier.send(pk("B"), session, text("to"));
  const sent = queued(alice).slice(-2).map(([envelope]) => envelope);
  assert.equal(bob.deliver(sent[0], [pk("A")], PROFILE, 1, NOW)[0], "accepted");
  bob.restart();
  let answer = null;
  try {
    bob.deliver(sent[1], [pk("A")], PROFILE, 0, NOW);
  } catch (error) {
    assert.equal(error.code, "carry_session_expired");
    answer = error.answers[0][1];
  }
  assert.ok(answer !== null, "taken after the restart");

  await hear(alice, answer);

  assert.equal(alice.state.outcome(second), "unknown");
  assert.equal(alice.state.outcome(first), "waiting", "kind 3 is about its own message: the first may have been stored before the restart");
  assert.ok(alice.carrier.messages.has(first) && !alice.carrier.messages.has(second));
  assert.equal(alice.carrier.usableSession(pk("B"), YOUNG), null);
  assert.equal(alice.notes.length, 1);
  assert.ok(alice.notes[0].includes(`bob did not store ${second}`) && alice.notes[0].includes("new message"), alice.notes[0]);
  // The copy of the first that goes again gets its receipt of kind 1: it was stored before the restart.
  const [result, receipt] = bob.deliver(sent[0], [pk("A")], PROFILE, 1, NOW);
  assert.equal(result, "duplicate");
  await hear(alice, receipt);
  assert.equal(alice.state.outcome(first), "confirmed");
});

test("an ask from a partner whose last session is young moves the next message to a new session", async () => {
  const clock = { now: 1000 };
  const alice = side("A", ["B"], clock);
  const { bob, session } = await openedAt(alice);

  // Two asks from bob before any of its sessions is open: a double ask, not a restart (finding 10).
  const [, firstAsk] = bob.ask(pk("A"), PROFILE, 0);
  await hear(alice, firstAsk);
  await hear(alice, bob.ask(pk("A"), PROFILE, 0)[1]);
  assert.ok(same(alice.carrier.usableSession(pk("B"), YOUNG), session));
  // bob opens the first.
  const challenge = queued(alice).map(([envelope]) => envelope).find((envelope) => kindOf(envelope) === carry.CHALLENGE);
  const [, bobOpen] = bob.deliver(challenge, [pk("A")], PROFILE, 1, NOW);
  await hear(alice, bobOpen);
  // An ask that is refused counts for nothing: the first again is a session id in use.
  await hear(alice, firstAsk);
  assert.equal(alice.carrier.refused.at(-1), "carry_session_in_use");
  assert.ok(same(alice.carrier.usableSession(pk("B"), YOUNG), session));

  // bob starts again, 40 seconds on, with nothing kept, and asks for a new session.
  clock.now += 40;
  await hear(alice, new CarryState(keys("B")).ask(pk("A"), PROFILE, 0)[1]);

  assert.equal(alice.carrier.usableSession(pk("B"), YOUNG), null, "the next message to bob goes in a new session");
  const said = alice.lines.filter((line) => line.includes("taken as a restart"));
  assert.equal(said.length, 1, alice.lines.join("\n"));
  assert.ok(said[0].includes("bob asked for a new session 40 s after opening one"), said[0]);
  assert.deepEqual(alice.notes, []);
  assert.deepEqual(alice.attention, [], "a guess goes to the log only");
  assert.equal(alice.state.sendable(pk("B"), session), true, "the session is not closed: what waits in it may still go");
});

test("an ask when the last session is old is the ordinary one", async () => {
  // This guards behaviour that is not to change, so it passes on 0.8.3 too: an ask after L - W is no restart.
  const clock = { now: 1000 };
  const alice = side("A", ["B"], clock);
  const { bob } = await openedAt(alice);
  await hear(alice, bob.ask(pk("A"), PROFILE, 0)[1]);
  const challenge = queued(alice).map(([envelope]) => envelope).find((envelope) => kindOf(envelope) === carry.CHALLENGE);
  await hear(alice, bob.deliver(challenge, [pk("A")], PROFILE, 1, NOW)[1]);

  clock.now += YOUNG;
  await hear(alice, bob.ask(pk("A"), PROFILE, YOUNG)[1]);

  assert.deepEqual(alice.lines.filter((line) => line.includes("taken as a restart")), []);
});

// Release check of 28 November, point 2: the one new write is the sender's, when kind 3 or 4 closes its session. When it
// fails, nothing more is answered until a restart reads the file, which still has the session open and both messages
// waiting; the next receipt of kind 4 for them closes it then. The receiver writes only the time floor it kept before,
// and when that fails, nothing goes back.
test("a receipt of kind 4 whose write fails changes nothing that is kept, and a receiver whose floor cannot be kept sends none", async () => {
  const { mkdtempSync, mkdirSync, rmSync, rmdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "aamio-kind-4-store-"));
  try {
    const pathA = join(root, "a", "carry.json");
    const stateA = new CarryState(keys("A"), pathA);
    const [session, ask] = stateA.ask(pk("B"), PROFILE, 0);
    const [, challenge] = new CarryState(keys("B")).deliver(ask, [pk("A")], PROFILE, 0, NOW);
    stateA.deliver(challenge, [pk("B")], PROFILE, 0, NOW);
    const sent = [stateA.send(pk("B"), session, text("en"), PROFILE), stateA.send(pk("B"), session, text("to"), PROFILE)];
    let answer = null;
    try {
      new CarryState(keys("B")).deliver(sent[1], [pk("A")], PROFILE, 0, NOW);
    } catch (error) {
      answer = error.answers[0][1];
    }
    mkdirSync(pathA + ".tmp");
    assert.throws(() => stateA.deliver(answer, [pk("B")], PROFILE, 1, NOW + 1), (error) => error.code === "carry_storage_failed");
    rmdirSync(pathA + ".tmp");
    const again = new CarryState(keys("A"), pathA);
    const hexOf = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    const marks = [1, 2].map((counter) => `${hexOf(pk("B"))}:${hexOf(session)}:${counter}`);
    assert.deepEqual(marks.map((key) => again.outcome(key)), ["waiting", "waiting"]);
    assert.equal(again.sendable(pk("B"), session), true);
    assert.equal(again.deliver(answer, [pk("B")], PROFILE, 0, NOW + 2)[0], "accepted");
    assert.deepEqual(marks.map((key) => again.outcome(key)), ["unknown", "unknown"]);
    assert.equal(again.sendable(pk("B"), session), false);

    const pathB = join(root, "b", "carry.json");
    mkdirSync(pathB + ".tmp", { recursive: true });
    assert.throws(() => new CarryState(keys("B"), pathB).deliver(sent[1], [pk("A")], PROFILE, 0, NOW),
      (error) => error.code === "carry_storage_failed" && error.answers.length === 0);
    rmdirSync(pathB + ".tmp");
    assert.throws(() => new CarryState(keys("B"), pathB).deliver(sent[1], [pk("A")], PROFILE, 0, NOW),
      (error) => error.code === "carry_session_unknown" && error.answers.length === 1 && same(error.answers[0][0], pk("A")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// alice asked bob for two sessions, a second apart, and bob took both opens: bob's state, the older and the newer.
async function twoYoungSessions(alice, clock) {
  const bob = new CarryState(keys("B"));
  const openOne = async () => {
    const session = alice.carrier.open(pk("B"));
    const [, challenge] = bob.deliver(queued(alice).at(-1)[0], [pk("A")], PROFILE, clock.now, NOW);
    await hear(alice, challenge);
    assert.equal(bob.deliver(queued(alice).at(-1)[0], [pk("A")], PROFILE, clock.now, NOW)[0], "accepted");
    return session;
  };
  const older = await openOne();
  clock.now += 1;
  return { bob, older, newer: await openOne() };
}

test("a receipt of kind 3 or 4 for the newest of two young sessions leaves neither for the next message", async () => {
  // The review of 28 November 2026: the session a receipt of kind 3 or 4 closed was taken out of those answered, and the
  // next message went in the one answered before it, as young. Now the newest decides; a late negative receipt for the
  // older one leaves the newer in use.
  for (const kind of [carry.NOT_STORED, carry.SESSION_UNKNOWN]) {
    for (const newest of [true, false]) {
      const clock = { now: 1000 };
      const alice = side("A", ["B"], clock);
      let { bob, older, newer } = await twoYoungSessions(alice, clock);
      const key = alice.carrier.send(pk("B"), newest ? newer : older, text("test"));
      const wire = queued(alice).at(-1)[0];
      if (kind === carry.NOT_STORED) bob.restart();
      else bob = new CarryState(keys("B"));
      let answer = null;
      try {
        bob.deliver(wire, [pk("A")], PROFILE, clock.now, NOW);
      } catch (error) {
        answer = error.answers[0][1];
      }
      assert.equal(carry.read(answer, keys("A"), [pk("B")]).content[0], kind);
      await hear(alice, answer);
      assert.equal(alice.state.outcome(key), "unknown");
      const usable = alice.carrier.usableSession(pk("B"), YOUNG);
      if (newest) assert.equal(usable, null, `kind ${kind}, the newest`);
      else assert.ok(same(usable, newer), `kind ${kind}, the older`);
      assert.equal(alice.carrier.endedBy(key), kind === carry.NOT_STORED ? "not_stored" : "session_unknown");
    }
  }
});

test("a late receipt of kind 4 for a message confirmed before keeps it confirmed in what the user hears", async () => {
  const clock = { now: 1000 };
  const alice = side("A", ["B"], clock);
  const { bob, session } = await openedAt(alice);
  const opening = queued(alice).map(([envelope]) => envelope).find((envelope) => kindOf(envelope) === carry.OPEN);
  assert.equal(bob.deliver(opening, [pk("A")], PROFILE, 0, NOW)[0], "accepted");
  const first = alice.carrier.send(pk("B"), session, text("en"));
  const second = alice.carrier.send(pk("B"), session, text("to"));
  const sent = queued(alice).slice(-2).map(([envelope]) => envelope);
  await hear(alice, bob.deliver(sent[0], [pk("A")], PROFILE, 1, NOW)[1]);
  assert.equal(alice.state.outcome(first), "confirmed");
  try {
    new CarryState(keys("B")).deliver(sent[0], [pk("A")], PROFILE, 0, NOW);
  } catch (error) {
    await hear(alice, error.answers[0][1]);
  }
  assert.equal(alice.state.outcome(first), "confirmed");
  assert.equal(alice.state.outcome(second), "unknown");
  assert.equal(alice.notes.length, 1, alice.notes.join("\n"));
  assert.ok(alice.notes[0].includes(`${first} was confirmed before and stays confirmed`) && alice.notes[0].includes("1 other message that waited in the session"), alice.notes[0]);
  assert.equal(alice.carrier.endedBy(first), null);
  assert.equal(alice.carrier.endedBy(second), "session_unknown_other");
});

test("kind 4 goes only to the candidates whose profile has the mode of the message", () => {
  // Two known keys share a hint and have profiles of different modes, which the vectors cannot hold: a readable bound
  // message is answered to the one whose profile is readable, and to no other (A7.1).
  const readable = profile({ mode: "readable" });
  const profiles = new Map([[Buffer.from(pk("D")).toString("hex"), PROFILE], [Buffer.from(pk("E")).toString("hex"), readable]]);
  const message = carry.write(keys("E"), pk("B"), carry.READABLE, carry.MESSAGE, carry.BOUND, new Uint8Array(8), 1, 0, text("hei"), { binding: new Uint8Array(16) });
  assert.throws(() => new CarryState(keys("B")).deliver(message, [pk("D"), pk("E")], (key) => profiles.get(Buffer.from(key).toString("hex")), 0, NOW),
    (error) => error.code === "carry_session_unknown" && error.answers.length === 1 && same(error.answers[0][0], pk("E")));
});
