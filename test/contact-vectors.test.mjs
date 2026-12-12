/**
 * The contact against contact_vectors.json, the file aamio-python's tests/test_contact_vectors.py and aamio-php are
 * tested against as well, and the core's reading of a card against card_vectors.json, which the add-ons are held to.
 *
 * The record a home writes when a poke is sent or first answered, the seconds it has left, which answer fits it, how
 * it is shown, and what a poke sent with a card goes by: the same from the same input in all three runtimes, since a
 * home is read by whichever of them runs in it. The file is made from the reference in aamio-python and copied here as
 * it is; a change to any of this is a change to the file, and the other two editions follow it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import * as cards from "../src/node-cards.js";
import * as contact from "../src/node-contact.js";

const RAW = readFileSync(new URL("./contact_vectors.json", import.meta.url));
const VECTORS = JSON.parse(RAW.toString("utf8"));
const CARDS = JSON.parse(readFileSync(new URL("./card_vectors.json", import.meta.url), "utf8"));
// The reference beside this repository, when it is there: the file is copied from it as it is.
const REFERENCE = new URL("../../aamio-python/tests/contact_vectors.json", import.meta.url);
const copy = (value) => JSON.parse(JSON.stringify(value));

/** What was made, as JSON carries it. A field that is undefined is a field JSON would drop without a word, so it fails here. */
function plain(value, where = "the answer") {
  if (value === undefined) assert.fail(`${where} is undefined`);
  if (Array.isArray(value)) return value.map((one, index) => plain(one, `${where}[${index}]`));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, one]) => [name, plain(one, `${where}.${name}`)]));
  return value;
}

test("the file is the reference's, byte for byte", { skip: existsSync(REFERENCE) ? false : "no aamio-python checkout beside this one" }, () => {
  assert.ok(RAW.equals(readFileSync(REFERENCE)), "test/contact_vectors.json is not aamio-python's tests/contact_vectors.json: copy it again");
});

test("the numbers are the ones the file names", () => {
  assert.deepEqual([contact.CONTACT_TTL, contact.CONTACTS_MOST, contact.CONTACT_SLACK], [VECTORS.ttl, VECTORS.most, VECTORS.slack]);
  assert.deepEqual([VECTORS.ttl, VECTORS.most, VECTORS.slack], [3600, 8, 60]);
  assert.deepEqual([contact.CONTACT_ROLES, contact.CONTACT_FIELDS], [VECTORS.roles, VECTORS.fields]);
});

test("the record of a contact, its fields in the order every runtime writes them", () => {
  assert.ok(VECTORS.record.length >= 8);
  for (const vector of VECTORS.record) {
    const { post_id: postId, role, ...rest } = copy(vector.args);
    const made = plain(contact.contactRecord(postId, role, rest), vector.about);
    assert.deepEqual(made, vector.record, vector.about);
    assert.deepEqual(Object.keys(made), VECTORS.fields, vector.about);
    assert.ok(Number.isInteger(made.made_at) && Number.isInteger(made.ttl) && made.ttl >= 1 && made.ttl <= VECTORS.ttl, vector.about);
    assert.equal(JSON.stringify(made), JSON.stringify(vector.record), `${vector.about}: written the same`);
  }
});

test("the seconds a contact has left, and none when it is over or cannot be told", () => {
  assert.ok(VECTORS.left.length >= 36);
  for (const vector of VECTORS.left) {
    const record = copy(vector.record);
    assert.equal(contact.contactLeft(record, vector.wall, vector.steady, vector.boot), vector.left, vector.about);
    assert.deepEqual(record, vector.record, `${vector.about}: asking changes nothing`);
  }
});

