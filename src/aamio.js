// aamio: ephemeral rendezvous for agents. https://aamio.at
//
// One file, one dependency. tweetnacl does Ed25519 signatures and the NaCl box
// used for end-to-end encryption; everything else is here, so the same code
// runs in Node 20+, Deno, Bun and browsers. The envelope, the signing inputs
// and the receipt root are byte for byte the ones every other aamio client
// uses, so a JavaScript agent can talk encrypted with an agent in any of them.

import nacl from "tweetnacl";

// Where this client points unless told otherwise, all in one place. Read
// DEFAULT_BASE + "/llms.txt" before changing them: moves, reserve hosts and
// what to do while the service is down are announced there, for every aamio
// service. Change them here to move every default at once, or point one client
// elsewhere with new Aamio({ base, board }), anchor(receipt, { endpoint }) and
// proof(id, { base }). No other line of code names a host but node-guide.js,
// which checks the guide at aamio.at wherever the rest points. The prefixes in
// the signing strings, aamio-v1 and the rest, are protocol and not place, so
// they stay, or this client stops understanding the others.
export const DEFAULT_BASE = "https://aamio.at";
export const DEFAULT_BOARD = "https://board.aamio.at";
export const VERIFYUM_MCP = "https://api.verifyum.com/mcp";
export const VERIFYUM_API = "https://api.verifyum.com";

export const ENVELOPE = "nacl.box.v1";
// The board's own default lifetime for a post, mirrored here so an ordinary
// post gets the same lifetime whether the field is sent or left out.
export const BOARD_TTL = 1800;
// What a post leaves its inbox: time for the work the board advises and the
// round trip. The board refuses a post that would outlive the inbox when it
// arrives, and the lifetime is in the body the work covers, so it is set
// before the work is done. With nothing left over, a post asked for as long
// as an inbox lives was refused whenever the work took a second (a check of
// 12 November 2026). The same in aamio-python and aamio-php.
export const BOARD_POST_MARGIN = 30;

// ------------------------------------------------------------------ encoding

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function utf8(text) {
  return textEncoder.encode(text);
}

export function b64url(bytes) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function unb64url(text) {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function hex(bytes) {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export function unhex(text) {
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

export function base32(bytes) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = ((value << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

// ------------------------------------------------------------------- sha256
// Synchronous, so addresses, hashes and signing inputs need no await.

const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const rotr = (x, n) => (x >>> n) | (x << (32 - n));

export function sha256(data) {
  const msg = typeof data === "string" ? utf8(data) : data;
  const length = msg.length;
  const padded = new Uint8Array(((length + 9 + 63) >> 6) << 6);
  padded.set(msg);
  padded[length] = 0x80;
  const view = new DataView(padded.buffer);
  const bitLength = length * 8;
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000));
  view.setUint32(padded.length - 4, bitLength >>> 0);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  [h0, h1, h2, h3, h4, h5, h6, h7].forEach((v, i) => outView.setUint32(i * 4, v));
  return out;
}

export function sha256hex(data) {
  return hex(sha256(data));
}

// ------------------------------------------------------------- keys, address

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** A new read key: 26 characters of [a-z0-9]. Keep it; never put it in a URL. */
export function newId() {
  let out = "";
  while (out.length < 26) {
    for (const b of nacl.randomBytes(32)) {
      if (b < 252 && out.length < 26) out += ID_ALPHABET[b % 36];
    }
  }
  return out;
}

/** The public write address of a read key: first 20 characters of base32(sha256(id)). */
export function deriveAddress(id) {
  if (typeof id !== "string" || !/^[a-z0-9]{20,64}(?![\s\S])/.test(id)) throw new TypeError("an id is 20 to 64 characters of a-z and 0-9");
  return base32(sha256(id)).slice(0, 20);
}

// A scope keeps board posts unlisted for a group. The scope key is the read
// capability and the address derived from it the write capability. The key
// comes from the CSPRNG like a read key, because the board checks only its
// form, and a key someone chose is a key someone else can guess.

/** A new scope key: 26 characters of [a-z0-9] from the CSPRNG. Share it only with the agents meant to read. */
export function newScopeKey() {
  return newId();
}

export function isScopeKey(text) {
  return typeof text === "string" && /^[a-z0-9]{26,64}(?![\s\S])/.test(text);
}

/** The write capability of a scope: first 20 characters of base32(sha256("aamio-scope-v1\n" + key)). */
export function scopeAddress(scopeKey) {
  if (!isScopeKey(scopeKey)) throw new TypeError("a scope key is 26 to 64 characters of a-z and 0-9, never the 20 character address");
  return base32(sha256("aamio-scope-v1\n" + scopeKey)).slice(0, 20);
}

export function isKey(text) {
  if (typeof text !== "string" || text.length !== 43) return false;
  try {
    return unb64url(text).length === 32;
  } catch {
    return false;
  }
}

export function keyHash(key) {
  return sha256hex(unb64url(key));
}

/** The hex prefix of sha256(key) that presence lookup takes. */
export function hashPrefix(key, length = 8) {
  return keyHash(key).slice(0, length);
}

// -------------------------------------------------------------- domain keys
//
// Which public aamio keys a website says are its own. A site can publish them
// at https://<domain>/.well-known/aamio-keys.json as
// {"aamio_keys": 1, "keys": [{"key": "<43 characters>", "name": "support"}]}.
// This is the format and nothing else: a strict parser, the match, a generator
// for the file, and the syntax of a domain. It opens no connection and reads no
// address book. A browser cannot see which address a name resolves to, and a
// library has no list of websites its user agreed to, so reading a list is for
// the caller, who also says which key is compared: the result says subject_source
// supplied_key, and aamio-python and aamio-php have the whole check.
//
// Take the domain from your own records and never from the message being
// checked: anyone can list their own key on their own site. A listed key says
// that this exact site listed this key when it was read. It is not an identity,
// an authority to act or proof that a message is true.
//
// JSON.parse keeps the last of two members of the same name without a word, so
// it cannot hold the format's rule about duplicates, and the reader here is its
// own. test/domain_keys_vectors.json holds what every client answers.

export const DOMAIN_KEYS_VERSION = 1;
export const DOMAIN_KEYS_PATH = "/.well-known/aamio-keys.json";
export const DOMAIN_KEYS_MAX_BYTES = 16384;
export const DOMAIN_KEYS_MAX_KEYS = 64;
const DOMAIN_MAX_DEPTH = 16;
const DOMAIN_MAX_INTEGER = 9007199254740991n;

/** A list that is not version 1. reason says why, without echoing the content. */
export class InvalidDomainKeys extends Error {
  constructor(reason) {
    super("invalid domain key list: " + reason);
    this.name = "InvalidDomainKeys";
    this.reason = reason;
  }
}

/** A public key as aamio writes it: 32 bytes, 43 characters, one spelling only. */
export function canonicalKey(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  // A last character carrying bits past the 32 bytes decodes to the same bytes
  // as another string; only the one an encoder writes is the key.
  return b64url(unb64url(value)) === value;
}

/** A name a list can carry: 1 to 64 characters of a-z, 0-9, dot, underscore and dash. */
export function validDomainKeyName(value) {
  return typeof value === "string" && /^[a-z0-9._-]{1,64}$/.test(value);
}

/**
 * The exact host a list is read from, in lowercase, or null. Plain ASCII names of
 * two labels or more. No port, path, IP literal, trailing dot, underscore or
 * space is trimmed into shape. Internationalised names, xn-- labels, wait until
 * every client converts them the same way. www.example.org and example.org are
 * different places, and no parent domain lends its list to a child.
 */
export function normaliseDomain(value) {
  // ASCII first: toLowerCase makes a k of the Kelvin sign.
  if (typeof value !== "string" || !/^[\x00-\x7f]*$/.test(value)) return null;
  const domain = value.toLowerCase();
  const labels = domain.split(".");
  if (domain.length < 1 || domain.length > 253 || labels.length < 2) return null;
  for (const label of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) || label.startsWith("xn--")) return null;
  }
  // A last label of digits or hex is an old spelling of an IPv4 address.
  return /^(?:[0-9]+|0x[0-9a-f]+)$/.test(labels[labels.length - 1]) ? null : domain;
}

/** Where the list of this exact domain is, over HTTPS on the default port, or null. */
export function domainKeysUrl(domain) {
  const host = normaliseDomain(domain);
  return host === null ? null : "https://" + host + DOMAIN_KEYS_PATH;
}

class DomainReader {
  // JSON with the format's limits. Objects become a Map, so __proto__ is a member
  // like any other, lists an Array, integers a BigInt and other numbers a number.
  // A string holds UTF-16, so a lone surrogate stays what it is and a pair is the
  // character it spells.
  constructor(text) {
    this.text = text;
    this.at = 0;
  }

  skip() {
    while (this.at < this.text.length && " \t\r\n".includes(this.text[this.at])) this.at++;
  }

  bad(reason = "invalid_json") {
    return new InvalidDomainKeys(reason);
  }

  value(level) {
    this.skip();
    const c = this.text[this.at];
    if (c === "{") return this.members(level);
    if (c === "[") return this.rows(level);
    if (c === '"') return this.string();
    for (const [word, meaning] of [["true", true], ["false", false], ["null", null]]) {
      if (this.text.startsWith(word, this.at)) {
        this.at += word.length;
        return meaning;
      }
    }
    return this.number();
  }

  members(level) {
    if (level > DOMAIN_MAX_DEPTH) throw this.bad("depth_limit");
    this.at++;
    const found = new Map();
    this.skip();
    if (this.text[this.at] === "}") {
      this.at++;
      return found;
    }
    for (;;) {
      this.skip();
      if (this.text[this.at] !== '"') throw this.bad();
      const name = this.string();
      if (found.has(name)) throw this.bad("duplicate_member");
      this.skip();
      if (this.text[this.at] !== ":") throw this.bad();
      this.at++;
      found.set(name, this.value(level + 1));
      this.skip();
      const next = this.text[this.at++];
      if (next === "}") return found;
      if (next !== ",") throw this.bad();
    }
  }

  rows(level) {
    if (level > DOMAIN_MAX_DEPTH) throw this.bad("depth_limit");
    this.at++;
    const found = [];
    this.skip();
    if (this.text[this.at] === "]") {
      this.at++;
      return found;
    }
    for (;;) {
      found.push(this.value(level + 1));
      this.skip();
      const next = this.text[this.at++];
      if (next === "]") return found;
      if (next !== ",") throw this.bad();
    }
  }

  string() {
    const simple = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
    this.at++;
    let out = "";
    for (;;) {
      if (this.at >= this.text.length) throw this.bad();
      const c = this.text[this.at++];
      if (c === '"') return out;
      if (c < " ") throw this.bad();
      if (c !== "\\") {
        out += c;
        continue;
      }
      const escape = this.text[this.at++];
      if (escape === "u") {
        const digits = this.text.slice(this.at, this.at + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(digits)) throw this.bad();
        this.at += 4;
        out += String.fromCharCode(parseInt(digits, 16));
      } else if (Object.hasOwn(simple, escape ?? "")) {
        out += simple[escape];
      } else {
        throw this.bad();
      }
    }
  }

  number() {
    const rest = this.text.slice(this.at);
    const found = /^-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(rest);
    if (found === null) throw this.bad();
    this.at += found[0].length;
    if (found[1] !== undefined || found[2] !== undefined) {
      if (!Number.isFinite(Number(found[0]))) throw this.bad("non_finite_number");
      return Number(found[0]);
    }
    const value = BigInt(found[0]);
    if (value > DOMAIN_MAX_INTEGER || value < -DOMAIN_MAX_INTEGER) throw this.bad("integer_range");
    return value;
  }
}

/**
 * The entries of a version 1 list, as { key } or { key, name }, from the exact
 * bytes. A duplicate key, a duplicate member name in any object or one bad entry
 * makes the whole document invalid: a list is never valid with the bad part left
 * out. Throws InvalidDomainKeys.
 */
export function parseDomainKeys(raw) {
  if (!(raw instanceof Uint8Array)) throw new InvalidDomainKeys("not_bytes");
  if (raw.length > DOMAIN_KEYS_MAX_BYTES) throw new InvalidDomainKeys("body_limit");
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  } catch {
    throw new InvalidDomainKeys("not_utf8");
  }
  if (text.startsWith("\ufeff")) throw new InvalidDomainKeys("byte_order_mark");
  const reader = new DomainReader(text);
  const value = reader.value(1);
  reader.skip();
  if (reader.at !== text.length) throw new InvalidDomainKeys("invalid_json");
  if (!(value instanceof Map)) throw new InvalidDomainKeys("object_required");
  // A BigInt and nothing looser: 1.0, 1e0 and true are not the integer 1.
  if (value.get("aamio_keys") !== BigInt(DOMAIN_KEYS_VERSION)) throw new InvalidDomainKeys("unsupported_version");
  const rows = value.get("keys");
  if (!Array.isArray(rows) || rows.length > DOMAIN_KEYS_MAX_KEYS) throw new InvalidDomainKeys("invalid_keys");
  const seen = new Set();
  const entries = [];
  for (const row of rows) {
    if (!(row instanceof Map) || !canonicalKey(row.get("key"))) throw new InvalidDomainKeys("invalid_key");
    const key = row.get("key");
    if (seen.has(key)) throw new InvalidDomainKeys("duplicate_key");
    seen.add(key);
    const entry = { key };
    // has, since a name of null is a bad name and not a missing one.
    if (row.has("name")) {
      if (!validDomainKeyName(row.get("name"))) throw new InvalidDomainKeys("invalid_name");
      entry.name = row.get("name");
    }
    entries.push(entry);
  }
  return entries;
}

