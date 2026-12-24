/*
 * Format 3: a large file in a temporary encrypted object. Upload only after a sealed acceptance from
 * the partner. The data frame includes a one-time secret and belongs inside the sealed message only.
 */
import nacl from "tweetnacl";
import { Invalid, LIMIT as DIRECT_LIMIT, KINDS, digest, nameOnDisk, newId, verifiedBody, verify } from "./core.js";
import { PROVIDERS, download, remove as removeObject, storageBase, upload, validObject } from "./storage-http.js";

export { PROVIDERS, storageBase };
export { entryOf, message } from "./core.js";
export const FORMAT = 3;
export const LIMIT = 16 * 1024 * 1024;

const CONTROL = ["v", "kind", "id", "sha256"];
const OFFER = [...CONTROL, "name", "size", "provider"];
const DATA = [...CONTROL, "object", "key", "blob_sha256"];
const SHA = /^[0-9a-f]{64}$/;
const overhead = nacl.secretbox.nonceLength + nacl.secretbox.overheadLength;
// By packet, the token that deletes what pack uploaded and the store that gave it. Not in the packet, which is sent.
const uploads = new WeakMap();
const matches = (value, re) => typeof value === "string" && re.test(value);
const sameKeys = (frame, fields) => frame && typeof frame === "object" && !Array.isArray(frame)
  && Object.keys(frame).length === fields.length && fields.every((key) => Object.hasOwn(frame, key));
const sameTransfer = (frame, agreement) => frame.v === agreement.v && frame.id === agreement.id && frame.sha256 === agreement.sha256;
const validSize = (size) => Number.isInteger(size) && size > DIRECT_LIMIT && size <= LIMIT;

export function inspect(frame) {
  if (!sameKeys(frame, OFFER) || frame.v !== FORMAT || frame.kind !== "offer" || !matches(frame.id, /^[0-9a-f]{32}$/)
      || !matches(frame.sha256, SHA) || !validSize(frame.size) || !PROVIDERS.includes(frame.provider)) {
    throw new Invalid("invalid_offer", "Request a new storage offer of 16385 to 16777216 bytes.");
  }
  nameOnDisk(frame.name);
  return frame;
}

function validPacket(packet, agreement) {
  return sameKeys(packet, DATA) && packet.kind === "data" && sameTransfer(packet, agreement)
    && validObject(agreement.provider, packet.object) && matches(packet.key, SHA) && matches(packet.blob_sha256, SHA);
}

/** Accept only sealed, authenticated frames of the chosen partner and version. Inspect an offer before showing it. */
export function frameOfEntry(entry, key, kinds, agreement = null) {
  const frame = verifiedBody(entry, key)?.data?.files;
  if (!frame || frame.v !== FORMAT || !KINDS.includes(frame.kind) || !kinds.includes(frame.kind)) return null;
  if (frame.kind === "offer") return agreement ? null : frame;
  if (!agreement || !sameTransfer(frame, agreement)) return null;
  return (frame.kind === "data" ? validPacket(frame, agreement) : sameKeys(frame, CONTROL)) ? frame : null;
}

export function control(kind, agreement) {
  inspect(agreement);
  if (!KINDS.includes(kind) || kind === "data" || kind === "offer") throw new TypeError("Unknown control frame");
  return { v: FORMAT, kind, id: agreement.id, sha256: agreement.sha256 };
}

/** No I/O. The host chooses the provider and asks the owner before sending this offer to a partner. */
export async function offer(name, data, { provider = "aisense" } = {}) {
  nameOnDisk(name);
  if (!(data instanceof Uint8Array) || !validSize(data.length)) {
    throw new Invalid("file_limit", "Select a file of 16385 to 16777216 bytes for external storage.");
  }
  return inspect({ v: FORMAT, kind: "offer", id: newId(), name, size: data.length, sha256: await digest(data), provider });
}

/** Call after local consent, with the verified key from the partner list. A changed key or provider needs a new grant. */
export function approval(partnerKey, options = {}) {
  if (!matches(partnerKey, /^[A-Za-z0-9_-]{43}$/)) throw new TypeError("Use the confirmed partner's full public key.");
  return Object.freeze({ partnerKey, provider: options.provider ?? "aisense", base: storageBase(options) });
}

function allowed(agreement, options) {
  inspect(agreement);
  const grant = options.approval;
  if (!grant || !matches(options.partnerKey, /^[A-Za-z0-9_-]{43}$/) || grant.partnerKey !== options.partnerKey
      || agreement.provider !== (options.provider ?? "aisense") || grant.provider !== agreement.provider
      || grant.base !== storageBase(options)) {
    throw new Invalid("storage_disabled", "The selected storage provider needs local approval.");
  }
}

/** After the partner accepts, recheck the file, then upload nonce || NaCl secretbox. Send the result sealed. */
export async function pack(data, agreement, options = {}) {
  options = { ...options };
  allowed(agreement, options);
  if (!(data instanceof Uint8Array) || data.length !== agreement.size) {
    throw new Invalid("content_changed", "The contents do not match the accepted offer. Make a new offer.");
  }
  const bytes = new Uint8Array(data);
  await verify(bytes, agreement);
  const secret = nacl.randomBytes(nacl.secretbox.keyLength);
  const nonce = nacl.randomBytes(nacl.secretbox.nonceLength);
  const blob = new Uint8Array(bytes.length + overhead);
  blob.set(nonce);
  blob.set(nacl.secretbox(bytes, nonce, secret), nonce.length);
  const hash = await digest(blob);
  const { object, token } = await upload(blob, hash, options);
  const key = Array.from(secret, (n) => n.toString(16).padStart(2, "0")).join("");
  const packet = { v: FORMAT, kind: "data", id: agreement.id, sha256: agreement.sha256, object, key, blob_sha256: hash };
  uploads.set(packet, { object, token, base: storageBase(options) });
  return packet;
}

/**
 * Delete what pack uploaded, when the partner has answered saved or failed. Give the packet pack returned, in the same
 * process and with the same options. Without an answer leave it until it expires: the partner may still be fetching it.
 * True when the store has confirmed it, and false for webdav and folder, where the owner cleans up. The store is asked once
 * for a packet, however often this is called, and again only after an attempt that failed.
 */
export async function remove(packet, options = {}) {
  options = { ...options };
  const made = uploads.get(packet);
  // The token goes to the store that gave it, and to no other.
  if (!made || made.base !== storageBase(options)) throw new Invalid("wrong_transfer", "This was not uploaded to this storage from here.");
  made.removed ??= removeObject(made.object, made.token, options).catch((error) => {
    made.removed = null;
    throw error;
  });
  return made.removed;
}

/** Download only from the locally selected provider. Send saved only after the returned bytes are persisted and checked. */
export async function unpack(agreement, packet, options = {}) {
  options = { ...options };
  allowed(agreement, options);
  if (!validPacket(packet, agreement)) throw new Invalid("wrong_transfer", "Request the matching file reference.");
  const length = agreement.size + overhead;
  const blob = await download(packet, length, options);
  if (blob.length !== length || await digest(blob) !== packet.blob_sha256) {
    throw new Invalid("bad_length", "The encrypted file is incomplete or changed.");
  }
  const secret = Uint8Array.from(packet.key.match(/../g), (pair) => parseInt(pair, 16));
  const nonce = blob.subarray(0, nacl.secretbox.nonceLength);
  const bytes = nacl.secretbox.open(blob.subarray(nonce.length), nonce, secret);
  if (!bytes) throw new Invalid("content_changed", "The encrypted file cannot be authenticated.");
  await verify(bytes, agreement);
  return bytes;
}
