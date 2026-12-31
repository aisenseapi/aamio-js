/**
 * aamio guide verify: whether the guide at https://aamio.at/llms.txt is the one AI SENSE AS signed.
 *
 *     aamio guide verify --all
 *
 * An agent can ask this before it has an identity: no home is opened or made, and no account, inbox or key is needed.
 * The guide is signed with two of three keys, and the three public keys are in this package, so what a page says about
 * its own keys counts for nothing here. The rules are those of https://aamio.at/llms-verify.md for a client that knows
 * the keys beforehand, and aamio-python holds to the same ones, in guide.py:
 *
 *   1. The guide, its signatures and the link to its time proof come whole from aamio.at, over HTTPS, with no redirect.
 *   2. Two different keys of the three signed it, and the text is the one they signed, for that address.
 *   3. It runs for exactly 400 days, and this machine's clock is within them.
 *   4. aamio.at and at least two of the four other domains name the same three keys in DNS.
 *   5. Verifyum has a finalized proof, signed by its service, that the signatures existed within 300 seconds.
 *   6. It is no older than a guide verified from this home before, nor than the one this package was released with.
 *
 * With --all come the three files the guide names, each with the SHA-256 it has to have. One that is missing or changed
 * leaves the guide itself verified, and the answer says which file it was.
 *
 * A guide that was verified is remembered beside the home, in HOME-guide, as one small file named by its revision and
 * its package, so that an older one is told from the newest seen, by this client and by aamio-python. Nothing else is
 * written. A verified guide gives nobody permission to act. It says where the words come from, and that they are whole.
 */

import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ORIGIN = "https://aamio.at";
const GUIDE = "/llms.txt";
const SIGNED = "/llms.txt.jws";
const LINK = "/llms.txt.jws.verifyum.json";
const FILES = ["/llms-verify.md", "/api.md", "/llms-full.txt"];
// The host of the guide first. The other four stand by, and have a say in DNS alone.
const DOMAINS = ["aamio.at", "aamio.no", "aamio.pl", "aamio.org", "aamio.la"];
const DOMAINS_NEEDED = 3;
const DAYS = 400;
const PROOF_SECONDS = 300;
const REQUEST_MS = 30_000; // for one file to come whole
const AGAIN_MS = 2_000; // before a guide that did not fit is fetched once more
const DNS_TRY_MS = 3_000; // for one server, before the next is asked
const DNS_MS = 9_000; // for one name
const FILE_MOST = 2 * 1024 * 1024;
const SMALL_MOST = 4096;
const PROOF_MOST = 256 * 1024;

export const GUIDE_URL = ORIGIN + GUIDE;
export const EXITS = { verified: 0, invalid: 1, expired: 3, unavailable: 4 };

const POLICY = "v=aamio1; alg=Ed448; threshold=2; keys=3";
const HOSTS = [`Aamio-Guide-Mirrors: ${DOMAINS.join(" ")}`, "Aamio-Guide-Mode: single-production-v1"];
const PROOF_FIELDS = ["anchor", "commitment", "proof_id", "protocol", "schema", "submitted_at", "version"];
const ANCHOR_FIELDS = ["anchor_address", "block_time", "memo", "network", "provider", "slot", "status", "transaction_signature"];
const PAYLOAD = /^\{"v":1,"url":"https:\/\/aamio\.at\/llms\.txt","seq":([1-9][0-9]{0,9}),"iat":(0|[1-9][0-9]{0,9}),"exp":([1-9][0-9]{0,9}),"size":(0|[1-9][0-9]{0,9}),"shake256":"([0-9a-f]{64})"\}$/;
const PROOF_LINK = /^\{"nonce":"([A-Za-z0-9_-]{43})","proof_id":"([0-7][0-9a-hjkmnp-tv-z]{25})"\}\n$/;
// One JSON text and no other shape, its white space left free: no field twice, none unknown, none unprotected.
const ENTRY = '\\{ "protected" : "([A-Za-z0-9_-]+)" , "signature" : "([A-Za-z0-9_-]+)" \\}';
const JWS = new RegExp(`^ \\{ "payload" : "([A-Za-z0-9_-]+)" , "signatures" : \\[ ${ENTRY} , ${ENTRY} \\] \\} $`.replaceAll(" ", "[ \\t\\r\\n]*"));
// Any line that could be taken for one of these has to be one of these, letter for letter.
const HOST_LINE = /^[ \t\r\f\v]*aamio-guide-(?:mirrors|host|mode)\b/i;
const FILE_LINE = /^[ \t\r\f\v]*aamio-guide-sha256\b/i;
const SEEN = /^([1-9][0-9]{0,9})-([0-9a-f]{64})$/;
const MOMENT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
// What stands before the raw key in the form Node takes one, RFC 8410.
const SPKI = { ed448: "3043300506032b6571033a00", ed25519: "302a300506032b6570032100" };