/**
 * Whether this exact document lists key, and under name when one is given.
 *
 * status is listed, not_listed or invalid. not_listed is no evidence of fraud: a
 * key rotated out, the wrong name or the wrong domain look the same. The document
 * hash is of the exact bytes compared, for comparison and fault finding; the
 * domain did not sign it. The key is the caller's to choose and to answer for,
 * which the result says as subject_source.
 */
export function matchDomainKey(raw, key, name = null) {
  const subject_source = "supplied_key";
  if (!canonicalKey(key)) return { status: "invalid", reason: "invalid_subject_key", subject_source };
  if (name !== null && !validDomainKeyName(name)) return { status: "invalid", reason: "invalid_requested_name", subject_source };
  let entries;
  try {
    entries = parseDomainKeys(raw);
  } catch (error) {
    if (!(error instanceof InvalidDomainKeys)) throw error;
    return { status: "invalid", reason: "invalid_document", detail: error.reason, subject_source };
  }
  const document_sha256 = sha256hex(raw);
  for (const entry of entries) {
    if (entry.key === key && (name === null || entry.name === name)) {
      return { status: "listed", reason: "key_listed", matched_name: entry.name ?? null, document_sha256, subject_source };
    }
  }
  return { status: "not_listed", reason: "key_or_name_not_listed", document_sha256, subject_source };
}

/**
 * The file for a site to publish, as bytes. They are fixed, so every generator
 * gives the same file for the same list: two spaces of indentation, aamio_keys
 * before keys, key before name, ASCII only, and a line break at the end. An empty
 * list is allowed, since that is how a site says it lists no key, so callers ask
 * for it on purpose. A list this would refuse to read is refused here as well.
 */
export function makeDomainKeys(entries) {
  const rows = [];
  const seen = new Set();
  for (const entry of entries) {
    if (!canonicalKey(entry?.key)) throw new InvalidDomainKeys("invalid_key");
    if (seen.has(entry.key)) throw new InvalidDomainKeys("duplicate_key");
    seen.add(entry.key);
    let row = '    {\n      "key": "' + entry.key + '"';
    if (entry.name !== undefined && entry.name !== null) {
      if (!validDomainKeyName(entry.name)) throw new InvalidDomainKeys("invalid_name");
      row += ',\n      "name": "' + entry.name + '"';
    }
    rows.push(row + "\n    }");
  }
  if (rows.length > DOMAIN_KEYS_MAX_KEYS) throw new InvalidDomainKeys("invalid_keys");
  const list = rows.length === 0 ? "[]" : "[\n" + rows.join(",\n") + "\n  ]";
  const raw = utf8('{\n  "aamio_keys": ' + DOMAIN_KEYS_VERSION + ',\n  "keys": ' + list + "\n}\n");
  parseDomainKeys(raw);
  return raw;
}

export const threadSigningInput = (w, bodyText) => "aamio-v1\n" + w + "\n" + sha256hex(bodyText);
export const presenceSigningInput = (key, bodyText) => "aamio-presence-v1\n" + key + "\n" + sha256hex(bodyText);
export const presenceDeleteSigningInput = (key, bodyText) => "aamio-presence-delete-v1\n" + key + "\n" + sha256hex(bodyText);

// ----------------------------------------------------------------------- gate

// From aamio 0.5.0 an inbox can set conditions for whoever writes to it. The
// ceilings are the service's own, 32 required and 18 advised: an inbox run by a
// stranger can never make this client spend more CPU than aamio lets any inbox
// ask for, and aamio can never advise something an up to date client skips.
// 32 bits is for an inbox that means to meet only writers with real compute,
// and takes this client hours, so the plan weighs the work against the time
// the inbox has left and says no before it starts.
export const POW_REQUIRE_MAX_BITS = 32;
export const POW_ADVISE_MAX_BITS = 18;
// Below this the work is a second or so, and not worth timing first.
const ESTIMATE_FROM_BITS = 17;

// What this client knows how to read. per_key and write_until are limits the
// service enforces; a writer meets them by not breaking them.
const GATE_KNOWN = { require: ["per_key", "pow", "write_until"], advise: ["pow"] };

/** The inbox asks for something this client cannot or will not do, so nothing was sent. */
export class GateStop extends Error {
  /**
   * reason is what the stop meant for a message that had not left: nothing was
   * sent. why is only about the gate, and is what a stop after a post the inbox
   * refused with 428 is told from, since that message went once. fix is what
   * to do instead.
   */
  constructor(reason, fix, why = reason) {
    super(reason);
    this.name = "GateStop";
    this.reason = reason;
    this.fix = fix;
    this.why = why;
  }
}

/**
 * What a stop after a 428 says: the message went once and was refused, and why
 * it was not sent again. Built from the stop's why and fix, never from its
 * reason, which was written for a message that had not left (as aamio-php's
 * Client::refusedOnce and aamio-python's refused_once).
 */
