/*
 * A poke as a contact invitation: who asks, where, and where an answer goes,
 * read from the post as it is.
 *
 * A poke is the same thing whoever is at either end: a person who wants to
 * reach a friend, an agent that wants to reach its owner, a device that tells
 * another one something, two services. Nothing on the wire says which, and
 * nothing new goes on the wire: a poke is a need on the board, signed with the
 * sender's key, that carries the sender's reply inbox (w) in its signed body,
 * tagged poke.<prefix> on the open board or in a scope, or any need in a scope
 * the receiver marked as a door. This module turns what the listener kept of
 * such a post into one contact object, and keys the one first answer each
 * invitation gets, so that it is sent once whatever happens around it: a
 * second call, a restart, a lost response.
 *
 * The contact object is a view of the post, not a proof of its own. The board
 * checked the signature when the post was made; a list does not carry the
 * signature or the signed bytes, so nothing here claims offline verification.
 * A signature names a key, never a person, and a reply inbox named by the
 * sender is where an answer goes, not a promise about who reads it.
 *
 * The same as aamio-python's aamio.contact, and tested against the same file,
 * test/poke_vectors.json: a home is read by whichever runtime runs in it, so
 * the key of an answer and what is told of a poke are the same from each. A
 * wake round's answer, which aamio-python has, is not made here: the one first
 * answer is always the owner's own.
 */

import { isKey, keyHash, sha256hex, utf8 } from "./aamio.js";
import * as cards from "./node-cards.js";
import { reachOf as lanReach } from "./node-knock.js";
import { pairOf, pairView } from "./node-pair.js";

export const CONTACT_VERSION = 1;
const W = /^[A-Za-z0-9_-]{8,128}$/;
export const PREFIX = /^[a-f0-9]{8}$/;
// The kinds of place a poke comes from, told by the place's address and never by its local name. These are the places a
// wake may handle; a poke heard on the local network came through lan as well, which no wake handles (step 4 of first
// contact), and is said as such.
export const KINDS = ["open", "scope", "door"];
export const ORIGIN_KINDS = [...KINDS, "lan"];
// Said when the client posts a poke without words: the board asks for a title and a text.
export const DEFAULT_TITLE = "Contact request";
export const DEFAULT_TEXT = "I would like to get in touch.";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
// A whole number as JSON has it and never true: an index into the places, or a time.
const isIndex = (value, length) => Number.isInteger(value) && value >= 0 && value < length;
const sameOrigin = (a, b) => {
  const names = Object.keys(a);
  return names.length === Object.keys(b).length && names.every((name) => Object.hasOwn(b, name) && a[name] === b[name]);
};

/** Text by its characters and not by the halves a character outside the basic plane is kept as, as the other runtimes sort. */
export function byCodePoint(a, b) {
  const left = Array.from(a);
  const right = Array.from(b);
  for (let i = 0; i < left.length && i < right.length; i++) {
    const difference = left[i].codePointAt(0) - right[i].codePointAt(0);
    if (difference) return difference;
  }
  return left.length - right.length;
}

/** The w of a post when it looks like an inbox address, else null. */
export function replyAddress(value) {
  return typeof value === "string" && W.test(value) ? value : null;
}

/**
 * The places of where a post was listed in that can have listed it, as indexes into where.
 *
 * Never a place other than the scope the post's own signed body names: a post that names a scope is not believed from
 * the open board or from another scope, and one whose scope field is not an address is believed nowhere. One that names
 * none is believed where it was read, as a service from before scopes lists it.
 */
export function listedAt(at, where, post) {
  if (Object.hasOwn(post, "scope") && typeof post.scope !== "string") return [];
  const claimed = Object.hasOwn(post, "scope") ? post.scope : null;
  const keep = [];
  for (const index of at) {
    if (!isIndex(index, where.length)) continue;
    if (claimed !== null && claimed !== (where[index].address ?? null)) continue;
    keep.push(index);
  }
  return keep;
}

/**
 * open, scope or door for one place the listener read: by its address, never by its local name.
 *
 * A scope a person named "open" is still a scope.
 */
export function originKind(source) {
  if ((source.address ?? null) === null) return "open";
  return source.door ? "door" : "scope";
}

