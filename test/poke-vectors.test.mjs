/**
 * Pokes against poke_vectors.json, the file aamio-python's tests/test_poke_vectors.py and aamio-php are tested
 * against as well.
 *
 * What counts as a poke for a key and what is kept of it, the contact object it is told as, the key and the
 * fingerprint of the one first answer, the signature a cursor belongs to, and how a stream of events is read: the same
 * from the same input in all three runtimes, since a home is read by whichever of them runs in it. The file is made
 * from the reference in aamio-python and copied here as it is; a change to any of this is a change to the file, and the
 * other two editions follow it.
 *
 * The key of an answer, its fingerprint and the signature are SHA-256 over a text, and the file holds that text beside
 * each. Here the text is made again and compared before it is hashed, so a difference in how JSON is written shows as
 * the character that differs.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { keyHash } from "../src/aamio.js";
import * as contact from "../src/node-contact.js";
import * as pokes from "../src/node-pokes.js";

const RAW = readFileSync(new URL("./poke_vectors.json", import.meta.url));
const VECTORS = JSON.parse(RAW.toString("utf8"));
// The reference beside this repository, when it is there: the file is copied from it as it is.
const REFERENCE = new URL("../../aamio-python/tests/poke_vectors.json", import.meta.url);
const OWN = VECTORS.own;

const sha256 = (text) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
const copy = (value) => JSON.parse(JSON.stringify(value));

/** What was made, as JSON carries it. A field that is undefined is a field JSON would drop without a word, so it fails here. */
function plain(value, where = "the answer") {
  if (value === undefined) assert.fail(`${where} is undefined`);
  if (Array.isArray(value)) return value.map((one, index) => plain(one, `${where}[${index}]`));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, one]) => [name, plain(one, `${where}.${name}`)]));
  return value;
}

test("the vectors are aamio-python's, byte for byte", { skip: existsSync(REFERENCE) ? false : "aamio-python is not beside this repository" }, () => {
  assert.ok(RAW.equals(readFileSync(REFERENCE)));
});

test("the file is plain ASCII with no control byte but its line ends, and says what this version keeps", () => {
  assert.ok(RAW.every((byte) => byte === 10 || (byte >= 32 && byte < 127)));
  assert.equal(VECTORS.contact_version, contact.CONTACT_VERSION);
  assert.equal(VECTORS.kept, pokes.KEPT);
  assert.equal(VECTORS.max_places, pokes.MAX_PLACES);
  assert.deepEqual([VECTORS.default_title, VECTORS.default_text], [contact.DEFAULT_TITLE, contact.DEFAULT_TEXT]);
  assert.equal(keyHash(OWN.key), OWN.hash);
  assert.equal(OWN.tag, pokes.pokeTag(OWN.hash.slice(0, 8)));
});

test("a reply address is one that looks like an inbox address, and nothing else", () => {
  for (const vector of VECTORS.reply_address) assert.equal(contact.replyAddress(vector.value), vector.address, vector.about);
});

test("a post is believed only where its own body says it was posted", () => {
  for (const vector of VECTORS.listed_at) assert.deepEqual(contact.listedAt(vector.at, vector.where, vector.post), vector.listed, vector.about);
});

test("where a poke came from is told by the place's address, in the order the places were given", () => {
  for (const vector of VECTORS.origins) assert.deepEqual(plain(contact.originsOf(vector.at, vector.where, vector.tags, vector.own_tag)), vector.origins, vector.about);
});

test("the contact object of each kept poke is the one the vectors give, with its fields in their order", () => {
  for (const vector of VECTORS.contact) {
    const record = copy(vector.record);
    const made = plain(contact.contactView(record, { ownPrefix: vector.own_prefix, partner: vector.partner, full: vector.full }));
    assert.deepEqual(made, vector.contact, vector.about);
    assert.equal(JSON.stringify(made), JSON.stringify(vector.contact), `${vector.about}: the order of the fields`);
    assert.deepEqual(record, vector.record, `${vector.about}: a view changes nothing of what is kept`);
  }
});

test("the key of the one first answer is SHA-256 over the same text as in aamio-python", () => {
  for (const vector of VECTORS.action_key) {
    assert.equal(contact.canonical(["aamio-contact-reply-v1", vector.owner_hash, vector.board, vector.post_id]), vector.canonical, vector.about);
    assert.equal("cr-" + sha256(vector.canonical), vector.key, vector.about);
    assert.equal(contact.actionKey(vector.owner_hash, vector.board, vector.post_id), vector.key, vector.about);
  }
});

test("the digest of an answer's words is over their exact UTF-8 bytes", () => {
  for (const vector of VECTORS.text_digest) {
    assert.equal(Buffer.from(vector.text, "utf8").toString("hex"), vector.utf8_hex, vector.about);
    assert.equal(contact.textDigest(vector.text), vector.sha256, vector.about);
  }
});

