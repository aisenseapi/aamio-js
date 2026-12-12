/**
 * The card of earshot and qrcast against card_vectors.json, the file aamio-python's tests/test_card_vectors.py and
 * aamio-php are tested against as well.
 *
 * A card heard and a card seen are one thing: the same text from the same input, and the same reading of the same text,
 * in both add-ons and all three runtimes. The file is made from the reference in aamio-python and copied here as it is; a
 * change to the card is a change to the file, and the other two editions follow it.
 *
 * Its proof section is signed cards, format 1: what check says of a card and the proof beside it, the Ed25519 encodings
 * libraries treat differently among them, and the seed every proof marked reissue was made with.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import * as discoveryCard from "../addons/discovery/src/card.js";
import * as earshotCard from "../addons/earshot/src/card.js";
import * as qrcastCard from "../addons/qrcast/src/card.js";

const VECTORS = JSON.parse(readFileSync(new URL("./card_vectors.json", import.meta.url), "utf8"));
// A card heard on the local network is the same card as well (aamio-discovery, from 0.4.0).
const CARDS = { discovery: discoveryCard, earshot: earshotCard, qrcast: qrcastCard };
const PROOF = VECTORS.proof;
// The reference beside this repository, when it is there: the file is copied from it as it is.
const REFERENCE = new URL("../../aamio-python/tests/card_vectors.json", import.meta.url);
// RFC 8410: the PKCS #8 prefix of a 32-byte Ed25519 seed, so node:crypto signs with the seed itself.
const SEED_DER = Buffer.from("302e020100300506032b657004220420", "hex");

const outcome = (card, act) => {
  try {
    return { done: act() };
  } catch (error) {
    if (error instanceof card.Refused) return { refused: error.reason };
    if (error instanceof card.NotUnderstood) return { not_understood: error.reason };
    throw error;
  }
};

for (const [name, card] of Object.entries(CARDS)) {
  test(`${name}: make gives each card of the vectors, or refuses it for the same reason`, () => {
    for (const vector of VECTORS.make) {
      const got = outcome(card, () => card.make(vector.address, vector.name, vector.expires, vector.via, vector.key));
      if ("card" in vector) {
        assert.deepEqual(got, { done: vector.card }, vector.about);
        assert.ok(Buffer.byteLength(got.done, "utf8") === vector.bytes && vector.bytes <= VECTORS.max_bytes, vector.about);
      } else {
        assert.deepEqual(got, { refused: vector.refused }, vector.about);
      }
    }
  });

  test(`${name}: read gives each card of the vectors, or does not understand it for the same reason`, () => {
    for (const vector of VECTORS.read) {
      const got = outcome(card, () => card.read(vector.text));
      assert.deepEqual(got, "card" in vector ? { done: vector.card } : { not_understood: vector.not_understood }, vector.about);
    }
  });

  test(`${name}: check says of each card and proof of the vectors what they are`, () => {
    for (const vector of PROOF.cases) assert.equal(card.check(vector.card, vector.proof, vector.now), vector.status, vector.id);
  });

  test(`${name}: the format is the one the vectors name`, () => {
    assert.ok(card.SIGNING_INPUT.equals(Buffer.from(PROOF.signing_prefix_hex, "hex")));
    assert.equal(card.PROOF_PREFIX, PROOF.proof_prefix);
    assert.ok(card.PROOF_BYTES === PROOF.proof_bytes && PROOF.proof_bytes === card.PROOF_PREFIX.length + 86);
    const proofs = PROOF.cases.filter((vector) => vector.proof).map((vector) => vector.proof);
    assert.ok(proofs.length && proofs.every((proof) => card.isProof(proof)));
    // A proof given where the card goes is told apart as one, and is no card.
    assert.deepEqual(PROOF.cases.filter((vector) => card.isProof(vector.card)).map((vector) => vector.id), ["proof_is_not_a_card"]);
    assert.deepEqual([card.isProof(null), card.isProof(""), card.isProof("aamio:scope/k7rq2m4xw5tbz3yd6ena")], [false, false, false]);
  });
}

test("the seed signs each card marked reissue into exactly its proof", () => {
  const signer = createPrivateKey({ format: "der", type: "pkcs8", key: Buffer.concat([SEED_DER, Buffer.from(PROOF.seed_hex, "hex")]) });
  assert.equal(createPublicKey(signer).export({ format: "jwk" }).x, PROOF.public_key);
  const again = PROOF.cases.filter((vector) => vector.reissue);
  assert.ok(again.length >= 5);
  for (const vector of again) {
    const signed = sign(null, Buffer.concat([Buffer.from(PROOF.signing_prefix_hex, "hex"), Buffer.from(vector.card, "latin1")]), signer);
    assert.equal(PROOF.proof_prefix + signed.toString("base64url"), vector.proof, vector.id);
  }
});

test("the proof vectors hold every status and the encodings libraries differ on", () => {
  assert.deepEqual(new Set(PROOF.cases.map((vector) => vector.status)), new Set(["invalid_card", "unverified", "invalid_proof", "expired", "verified"]));
  const ids = new Set(PROOF.cases.map((vector) => vector.id));
  for (const id of ["s_plus_l", "s_plus_8l", "small_order_key_universal", "small_order_key_sign_bit", "noncanonical_key_p_plus_1",
    "key_off_curve", "small_order_r", "present_empty", "at_expiry", "exact_128_bytes", "129_bytes"]) assert.ok(ids.has(id), id);
});

test("a card reads the same whatever proof came beside it", () => {
  for (const card of Object.values(CARDS)) {
    const groups = new Map();
    for (const vector of PROOF.cases) {
      if (vector.legacy_group === null) continue;
      if (!groups.has(vector.legacy_group)) groups.set(vector.legacy_group, new Set());
      groups.get(vector.legacy_group).add(vector.card);
    }
    assert.ok(groups.size && [...groups.values()].every((texts) => texts.size === 1), "a group is one card with several proofs");
    for (const [text] of groups.values()) assert.equal(card.read(text).key, PROOF.public_key);
  }
});

test("the vectors are aamio-python's, byte for byte", { skip: existsSync(REFERENCE) ? false : "aamio-python is not beside this repository" }, () => {
  assert.ok(readFileSync(new URL("./card_vectors.json", import.meta.url)).equals(readFileSync(REFERENCE)));
});

test("the vectors cover where a medium is reached, both ways", () => {
  const made = VECTORS.make.filter((vector) => "card" in vector).map((vector) => vector.card);
  assert.ok(made.some((text) => text.includes("v=bt:00:00:5E:00:53:01")) && made.some((text) => text.includes("v=lan:192.168.2.22:47474,internet")));
  const refused = new Set(VECTORS.make.map((vector) => vector.refused));
  for (const reason of ["invalid_via", "key_needed", "card_too_long", "invalid_key", "a_key_not_a_public_key"]) assert.ok(refused.has(reason), reason);
  assert.equal(Math.max(...VECTORS.make.filter((vector) => "card" in vector).map((vector) => vector.bytes)), VECTORS.max_bytes);
  assert.equal(VECTORS.max_bytes, 128);
});
