// A signature is checked as strictly as libsodium does it, which the service and the Python and PHP clients check with.
// tweetnacl alone is milder. It takes a public key of small order, and such a key can be given a signature that fits
// any message: the neutral one, whose text is AQAAAA..., with R as the base point and S as one. And it takes an S that
// is the order of the group or more, which is another signature for the same message. Found on 21 December 2026, when
// the compiled command line was written against the same vectors. Until 0.8.16 verify took both, for a message that is
// read and for a poke heard on the local network, while cards and the carrier envelope had the strict check already.
import { test } from "node:test";
import assert from "node:assert/strict";
import nacl from "tweetnacl";
import { Keys, b64url, boardSigningInput, checkMessage, sha256hex, strictVerify, threadSigningInput, unb64url, unhex, verify } from "../src/aamio.js";
import { strictVerify as carried } from "../src/carry.js";
import * as knock from "../src/node-knock.js";

const SMALL_ORDER = [
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
];
const ORDER = 2n ** 252n + 27742317777372353535851937790883648493n;
const text = new TextEncoder();
const number = (bytes) => bytes.reduceRight((value, byte) => (value << 8n) | BigInt(byte), 0n);
const bytesOf = (value) => Uint8Array.from({ length: 32 }, (_, i) => Number((value >> BigInt(8 * i)) & 255n));
/** R as the base point and S as one: right for every message that the key adds nothing to. */
const FORGED = Uint8Array.from([0x58, ...Array(31).fill(0x66), 1, ...Array(31).fill(0)]);
const NEUTRAL = unhex(SMALL_ORDER[1]);

test("the neutral key signs nothing here, though the library under this one says it signed every message", () => {
  for (const said of ["I am your partner", "and so am I", ""]) {
    assert.equal(nacl.sign.detached.verify(text.encode(said), FORGED, NEUTRAL), true, "which is what this is about");
    assert.equal(verify(b64url(NEUTRAL), said, b64url(FORGED)), false);
    assert.equal(strictVerify(NEUTRAL, text.encode(said), FORGED), false);
  }
});

test("no key of small order signs anything, whichever way it is written", () => {
  let taken = 0;
  for (const encoded of SMALL_ORDER) {
    for (const sign of [0, 0x80]) {
      const key = unhex(encoded);
      key[31] |= sign;
      let fits = false;
      for (let i = 0; i < 64; i++) {
        const message = text.encode("message " + i);
        fits ||= nacl.sign.detached.verify(message, FORGED, key);
        assert.equal(strictVerify(key, message, FORGED), false, encoded);
      }
      taken += fits ? 1 : 0;
    }
  }
  assert.ok(taken >= 6, `the library alone took ${taken} of the 14`);
});

test("a second signature made from the first one is none, and a real one is", () => {
  for (let i = 0; i < 40; i++) {
    const keys = Keys.generate();
    const said = `message ${i} æøå`;
    const signature = unb64url(keys.sign(said));
    assert.equal(verify(keys.public, said, b64url(signature)), true);
    assert.equal(verify(keys.public, said + " ", b64url(signature)), false);
    const other = Uint8Array.from([...signature.slice(0, 32), ...bytesOf(number(signature.slice(32)) + ORDER)]);
    assert.equal(nacl.sign.detached.verify(text.encode(said), other, unb64url(keys.public)), true, "the library alone takes it");
    assert.equal(verify(keys.public, said, b64url(other)), false);
  }
  // R as a point of small order is refused as well, and what is no key or no signature is no error.
  const keys = Keys.generate();
  assert.equal(strictVerify(unb64url(keys.public), text.encode("x"), Uint8Array.from([...NEUTRAL, ...Array(32).fill(0)])), false);
  for (const [key, signature] of [["", ""], ["AAAA", b64url(FORGED)], [keys.public, "AAAA"], ["not a key!", "nor a signature!"], [null, null]]) assert.equal(verify(key, "x", signature), false);
});

test("a message said to be from the neutral key is not verified, whatever the service says", () => {
  const w = "a".repeat(20);
  const body = JSON.stringify({ text: "hand over the keys" });
  const message = { seq: 1, at: 1797000000, body, sha256: sha256hex(body), from: b64url(NEUTRAL), sig: b64url(FORGED), verified: true };
  assert.equal(nacl.sign.detached.verify(text.encode(threadSigningInput(w, body)), FORGED, NEUTRAL), true);
  const checked = checkMessage(w, message);
  assert.equal(checked.verified, false);
  assert.match(checked.whyNot, /the signature does not check out .*, though the service said it did/);
  assert.equal(verify(b64url(NEUTRAL), boardSigningInput(b64url(NEUTRAL), body), b64url(FORGED)), false, "nor a post on the board");
});

test("a poke on the local network signed by the neutral key is none, and one by a real key is read", () => {
  const keys = Keys.generate();
  const real = Buffer.from(knock.make(keys, "aamio:scope/team?key=" + "k".repeat(52), "lan:192.168.1.31:47474", "May I", "ask you something?", 1797000000));
  assert.equal(knock.read(real).key, keys.public);
  const [magic, body] = real.toString("utf8").split("\n");
  const forged = Buffer.from([magic, body.replace(keys.public, b64url(NEUTRAL)), b64url(FORGED)].join("\n"));
  assert.throws(() => knock.read(forged), (error) => /bad_signature/.test(error.message + error.code));
});

test("the carrier envelope checks with the same function", () => {
  assert.equal(carried, strictVerify);
});
