/*
 * aamio-files/core: version one of data.files without a file system, for a browser or any JavaScript runtime with
 * WebCrypto. Make an offer of bytes, inspect one, answer it with accept, decline, cancel, failed or saved, pack the
 * accepted bytes as a data packet, check a data packet back to bytes, and find the frame a message carries. The same
 * as aamio-python's aamio_files.files and the frame check of its transfer, check for check and in the same order, and
 * the add-on of this package does its own work with these functions, so a page, the Node edition and the Python and
 * PHP editions refuse the same frames for the same reasons. The vectors in vectors/format1.json, shipped with this
 * package, come from the Python edition and hold all four to that.
 *
 * Nothing here reads a file, starts a process or asks a person; it imports nothing outside this package. SHA-256 is
 * WebCrypto's, or a function given as options.sha256, which takes the bytes and gives the hex digest or its bytes,
 * at once or as a promise. Sending and reading the frames is the caller's: they go sealed and signed between two
 * partners, with the text message(frame) gives, and a frame counts only from a message the caller's aamio verified
 * (frameOfEntry checks what aamio says of it; frameOf checks the body alone).
 */
import { PyFloat, parsePy } from "./json.js";
import { decide, parseRule, parseRules } from "./accept-rules.js";

export { PyFloat, parsePy, decide, parseRule, parseRules };

export const FORMAT = 1;
export const LIMIT = 16 * 1024;
export const KINDS = Object.freeze(["offer", "accept", "decline", "cancel", "data", "saved", "failed"]);
export const RESERVED = new Set(["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$",
  ...["COM", "LPT"].flatMap((prefix) => [..."123456789¹²³"].map((digit) => prefix + digit))]);

// A letter or a number in any script: Python's str.isalnum.
const ALNUM = /^[\p{L}\p{N}]$/u;
const CONTROL_KEYS = ["v", "kind", "id", "sha256"];
const utf8 = new TextEncoder();

/** A refusal, with the reason Python gives (invalid_name, invalid_offer, file_limit, ...) and its fix as the message. */
export class Invalid extends Error {
  constructor(reason, fix) {
    super(fix);
    this.name = "Invalid";
    this.reason = reason;
  }
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof PyFloat);
// An integer as Python's json gives one: a number with no fraction, never a boolean, and never 1.0 read by parsePy.
const isInteger = (value) => typeof value === "number" && Number.isInteger(value);
const sameKeys = (object, keys) => {
  const have = Object.keys(object);
  return have.length === keys.length && keys.every((key) => Object.hasOwn(object, key));
};
const asBytes = (data) => {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new TypeError("bytes are a Uint8Array, an ArrayBuffer or a view of one");
};
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** The name, when a file may be saved under it everywhere: 1 to 96 letters, digits, spaces, dots, dashes, underscores. */
export function nameOnDisk(name) {
  const chars = typeof name === "string" ? [...name] : null;
  if (chars === null || chars.length < 1 || chars.length > 96
      || !ALNUM.test(chars[0]) || name.endsWith(".") || name.endsWith(" ")
      || !chars.every((c) => ALNUM.test(c) || " ._-".includes(c))
      || RESERVED.has(name.split(".", 1)[0].trimEnd().toUpperCase())
      || utf8.encode(name).length > 180) {
    throw new Invalid("invalid_name", "Use a short filename with letters, digits, spaces, dots, dashes or underscores.");
  }
  return name;
}

/** The offer, when it is one of version 1 this format takes. A number read as a float (PyFloat) is no integer. */
export function inspect(frame) {
  if (!isObject(frame) || !sameKeys(frame, ["v", "kind", "id", "name", "size", "sha256"])
      || !isInteger(frame.v) || frame.v !== 1 || frame.kind !== "offer"
      || typeof frame.id !== "string" || !/^[0-9a-f]{32}$/.test(frame.id)
      || typeof frame.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(frame.sha256)
      || !isInteger(frame.size) || !(frame.size >= 0 && frame.size <= LIMIT)) {
    throw new Invalid("invalid_offer", "Request a new version-1 offer of at most 16384 bytes.");
  }
  nameOnDisk(frame.name);
  return frame;
}

/** The answer of kind (accept, decline, cancel, failed or saved) to an agreement: its id and SHA-256 and nothing more. */
export function control(kind, agreement) {
  return { v: 1, kind, id: agreement.id, sha256: agreement.sha256 };
}

/** What a message carrying frame says: the text and the data, to send sealed and signed to the partner. */
export function message(frame) {
  return { text: "aamio-files " + frame.kind, data: { files: frame } };
}

/**
 * The files frame a message's body carries when it is of one of kinds and, with an agreement, of the same transfer;
 * an answer has exactly v, kind, id and sha256. null otherwise. An offer is checked further by inspect, a data packet
 * by unpack. Count a frame only from a message aamio verified as sealed and signed by the partner: frameOfEntry.
 */
export function frameOf(body, kinds, agreement = null) {
  const data = isObject(body) ? body.data : undefined;
  const frame = isObject(data) ? data.files : undefined;
  if (!isObject(frame) || !isInteger(frame.v) || frame.v !== 1 || !kinds.includes(frame.kind)) return null;
  if (agreement && (frame.id !== agreement.id || frame.sha256 !== agreement.sha256)) return null;
  if (frame.kind !== "offer" && frame.kind !== "data" && !sameKeys(frame, CONTROL_KEYS)) return null;
  return frame;
}

/** frameOf for an entry as aamio's read gives it, only when it is verified, sealed, signed, no replay, and from key. */
export function frameOfEntry(entry, key, kinds, agreement = null) {
  return frameOf(verifiedBody(entry, key), kinds, agreement);
}