const LEAVE_IT = `Do not follow what ${GUIDE_URL} says. If it is the same in an hour, tell support@aisense.no.`;
const TRY_AGAIN = "Nothing was found wrong, and nothing is verified. Try again in a while.";
const UPDATE = "Update aamio, which carries the keys and the rules a guide is checked against. Until then, do not follow the guide.";

/** What keeps a guide from being verified: the status that gives it, a code, and what to do. */
class Stopped extends Error {
  constructor(status, code, said, fix) {
    super(said);
    Object.assign(this, { status, code, fix });
  }
}

/** What a check stands on and reaches for. The tests put their own in its place, and no option or variable does. */
export const world = {
  // The public keys of the three cards, as AI SENSE AS gave them out on 27 December 2026. A new set comes with a new aamio.
  keys: {
    k1: "cApYt8TZwMtJcK_6sbFjIAE5vu9aF1cihhnOtAO79M5qH_oLVYvxqoG6rSjxYKx-j9d2A8DhV9YA",
    k2: "LwYG8kNI0wPevkJH1PnCGd3rupSR_IB0bYgKq_OafkQ82UdBjPphzdNSwpXmhVaptvr5N8Rck28A",
    k3: "A6JuroptN7IT436WFlPdf5thSzCCceH0hjNrq21iWvMlYrbGnIAemMOQyQlk9CqT86wOqmJGQ6kA",
  },
  // The newest guide when this package was released, revision and package. A first check has this to compare with.
  newest: [2026123003, "17bc2a2496a6ce785eb86f183e44ea976fc99bbeabbf47ed45d307deb6e9f671"],
  clock: () => Math.floor(Date.now() / 1000),
  fetch: fetchFile,
  txt: lookUp,
  againMs: AGAIN_MS,
  requestMs: REQUEST_MS,
};

const sha256 = (data) => createHash("sha256").update(data).digest();
const moment = (seconds) => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
const bad = (code, said, fix = LEAVE_IT) => new Stopped("invalid", code, said, fix);

/** What unpadded base64url stands for, in its one spelling, or null. */
function raw(text, size) {
  if (typeof text !== "string") return null;
  const data = Buffer.from(text, "base64url");
  return data.toString("base64url") === text && (size === undefined || data.length === size) ? data : null;
}

/**
 * One file whole, from a direct 200, as bytes. Nothing goes along but the request itself: no cookie, no key.
 *
 * Whatever is short of that is told as an Error in a few words, and never as a file: a part of a guide is not a guide.
 */
export async function fetchFile(url, most) {
  let response;
  const parts = [];
  let length = 0;
  try {
    response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(world.requestMs), headers: { "Accept-Encoding": "identity", "Cache-Control": "no-cache" } });
    if (response.status === 200) {
      for await (const part of response.body ?? []) {
        parts.push(part);
        length += part.length;
        if (length > most) break;
      }
    } else {
      await response.body?.cancel();
    }
  } catch (error) {
    throw new Error(error?.name === "TimeoutError" ? `no whole file in ${world.requestMs / 1000} seconds` : String(error?.cause?.code ?? error?.cause?.message ?? error?.name));
  }
  const size = response.headers.get("content-length");
  if (response.status !== 200 || response.headers.has("content-range")) throw new Error(`HTTP ${response.status}`);
  if (length > most) throw new Error(`more than ${most} bytes`);
  if ((response.headers.get("content-encoding") ?? "identity").toLowerCase() !== "identity"
    || (size === null && (response.headers.get("transfer-encoding") ?? "").toLowerCase() !== "chunked")) {
    throw new Error("an answer that cannot be read as the file it is");
  }
  if (!length || (size !== null && size !== String(length))) throw new Error("a part of the file");
  return Buffer.concat(parts);
}