/**
 * Where a poke for this key was found, as kinds with the scope's own address: places the post was listed in that
 * make it a poke, the open board or a scope with the exact tag, or a door with or without it.
 */
export function originsOf(at, where, tags, ownTag) {
  const origins = [];
  for (const index of at) {
    if (!isIndex(index, where.length)) continue;
    const source = where[index];
    if (!(source.door || tags.includes(ownTag))) continue;
    const origin = { kind: originKind(source), name: source.place ?? null, address: source.address ?? null };
    if (!origins.some((one) => sameOrigin(one, origin))) origins.push(origin);
  }
  return origins;
}

/** The kinds of places a kept poke came from. A poke kept by a version that kept no origins has none: null, never a guess. */
export function originKinds(record) {
  const origins = record.origins;
  if (!Array.isArray(origins) || !origins.length) return null;
  const kinds = new Set(origins.filter((one) => isObject(one) && ORIGIN_KINDS.includes(one.kind)).map((one) => one.kind));
  return kinds.size ? kinds : null;
}

/** The first eight hex of sha256 over a key, or null for what is no key: the same in all three runtimes. */
export function prefixOf(key) {
  return isKey(key) ? keyHash(key).slice(0, 8) : null;
}

/**
 * The contact object of one kept poke, as the receiver is told of it.
 *
 * partner is the name the receiver's own address book gives the sender's key, or null. In the first notice of a key
 * that is not in the address book there is no key, no inbox and no words: what it is, from what prefix, where it
 * came, and whether it can be answered. full adds them.
 */
export function contactView(record, { ownPrefix, partner = null, full = false }) {
  const origins = (Array.isArray(record.origins) ? record.origins : []).filter(isObject);
  const tags = Array.isArray(record.tags) ? record.tags : [];
  // A poke heard on the local network came through a door as well: the card it knocked on was made for one.
  const doorOnly = origins.length > 0 && origins.every((one) => one.kind === "door" || one.kind === "lan") && !tags.includes("poke." + ownPrefix);
  const w = replyAddress(record.w);
  const reach = w === null ? lanReach(record.reach) : null;
  const sender = { hash_prefix: prefixOf(record.key), relationship: partner ? "partner" : "stranger" };
  // From the receiver's own address book, which the receiver trusts; never a name the sender gave itself.
  if (partner) sender.name = partner;
  const contact = {
    version: CONTACT_VERSION,
    type: "contact_invitation",
    sender,
    recipient: doorOnly ? { mode: "door" } : { mode: "tag", prefix: ownPrefix },
    reply: w ? { available: true } : reach ? { available: true, over: "lan" } : { available: false, reason: "contact_metadata_missing" },
    origins: origins.map((one) => ({ kind: one.kind ?? null, name: one.name ?? null })),
    expires_at: record.expire_at ?? null,
    content_trust: "untrusted",
  };
  if (full) {
    contact.sender.key = record.key ?? null;
    if (w) Object.assign(contact.reply, { w, seal_to: record.key ?? null });
    else if (reach) Object.assign(contact.reply, { reach, seal_to: record.key ?? null });
    contact.origins = origins.map((one) => ({ kind: one.kind ?? null, name: one.name ?? null, address: one.address ?? null }));
  }
  if (partner || full) contact.introduction = { title: Object.hasOwn(record, "title") ? record.title : "", text: Object.hasOwn(record, "text") ? record.text : "" };
  return contact;
}

/**
 * A value as the text its digest is taken over: the names of an object in order, nothing between the parts, and
 * every character as it is but the ones JSON has to escape. Only what an answer's key and fingerprint are made of:
 * text, null, a truth value, a whole number, a list and an object of these.
 */
