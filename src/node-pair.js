/*
 * Pairing: the last step of a first contact, the one in which two keys in
 * contact become partners, if both owners want.
 *
 * A contact is two keys that have knocked and answered (node-contact.js).
 * Neither owner knows yet whose key the other one is: a card can be copied
 * and shown by somebody else, and whoever stands between two machines can
 * hold a contact with each of them. Pairing closes that. The two runtimes
 * make a code of six digits that nobody can steer, each owner sees it, and
 * each says the digits the other side shows. Only when both have said so is
 * the partner written, with the transport the card named when both machines
 * have one for it.
 *
 * Three messages inside the contact, and then one from each side:
 *
 *     commit   A, the one who starts, sends sha256 over its own number, with the contact and both keys
 *     number   B sends its number
 *     reveal   A shows its number, and B checks it against the commitment
 *     yes, no  each owner's word, once the owner has compared the six digits
 *
 * A's number is locked before B shows its own, and B's is given before A's is
 * known, so neither of them can try numbers until the digits come out as it
 * wants: whoever stands between gets one chance in a million, once. The
 * commitment and the code are made over the label, the contact's id and both
 * keys in a fixed order, A's first, so nothing made for one contact fits
 * another, and the two sides can not count with the keys in different orders.
 *
 * One attempt for each contact. After it the contact takes no new one,
 * however it ended, and a new attempt needs a new poke, which the owner sees.
 * When both start at once, the key that sorts first as text stays A, and the
 * other gives way: it forgets its own number, which nobody saw, and answers
 * as B.
 *
 * The same as aamio-python's aamio.pair, and tested against the same file,
 * test/pair_vectors.json: the two sides of a pairing may run any two of the
 * runtimes, and a home is read by whichever of them runs in it. Everything
 * here is a plain function of what it is given. The runtime does the rest: it
 * keeps the state with the contact, sends and reads the messages, asks the
 * owner, and writes the partner.
 */

import { sha256hex, utf8 } from "./aamio.js";

export const PAIR_LABEL = "aamio-pair-v1";
export const PAIR_VERSION = 1;
export const PAIR_STEPS = ["commit", "number", "reveal", "yes", "no"];
// invited: we sent the commitment. asked: theirs has come, and we have not joined. joined: we sent our number.
// answered: their number has come, and our reveal is due. code: the digits are known. agreed: both owners said yes.
export const PAIR_STATES = ["invited", "asked", "joined", "answered", "code", "agreed", "done", "over"];
export const PAIR_FIELDS = ["role", "state", "mine", "theirs", "commit", "code", "said", "heard", "name", "via", "their_via", "out", "why", "bound"];
// A number is random and of 16 to 32 bytes, as lowercase hex.
export const NUMBER_BYTES = 16;
const NUMBER = /^(?:[0-9a-f]{2}){16,32}$/;
const COMMITMENT = /^[0-9a-f]{64}$/;
export const CODE = /^[0-9]{6}$/;
// The contacts that can pair: those whose id is plain enough to be hashed the same by every runtime and by a device
// that builds the text by hand. A post id of the board is 20 characters of a-z and 2-7.
const PAIR_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const MEDIUM = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const VIA_MOST = 8;
// What goes beside the data, for a reader whose aamio is from before pairing and shows the message as it is.
export const PAIR_TEXT = "A step in aamio's pairing (aamio poke pair), which the runtime reads. It asks nothing of whoever reads this.";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const whole = (pattern, value) => typeof value === "string" && pattern.test(value);

/** The digest of a list of plain text, written as JSON with no spaces: what every runtime, and a device by hand, makes the same. */
const digest = (parts) => sha256hex(utf8(JSON.stringify(parts)));

export function isPairId(value) {
  return whole(PAIR_ID, value);
}

export function isPairNumber(value) {
  return whole(NUMBER, value);
}

const isCommitment = (value) => whole(COMMITMENT, value);

/** What A sends first: sha256 over the label, what it is, the contact, A's key, B's key and A's number, as lowercase hex. */
export function pairCommitment(contactId, keyA, keyB, numberA) {
  return digest([PAIR_LABEL, "commit", contactId, keyA, keyB, numberA]);
}

/**
 * The six digits both sides show: from sha256 over the label, what it is, the contact, A's key, B's key, A's number
 * and B's number, always in that order. The first six bytes as a whole number, and what is left of it after a million.
 */
