/*
 * Signed cards, format 1: the card of a scope made in this home, made here and
 * signed with this home's key.
 *
 *     aamio:scope/ADDRESS?n=NAME&t=EXPIRES&v=MEDIA&k=KEY
 *     aamio:card-proof/1/SIGNATURE
 *
 * The card is the one aamio-earshot plays and aamio-qrcast shows, and both
 * check the proof beside it. The core makes the whole card from what this home
 * holds: the scope's write address, this home's public key, and for each
 * medium the first address this machine's transport for it says it is reached
 * at. A caller gives the scope's name, a name for the card, how long it is good
 * and the media alone. So no caller, a model over MCP among them, can have this
 * key sign an address, a key or a route that is not this home's own, and only a
 * scope made here is signed: one added from elsewhere may be read by whoever
 * shared it. A signed card always has an end, since it can be copied and shown
 * by anyone until then.
 *
 * The proof is an Ed25519 signature over aamio:card-proof/1, a zero byte and
 * the card's bytes, written as 86 characters of base64url after
 * aamio:card-proof/1/: 105 bytes. No other signature aamio makes starts so.
 * Those start aamio-v1, aamio-presence-v1, aamio-board-v1,
 * aamio-board-delete-v1, aamio-receipt-v1 or carry-v1's domain. The same as
 * aamio-python's aamio.cards.
 */

import { createPublicKey, verify } from "node:crypto";

export const PREFIX = "aamio:scope/";
export const PROOF_PREFIX = "aamio:card-proof/1/";
export const SIGNING_INPUT = "aamio:card-proof/1\u0000";
export const MAX_BYTES = 128;
export const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
export const MEDIUM = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const ENTRY = /^([a-z0-9][a-z0-9_-]{0,31})(?::([A-Za-z0-9._:-]{1,64}))?$/;
export const INTERNET = "internet";
export const VIA_MOST = 3;
export const VALID_FOR_DEFAULT = 3600;
export const VALID_FOR_MIN = 60;
export const VALID_FOR_MAX = 86400;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** What a caller asked for that a card cannot say, in the words the runtime gives it to the caller. */
export class CardRefused extends Error {}

/** A medium no enabled transport here carries, named in medium. */
export class NotHere extends Error {
  constructor(medium) {
    super(medium);
    this.medium = medium;
  }
}

export function mediumOf(entry) {
  return entry.split(":", 1)[0];
}

/** The card's text, in the order aamio-earshot and aamio-qrcast make it: n, t, v and k. */
export function text(address, key, expires, name = null, via = null) {
  // t has nine digits at least: every reader takes 9 to 11, and a machine with no clock that starts at 1970 makes a card
  // that ends at a time of a few digits (a review of 13 December 2026).
  const parts = [...(name ? ["n=" + name] : []), `t=${String(expires).padStart(9, "0")}`, ...(via && via.length ? ["v=" + via.join(",")] : []), "k=" + key];
  return PREFIX + address + "?" + parts.join("&");
}

/** The proof of the card by keys: the prefix, and the signature over the signing input and the card. */
export function proof(keys, card) {
  return PROOF_PREFIX + keys.sign(SIGNING_INPUT + card);
}

/**
 * The media a caller asked for, alone, each once and at most three, from a list or a text with commas, or null for
 * none. internet alone is what a card without v says, so it adds nothing. A CardRefused says what is wrong.
 */
export function media(via) {
  if (via === null || via === undefined || via === "" || (Array.isArray(via) && via.length === 0)) return null;
  const asked = typeof via === "string" ? via.split(",") : via;
  if (!Array.isArray(asked) || !asked.length || asked.length > VIA_MOST || asked.some((entry) => typeof entry !== "string")) {
    throw new CardRefused("via is the media you prefer answers over, in order, at most three and each once");
  }
  for (const entry of asked) {
    if (entry.includes(":")) throw new CardRefused("give the media alone, as lan or bt: where this machine is reached on each comes from its own transports, never from a caller");
    if (!MEDIUM.test(entry)) throw new CardRefused(`${entry} is no medium: a medium is 1 to 32 characters of a-z, 0-9, _ and -, as internet, lan or bt`);
  }
  if (new Set(asked).size !== asked.length) throw new CardRefused("each medium once");
  return asked.length === 1 && asked[0] === INTERNET ? null : [...asked];
}