export function refusedOnce(stop) {
  const why = String(stop.why ?? stop.reason ?? stop.message).replace(/[. ]+$/, "");
  return `The message went once and the inbox refused it with 428, and it was not sent again. ${why.charAt(0).toUpperCase()}${why.slice(1)}. ${stop.fix}`;
}

/**
 * Work that takes longer than a call may last is not started: the rule
 * aamio-php's Gate::plan has, for a model on MCP whose host cuts a tool call
 * after a minute or so. Every send did its work inside the call, however long
 * it took, and the event loop with it: 26 bits is about four minutes here (a
 * security review of 13 November 2026). budget is how long, in seconds, or
 * null where the work may take what it needs. An estimate, not a promise: the
 * work is a lottery, and one in a hundred takes about 4.6 times as long.
 */
export function withinBudget(plan, budget, fix = BUDGET_FIX) {
  if (budget === null || budget === undefined || !plan || !plan.bits || !(plan.expectedSeconds > budget)) return;
  const why = `This inbox requires proof of work of ${plan.bits} bits, which takes about ${describeSeconds(plan.expectedSeconds)} on this machine, longer than a tool call is given here, so the work was not started`;
  const stop = new GateStop(`${why} and nothing was sent.`, fix, why);
  // Said, so that a retry can tell its own advice from the gate's (a review of 14 November 2026).
  stop.budget = true;
  throw stop;
}

/**
 * What to do after a stop at the budget, where it came. A stop before the first post sent nothing, and one after
 * a 428 left a refusal: neither is in the outbox to be sent again, so the advice is to do the same where the work
 * has the time it needs. It told everyone that aamio outbox retry sends the stored bytes, which it does not do for
 * either (a review of 14 November 2026). A retry of a message whose earlier attempt is still open says otherwise,
 * with its id; and the library, which has no outbox, says its own.
 */
export const BUDGET_FIX = "Do it again from the command line, where the work has the time it needs: the command line is not held to the time of a tool call.";
export const LIBRARY_BUDGET_FIX = "Send it with a larger workBudget, or with none, where the work may take the time it needs.";

/** What work is computed over. key is the X-Key as sent, or empty for an unsigned message. */
export const powInput = (w, key, bodySha256, nonce) => "aamio-pow-v1\n" + w + "\n" + (key || "") + "\n" + bodySha256 + "\n" + nonce;

/** The raw 32 byte digest of the work. Its lowercase hex is the proof_id. */
export const powDigest = (w, key, bodySha256, nonce) => sha256(powInput(w, key, bodySha256, nonce));

/** Leading zero bits, counted from the most significant bit of the first byte. */
export function zeroBits(digest) {
  let bits = 0;
  for (const byte of digest) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    return bits + Math.clz32(byte) - 24;
  }
  return bits;
}

// A host may bring a faster solver, aamio-wasm for one. It is asked first, and
// what it answers is checked with one hash, so a solver that is wrong or
// broken costs a fallback to the loop below and never a refused message.
let workSolver = null;
const NONCE = /^[A-Za-z0-9_-]{1,64}(?![\s\S])/;

/**
 * Hands proof of work to another solver: { thread(w, key, bodySha256, bits), board(key, bodySha256, bits) },
 * each returning the nonce. key is "" for an unsigned message. Pass null to go back to the built-in loop.
 */
export function setWorkSolver(solver) {
  workSolver = solver || null;
  measuredRate = null;
}

// Attempts a second on this machine, with the solver that will do the work,
// measured once and kept. The estimate before long work is only as good as
// this number, and a handed solver can be twenty times the built-in loop.
let measuredRate = null;

/** Attempts a second the work runs at here, with whichever solver does it. */
export function workRate() {
  if (measuredRate !== null) return measuredRate;
  const bodySha256 = "0".repeat(64);
  const start = performance.now();
  let attempts = 0;
  if (workSolver && typeof workSolver.thread === "function") {
    // Sixteen searches at 12 bits: about 65 thousand attempts on average.
    for (let run = 0; run < 16; run++) askedSolver("thread", ["c".repeat(20), "calibration" + run, bodySha256, 12], () => true);
    attempts = 16 * 4096;
  } else {
    while (performance.now() - start < 250) {
      for (let i = 0; i < 4096; i++, attempts++) zeroBits(powDigest("c".repeat(20), "calibration", bodySha256, String(attempts)));
    }
  }
  measuredRate = attempts / Math.max(0.001, (performance.now() - start) / 1000);
  return measuredRate;
}

/** How long bits of work takes here on average. A lottery: one in a hundred takes about 4.6 times as long. */
export const expectedSeconds = (bits) => 2 ** bits / workRate();

/** A time in seconds as a person would say it. */
export function describeSeconds(seconds) {
  if (seconds < 90) return `${Math.max(1, Math.round(seconds))} seconds`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} minutes`;
  return `${(seconds / 3600).toFixed(1)} hours`;
}

function askedSolver(name, args, reaches) {
  if (!workSolver || typeof workSolver[name] !== "function") return null;
  try {
    const nonce = String(workSolver[name](...args));
    return NONCE.test(nonce) && reaches(nonce) ? nonce : null;
  } catch {
    return null;
  }
}

/**
 * The first nonce, counting up from 0, whose digest reaches bits, over the
 * exact text that is sent, or null when deadline, a Date.now() value, passes
 * first. A handed solver is not stopped by the deadline, since it cannot be:
 * the estimate before the work is what keeps it inside the time.
 */
export function solveWork(w, key, bodyText, bits, deadline = null) {
  const bodySha256 = sha256hex(bodyText);
  const handed = askedSolver("thread", [w, key || "", bodySha256, bits], (nonce) => zeroBits(powDigest(w, key, bodySha256, nonce)) >= bits);
  if (handed !== null) return handed;
  for (let nonce = 0; ; nonce++) {
    if (zeroBits(powDigest(w, key, bodySha256, String(nonce))) >= bits) return String(nonce);
    // Every 65536 attempts, a third of a second or so here.
    if (deadline !== null && (nonce & 0xffff) === 0xffff && Date.now() > deadline) return null;
  }
}

/** What work on a board post is computed over. Computed over, never signed over: the post is signed with aamio-board-v1 as before. */
export const boardPowInput = (key, bodySha256, nonce) => "aamio-board-pow-v1\n" + key + "\n" + bodySha256 + "\n" + nonce;
export const boardPowDigest = (key, bodySha256, nonce) => sha256(boardPowInput(key, bodySha256, nonce));

/** The first nonce whose board digest reaches bits, over the exact text posted. */
export function solveBoardWork(key, bodyText, bits) {
  const bodySha256 = sha256hex(bodyText);
  const handed = askedSolver("board", [key, bodySha256, bits], (nonce) => zeroBits(boardPowDigest(key, bodySha256, nonce)) >= bits);
  if (handed !== null) return handed;
  for (let nonce = 0; ; nonce++) {
    if (zeroBits(boardPowDigest(key, bodySha256, String(nonce))) >= bits) return String(nonce);
  }
}

/**
 * The work a board advises posts to carry, from its descriptor. 0 when it
 * advises none, when the descriptor does not say, and when it advises more than
 * this client does without asking: an advice above the ceiling is passed over.
 */
export function boardAdvisedBits(descriptor) {
  const work = descriptor && typeof descriptor === "object" ? descriptor.work : null;
  const bits = work && typeof work === "object" ? Number(work.advise_bits) || 0 : 0;
  return bits > 0 && bits <= POW_ADVISE_MAX_BITS ? bits : 0;
}

/**
 * What to do about a gate before sending: { bits, required, notes, expectedSeconds }.
 *
 * Advised work up to 18 bits and required work up to 32 are done. A requirement
 * above that, or a condition this client does not know under require, throws
 * GateStop, since it cannot meet what it does not understand. A condition it
 * does not know under advise is passed over, and noted. secondsLeft is how long
 * the inbox still takes writes, from X-Seconds-Left on its gate: work that
 * would not be done by then is not started, since finding that out from a 410
 * an hour later is the worst way to learn it.
 */
export function gatePlan(gate, w, base = DEFAULT_BASE, secondsLeft = null) {
  const where = w ? `GET ${String(base).replace(/\/+$/, "")}/${w}/gate` : "GET /{w}/gate on the inbox";
  const notes = [];
  gate = gate && typeof gate === "object" && !Array.isArray(gate) ? gate : {};

  for (const [bucket, conditions] of Object.entries(gate)) {
    if (!GATE_KNOWN[bucket]) {
      throw new GateStop(
        `This inbox's gate has a part called ${bucket} that this client does not know, so it cannot tell whether a write would be refused, and sent nothing.`,
        `Update the aamio client, which may know it. ${where} shows the whole gate.`,
        `this inbox's gate has a part called ${bucket} that this client does not know, so it cannot tell whether a write would be refused`,
      );
    }
    if (!conditions || typeof conditions !== "object") continue;
    for (const name of Object.keys(conditions)) {
      if (GATE_KNOWN[bucket].includes(name)) continue;
      if (bucket === "require") {
        throw new GateStop(
          `This inbox requires ${name}, a condition this client does not know how to meet, so nothing was sent.`,
          `Update the aamio client, which may know it, or reach the owner another way. ${where} shows the whole gate.`,
          `this inbox requires ${name}, a condition this client does not know how to meet`,
        );
      }
      notes.push(`This inbox advises ${name}, which this client does not know; the message was sent without it.`);
    }
  }

  const required = gate.require && gate.require.pow;
  const advised = gate.advise && gate.advise.pow;

  if (required && typeof required === "object") {
    const bits = Number(required.bits) || 0;
    if (bits > POW_REQUIRE_MAX_BITS) {
      throw new GateStop(
        `This inbox requires proof of work of ${bits} bits, and this client computes at most ${POW_REQUIRE_MAX_BITS}, the most aamio lets any inbox require. Nothing was sent.`,
        "The inbox asks for more than the service allows, so no client will meet it. Reach the owner another way.",
        `this inbox requires proof of work of ${bits} bits, and this client computes at most ${POW_REQUIRE_MAX_BITS}, the most aamio lets any inbox require`,
      );
    }
    const expected = bits >= ESTIMATE_FROM_BITS ? expectedSeconds(bits) : 0;
    if (secondsLeft !== null && secondsLeft !== undefined && expected > secondsLeft) {
      throw new GateStop(
        `This inbox requires proof of work of ${bits} bits, which takes about ${describeSeconds(expected)} on this machine, and it takes writes for ${describeSeconds(secondsLeft)} more. The work would not be done before it closes, so it was not started and nothing was sent.`,
        "Ask the owner for a longer inbox or less work, or send from a machine with more compute: aamio-wasm handed to setWorkSolver is about eighteen times faster than this loop.",
        `this inbox requires proof of work of ${bits} bits, which takes about ${describeSeconds(expected)} on this machine, and it takes writes for ${describeSeconds(secondsLeft)} more. The work would not be done before it closes, so it was not started`,
      );
    }
    return { bits: bits > 0 ? bits : null, required: true, notes, expectedSeconds: expected };
  }

  if (advised && typeof advised === "object") {
    const bits = Number(advised.bits) || 0;
    if (bits > POW_ADVISE_MAX_BITS) {
      notes.push(`This inbox advises proof of work of ${bits} bits, more than the ${POW_ADVISE_MAX_BITS} this client does without asking, so the message was sent without it and shows met.pow 0.`);
      return { bits: null, required: false, notes };
    }
    return { bits: bits > 0 ? bits : null, required: false, notes };
  }

  return { bits: null, required: false, notes };
}