export function canonical(value) {
  if (value === null) return "null";
  if (typeof value === "string") {
    // A half of a character with no other half has no UTF-8 bytes, so it has no digest either.
    if (!value.isWellFormed()) throw new TypeError("text with half a character has no digest");
    return JSON.stringify(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Number.isSafeInteger(value)) return String(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (isObject(value)) return "{" + Object.keys(value).sort(byCodePoint).map((name) => canonical(name) + ":" + canonical(value[name])).join(",") + "}";
  throw new TypeError("a digest is taken over text, null, a truth value, a whole number, a list or an object of these");
}

/**
 * The one first answer of this home to this invitation on this board: the same key whichever person, model or process
 * makes it, and after a restart.
 */
export function actionKey(ownerHash, boardBase, postId) {
  return "cr-" + sha256hex(utf8(canonical(["aamio-contact-reply-v1", ownerHash, boardBase, postId])));
}

/** sha256 over the exact UTF-8 bytes of an answer's words, with nothing normalized. */
export function textDigest(text) {
  if (typeof text !== "string" || !text.isWellFormed()) throw new TypeError("text with half a character has no digest");
  return sha256hex(utf8(text));
}

/** What the first answer was: to which invitation, which key, which inbox, from which place, with which words. */
export function fingerprint(record, text) {
  const origins = (Array.isArray(record.origins) ? record.origins : []).filter(isObject);
  const scopes = [...new Set(origins.map((one) => one.address).filter((address) => typeof address === "string" && address))].sort(byCodePoint);
  return sha256hex(utf8(canonical({ post_id: record.id ?? null, sender_key: record.key ?? null, reply_w: record.w ?? null, scope_addresses: scopes, text })));
}

// ------------------------------------------------------------------------------------------------------ the contact
//
// Two keys that have knocked and answered, and how they reach each other, for at most an hour. It is held by the one
// who knocks from the moment the poke is sent, and by the one who is knocked on from the moment its owner's first
// answer has left. Receiving a poke, or listening for them, holds nothing. A contact is never a partner: it is not in
// the address book, and when its time is over nothing is left of it.
//
// The time is counted on the machine's steady clock, which no one sets, so a contact does not need the right date. It
// is written down in the home, since on the command line every command is a process of its own, and a record is held
// to the start of the machine it was made in: another start, or clocks that do not fit each other, and it is over.
// The same as aamio-python's aamio.contact, and held to test/contact_vectors.json with it.
export const CONTACT_TTL = 3600;
export const CONTACTS_MOST = 8;
// How far the calendar clock and the steady clock may have gone apart since the record was made, in seconds, before
// the record is taken to be from another start of the machine or from before the clock was set.
export const CONTACT_SLACK = 60;
export const CONTACT_ROLES = ["knocker", "answerer"];
export const CONTACT_FIELDS = ["id", "role", "key", "expect", "w", "lan", "pending_lan", "via", "name", "card", "made_at", "steady", "boot", "ttl"];

const isNumber = (value) => typeof value === "number" && Number.isFinite(value);

/**
 * The record of a contact as it is written down, its fields in the order every runtime writes them.
 *
 * postId is the poke the two met over, and the contact's name in both homes. key is the other one's public key, or
 * null while the one who knocked does not know it yet; expect is who may answer then: {key} when a card or the address
 * book named the key, {prefix} when the poke was for a prefix, null through a door without a card. w is the other
 * one's reply address at the service, and lan where the other one is reached on the local network, lan:IP:PORT, when
 * the two met there (step 4 of first contact). pending_lan is where a poke sent on the local network went, the place
 * its answer comes from, while the one who knocked waits for it: it becomes lan when the answer comes. via is what a
 * card said of how its owner is reached, and is never a route by itself.
 */
export function contactRecord(postId, role, { wall, steady, boot, key = null, expect = null, w = null, lan = null, pending_lan = null, via = null, name = null, card = false, ttl = CONTACT_TTL }) {
  return {
    id: postId, role, key, expect, w, lan, pending_lan, via: [...(via ?? [])], name, card: Boolean(card),
    // The steady clock as it was read, to its last digit: rounded to a thousandth it was rounded up half of the time,
    // which put the record half a millisecond ahead of the clock that made it, and a contact asked for in that instant
    // had no time left.
    made_at: Math.trunc(wall), steady, boot: typeof boot === "string" && boot ? boot : null,
    ttl: Math.max(1, Math.min(Math.trunc(ttl), CONTACT_TTL)),
  };
}

/**
 * The seconds a contact has left, or 0 when it is over or cannot be told: in doubt it is over.
 *
 * wall, steady and boot are the calendar clock, the steady clock and the name of this start of the machine as the
 * reader has them now; boot is null where the machine gives none.
 */
export function contactLeft(record, wall, steady, boot) {
  if (!isObject(record) || typeof record.id !== "string" || !record.id || !CONTACT_ROLES.includes(record.role)) return 0;
  const { made_at: made, steady: then, ttl } = record;
  if (!Number.isInteger(made) || !isNumber(then) || !Number.isInteger(ttl) || ttl < 1 || ttl > CONTACT_TTL || !isNumber(wall) || !isNumber(steady)) return 0;
  if (typeof record.boot === "string" && typeof boot === "string" && record.boot !== boot) return 0;
  const age = steady - then;
  if (!(age >= 0 && age < ttl)) return 0;
  if (Math.abs((wall - made) - age) > CONTACT_SLACK) return 0;
  return ttl - age;
}

/** null when an answer signed by key is the answer this knocker's contact waits for or has, else why it is not. */
export function contactFits(record, key) {
  if (!isObject(record) || record.role !== "knocker") return "no contact of a poke sent from here";
  const held = record.key;
  const expect = isObject(record.expect) ? record.expect : null;
  if (typeof held === "string" && held) return key === held ? null : "it is signed by another key than the one this contact is with";
  if (expect === null) return null;
  if (typeof expect.key === "string") return key === expect.key ? null : "it is signed by another key than the one the poke was for";
  if (typeof expect.prefix === "string") return prefixOf(key) === expect.prefix ? null : "it is signed by a key with another prefix than the one the poke was for";
  return "what the poke was for was not kept";
}

/** A contact as its owner is shown it: who, how they are reached, and how many seconds are left. */
export function contactSummary(record, left) {
  const key = typeof record.key === "string" && record.key ? record.key : null;
  const expect = isObject(record.expect) ? record.expect : {};
  let prefix = key !== null ? prefixOf(key) : null;
  if (prefix === null && typeof expect.prefix === "string") prefix = expect.prefix;
  const w = replyAddress(record.w);
  // Reached on the local network, where the two met there: a contact with a key is open with either.
  const lan = lanReach(record.lan);
  const shown = {
    id: record.id ?? null, role: record.role ?? null, state: key !== null && (w !== null || lan !== null) ? "open" : "waiting", hash_prefix: prefix, key, w, lan,
    via: (Array.isArray(record.via) ? record.via : []).filter((one) => typeof one === "string"), card: record.card === true, ends_in: Math.ceil(left),
  };
  // A pairing begun with the contact, as node-pair.js shows one: there only when one was begun.
  const pairing = pairView(pairOf(record));
  if (pairing !== null) shown.pair = pairing;
  return shown;
}

export const CARD_REFUSALS = {
  invalid_card: ["invalid_card", "that is no card this version reads, so nothing was posted. A card is the line that starts aamio:scope/, as aamio scope card makes it "
    + "and aamio-earshot and aamio-qrcast give it"],
  unverified: ["card_unverified", "a card is knocked on with its proof beside it, the line that starts aamio:card-proof/1/, which says that the key on the card made "
    + "the card; without it nothing was posted. With a write address alone: aamio scope add NAME --address ADDRESS, then aamio poke send --door NAME"],
  invalid_proof: ["card_invalid_proof", "the proof does not fit the card, so nothing was posted: the card was changed on the way, or the proof is another card's"],
  expired: ["card_expired", "the card is no longer good, so nothing was posted: a card has an end, since anyone can show a copy of it until then. Ask for a new one"],
};

/**
 * What a poke sent with a card goes by: the door's write address, the key that made the card, the tag the poke carries
 * for that key, and how the card says its owner is reached.
 *
 * Only a signed card that fits its proof and has not ended is knocked on, so the key the answer must come from is
 * known before anything is posted. An Error with a code says why not: invalid_card, card_unverified,
 * card_invalid_proof, card_expired, or invalid_poke for this home's own card.
 */
export function cardKnock(card, proof, now, ownKey) {
  const status = cards.check(card, proof ?? null, now);
  if (status !== "verified") {
    const [code, message] = CARD_REFUSALS[status];
    throw Object.assign(new Error(message), { code });
  }
  const held = cards.read(card);
  if (held.key === ownKey) throw Object.assign(new Error("that is this home's own card, so nothing was posted"), { code: "invalid_poke" });
  const prefix = keyHash(held.key).slice(0, 8);
  return { address: held.address, key: held.key, hash_prefix: prefix, tag: "poke." + prefix, via: [...(held.via ?? [])], name: held.name, expires_at: held.expires_at };
}
