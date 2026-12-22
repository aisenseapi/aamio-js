/**
 * The contact link of a home, and a check of one somebody gave: aamio contact show and aamio contact inspect, and
 * aamio_contact_show and aamio_contact_inspect over MCP.
 *
 * A home with a key has a contact card that lasts as long as the key: its poke link,
 * https://poke.aamio.at/PREFIX#key=KEY, where KEY is the public key and PREFIX the first eight hex characters of the
 * SHA-256 of its 32 bytes. Whoever opens it on poke.aamio.at gets Send a poke, and a client takes the same link in
 * aamio ask. It holds the public key and no inbox address, so it lets nobody read or write the home's messages.
 *
 * Nothing here reads a file, opens a runtime or asks the network: the command line and the server read what they
 * need and hand it over. The rules are those of tools/contact-vectors.py in the service's repository, and
 * testdata/contact_vectors.json is what it wrote, which aamio-python, aamio-php and the compiled command line are
 * tested against too, so a link or a key gets the same answer from each.
 */

import { DEFAULT_BASE, DEFAULT_BOARD, canonicalKey, hashPrefix, hex, unb64url } from "./aamio.js";
import { linkOf } from "./node-ask.js";

/** The most bytes contact inspect takes. A link is 78 and a key 43, so anything longer is neither. */
export const CONTACT_LIMIT = 4096;
export const SHOW_NOTE = "Anyone with this link can ask you to get in touch. It holds your public key and no inbox address, and lets nobody read or write your messages.";
export const INSPECT_NOTE = "Well formed. That says nothing about who holds the key: compare the whole key with its owner.";

// Exactly the link aamio ask takes, and exactly a key, with nothing before or after either.
const LINK = /^https:\/\/poke\.aamio\.at\/([0-9a-f]{8})#key=([A-Za-z0-9_-]{43})$/;
const KEY = /^[A-Za-z0-9_-]{43}$/;

// The encodings of the points of small order with the sign bit left out: the table strictVerify in aamio.js checks
// against, and the contract's, byte for byte. With the sign bit set or not they are the 14 ways to write a key that
// nobody holds and anybody can sign for.
export const SMALL_ORDER = Object.freeze([
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
]);

// Fatal, so that bytes that are not UTF-8 are refused rather than mended. And with a byte order mark kept as the
// character it is, so that inspectContact takes them away where the contract says, as every other client does.
const UTF8 = { fatal: true, ignoreBOM: true };

/** What contact show or contact inspect will not answer, with the code it is said by. */
export class ContactRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const refused = (code, message) => new ContactRefusal(code, message);

/**
 * Nothing, when the service and the board are the public ones, https://aamio.at and https://board.aamio.at, and
 * otherwise public_service_only. The link opens Send a poke on poke.aamio.at, which posts on the public board, and a
 * home that reads another board never hears it. A slash at the end changes nothing; any other difference is another
 * service.
 */
export function checkPublicService(service, board) {
  const plain = (url) => String(url).replace(/\/+$/, "");
  if (plain(service) !== DEFAULT_BASE || plain(board) !== DEFAULT_BOARD) {
    throw refused("public_service_only", "A contact link is for the public service: whoever opens it posts a poke on https://board.aamio.at, and this runtime uses another "
      + "service or board, so it would never hear that poke. It is the public service when --host, AAMIO_HOST and AAMIO_BOARD name it or are left out.");
  }
}

/** What contact show answers for a home whose public key this is. */
export function contactCard(key) {
  return { kind: "poke_link", link: linkOf(key), key, hash_prefix: hashPrefix(key), note: SHOW_NOTE };
}

/** Whether 32 bytes are one of the 14 encodings of a point of small order: the sign bit is masked, and the rest compared. */
function nobodyHolds(raw) {
  const masked = Uint8Array.from(raw);
  masked[31] &= 0x7f;
  return SMALL_ORDER.includes(hex(masked));
}

/**
 * What contact inspect answers for these bytes, or the refusal, in the contract's order: the length, then UTF-8, then
 * the byte order marks at the start and one line end at the end taken off and nothing left, then exactly a link or
 * exactly a key; of the key its spelling, then whether anybody can hold it; and of a link, last, its prefix. A refusal
 * repeats nothing of what it was given.
 */
export function inspectContact(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError("a contact is inspected as the bytes it came as");
  if (bytes.length > CONTACT_LIMIT) {
    throw refused("contact_too_long", `The contact is longer than ${CONTACT_LIMIT} bytes. A poke link is 78 characters and a public key 43, so it is neither.`);
  }
  let text;
  try {
    text = new TextDecoder("utf-8", UTF8).decode(bytes);
  } catch {
    throw refused("contact_unknown", "The contact is not UTF-8 text, so it is neither a poke link nor a public key.");
  }
  // The byte order marks at the start, which nobody sees: Windows PowerShell 5.1 sends one before what it pipes when its
  // window is set to UTF-8 and one more when $OutputEncoding is, and a file saved as UTF-8 with a mark begins with one.
  text = text.replace(/^\ufeff+/, "");
  // One line end, as printf, echo, a file or a pipe from PowerShell leaves it, and no more than one.
  if (text.endsWith("\r\n")) text = text.slice(0, -2);
  else if (text.endsWith("\n")) text = text.slice(0, -1);
  if (text === "") {
    throw refused("contact_empty", "The contact is empty. Give a poke link, https://poke.aamio.at/PREFIX#key=KEY, or a public key of 43 characters.");
  }
  const link = LINK.exec(text);
  const key = link ? link[2] : KEY.test(text) ? text : null;
  if (key === null) {
    throw refused("contact_unknown", "The contact is neither exactly a poke link, https://poke.aamio.at/PREFIX#key=KEY, nor exactly a public key of 43 characters "
      + "of base64url. Nothing may come before it or after it but one line end.");
  }
  // The key is said before the prefix: a link with a wrong key is wrong for that, whatever its prefix is.
  if (!canonicalKey(key)) {
    throw refused("contact_key_invalid", "The key is 43 characters of base64url that are not the one way to write 32 bytes: its last character carries bits past them, "
      + "so it is no key aamio writes.");
  }
  if (nobodyHolds(unb64url(key))) {
    throw refused("contact_key_nobody_holds", "The key is a point of small order: nobody holds its private key and anybody can sign as it, so it says "
      + "nothing of who is at the other end.");
  }
  if (link && link[1] !== hashPrefix(key)) {
    throw refused("contact_prefix_mismatch", "The prefix of the link is not the first 8 hex characters of the SHA-256 of its key, so the link was made wrong "
      + "or changed on its way.");
  }
  return { kind: link ? "poke_link" : "key", link: linkOf(key), key, hash_prefix: hashPrefix(key), note: INSPECT_NOTE };
}