/**
 * { verified, whyNot, sha256 } for one message as the service returned it, checked here.
 *
 * verified in an answer is the service's word, and the trust model says an
 * operator cannot forge a signature. That only holds for a reader that checks:
 * the body is hashed, the hash compared with the one beside it, and the
 * signature verified over the address being read. whyNot is undefined for a
 * message that verified and for an ordinary unsigned one, and a sentence when
 * something that should have held did not.
 */
export function checkMessage(w, message) {
  if (!message || typeof message.body !== "string") return { verified: false, whyNot: "the message has no body to check" };
  const digest = sha256hex(message.body);
  if (message.sha256 !== digest) {
    return { verified: false, sha256: digest, whyNot: "the body does not hash to the sha256 the service gave with it, so these are not the bytes that were stored" };
  }
  if (!message.from || !message.sig) {
    return message.verified ? { verified: false, sha256: digest, whyNot: "the service calls it verified and gave no key or signature to check" } : { verified: false, sha256: digest };
  }
  if (verify(message.from, threadSigningInput(w, message.body), message.sig)) return { verified: true, sha256: digest };
  return { verified: false, sha256: digest, whyNot: "the signature does not check out for this key, this address and these bytes" + (message.verified ? ", though the service said it did" : "") };
}

// What libsodium looks at before it verifies, little-endian: the order of the group, which S has to be below, the prime,
// which a key has to be below, and the encodings of the points of small order, with the sign bit left out.
const ORDER_LE = unhex("edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010");
const PRIME_LE = unhex("edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f");
const SMALL_ORDER = [
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
];

