/*
 * A poke on the local network, format 1: a signed knock on a card, carried in one datagram.
 *
 *     AK1
 *     {"v":1,"card":"aamio:scope/...","key":KEY,"reach":"lan:192.168.1.31:47474","title":...,"text":...,"made_at":...,"ttl":1800}
 *     SIGNATURE
 *
 * The body is a JSON object with exactly the fields above: v, 1; card, the card knocked on, as text; key, the public key
 * of whoever knocks; reach, where that one is reached on the local network, as its aamio-lan says it; title and text,
 * the words; made_at, Unix seconds; ttl, the seconds the knock is good, 60 to 3600. The signature is Ed25519 by key over
 * aamio-knock-v1, a zero byte and the body's bytes as they were sent, 86 characters of base64url. It covers the bytes
 * and not a reading of them, so no runtime has to write JSON the way the others do. The id is the first 32 characters
 * of the SHA-256 of the key, a newline and the body, as a board post's id is. A datagram is at most 2048 bytes.
 *
 * The body is read the same way in all three runtimes, each with the JSON reader it has: a number is whole when it has
 * no fraction, however it is written (1797000000, 1797000000.0 and 1.797e9 alike), made_at is 0 to 9999999999, of two
 * members with one name the last is read, a string with half of a UTF-16 surrogate pair in it is no knock, and a title
 * or a text is blank when it has nothing but spaces, tabs, carriage returns and line feeds. A title and a text are
 * counted in characters, never in the halves a character outside the basic plane is kept as here.
 *
 * The same as aamio-python's aamio.knock, and tested against the same file, test/knock_vectors.json.
 */

import { isKey, sha256hex, utf8, verify } from "./aamio.js";

export const MAGIC = "AK1\n";
export const SIGNING_PREFIX = "aamio-knock-v1\u0000";
export const MAX_BYTES = 2048;
export const FIELDS = ["v", "card", "key", "reach", "title", "text", "made_at", "ttl"];
export const TTL_MIN = 60;
export const TTL_MAX = 3600;
// The clocks of two machines on a network may differ: a knock made this far ahead of the reader's clock is still taken.
export const SKEW = 120;
export const TTL_DEFAULT = 1800;
// The latest made_at a knock has: ten digits of seconds, which every runtime holds exactly.
export const MADE_MOST = 9999999999;
export const TITLE_MOST = 120;
export const TEXT_MOST = 1000;
// A private, loopback or link-local IPv4 address with its port, as aamio-lan says where it is reached.
const REACH = /^lan:((?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}):(0|[1-9][0-9]{0,4})$/;
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/;
// A key as every runtime writes one: 43 characters of base64url, never the standard alphabet a lenient reader also takes.
const KEY = /^[A-Za-z0-9_-]{43}$/;
// What a blank title or text has nothing but: space, tab, carriage return and line feed, the same in every runtime.
const BLANK = /^[ \t\r\n]*$/;
const LOCAL = [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["127.0.0.0", 8], ["169.254.0.0", 16]];
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** A datagram that is not a knock this version takes, with the reason a program reads. */
export class NotAKnock extends Error {
  constructor(reason) {
    super(reason);
    this.name = "NotAKnock";
    this.reason = reason;
  }
}

function numberOf(address) {
  const numbers = address.split(".").map(Number);
  if (numbers.some((number) => number > 255)) return null;
  return ((numbers[0] << 24) >>> 0) + (numbers[1] << 16) + (numbers[2] << 8) + numbers[3];
}

function isLocal(address) {
  const value = numberOf(address);
  if (value === null) return false;
  return LOCAL.some(([base, size]) => Math.floor(value / 2 ** (32 - size)) === Math.floor(numberOf(base) / 2 ** (32 - size)));
}

/** text as a place on the local network, lan:IP:PORT with a private, loopback or link-local IPv4 address, or null. */
export function reachOf(text) {
  const found = typeof text === "string" ? REACH.exec(text) : null;
  if (found === null || !isLocal(found[1])) return null;
  const port = Number(found[2]);
  return port >= 1 && port <= 65535 ? text : null;
}