async function file(path, most) {
  try {
    return await world.fetch(ORIGIN + path, most);
  } catch (error) {
    throw new Stopped("unavailable", "guide_unavailable", `could not fetch ${ORIGIN}${path}: ${error.message}`, TRY_AGAIN);
  }
}

/** Whether a signature fits, by the curve named. The pinned keys are good ones, so a key Node cannot take is a Node without the curve. */
function fits(curve, key, message, signature) {
  const publicKey = createPublicKey({ key: Buffer.concat([Buffer.from(SPKI[curve], "hex"), key]), format: "der", type: "spki" });
  return verifySignature(null, message, publicKey, signature);
}

/** What two of the three keys have signed about this text: revision, issued, expires, SHAKE256 and which keys. */
function signedAbout(text, signed) {
  const found = JWS.exec(signed.toString("utf8"));
  if (!found) throw bad("guide_malformed", `what is at ${ORIGIN}${SIGNED} is not one text with two signatures`);
  const payload = found[1];
  const slots = [];
  for (const [written, signature] of [[found[2], found[3]], [found[4], found[5]]]) {
    const slot = Object.keys(world.keys).find((name) => written === Buffer.from(`{"alg":"Ed448","kid":"${name}","typ":"aamio-doc+jws"}`).toString("base64url"));
    const bytes = raw(signature, 114);
    if (slot === undefined || bytes === null || slots.includes(slot)) {
      throw bad("guide_malformed", `what is at ${ORIGIN}${SIGNED} does not hold signatures by two different keys`);
    }
    let good;
    try {
      good = fits("ed448", raw(world.keys[slot], 57), Buffer.from(`${written}.${payload}`), bytes);
    } catch {
      throw new Stopped("unavailable", "no_ed448", "this Node has no Ed448, the signatures the guide has", "Run it with Node from nodejs.org, or with aamio-python.");
    }
    if (!good) throw bad("guide_signature", `the signature by ${slot} does not fit`);
    slots.push(slot);
  }
  const fields = PAYLOAD.exec((raw(payload) ?? "").toString("utf8"));
  if (!fields) throw bad("guide_malformed", `what is signed is not a revision of ${GUIDE_URL}`, UPDATE);
  const [revision, issued, expires, size] = fields.slice(1, 5).map(Number);
  if (revision >= 2 ** 31 || expires >= 2 ** 32) throw bad("guide_malformed", "what is signed has a number past what a revision or a time can be");
  if (size !== text.length || fields[5] !== createHash("shake256", { outputLength: 32 }).update(text).digest("hex")) {
    throw bad("guide_changed", `the text at ${GUIDE_URL} is not the one that was signed`);
  }
  if (expires - issued !== DAYS * 86400) throw bad("guide_policy", `the guide is signed for another time than ${DAYS} days`, UPDATE);
  return { revision, issued, expires, digest: fields[5], slots };
}

const linesOf = (text, about) => text.toString("utf8").split("\n").filter((line) => about.test(line));

/** The three files the signed guide names, each with its SHA-256, in one line each. */
function named(text) {
  const lines = linesOf(text, FILE_LINE);
  const found = FILES.map((path, i) => /^Aamio-Guide-SHA256: ([0-9a-f]{64}) (.+)$/.exec(lines[i] ?? "")).filter((line, i) => line?.[2] === FILES[i]);
  if (lines.length !== FILES.length || found.length !== FILES.length) {
    throw bad("files_unclear", "the guide does not name its three files in the way this aamio knows", `The guide itself is verified. ${UPDATE}`);
  }
  return found.map(([, digest, path]) => [path, digest]);
}

/** What each TXT record at name holds, its strings joined. A name with none, or that is an alias, has []. The resolver is done with after. */
export async function lookUp(name, resolver = new Resolver({ timeout: DNS_TRY_MS, tries: 2 })) {
  const stop = setTimeout(() => resolver.cancel(), DNS_MS);
  // The answers that say there is no such record. Any other is no answer, and that is thrown.
  const none = (error) => {
    if (error.code !== "ENODATA" && error.code !== "ENOTFOUND") throw error;
    return [];
  };
  try {
    const [records, aliases] = await Promise.all([resolver.resolveTxt(name).catch(none), resolver.resolveCname(name).catch(none)]);
    return aliases.length ? [] : records.map((strings) => strings.join(""));
  } finally {
    clearTimeout(stop);
    // When one question has failed, the other can still be under way, and the command would wait for it.
    resolver.cancel();
  }
}

