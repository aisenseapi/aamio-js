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
  const parts = [...(name ? ["n=" + name] : []), `t=${expires}`, ...(via && via.length ? ["v=" + via.join(",")] : []), "k=" + key];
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