/**
 * Each medium asked for, other than internet, given the first address this machine's transport for it says it is
 * reached at, or alone when it gives none a card can carry. mediaHere and here are what the transports say, as an
 * add-on that needs media and here gets them. NotHere names a medium no enabled transport here carries.
 */
export function routes(asked, mediaHere, here) {
  const ours = new Set((Array.isArray(mediaHere) ? mediaHere : []).filter(isObject).map((item) => item.medium));
  const entries = [];
  for (const medium of asked) {
    if (medium === INTERNET) {
      entries.push(medium);
      continue;
    }
    if (!ours.has(medium)) throw new NotHere(medium);
    let address = null;
    for (const item of Array.isArray(here) ? here : []) {
      if (!isObject(item) || item.medium !== medium) continue;
      address = (Array.isArray(item.here) ? item.here : []).find((said) => typeof said === "string" && ENTRY.test(said) && mediumOf(said) === medium) ?? null;
      if (address !== null) break;
    }
    entries.push(address ?? medium);
  }
  return entries;
}

// What follows reads a card somebody else made, for poke send --card. The rules are the ones aamio-earshot and
// aamio-qrcast read a card by, and the shared vectors in test/card_vectors.json hold this module to them as well.
export const ADDRESS = /^[a-z2-7]{20}$/;
// A scope key or a thread's read key, as aamio makes them: never taken for a public key.
export const KEY_SHAPED = /^[a-z0-9]{26,64}$/;
// Unix seconds, as a card carries them: nine to eleven digits.
export const EXPIRY = /^[0-9]{9,11}$/;
// A public key as aamio prints it: 32 bytes of Ed25519 in base64url without padding.
export const PUBLIC_KEY = /^[A-Za-z0-9_-]{43}$/;
export const PROOF_KIND = "aamio:card-proof/";
export const PROOF_BYTES = 105;
export const SIGNATURE = /^[A-Za-z0-9_-]{86}$/;
export const PRINTABLE = /^[ -~]+$/;

// The order of the group, L, and the prime of the field, p, little endian, and the Ed25519 encodings of points of small
// order, compared with bit 255 cleared: the checks libsodium makes before it verifies, as the core's carry.js makes them.
const L_LE = Buffer.from("edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010", "hex");
const P_LE = Buffer.from("edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", "hex");
const SMALL_ORDER = [
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
];

/** A text that is not a card this version reads. */
export class NotUnderstood extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * The entries in a v, each a medium or medium:address, or null when the text is not one: at most VIA_MOST, each medium
 * once, and internet never with an address.
 */
function mediaOf(via) {
  const entries = via.split(",");
  if (entries.length > VIA_MOST || entries.some((entry) => !ENTRY.test(entry))) return null;
  const media = entries.map(mediumOf);
  if (new Set(media).size !== media.length || entries.some((entry) => entry !== INTERNET && mediumOf(entry) === INTERNET)) return null;
  return entries;
}

/** Whether key is a public key as aamio prints it, and not a secret of the shape a card refuses. */
function isPublic(key) {
  if (typeof key !== "string" || !PUBLIC_KEY.test(key) || KEY_SHAPED.test(key)) return false;
  const raw = Buffer.from(key, "base64url");
  return raw.length === 32 && raw.toString("base64url") === key;
}

/**
 * The card in a text, as {kind: "scope", address, name, expires_at}, with via and key when it carries them, or
 * NotUnderstood. via is the entries as the card has them: a medium, or medium:address.
 */