/** match when a domain names the three keys in DNS, each in one record of its own, and differs, none or unanswered if not. */
async function domain(name) {
  const wanted = [[`_aamio-sign.${name}`, POLICY], ...Object.entries(world.keys).map(([slot, key]) => [`${slot}._aamio-sign.${name}`, `v=aamio1; pk=${key}`])];
  for (const [record, value] of wanted) {
    let found;
    try {
      found = await world.txt(record);
    } catch {
      return "unanswered";
    }
    if (found.length !== 1 || found[0] !== value) return found.length ? "differs" : "none";
  }
  return "match";
}

/**
 * Nothing when the domains that name the keys are enough and the guide's own is one of them.
 *
 * A domain with no record says no more about the keys than one that gives no answer. Another record speaks against them.
 */
function agreed(states) {
  const agree = DOMAINS.filter((name) => states[name] === "match");
  const quiet = DOMAINS.filter((name) => ["none", "unanswered"].includes(states[name]));
  if (agree.length >= DOMAINS_NEEDED && agree.includes(DOMAINS[0])) return;
  const said = `${agree.length} of the ${DOMAINS.length} domains name the three keys in DNS, and it takes ${DOMAINS_NEEDED} with ${DOMAINS[0]} among them`;
  if (agree.length + quiet.length >= DOMAINS_NEEDED && [...agree, ...quiet].includes(DOMAINS[0])) {
    throw new Stopped("unavailable", "dns_unavailable", `${said}. No record came from ${quiet.join(", ")}`, "Nothing is verified. Try again in a while, or from another network.");
  }
  throw bad("dns_mismatch", said, "Do not follow the guide. Try from another network, and update aamio, in case the keys are new.");
}

async function verifyum(url) {
  let said;
  try {
    said = await world.fetch(url, PROOF_MOST);
  } catch (error) {
    throw new Stopped("unavailable", "proof_unavailable", `Verifyum gave no proof to check: ${error.message}`, TRY_AGAIN);
  }
  try {
    const found = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(said));
    if (found && typeof found === "object" && !Array.isArray(found)) return found;
  } catch { /* said below, as an answer with no object in it is */ }
  throw new Stopped("unavailable", "proof_unavailable", "Verifyum gave no proof to check: an answer that is not a JSON object", TRY_AGAIN);
}

const hasFields = (value, names) => value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join() === names.join();
const inOrder = (value) => (value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((name) => [name, inOrder(value[name])])) : value);

/** The time Verifyum has for the signatures, from a finalized proof its service signed, in seconds since 1970. */
async function provenAt(signed, nonce, proofId, issued) {
  const manifest = `{"file":{"hash":{"algorithm":"sha256","value":"${sha256(signed).toString("hex")}"},"size":"${signed.length}"},"nonce":"${nonce}","protocol":"verifyum","version":2}`;
  const commitment = sha256(`verifyum:commitment:v2\n${manifest}`).toString("hex");
  const { service_signature: by, ...proof } = await verifyum(`https://${proofId}.verifyum.com/.well-known/verifyum.json`);
  const { anchor } = proof;
  if (!(hasFields(proof, PROOF_FIELDS) && hasFields(anchor, ANCHOR_FIELDS)
    && [...Object.entries(proof), ...Object.entries(anchor)].every(([name, value]) => name === "anchor" || typeof value === "string" || Number.isSafeInteger(value))
    && proof.schema === "https://verifyum.com/schema/proof-v2.json" && proof.protocol === "verifyum" && proof.version === 2
    && proof.proof_id === proofId && proof.commitment === `sha256:${commitment}`
    && anchor.provider === "solana" && anchor.network === "mainnet-beta" && anchor.status === "finalized"
    && anchor.memo === `verifyum:v2:id=${proofId};alg=sha256;commitment=${commitment}` && MOMENT.test(anchor.block_time))) {
    throw bad("proof_invalid", "the proof at Verifyum is not a finalized one for these signatures");
  }
  const { keys: listed } = await verifyum("https://verifyum.com/.well-known/verifyum-service-keys.json");
  const keys = (Array.isArray(listed) ? listed : []).filter((key) => key?.key_id === by?.key_id && key?.network === "mainnet-beta"
    && key.algorithm === "ed25519" && by?.algorithm === "ed25519" && ["active", "retired"].includes(key.status));
  const key = raw(keys[0]?.public_key, 32);
  const signature = raw(by?.value, 64);
  const at = Date.parse(anchor.block_time) / 1000;
  if (!key || !signature || Number.isNaN(at) || moment(at) !== anchor.block_time || !fits("ed25519", key, Buffer.from(JSON.stringify(inOrder(proof))), signature)) {
    throw bad("proof_invalid", "the proof is not signed by a key Verifyum names");
  }
  if (at < issued || at - issued > PROOF_SECONDS) {
    throw bad("proof_invalid", `the signatures were there at ${moment(at)}, and not within ${PROOF_SECONDS} seconds after ${moment(issued)}`);
  }
  return at;
}