export function pairCode(contactId, keyA, keyB, numberA, numberB) {
  // Six bytes are 48 bits, which a number here holds exactly.
  const first = Number.parseInt(digest([PAIR_LABEL, "code", contactId, keyA, keyB, numberA, numberB]).slice(0, 12), 16);
  return String(first % 1000000).padStart(6, "0");
}

/** Whether this side stays A when both started at once: the key that sorts first as text does. */
export function pairStays(ownKey, theirKey) {
  return ownKey < theirKey;
}

/** The media in a yes, in the order given, or [] for anything that is not a short list of them, each once. */
export function pairMedia(value) {
  if (!Array.isArray(value) || value.length > VIA_MOST) return [];
  if (value.some((one) => !whole(MEDIUM, one)) || new Set(value).size !== value.length) return [];
  return [...value];
}

/**
 * [message, null] for the aamio_pair of a message when it is a step this version reads, else [null, why not].
 *
 * A message is {"v": 1, "id": the contact, "step": ...} and what the step carries: commit, number, or via.
 */
export function pairRead(data) {
  if (!isObject(data)) return [null, "not_an_object"];
  // 1 and 1.0 are the same number in every runtime, and true is no number.
  if (typeof data.v !== "number" || data.v !== PAIR_VERSION) return [null, "not_this_version"];
  if (!isPairId(data.id)) return [null, "invalid_id"];
  const step = data.step;
  if (typeof step !== "string" || !PAIR_STEPS.includes(step)) return [null, "invalid_step"];
  const message = { v: PAIR_VERSION, id: data.id, step };
  if (step === "commit") {
    if (!isCommitment(data.commit)) return [null, "invalid_commit"];
    message.commit = data.commit;
  } else if (step === "number" || step === "reveal") {
    if (!isPairNumber(data.number)) return [null, "invalid_number"];
    message.number = data.number;
  } else if (step === "yes") {
    message.via = pairMedia(data.via);
  }
  return [message, null];
}

/** A pairing as it is kept with its contact, its fields in the order every runtime writes them. */
function pairOf_(role, state, held = {}) {
  return {
    role, state, mine: null, theirs: null, commit: null, code: null, said: null, heard: null, name: null, via: [], their_via: null, out: null, why: null, bound: null,
    ...held,
  };
}

/** Whether what a contact holds as its pairing is one this version can go on with: every field there, and what its state needs of them. */
export function isPair(pair) {
  if (!isObject(pair) || !["a", "b"].includes(pair.role) || typeof pair.state !== "string" || !PAIR_STATES.includes(pair.state)) return false;
  if (PAIR_FIELDS.some((field) => !Object.hasOwn(pair, field))) return false;
  const { state, role } = pair;
  if (state === "done" || state === "over") return true;
  if (![null, "yes"].includes(pair.said) || ![null, "yes"].includes(pair.heard) || !Array.isArray(pair.via)) return false;
  if (state === "asked") return role === "b" && isCommitment(pair.commit);
  if (!isPairNumber(pair.mine) || !isCommitment(pair.commit)) return false;
  if (state === "invited") return role === "a";
  if (state === "joined") return role === "b";
  if (!isPairNumber(pair.theirs)) return false;
  if (state === "answered") return role === "a";
  return whole(CODE, pair.code);
}

/**
 * The pairing a contact holds: null when none was begun, the pairing when it can be gone on with, and one that is
 * over when what is there cannot be read. A contact has one attempt, and a record that broke does not give it another.
 */
export function pairOf(record) {
  const held = isObject(record) ? record.pair ?? null : null;
  if (held === null) return null;
  return isPair(held) ? held : pairOf_("b", "over", { why: "unreadable" });
}

const over = (pair, why, held = {}) => ({ ...pair, state: "over", why, ...held });

// ------------------------------------------------------------------------------------------------ what this side does

/** [the pairing, the message] when this side starts: it is A, and its number is locked in the commitment. */
export function pairStart(contactId, ownKey, theirKey, number) {
  const commit = pairCommitment(contactId, ownKey, theirKey, number);
  return [pairOf_("a", "invited", { mine: number, commit }), { v: PAIR_VERSION, id: contactId, step: "commit", commit }];
}

/** [the pairing, the message] when this side joins theirs: it is B, and gives its number. */
export function pairJoin(pair, contactId, number) {
  return [{ ...pair, state: "joined", mine: number }, { v: PAIR_VERSION, id: contactId, step: "number", number }];
}

