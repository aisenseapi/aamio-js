/**
 * A poke on the local network against knock_vectors.json, the file aamio-python's tests/test_knock_vectors.py and
 * aamio-php are tested against as well.
 *
 * What make writes from its arguments, byte for byte, and what read makes of a datagram, or why it is no knock: the
 * same in all three runtimes, since a knock made by one is heard by another. The file is made from the reference in
 * aamio-python and copied here as it is; a change to any of this is a change to the file, and the other two editions
 * follow it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { Keys, hex } from "../src/aamio.js";
import * as knock from "../src/node-knock.js";

const RAW = readFileSync(new URL("./knock_vectors.json", import.meta.url));
const VECTORS = JSON.parse(RAW.toString("utf8"));
// The reference beside this repository, when it is there: the file is copied from it as it is.
const REFERENCE = new URL("../../aamio-python/tests/knock_vectors.json", import.meta.url);
const KNOCKER = Keys.fromSeedHex(VECTORS.seed_hex);
const bytes = (text) => Uint8Array.from(Buffer.from(text, "hex"));

function refused(action, reason, about) {
  assert.throws(action, (error) => error instanceof knock.NotAKnock && error.reason === reason, about);
}

test("the file is the reference's, byte for byte", { skip: existsSync(REFERENCE) ? false : "no aamio-python checkout beside this one" }, () => {
  assert.ok(RAW.equals(readFileSync(REFERENCE)), "test/knock_vectors.json is not aamio-python's tests/knock_vectors.json: copy it again");
});

test("the numbers are the ones the file names", () => {
  assert.deepEqual([knock.MAGIC, hex(new TextEncoder().encode(knock.SIGNING_PREFIX)), knock.MAX_BYTES, knock.FIELDS],
    [VECTORS.magic, VECTORS.signing_prefix_hex, VECTORS.max_bytes, VECTORS.fields]);
  assert.deepEqual([knock.TTL_MIN, knock.TTL_MAX, knock.TTL_DEFAULT, knock.TITLE_MOST, knock.TEXT_MOST, knock.MADE_MOST, knock.SKEW],
    [VECTORS.ttl_min, VECTORS.ttl_max, VECTORS.ttl_default, VECTORS.title_most, VECTORS.text_most, VECTORS.made_most, VECTORS.skew]);
  assert.equal(KNOCKER.public, VECTORS.public_key);
});

test("make writes the same bytes from the same arguments, or says why not", () => {
  assert.ok(VECTORS.make.length >= 20);
  for (const vector of VECTORS.make) {
    const { card, reach, title, text, made_at: madeAt, ttl } = vector.args;
    const made = () => knock.make(KNOCKER, card, reach, title, text, madeAt, ttl);
    if (vector.refused) {
      refused(made, vector.refused, vector.about);
    } else {
      const data = made();
      assert.equal(hex(data), vector.datagram_hex, vector.about);
      assert.deepEqual(knock.read(data), vector.read, vector.about);
    }
  }
});

test("read makes the same of a datagram, or says why it is no knock", () => {
  assert.ok(VECTORS.read.length >= 50);
  for (const vector of VECTORS.read) {
    const data = bytes(vector.datagram_hex);
    if (vector.refused) {
      refused(() => knock.read(data), vector.refused, vector.about);
    } else {
      const found = knock.read(data);
      assert.deepEqual(found, vector.read, vector.about);
      assert.ok(Object.is(found.made_at, vector.read.made_at), `${vector.about}: no minus zero`);
      assert.deepEqual(Object.keys(found), ["id", "key", "card", "reach", "title", "text", "made_at", "ttl", "expire_at"]);
    }
  }
});

test("a place on the local network is read as the reference reads it", () => {
  for (const vector of VECTORS.reach) assert.equal(knock.reachOf(vector.text), vector.reach, JSON.stringify(vector.text));
});

test("text with half of a pair is no knock, and never an error of another kind", () => {
  refused(() => knock.read("AK1\n{}\n\ud800"), "invalid_knock");
  refused(() => knock.make(KNOCKER, "card", "lan:192.168.1.2:47474", "Hei \ud800", "tekst", 1797000000, 1800), "invalid_title");
  refused(() => knock.make(KNOCKER, "card \udc00", "lan:192.168.1.2:47474", "Hei", "tekst", 1797000000, 1800), "invalid_knock");
});