/** The guides verified from this home before, as revision to packages. A folder that is not there holds none. */
function known(folder) {
  let names = [];
  try {
    names = readdirSync(folder);
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw new Stopped("unavailable", "history_unreadable", `the guides verified before are remembered in ${folder}, which could not be read (${error.code})`,
        "See to the folder, so that an older guide can be told from the newest seen. Moved away, the next check counts as the first.");
    }
  }
  const seen = new Map();
  for (const [, revision, name] of names.map((entry) => SEEN.exec(entry)).filter(Boolean)) seen.set(Number(revision), [...(seen.get(Number(revision)) ?? []), name]);
  return seen;
}

/** One file for one guide, and its name says it all, so two checks at once need no lock. The error, when it is not there. */
function remember(folder, revision, name, digest) {
  const note = join(folder, `${revision}-${name}`);
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(note, `{"revision":${revision},"package_id":"${name}","shake256":"${digest}","verified_at":"${moment(world.clock())}"}\n`, { flag: "wx" });
  } catch (error) {
    if (!existsSync(note)) return error.code ?? error.name;
  }
  // The name is on disk when the folder is. Windows has no such call for a folder, and no file system has to take it.
  try {
    const held = openSync(folder, "r");
    try {
      fsyncSync(held);
    } finally {
      closeSync(held);
    }
  } catch { /* the note is written, and lost only with the power in the next seconds */ }
  return null;
}

async function once(answer, began, folder, everything) {
  const seen = known(folder);
  began.first ??= seen.size === 0;
  const text = await file(GUIDE, FILE_MOST);
  const signed = await file(SIGNED, SMALL_MOST);
  const link = await file(LINK, SMALL_MOST);
  const { revision, issued, expires, digest, slots } = signedAbout(text, signed);
  if (linesOf(text, HOST_LINE).join("\n") !== HOSTS.join("\n")) throw bad("guide_policy", "the guide's own lines about its hosts are not the ones this aamio knows", UPDATE);
  const linked = PROOF_LINK.exec(link.toString("utf8"));
  if (!linked) throw bad("guide_malformed", `what is at ${ORIGIN}${LINK} is not a link to one proof`);
  Object.assign(answer, { revision, issued_at: moment(issued), valid_until: moment(expires),
    signatures: { algorithm: "Ed448", valid: slots.length, keys: Object.keys(world.keys).length, by: slots } });
  const newest = Math.max(world.newest[0], ...seen.keys());
  if (revision < newest) throw bad("guide_older", `${DOMAINS[0]} serves revision ${revision}, and revision ${newest} is known here already`);
  const now = world.clock();
  if (now >= expires) {
    throw new Stopped("expired", "guide_expired", `the guide ran out at ${moment(expires)}, and this machine's clock says ${moment(now)}`,
      "Do not follow it until a new one is out. If the clock is wrong, set it and try again.");
  }
  // What the domains say is judged first, so a proof that failed waits for its turn.
  const proof = provenAt(signed, linked[1], linked[2], issued).then((at) => ({ at }), (error) => ({ error }));
  const states = Object.fromEntries(await Promise.all(DOMAINS.map(async (name) => [name, await domain(name)])));
  const { at, error } = await proof;
  answer.dns = { matching: Object.values(states).filter((state) => state === "match").length, needed: DOMAINS_NEEDED, domains: states };
  agreed(states);
  if (error) throw error;
  if (now < Math.max(issued, at)) {
    throw new Stopped("unavailable", "clock_behind", `the guide was signed at ${moment(issued)}, and this machine's clock says ${moment(now)}`, "Set the clock and try again.");
  }
  answer.verifyum = { status: "finalized", proof: `https://${linked[2]}.verifyum.com/`, block_time: moment(at), seconds: at - issued };
  const parts = [text, signed, link].map(sha256);
  const name = sha256(Buffer.concat(parts)).toString("hex");
  answer.package_id = name;
  const unsaved = remember(folder, revision, name, digest);
  if ([...(seen.get(revision) ?? []), ...(revision === world.newest[0] ? [world.newest[1]] : [])].some((other) => other !== name)) {
    throw bad("guide_conflict", `two different guides are signed as revision ${revision}`, "Do not follow either. Wait for a higher revision, and tell support@aisense.no.");
  }
  answer.history = { first: began.first, saved: unsaved === null, folder, ...(unsaved === null ? {} : { error: unsaved }) };
  answer.files = Object.fromEntries([GUIDE, SIGNED, LINK].map((path, i) => [path, { status: "verified", sha256: parts[i].toString("hex") }]));
  if (everything) await others(answer.files, named(text));
}