/** [the pairing, the message] when A has their number: it shows its own, and knows the code. */
export function pairReveal(pair, contactId, ownKey, theirKey) {
  const code = pairCode(contactId, ownKey, theirKey, pair.mine, pair.theirs);
  return [{ ...pair, state: "code", code }, { v: PAIR_VERSION, id: contactId, step: "reveal", number: pair.mine }];
}

/**
 * [the pairing, the message] when this owner has said the digits the other side shows, and they are these.
 *
 * name is what the partner is to be called here, and via the media this side can bind, in order.
 */
export function pairConfirm(pair, contactId, name, via) {
  const agreed = pair.heard === "yes";
  return [{ ...pair, state: agreed ? "agreed" : "code", said: "yes", name, via: [...via] }, { v: PAIR_VERSION, id: contactId, step: "yes", via: [...via] }];
}

/** [the pairing, the message] when this owner says no: it is over, and the other side is told. */
export function pairRefuse(pair, contactId) {
  return [over(pair, "refused_here", { said: "no" }), { v: PAIR_VERSION, id: contactId, step: "no" }];
}

/**
 * The message of the step this side sent last, made again from what is kept, or null when there is none to send
 * again: for a step that was written down and never left. A pairing that is over sends its no again and nothing
 * else, and one that is done sends nothing.
 */
export function pairMessage(pair, contactId) {
  const out = isPair(pair) ? pair.out : null;
  const step = isObject(out) ? out.step ?? null : null;
  if (step === "no") return pair.said === "no" ? { v: PAIR_VERSION, id: contactId, step: "no" } : null;
  if (step === null || pair.state === "done" || pair.state === "over") return null;
  if (step === "commit" && pair.role === "a") return { v: PAIR_VERSION, id: contactId, step: "commit", commit: pair.commit };
  if (step === (pair.role === "b" ? "number" : "reveal") && isPairNumber(pair.mine)) return { v: PAIR_VERSION, id: contactId, step, number: pair.mine };
  if (step === "yes" && pair.said === "yes") return { v: PAIR_VERSION, id: contactId, step: "yes", via: pairMedia(pair.via) };
  return null;
}

/**
 * What aamio poke pair does for a contact as it stands: start, join, reveal, show, finish, or wait, done, over.
 *
 * pair is what pairOf gave: null, or a pairing that can be gone on with or is over.
 */
export function pairNext(pair) {
  if (pair === null) return "start";
  const state = pair.state;
  if (state === "asked") return "join";
  if (state === "answered") return "reveal";
  if (state === "code") return pair.said === null ? "show" : "wait";
  if (state === "agreed") return "finish";
  if (state === "done" || state === "over") return state;
  return "wait";
}

// ---------------------------------------------------------------------------------------------- what the other one sent

/**
 * [the pairing after a step from the other side, what it was].
 *
 * pair is what pairOf gave, and message one pairRead let through, from the key this contact is with. What it was:
 * asked, gave_way, kept, answered, code, heard_yes, agreed, refused, mismatch, changed, same, unexpected or over. Only
 * refused, mismatch and changed end a pairing; same, unexpected, kept and over change nothing.
 */
export function pairTake(pair, contactId, ownKey, theirKey, message) {
  const step = message.step;
  if (pair !== null && (pair.state === "done" || pair.state === "over")) return [pair, "over"];
  if (step === "commit") {
    if (pair === null) return [pairOf_("b", "asked", { commit: message.commit }), "asked"];
    if (pair.role === "a") {
      if (pair.state !== "invited") return [pair, "unexpected"];
      if (pairStays(ownKey, theirKey)) return [pair, "kept"];
      return [pairOf_("b", "asked", { commit: message.commit }), "gave_way"];
    }
    return message.commit === pair.commit ? [pair, "same"] : [over(pair, "changed"), "changed"];
  }
  if (pair === null) return [pair, "unexpected"];
  if (step === "no") return [over(pair, "refused_there", { heard: "no" }), "refused"];
  if (step === "number") {
    if (pair.role !== "a") return [pair, "unexpected"];
    if (pair.state === "invited") return [{ ...pair, state: "answered", theirs: message.number }, "answered"];
    return message.number === pair.theirs ? [pair, "same"] : [over(pair, "changed"), "changed"];
  }
  if (step === "reveal") {
    if (pair.role !== "b" || pair.state === "asked") return [pair, "unexpected"];
    if (pair.state === "joined") {
      if (pairCommitment(contactId, theirKey, ownKey, message.number) !== pair.commit) return [over(pair, "reveal_mismatch"), "mismatch"];
      const code = pairCode(contactId, theirKey, ownKey, message.number, pair.mine);
      return [{ ...pair, state: "code", theirs: message.number, code }, "code"];
    }
    return message.number === pair.theirs ? [pair, "same"] : [over(pair, "changed"), "changed"];
  }
  // yes: only once this side's number is out, since before that the other side can have no code to say yes to.
  if (!["joined", "code", "agreed"].includes(pair.state) || (pair.role === "a" && pair.state === "joined")) return [pair, "unexpected"];
  if (pair.heard === "yes") return [pair, "same"];
  const heard = { ...pair, heard: "yes", their_via: [...(message.via ?? [])] };
  if (pair.state === "code" && pair.said === "yes") return [{ ...heard, state: "agreed" }, "agreed"];
  return [heard, "heard_yes"];
}