/** value as a whole number, or null: a JSON number with no fraction however it is written, and never true or false. */
function whole(value) {
  return typeof value === "number" && Number.isInteger(value) ? value + 0 : null;
}

function times(madeAt, ttl) {
  const made = whole(madeAt);
  const life = whole(ttl);
  if (made === null || life === null || made < 0 || made > MADE_MOST || life < TTL_MIN || life > TTL_MAX) throw new NotAKnock("invalid_time");
  return [made, life];
}

const characters = (text) => Array.from(text).length;

function words(title, text) {
  if (typeof title !== "string" || !title.isWellFormed() || BLANK.test(title) || characters(title) > TITLE_MOST) throw new NotAKnock("invalid_title");
  if (typeof text !== "string" || !text.isWellFormed() || BLANK.test(text) || characters(text) > TEXT_MOST) throw new NotAKnock("invalid_text");
}

/** The datagram of a knock by keys on card, as bytes. */
export function make(keys, card, reach, title, text, madeAt, ttl = TTL_DEFAULT) {
  words(title, text);
  if (reachOf(reach) === null) throw new NotAKnock("invalid_reach");
  if (typeof card !== "string" || !card.isWellFormed()) throw new NotAKnock("invalid_knock");
  // A writer gives whole numbers as numbers: 1.0 is one to this language and not to the other two.
  if (!Number.isInteger(madeAt) || !Number.isInteger(ttl)) throw new NotAKnock("invalid_time");
  const [made, life] = times(madeAt, ttl);
  const body = JSON.stringify({ v: 1, card, key: keys.public, reach, title, text, made_at: made, ttl: life });
  const data = utf8(MAGIC + body + "\n" + keys.sign(SIGNING_PREFIX + body));
  if (data.length > MAX_BYTES) throw new NotAKnock("too_large");
  return data;
}

function startsWithMagic(data) {
  const magic = utf8(MAGIC);
  return data.length >= magic.length && magic.every((byte, index) => data[index] === byte);
}

/**
 * The knock in a datagram, checked: {id, key, card, reach, title, text, made_at, ttl, expire_at}, or NotAKnock with the
 * reason. Its signature is checked here, and nothing else about the card or the time.
 */
export function read(data) {
  if (typeof data === "string") {
    if (!data.isWellFormed()) throw new NotAKnock("invalid_knock");
    data = utf8(data);
  }
  if (!(data instanceof Uint8Array) || !startsWithMagic(data)) throw new NotAKnock("not_a_knock");
  if (data.length > MAX_BYTES) throw new NotAKnock("too_large");
  let rest;
  try {
    rest = decoder.decode(data.subarray(MAGIC.length));
  } catch {
    throw new NotAKnock("invalid_knock");
  }
  const at = rest.lastIndexOf("\n");
  if (at < 0) throw new NotAKnock("invalid_knock");
  const body = rest.slice(0, at);
  const signature = rest.slice(at + 1);
  if (body.includes("\n") || !SIGNATURE.test(signature)) throw new NotAKnock("invalid_knock");
  let fields;
  try {
    fields = JSON.parse(body);
  } catch {
    throw new NotAKnock("invalid_knock");
  }
  if (fields === null || typeof fields !== "object" || Array.isArray(fields)) throw new NotAKnock("invalid_knock");
  const names = Object.keys(fields);
  if (names.length !== FIELDS.length || !FIELDS.every((name) => Object.hasOwn(fields, name)) || whole(fields.v) !== 1) throw new NotAKnock("invalid_knock");
  if (Object.values(fields).some((value) => typeof value === "string" && !value.isWellFormed())) throw new NotAKnock("invalid_knock");
  const { key, card, reach, title, text } = fields;
  if (typeof key !== "string" || !KEY.test(key) || !isKey(key) || typeof card !== "string" || reachOf(reach) === null) throw new NotAKnock("invalid_knock");
  words(title, text);
  const [made, life] = times(fields.made_at, fields.ttl);
  if (!verify(key, SIGNING_PREFIX + body, signature)) throw new NotAKnock("bad_signature");
  return { id: sha256hex(utf8(key + "\n" + body)).slice(0, 32), key, card, reach, title, text, made_at: made, ttl: life, expire_at: made + life };
}