export function read(text) {
  if (typeof text !== "string" || !text.startsWith(PREFIX)) throw new NotUnderstood("not_an_aamio_card");
  const rest = text.slice(PREFIX.length);
  const mark = rest.indexOf("?");
  const address = mark < 0 ? rest : rest.slice(0, mark);
  if (!ADDRESS.test(address)) throw new NotUnderstood("not_a_write_address");
  const found = { n: null, t: null, v: null, k: null };
  const seen = new Set();
  if (mark >= 0) {
    for (const part of rest.slice(mark + 1).split("&")) {
      const equals = part.indexOf("=");
      const key = equals < 0 ? part : part.slice(0, equals);
      if (!Object.hasOwn(found, key) || equals < 0 || seen.has(key)) throw new NotUnderstood("not_this_version");
      seen.add(key);
      const value = part.slice(equals + 1);
      if (key === "n" && !NAME.test(value)) throw new NotUnderstood("invalid_name");
      if (key === "t" && !EXPIRY.test(value)) throw new NotUnderstood("invalid_expiry");
      if (key === "v" && mediaOf(value) === null) throw new NotUnderstood("invalid_via");
      if (key === "k" && !isPublic(value)) throw new NotUnderstood("invalid_key");
      found[key] = value;
    }
  }
  const heard = { kind: "scope", address, name: found.n, expires_at: found.t !== null ? Number(found.t) : null };
  // A card without v and k reads as it always did, and one with them says them.
  if (found.v !== null) heard.via = found.v.split(",");
  if (found.k !== null) heard.key = found.k;
  return heard;
}

/** Whether a text is the proof of a card, as its start says, rather than a card or anything else. */
export function isProof(text) {
  return typeof text === "string" && text.startsWith(PROOF_KIND);
}

/** Whether a, 32 bytes little endian, is below b. */
function below(a, b) {
  for (let i = 31; i >= 0; i--) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

function smallOrder(encoded) {
  const masked = Buffer.from(encoded);
  masked[31] &= 0x7f;
  return SMALL_ORDER.includes(masked.toString("hex"));
}

/**
 * Whether signature is the Ed25519 signature over data by the key, by libsodium's rules: the key canonical and not of
 * small order, S below L, and R not of small order, and only then the verification itself, by node:crypto. Anything that
 * goes wrong in it is a signature that does not fit.
 */
function strictVerify(key, data, signature) {
  const raw = Buffer.from(key, "base64url");
  if (raw.length !== 32 || signature.length !== 64) return false;
  const masked = Buffer.from(raw);
  masked[31] &= 0x7f;
  if (!below(masked, P_LE) || smallOrder(raw)) return false;
  if (!below(signature.subarray(32), L_LE) || smallOrder(signature.subarray(0, 32))) return false;
  try {
    return verify(null, data, createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: key } }), signature) === true;
  } catch {
    return false;
  }
}

/**
 * verified when proof is the signature over the card text by the key it carries, and invalid_proof otherwise.
 *
 * text is a card read takes. The rules are libsodium's, as aamio-python and aamio-php verify: the key canonical and not
 * of small order, S below L, and R not of small order. Encodings that other libraries let through are in the vectors.
 */
export function signature(text, proof) {
  const key = read(text).key;
  if (key === undefined || typeof proof !== "string" || proof.length !== PROOF_BYTES || !proof.startsWith(PROOF_PREFIX)) return "invalid_proof";
  const encoded = proof.slice(PROOF_PREFIX.length);
  if (!SIGNATURE.test(encoded)) return "invalid_proof";
  const raw = Buffer.from(encoded, "base64url");
  if (raw.toString("base64url") !== encoded) return "invalid_proof";
  return strictVerify(key, Buffer.from(SIGNING_INPUT + text, "latin1"), raw) ? "verified" : "invalid_proof";
}

/**
 * What a card and the proof beside it are in format 1, the first that applies: invalid_card, unverified when proof is
 * null, invalid_proof, expired when now is at or past t, or verified. The shared vectors hold every edition to it.
 */
export function check(text, proof, now) {
  if (typeof text !== "string" || text.length > MAX_BYTES || !PRINTABLE.test(text)) return "invalid_card";
  let found;
  try {
    found = read(text);
  } catch (error) {
    if (!(error instanceof NotUnderstood)) throw error;
    return "invalid_card";
  }
  if (proof === null || proof === undefined) return "unverified";
  if (signature(text, proof) !== "verified") return "invalid_proof";
  // now null leaves the end unjudged: a machine whose clock is not trusted leaves it to the machine that made the card.
  if (now !== null && found.expires_at !== null && now >= found.expires_at) return "expired";
  return "verified";
}