// ------------------------------------------------------------------------------------------------- what is bound, shown

/**
 * The media this side can bind, as it says them with its yes.
 *
 * The one who knocked offers what the card named, in the card's order, of what this machine has a transport for. The
 * one who was knocked on does not know which card it was, and offers what this machine has.
 */
export function pairOffer(role, cardVia, mediaHere) {
  const here = (Array.isArray(mediaHere) ? mediaHere : []).filter((one) => whole(MEDIUM, one));
  let wanted = here;
  if (role === "knocker") {
    const named = (Array.isArray(cardVia) ? cardVia : []).filter((entry) => typeof entry === "string").map((entry) => entry.split(":", 1)[0]);
    wanted = named.filter((medium) => medium !== "internet" && here.includes(medium));
  }
  return [...new Set(wanted)].slice(0, VIA_MOST);
}

/**
 * The medium both bind, or null for the internet alone: the first the one who knocked offered that the other has.
 *
 * role is this side's in the contact, knocker or answerer, so both sides read the two lists the same way.
 */
export function pairChosen(role, via, theirVia) {
  const ours = pairMedia(via);
  const theirs = pairMedia(theirVia);
  const [knocker, answerer] = role === "knocker" ? [ours, theirs] : [theirs, ours];
  return knocker.find((medium) => answerer.includes(medium)) ?? null;
}

/** A pairing as its owner is shown it, or null for none. The code is there while it is to be compared, and not after. */
export function pairView(pair) {
  if (pair === null) return null;
  const state = pair.state;
  return {
    state, started_by: pair.role === "a" ? "you" : "them", code: state === "code" || state === "agreed" ? pair.code : null,
    you: pair.said, they: pair.heard, name: pair.name, bound: pair.bound, why: pair.why,
  };
}

// ------------------------------------------------------------------------------------------------------ what is said

// What a step from the other side was, in words for whoever reads the message it came in. %(id)s is the contact.
export const PAIR_TOLD = {
  asked: "They ask to become partners. aamio poke pair %(id)s joins, and nothing is sent before you do.",
  gave_way: "Both of you asked at once, and this side gives way: aamio poke pair %(id)s joins theirs.",
  kept: "Both of you asked at once, and their side gives way. Nothing is to be done until their number comes.",
  answered: "They joined. aamio poke pair %(id)s shows the six digits.",
  code: "The six digits are ready: aamio poke pair %(id)s shows them.",
  heard_yes: "They say the six digits are the same on both sides. Your word is still to be said: aamio poke pair %(id)s says where it stands.",
  agreed: "Both of you have said yes. The partner is written as this read ends.",
  refused: "They said no, so the pairing is over and nobody is added. This contact takes no new one: a new pairing needs a new poke.",
  mismatch: "The number they showed is not the one they locked at the start, so the pairing is over and nobody is added. This contact takes no new one.",
  changed: "They sent a step again with other content than the first time, so the pairing is over and nobody is added. This contact takes no new one.",
  same: "This step came before, and changes nothing.",
  unexpected: "This step cannot follow where the pairing stands here, so it changes nothing.",
  over: "The pairing with this contact is over, so this changes nothing.",
};
// The steps the owner is told of in attention as well, and under which word.
export const PAIR_NOTED = {
  asked: "pair_asked", gave_way: "pair_asked", answered: "pair_step", code: "pair_step", heard_yes: "pair_step", refused: "pair_over", mismatch: "pair_over", changed: "pair_over",
};
export const PAIR_OVER = {
  refused_here: "You said no, so the pairing is over and nobody was added. This contact takes no new one: a new pairing needs a new poke.",
  refused_there: "They said no, so the pairing is over and nobody was added. This contact takes no new one: a new pairing needs a new poke.",
  reveal_mismatch: "The number they showed is not the one they locked at the start, so the pairing is over and nobody was added. This contact takes no new one: a new pairing needs a new poke.",
  changed: "They sent a step again with other content than the first time, so the pairing is over and nobody was added. This contact takes no new one: a new pairing needs a new poke.",
  unreadable: "What this home kept of the pairing cannot be read, so it is over and nobody was added. This contact takes no new one: a new pairing needs a new poke.",
  unreachable: "A step from this side could not be delivered: the other side's reply address refused it, so the pairing is over and nobody was added. "
    + "This contact takes no new one: a new pairing needs a new poke.",
};
export const PAIR_OVER_OTHER = "The pairing is over, and nobody was added. This contact takes no new one: a new pairing needs a new poke.";
// What a read says of their yes when this side's own yes has not reached them yet: nothing is written until it has.
export const PAIR_TOLD_WAITING = "Both of you have said yes, and yours has not reached them yet: aamio poke pair %(id)s sends it again, and the partner is written when it has.";
// How this side's own yes stands, for pairSaid: gone, not gone yet, or still being sent with the proof of work its inbox asks for.
export const PAIR_YES = Object.freeze(["left", "waiting", "sending"]);