test("a contact never has more than its time left, whatever the clocks say", () => {
  for (const vector of VECTORS.left) {
    for (const steady of [vector.steady - 86400, vector.steady - 1, vector.steady, vector.steady + 59, vector.steady + 3599, vector.steady + 86400]) {
      const left = contact.contactLeft(vector.record, vector.wall, steady, vector.boot);
      assert.ok(left >= 0 && left <= VECTORS.ttl, vector.about);
    }
  }
  for (const odd of [NaN, Infinity, -Infinity, "5000", null, undefined, true]) {
    assert.equal(contact.contactLeft(VECTORS.left[0].record, VECTORS.left[0].wall, odd, VECTORS.left[0].boot), 0);
    assert.equal(contact.contactLeft(VECTORS.left[0].record, odd, VECTORS.left[0].steady, VECTORS.left[0].boot), 0);
  }
});

test("which answer fits the contact of the one who knocked", () => {
  assert.ok(VECTORS.fits.length >= 15);
  for (const vector of VECTORS.fits) assert.equal(contact.contactFits(vector.record, vector.key), vector.why_not, vector.about);
});

test("a contact as its owner is shown it", () => {
  assert.ok(VECTORS.summary.length >= 9);
  for (const vector of VECTORS.summary) {
    const shown = plain(contact.contactSummary(vector.record, vector.left), vector.about);
    assert.deepEqual(shown, vector.summary, vector.about);
    assert.deepEqual(Object.keys(shown), ["id", "role", "state", "hash_prefix", "key", "w", "lan", "via", "card", "ends_in"], vector.about);
    assert.ok(Number.isInteger(shown.ends_in) && shown.ends_in >= 1, vector.about);
  }
});

test("what a poke sent with a card goes by, or why the card is not knocked on", () => {
  assert.ok(VECTORS.knock.length >= 41);
  for (const vector of VECTORS.knock) {
    let got;
    try {
      got = { knock: plain(contact.cardKnock(vector.card, vector.proof, vector.now, vector.own_key), vector.about) };
    } catch (error) {
      if (typeof error?.code !== "string") throw error;
      got = { refused: error.code, message: error.message };
    }
    assert.deepEqual(got, "knock" in vector ? { knock: vector.knock } : { refused: vector.refused, message: vector.message }, vector.about);
  }
  const verified = new Set(CARDS.proof.cases.filter((one) => one.status === "verified").map((one) => one.id));
  assert.deepEqual(new Set(VECTORS.knock.filter((one) => "knock" in one).map((one) => one.about)), verified, "only a card that is verified is knocked on");
  assert.deepEqual(new Set(VECTORS.knock.filter((one) => "refused" in one).map((one) => one.refused)),
    new Set(["invalid_card", "card_unverified", "card_invalid_proof", "card_expired", "invalid_poke"]));
});

test("the core reads a card as the add-ons do, held to the same file", () => {
  for (const vector of CARDS.read) {
    let got;
    try {
      got = { done: cards.read(vector.text) };
    } catch (error) {
      if (!(error instanceof cards.NotUnderstood)) throw error;
      got = { not_understood: error.reason };
    }
    assert.deepEqual(got, "card" in vector ? { done: vector.card } : { not_understood: vector.not_understood }, vector.about);
  }
});

test("the core checks a card and its proof as the add-ons do", () => {
  const proof = CARDS.proof;
  for (const vector of proof.cases) assert.equal(cards.check(vector.card, vector.proof, vector.now), vector.status, vector.id);
  assert.ok(Buffer.from(cards.SIGNING_INPUT, "latin1").equals(Buffer.from(proof.signing_prefix_hex, "hex")));
  assert.deepEqual([cards.PROOF_PREFIX, cards.PROOF_BYTES, cards.MAX_BYTES], [proof.proof_prefix, proof.proof_bytes, CARDS.max_bytes]);
  assert.deepEqual(proof.cases.filter((vector) => cards.isProof(vector.card)).map((vector) => vector.id), ["proof_is_not_a_card"]);
  assert.deepEqual([cards.isProof(null), cards.isProof(""), cards.isProof("aamio:scope/k7rq2m4xw5tbz3yd6ena")], [false, false, false]);
});
