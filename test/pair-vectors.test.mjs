/**
 * Pairing against pair_vectors.json, the file aamio-python's tests/test_pair_vectors.py and aamio-php are tested
 * against as well.
 *
 * The commitment and the six digits, what each side makes of each step, what is offered, bound, shown and said, and
 * what a new partner's name is: the same from the same input in all three runtimes, since the two sides of a pairing
 * may run any two of them, and a home is read by whichever of them runs in it. The file is made from the reference in
 * aamio-python and copied here as it is; a change to any of this is a change to the file, and the other two editions
 * follow it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import * as pair from "../src/node-pair.js";
import { NEW_PARTNER_NAME, isNewPartnerName } from "../src/node-runtime.js";

const RAW = readFileSync(new URL("./pair_vectors.json", import.meta.url));
const VECTORS = JSON.parse(RAW.toString("utf8"));
// The reference beside this repository, when it is there: the file is copied from it as it is.
const REFERENCE = new URL("../../aamio-python/tests/pair_vectors.json", import.meta.url);
const copy = (value) => JSON.parse(JSON.stringify(value));

/** What was made, as JSON carries it. A field that is undefined is a field JSON would drop without a word, so it fails here. */
function plain(value, where = "the answer") {
  if (value === undefined) assert.fail(`${where} is undefined`);
  if (Array.isArray(value)) return value.map((one, index) => plain(one, `${where}[${index}]`));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, one]) => [name, plain(one, `${where}.${name}`)]));
  return value;
}

/** The same value, and written the same: its fields in the same order. */
function same(made, expected, about) {
  assert.deepEqual(plain(made, about), expected, about);
  assert.equal(JSON.stringify(made), JSON.stringify(expected), `${about}: written the same`);
}

test("the file is the reference's, byte for byte", { skip: existsSync(REFERENCE) ? false : "no aamio-python checkout beside this one" }, () => {
  assert.ok(RAW.equals(readFileSync(REFERENCE)), "test/pair_vectors.json is not aamio-python's tests/pair_vectors.json: copy it again");
});

test("the words and the numbers are the ones the file names", () => {
  assert.deepEqual([pair.PAIR_LABEL, pair.PAIR_VERSION, pair.NUMBER_BYTES, pair.VIA_MOST], [VECTORS.label, VECTORS.version, VECTORS.number_bytes, VECTORS.via_most]);
  assert.deepEqual([VECTORS.label, VECTORS.version, VECTORS.number_bytes, VECTORS.via_most], ["aamio-pair-v1", 1, 16, 8]);
  assert.deepEqual([pair.PAIR_STEPS, pair.PAIR_STATES, pair.PAIR_FIELDS], [VECTORS.steps, VECTORS.states, VECTORS.fields]);
  assert.equal(pair.PAIR_TEXT, VECTORS.text);
  same(pair.PAIR_TOLD, VECTORS.told, "what a step was, in words");
  same(pair.PAIR_NOTED, VECTORS.noted, "the steps the owner is told of");
  same(pair.PAIR_OVER, VECTORS.over, "why a pairing is over, in words");
  assert.deepEqual([pair.PAIR_OVER_OTHER, NEW_PARTNER_NAME], [VECTORS.over_other, VECTORS.new_name]);
  assert.equal(pair.PAIR_TOLD_WAITING, VECTORS.told_waiting);
  assert.deepEqual([[...pair.PAIR_YES], VECTORS.yes], [["left", "waiting", "sending"], ["left", "waiting", "sending"]]);
});

test("a step as one value, for finding its send again", () => {
  assert.ok(VECTORS.digest.length >= 7);
  for (const vector of VECTORS.digest) {
    assert.ok(vector.message !== null && typeof vector.message === "object" && pair.PAIR_STEPS.includes(vector.message.step), vector.about);
    assert.equal(pair.pairDigest(copy(vector.message)), vector.digest, vector.about);
    assert.equal(vector.digest, createHash("sha256").update(JSON.stringify(vector.message), "utf8").digest("hex"), `${vector.about}: sha256 over the step as it is sent`);
  }
});

test("the commitment, as every runtime and a device by hand make it", () => {
  assert.ok(VECTORS.commitment.length >= 7);
  for (const vector of VECTORS.commitment) {
    const made = pair.pairCommitment(vector.id, vector.key_a, vector.key_b, vector.number_a);
    assert.equal(made, vector.commitment, vector.about);
    const byHand = `["aamio-pair-v1","commit","${vector.id}","${vector.key_a}","${vector.key_b}","${vector.number_a}"]`;
    assert.equal(made, createHash("sha256").update(byHand, "ascii").digest("hex"), `${vector.about}: sha256 over a JSON list of plain text with no spaces`);
  }
  assert.equal(new Set(VECTORS.commitment.map((vector) => vector.commitment)).size, VECTORS.commitment.length);
});