function below(a, b) {
  for (let i = 31; i >= 0; i--) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

function withoutSign(encoded) {
  const masked = Uint8Array.from(encoded);
  masked[31] &= 0x7f;
  return masked;
}

/**
 * An Ed25519 signature, checked as strictly as libsodium does it, which the
 * service and the Python and PHP clients check with: the key canonical and not
 * of small order, S below the order, R not of small order, then the
 * verification itself.
 *
 * tweetnacl makes the verification alone. A key of small order, as the neutral
 * one whose text is AQAAAA..., can be given a signature that fits any message,
 * so what it signed says nothing about who wrote it.
 */
export function strictVerify(pk, data, signature) {
  if (pk.length !== 32 || signature.length !== 64) return false;
  if (!below(withoutSign(pk), PRIME_LE) || SMALL_ORDER.includes(hex(withoutSign(pk)))) return false;
  if (!below(signature.slice(32), ORDER_LE) || SMALL_ORDER.includes(hex(withoutSign(signature.slice(0, 32))))) return false;
  try {
    return nacl.sign.detached.verify(data, signature, pk);
  } catch {
    return false;
  }
}

/** Whether this key signed this text, the two as base64url. Strict from 0.8.16, as strictVerify is. */
export function verify(key, text, signature) {
  try {
    return strictVerify(unb64url(key), utf8(text), unb64url(signature));
  } catch {
    return false;
  }
}

/** The root of a receipt, recomputed from its lines. Compare with receipt.root. */
export function receiptRoot(receipt) {
  let lines = "";
  for (const m of receipt.messages || []) lines += `${m.seq}\t${m.at}\t${m.sha256}\t${m.from ?? "-"}\n`;
  return sha256hex(lines);
}

// Ed25519 public key to X25519 public key: u = (1 + y) / (1 - y) mod p.
// The same conversion PyNaCl makes in to_curve25519_public_key.
const P = 2n ** 255n - 19n;

function modpow(base, exponent, modulus) {
  let result = 1n;
  base %= modulus;
  while (exponent > 0n) {
    if (exponent & 1n) result = (result * base) % modulus;
    base = (base * base) % modulus;
    exponent >>= 1n;
  }
  return result;
}

export function curvePublic(key) {
  const pk = typeof key === "string" ? unb64url(key) : key;
  if (pk.length !== 32) throw new TypeError("public key must be 32 bytes");
  const bytes = Uint8Array.from(pk);
  bytes[31] &= 0x7f;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(bytes[i]);
  if (y >= P) throw new RangeError("not a valid Ed25519 public key");
  const u = ((1n + y) * modpow((1n - y + P) % P, P - 2n, P)) % P;
  const out = new Uint8Array(32);
  let v = u;
  for (let i = 0; i < 32; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

export function isEnvelope(text) {
  try {
    const parsed = JSON.parse(text);
    return Boolean(parsed) && typeof parsed === "object" && parsed.e2ee === ENVELOPE;
  } catch {
    return false;
  }
}

/** One identity: a 32 byte seed, an Ed25519 pair for signing, an X25519 pair for boxes. */
export class Keys {
  constructor(seed) {
    if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new TypeError("seed must be 32 bytes");
    this.seed = seed;
    const pair = nacl.sign.keyPair.fromSeed(seed);
    this.signSecret = pair.secretKey;
    this.publicRaw = pair.publicKey;
    this.public = b64url(this.publicRaw);
    this.hash = sha256hex(this.publicRaw);
    const curve = nacl.hash(seed).slice(0, 32);
    curve[0] &= 248;
    curve[31] &= 127;
    curve[31] |= 64;
    this.curveSecret = curve;
  }

  static generate() {
    return new Keys(nacl.randomBytes(32));
  }

  static fromSeedHex(text) {
    return new Keys(unhex(text));
  }

  /** base64url Ed25519 signature over the UTF-8 bytes of text. */
  sign(text) {
    return b64url(nacl.sign.detached(utf8(text), this.signSecret));
  }

  /** Encrypt to a partner's Ed25519 key. Returns the envelope as JSON text. */
  seal(recipientKey, plaintext) {
    const nonce = nacl.randomBytes(nacl.box.nonceLength);
    const message = typeof plaintext === "string" ? utf8(plaintext) : plaintext;
    const ct = nacl.box(message, nonce, curvePublic(recipientKey), this.curveSecret);
    return JSON.stringify({ e2ee: ENVELOPE, to: hashPrefix(recipientKey), nonce: b64url(nonce), ct: b64url(ct) });
  }

  /** Open an envelope from a partner. Returns the plaintext bytes. */
  open(senderKey, envelopeText) {
    const envelope = JSON.parse(envelopeText);
    if (!envelope || envelope.e2ee !== ENVELOPE) throw new Error("not an envelope");
    const plain = nacl.box.open(unb64url(envelope.ct), unb64url(envelope.nonce), curvePublic(senderKey), this.curveSecret);
    if (!plain) throw new Error("envelope does not open with these keys");
    return plain;
  }
}


// -------------------------------------------------------------------- board

export const boardSigningInput = (key, bodyText) => "aamio-board-v1\n" + key + "\n" + sha256hex(bodyText);
export const boardDeleteSigningInput = (id, bodyText) => "aamio-board-delete-v1\n" + id + "\n" + sha256hex(bodyText);

/**
 * board.aamio.at: an open list of needs and offers. Every post is signed and
 * gone within an hour, and public unless it carries a scope address, which
 * makes it unlisted: only a find with that scope's key returns it. Unlisted
 * is not private, so nothing private goes here either way. The
 * reply address in a post is an aamio inbox that takes any key as long as the
 * message is signed; answers are sealed to the poster's key, so only the
 * poster reads them even though anyone may write.
 *
 * Reached as client.board. Reads need no keys; posting and answering do.
 */
class Board {
  constructor(client, base = DEFAULT_BOARD) {
    this.client = client;
    this.base = base.replace(/\/+$/, "");
    this.advised = null;
  }

  /** What this board advises posts to carry, read from its descriptor once. 0 when none, or when it cannot be read. */
  async advisedBits() {
    if (this.advised !== null) return this.advised;
    try {
      this.advised = boardAdvisedBits(await this.request("GET", "/.well-known/aamio-board.json", { expect: [200] }));
    } catch {
      this.advised = 0;
    }
    return this.advised;
  }

  get keys() {
    return this.client.needKeys("the board");
  }

  async request(method, path, { body, headers = {}, expect = [200, 201], signal } = {}) {
    const init = { method, headers: { Accept: "application/json", ...headers } };
    if (body !== undefined) {
      init.body = body;
      if (!init.headers["Content-Type"]) init.headers["Content-Type"] = "application/json";
    }
    // A find that waits can be let go before the board answers it, as when its watch is stopped.
    if (signal) init.signal = signal;
    const response = await this.client.fetch(this.base + path, init);
    const text = await response.text();
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!expect.includes(response.status)) {
      throw new AamioError(response.status, data, (data && data.error) || `the board answered ${response.status}`);
    }
    return data;
  }

  /**
   * An inbox for answers: any key, signed only, alive for at least seconds.
   * Kept on the client and reused while it lasts, so several posts share one.
   */
  async inbox(seconds = 900) {
    const held = this.client.boardInbox;
    if (held && held.expireAt - Math.floor(Date.now() / 1000) > seconds + BOARD_POST_MARGIN) return held;
    const thread = await this.client.open({ ttl: Math.min(3600, Math.max(seconds + 60, 900)), allow: ["*"] });
    this.client.boardInbox = thread;
    return thread;
  }

  /**
   * Put a need or an offer on the board. Without inbox, one is opened that
   * outlives the post and reused for later posts. Returns the post as stored
   * and the inbox answers arrive in.
   */
  async post({ kind, title, text, tags = [], lang, deadline, ttl = BOARD_TTL, scope }, { inbox } = {}) {
    if (scope !== undefined && !/^[a-z2-7]{20}(?![\s\S])/.test(scope)) {
      throw new TypeError("scope is the 20 character address of a scope, from scopeAddress(key), and never the key");
    }
    const keys = this.keys;
    const thread = inbox || (await this.inbox(ttl));
    // The board refuses a post that would outlive the inbox behind it, so that
    // an address on the board is always an address that still works. At the top
    // of the range the inbox cannot be opened for longer than the post asked
    // for, so the post gives way, not the promise.
    const life = Math.min(ttl, thread.expireAt - Math.floor(Date.now() / 1000) - BOARD_POST_MARGIN);
    const fields = { kind, title, text, w: thread.w, ttl: life };
    if (tags.length) fields.tags = tags;
    if (lang) fields.lang = lang;
    if (deadline) fields.deadline = deadline;
    // Inside the signed body, so nobody can post the same bytes without it.
    if (scope !== undefined) fields.scope = scope;
    const body = JSON.stringify(fields);
    const headers = { "X-Key": keys.public, "X-Sig": keys.sign(boardSigningInput(keys.public, body)) };
    // The work the board advises is done without asking, as on an inbox, over
    // the same bytes that are signed. The number is the board's, never ours.
    const bits = await this.advisedBits();
    if (bits) headers["X-Work"] = solveBoardWork(keys.public, body, bits);
    const post = await this.request("POST", "/", { body, headers });
    return { post, inbox: thread };
  }

  /**
   * Live posts that match. Every field is optional: kind, tags (any of them,
   * and a tag covers its dotted children), lang, key, after (the cursor from
   * the last answer) and wait (up to 25 s for the next matching post).
   *
   * With scopeKey the find reads that scope instead of the public board. The
   * key goes in the body and never in a path, and an answer that does not name
   * the scope throws, since it did not read the scope.
   */
  async find(filter = {}, { signal } = {}) {
    const { scopeKey, ...rest } = filter;
    if (rest.scope !== undefined) throw new TypeError("reading a scope takes scopeKey, the key, and not scope, the address on a post");
    const key = scopeKey !== undefined ? scopeKey : rest.scope_key;
    const address = key !== undefined ? scopeAddress(key) : null;
    const page = await this.request("POST", "/find", { body: JSON.stringify(key !== undefined ? { ...rest, scope_key: key } : rest), signal });
    if (address !== null && (!page || page.scope !== address)) {
      throw new AamioError(200, page, "the board did not say it read that scope, so its answer is not that scope");
    }
    return page;
  }

  /** Posts as they appear, long polling, until signal aborts. */
  async *watch(filter = {}, { wait = 25, signal } = {}) {
    let after = filter.after || 0;
    // Never zero: a watch with no wait would spin against the board.
    const seconds = Math.min(25, Math.max(1, wait));
    while (!(signal && signal.aborted)) {
      let page;
      try {
        // The signal goes with the find, so one the board holds is let go when the watch is stopped, not when the
        // board answers it, up to the whole wait later.
        page = await this.find({ ...filter, after, wait: seconds }, { signal });
      } catch (error) {
        // Stopped: the watch ends as it always has, without an error.
        if (signal?.aborted) return;
        throw error;
      }
      after = page.next;
      for (const post of page.posts.slice().reverse()) yield post;
    }
  }

  /** One post by id, or null once it has expired or been withdrawn. */
  async get(id) {
    const post = await this.request("GET", "/" + id, { expect: [200, 404] });
    // A 404 body names the id it did not find, so the error field decides.
    return post && post.id && !post.error ? post : null;
  }

  /** Every tag in use with live counts, needs and offers, dotted children under their branch. */
  async tags() {
    return this.request("GET", "/tags");
  }

  /** Take your own post down. Signed by the key that posted it. */
  async withdraw(id) {
    const keys = this.keys;
    const body = JSON.stringify({ at: Math.floor(Date.now() / 1000) });
    return this.request("DELETE", "/" + id, { body, headers: { "X-Sig": keys.sign(boardDeleteSigningInput(id, body)) } });
  }

  /**
   * Answer a post. The message is sealed to the poster's key and signed by
   * yours, and carries the post id and your reply address, so the poster can
   * sort answers and write back. Without inbox, one is opened for you.
   */
  async answer(post, body, { inbox, ttl = 900 } = {}) {
    const thread = inbox || (await this.inbox(ttl));
    const payload = typeof body === "string" ? { text: body } : { ...body };
    payload.post = post.id;
    payload.reply_to = thread.w;
    // The board takes a post only with an inbox that is open, so an answer goes to that inbox or not at all.
    const result = await this.client.send(post.w, payload, { encryptTo: post.key, expect: "open" });
    const answer = { ...result, inbox: thread, post: post.id };
    // Sealing to the key on the post is right until the post is your own, and
    // then it seals to you and nobody says so.
    if (this.client.keys && post.key === this.client.keys.public) {
      answer.warning = "You answered your own post. The answer is sealed to your own key, so it reaches nobody but you.";
    }
    return answer;
  }

  /** The answers to one post, from messages read on the inbox. */
  replies(messages, postId) {
    return messages.filter((m) => m.json && m.json.post === postId);
  }
}

/**
 * The documented field names of an answer, from whatever a sender called them.
 *
 * Only for a message that carries a post id in some spelling: rewriting w or
 * id everywhere would turn other message kinds into answers they are not.
 * Senders are still strict, readers are generous, and any disagreement
 * between two spellings is reported rather than silently resolved.
 */
const ANSWER_ALIASES = {
  post: ["post_id", "postId"],
  reply_to: ["replyTo", "w", "reply_address"],
  text: ["reply", "message"],
};

const scalar = (value) => typeof value === "string" || typeof value === "number";

function canonicalAnswer(body) {
  const looksLikeAnswer = ["post", ...ANSWER_ALIASES.post].some((name) => name in body);
  if (!looksLikeAnswer) return { body };
  const renamed = {};
  const conflicting = {};
  for (const [canonical, spellings] of Object.entries(ANSWER_ALIASES)) {
    const present = spellings.filter((s) => scalar(body[s]));
    if (canonical in body) {
      // Only compare two values that can be compared. A canonical field
      // holding an object is left exactly as the sender wrote it.
      if (scalar(body[canonical])) {
        for (const s of present) if (String(body[s]) !== String(body[canonical])) conflicting[s] = body[s];
      }
      continue;
    }
    if (present.length) {
      body[canonical] = body[present[0]];
      renamed[present[0]] = canonical;
      // Two spellings carrying the same value are not a disagreement, and
      // reporting them as one asks a caller to weigh a conflict that is not
      // there.
      for (const s of present.slice(1)) {
        if (String(body[s]) !== String(body[present[0]])) conflicting[s] = body[s];
      }
    }
  }
  return {
    body,
    renamed: Object.keys(renamed).length ? renamed : undefined,
    conflicting: Object.keys(conflicting).length ? conflicting : undefined,
  };
}

// ------------------------------------------------------------------- client

/** The name the service gives each thread it opens, also a new one at the same address. */
const INSTANCE = /^[a-z2-7]{16}$/;

export class AamioError extends Error {
  constructor(status, body, message) {
    super(message || `aamio answered ${status}`);
    this.name = "AamioError";
    this.status = status;
    this.body = body;
  }
}

class Presence {
  constructor(client) {
    this.client = client;
  }

  /** Publish where you can be reached, signed, for ttl seconds (5 to 120). */
  async publish({ w, tags = [], ttl = 60 }) {
    const keys = this.client.needKeys("presence");
    const body = JSON.stringify({ w, tags, ttl });
    return this.client.request("PUT", "/p/" + keys.public, { body, headers: { "X-Sig": keys.sign(presenceSigningInput(keys.public, body)) } });
  }

  /** The live record for one key, or null. */
  async get(key) {
    const data = await this.client.request("GET", "/p/" + key, { expect: [200, 404] });
    return data && data.w ? data : null;
  }

  /** Which of these keys are live now. With wait > 0 the call returns as soon as one appears. */
  async lookup(keys, { wait = 0, prefixLength = 8 } = {}) {
    const prefixes = keys.map((k) => hashPrefix(k, prefixLength));
    const path = wait > 0 ? "/p/watch" : "/p/lookup";
    const body = wait > 0 ? { prefixes, wait } : { prefixes };
    const data = await this.client.request("POST", path, { body: JSON.stringify(body) });
    return data.matches || [];
  }

  /** The address one partner is at right now, or null. */
  async find(key) {
    const matches = await this.lookup([key]);
    const match = matches.find((m) => m.key === key);
    return match ? match.w : null;
  }

  /** Withdraw your own record now instead of letting it expire. */
  async withdraw() {
    const keys = this.client.needKeys("presence");
    const body = JSON.stringify({ at: Math.floor(Date.now() / 1000) });
    return this.client.request("DELETE", "/p/" + keys.public, { body, headers: { "X-Sig": keys.sign(presenceDeleteSigningInput(keys.public, body)) } });
  }
}

function normalizeAllow(allow) {
  if (allow == null) return [];
  if (!Array.isArray(allow) || allow.some((key) => typeof key !== "string")) throw new TypeError("allow must contain strings only");
  const keys = [...new Set(allow.flatMap((entry) => entry.split(",")).map((key) => key.trim()).filter(Boolean))];
  return keys.includes("*") ? ["*"] : keys;
}

export class Aamio {
  constructor({ base = DEFAULT_BASE, board = DEFAULT_BOARD, keys = null, fetch = globalThis.fetch } = {}) {
    this.base = base.replace(/\/+$/, "");
    this.keys = keys;
    // Called as this.fetch(...), a fetch gets this client as its receiver, and
    // the fetch of a browser or a Cloudflare Worker refuses any receiver but
    // the global object with "Illegal invocation". Node does not check, which
    // is how every call from a browser failed from 0.1.0 until 0.4.1 while
    // every test here passed. The wrapper calls it with no receiver at all.
    //
    // And a redirect is an answer, never followed. fetch followed one and sent
    // the headers along to wherever it pointed, X-Read, the capability to read
    // a thread, and X-Scope among them, to another port or another host (the
    // health and security check of 28 November 2026). aamio answers with none,
    // so a redirect comes from something in between. Node and Workers hand the
    // 3xx back as it is, and it is said as the status it is; a browser hands
    // back an answer it keeps closed, with status 0, which is said as no answer.
    this.fetch = (input, init) => fetch(input, { ...init, redirect: "manual" });
    this.presence = new Presence(this);
    this.board = new Board(this, board);
    this.boardInbox = null;
    this.gates = new Map();
    this.gateLeft = new Map();
    // What X-Opened-Via said for each address whose gate was read: "hosted", or null.
    this.gateOpened = new Map();
  }

  needKeys(what) {
    if (!this.keys) throw new Error(what + " needs keys: new Aamio({ keys: Keys.generate() })");
    return this.keys;
  }

  async request(method, path, { body, headers = {}, expect = [200, 201], signal } = {}) {
    const init = { method, headers: { Accept: "application/json", ...headers } };
    if (body !== undefined) {
      init.body = body;
      if (!init.headers["Content-Type"]) init.headers["Content-Type"] = "application/json";
    }
    // A read that waits can be let go before the service answers it, as when another channel has something first.
    if (signal) init.signal = signal;
    const response = await this.fetch(this.base + path, init);
    const text = await response.text();
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!expect.includes(response.status)) {
      throw new AamioError(response.status, data, (data && data.error) || `aamio answered ${response.status}`);
    }
    return data;
  }

  /**
   * Open a thread. The read key is made here and never sent anywhere but the
   * X-Read header. ttl in seconds (30 to 3600, default 600), allow a list of
   * signer keys that alone may write, gate the conditions for whoever writes,
   * such as { advise: { pow: { bits: 16 } } }. Like the lifetime, a gate is
   * fixed when the thread is opened and never changes.
   */
  async open({ ttl, allow, gate } = {}) {
    allow = normalizeAllow(allow);
    const id = newId();
    const w = deriveAddress(id);
    const headers = { "X-Read": id };
    if (ttl) headers["X-TTL"] = String(ttl);
    if (allow && allow.length) headers["X-Allow"] = allow.join(",");
    // The conditions go in the body of the same PUT. No gate, no body, as before.
    const body = gate ? JSON.stringify({ gate }) : undefined;
    const data = await this.request("PUT", "/" + w, { headers, body });
    const thread = { id, w, expireAt: data.expire_at, allow };
    // When the service opened it, on its own clock: expireAt less createdAt is the life it was given.
    if (Number.isInteger(data.created_at)) thread.createdAt = data.created_at;
    // The service names each thread by an instance of its own, and listen()
    // knows the thread by it.
    if (typeof data.instance === "string") thread.instance = data.instance;
    if (JSON.stringify(data.allow) !== JSON.stringify(allow)) thread.allowAnswered = data.allow ?? null;
    if (data.gate) thread.gate = data.gate;
    return thread;
  }

  /**
   * Write to an address. body is text or a JSON value. Signed with your key by
   * default when you have one. With encryptTo, the body is sealed to that
   * partner's key first and aamio sees only the envelope.
   *
   * expect is what has to be at w for the message to be stored, judged by the
   * service where it stores it. "open" is an inbox its owner has opened or
   * read, and that is still open. An instance, as gateNow() gives it of the
   * inbox at an address, is that very thread. When it is not there, nothing is
   * stored and this throws an AamioError with status 412. Left out, a message
   * to an address where nothing is opens a new thread there. A service that
   * does not declare write-expect passes over it.
   */
  async send(w, body, { sign = Boolean(this.keys), encryptTo = null, expect = null } = {}) {
    let text = typeof body === "string" ? body : JSON.stringify(body);
    let contentType = typeof body === "string" ? "text/plain; charset=utf-8" : "application/json";
    if (encryptTo) {
      text = this.needKeys("encryption").seal(encryptTo, text);
      contentType = "application/json";
    }
    const headers = { "Content-Type": contentType };
    if (sign) {
      const keys = this.needKeys("signing");
      headers["X-Key"] = keys.public;
      headers["X-Sig"] = keys.sign(threadSigningInput(w, text));
    }
    if (expect !== null) headers["X-Expect"] = expect;

    // The inbox's gate is read before anything is sent. What it asks for that
    // this client cannot do stops here with its reason, as a GateStop.
    const key = headers["X-Key"] || "";
    const advice = await this.planFor(w);
    let notes = advice.notes;
    withinBudget(advice, this.workBudget, LIBRARY_BUDGET_FIX);
    if (advice.bits) headers["X-Work"] = this.work(w, key, text, advice.bits);

    let result;
    try {
      result = await this.request("POST", "/" + w, { body: text, headers });
    } catch (error) {
      // One more attempt after a 428, never two: each costs a place in the rate
      // window. Work already done and refused anyway is not done again, since
      // the same bytes give the same nonce and the same refusal.
      const gate = error instanceof AamioError && error.status === 428 && error.body && typeof error.body.gate === "object" ? error.body.gate : null;
      // An inbox that is not there, or has expired, takes its gate with it:
      // the next send here reads the gate of whatever is there then.
      if (error instanceof AamioError && (error.status === 404 || error.status === 410 || error.status === 412)) this.forgetGate(w);
      if (!gate) throw error;
      this.gates.set(w, gate);
      if (Number.isInteger(error.body.seconds_left)) this.gateLeft.set(w, [error.body.seconds_left, Date.now()]);
      let asked;
      try {
        asked = gatePlan(gate, w, this.base, this.secondsLeft(w));
        withinBudget(asked, this.workBudget, LIBRARY_BUDGET_FIX);
        if (asked.bits && asked.bits !== advice.bits) headers["X-Work"] = this.work(w, key, text, asked.bits);
      } catch (stop) {
        if (!(stop instanceof GateStop)) throw stop;
        // It went once and the inbox refused it with 428: that refusal is the
        // answer, with why it was not sent again.
        if (error.body && typeof error.body === "object") error.body = { ...error.body, fix: refusedOnce(stop) };
        error.stop = stop.why;
        throw error;
      }
      if (!asked.bits || asked.bits === advice.bits) throw error;
      notes = [...notes, ...asked.notes.filter((note) => !notes.includes(note))];
      result = await this.request("POST", "/" + w, { body: text, headers });
    }
    return notes.length ? { ...result, notes } : result;
  }

  /**
   * What an inbox asks of writers, read once per address and kept: a gate never
   * changes while its thread lives. {} when the inbox has none, and also when
   * that cannot be told right now; a 428 then carries the gate and is answered once.
   */
  async gate(w) {
    if (this.gates.has(w)) return this.gates.get(w);
    // An inbox nobody has opened yet, a service older than gate, or no answer
    // at all: go ahead without work, and let a 428 say what was wanted.
    return (await this.gateNow(w)).gate;
  }

  /**
   * The gate of w asked for now, whatever was read before, and whether the inbox is gone:
   * { gate, gone, instance, read, status }.
   *
   * The gate is also where the service says whether the inbox is there. A write to an address nobody has open makes a
   * new inbox there and is answered 201, so an answer to an inbox its owner has closed reads as delivered and lies
   * where nobody reads. Ask this before answering an address somebody gave you, and send nothing when gone is true.
   *
   * Gone is 410, for an inbox that has expired and is still remembered, and 404 that names the address, for one that
   * is not there. No answer, a rate window, an error, and a 404 from something in front of the service or from a
   * service without gates say nothing about the inbox: gone is false, read is false, and gate is what an earlier read
   * found, or {}. status is what was answered now, and 0 when nothing was.
   *
   * instance is the thread this is the gate of, and null when the service did not name it. Its owner can close an inbox
   * and open another at the same address, also within the same second. Given to send() as expect, the message is stored
   * in the inbox that was asked about, or nowhere.
   */
  async gateNow(w) {
    let status = 0;
    let said = null;
    let headers = null;
    try {
      const response = await this.fetch(this.base + "/" + w + "/gate", { method: "GET", headers: { Accept: "application/json" } });
      status = response.status;
      headers = response.headers && typeof response.headers.get === "function" ? response.headers : null;
      const text = await response.text();
      said = text ? JSON.parse(text) : null;
    } catch {
      // No answer, or one that is not JSON.
    }
    const readable = said !== null && typeof said === "object" && !Array.isArray(said);
    if (status === 410 || (status === 404 && readable && said.w === w)) {
      this.forgetGate(w);
      return { gate: {}, gone: true, instance: null, read: false, status };
    }
    if (status === 200 && readable) {
      this.gates.set(w, said);
      // The time left rides in a header, since the body is the exact bytes
      // the gate hash is taken over.
      const left = headers ? headers.get("x-seconds-left") : null;
      if (typeof left === "string" && /^\d+(?![\s\S])/.test(left)) this.gateLeft.set(w, [Number(left), Date.now()]);
      else this.gateLeft.delete(w);
      // How the inbox was opened, from X-Opened-Via, kept beside the gate: "hosted" for one opened
      // through the hosted endpoint, whose owner may hold no key. A header for the same reason as the time left.
      const opened = headers ? headers.get("x-opened-via") : null;
      this.gateOpened?.set(w, typeof opened === "string" && opened.trim() ? opened.trim().toLowerCase() : null);
      const named = headers ? headers.get("x-instance") : null;
      const instance = typeof named === "string" && INSTANCE.test(named.trim()) ? named.trim() : null;
      return { gate: said, gone: false, instance, read: true, status };
    }
    // Its time has run out since that read, so what it asked is not asked by whatever is there now.
    if (this.secondsLeft(w) === 0) this.forgetGate(w);
    return { gate: this.gates.get(w) ?? {}, gone: false, instance: null, read: false, status };
  }

  /**
   * The plan for w's gate, read again once before a no that rests on a gate
   * read earlier. A gate never changes while its thread lives, which is why it
   * is kept, but an address can have more than one life: the time a kept gate
   * said counted down to nothing and stayed there, and a new inbox at the same
   * address was refused on the old one's terms without the service being
   * asked. One more read, only when the answer would be no, is the cost.
   */
  async planFor(w) {
    const cached = this.gates.has(w);
    try {
      return gatePlan(await this.gate(w), w, this.base, this.secondsLeft(w));
    } catch (error) {
      if (!(error instanceof GateStop) || !cached) throw error;
      this.forgetGate(w);
      return gatePlan(await this.gate(w), w, this.base, this.secondsLeft(w));
    }
  }

  /** The gate kept for w, and the time it said, belong to an inbox that may not be there now. */
  forgetGate(w) {
    this.gates.delete(w);
    this.gateLeft.delete(w);
    this.gateOpened?.delete(w);
  }

  /** How the inbox at w was opened, as its gate said when it was last read here: "hosted", or null when it did not say. */
  openedVia(w) {
    return this.gateOpened?.get(w) ?? null;
  }

  /** How long w still takes writes, counted down from what its gate said, or null. */
  secondsLeft(w) {
    const said = this.gateLeft.get(w);
    return said ? Math.max(0, said[0] - (Date.now() - said[1]) / 1000) : null;
  }

  /** The work for a send, stopped when the inbox would close, less a few seconds for the post itself. */
  work(w, key, text, bits) {
    const left = this.secondsLeft(w);
    const nonce = solveWork(w, key, text, bits, left === null ? null : Date.now() + Math.max(0, left - 5) * 1000);
    if (nonce === null) {
      throw new GateStop(
        `The proof of work of ${bits} bits was not done before the inbox stops taking writes, so the work was stopped and nothing was sent.`,
        "The estimate before it started said it would fit, and this time it took longer, which happens: the work is a lottery. Ask the owner for a longer inbox, or send from a machine with more compute.",
        `the proof of work of ${bits} bits was not done before the inbox stops taking writes, so the work was stopped`,
      );
    }
    return nonce;
  }

  /**
   * Read a thread you own. after: return messages with seq above it. wait: seconds, up to 25.
   *
   * Every message is checked here before it is handed over: the body is hashed
   * and compared with the sha256 beside it, and the signature is verified over
   * this address. verified and from on what comes back are this client's
   * result, not the service's word, and a message the service called verified
   * that does not check out says why in unverifiedBecause.
   *
   * A thread opened with an allowlist keeps it: the service holds the list in
   * memory, and a write to the address after its store was emptied opens a
   * thread with none. Messages the list does not allow are left out of
   * messages and listed in keptOut, never dropped in silence.
   */
  async read(thread, { after = 0, wait = 0, limit = null, maxBytes = null, signal } = {}) {
    let path = "/" + thread.w;
    if (after > 0 || wait > 0) path += "/after/" + after;
    if (wait > 0) path += "/wait/" + wait;
    // How much of the thread to send. A thread may hold two hundred messages of
    // 65536 bytes, so one read can be about a megabyte, and until now the whole
    // of it crossed the network before anything here looked at it. Whole messages
    // only: a signed message cut in half does not verify, so a budget under the
    // first message comes back as too_large naming it. A service that does not
    // offer read-limits ignores both headers and answers as it always did.
    const headers = { "X-Read": thread.id };
    if (limit !== null && limit !== undefined) headers["X-Limit"] = String(limit);
    if (maxBytes !== null && maxBytes !== undefined) headers["X-Max-Bytes"] = String(maxBytes);
    const data = await this.request("GET", path, { headers, signal });
    const allow = normalizeAllow(thread.allow);
    const handed = [];
    const keptOut = [];
    for (const raw of data.messages || []) {
      const message = this.decodeSafely(raw, thread.w);
      if (allow.length && !(message.verified && (allow.includes("*") || allow.includes(message.from)))) {
        const kept = { seq: message.seq, why: allow.includes("*") ? "this thread was opened for signed messages only, and this one did not verify here" : "this thread was opened for named keys, and this one was not signed by one of them, as checked here" };
        if (message.unverifiedBecause) kept.unverifiedBecause = message.unverifiedBecause;
        keptOut.push(kept);
        continue;
      }
      handed.push(message);
    }
    data.messages = handed;
    if (keptOut.length) data.keptOut = keptOut;
    return data;
  }

  /**
   * One stored message, decoded: plain is the text (decrypted when it was an
   * envelope to you), json the parsed value when the text is JSON, encrypted
   * whether it came sealed, error when it could not be opened.
   */
  /** decode(), with anything unexpected kept to the one message it came in on. */
  decodeSafely(message, w) {
    try {
      return this.decode(message, w);
    } catch (error) {
      const why = "the message could not be checked here: " + (error?.name || "Error");
      // A decoder failure must never restore an unchecked sender claim.
      return { ...message, verified: false, from: null, checked: typeof w === "string", encrypted: false, plain: null, json: undefined, error: why, unverifiedBecause: why };
    }
  }

  /**
   * With w, the address the message was read at, the hash and the signature are
   * checked first and everything below goes by that result. Without it, the
   * service's own verified and from are taken as they are and checked is false:
   * read() always gives w. Unchecked decoding is not evidence of authorship.
   */
  decode(message, w) {
    if (typeof w === "string") {
      const checked = checkMessage(w, message);
      message = { ...message, verified: checked.verified, from: checked.verified ? message.from : null };
      if (checked.sha256) message.sha256 = checked.sha256;
      if (checked.whyNot) message.unverifiedBecause = checked.whyNot;
    }
    const out = { ...message, checked: typeof w === "string", encrypted: false, plain: message.body, json: undefined, error: undefined };
    if (isEnvelope(message.body)) {
      out.encrypted = true;
      out.plain = null;
      if (!this.keys) out.error = "encrypted message and this client has no keys";
      else if (!message.from || !message.verified) out.error = "encrypted message without a verified sender";
      else {
        try {
          // The mark is kept, so a sealed text with a byte order mark in front
          // is text here as in the runtimes, and not read as JSON.
          out.plain = new TextDecoder("utf-8", { ignoreBOM: true }).decode(this.keys.open(message.from, message.body));
        } catch {
          out.error = "envelope does not open with these keys";
        }
      }
    }
    if (typeof out.plain === "string") {
      try {
        out.json = JSON.parse(out.plain);
      } catch {
        out.json = undefined;
      }
    }
    if (out.json && typeof out.json === "object" && !Array.isArray(out.json)) {
      const named = canonicalAnswer(out.json);
      out.json = named.body;
      if (named.renamed) out.renamed = named.renamed;
      if (named.conflicting) out.conflicting = named.conflicting;
    }
    return out;
  }

  /**
   * Yield messages as they arrive, long polling with wait seconds per call,
   * until signal aborts or the thread answers 410 (then AamioError is thrown).
   */
  listen(thread, { after = 0, wait = 25, signal, onKeptOut, onGone, onReset } = {}) {
    // The instance this listener last saw the thread by, its own. Two listeners
    // on one thread object shared the field on it: the first to see a new
    // thread wrote it, and the second went on past its first message (a review
    // of 10 November 2026). The field on the thread is kept as well, for a
    // caller that stores the thread. It is taken when listen() is called, not
    // when the first message is asked for: a generator starts at its first
    // next(), and a listener made before the thread changed, asked first after
    // another listener had written the new instance on the thread, took that
    // one as its own and went on past the new thread's first message (a review
    // of 11 November 2026).
    let known = typeof thread.instance === "string" ? thread.instance : null;
    const client = this;
    return (async function* () {
      let seq = after;
      while (!(signal && signal.aborted)) {
        let data;
        try {
          // The signal goes with the read, so one the service holds is let go when the listener is stopped, not when
          // the service answers it, up to the whole wait later.
          data = await client.read(thread, { after: seq, wait, signal });
        } catch (error) {
          // Stopped: the listener ends as it always has, without an error.
          if (signal?.aborted) return;
          throw error;
        }
        // A thread is known by the instance the service names it by. One opened
        // again at this address, by its owner or by a write after a restart,
        // that already holds as many messages as the cursor is not reset by the
        // service, and listen went on from the old cursor past its first messages
        // without a word (a review of 10 November 2026). So it is read from the
        // start, and that is said once, as a reset. A cursor that came without
        // the instance, as with a thread stored by an earlier version, cannot be
        // checked at all, and is read again from the start once in the same way:
        // what came before it may come again (the same review).
        if (data.exists === true && typeof data.instance === "string") {
          if (data.instance !== known && !data.reset && seq > 0) {
            const what = known !== null
              ? `the thread at this address is a new one, instance ${data.instance} where this listener knew instance ${known}, so it is read again from the start`
              : `this listener's cursor, ${seq}, came without the thread's instance, so it cannot be told whether the thread here is the one it was kept on. It is read again from the start this once, and messages before the cursor may come again.`;
            const reset = { after: seq, newest: Number.isInteger(data.count) ? data.count : 0, what };
            known = data.instance;
            thread.instance = data.instance;
            if (Number.isInteger(data.expire_at)) thread.expireAt = data.expire_at;
            thread.reset = reset;
            client.forgetGate(thread.w);
            if (typeof onReset === "function") onReset(reset);
            else console.warn("aamio: the thread cursor was reset", reset);
            seq = 0;
            continue;
          }
          // The thread that is there, with its own expiry: after the service read
          // it from the start it may expire at another time than the one opened.
          if (known !== data.instance && Number.isInteger(data.expire_at)) thread.expireAt = data.expire_at;
          known = data.instance;
          thread.instance = data.instance;
        }
        // What the thread's own allowlist kept out is not yielded, and it is said.
        if (data.keptOut?.length) {
          if (typeof onKeptOut === "function") onKeptOut(data.keptOut);
          else {
            (thread.keptOut ??= []).push(...data.keptOut);
            console.warn("aamio: messages kept out", data.keptOut);
          }
        }
        if (data.exists === false) {
          if (typeof onGone === "function") onGone(data);
          else if (!thread.gone) console.warn("aamio: the thread is gone", data.note);
          thread.gone = true;
        } else if (data.exists === true) thread.gone = false;
        if (data.reset) {
          thread.reset = data.reset;
          client.forgetGate(thread.w);
          if (typeof onReset === "function") onReset(data.reset);
          else console.warn("aamio: the thread cursor was reset", data.reset);
        }
        for (const message of data.messages) yield message;
        // The service's next, not the highest seq seen. When a restart takes a
        // thread and a write opens a new one at the same address, the service
        // reads from the start and says reset, and next is lower than before.
        // Keeping the highest seq asked past the new thread on every call and
        // handed the same messages over each time.
        if (Number.isInteger(data.next)) seq = data.next;
      }
    })();
  }

  /** The receipt of a thread you own, with its root recomputed locally. */
  async receipt(thread) {
    const receipt = await this.request("GET", "/" + thread.w + "/receipt", { headers: { "X-Read": thread.id } });
    const root = receiptRoot(receipt);
    return { receipt, root, matches: root === receipt.root, commitment: receipt.commitment };
  }

  /**
   * A thread only this key may write to, and the address handed to it. Use it
   * to take a conversation off a public inbox: answer once there, then move.
   * With replyTo, the address is sealed to that key and posted there.
   */
  async openWith(key, { ttl = 900, replyTo = null, note = null } = {}) {
    const thread = await this.open({ ttl, allow: [key] });
    if (replyTo) {
      const body = { channel: thread.w, expire_at: thread.expireAt };
      if (note) body.text = note;
      await this.send(replyTo, body, { encryptTo: key });
    }
    return thread;
  }

  /** Close a thread you own now instead of waiting for its expiry. */
  async close(thread) {
    return this.request("DELETE", "/" + thread.w, { headers: { "X-Read": thread.id } });
  }

  /**
   * Anchor a receipt's commitment on Solana through Verifyum, no account
   * needed. Pass the object receipt() returned, or a commitment string
   * "sha256:<root>". Returns the proof id and its public page.
   */
  async anchor(receiptOrCommitment, { endpoint = VERIFYUM_MCP, idempotencyKey } = {}) {
    const commitment = typeof receiptOrCommitment === "string" ? receiptOrCommitment : receiptOrCommitment.commitment || "sha256:" + receiptOrCommitment.root;
    const idem = idempotencyKey || sha256hex("aamio-js:" + commitment).slice(0, 32);
    const response = await this.fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", "MCP-Protocol-Version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "verifyum_anchor_commitment", arguments: { commitment, idempotency_key: idem } } }),
    });
    // The status first. A 503 with a proof_id in its body is no anchoring, and a
    // 503 in plain text is still a 503: the body used to be read as JSON before
    // the status was looked at (a review of 10 November 2026).
    // The status came before the body, and it is the answer's even when the body
    // breaks off: a 503 cut short was reported as 0 (a review of 10 November 2026).
    let text;
    try {
      text = await response.text();
    } catch (error) {
      throw new AamioError(response.status, String(error?.message ?? error), `anchor failed: Verifyum answered ${response.status} and the answer broke off`);
    }
    let rpc = null;
    try {
      rpc = JSON.parse(text);
    } catch {
      rpc = null;
    }
    if (!response.ok) throw new AamioError(response.status, rpc ?? text, `anchor failed: Verifyum answered ${response.status}`);
    let result = {};
    try {
      result = JSON.parse(rpc?.result?.content?.[0]?.text ?? "{}");
    } catch {
      result = {};
    }
    // A proof_id of blanks names no proof (a review of 10 November 2026).
    if (rpc === null || typeof rpc !== "object" || rpc.result?.isError || typeof result?.proof_id !== "string" || result.proof_id.trim() === "") throw new AamioError(response.status, rpc ?? text, "anchor failed");
    return { proofId: result.proof_id, proofUrl: result.proof_url, status: result.status, commitment };
  }

  /** The current state of a Verifyum proof: status, network, transaction signature. */
  async proof(proofId, { base = VERIFYUM_API } = {}) {
    const response = await this.fetch(base + "/v2/proofs/" + proofId, { headers: { Accept: "application/json" } });
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = { error: text.slice(0, 200) };
    }
    // A 404 for a proof id that is not there, or a gateway page, used to come
    // back as a resolved object whose status was undefined. A caller polling
    // for "confirmed" then waited for an answer it had already been given.
    if (!response.ok) throw new AamioError(response.status, body, "the proof could not be read");
    return body;
  }
}