/** What a step is, as one value: sha256 over the step as it is sent, for finding the send of the same step again. */
export function pairDigest(message) {
  return sha256hex(utf8(JSON.stringify(message)));
}

/** What a step from the other side was, in words, for the contact it was a step of. */
export function pairTold(taken, contactId) {
  return PAIR_TOLD[taken].replaceAll("%(id)s", contactId);
}

/**
 * Where a pairing stands and what comes next, in words for its owner. view is what pairView gave, or null.
 *
 * yes is how this side's own yes stands, once it has said it: left (or not said), waiting when it has not reached them,
 * and sending while the proof of work their inbox asks for is still being done here.
 */
export function pairSaid(contactId, view, yes = "left") {
  if (view === null) return `No pairing has begun with this contact. aamio poke pair ${contactId} asks them.`;
  const { state, name } = view;
  if (state === "invited") return `You asked to become partners. Nothing more happens until they join: a read brings their number in, and aamio poke pair ${contactId} then shows the six digits.`;
  if (state === "asked") return `They ask to become partners, and nothing is sent before you join: aamio poke pair ${contactId}.`;
  if (state === "joined") return `You joined. A read brings their number in, and aamio poke pair ${contactId} then shows the six digits.`;
  if (state === "answered") return `Their number has come: aamio poke pair ${contactId} shows the six digits.`;
  if (state === "code" && view.you === "yes" && yes === "waiting") {
    return `You have said yes, and it has not reached them yet: aamio poke pair ${contactId} sends it again. When it has, and their yes has come, ${name} is written as your partner.`;
  }
  if (state === "code" && view.you === "yes" && yes === "sending") {
    return `You have said yes, and it is still being sent, with the proof of work their inbox asks for. When it has gone and their yes has come, ${name} is written as your partner.`;
  }
  if (state === "code" && view.you === "yes") return `You have said yes. When their yes has come, which a read brings in, ${name} is written as your partner.`;
  if (state === "code") {
    return `This side shows ${view.code}. Get the six digits the other side shows by a way you trust, side by side or read aloud, and never in a message through this contact. `
      + `When they are the same: aamio poke pair ${contactId} --code DIGITS --name NAME, with their digits and the name you want them under. `
      + `When they differ, somebody may stand between you: aamio poke pair ${contactId} --no ends it, and nobody is added.`;
  }
  if (state === "agreed" && yes === "waiting") {
    return `Both of you have said yes, and yours has not reached them yet: aamio poke pair ${contactId} sends it again, and ${name} is written as your partner when it has.`;
  }
  if (state === "agreed" && yes === "sending") {
    return `Both of you have said yes, and yours is still being sent, with the proof of work their inbox asks for: ${name} is written as your partner when it has gone.`;
  }
  if (state === "agreed") return `Both of you have said yes, and ${name} is written as your partner at the next read, or at aamio poke pair ${contactId}.`;
  if (state === "done") {
    const bound = view.bound ? `, bound to ${view.bound}: messages to them go over it, and aamio transport unbind takes that back` : "";
    return `${name} is your partner now, in the address book${bound}. The contact ends at its time, and the partner stays.`;
  }
  return Object.hasOwn(PAIR_OVER, view.why ?? "") ? PAIR_OVER[view.why] : PAIR_OVER_OTHER;
}