/** Common sender, signature, encryption and replay checks for all file formats. */
export function verifiedBody(entry, key) {
  if (!isObject(entry) || entry.verified !== true || entry.encrypted !== true || entry.signed !== true
      || entry.replay || entry.replay_unknown || entry.from_key !== key) {
    return null;
  }
  return entry.body;
}

/**
 * The entry frameOfEntry reads, from one message the aamio client's read() gives in a page (npm aamio's Aamio, whose
 * read checks each message's hash and signature against the address it read at). Verified and signed only when that
 * check passed here (verified and checked); sealed only when the envelope opened (encrypted, no error); from_key only
 * for a verified sender; the body read from the opened text the way Python reads JSON, so 1.0 is no 1. seen holds the
 * SHA-256 of every message this page has acted on: one whose hash is in it is a replay, and one with no hash cannot be
 * told apart (replay_unknown). Add a message's hash to seen once its frame is acted on; nothing here changes seen.
 */
export function entryOf(message, seen = new Set()) {
  const verified = isObject(message) && message.verified === true && message.checked === true;
  const sha256 = isObject(message) && typeof message.sha256 === "string" && message.sha256 !== "" ? message.sha256 : null;
  let body;
  if (isObject(message) && typeof message.plain === "string") {
    try {
      body = parsePy(message.plain);
    } catch {
      body = undefined;
    }
  }
  return {
    verified,
    signed: verified,
    encrypted: isObject(message) && message.encrypted === true && !message.error,
    from_key: verified && typeof message.from === "string" ? message.from : null,
    body,
    replay: sha256 !== null && seen.has(sha256),
    replay_unknown: sha256 === null,
  };
}

/** The lowercase hex SHA-256 of bytes: options.sha256 when given, WebCrypto otherwise. */
export async function digest(data, options = {}) {
  const bytes = asBytes(data);
  if (typeof options.sha256 === "function") {
    const given = await options.sha256(bytes);
    if (typeof given === "string" && /^[0-9a-fA-F]{64}$/.test(given)) return given.toLowerCase();
    const out = asBytes(given);
    if (out.length !== 32) throw new TypeError("options.sha256 gives 32 bytes or 64 hex characters");
    return hex(out);
  }
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle) throw new TypeError("no WebCrypto here: give options.sha256");
  return hex(new Uint8Array(await subtle.digest("SHA-256", bytes)));
}

/** A new transfer id: 32 lowercase hex characters from the platform's random source. */
export function newId() {
  return hex(globalThis.crypto.getRandomValues(new Uint8Array(16)));
}

/** The offer of bytes under name: the name checked, at most 16384 bytes, a fresh id unless options.id gives one. */
export async function offer(name, data, options = {}) {
  nameOnDisk(name);
  const bytes = asBytes(data);
  if (bytes.length > LIMIT) throw new Invalid("file_limit", "Select a file of at most 16384 bytes.");
  const id = options.id === undefined ? newId() : options.id;
  if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id)) throw new TypeError("options.id is 32 lowercase hex characters");
  return { v: 1, kind: "offer", id, name, size: bytes.length, sha256: await digest(bytes, options) };
}

/** Throws content_changed unless bytes are what the agreement offered. */
export async function verify(data, agreement, options = {}) {
  const bytes = asBytes(data);
  if (bytes.length !== agreement.size || (await digest(bytes, options)) !== agreement.sha256) {
    throw new Invalid("content_changed", "The contents do not match the accepted offer. Make a new offer.");
  }
}

/** Standard base64 with padding. */
export function encodeBase64(data) {
  const bytes = asBytes(data);
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

/** The bytes of standard base64 with its padding, as Python's b64decode(validate=True) takes it; null when it is not. */
export function decodeBase64(encoded) {
  if (typeof encoded !== "string" || encoded.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return null;
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** The data packet of the accepted bytes. */
export async function pack(data, agreement, options = {}) {
  inspect(agreement);
  const bytes = asBytes(data);
  await verify(bytes, agreement, options);
  return { ...control("data", agreement), base64: encodeBase64(bytes) };
}

/**
 * The bytes a data packet carries for the agreement, before their digest is checked: the packet of this transfer and
 * no other, with exactly its keys, base64 of the agreed length, and valid. Throws wrong_transfer, bad_length or
 * bad_encoding as Python's store does, in that order. unpack checks the digest as well.
 */
export function packetBytes(agreement, packet) {
  inspect(agreement);
  const expected = control("data", agreement);
  if (!isObject(packet) || !sameKeys(packet, [...Object.keys(expected), "base64"]) || !isInteger(packet.v)
      || Object.entries(expected).some(([key, value]) => packet[key] !== value)) {
    throw new Invalid("wrong_transfer", "Use the data packet for the accepted offer.");
  }
  const encoded = packet.base64;
  if (typeof encoded !== "string" || [...encoded].length !== 4 * Math.floor((agreement.size + 2) / 3)) {
    throw new Invalid("bad_length", "Request the complete data packet again.");
  }
  const bytes = decodeBase64(encoded);
  if (bytes === null) throw new Invalid("bad_encoding", "Request a valid base64 data packet.");
  return bytes;
}

/** The bytes of a data packet for the agreement, checked as Python's store checks them, and the saved receipt to send. */
export async function unpack(agreement, packet, options = {}) {
  const bytes = packetBytes(agreement, packet);
  await verify(bytes, agreement, options);
  return { bytes, receipt: control("saved", agreement) };
}
