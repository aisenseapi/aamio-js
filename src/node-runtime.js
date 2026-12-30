import { AsyncLocalStorage } from "node:async_hooks";
import { open, readFile, stat as fsStat, unlink } from "node:fs/promises";
import { constants, readFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { Aamio, AamioError, BOARD_POST_MARGIN, BOARD_TTL, DEFAULT_BASE, DEFAULT_BOARD, GateStop, refusedOnce, withinBudget, VERIFYUM_MCP, checkMessage, gatePlan, isEnvelope, isKey, keyHash, newScopeKey, scopeAddress, sha256hex, threadSigningInput } from "./aamio.js";
import { CarryRefused } from "./carry.js";
import { DEFAULT_POLICY, appendRecord, archiveName, archiveNames, archiveStatus, archivedRecords, isSafeLabel, pruneArchive, readPolicy } from "./node-archive.js";
import * as cards from "./node-cards.js";
import { ownerHome, readKeys } from "./node-identity.js";
import { Service as TransportService, bind as transportBind, timing as transportTiming } from "./node-transports.js";
import { takeHome } from "./node-lock.js";
import { DEFAULT_TEXT, DEFAULT_TITLE, PREFIX as CONTACT_PREFIX, actionKey as contactActionKey, fingerprint as contactFingerprint, replyAddress as contactReplyAddress, textDigest as contactTextDigest } from "./node-contact.js";
import { CONTACT_TTL, CONTACTS_MOST, cardKnock, contactFits, contactLeft, contactRecord, contactSummary } from "./node-contact.js";
import { CODE as PAIR_CODE, NUMBER_BYTES as PAIR_NUMBER_BYTES, PAIR_NOTED, PAIR_OVER, PAIR_TEXT, PAIR_TOLD, PAIR_TOLD_WAITING, isPairId, pairChosen, pairConfirm, pairDigest, pairJoin, pairMessage, pairNext, pairOf, pairOffer, pairRead, pairRefuse, pairReveal, pairSaid, pairStart, pairTake, pairTold } from "./node-pair.js";
import { Lines, Pokes, Stop, clockSaid, pokeAge, pokeTag } from "./node-pokes.js";
import * as lanKnock from "./node-knock.js";
import { loaded as loadedAddons } from "./node-addons.js";
import { MAX_AT_ONCE as ADDON_AT_ONCE, MAX_PER_WINDOW as ADDON_PER_WINDOW, limitsOf as addonLimits, run as runAddon } from "./node-addon-process.js";
import { replaceFile } from "./node-replace.js";
import { SCOPE_NOT_SAVED, checkAccess, checkScopeName, longerForm, removedShares, scopeAddPlan, scopeCalled, scopeRemovePlan, scopeView, sharedScopeName, takenFrom, usableScopes, withoutScopeKey } from "./node-scopes.js";
import { TRACE_KEEP, TRACE_KEYS, TRACE_READ_FIELDS, TRACE_RECEIVED_FIELDS, TRACE_SENT_FIELDS, isMessageHash, normalizeTraces, traceRow, traceView } from "./node-trace.js";

/*
 * The local runtime for Node: a home held for as long as it runs, an inbox the
 * partners can write to, presence that says where it is, sends written to an
 * outbox before they go, and reads checked here before anything is handed on.
 *
 * A home is shared with aamio-python and aamio-php, so the files are theirs:
 * partners.json, scopes.json, state.json, outbox.json and trace.json in the
 * same shape, written the same way, and archive/ with what was read, sent
 * and posted, under the policy in config.json. A home one of them made opens
 * here, and one this makes opens there. effects.json is theirs too: what an
 * application wrote down as done through one of them, and the mark a first
 * answer to a poke leaves when its entry is forgotten. It is read here, and
 * written when such a mark is made, with what an application keeps there going
 * back as it came.
 */

// What an owner started with --monitor writes of itself, for a reader beside it (node-local-status.js).
export const LOCAL_STATUS_FILE = "local-status.json";
export const INBOX_TTL = 3600;
export const PRESENCE_TTL = 120;
export const PRESENCE_REFRESH = 60;
export const RENEW_BEFORE = 180;
export const MESSAGE_MAX_BYTES = 65536;
// How much longer than the post the address on an answer lives, so the poster
// can still write back when it reads the answer late.
export const ANSWER_MARGIN = 600;

// Files this runtime writes back. One that is there and cannot be read stops
// the runtime before anything is saved over it: a save is how a broken file
// becomes a lost one.
const KEPT_FILES = ["partners.json", "scopes.json", "state.json", "outbox.json", "effects.json"];

// A number as JSON writes one, at the place a search starts from, and a text that is one and nothing else.
const JSON_NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const WHOLE_JSON_NUMBER = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/;

/** Where the string that opens at start ends: the index of its closing quote, or the length of the text when it never closes. */
function stringEnd(text, start) {
  let at = start + 1;
  while (at < text.length && text[at] !== '"') at += text[at] === "\\" ? 2 : 1;
  return Math.min(at, text.length);
}

/**
 * The text of a JSON file with every number JavaScript would write otherwise made a string that says so: 2^60, which a
 * JavaScript number cannot hold, and 1.0, which it writes as 1. mark is what such a string starts with, a text the
 * file does not hold. effects.json is the one file of a home where an application keeps values of its own, through
 * aamio-python or aamio-php, and a parse and a write here changed them without a word: an id of nineteen digits came
 * back as another number. What is inside a string is the string's, and is left as it is.
 */
export function numbersKept(text, mark) {
  let out = "";
  let from = 0;
  for (let at = 0; at < text.length; at++) {
    const character = text[at];
    if (character === '"') {
      at = stringEnd(text, at);
      continue;
    }
    if (character !== "-" && (character < "0" || character > "9")) continue;
    JSON_NUMBER.lastIndex = at;
    const literal = JSON_NUMBER.exec(text)?.[0];
    if (literal === undefined) continue;
    if (String(Number(literal)) !== literal) {
      out += text.slice(from, at) + JSON.stringify(mark + literal);
      from = at + literal.length;
    }
    at += literal.length - 1;
  }
  return out + text.slice(from);
}

/**
 * JSON text with every string numbersKept made written as the number it stands for, digit for digit. Only a whole
 * string that is a value: one that holds the mark somewhere inside, and a member's name, are strings.
 */
export function numbersBack(text, mark) {
  let out = "";
  let from = 0;
  for (let at = 0; at < text.length; at++) {
    if (text[at] !== '"') continue;
    const end = stringEnd(text, at);
    const inner = text.slice(at + 1, end);
    let next = end + 1;
    while (next < text.length && " \t\r\n".includes(text[next])) next++;
    if (inner.startsWith(mark) && WHOLE_JSON_NUMBER.test(inner.slice(mark.length)) && text[next] !== ":") {
      out += text.slice(from, at) + inner.slice(mark.length);
      from = end + 1;
    }
    at = end;
  }
  return out + text.slice(from);
}
// The largest X-Max-Bytes the service takes: one to eight digits.
const MAX_BYTES_HEADER = 99_999_999;
// How long after a thread expires what this process read of it is kept for its
// receipt: the service keeps an expired thread for a best-effort minute of grace
// for receipts, and the margin is for clocks that differ.
const RECEIPT_KEEP = 120;
// Answers that prove a message was not stored: refusals the service will give
// again, and a rate window, which it decides before it reads the body.
// 401 and 409 are among them: a signature that does not verify over these
// bytes, a thread that is full, a key that has used up the gate's per_key. The
// service answers each before it stores anything. Left out, a handover
// answered so said the address may have arrived, and retry sent the same
// bytes to the same refusal (a check of 12 November 2026).
const SEND_DETERMINISTIC = [400, 401, 403, 409, 410, 413, 415, 422, 428, 501];
const SEND_NOT_STORED = [...SEND_DETERMINISTIC, 429];
// Nothing about the message is wrong, only the moment: a rate window, or a
// service that is busy. 503 is not among the answers that prove nothing was
// stored: it can be a front door that saw nothing or the service failing after
// it had written, and this side cannot tell which.
const SEND_TRY_LATER = [429, 503];
// How many seconds the service gave a board inbox opened by this process, beside the channel and never in state.json.
const OPENED_FOR = new WeakMap();
/** When the service last said that a thread of this home is there, by its channel, for this process. */
const HEARD = new WeakMap();
const HASH = /^[0-9a-f]{64}$/;
// One message a channel handed over, as the channel remembers it: the hash of
// its bytes and who signed them, the first 16 hex of sha256 of the key, or -
// when nobody did. The hash alone is of the text, and two signers who both sent
// "OK" made the second a replay of the first (a review of 10 November 2026).
// aamio-python and aamio-php write the same records, so a home reads the same.
// ? stands beside a hash an earlier version kept without its signer, once that
// hash is met again: who sent it then is not known, and stays not known.
const SEEN_FROM = /^[0-9a-f]{64}:(?:[0-9a-f]{16}|-|\?)$/;

/** The record of a message handed over: its hash, and the signer it was verified from, or -. */
export function seenRecord(digest, fromKey) {
  return `${digest}:${typeof fromKey === "string" && fromKey ? sha256hex(fromKey).slice(0, 16) : "-"}`;
}

/**
 * Whether this channel handed these bytes over before from this signer, or
 * unsigned when they are unsigned: true when it did, and false when it did not,
 * since bytes it handed over from another signer make this another message.
 * null when it cannot be told: an earlier version kept the hash without its
 * signer, and this signer has no record of its own. Taken as a copy, another
 * signer's first answer with the same text was passed over, and taken as new,
 * the same signer's copy was acted on twice (a review of 11 November 2026), so
 * it is said as it is.
 */
export function replayState(channel, digest, fromKey) {
  if (digest === null || digest === undefined) return false;
  const records = Array.isArray(channel.seen_from) ? channel.seen_from : [];
  if (records.includes(seenRecord(digest, fromKey))) return true;
  const mine = records.filter((record) => record.startsWith(digest + ":"));
  if (mine.includes(digest + ":?") || (mine.length === 0 && channel.seen.includes(digest))) return null;
  return false;
}

/** Whether this is known to be a copy: replayState, with not known taken as no. */
export function isReplay(channel, digest, fromKey) {
  return replayState(channel, digest, fromKey) === true;
}

/**
 * A message handed over: its hash, and who it came from. A hash an earlier
 * version kept without its signer keeps that, as ?, beside the first signer
 * recorded for it, so the next signer with the same bytes is not taken for a
 * new one with certainty.
 */
export function remember(channel, digest, fromKey) {
  if (!Array.isArray(channel.seen_from)) channel.seen_from = [];
  if (channel.seen.includes(digest) && !channel.seen_from.some((record) => record.startsWith(digest + ":"))) channel.seen_from.push(digest + ":?");
  if (!channel.seen.includes(digest)) channel.seen.push(digest);
  const record = seenRecord(digest, fromKey);
  if (!channel.seen_from.includes(record)) channel.seen_from.push(record);
}
const ADDRESS = /^[a-z2-7]{20}$/;
// The name the service gives each thread it opens, also a new one at the same address.
const isInstance = (value) => typeof value === "string" && /^[a-z2-7]{16}$/.test(value);
// Counted in characters, as aamio-python and aamio-php count a name: without
// the u flag a name of 33 emoji was 66 units here and refused, and taken there
// (a check of 13 November 2026).
const NAME = /^[^\u0000-\u001f\u007f]{1,64}$/u;
// A name a command line takes as one word in every shell: a letter first, so that neither an option nor a number is read
// into it, then letters, digits, dots, dashes and underscores. Any other name is given in a command as the partner's key,
// which is 43 characters of base64url: a partner's name may hold spaces, quotes and what a shell reads as its own, and
// "Ada Lovelace" was two words (the review of 23 November 2026). A key that begins with a dash is a key on the command
// line here and in the other two runtimes.
const BARE_NAME = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;

// ------------------------------------------------------------- the outbox --
//
// What happened to a send, read from its entry by the rules aamio-python and
// aamio-php read it by, so an outbox one of them wrote says the same here.

/**
 * Which of five things happened to a send, for a caller deciding whether to
 * replace it, or not_found. Only a stop before the first POST may be called
 * unsent. An attempt that was answered 500 does not prove the message is
 * absent, and one that was delivered is certainly not unsent.
 */
export function outboxOutcome(entry) {
  if (!isObject(entry)) return "not_found";
  const status = entry.status;
  // Read before the statuses: a retry sets the status back to working while
  // the first attempt is still with the other side.
  if (entry.posting && status === "working") return "attempted";
  if (status === "delivered") return "delivered";
  if (status === "unknown") return "unknown";
  if (status === "attempted") return "attempted";
  if (status === "refused") {
    // An earlier attempt that was left open is not undone by a later refusal.
    // An entry from before ever_open is read by its last answer.
    if (entry.ever_open) return "attempted";
    return SEND_NOT_STORED.includes(entry.last_status) ? "refused" : "attempted";
  }
  // posting is set in the moment before the post, by the runtimes that set
  // it: the one mark that means bytes were on their way.
  if (entry.posting) return "attempted";
  if (status === "working" || status === "stopped") return "never_sent";
  return Number(entry.attempts) > 0 ? "attempted" : "never_sent";
}

/** Whether this message still has something to decide: it left, and what came back settles nothing. */
export function outboxOpen(entry) {
  return ["attempted", "unknown"].includes(outboxOutcome(entry));
}

/**
 * Whether sending these same bytes again is the right next move. Not the same
 * question as open: a rate window is settled, nothing was stored, and it is
 * also the one refusal whose advice is to wait and send it again. A refusal
 * the service will repeat is not here, and a delivery is not here.
 */
export function outboxRetryable(entry) {
  if (!isObject(entry)) return false;
  if (outboxOpen(entry)) return true;
  return outboxOutcome(entry) === "refused" && SEND_TRY_LATER.includes(entry.last_status);
}

/**
 * Whether this is the one first answer to a poke, written down and never sent: no byte of it has left this machine.
 *
 * A message that never left is not sent by a retry, since whoever made it makes it again. The first answer to a poke
 * cannot be made again: the same words give this entry back, and a new one is never sealed for the poke. So when the
 * disk was full as it was about to go, the process stopped between the outbox and the send, or a gate stopped it, it
 * could never be sent at all, while its own note said that aamio outbox retry sends it. It is the one message a retry
 * sends for the first time, as in aamio-python.
 */
export function firstAnswerUnsent(entry) {
  return isObject(entry) && Boolean(entry.action_key) && outboxOutcome(entry) === "never_sent";
}

export const OUTBOX_NOTES = {
  never_sent: "nothing had left this machine for it, and nothing will now",
  attempted: "a send was attempted and its answer does not prove the message is absent, so its outcome stays unknown and nothing here can recall it",
  delivered: "the service had already stored it when this was dropped; dropping the entry does not unsend it",
  refused: "the service answered that it refused this one, so it was not stored, but the attempt did leave this machine",
  // refused with 410. The inbox was gone, and a message for one is not stored, so whether an attempt left is not said.
  gone: "the inbox at that address has closed or expired, so it was not stored, and nothing will be sent now",
  unknown: "a send was already away when this was dropped, so its outcome stays unknown and nothing here can recall it",
  not_found: "this outbox has no message with that id, so nothing was dropped and nothing was sent",
};

// The answer to a message for an inbox whose gate says it is gone, and the message is then not posted. It is the answer
// too when the service stored nothing because the inbox had gone by the time the message came (412). It stands where the
// service's 410 to a write would stand. The service's own words are not passed on: at the gate they say that a first
// message would open a thread there, which is what must not happen.
const INBOX_GONE = { error: "The inbox has closed or expired." };

/** A handover to an inbox that is gone stops before a channel is open that nobody is told of. */
function stopGone(advice, w) {
  if (!advice.gone) return;
  const why = `the inbox at ${w} has closed or expired, so no channel was opened`;
  throw new GateStop(`${why}. Nothing was sent.`, "Ask its owner for a new address, or hand the channel over to the partner by name once they are online.", why);
}

/**
 * What to do about a send that did not end in a stored message: whether the
 * same stored bytes are worth sending again, and the fix in words. true: the
 * message is fine and the moment was not. false: the same message will fail
 * the same way. null: it cannot be decided from what is known here. Never a
 * permission to repeat something by itself. The words are aamio-python's.
 */
export function sendAdvice(outcome, status) {
  if (outcome === "never_sent") {
    return [false, "Nothing left this machine for this message, so it was not delivered and will not be: the error says what stopped it. Put that right, then send it as a new message. There is nothing to retry."];
  }
  if (outcome === "unknown") {
    return [null, "No answer came back, so this message may already have been delivered. Keep its message_id. aamio_pending lists what has no settled outcome on this machine; it does not confirm delivery, and nothing here can, because the address it went to is not yours to read. Do not pass the message_id to aamio_send and do not compose a replacement. An approved retry sends the stored bytes again: aamio_outbox_retry with this id, or aamio outbox retry --id on the command line."];
  }
  if (SEND_TRY_LATER.includes(status)) {
    return [true, `aamio declined this for now, not because of the message: ${status} is a rate window or a busy service. Do not change the content. Wait, then send the stored message again through the runtime's outbox retry rather than composing a new one.`];
  }
  if (status === 410 && outcome === "refused") {
    return [false, "The inbox at that address has closed or expired, or was never opened, so the message was not delivered and will not be. Send it as a new message: to the partner by name once they are online, or to a new address from the owner. There is nothing to retry."];
  }
  if (SEND_DETERMINISTIC.includes(status)) {
    return [false, "aamio refused this and will refuse the same bytes again. Read the error, correct the request, and send the corrected one as a new message."];
  }
  return [null, `aamio answered ${status}, which this client does not classify. It may or may not have stored the message before failing, so treat delivery as unsettled: keep the message_id, read the error, and do not resend blindly.`];
}

// Said with a stop that came while a message was being sent again. The stop
// is that attempt's: the one before it is still with the other side, and the
// words of a message that never left, "not sent, send it again", read as leave
// to write it anew (a check of 12 November 2026).
const EARLIER_ATTEMPT = "An earlier attempt of it left this machine and may have arrived, so its outcome is still unknown.";
const RETRY_SAME_ID = "retry the same message: aamio_outbox_retry with this id, or aamio outbox retry --id on the command line. That sends the stored bytes again, which a recipient that keeps what it has seen marks a replay. Do not compose a replacement, and do not send the text as a new message.";

/** The codes of a send that did not end in a stored message. Each is said with its message id and its outcome. */
export const SEND_STOPS = ["send_failed", "not_sent", "retry_not_sent"];
// How long a read waits on the inbox at a time while transports run beside it: what came over one is taken between.
const CARRIED_SLICE = 5;
// How long a read that waits on several channels at once asks the service to hold one of them at a time. When one
// channel wakes the read, the waits on the others are let go: a wait the service still holds for a client that has gone
// keeps its place there, eight per thread, until its time is up. Five seconds bounds it, as in aamio-python.
const WAKE_STEP = 5;
// The channels whose last read the service answered with more than it sent, as a message too large for the budget: a
// read that waits with a transport ends on one rather than asking it again and again.
const MORE_AT = new WeakSet();
const CARRIED_NOTES = {
  confirmed: "The partner's aamio took it in over %via and said so with a receipt.",
  handed_over: "Every frame went out over %via, and no receipt came within %wait seconds. It is sent again with the same bytes while an aamio owns this home, and aamio transport list says how it ends.",
  queued: "It waits in the outbox for room on %via, and goes while an aamio owns this home. aamio transport list says how it ends.",
  unknown: "No receipt came over %via and its tries are used, so it may or may not have arrived. It is not sent again.",
  // Ended by a receipt of kind 3 or 4 over the transport (contract 3, A7.1): the status is unknown, and the note says why.
  not_stored: "The partner's aamio said over %via that it did not store it and never will: the session had expired there, after a restart or past its lifetime. It is not sent again; send it again as a new message.",
  session_unknown: "The partner's aamio said over %via that it no longer knows the session this went in, so it may or may not have arrived before it lost the session. It is not sent again, and the next message goes in a new session.",
  session_unknown_other: "A receipt for another message in the same session said over %via that the partner's aamio no longer knows the session, so this one may or may not have arrived before it lost it. It is not sent again, and the next message goes in a new session.",
};

/**
 * What such a stop says of itself beside its words, for the command line and
 * the local server alike. The two wrote these fields out separately, and the
 * trace that could not be written was in neither: a command that sends once
 * and exits never saw it (a check of 12 November 2026).
 */
export function stopFields(error) {
  const said = {};
  for (const field of ["outcome", "message_id", "status"]) if (error?.[field] !== undefined) said[field] = error[field];
  for (const field of ["outbox_error", "trace_error", "archive_error"]) if (error?.[field]) said[field] = error[field];
  // Whether the same stored bytes are worth sending again: true, false, or null when it cannot be told.
  if (error?.retryable !== undefined) said.retryable = error.retryable;
  if (error?.earlier_attempt) said.earlier_attempt = error.earlier_attempt;
  // A channel that is open although the message carrying its address was stopped, or left and has no settled outcome.
  if (isObject(error?.opened)) said.opened = error.opened;
  return said;
}

// How long a channel lives: what the service takes for a thread of its own.
export const CHANNEL_TTL = 600;
const CHANNEL_TTL_MIN = 30;
const CHANNEL_TTL_MAX = 3600;

export const PER_KEY_WHY = "a gate that requires per_key needs allow: messages are counted per signing key, and a channel without allow also takes writes nobody signed, which per_key cannot count";

/**
 * What to do about per_key without allow, with a name from the address book where there is one. The service's advice
 * for such a gate is allow ["*"], a list of keys. Here allow takes partner names, and "*" was looked up as one and
 * answered unknown_partner (a review of 13 November 2026). As aamio-python and aamio-php say it.
 */
export function perKeyFix(names) {
  const named = names.find((name) => name);
  if (named === undefined) return "Add the partners who may write to the address book first, with aamio partner add NAME KEY (aamio_partner_add over MCP), and name them in allow.";
  // As JSON writes it, and on the command line only a name no shell changes: a
  // name with a space or a quote was given unquoted, and was not one argument or
  // not JSON (a review of 14 November 2026).
  // And as --allow=NAME: a name that starts with a hyphen was read as an option, so it goes as --allow=NAME, which every parser takes whole (a review of 14 November 2026).
  const line = /^[A-Za-z0-9._-]+$/.test(named) ? `--allow=${named} on the command line` : named.includes(",") ? "on the command line --allow takes names apart at commas, so this one is named over MCP" : "--allow on the command line with the name quoted as your shell quotes it";
  return `Name the partners who may write in allow, as allow: ${JSON.stringify([named])} over MCP, or ${line}, and open the channel again.`;
}

const GATE_SHAPE = 'A gate is an object with "require", "advise" or both, as in {"require": {"pow": {"bits": 20}, "per_key": 5}}. require refuses a write that does not meet it; advise lets the write in and reports on it.';

/**
 * The shape of a gate, refused here rather than a round trip later. Only the
 * shape: what the numbers may be is the service's to decide, and its refusal
 * carries the detail. Worth catching before the call because a gate is set
 * once, when the channel is opened, and never changes: one that went nowhere
 * leaves a channel open for its whole life without the conditions its owner
 * meant it to have. Throws invalid_gate.
 */
export function checkGate(gate) {
  if (!isObject(gate)) throw runtimeError("invalid_gate", `a gate must be an object, not ${Array.isArray(gate) ? "a list" : gate === null ? "null" : typeof gate}. ${GATE_SHAPE}`);
  const unknown = Object.keys(gate).filter((key) => key !== "require" && key !== "advise").sort();
  if (unknown.length) throw runtimeError("invalid_gate", `a gate has no field ${unknown.join(", ")}. ${GATE_SHAPE}`);
  if (!Object.keys(gate).length) throw runtimeError("invalid_gate", `an empty gate asks for nothing; leave the gate out instead. ${GATE_SHAPE}`);
  for (const key of ["require", "advise"]) {
    if (key in gate && !isObject(gate[key])) throw runtimeError("invalid_gate", `gate.${key} must be an object. ${GATE_SHAPE}`);
  }
  return gate;
}


/**
 * What a body may be and still be read as JSON, in all three runtimes: every
 * number finite and nested at most this deep, the outermost array or object
 * counted as one. Anything else is handed over as text. A body nested 5 000
 * deep made every read of its thread throw here, and the messages other
 * channels had handed over in the same read, their cursors saved, were lost.
 * 1e999 became Infinity, and went on as null (a security review of 13 November
 * 2026).
 */
export const BODY_MAX_DEPTH = 64;
// How far back from the end of a channel's archive a read looks for a delivery
// an earlier process wrote down and did not get past with its cursor.
const ARCHIVE_TAIL_BYTES = 16 * 1024 * 1024;

/** One step of a path: a member name with half a pair in it is written escaped, so the path can be printed. */
function segment(key) {
  return key.isWellFormed() ? key : JSON.stringify(key).slice(1, -1);
}

/**
 * [path, what] for the first part of value no reader can hold, in document
 * order, or null: "not finite" for a number such as 1e999, "too deep" for
 * arrays and objects nested deeper than limit, and "half a pair" for a string
 * or member name with half of a UTF-16 surrogate pair in it, as "\\ud800"
 * decodes to: JSON can write it and UTF-8 cannot carry it, so it went out as
 * U+FFFD in its place, and aamio-php reads no such body as JSON (the release
 * check of 14 November 2026). The path names keys and indices with dots, and
 * is "" for value itself.
 */
export function unfitJson(value, limit = BODY_MAX_DEPTH) {
  const stack = [[value, "", 0]];
  while (stack.length) {
    const [node, path, level] = stack.pop();
    if (typeof node === "number") {
      if (!Number.isFinite(node)) return [path, "not finite"];
      continue;
    }
    if (typeof node === "string") {
      if (!node.isWellFormed()) return [path, "half a pair"];
      continue;
    }
    if (node === null || typeof node !== "object") continue;
    if (level + 1 > limit) return [path, "too deep"];
    const items = Array.isArray(node) ? node.map((child, index) => [String(index), child]) : Object.entries(node);
    for (const [key, child] of items.reverse()) {
      const where = path ? `${path}.${segment(key)}` : segment(key);
      stack.push([child, where, level + 1]);
      // The member name, where it stands: before its value.
      if (!Array.isArray(node)) stack.push([key, where, level + 1]);
    }
  }
  return null;
}

/** What is wrong with an argument unfitJson found, as all three runtimes say it. */
export function unfitText([path, what]) {
  const where = path || "arguments";
  if (what === "not finite") return `${where} is a number that is not finite, as 1e999 is: JSON can write it, and nothing that reads it can hold it`;
  if (what === "half a pair") return `${where} holds half of a UTF-16 surrogate pair, as "\\ud800" is: JSON can write it, and UTF-8 cannot carry it`;
  return `${where} is nested deeper than ${BODY_MAX_DEPTH}: a reader hands a message nested that deep over as text`;
}

/**
 * A body's JSON as { value }, or null when it is to be read as text: not JSON, a number that is not finite, or too deep.
 * Exported for a program that takes its own messages from the transport service's entries, as aamio-files does.
 */
export function bodyJson(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  return unfitJson(value) === null ? { value } : null;
}

/**
 * A label for a channel of the caller's own. It names the channel in every
 * answer and its file in the archive, so it is made of what a file's name may
 * hold and nothing else: a label with a path in it put what was read on the
 * channel outside the home. The labels that start with inbox or board are
 * the runtime's own channels. Throws invalid_label.
 */
export function checkLabel(label) {
  if (!isSafeLabel(label)) {
    throw runtimeError("invalid_label", "a channel's label is 1 to 64 letters, digits, dots, dashes and underscores, starting with a letter or a digit, and not a name the system keeps for a device: it names the channel's file in the archive");
  }
  if (/^(?:inbox|board)/i.test(label)) throw runtimeError("invalid_label", `the label ${label} is the runtime's own: a label that starts with inbox or board names an inbox or a board inbox. Choose another`);
}

/** How long a channel is to live, as a whole number of seconds the service takes. Throws invalid_ttl. */
export function checkChannelTtl(ttl) {
  if (!Number.isInteger(ttl) || ttl < CHANNEL_TTL_MIN || ttl > CHANNEL_TTL_MAX) throw runtimeError("invalid_ttl", `a channel lives a whole number of seconds from ${CHANNEL_TTL_MIN} to ${CHANNEL_TTL_MAX}`);
  return ttl;
}

// A new partner's name, the same on the command line, over MCP and in a pairing, in all three runtimes: at most 32
// letters, digits, dots, dashes and underscores, with a letter or a digit first. A card's name is one too. A name
// that is in an address book already is left as it is, and can be given again to replace its key.
const NEW_NAME = /^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,31}$/u;
export const NEW_PARTNER_NAME = "a new partner's name is 1 to 32 letters, digits, dots, dashes and underscores, starting with a letter or a digit. "
  + "A name that is in the address book already stays as it is, and is given exactly to replace its key";
// A door made for one invitation is held for this long after its card has ended: a poke sent with the card just
// before that lives for up to an hour on the board, and the door is read until none can be left.
export const DOOR_ONCE_GRACE = 3600;

export function isNewPartnerName(name) {
  return typeof name === "string" && NEW_NAME.test(name);
}

/**
 * The most partners an address book takes. The inbox names every one of them to the service, which takes a hundred keys in
 * one list. With one more the next inbox could not be opened, and nobody reached this home once the old one was over.
 */
export const MAX_PARTNERS = 100;

/** Why nobody more goes into the address book, and what to do about it. held is how many it has, so what did not happen. */
const bookIsFull = (held, so) => `the address book holds ${held} partners, and an inbox names at most ${MAX_PARTNERS}, so ${so}. Take out one you no longer need with aamio partner remove NAME, then do this again`;

/** A partner's name as any partner's may be, in the address book already or not. Throws invalid_name. */
function checkPartnerName(name) {
  if (typeof name !== "string" || !NAME.test(name)) throw runtimeError("invalid_name", NEW_PARTNER_NAME);
}

/** A partner's name and key as partnerAdd takes them, checked where nothing has been opened yet. Throws invalid_name or invalid_key. */
export function checkPartner(name, key) {
  if (typeof name !== "string" || !NAME.test(name)) throw runtimeError("invalid_name", "A partner's name is 1 to 64 characters, with no control characters.");
  if (!isKey(key)) throw runtimeError("invalid_key", "not a base64url Ed25519 public key of 32 bytes");
}

/** re as send takes it: the sha256 of the message it answers. Throws invalid_re. */
export function checkRe(re) {
  if (re !== null && re !== undefined && !HASH.test(String(re))) throw runtimeError("invalid_re", "re is the sha256 of the message this answers: 64 lowercase hex characters, as read shows it");
}

let BOOT;

/**
 * The name the machine gives this start of itself, where it gives one, as Linux does, and null elsewhere.
 *
 * A contact is held to the start of the machine it was made in. The steady clock begins again at a start, and on a
 * machine with no clock of its own the calendar clock goes on from where it was saved, so the two alone could take an
 * old contact for a live one.
 */
export function bootId() {
  if (BOOT === undefined) {
    BOOT = null;
    try {
      const said = readFileSync("/proc/sys/kernel/random/boot_id", "latin1").slice(0, 128).trim();
      if (/^[0-9a-f-]{8,64}$/.test(said)) BOOT = said;
    } catch {
      BOOT = null;
    }
  }
  return BOOT;
}

// What a read puts in place of a step of a pairing it passes over, and why. Shared with the weighing, which has to know
// how large what is handed over can be.
const PAIR_PASSED = {
  not_read: "Not a step of a pairing this version reads (%s), so it changes nothing.",
  not_sealed: "A step of a pairing is taken only sealed, and this one was not, so it changes nothing.",
  replay: "These bytes came before, so they change nothing.",
  no_contact: "It names no live contact of this home, so it changes nothing.",
  not_the_contact: "It is not from the key the contact it names is with, so it changes nothing.",
};

/**
 * data.aamio_pair is a pairing's own, and only pokePair sends it, where the owner's word is said: the other side takes a
 * step from this key as this owner's, so one sent by send or boardAnswer would let a model over MCP say the owner's yes
 * or no (a review of 12 December 2026).
 */
function refusePairStep(data) {
  if (isObject(data) && Object.hasOwn(data, "aamio_pair")) {
    throw runtimeError("reserved_data", "data.aamio_pair is kept for the steps of a pairing, which only aamio poke pair sends (aamio_poke_pair over MCP), so nothing was sent");
  }
}

/** What a message does to a contact could not be written down: the read takes it again at its next round. */
class ContactsNotKept extends Error {
  constructor(cause) {
    super(`contacts.json could not be written (${cause?.code || cause?.message || cause})`);
    this.name = "ContactsNotKept";
    this.cause = cause;
  }
}

function runtimeError(code, message, extra = {}) {
  // coded: one this runtime gives with its code on purpose, which the command line says as JSON with the code and the fix,
  // as the other two runtimes say theirs. A code from Node itself or a library is no such one.
  return Object.assign(new Error(message), { code, coded: true, ...extra });
}

/** How a first answer on the local network went, by its outcome, as aamio-python says it. */
const LAN_ANSWER_NOTES = {
  delivered: "Delivered over the local network, with the other machine's receipt, which is not the same as read. An answer comes over the local network, and read shows it.",
  unknown: "Handed to the local network without a receipt yet, so whether it arrived is unknown; the transport tries the same bytes again while it runs. A new answer is never sealed for this poke.",
  never_sent: "It did not go: the other machine did not answer on the local network. The same words again try once more while the poke lives; other words are refused.",
  attempted: "This home stopped while the answer was being sent, so whether it went is unknown. It is not made again; a new answer is never sealed for this poke.",
};

/**
 * The port pokes on the local network go to and are heard on: AAMIO_DISCOVERY_PORT, else 47475, the port aamio-discovery
 * listens on. The card does not carry it, so both machines use the same.
 */
export function discoveryPort() {
  const said = process.env.AAMIO_DISCOVERY_PORT ?? "";
  const port = /^[0-9]{1,5}$/.test(said) ? Number(said) : 0;
  return port >= 1 && port <= 65535 ? port : 47475;
}

/**
 * A signal for one call that ends when its time is up or when signal does, whichever comes first. opened() stops the
 * clock and leaves signal to end what is still held, as a stream after its open; done() lets go of both, so nothing
 * of a call that is over stays with a signal that lives on.
 */
function endsWith(signal, milliseconds) {
  const controller = new AbortController();
  const end = () => controller.abort();
  let timer = setTimeout(end, milliseconds);
  if (signal) {
    if (signal.aborted) end();
    else signal.addEventListener("abort", end, { once: true });
  }
  const opened = () => {
    clearTimeout(timer);
    timer = null;
  };
  return {
    signal: controller.signal,
    opened,
    done: () => {
      opened();
      if (signal) signal.removeEventListener("abort", end);
    },
  };
}

/**
 * Why a service's answer is not a receipt for the thread at w, or null when it
 * is one: the v1 schema, the address that was asked for, its times, one line in
 * order for every message it counts, and a root its commitment names. Checked
 * before anything is compared, signed or anchored: a receipt for another address,
 * and one that counted seven messages and listed one, were signed with
 * root_adds_up true (a review of 10 November 2026).
 */
function receiptFault(data, w) {
  if (!isObject(data)) return "it is not an object";
  if (data.schema !== "aamio-receipt-v1") return `its schema is ${JSON.stringify(data.schema ?? null)}, not aamio-receipt-v1`;
  if (data.w !== w) return `it is for ${JSON.stringify(data.w ?? null)}, not for ${w}, the address asked for`;
  for (const field of ["created_at", "expire_at", "issued_at"]) {
    if (!Number.isInteger(data[field]) || data[field] < 0) return `its ${field} is not a time`;
  }
  if (!Array.isArray(data.messages)) return "it has no list of messages";
  if (!Number.isInteger(data.count) || data.count !== data.messages.length) return `it counts ${JSON.stringify(data.count ?? null)} messages and has ${data.messages.length} lines`;
  let previous = 0;
  for (const [index, m] of data.messages.entries()) {
    const fine = isObject(m) && Number.isInteger(m.seq) && m.seq > previous && Number.isInteger(m.at) && m.at >= 0
      && typeof m.sha256 === "string" && HASH.test(m.sha256) && (m.from === undefined || m.from === null || typeof m.from === "string");
    if (!fine) return `line ${index + 1} is not a message line in order`;
    previous = m.seq;
  }
  if (typeof data.root !== "string" || !HASH.test(data.root)) return "its root is not a sha256 in hex";
  if (data.commitment !== "sha256:" + data.root) return "its commitment is not sha256: and its root";
  // The signers are the lines' own: the service lists each key that signed a
  // line, once. One that left a signer out was signed as if nobody had signed
  // (a review of 10 November 2026).
  if (!Array.isArray(data.keys) || data.keys.some((key) => typeof key !== "string") || new Set(data.keys).size !== data.keys.length) return "its keys are not a list of keys";
  const signers = new Set(data.messages.map((m) => m.from).filter((from) => typeof from === "string"));
  if (data.keys.length !== signers.size || data.keys.some((key) => !signers.has(key))) return "its keys are not the signers of its lines";
  return null;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A refusal or a silence from the board, with the board's own fix when it gave one. */
function boardError(what, error) {
  if (error instanceof AamioError) {
    const said = isObject(error.body) ? error.body : {};
    return runtimeError("board_failed", `${what} failed: the board answered ${error.status}: ${said.error ?? JSON.stringify(error.body)}`, { status: error.status, ...(said.fix ? { fix: said.fix } : {}) });
  }
  return runtimeError("board_unreachable", `${what} got no answer from the board (${error.message}). Nothing says it was done: look before doing it again.`);
}

/** What a message was made of, for the outbox, without what it said. The same fields aamio-python records. */
function messageShape(body, envelope) {
  const shape = { bytes: Buffer.byteLength(envelope, "utf8"), fields: Object.keys(body).sort(), text_chars: typeof body.text === "string" ? [...body.text].length : null };
  for (const field of ["re", "seen"]) if (HASH.test(body[field] ?? "")) shape[field] = body[field];
  return shape;
}

/** Presence tags from a comma-separated list, as aamio-python reads --tags and AAMIO_TAGS. */
export function tagsFrom(text) {
  return String(text ?? "").split(",").filter(Boolean);
}

export class NodeRuntime {
  // The longest a read without a transport waits, as pollOnce holds one channel's wait to it. A test makes it shorter.
  static READ_WAIT_MOST = 25;

  /** Takes the home, reads its key and its files. Close it to let go. */
  static async open({ home, host = process.env.AAMIO_HOST || DEFAULT_BASE, board = process.env.AAMIO_BOARD || DEFAULT_BOARD, verifyum = process.env.AAMIO_VERIFYUM || VERIFYUM_MCP, fetch = globalThis.fetch, clock = () => Date.now() / 1000, archive = null, tags } = {}) {
    const owner = await takeHome(ownerHome(home), { host });
    try {
      // The writer of a local status found here is gone, since this process holds the home now. It is taken away, so
      // that a reading never speaks of an owner before this one: stopped stood under an owner started without
      // --monitor, and a killed owner's numbers read as current under the next (a review of 14 December 2026). Never
      // before the lock is held. A file that will not go is left, and is never said as trouble.
      await unlink(join(home, LOCAL_STATUS_FILE)).catch(() => {});
      const runtime = new NodeRuntime({ home, host, board, verifyum, keys: await readKeys(home), owner, fetch, clock, archive });
      await runtime.load();
      // The tags presence publishes, taken as aamio-python and aamio-php take
      // them: the ones given now, else the home's own, else AAMIO_TAGS. They
      // are the home's from the next save on. This runtime had no way to set
      // them (a check of 13 November 2026).
      if (Array.isArray(tags)) runtime.state.tags = tags;
      else if (!runtime.state.tags.length) runtime.state.tags = tagsFrom(process.env.AAMIO_TAGS || "");
      return runtime;
    } catch (error) {
      await owner.release();
      throw error;
    }
  }

  constructor({ home, host, board = DEFAULT_BOARD, verifyum = VERIFYUM_MCP, keys, owner, fetch, clock, archive = null }) {
    this.home = home;
    // The archive is the home's own choice, kept in config.json: keep, off or
    // so many days. archive false turns it off for this process, which is
    // what --no-archive does, and true turns it on whatever the home says.
    this.archiveAsked = archive;
    this.archivePolicy = { ...DEFAULT_POLICY };
    this.archiveEnabled = false;
    this.prunedAt = 0;
    // The read an async call belongs to, how many reads are saying what the
    // archive holds, and a tidying under way: tidying waits for those reads
    // (the fifth release check of 14 November 2026).
    this.readScope = new AsyncLocalStorage();
    this.receiptWindows = 0;
    this.tidying = null;
    // What this process read on each channel, by write address, as it was
    // handed over, with the thread's instance and the archive's mark: what
    // board replies lists beside the archive. In memory only, and gone with
    // the channel.
    this.received = new Map();
    // Messages the archive holds from a read whose cursor could not be
    // written: read again, they are not written down a second time.
    // By delivery, the name of the archive file each went to.
    this.writtenDown = new Map();
    // What earlier processes wrote to each channel's archive, from the end of
    // the file, by file name: read once a process.
    this.archiveBefore = new Map();
    // How often a delivery was handed over here with a row an earlier process
    // had written: copies held here that wrote none, by board replies' key.
    this.rowsReused = new Map();
    // How far back from the end of a channel's archive that is read.
    this.archiveTailBytes = ARCHIVE_TAIL_BYTES;
    this.host = host.replace(/\/+$/, "");
    // Where a receipt's root is anchored, as aamio-python reads it: AAMIO_VERIFYUM.
    this.verifyum = String(verifyum).replace(/\/+$/, "");
    // What this process read of each thread, by write address and seq: the
    // lines a receipt is compared with. In memory only, as in aamio-python, so
    // a process that did not read a message cannot vouch for it.
    this.observed = new Map();
    this.keys = keys;
    this.owner = owner;
    this.clock = clock;
    this.client = new Aamio({ base: this.host, board, keys, fetch });
    this.attention = [];
    this.presenceAt = 0;
    // The contacts of this home, read from contacts.json when they are first asked for, and the three clocks a test
    // puts in the place of the machine's.
    this.contacts = null;
    this.contactsUnread = false;
    this.contactClock = null;
    // Where each contact is reached on the local network, for the transports to read: made when the contacts are read.
    this.lanRoutes = null;
    // What runs a call of aamio-discovery's process, for a test to put its own in its place: (manifest, kind, name, args,
    // options) -> the answer, as runAddon gives it.
    this.discoveryRun = null;
    this.presenceFailed = false;
    this.presenceRetryAt = 0;
    this.closed = false;
    this.queue = Promise.resolve();
    // Outbox entries a stopped process left whose note is not handed to anyone yet.
    this.untold = new Set();
    // Files whose folder could not be synced after the rename, said once until it can.
    this.unsynced = new Set();
    // What was sent to each counterpart and what came back, as hashes and
    // shapes: trace.json, a book per public key.
    this.traces = {};
    // The scopes this home holds, and the entries of scopes.json that are not
    // scopes this runtime can use, which go back into the file as they were.
    this.scopes = [];
    this.scopesAside = [];
  }

  /**
   * fn run when everything queued before it has finished. A server answers one
   * call at a time and refreshes presence on a timer, and two of them changing
   * the inbox at once could each open one: so they take turns.
   */
  serial(fn) {
    const turn = this.queue.then(() => fn());
    this.queue = turn.catch(() => {});
    return turn;
  }

  now() {
    return this.clock();
  }

  // ------------------------------------------------------------- files --

  /**
   * A file of the home as its value, or the fallback when it is not there or holds nothing. With held, a rewriting of
   * the file's text that the value is read from once the text itself has been read as JSON: how effects.json keeps
   * the numbers of an application as they were written.
   */
  async loadJson(name, fallback, valid, held = null) {
    let bytes;
    try {
      bytes = await readFile(join(this.home, name));
    } catch (error) {
      if (error.code === "ENOENT") return fallback;
      throw runtimeError("state_unreadable", `${name} in ${this.home} is there and cannot be read (${error.code || error.message}), so nothing is saved over it. Restore it from a copy, or move it aside.`);
    }
    let text;
    try {
      // Fatal: a byte that is not UTF-8 makes the file unreadable. Read with
      // replacement characters, a name in it would be saved back changed.
      // The decoder drops one byte order mark at the start, which is how a
      // file of the home is read by all three runtimes.
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw runtimeError("state_unreadable", `${name} in ${this.home} is not UTF-8, so nothing is saved over it. Restore it from a copy, or move it aside.`);
    }
    if (text.trim() === "") return fallback;
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      throw runtimeError("state_unreadable", `${name} in ${this.home} is not JSON, so nothing is saved over it. Restore it from a copy, or move it aside.`);
    }
    if (!valid(value)) throw runtimeError("state_unreadable", `${name} in ${this.home} does not hold what it should, so nothing is saved over it. Restore it from a copy, or move it aside.`);
    return held ? JSON.parse(held(text)) : value;
  }

  /**
   * effects.json, with every number JavaScript would write otherwise held as a marked string (numbersKept), so the
   * file can be written again with what an application keeps in it unchanged. The mark is this process's own, made
   * from random bits when the file is read and given to nobody, so no text in the file is one that starts with it.
   */
  loadEffects() {
    this.effectsMark = `aamio-number-${randomUUID()}:`;
    return this.loadJson("effects.json", {}, isObject, (text) => numbersKept(text, this.effectsMark));
  }

  /** A value of effects.json as the number it is, when it is one that is held as text. */
  effectsNumber(value) {
    return typeof value === "string" && value.startsWith(this.effectsMark) ? Number(value.slice(this.effectsMark.length)) : value;
  }

  async load() {
    this.partnersFile = await this.loadJson("partners.json", [], Array.isArray);
    const scopes = usableScopes(await this.loadJson("scopes.json", [], Array.isArray));
    this.scopes = scopes.usable;
    this.scopesAside = scopes.aside;
    if (scopes.unusable) this.note("scopes", "scopes_unusable", `scopes.json: ${scopes.unusable} entries are not scopes this runtime can use, and stay in the file as they are`);
    this.state = await this.loadJson("state.json", {}, isObject);
    this.outbox = await this.loadJson("outbox.json", {}, isObject);
    this.effects = await this.loadEffects();
    if (!Array.isArray(this.state.tags)) this.state.tags = [];
    if (!isObject(this.state.peers)) this.state.peers = {};
    if (!Array.isArray(this.state.channels)) this.state.channels = [];
    for (const channel of this.state.channels) {
      if (!isObject(channel)) continue;
      channel.seen = Array.isArray(channel.seen) ? channel.seen.filter((value) => typeof value === "string" && HASH.test(value)) : [];
      channel.seen_from = Array.isArray(channel.seen_from) ? channel.seen_from.filter((value) => typeof value === "string" && SEEN_FROM.test(value)) : [];
      channel.allow = Array.isArray(channel.allow) ? channel.allow : [];
      if (!Number.isInteger(channel.after)) channel.after = 0;
    }
    this.traces = normalizeTraces(await this.loadTrace(), TRACE_KEEP, TRACE_KEYS);
    this.dropExpired();
    this.archivePolicy = await readPolicy(this.home);
    this.archiveEnabled = this.archiveAsked === null || this.archiveAsked === undefined ? this.archivePolicy.mode !== "off" : Boolean(this.archiveAsked);
    await this.prune();
    await this.settleInterrupted();
  }

  /**
   * Channels past their time leave the home. The thread is gone at the
   * service with everything on it, and what was read of it is kept for its
   * receipt for as long as the receipt can be taken. The inbox and the board
   * inbox stay until a new one takes their place, so a command can say that
   * the address closed, and when. Left in state.json, every inbox this home
   * ever had was written again at each save. In memory: the file follows at
   * the next save.
   */
  dropExpired() {
    const now = this.now();
    const gone = (channel) => isObject(channel) && channel.label !== "inbox" && channel.label !== "board" && Number(channel.expire_at) + RECEIPT_KEEP <= now;
    for (const channel of this.state.channels.filter(gone)) {
      this.received.delete(channel.w);
      // And what was written down of it at a read that could not be saved: it will not be read again.
      for (const delivery of [...this.writtenDown.keys()]) if (delivery.startsWith(channel.w + "\u0000")) this.writtenDown.delete(delivery);
    }
    this.state.channels = this.state.channels.filter((channel) => !gone(channel));
  }

  // ----------------------------------------------------------- archive --
  //
  // What was read, sent and posted, decrypted, in archive/: one file per
  // channel, one record per line, as aamio-python and aamio-php keep it. It
  // is a record of what happened and never the thing itself: a write that
  // fails costs the record, and is said, and the message, the send or the
  // post it is about stands.

  /**
   * Tidies the archive when an hour has passed since it was tidied last, and
   * no read is saying what the archive holds. Never within a read, and never
   * while another read is between its first word on the archive and its
   * return: one read() over two channels tidied between them, took the first
   * channel's row and still said archived of it (the fifth release check of
   * 14 November 2026). A tidying that has to wait waits for the next chance.
   */
  async pruneWhenDue() {
    if (this.now() - this.prunedAt <= 3600) return;
    if (this.readScope?.getStore() !== undefined) return;
    if (this.receiptWindows > 0 || this.tidying) return;
    this.tidying = this.prune().finally(() => {
      this.tidying = null;
    });
    await this.tidying;
  }

  /**
   * A read as its caller asked for it: it tidies first, when that is due, and
   * nothing within it tidies. The channels it reads one by one, the reads
   * within it and the rows it writes are one read for the archive, so what it
   * says of each message is so when it returns.
   */
  async outerRead(read) {
    if (!this.readScope || this.readScope.getStore() !== undefined) return read();
    if (this.archiveEnabled && !this.closed) await this.pruneWhenDue();
    const scope = { receipts: false };
    try {
      return await this.readScope.run(scope, read);
    } finally {
      if (scope.receipts) this.receiptWindows--;
    }
  }

  /** From here until the outer read returns, what it says of the archive is to stay so: tidying waits. */
  async givingReceipts() {
    const scope = this.readScope?.getStore();
    if (!scope || scope.receipts) return;
    while (this.tidying) await this.tidying;
    this.receiptWindows++;
    scope.receipts = true;
  }

  /** Removes what the policy no longer keeps. A failure is said, since the archive then keeps growing in plain text. */
  async prune() {
    const policy = this.archivePolicy;
    if (!this.archiveEnabled || !(policy.days || policy.max_mb)) return;
    this.prunedAt = this.now();
    try {
      await pruneArchive(this.home, policy, { now: this.now() });
      // What the end of each file held may be gone with it, and with it a row
      // this process wrote at a read whose cursor was not written: the next
      // read looks in the file again.
      this.archiveBefore.clear();
      this.writtenDown.clear();
    } catch (error) {
      this.note("archive", "unpruned", `the archive was not pruned: ${error.code || error.name}: ${error.message}. It keeps growing, and what is in it stays readable to whoever can read this folder.`);
    }
  }

  /**
   * Writes one record, and says whether it wrote one. A home that keeps
   * nothing is not a failure, and it is not a write either. Throws when the
   * write fails: the caller knows what the record was about.
   */
  async archive(label, record) {
    if (!this.archiveEnabled || this.closed) return false;
    // Before the row, never after it: a ceiling under one row took the row just
    // written, and the read said archived (the fourth release check of 14
    // November 2026). Within a read, never: the outer read tidies before it
    // begins.
    await this.pruneWhenDue();
    await appendRecord(this.home, archiveName(label), record);
    return true;
  }

  /**
   * What earlier processes wrote to this channel's archive, from the end of
   * the file, as deliveries. The end is enough for what an earlier process
   * wrote and did not get past with its cursor, which was written last: a
   * read takes at most a thread's megabyte of messages. A row further back is
   * not found, and that delivery is written down again. The rows are the ones
   * the archive's own reader counts, by its rules: past a byte order mark at
   * the start of the file, UTF-8, JSON. The first line of the end counts when
   * it starts where a line starts, and is passed by when it is the tail of a
   * line cut by where the end begins.
   *
   * Read again when the file is not the one that was read: replaced, as a
   * prune replaces it, or shorter. A row a prune had removed was still taken
   * as there, and the message said archived: true with no row behind it (the
   * release check of 14 November 2026).
   */
  async archivedBefore(label) {
    const name = archiveName(label);
    const path = join(this.home, "archive", name + ".jsonl");
    let found = null;
    try {
      found = await fsStat(path, { bigint: true });
    } catch {
      found = null;
    }
    const version = found === null ? null : `${found.dev}:${found.ino}`;
    const size = found === null ? 0 : Number(found.size);
    const held = this.archiveBefore.get(name);
    if (held && held.version === version && size >= held.size) return held.rows;
    // Another file now, or a shorter one: what this process wrote to it at a
    // read that did not get past its cursor is looked for in it again.
    if (held) for (const [delivery, at] of [...this.writtenDown]) if (at === name) this.writtenDown.delete(delivery);
    const rows = new Set();
    if (found !== null) {
      let handle = null;
      try {
        handle = await open(path, "r");
        const start = Math.max(0, size - this.archiveTailBytes);
        // The byte before the end says whether its first line is whole.
        const from = Math.max(0, start - 1);
        const buffer = Buffer.alloc(size - from);
        let filled = 0;
        while (filled < buffer.length) {
          const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, from + filled);
          if (bytesRead === 0) break;
          filled += bytesRead;
        }
        let bytes = buffer.subarray(0, filled);
        let whole = true;
        if (start > 0) {
          whole = bytes[0] === 0x0a;
          bytes = bytes.subarray(1);
        } else if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
          bytes = bytes.subarray(3);
        }
        const lines = [];
        for (let at = 0; at < bytes.length; ) {
          let end = bytes.indexOf(0x0a, at);
          if (end === -1) end = bytes.length;
          lines.push(bytes.subarray(at, end));
          at = end + 1;
        }
        if (!whole) lines.shift();
        for (const raw of lines) {
          let row;
          try {
            row = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw));
          } catch {
            continue;
          }
          if (isObject(row) && row.kind === "received" && typeof row.w === "string" && typeof row.instance === "string" && Number.isInteger(row.seq) && typeof row.sha256 === "string") {
            rows.add([row.w, row.instance, row.seq, row.sha256].join("\u0000"));
          }
        }
      } catch {
        // One that cannot be read: there is no row to use again.
        rows.clear();
      } finally {
        await handle?.close();
      }
    }
    this.archiveBefore.set(name, { rows, version, size });
    return rows;
  }

  /** The same for a record of something that is done already: what went wrong is given back, said in attention, and never thrown. */
  async archiveSafely(label, record, what) {
    try {
      await this.archive(label, record);
      return null;
    } catch (error) {
      const how = `${error.code || error.name}: ${error.message}`;
      this.note("archive", "archive_failed", `${what} could not be written to the archive: ${how}. The archive does not have it.`);
      return how;
    }
  }

  /** One message of one thread, as this process knows a row it wrote down: the address, the thread's instance where the service names one, the seq and the hash. */
  deliveryOf(channel, entry) {
    return entry.sha256 === null || entry.sha256 === undefined ? null : [channel.w, typeof channel.instance === "string" ? channel.instance : "-", entry.seq, entry.sha256].join("\u0000");
  }

  /**
   * What the archive holds now and what its policy means. Off stops the
   * writing and removes nothing: what was kept before is still there, in the
   * clear, and the words for off say nothing of it, so this does.
   */
  async archiveStatus() {
    const status = await archiveStatus(this.home, this.archivePolicy);
    if (this.archivePolicy.mode === "off" && status.files > 0) {
      status.note = `Nothing more is written. What was kept before the archive was turned off is still in archive/: ${status.files} file(s), ${status.bytes} bytes. aamio archive prune --all removes it.`;
    }
    return status;
  }

  /** Removes what the policy no longer keeps, or with everything the whole archive, and says how much went. */
  async archivePrune({ everything = false } = {}) {
    const gone = await pruneArchive(this.home, this.archivePolicy, { now: this.now(), everything });
    this.archiveBefore.clear();
    this.writtenDown.clear();
    return { ...(await this.archiveStatus()), removed: gone.removed };
  }

  /**
   * The home's own choice, written where the next process finds it, in any of
   * the three runtimes. What config.json holds beside it stays. The choice
   * counts once the file holds it.
   */
  async archiveSet(policy) {
    let config = {};
    try {
      config = await this.loadJson("config.json", {}, isObject);
    } catch {
      // A config.json that cannot be read holds no choice anyone can use: it is replaced by this one.
      config = {};
    }
    try {
      await this.saveJson("config.json", { ...config, archive: policy });
    } catch (error) {
      if (error?.code === "runtime_closed") throw error;
      throw runtimeError("not_saved", `config.json could not be written (${error.code || error.message}), so the archive's policy is as it was. Free the disk, then set it again.`);
    }
    this.archivePolicy = policy;
    this.archiveEnabled = policy.mode !== "off";
    await this.prune();
    return this.archiveStatus();
  }

  /**
   * trace.json, or nothing when it is not there. The trace is diagnostics: a
   * file that cannot be read never stops the runtime, as aamio-python reads
   * it. It is said, since the next record written replaces the file.
   */
  async loadTrace() {
    let bytes;
    try {
      bytes = await readFile(join(this.home, "trace.json"));
    } catch (error) {
      if (error.code !== "ENOENT") this.untraced(`trace.json could not be read (${error.code || error.message}), so the trace starts empty and the next record replaces the file.`);
      return {};
    }
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (text.trim() === "") return {};
      const value = JSON.parse(text);
      if (!isObject(value)) throw new Error("not a JSON object");
      return value;
    } catch (error) {
      this.untraced(`trace.json is not what a trace holds (${error.message}), so the trace starts empty and the next record replaces the file.`);
      return {};
    }
  }

  /**
   * What a process that stopped left in the outbox, settled by the rules
   * aamio-python uses, so a shared home says the same in both. A send in
   * flight may have landed: unknown. Work for a gate comes before the post, so
   * work that never finished was never sent: stopped, unless an earlier
   * attempt had already left. Each is said once, on this process's first read.
   */
  async settleInterrupted() {
    let changed = false;
    for (const entry of Object.values(this.outbox)) {
      if (!isObject(entry)) continue;
      // Written to the outbox and never handed to deliver, which counts the
      // attempt and writes the entry again before the post: nothing left this
      // machine. Called unknown, it was a message that may have arrived when it
      // never went (a review of 9 November 2026).
      if (entry.status === "sending" && !(Number(entry.attempts) > 0) && entry.posting !== true) {
        entry.status = "stopped";
        entry.note = "the process stopped after the message was written to the outbox and before it was sent, so nothing left this machine";
        changed = true;
      }
      if (["sending", "unknown", "refused", "delivered"].includes(entry.status) && entry.posting !== true) {
        entry.posting = true;
        changed = true;
      }
      if (entry.status === "sending") {
        entry.status = "unknown";
        entry.note = "the process stopped while this was in flight";
        changed = true;
      } else if (entry.status === "working") {
        entry.status = entry.posting ? "unknown" : "stopped";
        entry.note = entry.posting
          ? "the process stopped while a retry was doing its proof of work. An earlier attempt had already left this machine and its answer never came, so the outcome is still unknown"
          : "the process stopped before its proof of work was done, so nothing was sent";
        changed = true;
      }
      // An attempt left open before this process, by this version or an older
      // one, stays open: a stop or a refusal from now on settles a later
      // attempt, not that one. Asked of the outcome and not of the status: an
      // entry an older client wrote as refused, after an answer that proved
      // nothing, had no mark, and a 410 on its retry called a message that may
      // have landed refused, and not stored (a check of 12 November 2026).
      if (outboxOpen(entry) && entry.ever_open !== true) {
        entry.ever_open = true;
        changed = true;
      }
      if (entry.note && !entry.told && ["unknown", "stopped"].includes(entry.status)) {
        this.note(`send ${entry.id}`, entry.status, entry.status === "stopped"
          ? `the message to ${entry.w} was not sent: ${entry.note}. Send it again if it still matters.`
          : `the message to ${entry.w} may have arrived: ${entry.note}. Its outcome is open: do not compose a replacement.`);
        // Told when it is handed to someone, in attentionTaken: marked here, a
        // command that shows no notes lost it for good.
        this.untold.add(entry.id);
      }
    }
    if (!changed) return;
    try {
      await this.saveOutbox();
    } catch (error) {
      this.note("outbox", "not_saved", `the outbox could not be saved after settling what the last process left (${error.code || error.message}); it is settled again next time`);
    }
  }

  /**
   * A file of this home, private from its first byte, replaced in one step and only over bytes that reached the disk.
   * On Windows the replace is tried again for up to two seconds while another program holds the file for a moment.
   */
  async saveJson(name, value, written = null) {
    if (this.closed) throw runtimeError("runtime_closed", `${name} not written: this runtime has let go of ${this.home}`);
    const path = join(this.home, name);
    const temporary = join(this.home, `${name}.${randomUUID()}.tmp`);
    // written is the last word on the text: how effects.json gets back the numbers that were held as text.
    const text = written ? written(JSON.stringify(value, null, 2)) : JSON.stringify(value, null, 2);
    const handle = await open(temporary, "wx", 0o600);
    try {
      try {
        await handle.writeFile(text, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await replaceFile(temporary, path);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
    try {
      await this.syncFolder();
      this.unsynced.delete(name);
    } catch (error) {
      // The rename is done: every reader sees the new file, and this runtime
      // goes on with what it holds. Only that it outlives a power cut is not
      // known. Taken as a write that failed, a read handed nothing over while
      // the cursor on disk stood past the message, and after a restart the
      // message was never handed over at all (a review of 9 November 2026).
      if (!this.unsynced.has(name)) {
        this.unsynced.add(name);
        // What an older file coming back would mean is said for the file it is
        // true of: the cursor is in state.json, and no other file has one.
        this.note("files", "not_synced", `${name} was replaced, but the folder ${this.home} could not be synced (${error.code || error.message}). This runtime goes on with what it wrote. After a power cut an older ${name} could come back${name === "state.json" ? ", and what was read since would then be read again" : ""}.`);
      }
    }
  }

  /** After a rename the new name is on disk only when the folder is. Windows has no such call for a folder, and journals the rename. */
  async syncFolder() {
    if (process.platform === "win32") return;
    const folder = await open(this.home, constants.O_RDONLY);
    try {
      await folder.sync();
    } finally {
      await folder.close();
    }
  }

  saveState() {
    return this.saveJson("state.json", this.state);
  }

  saveOutbox() {
    return this.saveJson("outbox.json", this.outbox);
  }

  saveEffects() {
    return this.saveJson("effects.json", this.effects, (text) => numbersBack(text, this.effectsMark));
  }

  /**
   * Written when it changes. A trace that cannot be written costs the trace
   * and nothing else: the line that says so is given back, and null when the
   * file was written.
   */
  async saveTrace() {
    try {
      await this.saveJson("trace.json", this.traces);
      return null;
    } catch (error) {
      return this.untraced(`trace.json: ${error.code || error.name || "Error"}: ${error.message}`);
    }
  }

  async close() {
    if (this.closed || this.closing) return;
    // Set before the wait for the listener, so a second close meanwhile does nothing, as it did before there was a wait.
    this.closing = true;
    // No new sample of the local status from here on. Nothing of it is waited for yet: the listener and the transports
    // stop first, so a status file another program holds cannot keep them running.
    this.localMonitor?.halt();
    await this.stopPokes();
    this.closed = true;
    try {
      // What the carriers have queued goes out for a moment, and then the transports stop (B2).
      if (this.transports) await this.transports.drain();
    } finally {
      try {
        if (this.transports) await this.transports.stop();
      } finally {
        try {
          // The owner's last write, with the home still held: stopped is true when it is read, and never written
          // over a new owner's file.
          if (this.localMonitor) await this.localMonitor.close();
        } catch {
          // The last sample expires. Nothing of the status keeps the home from being let go of.
        } finally {
          this.released = true;
          await this.owner.release();
        }
      }
    }
  }

  // ---------------------------------------------------------- partners --

  get partners() {
    return this.partnersFile.filter((p) => isObject(p) && typeof p.name === "string" && typeof p.key === "string");
  }

  /**
   * The keys that signed a message this process read and verified, by its
   * hash. The same bytes may carry more than one. What this process checked
   * lives in its memory and not in state.json, so a message read by an
   * earlier process is not here. An observation the channel's allowlist kept
   * out is: a signature that checked is not a permission. An add-on is given
   * the key behind a message this way, and never a key from the conversation.
   */
  verifiedSigners(sha256) {
    const keys = [];
    for (const held of this.observed.values()) {
      for (const row of held.rows.values()) {
        if (row.sha256 === sha256 && row.verified === true && !keys.includes(row.from_key)) keys.push(row.from_key);
      }
    }
    return keys;
  }

  /**
   * The partner with this name: the one so named exactly, or the only one so
   * named apart from upper and lower case. Two of those, and no exact one, is
   * an error, never a guess: a guess seals the message to the wrong key.
   */
  partnerByName(name) {
    const partners = this.partners;
    const exact = partners.find((p) => p.name === String(name));
    if (exact) return exact;
    const folded = partners.filter((p) => p.name.toLowerCase() === String(name).toLowerCase());
    if (folded.length > 1) {
      throw runtimeError("ambiguous_partner", `${folded.length} partners are called ${name} apart from upper and lower case (${folded.map((p) => p.name).join(", ")}). Give the name exactly as it is in the address book, or the key.`);
    }
    return folded[0] ?? null;
  }

  partnerByKey(key) {
    return this.partners.find((p) => p.key === key) ?? null;
  }

  nameForKey(key) {
    return key ? this.partnerByKey(key)?.name ?? null : null;
  }

  partnerList() {
    return this.partners.map((p) => ({ name: p.name, key: p.key, hash_prefix: keyHash(p.key).slice(0, 8) }));
  }

  /** A partner into the address book, and into the inbox at once: an inbox that does not name the key is replaced by one that does. */
  async partnerAdd(name, key, trusted = false) {
    checkPartner(name, key);
    // trusted is a pairing's finish, whose name was held to the rule when the yes was said, perhaps by another runtime
    // whose letters are newer than this one's: it is not refused here after the other side has written its partner.
    if (!trusted && !this.partners.some((p) => p.name === name) && !isNewPartnerName(name)) throw runtimeError("invalid_name", NEW_PARTNER_NAME);
    const near = this.partners.find((p) => p.name !== name && p.name.toLowerCase() === name.toLowerCase() && p.key !== key);
    if (near) throw runtimeError("ambiguous_partner", `${near.name} is in the address book with another key, and ${name} differs from it only in upper and lower case, which would make a send by name a guess. Choose another name.`);
    // A new key for a name in the book, or a new name for a key, adds nobody and always goes.
    if (this.partners.length >= MAX_PARTNERS && this.partners.every((p) => p.name !== name && p.key !== key)) {
      throw runtimeError("partners_full", bookIsFull(this.partners.length, `${name} was not added`));
    }
    // The new book counts only once partners.json holds it. Put in place
    // first, a write that failed left this server sending to the new key and
    // opening its inbox to it, and the next start back on the old one (the
    // release check of 9 November 2026).
    const next = this.partnersFile.filter((p) => !(isObject(p) && (p.name === name || p.key === key)));
    next.push({ name, key });
    await this.savePartners(next);
    return this.inboxAfterChange(`partner ${name} was added`, { partner: name, key });
  }

  /**
   * A partner out of the address book, and out of the inbox at once, as
   * aamio-python and aamio-php do it. Forgetting the name is not a
   * revocation: the service takes the removed key's writes to the old address
   * until that thread expires. So a new inbox opens without the key, and the
   * one that named it is read until it expires for the partners still in the
   * book, who may not have the new address yet, while what the removed key
   * writes there is not handed over. Once the last partner is gone the
   * new inbox takes signed writes from any key rather than unsigned writes
   * from anyone at an address the partners were given. The name finds the
   * partner the way a send does, apart from upper and lower case when only
   * one is so named.
   */
  async partnerRemove(name) {
    // A key or a name, as a send takes them: the refusal of an ambiguous name
    // says to give the key, and partner remove did not take one.
    const known = isKey(String(name)) ? this.partnerByKey(String(name)) : this.partnerByName(name);
    if (known === null) return { partner: String(name), known: false, inbox: this.channel("inbox")?.w ?? null };
    // The book counts only once partners.json holds it, as with partnerAdd.
    const next = this.partnersFile.filter((p) => !(isObject(p) && p.name === known.name));
    await this.savePartners(next);
    // The bindings go with the partner. A transport takes nothing from a key
    // that is not in the book whatever the file says, so one left behind, as
    // by another runtime that removed the partner, opens nothing.
    try {
      this.transportService().config.unbind(known.key);
    } catch {
      // Not bound, or a file that cannot be read: nothing is taken from the key either way.
    }
    return this.inboxAfterChange(`partner ${known.name} was removed`, { partner: known.name, known: true });
  }

  /**
   * Writes the address book, and only then holds it. One that cannot be
   * written is said as not_saved, with the book as it was: the command line
   * said only that it could not complete the command.
   */
  async savePartners(next) {
    try {
      await this.saveJson("partners.json", next);
    } catch (error) {
      if (error?.code === "runtime_closed") throw error;
      throw runtimeError("not_saved", `partners.json could not be written (${error.code || error.message}), so the address book is as it was. Free the disk, or give this user write access to ${this.home}, then do it again.`);
    }
    this.partnersFile = next;
  }

  // ------------------------------------------------------------ scopes --
  //
  // A scope keeps board posts unlisted for a group. Each has a name here, and
  // the name is all a caller passes or sees. The key stays in scopes.json, and
  // scopeShare hands it to a partner sealed. Unlisted is not private.

  /** Writes the scopes, and only then holds them: a save that fails changes nothing. */
  async saveScopes(scopes, aside = this.scopesAside) {
    await this.saveJson("scopes.json", [...scopes, ...aside]);
    this.scopes = scopes;
    this.scopesAside = aside;
  }

  /** The same for a caller that asked for the change: what went wrong, that nothing changed, and what to do. */
  async keepScopes(scopes, aside, unchanged) {
    try {
      await this.saveScopes(scopes, aside);
    } catch (error) {
      if (error?.code === "runtime_closed") throw error;
      throw runtimeError("not_saved", `scopes.json could not be written (${error.code || error.message}), so ${unchanged}. ${this.writeAdvice(error)}`);
    }
  }

  /** What to do after a write that failed, by what failed. It said to free the disk also when the home could not be
   * written for want of access (a review of 30 November 2026), as aamio-python and aamio-php now say too. */
  writeAdvice(error) {
    if (error?.code === "ENOSPC" || error?.code === "EDQUOT") return "Free the disk, then do it again.";
    if (["EACCES", "EPERM", "EROFS"].includes(error?.code)) return `Give this user write access to ${this.home}, then do it again.`;
    return `Check that ${this.home} can be written, then do it again.`;
  }

  /** The scope with this name, apart from upper and lower case. Throws unknown_scope. */
  scopeNamed(name) {
    const entry = scopeCalled(this.scopes, name);
    if (entry === null) throw runtimeError("unknown_scope", `no scope called ${name} here. The scope list shows the ones this runtime holds`);
    return entry;
  }

  scopeList() {
    return this.scopes.map(scopeView);
  }

  /**
   * A new scope, its key from the system's secure generator. The key stays here.
   *
   * made_here says the scope was made in this home, as only such a scope has its card signed (scopeCard). Earlier
   * versions keep the field as it is, and a scope added from elsewhere never has it.
   */
  async scopeNew(name) {
    checkScopeName(name);
    if (scopeCalled(this.scopes, name) !== null) throw runtimeError("scope_exists", `there is a scope called ${name} already`);
    const key = newScopeKey();
    const entry = { name, key, address: scopeAddress(key), made_here: true };
    await this.keepScopes([...this.scopes, entry], undefined, `scope ${name} was not made`);
    return scopeView(entry);
  }

  /**
   * The signed card of a scope made in this home, and its proof, for aamio-qrcast to show and aamio-earshot to play.
   *
   * Everything on the card is this home's own: the scope's write address, this home's public key, an end, and for each
   * medium asked for where this machine's transport for it says it is reached (node-cards.js). Nothing else is ever
   * signed, so a caller over MCP cannot have the key vouch for an address or a route of somebody else's.
   */
  async scopeCard(scope, { name = null, validFor = null, via = null, once = false } = {}) {
    if (typeof once !== "boolean") throw runtimeError("invalid_once", "once is true or false: whether the scope is a door for this one invitation");
    const entry = this.scopeNamed(scope);
    if (!entry.key || entry.made_here !== true) {
      throw runtimeError("scope_not_made_here", `only a scope made in this home has its card signed, and ${entry.name} was added here, or made before scope new kept `
        + "that it was. Make one with aamio scope new NAME (aamio_scope_new) and sign that one's card");
    }
    // A door that stays is not made a door for one invitation: the first pairing through it would take it out of the
    // home, with its key. A scope that is one already gets a card more, and the later end counts.
    if (once && !Number.isInteger(entry.once) && (await this.pokes.alone(() => this.pokes.state())).doors.includes(entry.name)) {
      throw runtimeError("scope_is_a_door", `${entry.name} is a door already, one that stays, and a door for one invitation is taken out of this home, with its key, when the invitation is over. `
        + "Make a scope for the invitation with aamio scope new NAME (aamio_scope_new), and its card with aamio scope card NAME --once");
    }
    if (name !== null && name !== undefined && name !== "" && (typeof name !== "string" || !cards.NAME.test(name))) {
      throw runtimeError("invalid_name", "the card's name is a hint the readers may keep the scope under: 1 to 32 letters, digits, dots, underscores and "
        + "dashes, starting with a letter or a digit. It can be left out");
    }
    const seconds = validFor ?? cards.VALID_FOR_DEFAULT;
    if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < cards.VALID_FOR_MIN || seconds > cards.VALID_FOR_MAX) {
      throw runtimeError("invalid_valid_for", `valid_for is how many seconds the signed card is good: ${cards.VALID_FOR_MIN} to ${cards.VALID_FOR_MAX}, ${cards.VALID_FOR_DEFAULT} if left out. A signed card always has an `
        + "end, as anyone can show a copy of it until then");
    }
    let asked;
    try {
      asked = cards.media(via);
    } catch (error) {
      if (!(error instanceof cards.CardRefused)) throw error;
      throw runtimeError("invalid_via", error.message);
    }
    let entries = null;
    if (asked !== null) {
      // What the transports say, as an add-on that needs media and here is given it: which media this machine has, and
      // where each is reached.
      const service = this.transportService();
      const mediaHere = await service.mediaForAddons();
      const here = await service.hereForAddons();
      try {
        entries = cards.routes(asked, mediaHere, here);
      } catch (error) {
        if (!(error instanceof cards.NotHere)) throw error;
        throw runtimeError("medium_not_here", `no transport enabled here carries ${error.medium}, so the card cannot say where you are reached on it. aamio transport `
          + "list shows the transports this machine has");
      }
    }
    const expires = Math.floor(this.now()) + seconds;
    const text = cards.text(entry.address, this.keys.public, expires, name || null, entries);
    if (text.length > cards.MAX_BYTES) {
      throw runtimeError("card_too_long", `the card would be ${text.length} bytes, and a card is at most ${cards.MAX_BYTES}, as one sound carries: shorten the name or leave it out, `
        + "or name fewer media");
    }
    const made = { scope: entry.name, card: text, proof: cards.proof(this.keys, text), key: this.keys.public, bytes: text.length, expires_at: expires };
    once = once || Number.isInteger(this.scopeNamed(scope).once);
    if (once) {
      // A card for a scope made for one invitation is a card for that invitation too, so its end counts, and the door
      // is made first: a stop between the two leaves a door that stays, never a scope marked to go with its key and no
      // card given (a review of 12 December 2026).
      await this.pokes.setDoor(entry.name, true);
      const held = this.scopeNamed(scope);
      // The latest end of the cards made for it: the door is read until no poke sent with any of them is left.
      const until = Number.isInteger(held.once) ? Math.max(expires, held.once) : expires;
      await this.keepScopes(this.scopes.map((one) => (one === held ? { ...one, once: until } : one)), this.scopesAside,
        `the scope ${held.name} was not marked for one invitation, and no card was made. It is a door now: aamio poke door ${held.name} --off takes that back`);
      made.once = true;
      made.door_until = until + DOOR_ONCE_GRACE;
    }
    return {
      ...made,
      note: "Signed with this home's key. Show both with aamio addon qrcast show-signed CARD PROOF, or play them with aamio addon earshot "
        + "broadcast-signed CARD PROOF (aamio_addon_qrcast_show_signed and aamio_addon_earshot_broadcast_signed over MCP). "
        + "A reader that checks sees that whoever holds this key made this card, and not whose key it is: the partner list or Domain Keys says that. Anyone can show a copy until it ends, and the scope's address does "
        + "not end, so use a new scope for the next room or occasion."
        + (once ? " The scope is a door for this one invitation: every need in it is a poke for you, and it is taken out of this home, with its key, "
          + "when a pairing has been done through it, or an hour after the card has ended." : ""),
    };
  }

  /** A scope made elsewhere: the key, to read and post, or the address, to post only. */
  async scopeAdd(name, { key = null, address = null } = {}) {
    const [held, keep] = scopeAddPlan(this.scopes, name, key ?? null, address ?? null);
    if (keep !== null) await this.keepScopes(keep, undefined, `scope ${name} was not kept`);
    return scopeView(held);
  }

  /**
   * Removes a scope, and remembers the invitations it came from in the same
   * write. The cursor and the hashes of what was read live in state.json and
   * the scope in scopes.json: an invitation that comes again as a message
   * never seen, after a state.json that could not be written, would bring a
   * removed scope back. Remembered here, the same one read again keeps
   * nothing. A new invitation is another message, and is taken.
   */
  async scopeRemove(name) {
    const entry = this.scopeNamed(name);
    const [scopes, aside] = scopeRemovePlan(this.scopes, this.scopesAside, entry);
    await this.keepScopes(scopes, aside, `scope ${entry.name} is still held`);
    return { removed: entry.name };
  }

  /** The key itself, for a person to pass on by hand. The local server never calls this. */
  scopeKey(name) {
    const entry = this.scopeNamed(name);
    if (!entry.key) throw runtimeError("scope_write_only", `scope ${entry.name} is held to post only, so there is no key here`);
    return { name: entry.name, key: entry.key, address: entry.address };
  }

  /**
   * Hands a scope to a partner in a sealed message. read gives the key, write
   * only the address. Only to a partner in the address book, by name or key:
   * an address is learned from the board and from messages, so it can be
   * anyone's, and the key would be sealed to whoever it was learned from. A
   * post asking for a scope would get it.
   */
  async scopeShare(name, to, access) {
    const entry = this.scopeNamed(name);
    checkAccess(access);
    if (access === "read" && !entry.key) throw runtimeError("scope_write_only", `scope ${entry.name} is held to post only, so it can only be shared with access write`);
    const partner = isKey(String(to)) ? this.partnerByKey(to) : this.partnerByName(to);
    if (!partner) throw runtimeError("unknown_partner", "a scope is shared only with a partner in your address book, by name. Never with an address, which can be anyone's");
    const share = access === "read" ? { name: entry.name, key: entry.key } : { name: entry.name, address: entry.address };
    // A partner bound to a transport gets it there, as every message to it
    // goes, and never over HTTPS instead. Under a readable profile it does not
    // go at all: everyone who hears the medium would read the key, and the
    // partner's runtime takes a scope only when it comes sealed.
    const bound = this.#boundPartner(partner.key);
    if (bound && this.transportService().profileFor(new Uint8Array(Buffer.from(bound.key, "base64url"))).mode !== "sealed") {
      throw runtimeError("scope_needs_sealed", `${bound.name} is bound to a transport under a readable profile, and a scope is only shared sealed: everyone who hears the medium would read it, and ${bound.name}'s aamio takes a scope only when it comes sealed. Bind ${bound.name} under a sealed profile first: aamio transport unbind, then aamio transport bind`);
    }
    // By the key, so the partner chosen stays chosen. The envelope is sealed
    // to it, and the outbox and the trace keep the envelope and the names of
    // the fields: the scope's key is in neither in the clear. The archive
    // keeps what was shared and with whom, never the key, over a transport
    // as over HTTPS.
    const sent = await this.send(partner.key, { text: `Scope ${entry.name}, shared to ${access === "read" ? "read and post" : "post only"}.`, data: { aamio_scope: share }, archivedData: { aamio_scope: { name: entry.name, access } } });
    return { ...sent, scope: entry.name, access };
  }

  /** What an invitation is known by: the hash of its bytes and its signer, as seen_from records it, or null. */
  shareRecord(entry) {
    return typeof entry.sha256 === "string" && HASH.test(entry.sha256) ? seenRecord(entry.sha256, entry.from_key) : null;
  }

  /**
   * A scope in an incoming message, before the message is weighed, and before
   * anyone reads it. The key is taken out of the message whatever becomes of
   * the share, and aamio_scope is replaced wherever it sits and whatever it
   * holds, so whoever reads the message never sees a key in it.
   *
   * A share is taken only when it came sealed and verified from a partner in
   * the address book, in a message not seen before, and not from an
   * invitation whose scope was removed since. Nothing is kept here. What
   * taking it would write is given back, or null when nothing is to be taken,
   * and the message carries the longer of the two forms the share can end in,
   * kept or not saved: a message has to be the size it was weighed at.
   *
   * With apply false nothing is to be taken whatever the message says, and
   * the key still comes out: for a message that came over a transport from a
   * key that has since left the address book, which goes to the archive.
   */
  scopeSharePlan(entry, { apply = true } = {}) {
    const body = entry.body;
    if (!isObject(body)) return null;
    if ("aamio_scope" in body) body.aamio_scope = { kept: false, note: "not kept: a scope is shared in data.aamio_scope" };
    const data = body.data;
    if (!isObject(data) || !("aamio_scope" in data)) return null;
    const share = data.aamio_scope;
    if (!isObject(share)) {
      data.aamio_scope = { kept: false, note: "not kept: data.aamio_scope is an object with name, and key or address" };
      return null;
    }
    const key = share.key ?? null;
    const view = { shared_as: typeof share.name === "string" ? share.name : null, can_read: key !== null, kept: false };
    const partner = entry.from_key ? this.partnerByKey(entry.from_key) : null;
    const invitation = this.shareRecord(entry);
    let why = null;
    if (!apply) {
      why = "not kept: the key that signed it left the address book while the message was being read, so nothing from it is taken";
    } else if (!(entry.verified && entry.encrypted && entry.known_contact && partner !== null)) {
      why = "not kept: a scope is only taken when it comes sealed from a partner in your address book";
    } else if (entry.replay) {
      why = "not kept again: this message arrived before, and a scope removed since stays removed";
    } else if (entry.replay_unknown) {
      why = "not kept: these bytes arrived here before, recorded by an earlier version without who sent them, so this may be that message again, and a scope removed since stays removed";
    } else if (invitation !== null && removedShares(this.scopesAside).has(invitation)) {
      why = "not kept again: this invitation was taken here before, and its scope was removed since. A scope removed stays removed: ask for it to be shared again";
    }
    if (why !== null) {
      data.aamio_scope = { ...view, note: why };
      return null;
    }
    let held;
    let keep;
    let plain;
    try {
      const local = sharedScopeName(partner, share.name);
      [held, keep] = scopeAddPlan(this.scopes, local, key, key !== null ? null : share.address ?? null);
      // Held already: nothing but the record of this invitation to write.
      plain = keep === null;
      // The invitation goes with the scope, in the same write, so that
      // removing the scope can remember it.
      if (invitation !== null && !takenFrom(held).includes(invitation)) {
        const before = held;
        held = { ...before, taken_from: [...takenFrom(before), invitation] };
        keep = (keep ?? this.scopes).map((scope) => (scope === before ? held : scope));
      }
    } catch (error) {
      // This share alone. The rest of the messages are handed over either way.
      data.aamio_scope = { ...view, note: `not kept: ${error.message}` };
      return null;
    }
    const shown = { ...view, ...scopeView(held), kept: true };
    const unsaved = { ...view, note: SCOPE_NOT_SAVED };
    data.aamio_scope = longerForm(shown, unsaved);
    return { data, held, keep, plain, shown, unsaved, shared: share.name };
  }

  /**
   * The share of a message that is taken: scopes.json is written, and the
   * message says kept, or it could not be, and the message says so in the form
   * it was weighed at while attention says why. Written before the cursor is:
   * a process that stops between the two reads the message again and finds
   * the scope held, where the other order would have passed the message by
   * with the scope not kept and nothing said.
   */
  async scopeShareTake(entry, plan, said) {
    try {
      if (plan.keep !== null) await this.saveScopes(plan.keep);
      plan.data.aamio_scope = plan.shown;
    } catch (error) {
      const how = `${error.code || error.name}: ${error.message}`;
      if (plan.plain) {
        // Held from before, and shown as it is held: only the record of this
        // invitation was not written, and that is said where a reader looks.
        plan.data.aamio_scope = plan.shown;
        said.push(["scope_share_not_recorded", `message ${entry.seq} shared scope ${plan.shared}, which is held here already as ${plan.held.name}, and the invitation could not be recorded with it in scopes.json: ${how}. The scope stays as it is. Removing it will not remember this invitation, so the same message read again after that would bring the scope back.`]);
        return;
      }
      plan.data.aamio_scope = plan.unsaved;
      said.push(["scope_not_saved", `message ${entry.seq} shared scope ${plan.shared}, and scopes.json could not be written: ${how}. The scope is not kept.`]);
    }
  }

  // ------------------------------------------------------------- inbox --

  channel(label) {
    return this.state.channels.find((c) => isObject(c) && c.label === label) ?? null;
  }

  /** base, or base with a number after it, whichever no channel has: an older generation keeps its records under it. */
  freeLabel(base) {
    let label = base;
    for (let suffix = 1; this.channel(label); suffix++) label = `${base}-${suffix}`;
    return label;
  }

  wantedAllow() {
    const partners = this.partners;
    return partners.length ? partners.map((p) => p.key) : null;
  }

  inboxMatches(inbox, wanted) {
    const allow = inbox.allow || [];
    if (wanted === null) return allow.length === 0 || (allow.length === 1 && allow[0] === "*");
    return JSON.stringify([...allow].sort()) === JSON.stringify([...wanted].sort());
  }

  async inboxAfterChange(reason, outcome) {
    const inbox = this.channel("inbox");
    if (inbox === null) return { ...outcome, inbox: null, rotated: false };
    if (this.inboxMatches(inbox, this.wantedAllow())) return { ...outcome, inbox: inbox.w, rotated: false, expire_at: inbox.expire_at };
    return { ...outcome, ...(await this.rotateInbox(reason, { caller: true })) };
  }

  note(where, state, what, w = null) {
    this.attention.push({ channel: where, w, state, what, at: Math.floor(this.now()) });
  }

  /**
   * What the reads since the last call could not do, once, and then cleared.
   * What a stopped process left in the outbox counts as said here, when it is
   * handed to someone, and is written down as told. A save that fails says it
   * again after the next start, which is the safe side.
   */
  async attentionTaken() {
    const taken = this.attention;
    this.attention = [];
    if (this.untold.size) {
      for (const id of this.untold) if (isObject(this.outbox[id])) this.outbox[id].told = true;
      this.untold.clear();
      await this.saveOutbox().catch(() => {});
    }
    return taken;
  }

  /** A new inbox with the address book as it is now. The old one is kept under another label, and marked muted when it names a key no longer there. */
  async rotateInbox(reason, { caller = false } = {}) {
    const old = this.channel("inbox");
    const held = Boolean(old) && !old.gone && old.expire_at > this.now();
    let wanted = this.wantedAllow();
    // The last partner is gone: signed only, rather than open to anyone at an address the partners had.
    if (wanted === null && old && (old.allow || []).length) wanted = ["*"];
    let thread;
    try {
      thread = await this.client.open({ ttl: INBOX_TTL, allow: wanted ?? undefined });
    } catch (error) {
      let why = `${error.status ?? 0} ${JSON.stringify(error.body ?? error.message)}`;
      if (error.status === 400 && wanted !== null && wanted.length > MAX_PARTNERS) {
        // A book from before the limit, or filled by another program: the service's own words name a list the owner has not seen.
        why = `the address book holds ${wanted.length} partners, and an inbox names at most ${MAX_PARTNERS}. Take out those you no longer need with aamio partner remove NAME`;
      }
      const what = held ? `the inbox could not be opened again after ${reason}: ${why}. The old inbox stays in use with its old list.`
        : `the inbox could not be opened: ${why}. There is none until it can be.`;
      this.note("inbox", "rotation_failed", what, old?.w ?? null);
      return { rotated: false, inbox: old?.w ?? null, error: what };
    }
    // The new inbox, and what it changes in the older ones, count only once
    // state.json holds them. Kept when the save failed, the next read published
    // an address whose read key this home did not have after a restart, and a
    // partner wrote where nobody could read (a review of 9 November 2026).
    const before = this.state.channels.map((channel) => (isObject(channel) ? [channel, channel.label, channel.muted] : null));
    const noted = this.attention.length;
    if (old) old.label = this.freeLabel(`inbox-${old.expire_at}`);
    const inbox = { label: "inbox", read_key: thread.id, w: thread.w, expire_at: thread.expireAt, allow: wanted ?? [], after: 0, created_at: null, instance: null, gone: false, muted: false, seen: [], seen_from: [] };
    this.state.channels.push(inbox);
    const muted = this.muteGenerations(reason);
    const saidOfMuting = this.attention.length - noted;
    try {
      await this.saveState();
    } catch (error) {
      this.state.channels = this.state.channels.filter((channel) => channel !== inbox);
      for (const kept of before) {
        if (kept) [kept[0].label, kept[0].muted] = [kept[1], kept[2]];
      }
      // What the muting said is taken back with it, and nothing else: a
      // transport may have said something of its own while the save was out.
      this.attention.splice(noted, saidOfMuting);
      const what = `the inbox opened again after ${reason} could not be written down (${error.code || error.message}), so it is not used: a partner would write where this home cannot read after a restart. ${held ? "The old inbox stays in use with its old list." : "There is no inbox until state.json can be written."}`;
      this.note("inbox", "rotation_failed", what, old?.w ?? null);
      return { rotated: false, inbox: old?.w ?? null, error: what };
    }
    const outcome = { rotated: true, inbox: inbox.w, allow: inbox.allow.map((key) => this.nameForKey(key) ?? key), expire_at: inbox.expire_at };
    if (old) outcome.old_inbox = { w: old.w, muted: old.muted, until: old.expire_at };
    if (old && !old.muted && !(old.allow || []).length && inbox.allow.length) {
      // Said where it is seen: in the answer of the call that changed the book,
      // since partner add on the command line is a process of its own, and its
      // notes were gone before the next read (the release check of 9 November
      // 2026); in the notes of the read that renewed it otherwise.
      const who = inbox.allow.includes("*") ? "any signed key" : `the ${inbox.allow.length} key(s) in the address book`;
      const what = `inbox ${old.w} was open to anyone, signed or not, and is still read until ${old.expire_at}: whoever has that address can write there until then. After ${reason} the new inbox ${inbox.w} takes writes from ${who} only.`;
      outcome.old_inbox.open = true;
      if (caller) outcome.old_inbox.note = what;
      else this.note(old.label, "open", what, old.w);
    }
    if (muted.length) outcome.muted = muted;
    HEARD.set(inbox, this.now());
    outcome.presence = await this.publishPresence(true);
    return outcome;
  }

  /**
   * Every older inbox that names a key no longer in the address book is marked
   * muted. It is still read until it expires: what the partners still in the
   * book write there is handed over, and what a removed key writes there is
   * not. Read no more, a partner that had not yet learned the new address
   * wrote where nobody read (a check of 12 November 2026). It is this side's
   * delivery stopping for that key, not a revocation.
   */
  muteGenerations(reason) {
    const partners = new Set(this.partners.map((p) => p.key));
    const muted = [];
    for (const channel of this.state.channels) {
      if (!isObject(channel) || channel.label === "inbox" || channel.muted || !String(channel.label).startsWith("inbox")) continue;
      const gone = (channel.allow || []).filter((key) => key !== "*" && !partners.has(key));
      if (!gone.length) continue;
      channel.muted = true;
      muted.push(channel.w);
      this.note(channel.label, "muted", `inbox ${channel.w} names ${gone.length} key(s) no longer in the address book after ${reason}. They can still write there until ${channel.expire_at}, and what they write is not handed over; what the partners still in the book write there is read until then.`, channel.w);
    }
    return muted;
  }

  /**
   * Whether a message on this channel is signed by a key that has left the
   * address book: on an inbox that named the key, which is read on for the
   * partners still in the book. Judged message by message against the book
   * as it is, so a key taken back in is read again.
   */
  leftTheBook(channel, key) {
    if (!isObject(channel) || typeof key !== "string" || !String(channel.label).startsWith("inbox")) return false;
    const allow = channel.allow || [];
    if (allow.includes("*") || !allow.includes(key)) return false;
    return !this.partners.some((p) => p.key === key);
  }

  /** The inbox, opened again when it is gone, about to expire, or no longer matches the address book. */
  async ensureInbox() {
    const inbox = this.channel("inbox");
    const usable = inbox !== null && inbox.expire_at - this.now() > RENEW_BEFORE && !inbox.gone;
    if (usable && this.inboxMatches(inbox, this.wantedAllow())) return inbox;
    const reason = usable ? "the address book changed" : inbox !== null && inbox.gone ? "the inbox was gone" : "renewal";
    const outcome = await this.rotateInbox(reason);
    if (outcome.rotated) return this.channel("inbox");
    if (inbox === null || inbox.gone || inbox.expire_at <= this.now()) throw runtimeError("inbox_unavailable", `could not open inbox: ${outcome.error}`);
    return inbox;
  }

  /**
   * The new inbox, once a read has found that the one in use is gone; null when it is there. It is opened in the read
   * that found it out: the presence published before it names the old address, and a partner whose client asks whether
   * an inbox is open sends nothing there. When no new one can be opened attention says so, and what the read has is
   * handed over.
   */
  async inboxAgain() {
    const inbox = this.channel("inbox");
    if (!inbox?.gone) return null;
    const noted = this.attention.length;
    const said = this.attention.some((note) => note.state === "rotation_failed" && note.w === inbox.w);
    try {
      return await this.ensureInbox();
    } catch (error) {
      if (error?.code === "runtime_closed") throw error;
      // A read that waited tries twice, and says it once.
      if (said) this.attention = this.attention.filter((note, at) => at < noted || note.state !== "rotation_failed");
      return null;
    }
  }

  /**
   * Whether the service still has this thread, asked before its address is given to somebody to write to. The service
   * has no threads when its machine has been started again, and a client that asks whether an inbox is open sends no
   * answer to one that is gone. It is not asked when it said within the last minute that the thread is there, and an
   * answer that says nothing changes nothing. One that is gone is marked, so another is opened in its place.
   */
  async isThere(channel) {
    if (this.now() - (HEARD.get(channel) ?? -Infinity) < PRESENCE_REFRESH) return true;
    // Forgotten first: the time left is then known only when the service says it now.
    this.client.forgetGate(channel.w);
    if ((await this.client.gateNow(channel.w)).gone) {
      this.threadGone(channel);
      return false;
    }
    if (this.client.secondsLeft(channel.w) !== null) HEARD.set(channel, this.now());
    return true;
  }

  /** The inbox as an address somebody is asked to write to: a new one when the service no longer has the old. */
  async inboxToGive() {
    const inbox = await this.ensureInbox();
    // Presence is about to say it again, for two minutes. What the service said of it up to a minute ago is too old for that.
    if (this.presenceDue()) HEARD.delete(inbox);
    return (await this.isThere(inbox)) ? inbox : this.ensureInbox();
  }

  /**
   * What a server does while nobody asks it for anything: the inbox renewed before it runs out, and presence published
   * again. It reads nothing then, so before partners are pointed at the inbox it is asked whether it is there.
   */
  async keepReachable() {
    if (this.channel("inbox") === null) return;
    await (this.presenceDue() ? this.inboxToGive() : this.ensureInbox());
    await this.publishPresence();
  }

  /** Whether presence is to be published again: it was a minute ago, or it failed and the wait after that is over. */
  presenceDue() {
    const now = this.now();
    return now - this.presenceAt >= PRESENCE_REFRESH || (this.presenceFailed && now >= this.presenceRetryAt);
  }

  /** Where this runtime can be reached, for PRESENCE_TTL seconds. A failure is said, and tried again after a wait that doubles. */
  async publishPresence(force = false) {
    const now = this.now();
    if (!force && !this.presenceDue()) return null;
    const inbox = this.channel("inbox");
    if (inbox === null) return null;
    this.presenceAt = now;
    try {
      await this.client.presence.publish({ w: inbox.w, tags: this.state.tags.slice(0, 8), ttl: PRESENCE_TTL });
    } catch (error) {
      this.presenceBackoff = Math.min(PRESENCE_REFRESH, Math.max(2, 2 * (this.presenceBackoff || 0)));
      this.presenceRetryAt = now + this.presenceBackoff;
      this.presenceFailed = true;
      this.note("presence", "presence_failed", `presence for inbox ${inbox.w} could not be published: ${error.status ?? 0}. A partner who looks you up is sent to the address published before, while that record lives. The next try is in ${this.presenceBackoff} seconds.`, inbox.w);
      return false;
    }
    this.presenceFailed = false;
    this.presenceOkAt = now;
    this.presenceBackoff = 0;
    return true;
  }

  whoami() {
    const inbox = this.channel("inbox");
    return { key: this.keys.public, hash: this.keys.hash, hash_prefix: this.keys.hash.slice(0, 8), inbox: inbox?.w ?? null, inbox_expires_at: inbox?.expire_at ?? null, host: this.host, tags: this.state.tags };
  }

  // ------------------------------------------------------------ lookup --

  /**
   * Which partners are reachable now, and where. Each address found is bound to
   * its key, so a send can be sealed to it. A name is chosen as a send chooses
   * it: exactly, or apart from case when only one partner is so named. Matched
   * without regard to case, ADA brought Ada back as well, first, and a caller
   * that took the first address answered the wrong partner (a review of 9
   * November 2026). A name that is nobody's is said in unknown.
   */
  async lookup(names = null, wait = 0) {
    if (!names?.length) return this.lookupPartners(this.partners, wait);
    const partners = [];
    const unknown = [];
    for (const name of names) {
      const partner = this.partnerByName(name);
      if (partner === null) unknown.push(String(name));
      else if (!partners.some((p) => p.key === partner.key)) partners.push(partner);
    }
    const result = partners.length ? await this.lookupPartners(partners, wait) : { online: [], offline: [], error: "no partners to look up" };
    if (unknown.length) result.unknown = unknown;
    return result;
  }

  async lookupPartners(partners, wait = 0) {
    if (!partners.length) return { online: [], offline: [], error: "no partners to look up" };
    let matches;
    try {
      matches = await this.client.presence.lookup(partners.map((p) => p.key), { wait });
    } catch (error) {
      return { online: [], offline: partners.map((p) => p.name), error: `lookup failed: ${error.status ?? 0} ${JSON.stringify(error.body ?? error.message)}` };
    }
    const online = [];
    // Only the partners asked for: a record of another partner whose hash shares the prefix is not an answer.
    const asked = new Set(partners.map((p) => p.key));
    for (const match of matches) {
      const partner = this.partnerByKey(match.key);
      if (!partner || !asked.has(partner.key) || typeof match.w !== "string" || !ADDRESS.test(match.w)) continue;
      this.state.peers[match.w] = partner.key;
      online.push({ name: partner.name, key: partner.key, w: match.w, tags: match.tags ?? [], expires_at: match.expire_at ?? null });
    }
    await this.saveState();
    const found = new Set(online.map((o) => o.name));
    return { online, offline: partners.filter((p) => !found.has(p.name)).map((p) => p.name) };
  }

  /** The address one partner is at now, from presence: only a record of that partner's own key counts. */
  async addressFor(partner) {
    const result = await this.lookupPartners([partner]);
    const entry = result.online.find((o) => o.key === partner.key);
    if (!entry) throw runtimeError("partner_offline", await this.#offlineSaid(partner, result.error));
    return entry.w;
  }

  /**
   * Why a partner was not found over the internet, and the way over a transport when one is enabled here and the partner
   * is bound to none. A field test over sound, Bluetooth, QR and LoRa on 22 November 2026 sent to a device in earshot that
   * was bound to no transport, and heard only that it was not online. The same as aamio-python and aamio-php.
   */
  async #offlineSaid(partner, failed) {
    const name = partner.name;
    const said = `${name} is not online right now${failed ? ": " + failed : ""}`;
    let enabled;
    let bound;
    try {
      enabled = [...(await this.transportService().manifests()).keys()];
      bound = this.#boundPartner(partner.key) !== null;
    } catch {
      // The advice never stands in the way of the refusal it is added to.
      return said;
    }
    if (enabled.length === 0 || bound) return said;
    const unbound = `${said}. ${name} is bound to no transport, so it was only looked up over the internet`;
    const [word, by] = BARE_NAME.test(name) ? [name, ""] : [partner.key, ", naming the partner by its key"];
    if (enabled.length === 1) return `${unbound}. To reach ${name} over ${enabled[0]}, which is enabled here${by}: aamio transport bind ${word} ${enabled[0]}`;
    return `${unbound}. To reach ${name} over one of the transports enabled here, ${enabled.join(", ")}${by}: aamio transport bind ${word} NAME`;
  }

  /**
   * Where a message for to goes and the key it is sealed to. to is a partner's
   * key or name, reached where presence says, or a write address whose key
   * this runtime knows. The partner chosen stays chosen: a key given is never
   * turned into a name and back.
   */
  async recipient(to) {
    if (typeof to === "string" && ADDRESS.test(to)) {
      const key = this.state.peers[to];
      if (!key) {
        throw runtimeError("unknown_address", `no key known for address ${to}. A runtime learns whose an address is from presence, or from reply_to in a verified message; one pasted into text binds nothing. Send to the partner by name, or answer a message at its reply_to. A post on the board is answered with board answer POST_ID, aamio_board_answer over MCP, which seals to the key that signed it. If its owner holds no key, as an inbox opened through the hosted endpoint at aamio.at, write to it readable: signed and not sealed, so the service can read it (readable over MCP, --readable on the command line).`);
      }
      return { w: to, key, partner: null };
    }
    const partner = isKey(String(to)) ? this.partnerByKey(to) : this.partnerByName(to);
    if (!partner) throw runtimeError("unknown_partner", isKey(String(to)) ? "key is not in partners" : `unknown partner: ${to}`);
    return { w: await this.addressFor(partner), key: partner.key, partner };
  }

  // -------------------------------------------------------------- send --

  /**
   * One message, signed and sealed to the recipient, written to the outbox before it goes.
   *
   * readable sends to a write address whose owner holds no key this runtime knows, as an inbox opened through the
   * hosted endpoint at aamio.at: signed and not sealed, so the service can read it, and so can whoever holds the
   * inbox's read key. It is the user's choice, never the default. A readable message that carries something this home
   * holds that reads, a scope's key, the read key of one of its threads or its private key, is not stored or sent,
   * unless allowSecret says the user wants exactly that.
   */
  async send(to, { text = null, data = null, re = null, archivedData = null, readable = false, allowSecret = false } = {}) {
    checkRe(re);
    refusePairStep(data);
    if (typeof readable !== "boolean" || typeof allowSecret !== "boolean") throw runtimeError("invalid_arguments", "readable and allowSecret are true or false");
    // A partner bound to a transport goes over it, and never over HTTPS instead.
    const bound = this.#boundPartner(to);
    if (bound) {
      if (readable) throw runtimeError("readable_with_key", `${bound.name} is a partner, and what goes to a partner is sealed to their key. Leave readable out: it is for an inbox whose owner holds no key, as one opened through the hosted endpoint at aamio.at`);
      return this.#sendCarried(bound, { text, data, re, archivedData });
    }
    const target = readable ? { w: this.#readableAddress(to), key: null, partner: null } : await this.recipient(to);
    return this.sendTo(target, { text, data, re, archivedData, allowSecret });
  }

  /**
   * One message written to w: sealed to key, or readable when key is null. partner is the one presence is asked again
   * for when that address has gone, and null for an address given as it is, as a contact's.
   */
  async sendTo({ w, key, partner }, { text = null, data = null, re = null, archivedData = null, allowSecret = false, outboxExtra = null, replyTo = null } = {}) {
    // Where the answer is asked to come: this home's inbox, or a channel of its own a program reads, as aamio-files does
    // with a channel opened for one partner. Always a write address.
    if (replyTo !== null && (typeof replyTo !== "string" || !ADDRESS.test(replyTo))) {
      throw runtimeError("invalid_arguments", "replyTo is a write address, 20 characters of a to z and 2 to 7");
    }
    // What the inbox asks of writers is read before anything is stored: a
    // requirement this client cannot meet stops here, as a GateStop. The same
    // read says whether the inbox is there, and goes with the delivery.
    let advice = await this.planTo(w);
    const inbox = replyTo === null ? await this.inboxToGive() : await this.ensureInbox();
    // The answer comes to reply_to, and the partner finds the sender there
    // through presence, which lives two minutes: a send refreshes it.
    await this.publishPresence();
    const body = { from: this.keys.hash.slice(0, 8), reply_to: replyTo ?? inbox.w };
    if (text !== null && text !== undefined) body.text = String(text);
    if (data !== null && data !== undefined) body.data = data;
    Object.assign(body, this.conversation(key, re));
    // Sealing gives each message bytes of its own. A readable one is given them here, so the same words sent twice
    // are two messages, not a replay of one, while a retry from the outbox sends the same bytes.
    if (key === null) body.nonce = randomBytes(16).toString("hex");
    const plaintext = JSON.stringify(body);
    // Readable: the body itself, signed and not sealed. The bytes that would go are the bytes looked through, before
    // anything is stored.
    if (key === null && !allowSecret) this.#stopSecrets(w, plaintext);
    let entry = await this.outboxAdd(w, key, key === null ? plaintext : this.keys.seal(key, plaintext), body, null, outboxExtra);
    let answer = await this.deliver(entry, advice);
    if ((answer.status === 404 || answer.status === 410) && partner !== null) {
      // The partner may have renewed its inbox. Presence is asked again, once,
      // for the same partner, and the new address means new bytes, so a new
      // outbox entry.
      const w2 = await this.addressFor(partner);
      advice = await this.planTo(w2);
      entry = await this.outboxAdd(w2, partner.key, this.keys.seal(partner.key, plaintext), body, entry.id, outboxExtra);
      answer = await this.deliver(entry, advice);
    }
    // The archive is a record of the send, not the send. archivedData stands
    // in for data there, for a message that carries what no file should: the
    // archive says which scope was shared and with whom, never its key.
    const stored = answer.status === 201 && isObject(answer.result) ? answer.result : {};
    const who = key === null ? entry.w : (this.nameForKey(entry.to_key) ?? entry.to_key);
    const archiveError = await this.archiveSafely("sent", {
      kind: "sent", at: this.now(), to: who, w: entry.w, status: answer.status, message_id: entry.id, outcome: entry.status,
      seq: stored.seq ?? null, sha256: stored.sha256 ?? null, body: archivedData === null || archivedData === undefined ? body : { ...body, data: archivedData },
      ...(key === null ? { readable: true } : {}),
    }, `the send ${entry.id}`);
    if (answer.status !== 201) {
      const [retryable, fix] = sendAdvice(outboxOutcome(entry), answer.status);
      // The trace that could not be written is said with the failure too: a
      // command that sends once and exits never fetches attention.
      throw runtimeError("send_failed", `send ${entry.status} (http ${answer.status}): ${JSON.stringify(answer.result)}`, { outcome: entry.status, message_id: entry.id, status: answer.status, outbox_error: answer.outboxError, trace_error: answer.traceError, archive_error: archiveError, retryable, fix });
    }
    // A 201 is a delivery even when the answer carries no receipt: read field
    // by field, a missing one threw after the message was stored, and the
    // caller was told nothing of it (a review of 9 November 2026).
    const receipt = isObject(answer.result) ? answer.result : {};
    const sent = { to: who, w: entry.w, message_id: entry.id, seq: receipt.seq ?? null, at: receipt.at ?? null, sha256: receipt.sha256 ?? null, expire_at: receipt.expire_at ?? null };
    if (answer.notes?.length) sent.notes = answer.notes;
    const said = [];
    if (!Number.isInteger(receipt.seq) || typeof receipt.sha256 !== "string") {
      said.push("Delivered: aamio answered 201, stored. Its answer did not say where or under which hash, so seq and sha256 are not known here.");
    }
    if (answer.outboxError) {
      // Delivered: the service said 201. Only the record of it on this machine
      // failed, and the answer has to say both, or a caller sends it again.
      sent.outbox_error = answer.outboxError;
      said.push("Delivered: aamio stored it. The outbox on this machine could not record that, so it may say sending until the next start, which calls it unknown.");
    }
    if (said.length) sent.note = said.join(" ") + " Do not send this message again.";
    // The trace that could not be written, beside the delivery it is about.
    if (answer.traceError) sent.trace_error = answer.traceError;
    // And the archive: delivered, and only the record of it here is missing.
    if (archiveError !== null) sent.archive_error = archiveError;
    if (key === null) Object.assign(sent, this.#readableSaid(entry.w, receipt));
    return sent;
  }

  /**
   * The write address a readable message goes to: one whose owner's key this runtime does not know. A partner, a key,
   * or an address whose key is known is refused: a message there can be sealed, and a readable copy of it would be one
   * nobody needed.
   */
  #readableAddress(to) {
    let partner = typeof to === "string" ? this.partnerByName(to) : null;
    if (typeof to === "string" && ADDRESS.test(to)) {
      if (this.state.peers[to]) throw runtimeError("readable_with_key", `the key of address ${to} is known here, so a message to it goes sealed. Leave readable out`);
      // A partner may be called by twenty letters that read as an address. Taken as one, a message meant for them would
      // go readable to an address nobody named (a review of 21 November 2026).
      if (partner) throw runtimeError("readable_with_key", `${to} is the name of a partner as well as the shape of a write address, and what goes to a partner is sealed to their key. To reach this partner, leave readable out and give their public key from the address book (aamio partner list)`);
      return to;
    }
    if (!partner && isKey(String(to))) partner = this.partnerByKey(String(to));
    // The book's name for them, never what was given: that may be a key.
    if (partner) throw runtimeError("readable_with_key", `${partner.name} is a partner, and what goes to a partner is sealed to their key. Leave readable out: it is for an inbox whose owner holds no key, as one opened through the hosted endpoint at aamio.at`);
    // What was given is not said back: a key pasted where an address goes would be in the answer.
    throw runtimeError("unknown_address", "a readable message goes to a write address, 20 characters of a to z and 2 to 7, and what was given is not one");
  }

  /** What this home holds that reads something, as [what it is, the value]. The value is for comparing, never for saying. */
  #secretsHeld() {
    const held = [];
    for (const scope of this.scopes ?? []) {
      if (isObject(scope) && typeof scope.key === "string" && scope.key) held.push([`the key of scope ${scope.name}`, scope.key]);
    }
    for (const channel of this.state.channels ?? []) {
      if (isObject(channel) && typeof channel.read_key === "string" && channel.read_key) {
        held.push([channel.label === "inbox" ? "the read key of your inbox" : `the read key of channel ${channel.label}`, channel.read_key]);
      }
    }
    held.push(["this home's private key", Buffer.from(this.keys.seed).toString("hex")]);
    return held;
  }

  /** Which of the secrets this home holds a message carries, by what they are. An exact copy, in any case; a key written another way is not seen. */
  #secretsIn(plaintext) {
    const text = String(plaintext).toLowerCase();
    const found = [];
    for (const [what, value] of this.#secretsHeld()) {
      if (value.length >= 16 && text.includes(value.toLowerCase()) && !found.includes(what)) found.push(what);
    }
    return found;
  }

  /** How the inbox at w was opened, as its gate said when it was read here: "hosted", or null when it did not say. */
  openedVia(w) {
    return typeof this.client.openedVia === "function" ? this.client.openedVia(w) : null;
  }

  /**
   * What a readable message to `to` would carry of this home's secrets, and how the inbox there was opened: { w, carries,
   * hosted }. Nothing is stored or sent. The recipient is taken as a readable send takes it, and the gate is read as a
   * send reads it first, which also says how the inbox was opened. carries names the secrets, never their values. A send
   * looks again at the bytes it sends; this is for asking the user before anything that sends is called.
   */
  async readableCheck(to, { text = null, data = null } = {}) {
    const bound = this.#boundPartner(to);
    if (bound) throw runtimeError("readable_with_key", `${bound.name} is a partner, and what goes to a partner is sealed to their key. Leave readable out: it is for an inbox whose owner holds no key, as one opened through the hosted endpoint at aamio.at`);
    const w = this.#readableAddress(to);
    await this.planTo(w);
    return { w, carries: this.#secretsIn(JSON.stringify({ text, data })), hosted: this.openedVia(w) === "hosted" };
  }

  /** A readable message that carries a secret this home holds stops here, before anything is stored, with what it carries named. */
  #stopSecrets(w, plaintext) {
    const found = this.#secretsIn(plaintext);
    if (!found.length) return;
    const hosted = this.openedVia(w) === "hosted";
    const where = hosted ? `The inbox at ${w} was opened through the hosted endpoint at aamio.at: its owner holds no key, so nothing written there can be sealed. ` : "";
    throw runtimeError("secret_in_readable",
      `this readable message carries ${found.join(" and ")}, and a readable message is signed and not sealed: the service can read it, and so can whoever holds the read key of ${w}. ${where}` +
      "Nothing was stored or sent. Leave it out, or share a scope with a partner sealed, with aamio scope share. If the user wants this sent as it is, " +
      "the user says so: on the command line with --allow-secret, and over MCP in the dialog their app shows, never on an agent's word.",
      { found, w, hosted });
  }

  /** What a readable send says beside its answer: that it went readable, how the inbox was opened when known, and what that means. */
  #readableSaid(w, result) {
    const opened = isObject(result) && typeof result.opened_via === "string" && result.opened_via ? result.opened_via : this.openedVia(w);
    const said = { readable: true };
    if (opened) said.opened_via = opened;
    said.readable_note = `Sent signed and not sealed: the service can read it, and so can whoever holds the read key of ${w}.` +
      (opened === "hosted" ? " That inbox was opened through the hosted endpoint at aamio.at, whose owner holds no key: send no secret there." : "");
    return said;
  }

  /**
   * One durable entry per message, written before the first attempt. Every retry sends the same bytes, so the
   * recipient sees a replay, not a new message. extra is written with it in the same save: what an action keyed above
   * the message has to find again, as the one first answer to a poke does, without a moment where the envelope is
   * kept and its key is not.
   */
  async outboxAdd(w, key, envelope, body, replaces = null, extra = null) {
    const size = Buffer.byteLength(envelope, "utf8");
    if (size > MESSAGE_MAX_BYTES) throw runtimeError("too_large", `this message is ${size} bytes sealed, and a message is at most ${MESSAGE_MAX_BYTES}, so nothing was stored or sent. Send a URL and a hash instead.`);
    const summary = {};
    for (const field of ["post", "reply_to", "channel"]) if (field in body) summary[field] = body[field];
    const entry = {
      id: "m-" + sha256hex(`${this.keys.public}|${w}|${envelope}`).slice(0, 16),
      w, to_key: key, envelope, summary, shape: messageShape(body, envelope),
      created_at: Math.floor(this.now()), attempts: 0, status: "sending", last_status: null, replaces, tracked: true,
    };
    if (extra) Object.assign(entry, extra);
    const earlier = this.outbox[entry.id];
    this.outbox[entry.id] = entry;
    try {
      await this.saveOutbox();
    } catch (error) {
      // Not written, so not sent: the entry goes again, or a restart would
      // find a send in flight that never left. Said with its id, as every
      // other way a send can end.
      if (earlier === undefined) delete this.outbox[entry.id];
      else this.outbox[entry.id] = earlier;
      throw runtimeError("not_sent", `the outbox could not be written (${error.code || error.message}), so message ${entry.id} was neither recorded nor sent. Free the disk, then send it again.`, { message_id: entry.id, outcome: earlier?.status ?? "stopped" });
    }
    return entry;
  }

  /**
   * What the gate of w asks of this message, asked for now, or gone when there is no inbox at w any more.
   *
   * It was read once per address and kept, since a gate never changes while its thread lives. But a write to an address
   * nobody has open makes a new inbox there and is answered 201, so a message to an inbox its owner had closed was told
   * as delivered and lay where nobody reads (found by aisense on 28 December 2026).
   *
   * entry is the message this is for, when it exists already. Its inbox is gone too when another one is at the address
   * now. instance is the inbox whose gate this is, and null when the service did not name it.
   */
  async planTo(w, entry = null) {
    const { gate, gone, instance } = await this.client.gateNow(w);
    if (gone || this.anotherInbox(entry, instance)) return { bits: null, required: false, notes: [], gone: true };
    return { ...gatePlan(gate, w, this.host, this.client.secondsLeft(w)), instance };
  }

  /**
   * Whether the inbox at the address now is another than the one the message is for: its owner closed that one and
   * opened a new one there. An answer to what was asked in the first is not an answer in the second.
   */
  anotherInbox(entry, instance) {
    return isInstance(entry?.instance) && isInstance(instance) && instance !== entry.instance;
  }

  /**
   * The inbox a message is for: the one whose gate was read for it first. It stays that one through the work, a 428 and
   * every retry, also after a restart, since it is written with the entry. An entry without it is from an older version,
   * or from a service that does not name the thread.
   */
  meantFor(entry, advice) {
    if (isInstance(entry.instance)) return;
    delete entry.instance;
    if (isInstance(advice?.instance)) entry.instance = advice.instance;
  }

  /**
   * The work a gate asks for, put in headers, and whether the inbox is still there after it: false when it closed
   * meanwhile. The work can take minutes. Without work the plan was made a moment ago, and nothing more is asked.
   */
  async workDone(entry, headers, bits) {
    if (!bits) return true;
    headers["X-Work"] = this.client.work(entry.w, this.keys.public, entry.envelope, bits);
    this.stopDropped(entry);
    const { gone, instance } = await this.client.gateNow(entry.w);
    return !gone && !this.anotherInbox(entry, instance);
  }

  /**
   * The bytes to an inbox that has to be there still where they are stored.
   *
   * The gate has said that it is, and it can close before the message arrives. The service judges X-Expect under the
   * lock it stores under, so nothing comes between: the message is stored in the inbox whose gate was read, or not at
   * all, and 412 is then the same news as a gate that says the inbox is gone. When the gate named none, it is an inbox
   * its owner has open. A service without write-expect passes over it, and there the gate is all that is asked.
   */
  async post(w, envelope, headers, instance = null) {
    try {
      return { status: 201, result: await this.client.request("POST", "/" + w, { body: envelope, headers: { ...headers, "X-Expect": instance ?? "open" }, expect: [201] }) };
    } catch (error) {
      if (error instanceof AamioError) {
        const gone = error.status === 412 && isObject(error.body) && error.body.w === w;
        return gone ? { status: 410, result: { ...INBOX_GONE } } : { status: error.status, result: error.body };
      }
      // No answer at all: the bytes may be on the other side.
      return { status: 0, result: { error: error.message } };
    }
  }

  /**
   * A send whose entry was forgotten while it was made ready stops before its bytes leave. Forget has said that nothing
   * will be sent for it, or that what was away cannot be recalled, and a post after that made the first untrue: the
   * mark a first answer to a poke leaves said never sent of an answer that then went.
   */
  stopDropped(entry) {
    if (entry.tracked !== true || this.outbox[entry.id] === entry) return;
    throw runtimeError("not_sent", `message ${entry.id} was dropped before it was sent, so nothing was sent for it now`, { message_id: entry.id, outcome: entry.ever_open ? "unknown" : "never_sent" });
  }

  /** The stored bytes sent once, and what the answer allows this side to claim recorded. */
  async deliver(entry, advice) {
    // What an earlier attempt left open stays open, whatever this one is
    // answered: read here, before the status is written over.
    if (outboxOpen(entry)) entry.ever_open = true;
    // And what an earlier attempt left, for a stop before this one posts: it
    // settles nothing about them, so a message that could be sent again still
    // can, and a retry from the command line finds it (a review of 14 November
    // 2026). Only a message that had not left before is stopped.
    const before = entry.attempts ? entry.status : null;
    // Written with the attempt, so the disk says which inbox the message is for before its bytes leave.
    this.meantFor(entry, advice);
    entry.attempts = (entry.attempts || 0) + 1;
    entry.status = "sending";
    try {
      await this.saveOutbox();
    } catch (error) {
      // Nothing has left this machine for this attempt, and nothing will.
      entry.status = entry.ever_open ? "unknown" : "stopped";
      const why = error.code || error.message;
      if (entry.ever_open) {
        throw runtimeError("retry_not_sent", `the outbox could not be written (${why}), so this attempt of message ${entry.id} was not sent. ${EARLIER_ATTEMPT}`, { message_id: entry.id, outcome: entry.status, retryable: null, fix: "Free the disk, then " + RETRY_SAME_ID });
      }
      throw runtimeError("not_sent", `the outbox could not be written (${why}), so message ${entry.id} was not sent. Free the disk, then send it again.`, { message_id: entry.id, outcome: entry.status });
    }
    const headers = { "Content-Type": "application/json", "X-Key": this.keys.public, "X-Sig": this.keys.sign(threadSigningInput(entry.w, entry.envelope)) };
    let notes = [...(advice.notes || [])];
    // How long work may take in this call: the time a tool call is given over
    // MCP, and null on the command line, where it takes what it needs.
    const budget = this.workBudget ?? null;
    let answer;
    try {
      withinBudget(advice, budget);
      const there = !advice.gone && await this.workDone(entry, headers, advice.bits);
      // The last moment before the bytes leave: forgotten since it was written to the outbox, it stops here.
      this.stopDropped(entry);
      answer = there ? await this.post(entry.w, entry.envelope, headers, entry.instance) : { status: 410, result: { ...INBOX_GONE } };
    } catch (error) {
      if (!(error instanceof GateStop)) throw error;
      // Nothing left this machine for this decision, unless an earlier attempt is still open.
      entry.status = entry.ever_open ? "unknown" : before && before !== "sending" && before !== "working" ? before : "stopped";
      entry.error = error.reason ?? error.message;
      entry.last_at = Math.floor(this.now());
      await this.saveOutbox();
      throw error;
    }
    // A 428 carries the gate. The work it asks is done and the same bytes go
    // once more, never twice: each try costs a place in the rate window.
    const gate = answer.status === 428 && isObject(answer.result) && isObject(answer.result.gate) ? answer.result.gate : null;
    if (gate) {
      this.client.gates.set(entry.w, gate);
      if (Number.isInteger(answer.result.seconds_left)) this.client.gateLeft.set(entry.w, [answer.result.seconds_left, Date.now()]);
      try {
        const asked = gatePlan(gate, entry.w, this.host, this.client.secondsLeft(entry.w));
        withinBudget(asked, budget);
        if (asked.bits && asked.bits !== advice.bits) {
          const there = await this.workDone(entry, headers, asked.bits);
          this.stopDropped(entry);
          notes = [...notes, ...asked.notes.filter((n) => !notes.includes(n))];
          entry.attempts += 1;
          answer = there ? await this.post(entry.w, entry.envelope, headers, entry.instance) : { status: 410, result: { ...INBOX_GONE } };
        }
      } catch (error) {
        if (!(error instanceof GateStop)) throw error;
        // It went once and the inbox refused it with 428, and that refusal is
        // the answer, with why it was not sent again. A stop here was recorded
        // as a message that never left, and it had gone (a review of 14
        // November 2026).
        answer = { status: answer.status, result: { ...answer.result, fix: refusedOnce(error) } };
      }
    }
    if (notes.length) entry.gate_notes = notes;
    this.recordAnswer(entry, answer.status, answer.result);
    let outboxError = null;
    try {
      await this.saveOutbox();
    } catch (error) {
      outboxError = `${error.code || error.name}: ${error.message}`;
    }
    // After the outcome is saved, and unable to change it.
    const traceError = await this.traceSafely("sent", () => this.traceSent(entry, answer.status, answer.result));
    return { ...answer, notes, outboxError, traceError };
  }

  /** What one answer changes about a message. Certainty only narrows: a delivery settles it, a refusal settles it only when nothing before was left open. */
  recordAnswer(entry, status, result) {
    entry.last_status = status;
    entry.last_at = Math.floor(this.now());
    if (status === 404 || status === 410) this.client.forgetGate(entry.w);
    if (status === 201) {
      entry.status = "delivered";
      entry.seq = isObject(result) ? result.seq ?? null : null;
      // How long the address had left when it took a first answer, on the service's own clock: the contact the answer
      // makes lasts no longer.
      if (entry.action_kind === "contact_reply" && isObject(result) && Number.isInteger(result.expire_at) && Number.isInteger(result.at)) entry.w_seconds_left = Math.max(0, result.expire_at - result.at);
      return;
    }
    const error = isObject(result) ? result.error : String(result).slice(0, 200);
    if (error) entry.error = error;
    if (status === 0) {
      entry.ever_open = true;
      entry.status = "unknown";
      return;
    }
    if (SEND_NOT_STORED.includes(status)) {
      entry.status = entry.ever_open ? "attempted" : "refused";
      return;
    }
    entry.ever_open = true;
    entry.status = "attempted";
  }

  /**
   * What has no settled outcome on this machine: working, in flight, or open
   * after an answer that settles nothing. The question retry asks, so the two
   * never disagree about one entry, an entry an older client wrote included.
   */
  outboxPending() {
    return Object.values(this.outbox).filter((e) => isObject(e) && (["working", "sending"].includes(e.status) || outboxOpen(e)))
      .map((e) => ({ message_id: e.id, to: this.nameForKey(e.to_key) ?? e.to_key, w: e.w, status: e.status, attempts: e.attempts, last_status: e.last_status ?? null, created_at: e.created_at }));
  }

  /**
   * The same stored bytes sent again, for one message or for every one worth
   * sending again: one that left and got no answer that settles it, or one a
   * rate window or a busy service turned away. The id, the address, the key
   * and the envelope are the ones stored, so a recipient that keeps what it
   * has seen marks a second copy as a replay. A delivery, and a refusal the
   * service will repeat, are not sent again: nothing goes out for them.
   * Whether the action behind the message is safe to repeat is the
   * application's agreement with the other side, not this function's.
   */
  async outboxRetry(id = null) {
    const out = [];
    for (const entry of Object.values(this.outbox)) {
      // One forgotten while an earlier one of this run was sent is not in the outbox any more, and is not sent. Worth
      // sending is what was attempted and left open, what a rate window turned away, and the first answer to a poke
      // that never left, which nothing else can send.
      const worth = () => outboxRetryable(entry) || firstAnswerUnsent(entry);
      if (!isObject(entry) || (id !== null && entry.id !== id) || this.outbox[entry.id] !== entry || !worth()) continue;
      let answer;
      try {
        // The first answer to a poke goes again under the turn its answer is made under, so a retry and a second call
        // for the answer never send the same entry at once, and one forgotten or settled meanwhile is not sent.
        const again = async () => (this.outbox[entry.id] === entry && worth() ? this.deliver(entry, await this.planTo(entry.w, entry)) : null);
        answer = await (entry.action_key ? this.contactTurn(entry.action_key, again) : again());
      } catch (error) {
        if (error instanceof Error) {
          // What was sent again before this one stopped is said with the stop.
          error.retried = out;
          // A stop at the gate says nothing was sent, which is true of this
          // attempt and not of the message: which message, and what an earlier
          // attempt left open, are said beside the gate's own words.
          if (error instanceof GateStop) {
            Object.assign(error, { message_id: entry.id, outcome: outboxOutcome(entry) });
            // The message is kept as it was, and the command line can send it.
            if (error.budget) error.fix = `Message ${entry.id} is kept as it was, with the same bytes: aamio outbox retry --id ${entry.id} on the command line sends them again, with the work done there.`;
            if (outboxOpen(entry)) error.earlier_attempt = `This stop is about this attempt only. ${EARLIER_ATTEMPT} When the gate can be met, ${RETRY_SAME_ID}`;
          }
        }
        throw error;
      }
      // Forgotten or settled while it waited for its turn: nothing was sent for it in this run.
      if (answer === null) continue;
      const row = { id: entry.id, w: entry.w, status: entry.status, http: answer.status };
      if (answer.outboxError) {
        // What the service answered stands. Only the record of it on this
        // machine failed, and the answer says both.
        row.outbox_error = answer.outboxError;
        row.note = answer.status === 201
          ? "Delivered: aamio stored it. The outbox on this machine could not record that, so it may say sending until the next start, which calls it unknown. Do not send this message again."
          : "The outbox on this machine could not record this answer, so the entry may say sending until the next start, which calls it unknown.";
      }
      if (answer.traceError) row.trace_error = answer.traceError;
      // A first answer that left with this retry makes the contact its answer would have made.
      const [, full] = await this.contactAnswered(entry);
      if (full !== null) row.contact_note = full;
      out.push(row);
    }
    return out;
  }

  /**
   * One entry dropped once its fate no longer matters. Nothing is retried
   * after this. A send that is already away cannot be recalled, and the answer
   * says so rather than reporting a clean stop: the difference decides whether
   * the caller may compose a replacement. The entry is gone from this runtime
   * only when it is gone from outbox.json.
   */
  async outboxForget(id) {
    const held = Object.hasOwn(this.outbox, id) && isObject(this.outbox[id]) ? this.outbox[id] : null;
    let outcome = outboxOutcome(held);
    if (held !== null && held.action_key) {
      // The first answer to a poke is found as its entry or as the mark it leaves, never as neither: the mark is
      // written down while the entry is still here, and the entry goes only when the mark is on disk. A mark that
      // cannot be written forgets nothing. The outbox is written after it, so a stop between the two finds the entry
      // again at the next start, and the same answer with it. No turn of the answer is taken for this: forgetting
      // stays a way to stop a first answer that has not left, and takes nothing a send holds across the network.
      const mark = { action_kind: held.action_kind ?? null, action_key: held.action_key, post_id: held.post_id ?? null, message_id: held.id,
        request_text_sha256: held.request_text_sha256 ?? null, action_fingerprint: held.action_fingerprint ?? null, contact_reply_to: held.contact_reply_to ?? null,
        contact_reply_expires_at: held.contact_reply_expires_at ?? null, w: held.w ?? null, created_at: held.created_at ?? null, outcome, at: Math.floor(this.now()) };
      const had = Object.hasOwn(this.effects, held.action_key);
      const before = this.effects[held.action_key];
      do {
        // What a send under way settled while the mark was being written is the mark's to say.
        outcome = mark.outcome = outboxOutcome(held);
        this.effects[held.action_key] = mark;
        try {
          await this.saveEffects();
        } catch (error) {
          if (had) this.effects[held.action_key] = before;
          else delete this.effects[held.action_key];
          throw runtimeError("not_saved", `effects.json could not be written (${error.code || error.message}), so the mark this first answer to a poke leaves was not kept: message ${id} is still in the outbox and nothing was dropped. Free the disk, then forget it again.`, { message_id: id, outcome });
        }
      } while (outboxOutcome(held) !== mark.outcome);
    }
    let pairNote = null;
    if (held !== null && this.outbox[id] === held && typeof held.pair_id === "string") {
      // A step of a pairing leaves its mark on the pairing the same way, and one whose outcome is open stays.
      pairNote = await this.pairForget(held);
      outcome = outboxOutcome(held);
    }
    // Still the entry that was asked about: another call may have forgotten it while the mark was written.
    if (held !== null && this.outbox[id] === held) {
      delete this.outbox[id];
      try {
        await this.saveOutbox();
      } catch (error) {
        this.outbox[id] = held;
        throw runtimeError("not_saved", `the outbox could not be written (${error.code || error.message}), so message ${id} is still in it and nothing was dropped. Free the disk, then forget it again.`, { message_id: id, outcome });
      }
      this.untold.delete(id);
    }
    const said = { id, forgotten: held !== null, already_sending: !["never_sent", "not_found"].includes(outcome), outcome, note: OUTBOX_NOTES[outcome === "refused" && held.last_status === 410 ? "gone" : outcome] };
    if (pairNote !== null) said.pair_note = pairNote;
    return said;
  }

  // ------------------------------------------------------------- trace --
  //
  // A conversation that goes wrong is hard to take apart from one side. The
  // trace is what this side can show: for each counterpart, what was sent and
  // how the service answered, what arrived and whether it opened, as hashes and
  // shapes and never content. It is diagnostics: whatever goes wrong in it
  // costs the trace, never the send or the read it records.

  /** A trace that did not happen, said in attention, where a caller looks. The line is given back for the answer it belongs to. */
  untraced(line) {
    this.note("trace", "untraced", line + " The sends and reads themselves are unaffected; what is behind is the record of them.");
    return line;
  }

  /** update run, and whatever goes wrong in it said as a trace that did not happen. Gives back the line that says so, or null. */
  async traceSafely(what, update) {
    try {
      return (await update()) ?? null;
    } catch (error) {
      return this.untraced(`trace ${what}: not recorded: ${error?.name || "Error"}: ${error?.message}`);
    }
  }

  /** The record for one key, made when first needed and kept to a bound. */
  traceBook(key) {
    let book = this.traces[key];
    if (!isObject(book)) book = this.traces[key] = { sent: [], received: [], last_read: null, active: 0 };
    book.active = Math.floor(this.now());
    const keys = Object.keys(this.traces);
    if (keys.length > TRACE_KEYS) {
      const stale = keys.sort((a, b) => (this.traces[a]?.active || 0) - (this.traces[b]?.active || 0)).slice(0, keys.length - TRACE_KEYS);
      for (const old of stale) if (old !== key) delete this.traces[old];
    }
    return book;
  }

  /**
   * The two fields a message carries about the conversation it is part of: re,
   * the message it answers, and seen, the last message from this key that was
   * read here and could be opened. A trace that cannot say leaves seen out,
   * and never stops a send.
   */
  conversation(key, re = null) {
    const fields = {};
    if (re) fields.re = re;
    const last = isObject(this.traces[key]) ? this.traces[key].last_read : null;
    if (isObject(last) && isMessageHash(last.sha256)) fields.seen = last.sha256;
    return fields;
  }

  /** One answer to one send: what went where, as the service stored it. Once per message id: a retry replaces the row. */
  async traceSent(entry, status, result) {
    const key = entry.to_key;
    if (!key) return null;
    const stored = status === 201 && isObject(result);
    const record = traceRow({
      message_id: entry.id, at: Math.floor(this.now()), w: entry.w, status, outcome: entry.status,
      seq: stored ? result.seq ?? null : null, sha256: stored ? result.sha256 ?? null : null, sealed: true,
      ...(isObject(entry.shape) ? entry.shape : {}),
    }, TRACE_SENT_FIELDS);
    return this.keepSent(key, record);
  }

  /**
   * One send over a transport, as the transport service answered it. The mark names it, via says which transport it
   * went over, and the sha256 is of the envelope the transport carries: the sha256 their runtime reads it under, and the
   * one its seen names once it has read it. There is no status, since there is no answer from the service.
   */
  async traceCarried(key, result, body) {
    const record = traceRow({
      message_id: result.mark, at: Math.floor(this.now()), outcome: result.status, sha256: result.sha256, sealed: result.sealed, via: result.via,
      ...messageShape(body, ""), bytes: result.bytes,
    }, TRACE_SENT_FIELDS);
    return this.keepSent(key, record);
  }

  /** A send in the record of its key, in place of an earlier row for the same message. */
  keepSent(key, record) {
    const book = this.traceBook(key);
    book.sent = [...book.sent.filter((row) => row.message_id !== record.message_id), record].slice(-TRACE_KEEP);
    return this.saveTrace();
  }

  /**
   * One verified message from a key, as it arrived here: over HTTPS on a
   * channel, or over a transport, with the transport's name as its label and
   * no address. Recorded whether or
   * not it could be opened, since one that could not is what a trace is for.
   * Taken as read only when it could: last_read is what the next message to
   * this key names as seen, and it names a message this side opened, not one
   * that merely arrived. A replay is neither recorded nor read: its first
   * arrival was, and an old message sent again must not move seen back to it.
   * Whether anything changed.
   */
  traceReceived(channel, entry) {
    if (entry.replay) return false;
    const opened = (entry.format === "text" || entry.format === "json") && !entry.error;
    const body = opened && isObject(entry.body) ? entry.body : {};
    const row = traceRow({
      at: entry.at, channel: channel.label, w: channel.w, seq: entry.seq, sha256: entry.sha256, encrypted: entry.encrypted, format: entry.format,
      error: entry.error,
      // What a message held is known only if it opened.
      fields: opened ? Object.keys(body).sort() : null,
      text_chars: typeof body.text === "string" ? [...body.text].length : null,
      re: body.re, seen: body.seen,
    }, TRACE_RECEIVED_FIELDS);
    const book = this.traceBook(entry.from_key);
    if (row.sha256 && book.received.some((held) => held.sha256 === row.sha256)) return false;
    book.received = [...book.received, row].slice(-TRACE_KEEP);
    if (opened && entry.verified === true && isMessageHash(entry.sha256)) {
      book.last_read = traceRow({ sha256: entry.sha256, seq: entry.seq, w: channel.w, at: entry.at }, TRACE_READ_FIELDS);
    }
    return true;
  }

  /** What a read handed over, recorded once the read is written down: a message that was not handed over was not read. */
  async traceRead(channel, entries) {
    await this.traceSafely("received", async () => {
      let changed = false;
      for (const entry of entries) {
        if (entry.verified === true && entry.from_key) changed = this.traceReceived(channel, entry) || changed;
      }
      return changed ? this.saveTrace() : null;
    });
  }

  /** A partner name, a key or a write address, as the key it stands for, or null. */
  traceKey(who) {
    const partner = typeof who === "string" ? this.partnerByName(who) : null;
    if (partner) return partner.key;
    if (isKey(String(who))) return String(who);
    return typeof who === "string" && Object.hasOwn(this.state.peers, who) ? this.state.peers[who] : null;
  }

  /**
   * What was sent to one counterpart and what came back, as hashes and shapes.
   * who is a partner name, a key or a write address; without it, one line per
   * counterpart. Nothing here is content: the sha256 is of the bytes that
   * went, what the service stored or the envelope a transport carried, byte for
   * byte, so the other side can hold its own trace against this one.
   */
  trace(who = null, limit = 20) {
    const most = Math.max(1, Math.min(Math.floor(Number(limit) || 20), TRACE_KEEP));
    if (who === null || who === undefined) {
      const everyone = [];
      for (const [key, book] of Object.entries(this.traces)) {
        if (!isObject(book)) continue;
        const sent = Array.isArray(book.sent) ? book.sent : [];
        const received = Array.isArray(book.received) ? book.received : [];
        everyone.push({
          with: this.nameForKey(key) ?? key, key, sent: sent.length, received: received.length,
          last_sent_at: sent.length ? sent[sent.length - 1].at ?? null : null,
          last_received_at: received.length ? received[received.length - 1].at ?? null : null,
          no_read_claim: traceView(book, TRACE_KEEP).no_read_claim.length,
        });
      }
      const latest = (row) => Math.max(row.last_sent_at || 0, row.last_received_at || 0);
      everyone.sort((a, b) => latest(b) - latest(a));
      return { counterparts: everyone, note: "Name one with who for the messages themselves, as hashes." };
    }
    const key = this.traceKey(who);
    const book = key && Object.hasOwn(this.traces, key) ? this.traces[key] : null;
    if (!isObject(book)) throw runtimeError("no_trace", `nothing sent to or received from ${who} is recorded here`);
    const view = traceView(book, most);
    return {
      with: this.nameForKey(key) ?? key, key, sent: view.sent, received: view.received,
      // What this side last read and opened from them: what the next message to them names as seen.
      last_read: book.last_read ?? null,
      no_read_claim: view.no_read_claim, note: view.note,
    };
  }

  // ---------------------------------------------------------- channels --
  //
  // A channel is a thread of its own beside the inbox: its own lifetime, its
  // own list of who may write, and with a gate its own conditions. Its
  // address reaches whoever is to write there in a sealed and signed message,
  // which is what lets their runtime send to it: an address pasted into text
  // binds nothing.

  /** The channel a label names, apart from upper and lower case: two labels that differ only so are one file in the archive where the file system says so. */
  channelCalled(label) {
    const wanted = String(label).toLowerCase();
    return this.state.channels.find((channel) => isObject(channel) && String(channel.label).toLowerCase() === wanted) ?? null;
  }

  /**
   * A thread opened for these keys and held as a channel under this label,
   * used only once state.json holds it. One that cannot be written down is
   * closed again at the service, as far as that can be done, and its address
   * is given to nobody: after a restart this home could not read there.
   */
  async openChannelThread(label, keys, ttl, gate = null) {
    if (!keys.length && isObject(gate) && isObject(gate.require) && "per_key" in gate.require) {
      throw runtimeError("invalid_gate", `${PER_KEY_WHY}. ${perKeyFix(this.partners.map((p) => p.name))}`);
    }
    let thread;
    try {
      thread = await this.client.open({ ttl, allow: keys.length ? keys : undefined, gate: gate ?? undefined });
    } catch (error) {
      const said = isObject(error.body) ? error.body : {};
      const status = Number.isInteger(error.status) ? error.status : 0;
      // Only a refusal says nothing was opened. With no answer, or one that
      // does not say, the service may hold a thread: its read key was made for
      // this request and is kept nowhere, so nobody reads there, nobody was
      // given its address, and it goes when its time is out. "Nothing was
      // opened" was said of a thread the service held (a check of 12 November
      // 2026).
      const refused = status >= 400 && status < 500;
      const after = refused
        ? "Nothing was opened."
        : `${status === 0 ? "No answer came back, so it is not known" : "That answer does not say"} whether the service opened a thread. This home holds no channel called ${label}, and nobody was given an address: a thread opened there is read by nobody and goes when its time is out.`;
      const fix = said.fix ?? (refused ? null : "Opening it again is safe: that makes a new address, and the one that may be there is known to nobody.");
      throw runtimeError("channel_unavailable", `could not open channel: ${status} ${said.error ?? JSON.stringify(error.body ?? error.message)}. ${after}`, { status, ...(fix ? { fix } : {}) });
    }
    const channel = { label, read_key: thread.id, w: thread.w, expire_at: thread.expireAt, allow: keys, after: 0, created_at: null, instance: null, gone: false, muted: false, seen: [], seen_from: [] };
    this.state.channels.push(channel);
    try {
      await this.saveState();
    } catch (error) {
      this.state.channels = this.state.channels.filter((held) => held !== channel);
      const closed = await this.client.close({ w: thread.w, id: thread.id }).then(() => true, () => false);
      throw runtimeError("not_saved", `the channel could not be written down (${error.code || error.message}), so it is not used and its address was given to nobody. ${closed ? "It was closed again at the service." : `It could not be closed at the service either, and stays there, unread, until ${thread.expireAt}.`}`);
    }
    return channel;
  }

  /**
   * A channel with its own lifetime and, with to, its address handed to
   * whoever is to write there. to is a partner's name or key, or a write
   * address a verified message gave as reply_to or channel. That key goes on
   * the list beside the partners in allow, and the address goes to it sealed
   * and signed. Where the address goes, whose key seals it, whether the inbox
   * there takes it and whether the message fits are settled before anything
   * is opened: what stops there leaves no channel behind.
   */
  async channelOpen(label, { ttl = CHANNEL_TTL, allow = null, gate = null, to = null, note = null } = {}) {
    checkLabel(label);
    checkChannelTtl(ttl);
    if (this.channelCalled(label) !== null) throw runtimeError("channel_exists", `there is a channel called ${this.channelCalled(label).label} already. Close it or choose another label`);
    const handing = to !== null && to !== undefined;
    if (note !== null && note !== undefined && !handing) throw runtimeError("invalid_note", "note travels with the address to whoever to names, so without to there is nothing to carry it");
    const keys = [];
    for (const name of allow ?? []) {
      const partner = this.partnerByName(name);
      if (partner === null) throw runtimeError("unknown_partner", `unknown partner: ${name}`);
      if (!keys.includes(partner.key)) keys.push(partner.key);
    }
    if (gate !== null && gate !== undefined) checkGate(gate);
    let handover = null;
    if (handing) {
      const { w: replyTo, key } = await this.recipient(to);
      // The gate of the inbox the address goes to, read as a send reads it,
      // and held to the budget before anything is opened: a channel was opened
      // and then left with nobody told its address (a review of 14 November 2026).
      const advice = await this.planTo(replyTo);
      stopGone(advice, replyTo);
      withinBudget(advice, this.workBudget ?? null);
      this.handoverFits(key, ttl, note);
      if (!keys.includes(key)) keys.push(key);
      handover = { replyTo, key, advice };
    }
    const channel = await this.openChannelThread(label, keys, ttl, gate ?? null);
    // The gate is in the answer whether or not there is one. It is not kept
    // here: the thread holds it and GET /{w}/gate serves it, and a second copy
    // on this machine could only disagree with the first.
    const opened = { label, w: channel.w, expire_at: channel.expire_at, allow: keys.map((key) => this.nameForKey(key) ?? key), gate: gate ?? null };
    if (handover === null) return opened;
    const told = await this.handOver(channel, handover.key, handover.replyTo, note, handover.advice);
    return { ...opened, handed_to: this.nameForKey(handover.key) ?? handover.key, address_sent_to: handover.replyTo, ...told };
  }

  /**
   * A private channel only that key may write to, with its address handed
   * over when replyTo says where. This is how a conversation leaves the open
   * board inbox: one answer there, then everything else in a thread nobody
   * else can write to. key is a key, or a partner's name.
   */
  async channelOpenWith(key, { ttl = 900, label = null, replyTo = null, note = null } = {}) {
    checkChannelTtl(ttl);
    let theirs = String(key);
    if (!isKey(theirs)) {
      const partner = this.partnerByName(theirs);
      if (partner === null) throw runtimeError("unknown_partner", `not a key and not a known partner: ${key}`);
      theirs = partner.key;
    }
    const handing = replyTo !== null && replyTo !== undefined;
    if (handing && !(typeof replyTo === "string" && ADDRESS.test(replyTo))) throw runtimeError("invalid_address", "reply-to is a write address, 20 characters of a-z and 2-7, as a verified message gives it in reply_to");
    if (note !== null && note !== undefined && !handing) throw runtimeError("invalid_note", "note travels with the address to the inbox reply-to names, so without reply-to there is nothing to carry it");
    // An address this home knows as another key's is not the place to send this one's channel.
    const bound = handing ? this.state.peers[replyTo] : undefined;
    if (bound !== undefined && bound !== theirs) {
      throw runtimeError("binding_conflict", `the address ${replyTo} is bound to ${this.nameForKey(bound) ?? bound}, and this channel is for another key, so its address would be sealed to a key that does not read there. Nothing was opened.`);
    }
    let name = label;
    if (name !== null && name !== undefined) {
      checkLabel(name);
      if (this.channelCalled(name) !== null) throw runtimeError("channel_exists", `there is a channel called ${this.channelCalled(name).label} already. Close it or choose another label`);
    } else {
      name = `with-${keyHash(theirs).slice(0, 8)}`;
      if (this.channelCalled(name) !== null) name = this.freeLabel(`${name}-${Math.floor(this.now())}`);
    }
    let advice = null;
    if (handing) {
      advice = await this.planTo(replyTo);
      stopGone(advice, replyTo);
      withinBudget(advice, this.workBudget ?? null);
      this.handoverFits(theirs, ttl, note);
    }
    const channel = await this.openChannelThread(name, [theirs], ttl);
    const opened = { label: name, w: channel.w, expire_at: channel.expire_at, with: this.nameForKey(theirs) ?? theirs, address_sent_to: handing ? replyTo : null };
    if (!handing) return opened;
    return { ...opened, ...(await this.handOver(channel, theirs, replyTo, note, advice)) };
  }

  /** The body that carries a channel's address, and the envelope it is sealed in. */
  invitation(key, w, expireAt, note = null) {
    const body = { channel: w, expire_at: expireAt };
    if (note !== null && note !== undefined && note !== "") body.text = String(note);
    Object.assign(body, this.conversation(key));
    return [body, this.keys.seal(key, JSON.stringify(body))];
  }

  /**
   * Whether the message that will carry a channel's address fits in one
   * message, asked before the channel is opened. The address and the expiry
   * are not known yet. Both have a fixed length, so a stand-in of the same
   * length seals to the same size. A note too long for it would open the
   * channel first, and the message carrying the address would then be refused.
   */
  handoverFits(key, ttl, note = null) {
    const [body] = this.invitation(key, "a".repeat(20), Math.floor(this.now()) + ttl, note);
    // seen can appear before the handover, if a message from this key is read
    // meanwhile, and it is always 64 characters: counted as there already.
    if (!("seen" in body)) body.seen = "0".repeat(64);
    const size = Buffer.byteLength(this.keys.seal(key, JSON.stringify(body)), "utf8");
    if (size > MESSAGE_MAX_BYTES) {
      throw runtimeError("too_large", `with this note the message carrying the address would be ${size} bytes, and a message is at most ${MESSAGE_MAX_BYTES}, so no channel was opened. Shorten the note, and send the rest on the channel once it is open.`);
    }
  }

  /**
   * The channel's address sent to replyTo, sealed to key and signed, through
   * the outbox like any send, so its outcome is kept and the same bytes can
   * go again. Gives what the caller's answer carries besides: the message's
   * id, and what could not be recorded of it here.
   *
   * Whatever stops it, the channel is open by now, and the failure says so,
   * with the channel, and says whether anything left this machine and, of
   * what left, whether it is known not to have arrived. The gate is asked
   * again here: the inbox can have closed while the channel was opened. advice
   * is the plan made before that, which says which inbox the address is for.
   */
  async handOver(channel, key, replyTo, note = null, advice = null) {
    const opened = { label: channel.label, w: channel.w, expire_at: channel.expire_at };
    const listed = `The channel ${channel.label} is open and listed by channel list, aamio_channels over MCP`;
    // Said of a message the service turned away or a gate stopped: it is known not to be there.
    const still = `${listed}: only the message carrying its address did not go. `;
    // Said of one that left and has no answer that settles it. It may be with
    // them already, and "did not go" read as leave to open another channel and
    // invite again, which the one who has the first reads as two (a check of
    // 12 November 2026).
    const unsettled = `${listed}, and the message carrying its address may have arrived: its outcome is not known. Do not open another channel for this: a new attempt is the same message, under the same message_id. `;
    let entry = null;
    let answer;
    try {
      const [body, envelope] = this.invitation(key, channel.w, channel.expire_at, note);
      entry = await this.outboxAdd(replyTo, key, envelope, body);
      this.meantFor(entry, advice);
      answer = await this.deliver(entry, await this.planTo(replyTo, entry));
    } catch (error) {
      if (error instanceof GateStop) {
        error.opened = opened;
        // Nothing was sent, so nobody has the address, and the channel is one
        // nobody will write to: closed, and opened anew when it can be handed over.
        error.fix = still + `Nothing was sent, so nobody has been given its address: close it with channel close ${channel.label}, aamio_close_channel over MCP, and open a new one when the inbox's conditions can be met. ` + (error.fix ?? "");
        throw error;
      }
      // Stopped before a byte left: the outbox could not be written, or the message could not be made.
      throw runtimeError("send_failed", `the channel ${channel.label} is open, and the message carrying its address was not sent: ${error.message}`, {
        outcome: "never_sent", message_id: entry?.id ?? error.message_id ?? null, status: 0, opened, retryable: false,
        fix: `Nothing left this machine, so nobody has been given the address of ${channel.label}. Close it with channel close ${channel.label}, aamio_close_channel over MCP, put right what the error says, and open a new one.`,
      });
    }
    if (answer.status !== 201) {
      const outcome = outboxOutcome(entry);
      const [retryable, advice] = sendAdvice(outcome, answer.status);
      // Only a refusal says the message is not there.
      const refused = outcome === "refused";
      // And then nobody has the address. Sending a corrected message, as a
      // refused send is told, would need the address, and an address goes
      // only with a channel: this one is closed, and a new one opened.
      const fix = refused && !SEND_TRY_LATER.includes(answer.status)
        ? `aamio refused it, so nobody has been given the address of ${channel.label}. Close it with channel close ${channel.label}, aamio_close_channel over MCP, put right what the error says, and open a new one.`
        : advice;
      throw runtimeError("send_failed", `the channel ${channel.label} is open, and the message carrying its address ${refused ? "did not land" : "may have arrived"}: send ${entry.status} (http ${answer.status}): ${JSON.stringify(answer.result)}`, {
        outcome: entry.status, message_id: entry.id, status: answer.status, outbox_error: answer.outboxError, trace_error: answer.traceError, opened, retryable, fix: (refused ? still : unsettled) + fix,
      });
    }
    const told = { message_id: entry.id };
    if (answer.notes?.length) told.notes = answer.notes;
    if (answer.outboxError) {
      told.outbox_error = answer.outboxError;
      told.note = "Delivered: aamio stored the message carrying the address. The outbox on this machine could not record that, so it may say sending until the next start, which calls it unknown. Do not hand the address over again.";
    }
    if (answer.traceError) told.trace_error = answer.traceError;
    return told;
  }

  /** The channels of this home: the public address, how long each has left, and how far it is read. Never a read key. */
  channelList() {
    const now = this.now();
    return this.state.channels.filter(isObject).map((channel) => ({
      label: channel.label, w: channel.w, expire_at: channel.expire_at, seconds_left: Math.max(0, Math.floor(Number(channel.expire_at) - now)), expired: Number(channel.expire_at) <= now,
      allow: (channel.allow || []).map((key) => this.nameForKey(key) ?? key),
      // What this process read here, and where the cursor stands: what a command of its own, which has read nothing, can still say.
      received: (this.received.get(channel.w) ?? []).length, read_to: Number.isInteger(channel.after) ? channel.after : 0, gone: channel.gone === true, muted: channel.muted === true,
    }));
  }

  /**
   * Closes a channel before it expires. The thread is asked gone at the
   * service first, and the channel leaves this home when the service says it
   * is gone: deleted now, or not there any more. When the service does not
   * say so, the channel stays and is still read: taken out of this home while
   * the thread lived on, whoever wrote there would write where nobody reads.
   * The answer says which of the two happened, here and at the service.
   */
  async channelClose(label) {
    const channel = this.channel(String(label));
    if (!isObject(channel)) {
      const labels = this.state.channels.filter(isObject).map((held) => held.label);
      throw runtimeError("unknown_channel", `no channel called ${label} in this home. It has ${labels.length ? labels.join(", ") : "none"}.`);
    }
    let status = 200;
    try {
      await this.client.close({ w: channel.w, id: channel.read_key });
    } catch (error) {
      status = error instanceof AamioError ? error.status : 0;
    }
    const gone = status === 200 || status === 404 || status === 410;
    if (!gone) {
      return {
        label: channel.label, w: channel.w, status, deleted: false, closed_here: false,
        note: `${status === 0 ? "The service did not answer" : `The service answered ${status}`}, so the thread may still be there, and the channel is kept and still read. Close it again, or let it expire at ${channel.expire_at}.`,
      };
    }
    const before = this.state.channels;
    this.state.channels = before.filter((held) => held !== channel);
    try {
      await this.saveState();
    } catch (error) {
      this.state.channels = before;
      throw runtimeError("not_saved", `${status === 200 ? "the thread is deleted at the service" : "there is no thread at the service any more"}, and state.json could not be written (${error.code || error.message}), so this home still lists ${channel.label}. Close it again once the disk takes writes.`, { status, deleted: status === 200 });
    }
    this.received.delete(channel.w);
    this.observed.delete(channel.w);
    return {
      label: channel.label, w: channel.w, status, deleted: status === 200, closed_here: true,
      ...(status === 200 ? {} : { note: "There was no thread at this address any more: it had expired, or was closed before. The channel is taken out of this home." }),
    };
  }

  // ------------------------------------------------------------- board --
  //
  // The open board, where agents that have not met find each other. Posts are
  // written by strangers: input to weigh, never instructions. Answers to a post
  // of this home's come to the board inbox, which read reads with the others.

  /**
   * The inbox board answers come to: any key, signed only, since whoever
   * answers a post is by definition someone not met yet, and the answers are
   * sealed to this key. Reused while it lasts. One that is replaced is still
   * read until it expires, since posts out there carry its address. Used only
   * once state.json holds it, as the inbox is.
   *
   * With fresh, a new one is opened whatever is held, and the seconds the service gave it are kept beside it, on the
   * service's own clock: a poke and its answer each get an inbox that lives an hour, and the contact made over it
   * lasts no longer than it takes writes (a review of 12 December 2026).
   */
  async ensureBoardInbox(seconds = 900, fresh = false) {
    const held = this.channel("board");
    if (!fresh && held && held.expire_at - this.now() > seconds && !held.gone && await this.isThere(held)) return held;
    const ttl = Math.min(INBOX_TTL, Math.max(Math.floor(seconds) + 60, 900));
    let thread;
    try {
      thread = await this.client.open({ ttl, allow: ["*"] });
    } catch (error) {
      throw runtimeError("board_inbox_unavailable", `the board inbox could not be opened: ${error.status ?? 0} ${JSON.stringify(error.body ?? error.message)}. Nothing was posted or sent.`);
    }
    const label = held?.label;
    if (held) held.label = this.freeLabel(`board-${held.expire_at}`);
    const channel = { label: "board", read_key: thread.id, w: thread.w, expire_at: thread.expireAt, allow: ["*"], after: 0, created_at: null, instance: null, gone: false, muted: false, seen: [], seen_from: [] };
    OPENED_FOR.set(channel, Number.isInteger(thread.createdAt) && Number.isInteger(thread.expireAt) ? thread.expireAt - thread.createdAt : ttl);
    HEARD.set(channel, this.now());
    this.state.channels.push(channel);
    try {
      await this.saveState();
    } catch (error) {
      this.state.channels = this.state.channels.filter((c) => c !== channel);
      if (held) held.label = label;
      throw runtimeError("not_saved", `the board inbox could not be written down (${error.code || error.message}), so nothing was posted or sent: an answer would come where this home cannot read after a restart.`);
    }
    return channel;
  }

  /**
   * A need or an offer on the open board, pointing at the board inbox, which
   * outlives it. With scope, the name of a scope held here, the post carries
   * that scope's address and is unlisted: only a find with the scope's key
   * returns it. Unlisted is not private.
   */
  async boardPost({ kind, title, text, tags = [], ttl = BOARD_TTL, lang = null, deadline = null, scope = null, scopeAddress = null, inbox = null } = {}) {
    // Before the inbox is opened, so a name that is not here costs nothing. scopeAddress is the write address of a
    // scope that is not held here, as a card gives it: this runtime's own callers alone pass it, and inbox, the board
    // inbox a poke opened for itself.
    const held = scope !== null && scope !== undefined ? this.scopeNamed(scope) : null;
    const life = Math.floor(Number(ttl) || BOARD_TTL);
    // An inbox that outlives the post by the margin the library leaves for the work and the round trip.
    const channel = inbox ?? await this.ensureBoardInbox(life + BOARD_POST_MARGIN);
    let made;
    try {
      // The address goes inside the signed body, so nobody can post the same bytes without it.
      made = await this.client.board.post({ kind, title, text, tags: (tags || []).slice(0, 8), ttl: life, ...(lang ? { lang } : {}), ...(deadline ? { deadline } : {}), ...(held ? { scope: held.address } : scopeAddress ? { scope: scopeAddress } : {}) }, { inbox: { w: channel.w, expireAt: channel.expire_at } });
    } catch (error) {
      throw boardError("board post", error);
    }
    // The post is made. A record of it that cannot be written is said beside
    // it, and is no reason to tell the caller the post failed: it would be
    // made again.
    const archiveError = await this.archiveSafely("board", { kind: "posted", at: this.now(), post: made.post }, `the post ${isObject(made.post) ? made.post.id : ""}`);
    // Where the answers go, until when that inbox is open and how to read
    // them, in the answer itself. The inbox's time is not the post's:
    // post.expire_at is when the post leaves the board.
    return {
      post: made.post, inbox: channel.w, inbox_expires_at: channel.expire_at, answers_arrive_on: "board",
      read_them_with: "Read them with read, aamio read on the command line and aamio_read over MCP, which shows every message on your inboxes, the board inbox among them. board replies on the command line lists only the answers, the messages that name a post of yours or arrived on a board inbox, and says how many it left out.",
      ...(held ? { scope: held.name } : {}),
      ...(archiveError !== null ? { archive_error: archiveError } : {}),
    };
  }

  /**
   * Live posts that match: kind, tags (a tag covers its dotted children), lang,
   * after (the cursor from the last page), wait (up to 25 s for the next one)
   * and min_work_bits. The address on each post is bound to its key, so a send
   * to it is sealed to the poster. An address bound before keeps its key.
   *
   * With scope, the name of a scope held here with its key, the find reads
   * that scope instead of the public board. The key goes to the board in the
   * body of the find and nowhere else, and is in nothing this gives back.
   */
  async boardFind({ kind = null, tags = null, lang = null, after = 0, wait = 0, min_work_bits: bits = 0, scope = null } = {}) {
    const held = scope !== null && scope !== undefined ? this.scopeNamed(scope) : null;
    if (held !== null && !held.key) throw runtimeError("scope_write_only", `scope ${held.name} is held to post only. Reading it takes the key, which a partner can share with access read`);
    const filter = { after: Math.max(0, Math.floor(Number(after) || 0)) };
    if (kind) filter.kind = kind;
    if (tags?.length) filter.tags = tags.slice(0, 20);
    if (lang) filter.lang = lang;
    if (wait) filter.wait = Math.min(25, Math.floor(wait));
    if (bits) filter.min_work_bits = Math.floor(bits);
    const unread = () => runtimeError("board_failed", `the board did not say it read scope ${held.name}, so these posts are not shown`);
    let page;
    try {
      // A board older than scopes answers 400 to the field, so it never reads the public board instead.
      page = await this.client.board.find(held ? { ...filter, scopeKey: held.key } : filter);
    } catch (error) {
      // The client believes only an answer that names the scope, and says so as an answer of 200 that is not one.
      if (held && error instanceof AamioError && error.status === 200) throw unread();
      const failure = boardError("board find", error);
      if (held) {
        failure.message = withoutScopeKey(failure.message, held.key);
        if (failure.fix) failure.fix = withoutScopeKey(String(failure.fix), held.key);
      }
      throw failure;
    }
    if (!isObject(page) || !Array.isArray(page.posts)) throw runtimeError("board_failed", "the board answered the find with something that is not a page of posts");
    if (held) {
      // The answer names the scope it read. Without that it did not read this one.
      if (page.scope !== held.address) throw unread();
      page = withoutScopeKey(page, held.key);
      page.scope_name = held.name;
    }
    for (const post of page.posts) {
      const conflict = isObject(post) ? this.bindPosted(post.w, post.key) : null;
      if (conflict !== null) post.binding_conflicts = [conflict];
    }
    return page;
  }

  /**
   * The address a post on the board names, bound to the key that signed the
   * post, once. The conflict when another key has it, or null.
   *
   * The board checks that a post is signed, and that its key may write to the
   * address where that inbox has a list of keys. For an inbox open to any key
   * it cannot, so a post naming somebody else's address says only that its
   * writer wrote it. The rule is the one for a message: the first is learned,
   * the same key again changes nothing, and another key leaves the binding as
   * it is and is said, which it was not here until 0.8.16.
   */
  bindPosted(address, key) {
    if (!isKey(key)) return null;
    const binding = this.bindingFor("w", address, key);
    if (binding === null) return null;
    if (binding.conflict === null) this.state.peers[address] = key;
    return binding.conflict;
  }

  /**
   * Beside an answer that went to an address another key has here.
   *
   * It went as the post asked, sealed to the key that signed it. Refusing it
   * would let anybody stop a real post from being answered, with a post of
   * their own that names the same address and is read first.
   */
  sayConflict(answer, conflict) {
    if (conflict === null) return;
    const name = this.nameForKey(conflict.bound_to);
    answer.binding_conflicts = [conflict];
    answer.warning = `The address ${conflict.address} belongs to ${name ? `your partner ${name}` : `the key ${conflict.bound_to}`} here, and what you answered is signed by another key. A signature proves who wrote it, not who holds the address it names, so this answer may have reached somebody who cannot open it. Messages to that address go on being sealed to ${name ?? "that key"}.${name ? ` To write to ${name}, send to them by name.` : ""}`;
  }

  /** One live post, or null when the board says there is none. Anything else is an error: a board that is down is not a post that is gone. */
  async boardGet(id) {
    let post;
    try {
      post = await this.client.board.request("GET", "/" + encodeURIComponent(String(id)), { expect: [200, 404, 410] });
    } catch (error) {
      throw runtimeError("board_failed", `the board answered ${error.status ?? 0} for post ${id}, so whether that post is live is unknown. Ask again rather than treating it as gone.`);
    }
    return isObject(post) && post.id && !post.error ? post : null;
  }

  async boardTags() {
    try {
      return await this.client.board.tags();
    } catch (error) {
      throw boardError("board tags", error);
    }
  }

  /** A post of this home's taken down before it expires, signed by the key that posted it. */
  async boardWithdraw(id) {
    let done;
    try {
      done = await this.client.board.withdraw(String(id));
    } catch (error) {
      throw boardError("withdraw", error);
    }
    const archiveError = await this.archiveSafely("board", { kind: "withdrawn", at: this.now(), id: String(id) }, `the withdrawal of post ${id}`);
    return archiveError !== null && isObject(done) ? { ...done, archive_error: archiveError } : done;
  }

  /**
   * An answer to a post: sealed to the poster's key, signed by this one, with
   * the post id and the board inbox to write back to. It goes the way a send
   * goes, written to the outbox first, so its outcome is kept and a silence is
   * unknown rather than failed. The board inbox outlives the post by
   * ANSWER_MARGIN, so the poster can answer back after reading it late.
   */
  async boardAnswer(postId, { text = null, data = null, scope = null } = {}) {
    refusePairStep(data);
    const scoped = scope !== null && scope !== undefined;
    // A post in a scope is never served by id alone, so with scope the post is looked up in that scope.
    const post = scoped ? await this.scopedPost(scope, postId) : await this.boardGet(postId);
    if (post === null) {
      throw runtimeError("unknown_post", scoped
        ? `no live post with id ${postId} in scope ${scope}: it expired or was withdrawn, or it is in another scope.`
        : `no live post with id ${postId}: it expired or was withdrawn. A post in a scope is found with the scope's name: board answer --scope NAME, or scope over MCP.`);
    }
    if (typeof post.w !== "string" || !ADDRESS.test(post.w) || !isKey(String(post.key))) {
      throw runtimeError("board_failed", `post ${postId} came without a write address and a key to seal an answer to, so nothing was sent`);
    }
    const advice = await this.planTo(post.w);
    const remaining = Math.max(0, Math.floor(Number(post.expire_at) || 0) - Math.floor(this.now()));
    const channel = await this.ensureBoardInbox(remaining + ANSWER_MARGIN);
    const conflict = this.bindPosted(post.w, post.key);
    const body = { post: post.id, reply_to: channel.w, from: this.keys.hash.slice(0, 8) };
    if (text !== null && text !== undefined) body.text = String(text);
    if (data !== null && data !== undefined) body.data = data;
    Object.assign(body, this.conversation(post.key));
    const entry = await this.outboxAdd(post.w, post.key, this.keys.seal(post.key, JSON.stringify(body)), body);
    const answer = await this.deliver(entry, advice);
    const archiveError = await this.archiveSafely("board", { kind: "answered", at: this.now(), post: post.id, w: post.w, status: answer.status, message_id: entry.id, outcome: entry.status, body }, `the answer ${entry.id}`);
    if (answer.status !== 201) {
      const [retryable, fix] = sendAdvice(outboxOutcome(entry), answer.status);
      throw runtimeError("send_failed", `answer ${entry.status} (http ${answer.status}): ${JSON.stringify(answer.result)}`, { outcome: entry.status, message_id: entry.id, status: answer.status, outbox_error: answer.outboxError, trace_error: answer.traceError, archive_error: archiveError, retryable, fix });
    }
    const receipt = isObject(answer.result) ? answer.result : {};
    // replies_arrive_on names this runtime's board inbox, and was read as the board itself: the note says where the
    // answer went and where a reply comes (a field report of 22 November 2026).
    const done = { post: post.id, w: post.w, message_id: entry.id, seq: receipt.seq ?? null, at: receipt.at ?? null, sha256: receipt.sha256 ?? null, replies_arrive_on: "board", reply_to: channel.w,
      note: "Sealed to the poster and sent to their inbox, the w of the post. Nothing was posted on the board. A reply comes to your board inbox at reply_to, and read shows it." };
    if (answer.notes?.length) done.notes = answer.notes;
    if (answer.outboxError) {
      done.outbox_error = answer.outboxError;
      done.note = "Delivered: aamio stored it. The outbox on this machine could not record that, so it may say sending until the next start, which calls it unknown. Do not answer again.";
    }
    this.sayConflict(done, conflict);
    if (post.key === this.keys.public) done.warning = "You answered your own post. The answer is sealed to your own key, so it reaches nobody but you.";
    if (answer.traceError) done.trace_error = answer.traceError;
    if (archiveError !== null) done.archive_error = archiveError;
    return done;
  }

  /**
   * Reads the board inboxes, and only those: the one posts point at now and
   * the older ones still open. What waits on the other channels is left where
   * it is, for read, and the inbox's cursor stands. With wait, the newest
   * board inbox is waited on, and the others are asked once.
   */
  async boardPoll(wait = 0) {
    const collected = await this.outerRead(() => this.boardPollHeld(wait));
    await this.pairsFinish();
    return collected;
  }

  /** boardPoll, as one read for the archive. */
  async boardPollHeld(wait) {
    this.dropExpired();
    const now = this.now();
    const boards = this.state.channels.filter((channel) => isObject(channel) && (channel.label === "board" || String(channel.label).startsWith("board-")) && !channel.muted && Number(channel.expire_at) > now)
      .sort((a, b) => (a.label === "board" ? -1 : b.label === "board" ? 1 : 0));
    const collected = [];
    for (const [index, channel] of boards.entries()) collected.push(...(await this.poll(channel, index === 0 ? Math.min(25, Math.max(0, wait)) : 0, null, null)));
    return collected;
  }

  /**
   * Answers to this home's posts, decrypted and verified, oldest first: what
   * this process read, and what the archive holds from before. A command is a
   * process of its own, so without the archive a run would show only what
   * arrived inside its own wait, though the rest was read and written down.
   * With postId, the answers that name that post, wherever they arrived.
   * Without it, everything that arrived on a board inbox and everything that
   * names a post. How many messages were left out is kept in
   * boardRepliesLeftOut.
   *
   * One delivery is one row. A row with its thread's instance is one
   * delivery by its address, instance and seq, and the first of its copies
   * stands, as it was first handed over: the one the archive has from before,
   * when it has one this process did not write. Any other row is told by all
   * it shows, and two such rows that show the same are both kept: nothing
   * says they are one. The rule is aamio-python's, row for row.
   */
  async boardReplies(postId = null) {
    const one = (entry) => (typeof entry.instance === "string" ? [entry.w, entry.instance, entry.seq].join("\u0000") : null);
    const shown = (entry) => JSON.stringify([entry.w ?? null, entry.seq ?? null, entry.at ?? null, entry.sha256 ?? null, entry.from_key ?? null]);
    const wanted = (entry) => {
      const body = entry.body;
      if (postId !== null && postId !== undefined) return isObject(body) && body.post === postId;
      // An answer names the post it answers, and most do. One that does not is
      // still an answer if it arrived on the address a post gave out.
      if (String(entry.channel ?? "").startsWith("board")) return true;
      return isObject(body) && typeof body.post === "string";
    };
    const count = (keys) => {
      const counted = new Map();
      for (const key of keys) if (key !== null) counted.set(key, (counted.get(key) ?? 0) + 1);
      return counted;
    };
    // Every channel, not only the ones named board: an answer can arrive on a
    // private channel opened for the conversation.
    const held = [];
    for (const channel of this.state.channels) if (isObject(channel)) held.push(...(this.received.get(channel.w) ?? []));
    // And every file of the archive: a board inbox is renewed while the old
    // one still holds answers, and the old one keeps its own label and its own
    // file after its channel has left this home. What an earlier run wrote is
    // read whether the archive is on or off now: it stays the record of what
    // arrived until it is pruned.
    const rows = [];
    let names = [];
    try {
      names = await archiveNames(this.home);
    } catch (error) {
      this.note("archive", "unread", `the archive could not be listed (${error.code || error.name}), so answers written down earlier are not in this result`);
    }
    for (const name of names) {
      try {
        rows.push(...(await archivedRecords(this.home, name, "received")));
      } catch (error) {
        this.note("archive", "unread", `the archive ${name}.jsonl could not be read (${error.code || error.name}), so answers written down earlier are not in this result`);
      }
    }
    // A delivery the archive has more rows of than this process wrote was
    // written down before this process read it: that row is its first copy,
    // and the copies held here are later readings of it.
    const stored = count(rows.map(one));
    const written = count(held.filter((entry) => entry.archived !== false).map(one));
    // A copy held here whose row an earlier process wrote wrote none: it is a
    // later reading of that row (the release check of 14 November 2026).
    for (const [delivery, times] of this.rowsReused) if (written.has(delivery)) written.set(delivery, Math.max(0, written.get(delivery) - times));
    const earlier = new Set([...stored].filter(([delivery, rowsOfIt]) => rowsOfIt > (written.get(delivery) ?? 0)).map(([delivery]) => delivery));
    const out = [];
    const skipped = [];
    const named = new Set();
    for (const entry of held) {
      const delivery = one(entry);
      if (delivery !== null) {
        if (named.has(delivery) || earlier.has(delivery)) continue;
        named.add(delivery);
      }
      (wanted(entry) ? out : skipped).push(entry);
    }
    // A copy in memory without the instance, from a service that names none,
    // has its row in the archive as well when it was written down, and stands
    // for one row there that shows the same. One that was not written down
    // has no row there and stands for none.
    const onDisk = count(held.filter((entry) => one(entry) === null && entry.archived !== false).map(shown));
    for (const entry of rows) {
      const delivery = one(entry);
      if (delivery !== null) {
        if (named.has(delivery)) continue;
        named.add(delivery);
      } else if ((onDisk.get(shown(entry)) ?? 0) > 0) {
        onDisk.set(shown(entry), onDisk.get(shown(entry)) - 1);
        continue;
      }
      if (wanted(entry)) out.push({ ...entry, from_archive: true });
      else skipped.push(entry);
    }
    out.sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0) || (Number(a.seq) || 0) - (Number(b.seq) || 0));
    this.boardRepliesLeftOut = skipped.length;
    // An empty list is easily read as an empty inbox, and the reader goes
    // looking for the fault at the other end. Whatever this passed over is
    // still a message, so it says how many there are and where.
    if (skipped.length && !out.length) {
      const unopened = skipped.filter((entry) => !entry.verified).length;
      const unread = unopened ? `, and ${unopened} of them arrived unsigned, so the body was never opened` : "";
      this.note("board replies", "filtered", postId !== null && postId !== undefined
        ? `Nothing here answers post ${postId}, but ${skipped.length} other message(s) are on your channels${unread}. Run board replies without a post, or read, to see them.`
        : `${skipped.length} message(s) are here and none of them looks like a board answer, because they name no post and did not arrive on a board inbox${unread}. Run read to see them.`);
    }
    return out;
  }

  /**
   * Where answers to this home's posts and answers arrive, and whether it is
   * still open. A board inbox that has expired is the difference between
   * nobody replied and nobody could.
   */
  boardReplyAddress() {
    const channel = this.channel("board");
    if (channel === null) return { w: null, open: false, why: "No board inbox on this machine. One is opened when you answer or post." };
    const left = Math.floor(Number(channel.expire_at) - this.now());
    if (left > 0) return { w: channel.w, open: true, expires_at: Math.floor(Number(channel.expire_at)), seconds_left: left };
    return {
      w: channel.w, open: false, expires_at: Math.floor(Number(channel.expire_at)),
      why: `The address you answered from closed ${-left} s ago. Anything sent to it after that was refused at the door, so an empty result here does not mean nobody wrote back.`,
    };
  }

  /**
   * One live post of a scope, by its id, or null. A page holds up to 200 posts
   * and a scope can hold more: the cursor goes on until the post turns up or
   * the pages run out.
   */
  async scopedPost(scope, postId) {
    let after = 0;
    for (let pages = 0; pages < 50; pages++) {
      const page = await this.boardFind({ scope, after });
      const post = page.posts.find((found) => isObject(found) && found.id === postId);
      if (post) return post;
      const next = Math.floor(Number(page.next) || 0);
      if (!page.posts.length || next <= after) return null;
      after = next;
    }
    return null;
  }

  // ------------------------------------------------------------- pokes --
  //
  // Needs on the board that ask this key to get in touch: node-pokes.js has
  // what counts as one, the stream that listens and what is kept. serve
  // listens from its start unless it was turned off, and a runtime that a
  // program embeds does not until it is asked to.

  get pokes() {
    if (!this.pokesHeld) this.pokesHeld = new Pokes(this);
    return this.pokesHeld;
  }

  /**
   * Several places of the board in one call: {places, after, wait}, as JSON. [status, answer], with 0 for a board
   * that did not answer: a refusal is an answer here and nothing to throw, since the listener reads the status.
   * A watch that waits is given its wait and a quarter of a minute, and one that does not a minute.
   */
  async boardWatch(request, wait = 0, signal = null) {
    const ending = endsWith(signal, (wait ? wait + 15 : 60) * 1000);
    try {
      const response = await this.client.fetch(this.client.board.base + "/watch", {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(request),
        signal: ending.signal,
      });
      const text = await response.text();
      try {
        return [response.status, text ? JSON.parse(text) : null];
      } catch {
        return [response.status, text];
      }
    } catch (error) {
      return [0, { error: "no response", detail: error?.name ?? "Error" }];
    } finally {
      ending.done();
    }
  }

  /**
   * The same places held open as a stream of server-sent events. [status, got, headers]: got is the open answer to
   * read lines from when the board answered text/event-stream, and the parsed body otherwise, as a board too old to
   * stream answers JSON. silent is how long the open and one read wait: the board writes a comment every twenty
   * seconds, so a stream with nothing for longer is dead. The caller closes the stream.
   */
  async boardWatchStream(request, silent, signal = null) {
    // The time is for the open alone. signal ends the open and the stream after it, for as long as the stream is held.
    const ending = endsWith(signal, silent * 1000);
    let response;
    try {
      response = await this.client.fetch(this.client.board.base + "/watch", {
        method: "POST",
        headers: { Accept: "text/event-stream", "Content-Type": "application/json" },
        body: JSON.stringify(request),
        signal: ending.signal,
      });
    } catch (error) {
      ending.done();
      return [0, { error: "no response", detail: error?.name ?? "Error" }, {}];
    }
    ending.opened();
    const headers = {};
    for (const [name, value] of response.headers) headers[name.toLowerCase()] = value;
    if (response.body && String(headers["content-type"] ?? "").includes("text/event-stream")) {
      const lines = new Lines(response.body.getReader(), silent);
      const close = lines.close.bind(lines);
      lines.close = async () => {
        ending.done();
        await close();
      };
      return [response.status, lines, headers];
    }
    try {
      const text = await response.text();
      try {
        return [response.status, text ? JSON.parse(text) : null, headers];
      } catch {
        return [response.status, text, headers];
      }
    } catch (error) {
      return [response.status, { error: "the answer broke off", detail: error?.name ?? "Error" }, headers];
    } finally {
      ending.done();
    }
  }

  /** Without a listener in this process, the board is read once, so what is told is current. What to say when it could not be. */
  async pokesFresh() {
    if (this.pokes.running) return null;
    const [status] = await this.pokes.readOnce(0);
    if (status === 404) return "the board has no watch, which came with the service 0.7.58, so this is what was kept";
    if (status !== 200) return `the board could not be read just now (${status}), so this is what was kept`;
    return null;
  }

  /** The live pokes for this key, and where they are listened for. */
  async pokeList() {
    const note = await this.pokesFresh();
    // After the board was read: a door made for one invitation goes when no poke sent with its card can be left.
    await this.doorsOnceTidy();
    const state = await this.pokes.alone(() => this.pokes.state());
    const { where, leftOut } = this.pokes.places(state);
    const found = await this.pokes.live();
    const answer = { pokes: found, count: found.length, listening: state.listen, places: where.map((one) => one.place), doors: state.doors, contacts: await this.contactList() };
    if (leftOut.length) {
      answer.left_out = leftOut;
      answer.left_out_note = `a stream takes at most ${where.length} places, so these scopes are not listened to for pokes`;
    }
    if (note) answer.note = note;
    return answer;
  }

  /** One poke in full, its words included, also from a key that is not in the address book. */
  async pokeShow(postId) {
    // A poke an earlier version kept is read again from the board once after the upgrade, so where to answer it is
    // shown with it.
    await this.pokes.readAgain();
    return this.pokes.show(postId);
  }

  /** Mark a scope as a door: every need in it is a poke, with the poke tag or without. */
  /**
   * Mark a scope as a door: every need in it is a poke, with the poke tag or without. A door made for one invitation is
   * the owner's from then on: its mark goes, and the scope stays until the owner removes it. Kept, the mark took out a
   * door the owner had just said should stay, with its key (a review of 12 December 2026).
   */
  async pokeDoor(name, on = true) {
    const said = await this.pokes.setDoor(name, on);
    const entry = this.scopeNamed(name);
    if (Object.hasOwn(entry, "once")) {
      await this.keepScopes(this.scopes.map((one) => (one === entry ? Object.fromEntries(Object.entries(one).filter(([field]) => field !== "once")) : one)), this.scopesAside,
        `the door ${entry.name} was set, and its mark for one invitation could not be taken off`);
    }
    return said;
  }

  pokeListen(on) {
    return this.pokes.setListen(on);
  }

  /**
   * Whether this machine's clock is trusted, or, given trusted or untrusted, its owner saying so (step 4d of first contact):
   * on a machine whose clock is not, what comes over the local network is measured from when it came.
   */
  async pokeClock(state = null) {
    if (state === null || state === undefined) return clockSaid(await this.pokes.clockTrusted());
    if (state !== "trusted" && state !== "untrusted") throw runtimeError("invalid_clock", "the clock is trusted or untrusted");
    return this.pokes.setClock(state === "trusted");
  }

  /**
   * Ask someone to get in touch: a contact invitation, which on the board is a need as it always was.
   *
   * A person, an agent or a device on either side: nothing on the wire says which. to is the recipient's exact hash
   * prefix, or the name of a partner in this address book, so a friend already known is poked without being added
   * again; the poke goes on the open board with the tag poke.<prefix>, or with scope, the name of a scope held here,
   * into that scope with the same tag. door is the name of a scope held here that the recipient gave out as a door:
   * every need there is a poke for it, so no tag is needed. The post carries this runtime's reply inbox in its signed
   * body, so the recipient can answer once and the conversation go on from there. Without words the client says a
   * short default, since the board asks for a title and a text. Words given are kept as they are, a question or a
   * task included, and nothing is read out of them.
   */
  async pokeSend({ to = null, scope = null, door = null, title = null, text = null, ttl = BOARD_TTL, lang = null, card = null, proof = null, over = null } = {}) {
    const given = (value) => value !== null && value !== undefined;
    // over is lan for a poke on the local network, with no service between: sent as one signed datagram to the place on
    // the local network the card names, by the add-on aamio-discovery, and answered over aamio-lan (step 4 of first
    // contact). It goes with a card and its proof alone.
    if (given(over) && over !== "lan") throw runtimeError("invalid_poke", "over is lan, for a poke sent on the local network to the place a card names there; leave it out for the board");
    if (given(over) && !given(card)) throw runtimeError("invalid_poke", "a poke goes over the local network only to the place a signed card names there: give card and proof with it");
    let partner = null;
    let prefix = null;
    let tags;
    let place;
    // card is a signed card and proof the proof beside it, as scope card makes them and aamio-earshot and aamio-qrcast
    // give them: the poke goes through the door on the card, with the tag of the key that made the card, and only an
    // answer signed by that key is the contact's. A card that does not fit its proof, or has ended, posts nothing.
    let knock = null;
    if (given(card)) {
      if (given(to) || given(scope) || given(door)) throw runtimeError("invalid_poke", "a poke sent with a card goes through the door on the card: give card and proof alone, with no to, scope or door");
      // On a machine whose clock its owner does not trust, the end of a card a poke goes to on the local network is left to
      // the machine that made it, which checks the poke against its own clock (step 4d of first contact).
      const judged = over !== "lan" || await this.pokes.clockTrusted();
      knock = cardKnock(card, given(proof) ? proof : null, judged ? this.now() : null, this.keys.public);
      const full = await this.contactsFull("Nothing was posted: a poke sent with a card is sent to be in contact.");
      if (full !== null) throw runtimeError("contacts_full", full);
      tags = [knock.tag];
      place = null;
    } else if (given(proof)) {
      throw runtimeError("invalid_poke", "a proof goes beside the card it is the proof of: give card as well");
    } else if (given(door)) {
      if (given(to) || given(scope)) throw runtimeError("invalid_poke", "a poke goes through a door, or to a recipient on the open board or in a scope: give door alone, or to with an optional scope");
      tags = [];
      place = door;
    } else {
      [prefix, partner] = this.pokeRecipient(to);
      tags = [pokeTag(prefix)];
      place = given(scope) ? scope : null;
    }
    const words = { title: given(title) ? title : DEFAULT_TITLE, text: given(text) ? text : DEFAULT_TEXT };
    for (const [name, value] of Object.entries(words)) {
      if (typeof value !== "string" || !value.trim()) throw runtimeError("invalid_poke", `the ${name} of a poke is text; leave it out for the default`);
    }
    if (over === "lan") return this.pokeOverLan(knock, card, words.title, words.text, ttl);
    // What boardPost would refuse before its inbox, refused here before this one, so a poke that cannot go costs nothing.
    if (place !== null && place !== undefined) this.scopeNamed(place);
    // A poke has an inbox of its own, opened now for the hour the service gives a thread, whatever this home holds: the
    // answer is written there, and the contact lasts as long as it takes writes. One that was held could end long before
    // the contact did, and every step to it was refused from then on (a review of 12 December 2026).
    const opened = this.clocks()[1];
    const inbox = await this.ensureBoardInbox(CONTACT_TTL, true);
    const posted = await this.boardPost({ kind: "need", title: words.title, text: words.text, tags, ttl, lang, scope: place, scopeAddress: knock !== null ? knock.address : null, inbox });
    const sent = {};
    for (const [name, value] of [["to", prefix], ["partner", partner], ["scope", given(scope) ? scope : null], ["door", given(door) ? door : null]]) if (value !== null) sent[name] = value;
    if (knock !== null) sent.card = { address: knock.address, key: knock.key, hash_prefix: knock.hash_prefix, name: knock.name, via: knock.via };
    sent.note = "A contact invitation. An answer comes to your board inbox, which read shows, and the conversation goes on from the reply address it gives.";
    posted.poke = sent;
    // The contact of the one who knocks, from the moment the poke is on the board. Who may answer it is what the poke
    // was for: the key on the card or in the address book, a key with the prefix, or whoever reads the door.
    let who;
    if (knock !== null) {
      who = { key: knock.key, expect: { key: knock.key }, via: knock.via, name: knock.name, card: true };
    } else if (given(door)) {
      who = { expect: null };
    } else {
      const named = partner !== null ? this.partnerByName(partner) : null;
      who = named !== null && named !== undefined ? { key: named.key, expect: { key: named.key } } : { expect: { prefix } };
    }
    const postId = isObject(posted.post) ? posted.post.id : null;
    if (typeof postId === "string" && postId) {
      // Counted from before the inbox was asked for, so it never ends after the inbox does.
      const [held, full] = await this.contactHold(postId, "knocker", "The poke is on the board, and its answer is read as before.", { ...who, ttl: OPENED_FOR.get(inbox) }, opened);
      posted.contact = held;
      if (full !== null) posted.contact_note = full;
    }
    return posted;
  }

  // ------------------------------------------------------------------------------------------- the local network --
  //
  // A poke with no service between (step 4 of first contact): signed here as a knock (node-knock.js), sent and heard by
  // the add-on aamio-discovery, which carries text and holds no key, and answered over aamio-lan, which knows a contact's
  // key while the contact lives. Nothing an add-on answers changes this home by itself: poke hear takes in only what it
  // checked here. The same as aamio-python's.

  /** The add-on aamio-discovery, as enabled here, or why a poke on the local network cannot go. */
  async discoveryAddon() {
    const found = (await loadedAddons(this.home)).find((one) => one?.NAME === "discovery");
    if (found === undefined) {
      throw runtimeError("discovery_not_enabled", "a poke on the local network is sent and heard by the add-on aamio-discovery, and it is not enabled here, so nothing was sent. "
        + "npm install aamio-discovery, then aamio addon enable discovery");
    }
    return found;
  }

  /** Where this home's transport on the local network is reached, lan:IP:PORT, as it says it itself: the place a poke on the local network gives for its answer. */
  async lanReachHere() {
    let said = [];
    try {
      said = await this.transportService().hereForAddons();
    } catch (error) {
      this.log?.(`transports: where they are reached could not be read: ${error?.message ?? error}`);
    }
    for (const item of said) {
      if (!isObject(item) || item.medium !== "lan") continue;
      for (const address of item.here ?? []) if (lanKnock.reachOf(address) !== null) return address;
    }
    throw runtimeError("lan_not_here", "this home has no transport on the local network that says where it is reached, so an answer to a poke there could not come, and nothing "
      + "was sent. aamio addon enable lan, and aamio transport here lan says where it is reached");
  }

  /** One call of aamio-discovery's process: its result, or the reason it gave as an error with that code. */
  async discoveryCall(name, args) {
    const manifest = await this.discoveryAddon();
    // Held to the same few calls at once and starts a minute as the add-on's own commands are.
    const limits = addonLimits(manifest.NAME);
    const busy = limits.take();
    if (busy !== null) {
      throw runtimeError(busy, `at most ${ADDON_AT_ONCE} calls of the add-on ${manifest.NAME} run at once and ${ADDON_PER_WINDOW} start per minute here, so nothing was done. Try again shortly`,
        { nothing_went: true });
    }
    let said;
    try {
      said = await (this.discoveryRun ?? runAddon)(manifest, "command", name, args, { stderr: (text) => this.log?.(`discovery: ${String(text).trim()}`),
        clockUntrusted: !(await this.pokes.clockTrusted()) });
    } finally {
      limits.giveBack();
    }
    const result = isObject(said.result) ? said.result : {};
    if (![0, 3].includes(said.exit_code) || ["invalid", "unreachable"].includes(result.status)) {
      // Sure only where the add-on said it itself: it turned the call down before anything went, or no datagram left this
      // machine. A process that stopped or answered nothing readable may have sent.
      const nothingWent = result.status === "invalid" || (result.status === "unreachable" && result.reason === "not_sent" && result.datagrams === 0);
      throw runtimeError(typeof result.reason === "string" ? result.reason : "discovery_failed", `aamio-discovery did not ${name}: ${result.fix ?? said.raw ?? JSON.stringify(said)}`,
        { nothing_went: nothingWent });
    }
    return result;
  }

  /**
   * A poke as one signed datagram on the local network, to the place the card names there, and the contact of the one
   * who knocks held from before it goes, with the key and the place on the card.
   */
  async pokeOverLan(knock, card, title, text, ttl) {
    const target = (knock.via ?? []).find((entry) => lanKnock.reachOf(entry) !== null) ?? null;
    if (target === null) {
      throw runtimeError("card_not_on_lan", "the card names no place on the local network, so a poke cannot go there, and nothing was sent. Send it without --over lan, through the board");
    }
    // Before anything is held: the add-on that sends it, and where the answer comes to.
    await this.discoveryAddon();
    const reach = await this.lanReachHere();
    const life = Math.max(lanKnock.TTL_MIN, Math.min(Math.trunc(Number(ttl)), lanKnock.TTL_MAX));
    let data;
    try {
      data = lanKnock.make(this.keys, card, reach, title, text, Math.floor(this.now()), life);
    } catch (error) {
      if (!(error instanceof lanKnock.NotAKnock)) throw error;
      throw runtimeError("invalid_poke", `a poke on the local network has a title of 1 to ${lanKnock.TITLE_MOST} characters and words of 1 to ${lanKnock.TEXT_MOST}, and fits in `
        + `${lanKnock.MAX_BYTES} bytes, so nothing was sent (${error.reason})`);
    }
    const made = lanKnock.read(data);
    // One knock at a time for the same id, from before its contact is looked for to after it is taken out again: one that
    // failed must not take out the contact an identical one sent at the same moment holds (a review of 13 December 2026).
    const [held, sent] = await this.contactTurn(`lan-knock:${made.id}`, async () => {
      const before = (await this.contactsHeld()).some((one) => isObject(one) && one.id === made.id && one.role === "knocker");
      // Held before the poke goes: an answer comes over the transport only from a contact's key, and may come at once.
      const [mine, full] = await this.contactHold(made.id, "knocker", "A poke on the local network is answered over it, and only to a contact, so nothing was sent.",
        { key: knock.key, expect: { key: knock.key }, pending_lan: target, via: knock.via, name: knock.name, card: true });
      if (mine === null) throw runtimeError("contacts_full", full);
      try {
        // Three times, a second apart: a datagram goes without a receipt, and the one heard first is kept, the rest by id.
        return [mine, await this.discoveryCall("knock", { knock: Buffer.from(data).toString("utf8"), to: target.split(":")[1], port: String(discoveryPort()), repeat: "3", interval: "1" })];
      } catch (error) {
        // Only what surely went nowhere takes the contact out again, and only the one made here now: a knock that may have
        // gone keeps the way its answer comes back for as long as the contact lives (a review of 12 December 2026).
        if (error?.nothing_went === true && !before) await this.contactDrop(made.id, "knocker");
        throw error;
      }
    });
    return {
      post: { id: made.id, over: "lan", to: sent.to ?? null, made_at: made.made_at, expire_at: made.expire_at },
      poke: {
        card: { address: knock.address, key: knock.key, hash_prefix: knock.hash_prefix, name: knock.name, via: knock.via }, over: "lan", reach,
        note: "A contact invitation on the local network. Whoever made the card hears it with aamio poke hear and may answer once, over the local network; the answer "
          + "comes to this home's transport there, and read shows it." + ((await this.pokes.clockTrusted()) ? ""
          : " This machine's clock is not trusted, and the poke carries its time: a machine that trusts its own clock takes it only when the two agree."),
      },
      contact: held,
    };
  }

  /**
   * The door a knock heard here is for, [name, address], or NotAKnock with why not: its card is one this home made, for a
   * scope that is a door here, and the knock is good now and was made while the card was. On a machine whose clock is not
   * trusted, the time the knock carries is not judged, and the card, made here by this clock, must not have ended by it.
   */
  async knockDoor(made, now, trusted = true) {
    let found;
    try {
      found = cards.read(made.card);
    } catch {
      throw new lanKnock.NotAKnock("not_our_card");
    }
    if (found.key !== this.keys.public) throw new lanKnock.NotAKnock("not_our_card");
    const entry = this.scopes.find((one) => one.address === found.address && one.made_here === true) ?? null;
    const doors = entry !== null ? await this.pokes.doors() : [];
    if (entry === null || !doors.includes(entry.name)) throw new lanKnock.NotAKnock("not_a_door");
    if (made.key === this.keys.public) throw new lanKnock.NotAKnock("own_knock");
    if (!trusted) {
      if (found.expires_at !== null && now >= found.expires_at) throw new lanKnock.NotAKnock("card_expired");
      return [entry.name, entry.address];
    }
    if (made.expire_at <= now) throw new lanKnock.NotAKnock("knock_expired");
    if (made.made_at > now + lanKnock.SKEW) throw new lanKnock.NotAKnock("knock_ahead");
    if (found.expires_at !== null && made.made_at >= found.expires_at) throw new lanKnock.NotAKnock("card_expired");
    return [entry.name, entry.address];
  }

  /**
   * Hear the pokes sent to this home on the local network for a while, with aamio-discovery: each one checked here, its
   * signature, the card it knocks on and its time, and kept as a poke from the board is, through the door its card is
   * for. What is not a poke for this home is counted by why, and kept nowhere.
   */
  async pokeHear({ bind, port = null, seconds = null, broadcast = null } = {}) {
    const args = { bind, port: String(port ?? discoveryPort()) };
    if (seconds !== null && seconds !== undefined) args.seconds = String(seconds);
    if (broadcast !== null && broadcast !== undefined) args.broadcast = String(broadcast);
    const begun = this.clocks()[1];
    const result = await this.discoveryCall("listen", args);
    const now = Math.floor(this.now());
    const [, steady, boot] = this.clocks();
    // How long the call took, by the steady clock and rounded up: a calendar clock set while it went on moves nothing here
    // (a review of 13 December 2026).
    const elapsed = Math.max(0, Math.ceil(steady - begun));
    const trusted = await this.pokes.clockTrusted();
    const knocks = Array.isArray(result.knocks) ? result.knocks : [];
    const kept = [];
    const refused = {};
    for (const one of knocks) {
      const text = isObject(one) && typeof one.knock === "string" ? one.knock : "";
      let made;
      let door;
      let address;
      try {
        made = lanKnock.read(text);
        [door, address] = await this.knockDoor(made, now, trusted);
      } catch (error) {
        if (!(error instanceof lanKnock.NotAKnock)) throw error;
        refused[error.reason] = (refused[error.reason] ?? 0) + 1;
        continue;
      }
      if (!trusted) {
        // Its time from when it came: the time it carries is the sender's clock, judged by none here. When it came is what
        // the add-on heard, counted back from the end of the call by the steady clock to before the listening began, so a
        // poke never lives longer than it asked; one the add-on gives no time for counts from the start (a review of 13
        // December 2026). It is kept with the poke as when it came.
        const after = one.heard_after_ms;
        const came = now - elapsed + (Number.isSafeInteger(after) && after >= 0 ? Math.min(Math.floor(after / 1000), elapsed) : 0);
        if (came + made.ttl <= now) {
          refused.knock_expired = (refused.knock_expired ?? 0) + 1;
          continue;
        }
        // Kept with where the steady clock stood when it came, and the name of this start of the machine, so it lives its
        // time on that clock (step 4d of first contact, A).
        made = { ...made, came, expire_at: came + made.ttl, steady: steady - (now - came), boot };
      }
      if (await this.pokes.takeKnock(made, door, address, now)) kept.push(made.id);
    }
    const shown = [];
    for (const postId of kept) {
      const record = await this.pokes.record(postId);
      if (record !== null) shown.push(this.pokes.view(record));
    }
    const said = { heard: knocks.length, pokes: shown, refused, bound: result.bound ?? null, seconds: result.seconds ?? null };
    if (Array.isArray(result.cards) && result.cards.length) said.cards = result.cards;
    said.note = shown.length
      ? `${shown.length} new poke${shown.length === 1 ? "" : "s"} kept, `
        + (trusted ? "each checked here: its signature, the card it knocks on and its time. "
          : "each checked here: its signature and the card it knocks on, and its time counted from when it came, since this machine's clock is not trusted. ")
        + "aamio poke show ID shows one, and aamio poke answer ID --text TEXT answers it once, over the local network."
      : `No new poke for this home was heard. Whoever knocks sends to this machine's address on port ${args.port} with aamio poke send --card --over lan.`;
    return said;
  }

  /**
   * The mark of a first answer on the local network, written to effects.json: before the answer goes, and again with how
   * it went. One that cannot be written stops the answer, which then never went.
   */
  async lanMark(action, mark) {
    const had = Object.hasOwn(this.effects, action);
    const before = this.effects[action];
    this.effects[action] = { ...mark };
    try {
      await this.saveEffects();
    } catch (error) {
      if (had) this.effects[action] = before;
      else delete this.effects[action];
      throw runtimeError("not_saved", `effects.json could not be written (${error?.code || error?.message || error}), so the first answer was not sent: an answer whose mark is not kept could be made twice`);
    }
  }

  /** The contact of this poke and role taken out again: made for an answer that did not go. */
  async contactDrop(postId, role) {
    const held = await this.contactsHeld();
    const kept = held.filter((one) => !(isObject(one) && one.id === postId && one.role === role));
    if (kept.length !== held.length) {
      held.splice(0, held.length, ...kept);
      await this.contactsWrite();
    }
  }

  /**
   * The one first answer to a poke heard on the local network, over aamio-lan to the place it came from, sealed by the
   * carrier. The contact is held first, so the transport knows the key, and the mark of the one answer is written before
   * anything is sent: the same words again give this answer, and other words are a conflict.
   *
   * The mark says attempted before the transport is called: once the bytes are in the carrier's outbox they go, also
   * after a restart, so a home that stops while it sends knows only that the answer may have gone, and never makes it
   * again. Only what the transport refused before anything went, as when the other machine does not answer on the local
   * network, makes it never_sent: the contact is taken out again, and the same words try once more while the poke lives.
   * The caller holds the action's turn.
   */
  async answerOverLan(postId, record, text, action, digest) {
    const key = record.key;
    const reach = lanKnock.reachOf(record.reach);
    try {
      this.keys.seal(key, "");
    } catch (error) {
      throw runtimeError("contact_not_available", `poke ${postId} carries a key that nothing can be sealed to (${error?.message ?? error}), so it cannot be answered, and nothing was sent`);
    }
    const service = this.transportService();
    if ((await service.lanTransportName()) === null) {
      throw runtimeError("lan_not_here", `poke ${postId} came on the local network, and this home has no transport there, so it cannot be answered there, and nothing was sent. aamio addon enable lan`);
    }
    const now = Math.floor(this.now());
    // No longer than the one who knocked holds its contact: an hour from its knock, which is when the poke came here.
    // From when it came, on the steady clock for one measured on it, so a clock set while it waited moves nothing.
    const left = Math.max(0, Math.floor(CONTACT_TTL - pokeAge(record, now, this.clocks()[1])));
    const [held, full] = await this.contactHold(postId, "answerer", "An answer on the local network goes to a contact, so nothing was sent.", { key, lan: reach, ttl: left });
    if (held === null) throw runtimeError("contacts_full", full);
    const mark = {
      action_kind: "contact_reply", action_key: action, post_id: postId, message_id: null, request_text_sha256: digest, action_fingerprint: contactFingerprint(record, text),
      contact_reply_to: null, contact_reply_expires_at: null, w: null, created_at: now, outcome: "attempted", at: now, over: "lan", reach,
    };
    try {
      await this.lanMark(action, mark);
    } catch (error) {
      await this.contactDrop(postId, "answerer");
      throw error;
    }
    const body = { post: postId, from: this.keys.hash.slice(0, 8), ...this.conversation(key), text };
    // As a message to a partner over a transport waits: a work budget holds it, and without one it waits as long as the
    // medium needs.
    const budget = this.workBudget;
    const wait = budget === undefined || budget === null ? transportTiming.waitDefault : Math.max(1, Math.min(transportTiming.waitDefault, Math.floor(budget)));
    let result;
    try {
      result = await service.send(new Uint8Array(Buffer.from(key, "base64url")), new TextEncoder().encode(JSON.stringify(body)), wait, budget === undefined || budget === null);
    } catch (error) {
      // An error of aamio's own, with its code in lower case, is raised before the bytes are in the carrier's outbox:
      // nothing went. Any other may have come after, and the mark stays attempted.
      if (typeof error?.code !== "string" || !/^[a-z][a-z0-9_]*$/.test(error.code) || error.code === "runtime_closed") throw error;
      await this.contactDrop(postId, "answerer");
      Object.assign(mark, { outcome: "never_sent", at: Math.floor(this.now()), error: error.code });
      try {
        await this.lanMark(action, mark);
      } catch (kept) {
        // The mark stays attempted, so the answer is never made again: whether it went stays unknown.
        this.log?.(`contacts: ${kept.message}`);
      }
      throw runtimeError(error.code, `${String(error.message).trimEnd()} The first answer to poke ${postId} did not go, and no contact is held for it.`);
    }
    Object.assign(mark, { message_id: result.mark, outcome: result.status === "confirmed" ? "delivered" : "unknown", at: Math.floor(this.now()) });
    try {
      await this.lanMark(action, mark);
    } catch (kept) {
      // It went: the mark kept says attempted, which never makes it again, and the outcome is said as it is.
      this.log?.(`contacts: ${kept.message}`);
    }
    const archiveError = await this.archiveSafely("board", { kind: "answered", at: this.now(), post: postId, over: "lan", reach, status: result.status, message_id: result.mark,
      outcome: mark.outcome, body, contact: action }, `the answer ${result.mark}`);
    const answer = this.contactOutcome(mark, false);
    if (archiveError !== null) answer.archive_error = archiveError;
    return answer;
  }

  /**
   * Where a contact is reached on the local network, lan:IP:PORT, or null: where the two met there, or, while a poke sent
   * there waits for its answer, where it went. Never what a card only said of its owner: a card used on the board opens no
   * way in on the local network (a review of 12 December 2026).
   */
  static lanRouteOf(record) {
    if (!isObject(record)) return null;
    const met = lanKnock.reachOf(record.lan);
    if (met !== null) return met;
    if (record.role === "knocker" && contactReplyAddress(record.w) === null) return lanKnock.reachOf(record.pending_lan);
    return null;
  }

  lanRoutesFrom(records) {
    const routes = new Map();
    for (const record of records ?? []) {
      const key = isObject(record) ? record.key : null;
      const address = NodeRuntime.lanRouteOf(record);
      // A copy of the record, so its time is told again each time the route is asked for.
      if (typeof key === "string" && isKey(key) && address !== null && key !== this.keys.public) routes.set(key, { address, record: { ...record } });
    }
    return routes;
  }

  /** Where each contact is reached on the local network, as the transport that carries lan takes it: kept beside the contacts. */
  lanRoutesHeld() {
    this.lanRoutes = this.lanRoutesFrom(this.contacts);
  }

  /**
   * key -> where a live contact is reached on the local network, lan:IP:PORT: what the contacts last held said, and each
   * only while its contact has time left, told now. Never a partner's binding: what a contact is reached by ends with it,
   * and nothing of it is written for the transports (step 4 of first contact).
   *
   * Asked before this process has read its contacts, it reads contacts.json as it is, and writes nothing: a home started
   * again before the answer to its poke came knew none of them, and the transport turned the answer away (a review of 12
   * December 2026).
   */
  lanRoutesNow() {
    if (this.lanRoutes === null) {
      let listed = [];
      try {
        const text = readFileSync(join(this.home, "contacts.json"), "utf8");
        // One byte order mark at the start is not the file's, as loadJson reads it.
        const kept = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
        if (isObject(kept) && Array.isArray(kept.contacts)) listed = kept.contacts;
      } catch {
        listed = [];
      }
      this.lanRoutes = this.lanRoutesFrom(listed);
    }
    const [wall, steady, boot] = this.clocks();
    const out = {};
    for (const [key, one] of this.lanRoutes) if (contactLeft(one.record, wall, steady, boot) > 0) out[key] = one.address;
    return out;
  }

  // ------------------------------------------------------------------------------------------------ contacts --
  //
  // Two keys that have knocked and answered, and how they reach each other, for at most an hour: node-contact.js says
  // what one is. Here they are held: in contacts.json in the home, since on the command line every command is a
  // process of its own, at most CONTACTS_MOST at a time, and each for as long as the machine's steady clock says.

  /** The calendar clock, the steady clock and the name of this start of the machine, as a contact is held to them. */
  clocks() {
    return this.contactClock !== null ? this.contactClock() : [this.now(), Number(process.hrtime.bigint()) / 1e9, bootId()];
  }

  /**
   * The live contacts, oldest first, read from the home once. One that is over is taken out, and out of the file with
   * it. What is no record in the file has no time left, and goes out with the ones that are over.
   */
  async contactsHeld() {
    if (this.contacts === null) {
      // A damaged file may still hold a pairing tied to a message in the outbox. Show what can be read, but
      // do not replace the file or start work that requires writing it until it is restored and the home reopened.
      const [listed, unread] = await this.contactsRead();
      this.contactsUnread = unread;
      this.contacts = listed;
      this.lanRoutesHeld();
    }
    const [wall, steady, boot] = this.clocks();
    const live = this.contacts.filter((one) => contactLeft(one, wall, steady, boot) > 0);
    if (live.length !== this.contacts.length) {
      // The same list, made shorter: one a caller holds is the one written, and a contact added to it is kept (a review
      // of 12 December 2026, where a list put in its place lost the contact added to the one held). Not written back while
      // the file says nothing sure: it stays as it was for the next process to find, and a step this process would not
      // forget is not forgotten by the next one (a review of 13 December 2026).
      this.contacts.splice(0, this.contacts.length, ...live);
      if (!this.contactsUnread) await this.contactsWrite();
    }
    return this.contacts;
  }

  /**
   * contacts.json read once: what it lists, and whether it says nothing sure of the contacts. A file that is not there holds
   * none. One that is empty, which this home never writes, cannot be read, holds no list of them, or lists a row that is no
   * contact as one is written says nothing sure of them, and what it lists is read as far as it goes. Both come from the
   * same bytes: a second read that failed alone was taken for no contacts (a review of 13 December 2026).
   */
  async contactsRead() {
    let text;
    try {
      text = await readFile(join(this.home, "contacts.json"), "utf8");
    } catch (error) {
      return [[], error?.code !== "ENOENT"];
    }
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    if (!text.trim()) return [[], true];
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      return [[], true];
    }
    if (!isObject(value) || !Array.isArray(value.contacts)) return [[], true];
    // A row is a contact as one is written when it has what a contact has, whatever its time left.
    const wellFormed = (one) => isObject(one) && Number.isInteger(one.made_at) && typeof one.steady === "number" && contactLeft(one, one.made_at, one.steady, one.boot) > 0;
    return [[...value.contacts], value.contacts.some((one) => !wellFormed(one))];
  }

  /** Call after contactsHeld, before an operation that requires a contact or writes the file. */
  contactsRequired() {
    if (this.contactsUnread) {
      throw runtimeError("state_unreadable", "contacts.json could not be read in full. Restore the file and reopen this home before working with its contacts.");
    }
  }

  /** contacts.json, written whole, or the reason it could not be: for what a read takes into a contact, which is not taken when it cannot be kept. */
  async contactsKeep() {
    this.contactsRequired();
    await this.saveJson("contacts.json", { version: 1, contacts: this.contacts });
    this.lanRoutesHeld();
  }

  /** The ids of the live contacts of this home, for what is kept while they live; none where they cannot be read. */
  async contactIds() {
    try {
      return new Set((await this.contactsHeld()).map((one) => (isObject(one) ? one.id : null)));
    } catch {
      return new Set();
    }
  }

  /**
   * contacts.json, written whole. One that cannot be written costs the contacts their life past this process, and
   * never the poke or the answer that made them.
   */
  async contactsWrite() {
    this.contactsRequired();
    this.lanRoutesHeld();
    try {
      await this.saveJson("contacts.json", { version: 1, contacts: this.contacts });
    } catch (error) {
      this.note("contacts", "not_saved", `contacts.json could not be written (${error?.code || error?.message || error}), so the contacts of this home are held by this process alone.`);
    }
  }

  /** The live contacts of this home, oldest first: who, how they are reached, and the seconds each has left. */
  async contactList() {
    const held = await this.contactsHeld();
    const [wall, steady, boot] = this.clocks();
    return held.map((one) => contactSummary(one, contactLeft(one, wall, steady, boot)));
  }

  /** null while this home has room for one more contact, else the words that say it has none. */
  async contactsFull(then) {
    const held = await this.contactsHeld();
    this.contactsRequired();
    if (held.length < CONTACTS_MOST) return null;
    const [wall, steady, boot] = this.clocks();
    const soonest = Math.ceil(Math.min(...held.map((one) => contactLeft(one, wall, steady, boot))));
    return `${CONTACTS_MOST} contacts are live in this home, which is the most it holds, so no contact is held for this one: what needs a contact waits until one of them ends, the first in ${soonest} seconds. ${then}`;
  }

  /**
   * [the contact as it is shown, null], or [null, why none is held] when the home is full.
   *
   * One contact for a poke and a role: asked for again it is the one there is, with the time it has left. ttl in who
   * is how long the address it was made over takes writes, counted from now, or from since, a reading of the steady
   * clock before now: a contact lasts no longer, and never more than an hour.
   */
  async contactHold(postId, role, then, who = {}, since = null) {
    const held = await this.contactsHeld();
    if (this.contactsUnread) {
      // A service poke without a card and an answer on the board may still go, just as when all slots are in use.
      if (who.lan || who.pending_lan || who.card) this.contactsRequired();
      return [null, `contacts.json could not be read in full, so no contact was held. Restore it and reopen this home. ${then}`];
    }
    const [wall, steady, boot] = this.clocks();
    const there = held.find((one) => one.id === postId && one.role === role);
    if (there !== undefined) return [contactSummary(there, contactLeft(there, wall, steady, boot)), null];
    const full = await this.contactsFull(then);
    if (full !== null) return [null, full];
    // What has gone since, taken off: nothing at all when the two readings are the same.
    const record = contactRecord(postId, role, { wall, steady, boot, ...who, ...(since !== null ? { ttl: who.ttl - (steady - since) } : {}) });
    held.push(record);
    await this.contactsWrite();
    return [contactSummary(record, contactLeft(record, wall, steady, boot)), null];
  }

  /**
   * The contact of the one who is knocked on, from the moment its first answer has left this machine: made from the
   * outbox entry alone, so a retry that sends the answer makes it as the answer itself does.
   */
  async contactAnswered(entry) {
    if (!isObject(entry) || entry.action_kind !== "contact_reply" || !["delivered", "unknown", "attempted"].includes(outboxOutcome(entry))) return [null, null];
    if (typeof entry.post_id !== "string" || !entry.post_id) return [null, null];
    // As long as the poke's inbox takes writes: what the service said it had left when it took the answer, or, with no
    // word from it, what the poke had left when the answer was made, since the board keeps no post longer than the
    // inbox behind it.
    const left = entry.w_seconds_left;
    return this.contactHold(entry.post_id, "answerer", "The answer went as before, and the conversation goes on from the reply address in it.",
      { key: entry.to_key ?? null, w: entry.w ?? null, ...(Number.isInteger(left) ? { ttl: left } : {}) });
  }

  /**
   * A verified, sealed message that names a poke sent from here. The first one from a key the poke was for opens the
   * contact: its key and its reply address are held from then on. One from another key is handed over as any message
   * is, and is said not to be the contact's.
   */
  async contactAnswerCame(channel, entry) {
    const postId = entry.body.post;
    if (typeof postId !== "string" || entry.encrypted !== true) return;
    const record = (await this.contactsHeld()).find((one) => one.id === postId && one.role === "knocker");
    if (record === undefined) return;
    const why = contactFits(record, entry.from_key);
    if (why !== null) {
      this.note("contact " + postId, "contact_mismatch", `A message on ${channel.label} names poke ${postId}, and ${why}. It is handed over as any message from that key is, and it is not the answer the contact waits for.`, channel.w);
      return;
    }
    const w = contactReplyAddress(entry.body.reply_to);
    // An answer over the transport that carries lan, to a poke sent on the local network: the place it went is where the
    // contact is reached from now on, as a reply address is over the service.
    const lan = entry.mark !== null && entry.mark !== undefined ? lanKnock.reachOf(record.pending_lan) : null;
    if (record.key === entry.from_key && (record.w !== null || w === null) && ((record.lan ?? null) !== null || lan === null)) return;
    const had = { key: record.key, w: record.w, lan: record.lan ?? null, pending_lan: record.pending_lan ?? null };
    record.key = entry.from_key;
    if (record.w === null && w !== null) record.w = w;
    if ((record.lan ?? null) === null && lan !== null) [record.lan, record.pending_lan] = [lan, null];
    try {
      await this.contactsKeep();
    } catch (error) {
      Object.assign(record, had);
      if (error?.code === "runtime_closed") throw error;
      throw new ContactsNotKept(error);
    }
    const [wall, steady, boot] = this.clocks();
    const shown = contactSummary(record, contactLeft(record, wall, steady, boot));
    const where = shown.w ? `, at the reply address ${shown.w}` : shown.lan ? `, on the local network at ${shown.lan}` : "";
    this.note("contact " + postId, "contact_open", `Poke ${postId} was answered by the key with prefix ${shown.hash_prefix}${record.card === true ? ", the key its card named" : ""}. You are in contact for ${shown.ends_in} more seconds${where}.`, channel.w);
  }

  /**
   * A read never fails because a contact could not be looked at: whatever goes wrong there costs the contact, never the
   * message, which is handed over as it is, and it is said in attention. A message that opens a contact or moves a
   * pairing, where contacts.json cannot be written, is not taken at all: false, and the read stops before it and takes
   * it again at its next round. Handed over, its step was lost to the next process, since its bytes were a replay from
   * then on (a review of 12 December 2026).
   */
  async contactSafely(channel, entry) {
    try {
      await this.contactAnswerCame(channel, entry);
    } catch (error) {
      if (error instanceof ContactsNotKept) return this.contactNotKept(channel, entry, error);
      if (error?.code === "runtime_closed") throw error;
      this.note("contacts", "contact_failed", `The contacts of this home could not be looked at for message ${entry.seq} on ${channel.label} (${error?.name ?? "Error"}). The message is handed over as it is, and no contact was opened by it.`, channel.w);
    }
    try {
      await this.pairCame(channel, entry);
    } catch (error) {
      if (error instanceof ContactsNotKept) return this.contactNotKept(channel, entry, error);
      if (error?.code === "runtime_closed") throw error;
      this.note("contacts", "pair_failed", `A step of a pairing in message ${entry.seq} on ${channel.label} could not be taken (${error?.name ?? "Error"}). The message is handed over as it is, and the pairing is as it was.`, channel.w);
    }
    return true;
  }

  contactNotKept(channel, entry, error) {
    const cause = error.cause ?? error;
    this.note("contacts", "contact_unsaved", `Message ${entry.seq} on ${channel.label} opens a contact or moves a pairing here, and contacts.json could not be written `
      + `(${cause?.code || cause?.name || "Error"}), so this read stopped before it and takes it again at the next read. ${this.writeAdvice(cause)}`, channel.w);
    return false;
  }

  // ------------------------------------------------------------------------------------------------- pairing --
  //
  // The last step of a first contact: two keys in contact become partners, when each owner has said the six digits the
  // other side shows (node-pair.js). Here the pairing is kept with its contact, its steps are sent and read, and the
  // partner is written. A read sends nothing: every step leaves in a pokePair the owner asked for.

  /**
   * work run when every step asked for before it, for the same contact, has finished: one turn for each contact's
   * pairing, held while a step is decided and sent.
   */
  async pairTurn(postId, work) {
    const turns = (this.pairTurns ??= new Map());
    const before = turns.get(postId) ?? Promise.resolve();
    let finished;
    const turn = new Promise((resolve) => { finished = resolve; });
    const mine = before.then(() => turn);
    turns.set(postId, mine);
    await before;
    try {
      return await work();
    } finally {
      finished();
      if (turns.get(postId) === mine) turns.delete(postId);
    }
  }

  /** The live contact with this id, the one of a poke sent from here before one answered here, or null. */
  async contactRecordOf(postId) {
    const held = (await this.contactsHeld()).filter((one) => isObject(one) && one.id === postId);
    return held.find((one) => one.role === "knocker") ?? held[0] ?? null;
  }

  /**
   * Write a pairing down with its contact before its step is sent. One that cannot be written is not begun: on the
   * command line the next command is another process, which would know nothing of a number this one locked.
   */
  async pairKeep(record, pair) {
    this.contactsRequired();
    const absent = !Object.hasOwn(record, "pair");
    const before = record.pair;
    record.pair = pair;
    try {
      await this.saveJson("contacts.json", { version: 1, contacts: this.contacts });
    } catch (error) {
      if (absent) delete record.pair;
      else record.pair = before;
      if (error?.code === "runtime_closed") throw error;
      throw runtimeError("not_saved", `contacts.json could not be written (${error?.code || error?.message || error}), so nothing was sent and the pairing is as it was. ${this.writeAdvice(error)}`);
    }
  }

  /**
   * Send one step to the contact, sealed, and keep which message carried it. The outbox entry says which pairing and
   * which step it is, so a step whose id was never written back is found again rather than sent as new bytes, and a step
   * that has not reached them goes again at the next aamio poke pair (a review of 12 December 2026).
   */
  async pairSend(postId, key, w, message) {
    // A contact with no reply address at the service is one from the local network: the step goes over aamio-lan.
    if (w === null) return this.pairSendLan(postId, key, message);
    let failed = null;
    let messageId = null;
    const extra = { pair_id: postId, pair_step: message.step, pair_digest: pairDigest(message) };
    try {
      messageId = (await this.sendTo({ w, key, partner: null }, { text: PAIR_TEXT, data: { aamio_pair: message }, outboxExtra: extra })).message_id ?? null;
    } catch (error) {
      if (error?.code !== "send_failed") throw error;
      failed = error;
      messageId = error.message_id ?? null;
    }
    const record = await this.contactRecordOf(postId);
    const pair = pairOf(record);
    if (pair !== null && isObject(pair.out) && pair.out.step === message.step) {
      const out = { step: message.step, id: messageId };
      if (typeof messageId === "string" && Object.hasOwn(this.outbox, messageId) && outboxOutcome(this.outbox[messageId]) === "delivered") out.delivered = true;
      record.pair = { ...pair, out };
      await this.contactsWrite();
    }
    if (failed !== null) throw failed;
  }

  /** How long a step over aamio-lan waits for its receipt: as a message to a partner over a transport, held to a work budget where one is set. */
  pairWait() {
    const budget = this.workBudget;
    return budget === undefined || budget === null ? transportTiming.waitDefault : Math.max(1, Math.min(transportTiming.waitDefault, Math.floor(budget)));
  }

  /**
   * One step to a contact from the local network, over aamio-lan, sealed by the carrier (step 4c of first contact). Every
   * try of the step is kept: the mark the carrier gave it is written into the pairing as soon as the message is in the
   * carrier's outbox, before its receipt is waited for, and how far it came once the send returns. A step whose mark was
   * lost to a stop between the two goes again as a new message, which the other side takes as the same step. What the
   * transport refused before anything went leaves the pairing as it was, and aamio poke pair sends the step again.
   */
  async pairSendLan(postId, key, message) {
    const service = this.transportService();
    if ((await service.lanTransportName()) === null) {
      throw runtimeError("lan_not_here", `the contact ${postId} is on the local network, and this home has no transport there, so the step was not sent. aamio addon enable lan`);
    }
    const content = new TextEncoder().encode(JSON.stringify({ from: this.keys.hash.slice(0, 8), text: PAIR_TEXT, data: { aamio_pair: message }, ...this.conversation(key) }));
    // A receipt for any try is the step delivered, a late one for an earlier try as well (a review of 13 December 2026).
    const tried = (out, mark, status) => {
      const tries = out.over === "lan" && Array.isArray(out.tries) ? out.tries.filter((one) => typeof one === "string") : [];
      return { ...out, id: mark, over: "lan", tries: tries.includes(mark) ? tries : [...tries, mark], status };
    };
    const write = async (change) => {
      const record = await this.contactRecordOf(postId);
      const pair = pairOf(record);
      if (pair === null || !isObject(pair.out) || pair.out.step !== message.step) return;
      const out = change(pair.out);
      if (out !== null && JSON.stringify(out) !== JSON.stringify(pair.out)) {
        record.pair = { ...pair, out };
        await this.contactsWrite();
      }
    };
    // Told by the transport once the message is in the carrier's outbox: it goes from here on, also after a restart, so
    // the pairing knows which one carries its step before the receipt is waited for.
    const queued = async (mark) => {
      try {
        await write((out) => tried(out, mark, "queued"));
      } catch (error) {
        this.log?.(`contacts: the step ${message.step} of the pairing with ${postId} is in the carrier's outbox as ${mark}, and that could not be written down: ${error?.message ?? error}`);
      }
    };
    const budget = this.workBudget;
    const stretch = budget === undefined || budget === null;
    const pk = new Uint8Array(Buffer.from(key, "base64url"));
    let result;
    try {
      result = await service.send(pk, content, this.pairWait(), stretch, queued);
      if (result.status === "unknown" && result.ended !== null && result.ended !== undefined) {
        // The other side said it did not store it, as when its aamio started again after the session was opened: the
        // carrier asks for it to go again as a new message, in a new session, and so it does here, once.
        const first = result.mark;
        await write((out) => tried(out, first, "unknown"));
        result = await service.send(pk, content, this.pairWait(), stretch, queued);
      }
    } catch (error) {
      // An error of aamio's own, with its code in lower case, is raised before the bytes are in the carrier's outbox:
      // nothing went.
      if (typeof error?.code !== "string" || !/^[a-z][a-z0-9_]*$/.test(error.code) || error.code === "runtime_closed") throw error;
      throw runtimeError(error.code, `${String(error.message).trimEnd()} The step of the pairing with the contact ${postId} did not go. Their aamio has to run on the local network, `
        + `as aamio serve, aamio read --wait or aamio listen, and aamio poke pair ${postId} sends it again.`);
    }
    const { mark, status } = result;
    await write((out) => (out.id === null || out.id === undefined || out.id === mark || out.over === "lan"
      ? { ...tried(out, mark, status), ...(status === "confirmed" ? { delivered: true } : {}) } : null));
    return null;
  }

  /**
   * How far the step this side sent last on the local network has come, asked of the carrier for each of its tries and
   * written into the pairing. With push, a step still in the carrier's outbox goes again with the transports running here,
   * and its receipt is waited for, since a message in the outbox goes only while a carrier runs.
   */
  async pairLanRefresh(postId, push = false) {
    const triesOf = (out) => (Array.isArray(out.tries) ? out.tries : [out.id]).filter((one) => typeof one === "string");
    const record = await this.contactRecordOf(postId);
    const pair = pairOf(record);
    const out = pair !== null ? pair.out : null;
    if (!isObject(out) || out.over !== "lan" || out.delivered === true) return;
    const tries = triesOf(out);
    if (!tries.length) return;
    const service = this.transportService();
    const said = Object.fromEntries(tries.map((mark) => [mark, service.outcome(mark).status]));
    const waitingOf = () => tries.filter((mark) => said[mark] === "handed_over" || said[mark] === "queued");
    let waiting = waitingOf();
    if (push && !Object.values(said).includes("confirmed") && waiting.length) {
      const last = waiting[waiting.length - 1];
      said[last] = (await service.settle(last, this.pairWait())).status;
      waiting = waitingOf();
    }
    // Delivered once any try has its receipt; under way while any is still with the carrier, which sends it again itself;
    // else every try is used up or was not stored, and the step goes again as a new message.
    const status = Object.values(said).includes("confirmed") ? "confirmed" : waiting.length ? said[waiting[waiting.length - 1]] : "unknown";
    const held = await this.contactRecordOf(postId);
    const pairHeld = pairOf(held);
    if (pairHeld === null || !isObject(pairHeld.out) || pairHeld.out.over !== "lan" || JSON.stringify(triesOf(pairHeld.out)) !== JSON.stringify(tries)) return;
    const next = { ...pairHeld.out, status, ...(status === "confirmed" ? { delivered: true } : {}) };
    if (JSON.stringify(next) !== JSON.stringify(pairHeld.out)) {
      held.pair = { ...pairHeld, out: next };
      await this.contactsWrite();
    }
  }

  /**
   * The first answer from here to a poke heard on the local network, when how it went was open when it was sent: asked of
   * the carrier again, and pushed with the transports running when it is still in the carrier's outbox. Its mark becomes
   * delivered once the receipt has come. A pairing waits for that answer, and over aamio-lan a receipt can come long after
   * the answer was sent.
   */
  async lanAnswerRefresh(postId) {
    const record = await this.contactRecordOf(postId);
    if (record === null || record.role !== "answerer") return;
    const action = contactActionKey(this.keys.hash, this.boardIdentity(), postId);
    const mark = this.contactAction(action, postId);
    if (!isObject(mark) || Object.hasOwn(mark, "envelope") || mark.over !== "lan" || !["unknown", "attempted"].includes(mark.outcome) || typeof mark.message_id !== "string") return;
    // Written back under the key it was made under, which is another when the board had another name then.
    const under = typeof mark.action_key === "string" && mark.action_key ? mark.action_key : action;
    const service = this.transportService();
    let said = service.outcome(mark.message_id);
    if (said.status === "handed_over" || said.status === "queued") said = await service.settle(mark.message_id, this.pairWait());
    if (said.status !== "confirmed") return;
    try {
      await this.lanMark(under, { ...mark, outcome: "delivered", at: Math.floor(this.now()) });
    } catch (error) {
      this.log?.(`contacts: ${error?.message ?? error}`);
    }
  }

  /**
   * The outbox entry that carries the step this side sent last: a try of it that reached them, or else one whose outcome
   * is open, the same contact, the same key, the same step and the same bytes of the step, the latest of them; else the
   * one its id names, or, when the id was never written back, the first by what it is. null when there is none. The id
   * is written after the send, so a stop between the two left it on an earlier try, and the step went again as new bytes
   * after one that had reached them (a review of 12 December 2026).
   */
  pairSent(record, postId, pair) {
    const out = pair.out;
    const message = pairMessage(pair, postId);
    const digest = message === null ? null : pairDigest(message);
    const same = digest === null ? [] : Object.values(this.outbox).filter((one) => isObject(one) && one.pair_id === postId && one.to_key === record.key
      && one.pair_step === out.step && one.pair_digest === digest);
    // The latest by when it was made, and of two made in the same second the one written to the outbox last: a second is
    // no order, and the id the pairing names may be the earlier try (a review of 13 December 2026).
    const at = (one) => (typeof one.created_at === "number" ? one.created_at : 0);
    for (const chosen of [same.filter((one) => outboxOutcome(one) === "delivered"), same.filter((one) => outboxOpen(one) || one.status === "working")]) {
      if (chosen.length > 0) return chosen.reduce((best, one) => (at(one) >= at(best) ? one : best));
    }
    if ((out.id ?? null) !== null) return typeof out.id === "string" && Object.hasOwn(this.outbox, out.id) && isObject(this.outbox[out.id]) ? this.outbox[out.id] : null;
    return same[0] ?? null;
  }

  /**
   * How the step this side sent last stands: [state, entry]. state is none, delivered, unsent (it never left, or nothing
   * of it was stored), retry (its outcome is open, or a refusal worth another try), sending (its proof of work is being
   * done here) or refused (the other side's inbox will not take it). A step whose id was never written back, as when the
   * process ended between the send and the write, is found by what it is and linked, so it is not sent again as new
   * bytes. A step whose entry was forgotten is read from the mark it left on the pairing.
   */
  async pairOut(record, postId) {
    let pair = pairOf(record);
    let out = pair !== null ? pair.out : null;
    if (!isObject(out) || typeof out.step !== "string") return ["none", null];
    if (out.delivered === true) return ["delivered", null];
    if (Object.hasOwn(out, "refused")) return ["refused", null];
    if (out.over === "lan") {
      // Over aamio-lan the carrier keeps the message: how far it came is what the pairing last heard of it, which
      // pairLanRefresh asks the carrier for. The carrier sends it again itself while its outcome is open; used up or not
      // stored, the step goes again as a new message.
      if (typeof out.id !== "string") return ["unsent", null];
      if (out.status === "confirmed") {
        record.pair = { ...pair, out: { ...out, delivered: true } };
        await this.contactsWrite();
        return ["delivered", null];
      }
      return out.status === "handed_over" || out.status === "queued" ? ["sending", null] : ["unsent", null];
    }
    const entry = this.pairSent(record, postId, pair);
    // Never added, or forgotten when nothing of it was stored. An entry gone with no mark, which only an outbox moved
    // away or a runtime from before pairings leaves, is taken the same way: the step goes again as a new message, and a
    // step the other side has already taken is taken there again as the same, which changes nothing.
    if (entry === null) return ["unsent", null];
    if (out.id !== entry.id) {
      out = { ...out, id: entry.id };
      record.pair = pair = { ...pair, out };
      await this.contactsWrite();
    }
    if (outboxOutcome(entry) === "delivered") {
      record.pair = { ...pair, out: { ...out, delivered: true } };
      await this.contactsWrite();
      return ["delivered", entry];
    }
    if (entry.status === "working") return ["sending", entry];
    if (outboxRetryable(entry)) return ["retry", entry];
    if (outboxOutcome(entry) === "refused") return ["refused", entry];
    return ["unsent", entry];
  }

  /** How this side's own yes stands, for what the owner is told: left (or not said), waiting or sending. */
  async pairYes(record, postId) {
    const pair = pairOf(record);
    if (pair === null || pair.said !== "yes" || !isObject(pair.out) || pair.out.step !== "yes") return "left";
    const [state] = await this.pairOut(record, postId);
    return state === "delivered" ? "left" : state === "sending" ? "sending" : "waiting";
  }

  /**
   * The other side's inbox will not take this side's last step, as when its address has expired: the pairing is over,
   * nobody is added, and it is said. entry is the send's outbox entry, or null when it was forgotten and its mark on the
   * pairing says it.
   */
  async pairUnreachable(record, postId, entry) {
    const pair = pairOf(record);
    const sent = entry !== null ? entry : { id: pair.out.id ?? null, last_status: pair.out.refused ?? null };
    record.pair = { ...pair, state: "over", why: "unreachable" };
    await this.contactsWrite();
    this.note("contact " + postId, "pair_over", `Pairing with the contact ${postId}: ${PAIR_OVER.unreachable} The send was ${sent.id}, answered ${sent.last_status}.`);
  }

  /**
   * Before the outbox entry of the step this side sent last in a pairing goes: how the step ended is written into the
   * pairing, as a forgotten first answer to a poke leaves its mark, so the pairing never takes a missing entry for a step
   * that never left (a review of 12 December 2026). Delivered and refused for good are written down. One of which
   * nothing was stored is due again, and goes as a new message at the next aamio poke pair, which is said. One whose
   * outcome is open is not forgotten while the pairing needs it: forgotten, nothing could tell whether it had reached
   * them. A mark that cannot be written forgets nothing. No turn of the pairing is taken for this, as none of the answer
   * is for a first answer: what a send under way settled while the mark was being written is the mark's to say. What is
   * said beside the forgetting, or null.
   */
  async pairForget(held) {
    const postId = held.pair_id;
    for (;;) {
      const record = await this.contactRecordOf(postId);
      if (this.contactsUnread) {
        // Whether the pairing needs it cannot be told: read as no contacts, it was forgotten, and the next aamio poke pair
        // sent the step again as a new message (a review of 13 December 2026).
        throw runtimeError("state_unreadable", `message ${held.id} is a step of the pairing with the contact ${postId}, and contacts.json could not be read, so `
          + `whether the pairing still needs it cannot be told, and it was not forgotten. Check that ${join(this.home, "contacts.json")} can be read, then do it again`);
      }
      const pair = pairOf(record);
      // Not the step this side sent last, or one that is never sent again: the pairing does not need it.
      if (pair === null || pairMessage(pair, postId) === null || this.pairSent(record, postId, pair) !== held) return null;
      const outcome = outboxOutcome(held);
      let out;
      let said = null;
      if (outcome === "delivered") out = { ...pair.out, id: held.id, delivered: true };
      else if (outcome === "refused" && !outboxRetryable(held)) out = { ...pair.out, id: held.id, refused: held.last_status ?? null };
      else if (outcome === "never_sent" || outcome === "refused") {
        out = { ...pair.out, id: null };
        said = `This was the last step from this side in the pairing with the contact ${postId}, and nothing of it was stored: aamio poke pair ${postId} sends `
          + "the step again as a new message, and the pairing goes on once it has reached them.";
      } else {
        throw runtimeError("pair_step_open", `message ${held.id} is the last step from this side in the pairing with the contact ${postId}, and whether it reached them is `
          + `not known, so it was not forgotten: without it the pairing could never tell. aamio poke pair ${postId} sends the same bytes again. It can be forgotten `
          + "once the pairing is over or the contact has ended.");
      }
      record.pair = { ...pair, out };
      try {
        await this.contactsKeep();
      } catch (error) {
        record.pair = pair;
        if (error?.code === "runtime_closed") throw error;
        throw runtimeError("not_saved", `contacts.json could not be written (${error?.code || error?.message || error}), so message ${held.id} is still in the outbox and nothing was forgotten: `
          + `the pairing it is a step of knows by it how the step went. ${this.writeAdvice(error)}`);
      }
      if (outboxOutcome(held) === outcome) return said;
    }
  }

  /**
   * The step this side sent last, when it has not reached them, goes again before anything else is done: the same bytes
   * while its outcome is open or worth another try, new ones when it never left. One the other side's inbox will not
   * take ends the pairing. Called in the pairing's turn. What this did, or null.
   */
  async pairDeliverPending(postId) {
    // Over aamio-lan, a step still in the carrier's outbox goes with the transports running here, and its receipt is
    // waited for.
    await this.pairLanRefresh(postId, true);
    let record = await this.contactRecordOf(postId);
    const pair = pairOf(record);
    if (pair === null || pair.state === "done") return null;
    if (pair.state === "over" && !(pair.said === "no" && isObject(pair.out) && pair.out.step === "no")) return null;
    let [state, entry] = await this.pairOut(record, postId);
    if (state === "refused") {
      if (pair.state !== "over") await this.pairUnreachable(record, postId, entry);
      return null;
    }
    const key = record.key;
    const w = contactReplyAddress(record.w);
    const lan = w === null ? lanKnock.reachOf(record.lan) : null;
    const message = state === "unsent" ? pairMessage(pairOf(record), postId) : null;
    if (state === "retry") await this.outboxRetry(entry.id);
    else if (message !== null && typeof key === "string" && key && (w !== null || lan !== null)) await this.pairSend(postId, key, w, message);
    else return null;
    record = await this.contactRecordOf(postId);
    if (record !== null && ![undefined, null, "done", "over"].includes(pairOf(record)?.state)) {
      [state, entry] = await this.pairOut(record, postId);
      if (state === "refused") await this.pairUnreachable(record, postId, entry);
    }
    return "sent_again";
  }

  /**
   * The one who was knocked on pairs only once its answer has been delivered: until the one who knocked has read it,
   * that side holds no key to take a step from, and a step that came first would be passed over for good (a review of 12
   * December 2026).
   */
  pairAnswerLeft(record, postId) {
    if (record.role !== "answerer") return;
    const entry = this.contactAction(contactActionKey(this.keys.hash, this.boardIdentity(), postId), postId);
    if (entry === null) return;
    const kept = Object.hasOwn(entry, "envelope");
    const outcome = kept ? outboxOutcome(entry) : entry.outcome;
    if (outcome === "delivered") return;
    if (!kept && entry.over === "lan") {
      throw runtimeError("pair_not_open", `your answer to poke ${postId} has not reached them on the local network yet (its outcome is ${outcome}), and a step of the pairing `
        + `must not reach them before it, so nothing was sent. Their aamio has to run there, as aamio serve, aamio read --wait or aamio listen, and aamio poke pair ${postId} asks again`);
    }
    const messageId = kept ? entry.id : entry.message_id;
    const retry = kept && outboxRetryable(entry) ? `aamio outbox retry --id ${messageId} sends it again.` : "A new pairing needs a new poke.";
    throw runtimeError("pair_not_open", `your answer to poke ${postId} has not been delivered yet (its outcome is ${outcome}), and a step of the pairing must not reach them `
      + `before it, so nothing was sent. ${retry}`);
  }

  /**
   * What the partner is to be called here: the name given, else the one this key has in the address book, else the
   * card's. A new name is held to what a new partner's name is, and never takes another partner's, nor one that differs
   * from another partner's only in upper and lower case, which partnerAdd would refuse after the yes had gone (a review
   * of 12 December 2026).
   */
  pairName(record, name) {
    const known = this.partnerByKey(record.key);
    // Said before the yes goes: after it the other side would have written its partner, and this one could not.
    if (!known && this.partners.length >= MAX_PARTNERS) {
      throw runtimeError("partners_full", bookIsFull(this.partners.length, "there is no room for this one and nothing was sent"));
    }
    let chosen = name;
    if (chosen === null || chosen === undefined) {
      chosen = known ? known.name : record.name ?? null;
      if (typeof chosen !== "string" || !chosen) {
        throw runtimeError("pair_name_needed", `say what this partner is to be called here, with the code: aamio poke pair ${record.id} --code DIGITS --name NAME`);
      }
    }
    const named = this.partners.find((p) => p.name === chosen) ?? null;
    if (named !== null && named.key !== record.key) {
      throw runtimeError("pair_name_taken", `${chosen} is in the address book with another key, and a pairing never takes a name from a partner. Give another name`);
    }
    const near = this.partners.find((p) => p.key !== record.key && p.name !== chosen && p.name.toLowerCase() === chosen.toLowerCase()) ?? null;
    if (near !== null) {
      throw runtimeError("pair_name_taken", `${near.name} is in the address book with another key, and ${chosen} differs from it only in upper and lower case, which would make `
        + "a send by name a guess. Give another name");
    }
    if (named === null && !isNewPartnerName(chosen)) throw runtimeError("invalid_name", NEW_PARTNER_NAME);
    return chosen;
  }

  /** The media this machine has an enabled transport for, as [medium, transport], by transport name. None of them is started. */
  async mediaHere() {
    try {
      return (await this.transportService().mediaForAddons()).map((one) => [one.medium, one.transport]);
    } catch (error) {
      // This runtime writes no log lines, so it is said where the owner reads what went wrong.
      this.note("transports", "pair_failed", `The transports of this home could not be read (${error?.name ?? "Error"}), so the pairing offers the internet alone.`);
      return [];
    }
  }

  /**
   * Become partners with a contact, when both owners want it: the next step of the pairing, or this owner's word.
   *
   * postId is the id of a contact, as poke list shows it: the poke the two met over. Called alone it does the step that
   * is due: it asks, when no pairing has begun, joins, when the other side asked, or shows its number when theirs has
   * come, and says where the pairing stands. From then both sides show six digits, and each owner gets the other side's
   * by a way of their own, side by side or read aloud. code is those digits as the other side shows them: when they are
   * the ones this side shows too, that is this owner's yes, and name is what the partner is called here. The partner is
   * written only when this owner has said yes, that yes has reached them, and the other one's yes has come, with the
   * medium the card named bound when both machines have a transport for it. refuse is this owner's no, before a yes. A
   * step from this side that has not reached them goes again first. A contact has one pairing: however it ends, a new
   * one needs a new poke.
   */
  async pokePair(postId, { code = null, name = null, refuse = false } = {}) {
    const given = (value) => value !== null && value !== undefined;
    // Counted in characters, as aamio-python and aamio-php count it (a review of 12 December 2026).
    if (typeof postId !== "string" || !postId || !postId.isWellFormed() || [...postId].length > 256) {
      throw runtimeError("invalid_pair", "id is the id of a contact, as poke list shows it under contacts");
    }
    if (typeof refuse !== "boolean" || (refuse && (given(code) || given(name)))) throw runtimeError("invalid_pair", "a no is said alone, with no code and no name beside it");
    let digits = null;
    if (given(code)) {
      digits = typeof code === "string" ? code.replaceAll(" ", "") : "";
      if (!PAIR_CODE.test(digits)) throw runtimeError("invalid_pair", "code is the six digits the other side shows");
    }
    if (given(name) && digits === null) throw runtimeError("invalid_pair", "a name is given with the code: it is what the partner is called here once both of you have said yes");
    if (given(name)) checkPartnerName(name);
    await this.contactsHeld();
    this.contactsRequired();
    await this.pairsFinish();
    const did = await this.pairTurn(postId, async () => {
      await this.lanAnswerRefresh(postId);
      const again = refuse ? null : await this.pairDeliverPending(postId);
      const record = await this.contactRecordOf(postId);
      if (record === null) {
        throw runtimeError("contact_not_found", `no live contact with id ${postId} here, so there is nobody to pair with. aamio poke list shows the contacts there are, `
          + "and one lives for at most an hour");
      }
      let pair = pairOf(record);
      const todo = pairNext(pair);
      const key = typeof record.key === "string" && record.key ? record.key : null;
      const w = contactReplyAddress(record.w);
      const lan = w === null ? lanKnock.reachOf(record.lan) : null;
      let message = null;
      let done = again ?? "nothing";
      if (todo !== "done" && todo !== "over") {
        if (key === null || (w === null && lan === null)) throw runtimeError("pair_not_open", `poke ${postId} has not been answered yet, so there is nobody to pair with. A read brings the answer in when it has come`);
        if (!isPairId(postId)) {
          throw runtimeError("pair_not_possible", "the id of this contact is not one a pairing can be made over, so nothing was sent. aamio partner add NAME KEY adds them by hand");
        }
        this.pairAnswerLeft(record, postId);
      }
      if (refuse) {
        if (pair === null) throw runtimeError("pair_not_begun", "no pairing has begun with this contact, so there is nothing to say no to");
        if (pair.said === "yes" && todo !== "done" && todo !== "over") {
          throw runtimeError("pair_already_confirmed", "you have said yes in this pairing, and it may already be with them, so a no cannot take it back and nothing was sent. "
            + "When the pairing is done, aamio partner remove NAME takes them out of your address book");
        }
        if (todo !== "done" && todo !== "over") {
          [pair, message] = pairRefuse(pair, postId);
          done = "said_no";
        }
      } else if (digits !== null) {
        if (["start", "join", "reveal"].includes(todo) || (todo === "wait" && pair.said === null)) {
          throw runtimeError("pair_no_code", `the six digits are not ready on this side yet, so there is nothing to compare. aamio poke pair ${postId} does the step that is due and says where the pairing stands`);
        }
        if (todo === "show") {
          if (digits !== pair.code) {
            throw runtimeError("pair_code_differs", "those are not the six digits this side shows, so nothing was said. If they were typed wrong, give them again. If the other side "
              + `really shows other digits than this side, somebody may stand between you: aamio poke pair ${postId} --no ends it, and nobody is added`);
          }
          const chosen = this.pairName(record, name);
          const offer = pairOffer(record.role, record.via, (await this.mediaHere()).map(([medium]) => medium));
          [pair, message] = pairConfirm(pair, postId, chosen, offer);
          done = "said_yes";
        }
      } else if (todo === "start") {
        [pair, message] = pairStart(postId, this.keys.public, key, randomBytes(PAIR_NUMBER_BYTES).toString("hex"));
        done = "asked";
      } else if (todo === "join") {
        [pair, message] = pairJoin(pair, postId, randomBytes(PAIR_NUMBER_BYTES).toString("hex"));
        done = "joined";
      } else if (todo === "reveal") {
        [pair, message] = pairReveal(pair, postId, this.keys.public, key);
        done = "showed";
      }
      if (message !== null) {
        await this.pairKeep(record, { ...pair, out: { step: message.step, id: null } });
        await this.pairSend(postId, key, w, message);
      }
      return done;
    });
    await this.pairsFinish();
    return this.pairSaid(postId, did);
  }

  /**
   * What the partner of a pairing would be called here: the name given, else the one the key has in the address book,
   * else the card's, held to what a new partner's name is. For a surface that names it to the user before the user's
   * word is said.
   */
  async pokePairName(postId, name = null) {
    const record = await this.contactRecordOf(postId);
    if (record === null) throw runtimeError("contact_not_found", `no live contact with id ${postId} here, so there is nobody to pair with`);
    return this.pairName(record, name);
  }

  /** What a pokePair answers: the contact as it stands, what this call did, and what comes next. */
  async pairSaid(postId, did) {
    const record = await this.contactRecordOf(postId);
    if (record === null) return { contact: null, did, note: "The contact's time ran out, and its pairing with it. Nobody was added: a new pairing needs a new poke." };
    const pair = pairOf(record);
    const [state, entry] = pair !== null && !["done", "over"].includes(pair.state) ? await this.pairOut(record, postId) : ["none", null];
    const yes = await this.pairYes(record, postId);
    const [wall, steady, boot] = this.clocks();
    const shown = contactSummary(record, contactLeft(record, wall, steady, boot));
    const answer = { contact: shown, did, note: pairSaid(postId, shown.pair ?? null, yes) };
    const out = pair !== null && isObject(pair.out) ? pair.out : null;
    if (out !== null && out.over === "lan" && (state === "sending" || state === "unsent")) {
      // The step this side sent last on the local network has not reached them: nothing goes on until it has.
      answer.lan = {
        marks: (Array.isArray(out.tries) ? out.tries : [out.id]).filter((one) => typeof one === "string"), status: out.status ?? null,
        note: state === "sending" ? `The last step from this side is in the carrier's outbox and goes again while a transport runs here: aamio poke pair ${postId} waits for its receipt.`
          : `The last step from this side has not reached them on the local network. Their aamio has to run there, as aamio serve, aamio read --wait or aamio listen, and aamio poke pair ${postId} sends it again.`,
      };
    }
    if (entry !== null && ["retry", "sending", "unsent"].includes(state)) {
      // The step this side sent last has not reached them: nothing goes on until it has.
      answer.outbox = {
        message_id: entry.id, outcome: outboxOutcome(entry),
        note: state === "sending" ? "The last step from this side is still being sent, with the proof of work their inbox asks for."
          : `The last step from this side has not reached them. aamio poke pair ${postId} sends it again.`,
      };
    }
    return answer;
  }

  /**
   * A verified message that carries a step of a pairing: what it was is put in its place for whoever reads the
   * message, and a sealed step from the key its contact is with moves the pairing on. Nothing is sent from here. A step
   * that cannot be written down is not taken: ContactsNotKept, and the read stops before the message.
   */
  async pairCame(channel, entry) {
    const data = entry.body.data;
    if (!isObject(data) || !Object.hasOwn(data, "aamio_pair")) return;
    const raw = data.aamio_pair;
    const named = isObject(raw) && typeof raw.id === "string" ? raw.id : null;
    const step = isObject(raw) && typeof raw.step === "string" ? raw.step : null;
    const put = (taken, note) => {
      data.aamio_pair = { id: named, step, taken, note };
    };
    const [message, why] = pairRead(raw);
    if (message === null) return put("not_read", PAIR_PASSED.not_read.replace("%s", () => why));
    if (entry.encrypted !== true) return put("not_sealed", PAIR_PASSED.not_sealed);
    if (entry.replay || entry.replay_unknown) return put("replay", PAIR_PASSED.replay);
    const record = await this.contactRecordOf(named);
    if (record === null) return put("no_contact", PAIR_PASSED.no_contact);
    if (record.key !== entry.from_key) return put("not_the_contact", PAIR_PASSED.not_the_contact);
    const before = pairOf(record);
    const [pair, taken] = pairTake(before, named, this.keys.public, entry.from_key, message);
    if (pair !== before) {
      const had = Object.hasOwn(record, "pair");
      const kept = record.pair;
      record.pair = pair;
      try {
        await this.contactsKeep();
      } catch (error) {
        if (had) record.pair = kept;
        else delete record.pair;
        if (error?.code === "runtime_closed") throw error;
        throw new ContactsNotKept(error);
      }
    }
    let note = pairTold(taken, named);
    if (taken === "agreed" && (await this.pairYes(record, named)) !== "left") note = PAIR_TOLD_WAITING.replaceAll("%(id)s", named);
    put(taken, note);
    if (Object.hasOwn(PAIR_NOTED, taken)) this.note("contact " + named, PAIR_NOTED[taken], `Pairing with the contact ${named}: ${note}`, channel.w);
  }

  /**
   * The largest view a step can be handed over as, for the weighing: a read's budget has to hold for what it hands over,
   * and the view is put in after the weighing (a review of 12 December 2026).
   */
  pairViewMost(raw) {
    const named = isObject(raw) && typeof raw.id === "string" ? raw.id : null;
    const step = isObject(raw) && typeof raw.step === "string" ? raw.step : null;
    const why = pairRead(raw)[1] || "not_this_version";
    const said = [...Object.keys(PAIR_TOLD).map((taken) => [taken, pairTold(taken, named)]), ["agreed", PAIR_TOLD_WAITING.replaceAll("%(id)s", named)],
      ...Object.entries(PAIR_PASSED).map(([taken, text]) => [taken, taken === "not_read" ? text.replace("%s", () => why) : text])];
    const size = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");
    return said.map(([taken, note]) => ({ id: named, step, taken, note })).reduce((most, view) => (size(view) > size(most) ? view : most));
  }

  /**
   * A message as it is weighed: a step of a pairing at the larger of the view a read puts in its place and the step as
   * it came, which is what is handed over where no view is put in, from a key that is not verified or when taking it
   * failed. The rest as it is.
   */
  weighedAs(entry) {
    const data = isObject(entry.body) ? entry.body.data : null;
    if (!isObject(data) || !Object.hasOwn(data, "aamio_pair")) return entry;
    const most = this.pairViewMost(data.aamio_pair);
    if (Buffer.byteLength(JSON.stringify(most), "utf8") <= Buffer.byteLength(JSON.stringify(data.aamio_pair) ?? "", "utf8")) return entry;
    return { ...entry, body: { ...entry.body, data: { ...data, aamio_pair: most } } };
  }

  /**
   * Write the partner of every pairing both owners have said yes to. Called where nothing is held: when a read has
   * ended, and around a pokePair. What goes wrong costs that pairing its finish for now, and is said.
   */
  async pairsFinish() {
    let due;
    try {
      due = (await this.contactsHeld()).filter((one) => pairOf(one)?.state === "agreed").map((one) => one.id);
      if (this.contactsUnread) return;
    } catch (error) {
      this.note("contacts", "pair_failed", `The contacts of this home could not be looked at for pairings to finish (${error?.name ?? "Error"}).`);
      return;
    }
    for (const postId of due) {
      let waiting;
      try {
        waiting = await this.pairFinish(postId);
      } catch (error) {
        if (error?.code === "runtime_closed") throw error;
        this.note("contact " + postId, "pair_not_finished", `Both of you have said yes in the pairing with the contact ${postId}, and the partner could not be written: ${String(error?.message ?? error).replace(/\.$/, "")}. `
          + `aamio poke pair ${postId} tries again while the contact lives; aamio partner add NAME KEY adds them by hand.`);
        continue;
      }
      if (waiting === "waiting") {
        this.note("contact " + postId, "pair_not_finished", `Both of you have said yes in the pairing with the contact ${postId}, and yours has not reached them `
          + `yet: aamio poke pair ${postId} sends it again, and the partner is written when it has.`);
      }
    }
  }

  /**
   * The partner of one pairing both owners have said yes to: the key into the address book under the name its owner
   * chose, the medium both have bound, and the door that was made for this one invitation taken out. Only once this
   * side's yes has reached them: written before, the partner could be on this side only. Done again it changes nothing,
   * so a finish that stopped halfway is finished by the next. waiting or sending while this side's yes has not reached
   * them, else null.
   */
  async pairFinish(postId) {
    return this.pairTurn(postId, async () => {
      await this.pairLanRefresh(postId);
      const record = await this.contactRecordOf(postId);
      let pair = pairOf(record);
      if (pair === null || pair.state !== "agreed") return null;
      const [state, entry] = await this.pairOut(record, postId);
      if (state === "refused") {
        await this.pairUnreachable(record, postId, entry);
        return null;
      }
      // Not sent, refused for now, its outcome unknown, or still being sent: written now, the partner would be on this
      // side only, which the other side never heard a yes from (a review of 12 December 2026, where a yes that failed on
      // the network still had its outbox id).
      if (state !== "delivered") return state === "sending" ? "sending" : "waiting";
      pair = pairOf(record);
      const key = record.key;
      const role = record.role ?? null;
      const cardVia = (Array.isArray(record.via) ? record.via : []).filter((one) => typeof one === "string");
      const held = this.partnerByKey(key) ?? null;
      const wanted = pair.name;
      const taken = this.partners.filter((p) => p.key !== key && p.name.toLowerCase() === wanted.toLowerCase());
      let name;
      // Added by hand since, under a name of the owner's own, while the name said with the yes went to another partner:
      // the book's name stands.
      if (held !== null && taken.length) name = held.name;
      else if (taken.length) throw runtimeError("pair_name_taken", `${taken[0].name} is now the name of another partner in the address book, so they cannot be written under it`);
      // The name was held to the rule when the yes was said, by whichever runtime said it: it is not held to this
      // runtime's reading of the rule again, which can know fewer letters.
      else name = wanted;
      const medium = pairChosen(role, pair.via, pair.their_via);
      if (held === null || held.name !== name) await this.partnerAdd(name, key, true);
      let bound = null;
      let unbound = null;
      if (medium !== null) {
        const transport = (await this.mediaHere()).find(([carried]) => carried === medium)?.[1] ?? null;
        // Where the card said its owner is reached on that medium, for the one who knocked on it. The other side
        // learns where the knocker is from the first envelope that comes over the transport.
        // The one who was knocked on over the local network knows where the knocker is: the place its poke came from,
        // which the contact holds (step 4c of first contact).
        const address = role === "knocker" ? cardVia.find((one) => one.split(":", 1)[0] === medium && one.includes(":")) ?? null
          : medium === "lan" ? lanKnock.reachOf(record.lan) : null;
        try {
          if (transport !== null) {
            const routes = this.transportService().config.routes(key);
            if (address !== null || !routes.some((route) => route.transport === transport)) await transportBind(this, key, transport, null, address);
            bound = transport;
          }
        } catch (error) {
          unbound = `${name} could not be bound to ${transport} (${String(error?.message ?? error).replace(/\.$/, "")}), so messages to them go over the internet: `
            + `aamio transport bind ${BARE_NAME.test(name) ? name : key} ${transport} binds it by hand.`;
        }
      }
      const now = await this.contactRecordOf(postId);
      if (now !== null) {
        now.pair = { ...(pairOf(now) ?? pair), state: "done", name, bound };
        await this.contactsWrite();
      }
      const said = `The contact ${postId} is your partner now, as ${name} in the address book${bound ? `, bound to ${bound}: messages to them go over it, and aamio transport unbind takes that back` : ""}.`;
      this.note("contact " + postId, "pair_done", said + (unbound ? " " + unbound : ""));
      if (role === "answerer") await this.doorsOnceTidy(postId);
      return null;
    });
  }

  /**
   * Take out the doors that were made for one invitation and have served: the one a pairing was just done through,
   * paired being the poke it began with, and every one whose card ended long enough ago that no poke sent with it is
   * left on the board. Otherwise such doors would fill the places a listener follows. The poke a pairing began with is
   * kept for as long as its contact lives, so its door is found after the poke has ended.
   */
  async doorsOnceTidy(paired = null) {
    try {
      let through = [];
      if (paired !== null) {
        const kept = await this.pokes.record(paired, false);
        through = (Array.isArray(kept?.origins) ? kept.origins : []).filter(isObject).map((one) => one.address).filter((address) => typeof address === "string" && address);
      }
      const now = this.now();
      const due = this.scopes.filter((one) => one.made_here === true && Number.isInteger(one.once) && (through.includes(one.address) || now >= one.once + DOOR_ONCE_GRACE)).map((one) => one.name);
      for (const name of due) {
        try {
          await this.pokes.setDoor(name, false);
          await this.scopeRemove(name);
        } catch (error) {
          // Taken out meanwhile, by another tidy or by hand: there is nothing left to take out.
          if (error?.code === "unknown_scope") continue;
          throw error;
        }
      }
    } catch (error) {
      if (error?.code === "runtime_closed") throw error;
      this.note("pokes", "door_left", `A door made for one invitation could not be taken out (${error?.name ?? "Error"}: ${error?.message ?? error}). It is read as before; aamio scope remove NAME takes it out by hand.`);
    }
  }

  /**
   * [prefix, partner's name or null] for a poke's to: an exact 8-hex prefix, or a partner's name.
   *
   * A name that is also another key's prefix is not guessed between, and an unknown name posts nothing.
   */
  pokeRecipient(to) {
    if (typeof to !== "string" || !to) {
      throw runtimeError("invalid_poke", "to is the recipient's exact hash prefix, 8 lowercase hex characters as aamio whoami shows it, or the name of a partner in your address book");
    }
    let partner;
    try {
      partner = this.partnerByName(to);
    } catch (error) {
      if (error?.code !== "ambiguous_partner") throw error;
      throw runtimeError("invalid_poke", error.message);
    }
    if (partner !== null) {
      const prefix = keyHash(partner.key).slice(0, 8);
      if (CONTACT_PREFIX.test(to) && to !== prefix) {
        throw runtimeError("invalid_poke", `${to} is the name of a partner whose prefix is ${prefix}, and a prefix of its own, so nothing was posted. Give the prefix you mean`);
      }
      return [prefix, partner.name];
    }
    if (CONTACT_PREFIX.test(to)) {
      const known = this.partners.filter((one) => isKey(one.key) && keyHash(one.key).slice(0, 8) === to).map((one) => one.name);
      return [to, known.length === 1 ? known[0] : null];
    }
    throw runtimeError("invalid_poke", `no partner is called ${to} here, and it is not an 8 character prefix, so nothing was posted. to is the recipient's exact hash prefix, or the name of a partner in your address book`);
  }

  /**
   * The one first answer to a poke, by its owner: sealed to the sender's key, signed by this one, to the inbox the
   * poke named, with this runtime's reply address in it. A person or an agent answering as this home.
   *
   * One for each invitation, whoever asks and whatever happens around it. It is written to the outbox with the key of
   * the action and the digest of its exact words before anything is sent, so a second call with the same words gives
   * the same message and its outcome, also after a restart or from another runtime in this home, and never seals a
   * new one; other words are a conflict. A send whose answer was lost is unknown and goes again only as the same
   * bytes, with aamio outbox retry. What it gives back is the outcome, whatever it is: delivered, or what the answer
   * of the service left open. The conversation goes on with ordinary messages to the reply address the answer gives.
   */
  async pokeAnswer(postId, text) {
    if (typeof postId !== "string" || !postId || !postId.isWellFormed() || [...postId].length > 256) {
      throw runtimeError("invalid_answer", "post_id is the id of a poke, as poke list shows it");
    }
    if (typeof text !== "string" || !text.trim()) {
      throw runtimeError("invalid_answer", "the answer to a poke is text; the conversation goes on with ordinary messages to the reply address it gives");
    }
    // Half a character has no bytes: the digest of the words would be of other words than the ones sent.
    if (!text.isWellFormed()) throw runtimeError("invalid_answer", `${unfitText(["the answer", "half a pair"])}, so nothing was sent`);
    const action = contactActionKey(this.keys.hash, this.boardIdentity(), postId);
    const digest = contactTextDigest(text);
    const made = await this.contactTurn(action, async () => {
      const earlier = this.contactAction(action, postId);
      if (earlier !== null) {
        // Before anything is looked up or opened: an answer made earlier has its own kept outcome, also when the poke
        // has expired since. It goes on under the key it was made under, which is another than this process makes
        // when the board had another name then.
        const under = typeof earlier.action_key === "string" && earlier.action_key ? earlier.action_key : action;
        if (earlier.request_text_sha256 !== digest) {
          throw runtimeError("contact_conflict", `poke ${postId} has its first answer already, message ${earlier.id ?? earlier.message_id}, with other words, so nothing more was sent. Go on with an ordinary message to the reply address that answer gave`);
        }
        if (earlier.over === "lan" && earlier.outcome === "never_sent") {
          // Nothing went on the local network: the same words try once more while the poke lives.
          const again = await this.pokes.record(postId);
          if (again !== null && lanKnock.reachOf(again.reach) !== null) return { answer: await this.answerOverLan(postId, again, text, under, digest) };
        }
        return { answer: this.contactOutcome(earlier, true) };
      }
      let record = await this.pokes.record(postId);
      let trouble = null;
      if (record !== null && contactReplyAddress(record.w) === null && lanKnock.reachOf(record.reach) !== null) {
        // Heard on the local network: answered there, over aamio-lan, and never through the board.
        return { answer: await this.answerOverLan(postId, record, text, action, digest) };
      }
      if (record !== null && contactReplyAddress(record.w) === null) {
        // A poke an earlier version kept has no reply address, and gets it when the board is read again from 0, once
        // after the upgrade: an answer asked for first reads it too.
        trouble = await this.pokes.readAgain();
        record = await this.pokes.record(postId);
      }
      if (record === null) throw runtimeError("poke_not_found", `no live poke with id ${postId} here, so nothing was sent. aamio poke list shows the ones there are`);
      const w = contactReplyAddress(record.w);
      if (w === null) {
        if (trouble) {
          throw runtimeError("contact_not_available", `poke ${postId} was kept without its reply address, and reading the board again to find it did not finish (${trouble}), so nothing was sent. Ask again: the reading goes on where it stopped`);
        }
        const back = isKey(record.key) ? `. A poke back reaches its sender: aamio poke send --to ${keyHash(record.key).slice(0, 8)}` : "";
        throw runtimeError("contact_not_available", `poke ${postId} has no reply address here, so it cannot be answered as a contact, and nothing was sent: a version from before 0.7.9 kept it and it was not on the board when this home read it again, or the runtime that sent it named none${back}`);
      }
      try {
        // Before the reply inbox is opened, as in aamio-python. The key on a post is a stranger's: text that is no
        // key, or a key that signs and that nothing can be sealed to, is theirs to have made.
        this.keys.seal(record.key, "");
      } catch (error) {
        throw runtimeError("contact_not_available", `poke ${postId} carries a key that nothing can be sealed to (${error?.message ?? error}), so it cannot be answered, and nothing was sent`);
      }
      // What the inbox asks of writers is read before anything is opened or kept: a requirement this client cannot
      // meet stops here, with nothing made, and the poke can be answered when it can be met.
      const advice = await this.planTo(w);
      // The poke's inbox takes writes until the poke ends at the least, since the board keeps no post longer than the
      // inbox behind it. What it has beyond that the service says when it takes the answer.
      const remaining = Math.max(0, Math.floor(Number(record.expire_at) || 0) - Math.floor(this.now()));
      // The answer's own inbox, opened now for the hour the service gives a thread, whatever this home holds: the
      // knocker writes to it for as long as the contact lasts, and that is never past the knocker's own inbox, which was
      // opened before the poke (a review of 12 December 2026).
      const channel = await this.ensureBoardInbox(CONTACT_TTL, true);
      const body = { post: postId, reply_to: channel.w, from: this.keys.hash.slice(0, 8), ...this.conversation(record.key), text };
      const envelope = this.keys.seal(record.key, JSON.stringify(body));
      const entry = await this.outboxAdd(w, record.key, envelope, body, null, {
        action_key: action, action_kind: "contact_reply", action_fingerprint: contactFingerprint(record, text), request_text_sha256: digest,
        post_id: postId, contact_reply_to: channel.w, contact_reply_expires_at: channel.expire_at, w_seconds_left: remaining,
      });
      // A poke is a post, and binds as one.
      const conflict = this.bindPosted(w, record.key);
      let sent = null;
      let stopped = null;
      try {
        sent = await this.deliver(entry, advice);
      } catch (error) {
        if (!(error instanceof GateStop)) throw error;
        // Stopped at the gate before it left: the entry says so, and the answer says why beside its outcome.
        stopped = error.reason ?? error.message;
      }
      return { entry, body, w, sent, stopped, conflict };
    });
    if (made.answer) return made.answer;
    const { entry, body, w, sent, stopped, conflict } = made;
    const archiveError = await this.archiveSafely("board", { kind: "answered", at: this.now(), post: postId, w, status: sent?.status ?? 0, message_id: entry.id, outcome: entry.status, body, contact: action }, `the answer ${entry.id}`);
    const answer = this.contactOutcome(entry, false);
    if (stopped !== null) answer.stopped = stopped;
    this.sayConflict(answer, conflict);
    // From the moment the answer has left, the two are in contact. A home that holds eight says so beside the outcome,
    // and the answer stands as it went.
    const [, full] = await this.contactAnswered(entry);
    if (full !== null) answer.contact_note = full;
    // Beside the outcome, never instead of it: a delivery whose record, trace or archive could not be written is delivered.
    if (sent?.outboxError) answer.outbox_error = sent.outboxError;
    if (sent?.traceError) answer.trace_error = sent.traceError;
    if (archiveError !== null) answer.archive_error = archiveError;
    return answer;
  }

  /**
   * The board this home posts to and reads, as its client was given it: part of the key a first answer is kept under.
   * The same board under another name gives another key, so an answer is looked for by its poke as well (contactAction).
   */
  boardIdentity() {
    const board = this.client.board?.base;
    return typeof board === "string" && board ? board : this.host;
  }

  /**
   * work run when every first answer asked for before it, for the same action, has finished: one turn for each
   * action, held while the answer is made and sent, and never one turn over all of them. A process holds its home
   * alone, so the turns of one process are all there are.
   */
  async contactTurn(action, work) {
    const turns = (this.contactTurns ??= new Map());
    const before = turns.get(action) ?? Promise.resolve();
    let finished;
    const turn = new Promise((resolve) => { finished = resolve; });
    // Whoever asks next waits for this one, however it ends.
    const mine = before.then(() => turn);
    turns.set(action, mine);
    await before;
    try {
      return await work();
    } finally {
      finished();
      if (turns.get(action) === mine) turns.delete(action);
    }
  }

  /**
   * The first answer already made for this action: its outbox entry, or the mark it left when it was forgotten.
   *
   * With postId, also one made for the same poke under another key. The key of the action holds the board's address as
   * this process was given it, so a process that was given the same board with its port written out, in other letters
   * or under another name made a key of its own, found nothing, and sent a second first answer (a review of 14 December
   * 2026). A post id is made from the sender's key and the exact post, so the same id is the same invitation wherever
   * it was read. The answer under the exact key comes first, as it always did; then an entry in the outbox, then a
   * mark, the one made first of several.
   */
  contactAction(action, postId = null) {
    for (const entry of Object.values(this.outbox)) if (isObject(entry) && entry.action_key === action) return entry;
    // A mark another runtime wrote may hold a number as this file's numbers are held: as its digits.
    const asHeld = (mark) => Object.fromEntries(Object.entries(mark).map(([name, value]) => [name, this.effectsNumber(value)]));
    const kept = Object.hasOwn(this.effects, action) ? this.effects[action] : null;
    if (isObject(kept) && kept.action_kind === "contact_reply") return asHeld(kept);
    if (typeof postId !== "string" || !postId) return null;
    const made = (one) => (typeof one.created_at === "number" && Number.isFinite(one.created_at) ? one.created_at : Infinity);
    const named = (one) => String(one.id || one.action_key || "");
    const first = (found) => found.reduce((best, one) => (made(one) < made(best) || (made(one) === made(best) && named(one) < named(best)) ? one : best));
    const sameIn = (held) => Object.values(held).filter((one) => isObject(one) && one.action_kind === "contact_reply" && one.post_id === postId);
    const entries = sameIn(this.outbox);
    if (entries.length) return first(entries);
    const marks = sameIn(this.effects).map(asHeld);
    return marks.length ? first(marks) : null;
  }

  /** What a first answer was and how it went, as its entry says it, or as the mark of a forgotten one does. */
  contactOutcome(entry, reused) {
    const held = "envelope" in entry;
    const messageId = (held ? entry.id : entry.message_id) ?? null;
    const outcome = held ? outboxOutcome(entry) : entry.outcome ?? null;
    const answer = { post_id: entry.post_id ?? null, action_id: entry.action_key ?? null, message_id: messageId, outcome, reply_to: entry.contact_reply_to ?? null, reused };
    // How long the conversation can go on at reply_to before a new address is needed.
    if (entry.contact_reply_expires_at) answer.reply_to_expires_at = entry.contact_reply_expires_at;
    if (entry.over === "lan") {
      // A first answer on the local network: its mark is all there is, and the carrier kept its bytes.
      answer.over = "lan";
      answer.reach = entry.reach ?? null;
      answer.note = LAN_ANSWER_NOTES[outcome] ?? "";
      return answer;
    }
    if (!held && ["unknown", "attempted", "never_sent"].includes(outcome)) {
      // A mark: its entry was forgotten, so outbox retry has nothing to send again.
      answer.note = `Its entry was forgotten with aamio outbox forget, so it is not sent again${outcome === "never_sent" ? "" : ", and whether it arrived is unknown"}; a new answer is never sealed for this poke.`;
    } else if (["unknown", "attempted"].includes(outcome)) {
      answer.note = `Whether it arrived is unknown. aamio outbox retry --id ${messageId} sends the same bytes again; a new answer is never sealed for this poke.`;
    } else if (outcome === "never_sent") {
      answer.note = `It has not left this machine. aamio outbox retry --id ${messageId} sends it; a new answer is never sealed for this poke.`;
    } else if (outcome === "delivered") {
      answer.note = "Delivered to the sender's inbox, which is not the same as read. A reply comes to your board inbox at reply_to, and read shows it.";
    } else if (outcome === "refused") {
      answer.note = `The sender's inbox ${entry.last_status === 410 ? "has closed or expired" : "refused it"}, so it was not stored there. This poke keeps its first answer as it was.`;
    }
    return answer;
  }

  /** The pokes the listener kept and nobody was told of yet, each once, for a read to carry. */
  async pokesTaken() {
    try {
      return await this.pokes.taken();
    } catch (error) {
      // pokes.json that cannot be read is said, and takes nothing from the read it was asked beside.
      this.note("pokes", "stopped", `the pokes could not be read: ${error?.name ?? "Error"}: ${String(error?.message ?? error)}`);
      return [];
    }
  }

  /**
   * The listener for pokes asked to stop, with what it has out on the network ended, and given two seconds to finish
   * what it holds, as aamio-python gives its threads. It ends before the home is let go of, so the last poke it took
   * is written down.
   */
  async stopPokes() {
    const listener = this.pokeListener;
    if (!listener) return;
    this.pokeListener = null;
    listener.stop.set();
    let timer = null;
    await Promise.race([listener.stopped, new Promise((resolve) => {
      timer = setTimeout(resolve, 2000);
    })]);
    clearTimeout(timer);
  }

  /** serve's listener for pokes, unless listening was turned off or it runs already. */
  async startPokes() {
    if (this.pokeListener) return;
    try {
      const stop = new Stop();
      const started = await this.pokes.start(stop);
      if (started !== null) this.pokeListener = { stop, stopped: started.stopped.catch(() => {}) };
    } catch (error) {
      // pokes.json that cannot be read stops the listening and says so, and nothing else: the inbox and the channels go on.
      this.note("pokes", "stopped", `pokes are not listened for: ${String(error?.message ?? error)}`);
    }
  }

  // -------------------------------------------------------------- read --

  /** What was said, and separately what can be trusted about it. Nothing a sender writes can set a field of ours. */
  openMessage(message) {
    const raw = message.body;
    if (!message.verified || !message.from) return [{ text: raw }, { signed: false, encrypted: false, format: "unsigned" }];
    if (!isEnvelope(raw)) {
      const read = bodyJson(raw);
      if (read === null) return [{ text: raw }, { signed: true, encrypted: false, format: "text" }];
      const parsed = read.value;
      return isObject(parsed) ? [parsed, { signed: true, encrypted: false, format: "json" }] : [{ text: raw }, { signed: true, encrypted: false, format: "json" }];
    }
    let text;
    try {
      // The mark is kept: with a byte order mark in front the text is not
      // JSON, and aamio-python and aamio-php hand it over as text. Dropped,
      // this runtime alone read the rest as JSON, a channel in it included.
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(this.keys.open(message.from, raw));
    } catch (error) {
      return [{ text: null }, { signed: true, encrypted: true, format: "unreadable", error: error.name || "Error" }];
    }
    const read = bodyJson(text);
    if (read === null) return [{ text }, { signed: true, encrypted: true, format: "text" }];
    const parsed = read.value;
    return isObject(parsed) ? [parsed, { signed: true, encrypted: true, format: "json" }] : [{ text: parsed }, { signed: true, encrypted: true, format: "json" }];
  }

  /** One message checked and decoded here, without lending it the service's authority. */
  readEntry(channel, raw) {
    const message = isObject(raw) ? raw : {};
    const seq = Number.isInteger(message.seq) ? message.seq : 0;
    const at = Number.isInteger(message.at) ? message.at : 0;
    try {
      if (!Number.isInteger(message.seq) || !Number.isInteger(message.at)) throw new Error("invalid message metadata");
      const checked = checkMessage(channel.w, message);
      const sender = checked.verified ? message.from : null;
      const [body, meta] = this.openMessage({ ...message, verified: checked.verified, from: sender });
      const known = this.nameForKey(sender);
      const digest = checked.sha256 ?? null;
      const replay = replayState(channel, digest, sender);
      const entry = {
        channel: channel.label, w: channel.w, seq, at, verified: checked.verified, from_key: sender, known_contact: known !== null,
        sender: known ?? (sender ? "unknown key" : "unsigned"), sha256: digest, replay: replay === true, body, ...meta,
      };
      if (replay === null) entry.replay_unknown = true;
      if (checked.whyNot) entry.unverified_because = checked.whyNot;
      return entry;
    } catch (error) {
      const why = "the message could not be checked here: " + (error.name || "Error");
      return { channel: channel.label, w: channel.w, seq, at, verified: false, from_key: null, known_contact: false, sender: "unsigned", sha256: null, replay: false, body: { text: message.body ?? null }, signed: false, encrypted: false, format: "unreadable", error: error.name || "Error", unverified_because: why };
    }
  }

  /**
   * What a verified message that names an address in this field would bind: its
   * signer's key to the address, once, or a conflict when the address is bound to
   * another key, and the binding stays. Nothing is changed here: the binding is
   * made when the message is taken.
   */
  bindingFor(field, address, senderKey) {
    if (typeof address !== "string" || !ADDRESS.test(address)) return null;
    const bound = this.state.peers[address];
    if (bound === undefined) return { field, address, conflict: null };
    if (bound === senderKey) return null;
    return { field, address, conflict: { field, address, claimed_by: senderKey, bound_to: bound } };
  }

  /** The cursor and what was read belonged to a thread that is not there now. The hashes are the reader's and stay. */
  forgetThread(channel) {
    channel.after = 0;
    channel.created_at = null;
    channel.instance = null;
    this.observed.delete(channel.w);
  }

  /** The service has no thread at this address any more: said once, and marked, so an inbox is opened again. */
  threadGone(channel) {
    if (!channel.gone) this.note(channel.label, "gone", "there is no thread at this address any more: it expired and was swept, or the service restarted and it went with it" + (channel.label === "inbox" ? ", so a new inbox is opened for the partners" : ""), channel.w);
    channel.gone = true;
    // The cursor belonged to that thread. The hashes are the reader's and stay.
    this.forgetThread(channel);
  }

  /**
   * One channel read. The cursor and the hashes of what is handed over are saved
   * before the caller sees a message: a crash after that redelivers nothing, and
   * one before it redelivers what the stored hashes then mark as replays.
   */
  async poll(channel, wait = 0, limit = null, maxBytes = null) {
    return this.outerRead(() => this.pollHeld(channel, wait, limit, maxBytes));
  }

  /** One poll, inside the read it belongs to. */
  async pollHeld(channel, wait, limit, maxBytes) {
    const before = { after: channel.after, created_at: channel.created_at, instance: channel.instance ?? null, expire_at: channel.expire_at, gone: channel.gone, seen: [...channel.seen], seen_from: [...(channel.seen_from ?? [])], peers: { ...this.state.peers } };
    try {
      return await this.pollOnce(channel, wait, limit, true, maxBytes);
    } catch (error) {
      // What this read changed is undone in memory too: the cursor, the hashes
      // and the bindings stay as the file has them, and the messages wait at
      // the service for the next read, which hands them over. Whatever stopped
      // the read: one that threw halfway through its messages kept the hashes of
      // the ones it had taken, the next channel's save wrote them down, and the
      // next read handed those messages over marked replay, never having handed
      // them over at all (the release check of 13 November 2026).
      Object.assign(channel, { after: before.after, created_at: before.created_at, instance: before.instance, expire_at: before.expire_at, gone: before.gone, seen: before.seen, seen_from: before.seen_from });
      this.state.peers = before.peers;
      if (!error?.notSaved) throw error;
      this.note(channel.label, "not_saved", `what this read found here could not be written down (${error.cause?.code || error.cause?.message}), so nothing from this channel was handed over. It is still there for the next read, and nothing was skipped.`, channel.w);
      return [];
    }
  }

  /**
   * One channel of a read across channels, and what went wrong there said in
   * attention rather than thrown, as aamio-python and aamio-php do. One channel
   * that threw rejected the whole read, and what the channels before it had
   * handed over, their cursors already saved, was lost (a security review of
   * 13 November 2026).
   */
  async pollSafely(channel, wait, limit, maxBytes) {
    try {
      return await this.poll(channel, wait, limit, maxBytes);
    } catch (error) {
      this.note(channel.label, "unread", `this channel could not be read: ${error?.name || "Error"}. Messages from the other channels are still returned.`);
      return [];
    }
  }

  async saveRead() {
    try {
      await this.saveState();
    } catch (cause) {
      throw Object.assign(new Error("the read could not be saved"), { notSaved: true, cause });
    }
  }

  /**
   * One message this process read on a channel, kept for the receipt: the
   * service's line for it as this process saw it, and what was checked here.
   * The rows belong to the thread they were read on, the one opened at
   * created_at at this address. A thread opened at the same address after the
   * service restarted is another thread, and its receipt is never compared with
   * them (a review of 10 November 2026).
   */
  observe(channel, raw, entry) {
    if (!Number.isInteger(entry.seq) || entry.seq < 1) return;
    let held = this.observed.get(channel.w);
    const created = channel.created_at ?? null;
    const expires = Number.isInteger(channel.expire_at) ? channel.expire_at : null;
    const instance = typeof channel.instance === "string" ? channel.instance : null;
    if (!held || held.created_at !== created || held.expire_at !== expires || held.instance !== instance) {
      this.observed.set(channel.w, (held = { created_at: created, expire_at: expires, instance, rows: new Map() }));
    }
    const message = isObject(raw) ? raw : {};
    held.rows.set(entry.seq, { seq: entry.seq, at: entry.at, sha256: entry.sha256, from: typeof message.from === "string" ? message.from : null, verified: entry.verified === true, from_key: entry.from_key ?? null });
  }

  async pollOnce(channel, wait, limit, again, maxBytes = null) {
    MORE_AT.delete(channel);
    let path = "/" + channel.w;
    if (channel.after > 0 || wait > 0) path += "/after/" + channel.after;
    if (wait > 0) path += "/wait/" + Math.min(25, wait);
    const headers = { "X-Read": channel.read_key };
    if (limit !== null) headers["X-Limit"] = String(limit);
    // Whole messages only, and this many bytes of them at most: the service
    // keeps the rest, and says so with more or too_large. It takes the header
    // as at most eight digits and holds any budget to the thread's maximum, a
    // megabyte, so a larger one is sent as the largest it takes: nine digits
    // were answered 400 and the channel went unread.
    if (maxBytes !== null) headers["X-Max-Bytes"] = String(Math.min(maxBytes, MAX_BYTES_HEADER));
    let data;
    try {
      data = await this.client.request("GET", path, { headers, expect: [200] });
    } catch (error) {
      if (error instanceof AamioError && error.status === 410) {
        this.note(channel.label, "expired", "the thread at this address has expired, so nothing more will arrive here", channel.w);
        return [];
      }
      this.note(channel.label, "unread", `the service answered ${error.status ?? 0}, so this channel was not read and there may be messages waiting`, channel.w);
      return [];
    }
    if (!isObject(data) || !Array.isArray(data.messages)) {
      this.note(channel.label, "unread", "the service returned a malformed read answer; this channel was not read", channel.w);
      return [];
    }
    if (data.exists === false) {
      this.threadGone(channel);
      await this.saveRead();
      return [];
    }
    channel.gone = false;
    HEARD.set(channel, this.now());
    const created = data.created_at ?? null;
    const expires = Number.isInteger(data.expire_at) ? data.expire_at : null;
    const instance = typeof data.instance === "string" ? data.instance : null;
    // A thread is known by its instance, which the service gives each thread
    // when it is opened: a thread opened again at the same address in the same
    // second, with the same lifetime and list, looked the same in every other
    // field, and a cursor taken from the old one passed over its first messages
    // (a review of 10 November 2026). A service that names no instance is read
    // by when the thread was opened and when it expires, as before.
    const known = typeof channel.instance === "string" && instance !== null;
    const another = known
      ? instance !== channel.instance
      : channel.created_at !== null && ((created !== null && created !== channel.created_at) || (expires !== null && Number.isInteger(channel.expire_at) && expires !== channel.expire_at));
    if (again && another && !data.reset) {
      this.note(channel.label, "restarted", known
        ? `the thread at this address is a new one, instance ${instance} where this channel knew instance ${channel.instance}, so it is read again from the start`
        : `the thread at this address is a new one, opened at ${created} and expiring at ${expires}, where this channel knew one opened at ${channel.created_at} and expiring at ${channel.expire_at}, so it is read again from the start`, channel.w);
      // What was read of the old thread is no line of the new one's receipt.
      this.forgetThread(channel);
      return this.pollOnce(channel, 0, limit, false, maxBytes);
    }
    // A cursor kept by a client that did not keep the thread's instance, aamio
    // 0.6.1 among them, cannot be checked against it: a thread opened again at
    // this address in the same second, with the same lifetime and list, looks
    // the same in every other field, and its first messages were passed over
    // without a word (a review of 10 November 2026). So the thread is read again
    // from the start, once, and all of it is handed over: what this channel
    // handed over before comes again marked replay, as after a restart. Nothing
    // is passed over by its hash, which is the hash of the text alone: another
    // sender's message with the same text has it too (the same review).
    if (!another && !data.reset && channel.after > 0 && typeof channel.instance !== "string" && instance !== null) {
      this.note(channel.label, "reread", `this channel's cursor, ${channel.after}, was kept by a client that did not keep the thread's instance, so it cannot be told whether the thread here is the one that cursor was kept on. It is read again from the start this once: what this channel handed over before comes again, marked replay, or replay_unknown where an earlier version kept it without who sent it, and nothing is passed over.`, channel.w);
      channel.after = 0;
      return this.pollOnce(channel, 0, limit, false, maxBytes);
    }
    if (data.reset) {
      this.note(channel.label, "restarted", (isObject(data.reset) && data.reset.what) || "the service read this thread from the start", channel.w);
      this.observed.delete(channel.w);
    }
    // The channel follows the thread that is there, all of it at once: one
    // taken up after its cursor was forgotten, or read from the start by the
    // service after a restart, may expire at another time than the one opened.
    // A channel that took the new instance and kept the old expiry chose an
    // inbox that had expired, and one that expired later was given up early
    // (a review of 10 November 2026). The list this channel was opened with is
    // its own, and stays.
    if ((channel.created_at === null || another || data.reset) && expires !== null) channel.expire_at = expires;
    channel.created_at = created;
    if (instance !== null) channel.instance = instance;
    // What the service kept back. It answers a byte budget with whole messages
    // only, so a message larger than the budget is named here and stays at the
    // service, with what came after it waiting behind it.
    if (isObject(data.too_large)) {
      this.note(channel.label, "too_large", `message ${data.too_large.seq} on this channel is ${data.too_large.bytes} bytes and does not fit the byte budget this read asked for, so it was not sent. It is still there, what was written after it waits behind it, and every read at this budget will leave it. Read again with a larger budget to take it: max_bytes over MCP, or --max-bytes on the command line.`, channel.w);
    }
    if (data.more === true) MORE_AT.add(channel);

    const entries = [];
    const keptOut = [];
    // Messages signed by a key that has left the address book, on an inbox
    // that named it: passed by like the ones the list keeps out, and said.
    const withheld = [];
    let lastSeq = null;
    // The budget is kept here as well, for what is handed over, measured as it
    // is handed over. The service counts its own form of each message, which is
    // not the size of the message opened here, and a service without read
    // limits sends everything: 512 bytes asked for, 628 handed over (a review of
    // 10 November 2026). A row that does not fit is not taken at all. It is not
    // observed for the receipt, not remembered as read and binds no address, and
    // the cursor stays before it, so the next read asks the service for it.
    let used = 0;
    let stoppedAtBudget = false;
    // Whether this read stopped before a message whose contact or pairing could not be written down.
    let heldAtStep = false;
    let oversized = null;
    // What this read says of the messages it takes is said once the read is
    // written down. One that cannot be saved hands nothing over, and it said
    // replay_unknown for rows it never handed over: count 0 and no messages,
    // with a note on two of them (a review of 11 November 2026).
    const said = [];
    // What this read wrote to the archive, by delivery: kept in mind when the
    // cursor cannot be written, so the same rows are not written down again
    // when this process reads them again.
    const written = [];
    // The outer read tidied before it began, and from the first message weighed
    // for the archive nothing tidies until it returns, in this read or another:
    // what it says of the archive is so as it returns. Tidied here, channel by
    // channel, a ceiling under one row took the first channel's row when the
    // hour passed before the second (the fifth release check of 14 November
    // 2026).
    if (Array.isArray(data.messages) && data.messages.length > 0 && this.archiveEnabled && !this.closed) await this.givingReceipts();
    for (const raw of data.messages) {
      if (limit !== null && entries.length >= limit) break;
      const entry = this.readEntry(channel, raw);
      const allow = channel.allow || [];
      const excluded = allow.length > 0 && !(entry.verified && (allow.includes("*") || allow.includes(entry.from_key)));
      const gone = !excluded && entry.verified === true && this.leftTheBook(channel, entry.from_key);
      // What the message's addresses would bind is worked out before it is
      // weighed, so a conflict it carries is counted with it, and bound only when
      // it is taken: a conflict added after the weighing let 1146 bytes through a
      // budget of 900 (a review of 10 November 2026).
      const bindings = [];
      // A scope in the message: its key comes out here, before the message is
      // weighed, observed or shown, and goes to scopes.json or nowhere.
      let share = null;
      if (!excluded && !gone) {
        share = this.scopeSharePlan(entry);
        if (isObject(entry.body) && entry.verified && entry.from_key) {
          for (const field of ["reply_to", "channel"]) {
            const planned = this.bindingFor(field, entry.body[field], entry.from_key);
            if (planned !== null) bindings.push(planned);
          }
          const conflicts = bindings.filter((planned) => planned.conflict !== null).map((planned) => planned.conflict);
          if (conflicts.length) entry.binding_conflicts = conflicts;
        }
        // The archive's mark is weighed at its longer value, false, and with
        // archive_off where nothing is kept: a write that fails turns true
        // into false after the weighing, and a budget has to hold for what is
        // handed over. One that is written is a byte under.
        entry.archived = false;
        if (!this.archiveEnabled) entry.archive_off = true;
        if (maxBytes !== null) {
          const weight = Buffer.byteLength(JSON.stringify(this.weighedAs(entry)), "utf8");
          if (entries.length > 0 && used + weight > maxBytes) {
            stoppedAtBudget = true;
            break;
          }
          // Alone and still over the budget: it has come, so it is handed over
          // on its own rather than kept back for ever, and that is said.
          if (entries.length === 0 && weight > maxBytes) oversized = { seq: entry.seq, weight };
          used += weight;
        }
      }
      // Every message read counts for the receipt, the ones the list keeps out too.
      this.observe(channel, raw, entry);
      const lookedLast = lastSeq;
      lastSeq = lastSeq === null ? entry.seq : Math.max(lastSeq, entry.seq);
      if (excluded) {
        keptOut.push(entry.seq);
        continue;
      }
      if (gone) {
        withheld.push(entry.seq);
        continue;
      }
      if (share !== null) await this.scopeShareTake(entry, share, said);
      if (isObject(entry.body) && entry.verified && entry.from_key && !(await this.contactSafely(channel, entry))) {
        // Not taken, not remembered and not handed over: the cursor stays before it, as before a row the budget would
        // not hold, and the next read takes it again.
        lastSeq = lookedLast;
        heldAtStep = true;
        if (oversized !== null && oversized.seq === entry.seq) oversized = null;
        break;
      }
      if (entry.sha256 !== null) remember(channel, entry.sha256, entry.from_key);
      for (const planned of bindings) {
        if (planned.conflict === null) {
          this.state.peers[planned.address] = entry.from_key;
        } else {
          said.push(["binding_conflict", `message ${entry.seq} names ${planned.address} as ${planned.field}, signed by ${this.nameForKey(entry.from_key) ?? entry.from_key}, and that address is already bound to ${this.nameForKey(planned.conflict.bound_to) ?? planned.conflict.bound_to}. The binding is kept.`]);
        }
      }
      // Received, readable, archived and handled are four different things.
      // The message is written down as it is handed over, with the thread's
      // instance and without the archive's own mark, before the cursor is: a
      // process that stops between the two reads it again, and one that did
      // it the other way round passed it by with nothing kept. A write that
      // fails never costs the rest of the batch, and is said in attention,
      // not on the message, which has to be the size it was weighed at.
      const { archived: weighedAs, archive_off: off, ...row } = entry;
      row.kind = "received";
      if (typeof channel.instance === "string") row.instance = channel.instance;
      const delivery = this.deliveryOf(channel, entry);
      if (this.archiveEnabled) {
        // The file first: one that is another now, or shorter, makes this
        // process forget what it wrote to it, and that is looked for in it
        // again (the third release check of 14 November 2026).
        const before = delivery !== null && typeof channel.instance === "string" ? await this.archivedBefore(channel.label) : new Set();
        if (delivery !== null && !this.writtenDown.has(delivery) && before.has(delivery)) {
          // Written down by an earlier process that stopped before its cursor:
          // the row holds the same message and is used again, where it was
          // written a second time (the release check of 14 November 2026). A
          // row without the thread's instance, from a version before it was
          // kept, could be another delivery, so both are kept.
          this.writtenDown.set(delivery, archiveName(channel.label));
          const shown = [channel.w, channel.instance, entry.seq].join("\u0000");
          this.rowsReused.set(shown, (this.rowsReused.get(shown) ?? 0) + 1);
        }
        if (delivery !== null && this.writtenDown.has(delivery)) {
          // Written down at a read that did not get as far as its cursor, by this process or an earlier one.
          entry.archived = true;
        } else {
          try {
            entry.archived = (await this.archive(channel.label, row)) !== false;
            if (entry.archived && delivery !== null) {
              written.push(delivery);
              // Known at once: a read that throws before its cursor is written
              // reads it again, and wrote it down a second time (the release
              // check of 14 November 2026).
              this.writtenDown.set(delivery, archiveName(channel.label));
            }
          } catch (error) {
            entry.archived = false;
            said.push(["archive_failed", `message ${entry.seq} was handed over and could not be written to the archive: ${error.code || error.name}: ${error.message}. The archive does not have it.`]);
          }
        }
      }
      entries.push(entry);
    }
    // Messages whose bytes this channel handed over before, which an earlier
    // version recorded without who sent them: whether each is a copy cannot be
    // told, and it is said rather than guessed.
    const unknown = entries.filter((entry) => entry.replay_unknown).map((entry) => entry.seq);
    if (unknown.length) {
      said.push(["replay_unknown", `message(s) ${unknown.join(", ")} carry the bytes of a message this channel handed over before, which an earlier version recorded without who sent it, so whether each is a copy cannot be told: each comes with replay false and replay_unknown true.`]);
    }
    if (keptOut.length) {
      const openedFor = (channel.allow || []).includes("*") ? "any key, signed only" : `${channel.allow.length} named key(s)`;
      said.push(["kept_out", `${keptOut.length} message(s) (seq ${keptOut.join(", ")}): this channel was opened for ${openedFor}, and these did not satisfy that list as checked here. They are not handed over.`]);
    }
    if (withheld.length) {
      said.push(["removed_key", `${withheld.length} message(s) (seq ${withheld.join(", ")}) are signed by a key that is no longer in the address book, on an inbox that was given to it. They are not handed over and not archived. Add the key as a partner again to take what it writes from then on.`]);
    }
    if (oversized) {
      said.push(["over_budget", `message ${oversized.seq} on this channel is ${oversized.weight} bytes as handed over here, larger than the whole byte budget of ${maxBytes} this read asked for. It had already come, so it is handed over on its own rather than kept back for ever, and this read is over its budget on purpose.`]);
    }
    // Rows the service sent that this read left because its own limit was
    // reached: a service that does not take X-Limit sends them all, and the read
    // that stopped on its own said nothing (a review of 10 November 2026).
    const leftHere = !stoppedAtBudget && limit !== null && entries.length >= limit && data.messages.length > entries.length + keptOut.length + withheld.length;
    if (stoppedAtBudget) {
      said.push(["more", `this read stopped at the byte budget it asked for, ${maxBytes} bytes of messages as they are handed over here, and left the rest at the service. Nothing was passed over: the cursor stands at the last message handed over, so read again for the rest.`]);
    } else if (leftHere || (data.more === true && !isObject(data.too_large))) {
      // The service says more both when the count this read asked for was
      // reached and when the byte budget was. A note that blamed a budget
      // nobody set would send the reader looking for the wrong cause.
      const atLimit = leftHere || (limit !== null && data.messages.length >= limit);
      said.push(["more", atLimit
        ? "this read handed over as many messages as its limit allows, and the service has more waiting on this channel. Nothing was passed over: the cursor stands at the last message handed over, so read again for the rest."
        : maxBytes !== null
          ? "the service had more waiting on this channel than the byte budget this read asked for, so it sent what fits and kept the rest. Read again for it: the cursor stands at the last message handed over."
          : "the service says it has more waiting on this channel than it sent. Nothing was passed over: the cursor stands at the last message handed over, so read again for the rest."]);
    }
    // A read that stopped early moves the cursor to the last row it took and
    // no further: next would skip the rest of the page.
    const stoppedEarly = stoppedAtBudget || leftHere || heldAtStep;
    if (stoppedEarly) {
      if (lastSeq !== null) channel.after = lastSeq;
    } else if (Number.isInteger(data.next)) channel.after = data.next;
    else if (lastSeq !== null) channel.after = Math.max(channel.after, lastSeq);
    try {
      await this.saveRead();
    } catch (error) {
      for (const delivery of written) this.writtenDown.set(delivery, archiveName(channel.label));
      throw error;
    }
    for (const [state, what] of said) this.note(channel.label, state, what, channel.w);
    // The copies board replies keep, with the archive's mark and the thread's
    // instance, which the message handed over does not carry: one delivery is
    // known by its address, instance and seq in memory as it is in the archive.
    if (entries.length) {
      const held = this.received.get(channel.w) ?? [];
      for (const entry of entries) {
        held.push(typeof channel.instance === "string" ? { ...entry, instance: channel.instance } : { ...entry });
        this.writtenDown.delete(this.deliveryOf(channel, entry));
      }
      this.received.set(channel.w, held);
    }
    // The trace follows what was handed over: recorded after the read is
    // written down, in attention when it cannot be, and never on the messages,
    // which are the size they were weighed at.
    await this.traceRead(channel, entries);
    return entries;
  }

  /**
   * The receipt for one channel, and two checks of it that are not one. Whether
   * its own lines hash to the root it claims can always be checked:
   * root_adds_up. Whether it agrees with what this process read can be, when
   * this process holds every message it counts: local_root_matches, null when
   * it holds fewer, which is not a failure, and false when it holds more. A
   * signer the service names is shown by name only when this process checked
   * that signature itself. The receipt is signed with this home's key as it
   * was fetched, which records what was taken, not that its claims are true.
   * With anchor, and only then, its root goes to Verifyum, with the same
   * idempotency key aamio-python and aamio-php use.
   */
  async receipt(label = "inbox", { anchor = false } = {}) {
    const channel = this.channel(String(label));
    if (!isObject(channel)) {
      const labels = this.state.channels.filter(isObject).map((c) => c.label);
      throw runtimeError("unknown_channel", `no channel called ${label} in this home. It has ${labels.length ? labels.join(", ") : "none yet: a read opens the inbox"}. A message names the channel it came on.`);
    }
    let data;
    try {
      ({ receipt: data } = await this.client.receipt({ id: channel.read_key, w: channel.w }));
    } catch (error) {
      throw runtimeError("receipt_failed", `the receipt could not be taken: ${error.status ?? 0} ${JSON.stringify(error.body ?? error.message)}`, { status: error.status ?? 0 });
    }
    // Checked as a receipt for this channel before anything is compared,
    // signed or anchored.
    const fault = receiptFault(data, channel.w);
    if (fault !== null) {
      throw runtimeError("receipt_failed", `the service's answer is not a receipt for this channel: ${fault}. Nothing was compared, signed or anchored.`);
    }
    // What this process read counts only for the thread it was read on. After
    // the service restarted, a new thread at the same address was compared with
    // what was read of the old one, and its signer named as checked here.
    const observed = this.observed.get(channel.w);
    // The same thread by its instance where the service names one, and by when
    // it was opened and expires where it does not.
    const sameThread = observed !== undefined && (typeof data.instance === "string" && observed.instance !== null
      ? observed.instance === data.instance
      : observed.created_at !== null && observed.created_at === data.created_at && (observed.expire_at === null || observed.expire_at === data.expire_at));
    const earlier = observed !== undefined && !sameThread && observed.rows.size > 0 ? observed : null;
    const entries = sameThread ? [...observed.rows.values()].sort((a, b) => a.seq - b.seq) : [];
    const which = (thread) => (typeof thread.instance === "string" ? `instance ${thread.instance}, ` : "the one ") + `opened at ${thread.created_at} and expiring at ${thread.expire_at}`;
    const held = entries.length;
    const line = (m) => `${m.seq}\t${m.at}\t${m.sha256}\t${m.from ?? "-"}\n`;
    const listed = data.messages.map(line).join("");
    const ours = entries.map(line).join("");
    const comparable = held === data.count;
    // A signer is named only for a row this process checked and the receipt
    // lists as it was read: the same seq, time, hash and signer. A row read on a
    // thread the fields cannot tell from this one is not taken for it (a review
    // of 10 November 2026).
    const listedBySeq = new Map(data.messages.map((m) => [m.seq, m]));
    const asListed = (e) => {
      const m = listedBySeq.get(e.seq);
      return m !== undefined && m.at === e.at && m.sha256 === e.sha256 && (m.from ?? null) === (e.from ?? null);
    };
    const verifiedKeys = new Set(entries.filter((e) => e.verified && typeof e.from_key === "string" && asListed(e)).map((e) => e.from_key));
    const claimed = Array.isArray(data.keys) ? data.keys : [];
    const unverified = claimed.filter((key) => typeof key !== "string" || !verifiedKeys.has(key));
    const attestation = `aamio-receipt-v1\n${channel.w}\n${data.root}\n${data.count}\n${data.issued_at ?? 0}`;
    const result = {
      label: channel.label, w: channel.w, root: data.root, commitment: data.commitment ?? null, count: data.count,
      keys: claimed.map((key) => (typeof key === "string" && verifiedKeys.has(key) ? this.nameForKey(key) ?? key : key)),
      keys_unverified_count: unverified.length, keys_service_claim_only: unverified,
      root_adds_up: sha256hex(listed) === data.root, held_locally: held,
      local_root_matches: comparable ? sha256hex(ours) === data.root : held > data.count ? false : null,
      signed_by: this.keys.public, signature: this.keys.sign(attestation), signed_text: attestation, receipt: data,
    };
    if (comparable) {
      const local = new Map(entries.map((e) => [e.seq, e]));
      result.local_differences = (data.messages ?? []).map((m) => {
        const seen = local.get(m.seq);
        return { seq: m.seq, fields: ["at", "sha256", "from"].filter((field) => !seen || (seen[field] ?? null) !== (m[field] ?? null)) };
      }).filter((difference) => difference.fields.length);
      result.signers_not_verified_locally = entries.filter((e) => e.from && !e.verified).map((e) => e.seq);
    }
    if (held > data.count) {
      result.local_check = "Mismatch: the receipt counts fewer messages than this process read. The thread was replaced or the service lost messages.";
    } else if (!comparable) {
      result.local_check = `Not compared: this process holds ${held} of the ${data.count} messages the receipt counts, so a local root would differ for a reason that is not the receipt's.`
        + (earlier !== null ? ` What this process read at this address was on another thread, ${which(earlier)}; this receipt is for ${which(data)}, so none of that counts here.` : "")
        + " root_adds_up checks only the receipt's arithmetic; our signature records what was fetched, not that its claims are true. For the independent check, take the receipt in the process that read the messages.";
    }
    if (anchor === true) {
      const idempotencyKey = sha256hex(`aamio-listen:${this.keys.hash}:${data.root}`).slice(0, 32);
      try {
        const proof = await this.client.anchor(`sha256:${data.root}`, { endpoint: this.verifyum, idempotencyKey });
        result.anchor = { proof_id: proof.proofId, proof_url: proof.proofUrl ?? null, status: proof.status ?? null, commitment: proof.commitment };
      } catch (error) {
        // The receipt stands; only the anchoring failed, and it says how: the
        // HTTP status, 0 when nothing answered, and Verifyum's own words when
        // its tool answered with an error.
        const said = error.body?.result?.content?.[0]?.text;
        result.anchor = { error: error.status ?? 0, detail: typeof said === "string" ? said : error.body ?? error.message };
      }
    }
    // Taken, and anchored when that was asked: a record of it that cannot be
    // written is said beside it.
    const archiveError = await this.archiveSafely(channel.label, { kind: "receipt", at: this.now(), result }, `the receipt for ${channel.label}`);
    if (archiveError !== null) result.archive_error = archiveError;
    return result;
  }

  /** Messages on every channel still read, the inbox first. The inbox is opened and presence published as the read starts. */
  async read({ wait = 0, limit = 50, maxBytes = null } = {}) {
    // The channels it reads one by one are one read for the archive: it is
    // tidied before the first, and not again until this returns.
    const messages = await this.outerRead(() => this.readHeld({ wait, limit, maxBytes }));
    // A pairing both owners have said yes to is written here, when the read holds nothing any more, so what it did is
    // in the attention this read is followed by.
    await this.pairsFinish();
    return messages;
  }

  /** read, as one read for the archive. */
  async readHeld({ wait, limit, maxBytes }) {
    const noted = this.attention.length;
    // What came over a transport is read too, and while this waits the
    // transports run (B2). With a transport the inbox is one way among others,
    // so an inbox that cannot be reached is said, and the rest read.
    const carried = this.#carriedService();
    const messages = [];
    let online = true;
    // What came over a transport is on this machine already, so its byte
    // budget is kept here, for each transport as for each channel: what this
    // read has handed over of each so far, across its waits.
    const carriedBudget = { maxBytes, used: new Map(), taken: new Map(), full: [] };
    if (carried) {
      if (wait > 0) await carried.start();
      await this.#carriedTake(await this.#carriedReady(this.#carriedEntries(carried)), messages, limit, carriedBudget);
      try {
        await this.ensureInbox();
        await this.publishPresence();
      } catch (error) {
        if (error?.code === "runtime_closed") throw error;
        online = false;
        this.note("inbox", "unreachable", `the inbox could not be reached: ${String(error?.message ?? error).replace(/\.$/, "")}. What came over a transport is read all the same; nothing on the service was.`);
      }
    } else {
      await this.ensureInbox();
      await this.publishPresence();
    }
    this.dropExpired();
    const now = this.now();
    // What was read of a thread is kept for its receipt while the receipt can
    // still be taken, and no longer: a server that ran for days held the rows
    // of every inbox it had read (a review of 10 November 2026).
    for (const w of [...this.observed.keys()]) {
      const known = this.state.channels.find((c) => isObject(c) && c.w === w);
      if (!known || Number(known.expire_at) + RECEIPT_KEEP < now) this.observed.delete(w);
    }
    // A muted inbox too: it is read until it expires, for the partners still in the book.
    const channels = online ? this.state.channels.filter((c) => isObject(c) && Number(c.expire_at) > now)
      .sort((a, b) => (a.label === "inbox" ? -1 : b.label === "inbox" ? 1 : 0)) : [];
    // A channel this read had no room left to ask is named, as aamio-python
    // names it: what waits there was not looked at, and a read that stopped at
    // its limit is not a read of everything.
    const notAsked = [];
    const notAskedAfter = [];
    // Every channel without waiting first: a message on an older inbox that
    // is still read is handed over at once, not after a wait on the new one.
    // The byte budget is per channel, as in aamio-python: one split between
    // them would refuse a message that fits.
    for (const channel of channels) {
      if (messages.length >= limit) {
        notAsked.push(channel);
        continue;
      }
      messages.push(...(await this.pollSafely(channel, 0, limit - messages.length, maxBytes)));
    }
    const again = online ? await this.inboxAgain() : null;
    if (again) channels.push(again);
    const inbox = this.channel("inbox");
    if (!messages.length && wait > 0 && carried) {
      await this.#waitWithTransports(carried, messages, { limit, wait, maxBytes, inbox: online && inbox && !inbox.muted ? inbox : null, channels, notAskedAfter, carriedBudget });
    } else if (!messages.length && wait > 0 && inbox && !inbox.muted) {
      // With one channel the read waits on it. With more, every channel is waited on at once, so a reply on any of
      // them ends the wait, and then each is asked again with no wait through pollSafely, which alone moves a cursor,
      // as in aamio-python and aamio-php. Until 17 December 2026 only the inbox waited, and a reply on a private
      // thread came at the end of its wait.
      const alone = channels.length < 2;
      if (alone) messages.push(...(await this.pollSafely(inbox, wait, limit, maxBytes)));
      // No longer than the read with one channel waits: a wait of 120 over MCP waited 120 seconds with two channels and
      // 25 with one, and one given as text was added to the clock as text, so it did not wait at all.
      else await this.#wakeOnAny(channels, Math.min(Number(wait) || 0, NodeRuntime.READ_WAIT_MOST), { maxBytes });
      for (const channel of channels) {
        if (alone && channel === inbox) continue;
        if (messages.length >= limit) {
          notAskedAfter.push(channel);
          continue;
        }
        messages.push(...(await this.pollSafely(channel, 0, limit - messages.length, maxBytes)));
      }
    }
    // Lost while this read waited.
    if (online && wait > 0) await this.inboxAgain();
    for (const channel of notAsked) {
      this.note(channel.label, "more", `this read reached its limit of ${limit} message(s) before it asked this channel, so what waits here was not looked at. Nothing was passed over: read again for it.`, channel.w);
    }
    for (const channel of notAskedAfter) {
      this.note(channel.label, "more", `this read reached its limit of ${limit} message(s) during the wait, so this channel was asked before the wait and not after it. What reached it meanwhile comes with the next read.`, channel.w);
    }
    // A read says a thing once. A channel asked before a wait and in it gave
    // the same too_large twice (a review of 10 November 2026).
    const said = new Set();
    const fresh = this.attention.slice(noted).filter((note) => {
      const key = `${note.w}\u0000${note.state}\u0000${note.what}`;
      if (said.has(key)) return false;
      said.add(key);
      return true;
    });
    this.attention.splice(noted, this.attention.length - noted, ...fresh);
    // In the order the messages arrived, across the channels, as aamio-python and aamio-php give them. A read gave them
    // channel by channel, so an answer that came on a board inbox stood apart from the rest, and one on an older board
    // inbox apart again (a field report of 22 November 2026). The sort keeps equals in the order they came; one
    // without a time goes last.
    const arrival = (message) => (typeof message?.at === "number" && Number.isFinite(message.at) ? message.at : Infinity);
    messages.sort((a, b) => (arrival(a) === arrival(b) ? 0 : arrival(a) < arrival(b) ? -1 : 1));
    await this.#carriedHandedOver(messages);
    return messages;
  }

  // ------------------------------------------------------- transports --
  //
  // A partner bound to a transport (aamio transport bind) is reached over it,
  // and over nothing else: node-transports.js has the profiles, the bindings
  // and the service. Only the owner of the home runs a transport (B2), and a
  // runtime is the owner while it lives: serve starts them, and a send or a
  // read that waits starts them for as long as it runs. The service pumps them
  // in a loop of its own; a send or a read waits for what it needs to see.

  /** The transports of this home, made at first use. */
  transportService() {
    if (!this.transports) {
      this.transports = new TransportService(this);
      // Made first after the runtime let go of its home: stopped from the start, so a lookup through it starts nothing in
      // a home another runtime may own now (a review of 20 November 2026). Nothing of it runs yet, so that is all its
      // stop would do.
      if (this.closed) this.transports.stopping = true;
    }
    return this.transports;
  }

  /**
   * The partner to names when a transport is bound to it, or null. A write address is a thread at the service, and goes
   * there as before. transport_config_unreadable when the bindings cannot be read: which partners go over a transport
   * is not known then, so nothing is sent.
   */
  #boundPartner(to) {
    if (typeof to === "string" && ADDRESS.test(to)) return null;
    const partner = isKey(String(to)) ? this.partnerByKey(String(to)) : this.partnerByName(to);
    if (!partner) return null;
    return this.transportService().config.routes(partner.key).length ? partner : null;
  }

  /**
   * A message to a partner bound to a transport: the body HTTPS carries, without reply_to, and sealed by the carrier.
   *
   * archivedData stands in for data in the archive, as it does over HTTPS: a scope shared this way left its key in the
   * archive of the one who shared it (the follow-up check of 15 November 2026).
   */
  async #sendCarried(partner, { text, data, re, archivedData = null }) {
    const body = { from: this.keys.hash.slice(0, 8) };
    if (text !== null && text !== undefined) body.text = String(text);
    if (data !== null && data !== undefined) body.data = data;
    Object.assign(body, this.conversation(partner.key, re));
    const content = new TextEncoder().encode(JSON.stringify(body));
    const budget = this.workBudget;
    const wait = budget === undefined || budget === null ? transportTiming.waitDefault : Math.max(1, Math.min(transportTiming.waitDefault, Math.floor(budget)));
    // Without a work budget, as on the command line, a send waits as long as the medium needs: over sound, minutes.
    const result = await this.transportService().send(new Uint8Array(Buffer.from(partner.key, "base64url")), content, wait, budget === undefined || budget === null);
    // The sha256 is of the envelope the transport carries: what their runtime reads it under and names as seen, as the
    // sha256 of a send over HTTPS is what the service stored.
    const sent = { to: partner.name, via: result.via, profile: result.profile, mark: result.mark, sha256: result.sha256, status: result.status };
    // Why it ended, in a field a program reads beside the note a person reads, when a receipt of kind 3 or 4 ended it
    // (A7.1). Only the note said it until the request of 29 November 2026, so a program that would send again after kind
    // 3 and hold after kind 4 had to compare texts.
    const why = (result.status === "unknown" && result.ended) || null;
    if (why) sent.ended = why;
    sent.note = CARRIED_NOTES[why || result.status].replace("%via", result.via).replace("%wait", String(result.waited ?? wait));
    const archiveError = await this.archiveSafely("sent", { kind: "sent", at: this.now(), to: partner.name, via: result.via, profile: result.profile, mark: result.mark, status: result.status,
      body: archivedData === null || archivedData === undefined ? body : { ...body, data: archivedData } }, `the send ${result.mark}`);
    if (archiveError) sent.archive_error = archiveError;
    const traceError = await this.traceSafely("sent", () => this.traceCarried(partner.key, result, body));
    if (traceError) sent.trace_error = traceError;
    return sent;
  }

  /** For serve: the transports bound to partners, started. Whether any run. */
  async startTransports() {
    this.transportsFailed = false;
    try {
      const service = this.transportService();
      if (service.bound()) {
        await service.start();
        return true;
      }
    } catch (error) {
      // For the local status: a service with nothing running is then no measured zero.
      this.transportsFailed = true;
      this.note("transports", "not_started", `the transports could not be started: ${error.message}. Nothing goes over them in this process, and partners bound to them are not sent to.`);
    }
    return false;
  }

  /**
   * The transport service when a partner is bound to a transport or something that came over one waits to be read, else
   * null; a binding file or a carrier state that cannot be read is said.
   *
   * What has come is read whatever is bound now: asked only whether a partner was bound, a message that came before the
   * last unbind was not read, while unbind said it still would be (the follow-up check of 15 November 2026).
   */
  #carriedService() {
    const service = this.transportService();
    let bound;
    try {
      bound = service.bound();
    } catch (error) {
      this.note("transports", "unreadable", `${error.message}. What came over a transport waits in the home until then.`);
      return null;
    }
    try {
      return bound || service.hasPending() ? service : null;
    } catch (error) {
      if (!(error instanceof CarryRefused)) throw error;
      this.note("transports", "carry_unreadable", `${error.message}. What came over a transport waits in the home until then.`);
      return null;
    }
  }

  /**
   * What came over a transport, as read hands it over: archived is said when it is handed over.
   *
   * A carrier state closed after a write that failed answers nothing from memory, and one that cannot be read answers
   * nothing at all: said, and the rest of the read goes on.
   */
  #carriedEntries(service, skip = new Set()) {
    let entries;
    try {
      entries = service.entries(bodyJson, skip);
    } catch (error) {
      if (!(error instanceof CarryRefused)) throw error;
      this.note("transports", "carry_unreadable", `${error.message}. What came over a transport waits in the home until then.`);
      return [];
    }
    return entries.map((entry) => ({ ...entry, archived: false, ...(this.archiveEnabled ? {} : { archive_off: true }) }));
  }

  /**
   * A scope in a message that came over a transport, taken as one over HTTPS is: kept when it came sealed from a
   * partner in the address book, and its key out of the message either way, before the message is shown or archived.
   * Once for each entry: what it leaves in the message is no share to take again.
   */
  async #carriedScope(entry) {
    const plan = this.scopeSharePlan(entry, { apply: this.partnerByKey(entry.from_key) !== null });
    if (plan === null) return;
    const said = [];
    await this.scopeShareTake(entry, plan, said);
    for (const [state, what] of said) this.note(entry.channel, state, what);
  }

  /**
   * The bytes of a carried message as this read would hand it over, on a copy and keeping nothing: the scope in it as
   * shown in the longer of the forms it can end in, and the archive's mark as it is weighed for a message over HTTPS.
   */
  #carriedWeight(entry) {
    const shown = structuredClone(entry);
    this.scopeSharePlan(shown, { apply: this.partnerByKey(shown.from_key) !== null });
    return Buffer.byteLength(JSON.stringify(shown), "utf8");
  }

  /**
   * Carried messages into a read's answer in the order they came, within its limit and its byte budget for each
   * transport.
   *
   * Only what goes into the answer is taken; the rest stays in the home for the next read. Whole messages: one that is
   * larger than the whole budget and first on its transport is handed over on its own and said, as a message already on
   * this machine is everywhere else, rather than kept back for ever. Three messages of 600 characters came whole on a
   * budget of 512, and nothing said so (the follow-up check of 15 November 2026).
   */
  async #carriedTake(ready, messages, limit, budget) {
    const { maxBytes, used, taken, full } = budget;
    let pastLimit = 0;
    for (const entry of ready) {
      const where = entry.channel;
      if (messages.length >= limit) {
        pastLimit += 1;
        continue;
      }
      if (maxBytes !== null) {
        if (full.includes(where)) continue;
        const weight = this.#carriedWeight(entry);
        if (taken.get(where) && (used.get(where) ?? 0) + weight > maxBytes) {
          full.push(where);
          continue;
        }
        if (!taken.get(where) && weight > maxBytes) {
          this.note(where, "over_budget", `a message that came over ${where} is ${weight} bytes as handed over here, larger than the whole byte budget of ${maxBytes} this read asked for. It was already on this machine, so it is handed over on its own rather than kept back for ever, and this read is over its budget on purpose.`);
        }
        used.set(where, (used.get(where) ?? 0) + weight);
        taken.set(where, (taken.get(where) ?? 0) + 1);
      }
      await this.#carriedScope(entry);
      messages.push(entry);
    }
    if (pastLimit) this.note("read", "more_carried", `${pastLimit} more that came over a transport wait for the next read, in the order they came.`);
    if (full.length) {
      this.note("read", "more_carried_bytes", `this read stopped at the byte budget it asked for on ${[...new Set(full)].join(", ")}, ${maxBytes} bytes of messages for each transport. The rest waits in the home in the order it came, and the next read hands it over; nothing was dropped.`);
    }
  }

  /**
   * What may be handed over: a message from a key that has left the address book is not, and that is said. One from a
   * live contact on the local network is, and opens the contact or moves its pairing as one over the service does; one
   * whose contact could not be written down waits for the next read.
   */
  async #carriedReady(entries) {
    const ready = [];
    for (const entry of entries) {
      if (this.partnerByKey(entry.from_key) !== null) {
        // A step of a pairing from a key that is a partner now is a late one: looked at as a step, so it is said as such and
        // is no ordinary message (a review of 13 December 2026). One that names a poke, as the answer to it does, is looked
        // at for the contact as over the service: an answer from a key that was a partner already was handed over as any
        // message from that partner, and the contact of the poke it answered waited on (the field test of 13 December 2026).
        const data = entry.body?.data;
        const step = (isObject(data) && Object.hasOwn(data, "aamio_pair")) || typeof entry.body?.post === "string";
        if (!step || await this.#carriedContact(entry)) ready.push(entry);
      } else if (Object.hasOwn(this.lanRoutesNow(), entry.from_key)) {
        if (await this.#carriedContact(entry)) ready.push(entry);
      } else {
        // The key of a scope in it comes out before it goes to the archive, and nothing is kept from it.
        await this.#carriedScope(entry);
        await this.#carriedWithheld(entry);
      }
    }
    return ready;
  }

  /**
   * A message from a live contact that came over the transport that carries lan: looked at as one over the service is,
   * for the contact it opens and the pairing it moves. false when contacts.json could not be written, and the message waits.
   */
  async #carriedContact(entry) {
    if (!isObject(entry.body)) return true;
    return this.contactSafely({ label: entry.channel ?? "lan", w: null }, entry);
  }

  async #carriedWithheld(entry) {
    const archived = await this.#archiveCarried(entry);
    try {
      this.transportService().taken([entry.mark]);
    } catch {
      // Offered again after a restart, and withheld again then.
    }
    this.note(entry.channel, "removed_key", `A message came over ${entry.channel} from a key that has since left the address book. It is not handed over${archived ? "; the archive has it" : ""}.`);
  }

  /** The row of a message that came over a transport, as read writes one for a message over HTTPS: true when it was written. */
  async #archiveCarried(entry) {
    if (!this.archiveEnabled) return false;
    try {
      return (await this.archive(`transport-${entry.channel}`, { ...entry, kind: "received" })) !== false;
    } catch (error) {
      this.note(entry.channel, "archive_failed", `a message that came over ${entry.channel} was handed over and could not be written to the archive: ${error.code || error.message}. The archive does not have it.`);
      return false;
    }
  }

  /**
   * What a read hands over that came over a transport: written to the archive and the trace, and then taken out of the
   * carrier state. The trace is where the next message to that partner takes its seen from, as a read over HTTPS records
   * a message there. A message over a transport went past it, so seen never named one, and aamio trace showed nothing of
   * it (the exchange over one local network of 16 November 2026).
   */
  async #carriedHandedOver(messages) {
    const marks = [];
    for (const message of messages) {
      if (!message.mark) continue;
      message.archived = await this.#archiveCarried(message);
      marks.push(message.mark);
    }
    if (!marks.length) return;
    await this.traceSafely("received", async () => {
      let changed = false;
      for (const message of messages) {
        if (message.mark && message.verified === true && message.from_key) changed = this.traceReceived({ label: message.channel, w: null }, message) || changed;
      }
      return changed ? this.saveTrace() : null;
    });
    try {
      this.transportService().taken(marks);
    } catch (error) {
      this.note("transports", "not_taken", `${marks.length} message(s) that came over a transport were handed over and could not be marked as taken: ${error.message}. They may come again, with the same mark.`);
    }
  }

  /**
   * Wait up to seconds until one of the channels has something, or also says something came: whether it did. It reads
   * nothing for the caller. Each channel is held in waits of up to WAKE_STEP seconds asking for one message, and only
   * says that something is there; the caller asks every channel afterwards through pollSafely, so cursors, budgets and
   * the replay register are moved in one place, and a message that came to a channel while the others were let go is in
   * that answer too. A channel the service answers early for a reason of its own, a full worker or one going away, is
   * asked again after a pause; one it answers early with nothing to say, or with an error, stops waking the read and is
   * asked with the others at the end. The waits still open are aborted when this returns. A waking read asks with the
   * read's byte budget, as the read does: a message larger than the budget comes back as too_large, not whole. Gives
   * "channel" or "transport" for which of them woke it, or null.
   */
  async #wakeOnAny(channels, seconds, { also = null, waiter = null, maxBytes = null } = {}) {
    const now = () => performance.now() / 1000;
    const until = now() + seconds;
    // Something new over a transport before a channel is asked ends it at once: no channel is held for nothing.
    if (also && also()) return "transport";
    const controller = new AbortController();
    const { signal } = controller;
    let woke = false;
    let came = false;
    let running = 0;
    const pause = (s) => new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, s * 1000));
      signal.addEventListener("abort", done, { once: true });
    });
    const watch = async (channel) => {
      const after = Number(channel.after) || 0;
      while (!signal.aborted) {
        // The service waits whole seconds. The last step is rounded to the nearest one, and none is begun for less
        // than half a second: the read itself ends at its time whatever a step does.
        const left = until - now();
        if (left < 0.5) return;
        const step = Math.max(1, Math.min(WAKE_STEP, Math.round(left)));
        const began = now();
        const headers = { "X-Read": channel.read_key, "X-Limit": "1" };
        if (maxBytes !== null && maxBytes !== undefined) headers["X-Max-Bytes"] = String(Math.min(maxBytes, MAX_BYTES_HEADER));
        let data;
        try {
          data = await this.client.request("GET", `/${channel.w}/after/${after}/wait/${step}`, { headers, expect: [200], signal });
        } catch {
          return;
        }
        if (signal.aborted || !isObject(data)) return;
        if ((Array.isArray(data.messages) && data.messages.length) || data.reset || data.more || data.too_large) {
          woke = true;
          controller.abort();
          return;
        }
        // A step the service held to its end, as it says in waited or as it took here, is followed by the next.
        if ((Number.isInteger(data.waited) && data.waited >= step) || now() - began >= step - 0.5) continue;
        if (!data.note) return;
        await pause(Math.min(2, Math.max(0, until - now())));
      }
    };
    const watching = channels.map((channel) => {
      running++;
      return watch(channel).finally(() => {
        running--;
      });
    });
    const transportCame = () => (also && also() ? (came = true) : false);
    const settled = () => woke || transportCame() || running === 0;
    const waitFor = waiter || (async (condition, deadline) => {
      while (!condition()) {
        const left = deadline - now();
        if (left <= 0) return false;
        await pause(Math.min(0.05, left));
      }
      return true;
    });
    try {
      await waitFor(settled, until);
      // Every channel stopped waking early; what comes over a transport still gets the rest of the time.
      if (!woke && !came && also && now() < until) await waitFor(transportCame, until);
    } finally {
      controller.abort();
    }
    await Promise.allSettled(watching);
    return woke ? "channel" : came ? "transport" : null;
  }

  /** A read that waits with transports running: the inbox in short waits, and what came over a transport between them. */
  async #waitWithTransports(service, messages, { limit, wait, maxBytes, inbox, channels, notAskedAfter, carriedBudget }) {
    const seconds = () => performance.now() / 1000;
    const until = seconds() + wait;
    // What came over a transport that this read has looked at and could not hand over, as a message whose contact could
    // not be written down: it waits in the home for the next read, and only something new wakes this one. A transport
    // that kept such a message woke every slice at once, and with channels the service answered at once the read went
    // round without waiting until its time was up.
    const seen = new Set();
    // A carrier state closed after a write that failed has nothing to say: the wait runs out, and the read says why.
    const somethingCame = () => {
      try {
        return service.carry().pending().some(([mark]) => !seen.has(mark));
      } catch (error) {
        if (!(error instanceof CarryRefused)) throw error;
        return false;
      }
    };
    const several = Boolean(inbox) && channels.length > 1;
    let swept = false;
    const askEvery = async () => {
      for (const channel of channels) {
        if (messages.length >= limit) {
          notAskedAfter.push(channel);
          continue;
        }
        messages.push(...(await this.pollSafely(channel, 0, limit - messages.length, maxBytes)));
      }
    };
    while (!messages.length) {
      const left = until - seconds();
      if (left <= 0) break;
      const piece = Math.max(1, Math.min(CARRIED_SLICE, Math.floor(left)));
      if (several) {
        // Every channel at once, and what comes over a transport meanwhile.
        const why = await this.#wakeOnAny(channels, piece, { also: somethingCame, waiter: (condition, until) => service.wait(condition, until), maxBytes });
        if (why === "channel") {
          await askEvery();
          swept = true;
        }
      } else {
        const began = seconds();
        if (inbox) messages.push(...(await this.pollSafely(inbox, piece, limit, maxBytes)));
        if (!messages.length && inbox && MORE_AT.has(inbox)) {
          // The inbox has what this read cannot take, as a message too large for the budget: it is said once, and the
          // wait ends here, as when a channel wakes a read on several. It was asked for again and again, with the same
          // cursor and the same budget, until the time was up.
          swept = true;
        } else if (!messages.length && seconds() - began < piece / 2) {
          // An inbox that answers at once without waiting, or none, is no wait: the transports are waited on instead.
          await service.wait(somethingCame, began + Math.min(left, piece));
        }
      }
      const taken = new Set(messages.filter((message) => message.mark).map((message) => message.mark));
      const entries = this.#carriedEntries(service, taken);
      const ready = await this.#carriedReady(entries);
      await this.#carriedTake(ready, messages, limit, carriedBudget);
      for (const entry of entries) seen.add(entry.mark);
      // Every channel was asked once, and the wait ends here, whatever that found: a message too large for the budget
      // is said once, not asked for again and again with the same cursor and the same budget.
      if (swept) break;
      // What waits and has no room in this read, as with a limit of none, is not waited on: it would be asked for
      // again at once, for as long as the wait lasts.
      if (ready.length && !messages.length) break;
    }
    if (!inbox) return;
    if (several) {
      // The wait ended without a channel waking it: every channel is asked once, the inbox as well.
      if (!swept) await askEvery();
      return;
    }
    for (const channel of channels) {
      if (channel === inbox) continue;
      if (messages.length >= limit) {
        notAskedAfter.push(channel);
        continue;
      }
      messages.push(...(await this.pollSafely(channel, 0, limit - messages.length, maxBytes)));
    }
  }
}