test("the six digits, always six, from the first six bytes of the digest", () => {
  assert.ok(VECTORS.code.length >= 9);
  for (const vector of VECTORS.code) {
    const made = pair.pairCode(vector.id, vector.key_a, vector.key_b, vector.number_a, vector.number_b);
    assert.equal(made, vector.code, vector.about);
    assert.match(made, /^[0-9]{6}$/, vector.about);
    const byHand = `["aamio-pair-v1","code","${vector.id}","${vector.key_a}","${vector.key_b}","${vector.number_a}","${vector.number_b}"]`;
    const first = createHash("sha256").update(byHand, "ascii").digest().readUIntBE(0, 6);
    assert.equal(made, String(first % 1000000).padStart(6, "0"), `${vector.about}: by hand`);
  }
  assert.equal(new Set(VECTORS.code.map((vector) => vector.code)).size, VECTORS.code.length, "no two of the file's cases show the same digits");
});

test("which of two keys stays when both started at once", () => {
  assert.ok(VECTORS.stays.length >= 9);
  for (const vector of VECTORS.stays) {
    assert.equal(pair.pairStays(vector.own, vector.their), vector.stays, vector.about);
    assert.equal(pair.pairStays(vector.their, vector.own), !vector.stays, `${vector.about}: exactly one of two keys stays`);
  }
});

test("what a number, an id and the media of a yes are", () => {
  for (const vector of VECTORS.number) assert.equal(pair.isPairNumber(vector.value), vector.fits, `a number: ${vector.about}`);
  for (const vector of VECTORS.id) assert.equal(pair.isPairId(vector.value), vector.fits, `an id: ${vector.about}`);
  for (const vector of VECTORS.media) {
    const value = copy(vector.value);
    same(pair.pairMedia(value), vector.media, `media: ${vector.about}`);
    assert.deepEqual(value, vector.value, `${vector.about}: what was given is as it was`);
  }
  assert.ok(VECTORS.number.length >= 13 && VECTORS.id.length >= 14 && VECTORS.media.length >= 17);
});

test("a step as it is read out of a message, or why it is none", () => {
  assert.ok(VECTORS.read.length >= 34);
  for (const vector of VECTORS.read) {
    const data = copy(vector.data);
    const [message, why] = pair.pairRead(data);
    if (vector.message === null) assert.equal(message, null, vector.about);
    else same(message, vector.message, vector.about);
    assert.equal(why, vector.why, vector.about);
    assert.deepEqual(data, vector.data, `${vector.about}: what was given is as it was`);
  }
  // 1 and 1.0 are one number here, and JSON does not tell them apart: the file cannot hold the case.
  assert.deepEqual(pair.pairRead(JSON.parse('{"v": 1.0, "id": "abc", "step": "no"}')), [{ v: 1, id: "abc", step: "no" }, null]);
  assert.deepEqual(pair.pairRead({ v: 1.5, id: "abc", step: "no" }), [null, "not_this_version"]);
});

test("what this side does: it starts, joins, shows its number, says yes or says no", () => {
  for (const vector of VECTORS.start) {
    const [made, message] = pair.pairStart(vector.id, vector.own, vector.their, vector.number);
    same(made, vector.pair, vector.about);
    same(message, vector.message, vector.about);
    assert.deepEqual(Object.keys(made), VECTORS.fields, vector.about);
  }
  for (const vector of VECTORS.join) {
    const before = copy(vector.before);
    const [made, message] = pair.pairJoin(before, vector.id, vector.number);
    same(made, vector.pair, vector.about);
    same(message, vector.message, vector.about);
    assert.deepEqual(before, vector.before, `${vector.about}: what was given is as it was`);
  }
  for (const vector of VECTORS.reveal) {
    const before = copy(vector.before);
    const [made, message] = pair.pairReveal(before, vector.id, vector.own, vector.their);
    same(made, vector.pair, vector.about);
    same(message, vector.message, vector.about);
    assert.deepEqual(before, vector.before, `${vector.about}: what was given is as it was`);
  }
  for (const vector of VECTORS.confirm) {
    const before = copy(vector.before);
    const via = copy(vector.via);
    const [made, message] = pair.pairConfirm(before, vector.id, vector.name, via);
    same(made, vector.pair, vector.about);
    same(message, vector.message, vector.about);
    assert.deepEqual(before, vector.before, `${vector.about}: what was given is as it was`);
    assert.ok(made.via !== via && message.via !== via && made.via !== message.via, `${vector.about}: what was given is copied, never kept`);
  }
  for (const vector of VECTORS.refuse) {
    const before = copy(vector.before);
    const [made, message] = pair.pairRefuse(before, vector.id);
    same(made, vector.pair, vector.about);
    same(message, vector.message, vector.about);
    assert.deepEqual(before, vector.before, `${vector.about}: what was given is as it was`);
  }
  assert.ok(VECTORS.start.length >= 2 && VECTORS.confirm.length >= 3 && VECTORS.refuse.length >= 7);
});