test("the fingerprint of an answer is SHA-256 over the same text as in aamio-python", () => {
  for (const vector of VECTORS.fingerprint) {
    const fields = JSON.parse(vector.canonical);
    assert.deepEqual(Object.keys(fields), ["post_id", "reply_w", "scope_addresses", "sender_key", "text"], vector.about);
    assert.equal(contact.canonical(fields), vector.canonical, vector.about);
    assert.equal(sha256(vector.canonical), vector.fingerprint, vector.about);
    assert.equal(contact.fingerprint(vector.record, vector.text), vector.fingerprint, vector.about);
  }
});

test("text with half a character has no digest, as it has no UTF-8 bytes", () => {
  assert.throws(() => contact.textDigest("a\ud800"), TypeError);
  assert.throws(() => contact.fingerprint({ id: "p", key: "k", w: null }, "a\udc00b"), TypeError);
  assert.throws(() => contact.actionKey("hash", "board", "\ud83d"), TypeError);
});

test("the signature a cursor belongs to is the one aamio-python makes for the same places", () => {
  for (const vector of VECTORS.signature) {
    assert.equal(sha256(vector.canonical).slice(0, 16), vector.signature, vector.about);
    assert.equal(pokes.placesSignature(vector.where), vector.signature, vector.about);
  }
});

test("what counts as a poke, and what is kept of it, is what the vectors say", () => {
  for (const vector of VECTORS.consider) {
    // Kept as a home keeps it: an object with nothing behind it, so a post id is never a name the object has by itself.
    const kept = Object.assign(Object.create(null), copy(vector.kept));
    const post = copy(vector.post);
    const fresh = pokes.consider(kept, post, vector.at, vector.where, vector.now, vector.own);
    assert.equal(fresh, vector.new, vector.about);
    assert.deepEqual(plain({ ...kept }), vector.pokes, vector.about);
    assert.equal(JSON.stringify(kept), JSON.stringify(vector.pokes), `${vector.about}: the order of the fields`);
    assert.deepEqual(post, vector.post, `${vector.about}: the post is read and never changed`);
  }
});

test("a post whose id is a name every object has is kept as any other", () => {
  const own = VECTORS.consider[0].own;
  const where = VECTORS.consider[0].where;
  for (const id of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
    const kept = Object.create(null);
    assert.equal(pokes.consider(kept, { ...copy(VECTORS.consider[0].post), id }, [0], where, VECTORS.consider[0].now, own), true, id);
    assert.deepEqual(Object.keys(kept), [id]);
    assert.equal(kept[id].id, id);
    assert.equal(pokes.consider(kept, { ...copy(VECTORS.consider[0].post), id }, [0], where, VECTORS.consider[0].now, own), false, `${id} again`);
    assert.equal(Object.getPrototypeOf({}), Object.prototype);
    assert.equal({}.id, undefined, "nothing was put on every object");
  }
});

test("a poke is told as the vectors say: from a key not met, where it came from and no words", () => {
  for (const vector of VECTORS.view) {
    const record = copy(vector.record);
    const partner = vector.partners.find((one) => one.key === record.key);
    const made = plain(pokes.view(record, { ownPrefix: vector.own.hash.slice(0, 8), partner: partner ? partner.name : null, full: vector.full }));
    assert.deepEqual(made, vector.shown, vector.about);
    assert.equal(JSON.stringify(made), JSON.stringify(vector.shown), `${vector.about}: the order of the fields`);
    assert.deepEqual(record, vector.record, `${vector.about}: a view changes nothing of what is kept`);
  }
});

test("a kept poke has the time left the vectors give, on the steady clock for one heard on the local network on a machine whose clock is not trusted", () => {
  for (const vector of VECTORS.left) assert.equal(pokes.pokeLeft(vector.record, vector.wall, vector.steady, vector.boot), vector.left, vector.about);
});

test("a stream of events is read as the HTML standard reads it", () => {
  for (const vector of VECTORS.events) {
    const reader = new pokes.Events();
    const events = vector.lines.map((line) => reader.feed(line)).filter((event) => event !== null);
    assert.deepEqual([events, reader.lastId, reader.retry], [vector.events, vector.last_id, vector.retry], vector.about);
  }
});

test("names are sorted by their characters, not by the halves of one outside the basic plane", () => {
  // U+FFFF comes before U+10000, though the first half of the second is the smaller number.
  const last = String.fromCodePoint(0xffff);
  const beyond = String.fromCodePoint(0x10000);
  assert.ok(beyond.charCodeAt(0) < last.charCodeAt(0), "sorted by halves, the one outside the plane would come first");
  assert.deepEqual([beyond, last, "a"].sort(contact.byCodePoint), ["a", last, beyond]);
  assert.deepEqual(["b", "a", "ab", ""].sort(contact.byCodePoint), ["", "a", "ab", "b"]);
});