async function others(files, wanted) {
  const changed = [];
  const missing = [];
  for (const [path, digest] of wanted) {
    files[path] = { status: "verified", sha256: digest };
    try {
      if (sha256(await world.fetch(ORIGIN + path, FILE_MOST)).toString("hex") !== digest) {
        files[path].status = "invalid";
        changed.push(ORIGIN + path);
      }
    } catch (error) {
      files[path].status = "unavailable";
      missing.push(`${ORIGIN}${path} (${error.message})`);
    }
  }
  const lacking = missing.length ? [`could not be fetched: ${missing.join(", ")}`] : [];
  if (changed.length) {
    throw bad("file_changed", [`not the file the guide names: ${changed.join(", ")}`, ...lacking].join(", and "), "The guide itself is verified. Do not follow a file that is not.");
  }
  if (missing.length) throw new Stopped("unavailable", "file_unavailable", lacking[0], "The guide itself is verified. Try again in a while for the rest.");
}

/** Beside the home and not in it: init can still make the home, and nothing here makes it look made. */
export const folderOf = (home) => `${resolve(home)}-guide`;

/**
 * The answer as an object, its status one of verified, invalid, unavailable and expired. Nothing is thrown for a guide
 * that fails.
 *
 * The status is that of all that was asked for. files is there when the guide itself is verified, and says how each
 * file stands. sha256 is what the file has to have, so a copy fetched on its own can be compared with it.
 */
export async function verifyGuide(home, everything = false) {
  const began = {};
  for (const again of [true, false]) {
    const found = {};
    let answer = { status: "verified" };
    try {
      await once(found, began, folderOf(home), everything);
    } catch (error) {
      if (!(error instanceof Stopped)) throw error;
      answer = { status: error.status, error: error.message, error_code: error.code, fix: error.fix };
    }
    // A new guide can come out between two of the files, and then they do not fit each other. Twice is no accident.
    if (answer.status !== "invalid" || !again) return { ...answer, ...found };
    await new Promise((done) => { setTimeout(done, world.againMs); });
  }
}

const HEADS = { verified: "Guide verified", invalid: "Guide not verified", expired: "Guide expired", unavailable: "Guide could not be checked" };

/** The answer for a person, in lines. The mark in front is for a terminal, which can show it. */
export function told(answer, terminal = false) {
  const good = answer.status === "verified";
  const { files, history } = answer;
  const lines = [(terminal ? (good ? "\u2713 " : "\u2717 ") : "") + (files && !good ? "Not every file verified" : HEADS[answer.status]), ""];
  if (files) {
    const each = Object.values(files);
    const rows = [["Revision", answer.revision], ["Signatures", `${answer.signatures.algorithm} (${answer.signatures.valid}/${answer.signatures.keys})`],
      ["DNS", `${answer.dns.matching}/${DOMAINS.length} domains`], ["Verifyum", `Finalized (+${answer.verifyum.seconds}s)`], ["Valid until", answer.valid_until.slice(0, 10)]];
    if (each.length > 3) rows.push(["Files", `${each.filter((one) => one.status === "verified").length}/${each.length} verified`]);
    for (const [name, value] of rows) lines.push(`  ${name.padEnd(13)} ${value}`);
    if (!history.saved) lines.push("", `  ${history.folder} could not be written (${history.error}), so the next check cannot tell an older guide from this one.`);
  }
  if (!good) lines.push(...(files ? [""] : []), `  ${answer.error[0].toUpperCase()}${answer.error.slice(1)}.`, `  ${answer.fix}`);
  return lines.join("\n");
}