test("what a step from the other side makes of a pairing, wherever it stands", () => {
  assert.ok(VECTORS.take.length >= 135);
  const seen = new Set();
  for (const vector of VECTORS.take) {
    const before = copy(vector.pair);
    const message = copy(vector.message);
    const [after, was] = pair.pairTake(before, vector.id, vector.own, vector.their, message);
    assert.equal(was, vector.was, vector.about);
    if (vector.after === null) assert.equal(after, null, vector.about);
    else same(after, vector.after, vector.about);
    assert.deepEqual([before, message], [vector.pair, vector.message], `${vector.about}: what was given is as it was`);
    // What changes nothing gives the same pairing back, which is how the runtime knows there is nothing to write.
    assert.equal(after === before, ["same", "unexpected", "kept", "over"].includes(was), `${vector.about}: the same pairing back, or another`);
    assert.ok(Object.hasOwn(VECTORS.told, was), vector.about);
    // A step from the other side never says this side's word.
    if (after !== null) assert.equal(after.said, before === null ? null : before.said, vector.about);
    if (after !== null && after.state === "agreed") assert.deepEqual([after.said, after.heard], ["yes", "yes"], vector.about);
    seen.add(was);
  }
  assert.deepEqual([...seen].sort(), Object.keys(VECTORS.told).sort(), "every word there is for a step is in the file");
});

test("what is kept, read again: whether it can be gone on with, and what is due", () => {
  assert.ok(VECTORS.is_pair.length >= 41 && VECTORS.of.length >= 9 && VECTORS.next.length >= 16 && VECTORS.message.length >= 86);
  for (const vector of VECTORS.is_pair) assert.equal(pair.isPair(copy(vector.pair)), vector.fits, `can be gone on with: ${vector.about}`);
  for (const vector of VECTORS.of) {
    const record = copy(vector.record);
    const held = pair.pairOf(record);
    if (vector.pair === null) assert.equal(held, null, vector.about);
    else {
      same(held, vector.pair, vector.about);
      assert.ok(pair.isPair(held), vector.about);
    }
    assert.deepEqual(record, vector.record, `${vector.about}: what was given is as it was`);
  }
  for (const vector of VECTORS.next) assert.equal(pair.pairNext(copy(vector.pair)), vector.next, `what is due: ${vector.about}`);
  for (const vector of VECTORS.message) {
    const held = copy(vector.pair);
    const message = pair.pairMessage(held, vector.id);
    if (vector.message === null) assert.equal(message, null, vector.about);
    else same(message, vector.message, vector.about);
    assert.deepEqual(held, vector.pair, `${vector.about}: what was given is as it was`);
  }
});

test("what each side offers to bind, and what both bind", () => {
  assert.ok(VECTORS.offer.length >= 16 && VECTORS.chosen.length >= 9);
  for (const vector of VECTORS.offer) {
    const [cardVia, here] = [copy(vector.card_via), copy(vector.here)];
    same(pair.pairOffer(vector.role, cardVia, here), vector.offer, vector.about);
    assert.deepEqual([cardVia, here], [vector.card_via, vector.here], `${vector.about}: what was given is as it was`);
  }
  for (const vector of VECTORS.chosen) {
    assert.equal(pair.pairChosen(vector.role, copy(vector.via), copy(vector.their_via)), vector.chosen, vector.about);
    const other = vector.role === "knocker" ? "answerer" : "knocker";
    assert.equal(pair.pairChosen(other, copy(vector.their_via), copy(vector.via)), vector.chosen, `${vector.about}: the other side binds the same`);
  }
});

test("a pairing as its owner is shown it, and what is said of where it stands", () => {
  assert.ok(VECTORS.view.length >= 20 && VECTORS.said.length >= 20);
  for (const vector of VECTORS.view) {
    const held = copy(vector.pair);
    const shown = pair.pairView(held);
    if (vector.view === null) assert.equal(shown, null, vector.about);
    else {
      same(shown, vector.view, vector.about);
      assert.equal(shown.code !== null, ["code", "agreed"].includes(shown.state), `${vector.about}: the digits are shown while they are to be compared, and not after`);
    }
    assert.deepEqual(held, vector.pair, `${vector.about}: what was given is as it was`);
  }
  for (const vector of VECTORS.said) assert.equal(pair.pairSaid(vector.id, copy(vector.view), vector.yes ?? "left"), vector.said, vector.about);
  for (const [taken, words] of Object.entries(VECTORS.told)) {
    assert.equal(pair.pairTold(taken, "abc"), words.replaceAll("%(id)s", "abc"), taken);
    assert.ok(!pair.pairTold(taken, "abc").includes("%("), taken);
  }
});

test("a new partner's name: 32 letters, digits, dots, dashes and underscores, a letter or a digit first", () => {
  assert.ok(VECTORS.name.length >= 28);
  for (const vector of VECTORS.name) assert.equal(isNewPartnerName(vector.name), vector.fits, `${vector.about}: ${JSON.stringify(vector.name)}`);
  for (const other of [7, null, undefined, ["ola"], { name: "ola" }]) assert.equal(isNewPartnerName(other), false);
});
