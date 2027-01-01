/*
 * Terminal host for one file transfer. All wire traffic goes through the normal aamio runtime.
 *
 * The program aamio-files: send one small file to a confirmed partner, or wait for one offer and take it after the
 * owner's yes or a rule the owner wrote. The same as aamio-python's aamio_files.transfer in aamio-files 0.4.4: the same
 * frames in the same order, the same words on the terminal and the same exit codes, so a sender of one edition and a
 * receiver of the other make one transfer. It needs the runtime of aamio 0.8.13 or later, and calls this add-on through
 * the core, as aamio addon files does, so the add-on runs as it is enabled in the home.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as acceptRules from "./accept-rules.js";
import { LIMIT, frameOfEntry, inspect as inspectDirect, verifiedBody } from "./core.js";
import { already, occupied, readBytes, storeBytes } from "./files.js";
import { compact } from "./json.js";
import { optionsFor } from "./node-storage.js";
import { secondsFor } from "./storage-http.js";
import * as storage from "./storage.js";
import { NO_LOG, TransferLog } from "./translog.js";

export const ADDRESS = /^[a-z2-7]{20}$/;
// Over a transport: the most content counted for each of the small messages (offer, accept, saved) where a wait is
// worked out, the least where the time their frames take is, and the most seconds those frames may take there unless the
// owner gives more with --max-seconds.
export const SMALL_CONTENT = 512;
export const SMALL_LEAST = 200;
export const MAX_SECONDS = 600;
// Why a frame is over before its receipt, as the core's ended says it when a receipt of the partner's aamio ended it
// (contract 3, A7.1). Either way the core sends it no more, and a frame of a transfer may come twice: the other side
// takes each kind once.
export const ENDED = ["not_stored", "session_unknown", "session_unknown_other"];
// What the core here turned away of the partner's, where it cost a message, as the terminal says it.
export const TURNED_AWAY = {
  carry_session_expired: "the session it came in had ended here: it was opened before this program started, or has lived longer than the profile allows",
  carry_session_unknown: "aamio here does not know the session it came in",
  carry_too_large: "it was larger than the partner's profile allows",
  carry_rate_limited: "the partner has sent more in one minute than aamio takes",
};
// The refusals of an offer that are about the file chosen: the send stops before anything is sent, with code 2.
export const NOT_OFFERED = ["file_limit", "invalid_name"];
// The ready handshake of an inbox transfer. The sender asks within READY_WINDOW seconds, and again after each of
// READY_GAPS: after 1, 3 and 5 seconds, so a partner that starts a moment later is heard at once, and then every fifth
// second, the last time 25 s after the first. The receiver answers one request at most READY_ANSWERS times, which is as
// often as one sender asks, and at most READY_TOTAL times in one receive, declines at most READY_DECLINES offers nobody
// asked it to be ready for, and having answered waits at least READY_GRACE seconds more for the offer: a sender that
// heard the answer does not offer to a receiver that left.
export const READY_WINDOW = 30;
export const READY_GAPS = [1, 2, 2, 5, 5, 5, 5];
export const READY_ANSWERS = 8;
export const READY_TOTAL = 24;
export const READY_DECLINES = 3;
export const READY_GRACE = 10;
// The service has at most READY_ASK seconds for one request of the handshake: the lookup of the partner, the question,
// the answer, what a read takes beyond its own wait, and the renewal of the own inbox and presence. The core gives a
// request no time of its own, and fetch waits five minutes, which is longer than the whole handshake: one request that
// never came through held the sender until its window was long over, with the other questions unasked. A question that
// got no answer is asked again: it is the one frame of a transfer that may be.
export const READY_ASK = 5;
// The core's codes for a partner no route reaches, which aamio-python raises as LookupError.
const NO_ROUTE = ["partner_offline", "unknown_partner", "transport_unbound"];

export class TransferError extends Error {
  constructor(message) {
    super(message);
    this.name = this.constructor.name;
  }
}

/** Nothing the partner sent came within the wait. */
class TimedOut extends TransferError {}

/** The channel read here has ended at the service: expired, swept, or replaced by another thread. Exit code 3. */
export class ChannelGone extends TransferError {}

/** Stopped before anything was sent, as the medium, the owner's limit or the add-on's own limits on a file say. Exit code 2. */
export class Refused extends TransferError {}

/**
 * The partner gave no ready signal within the wait: no offer was sent and nothing was uploaded, so the same send can be
 * tried again. Exit code 2.
 */
export class NotReady extends Refused {}

/** The file is saved and checked here, and the sender has no receipt for the word that says so. Exit code 4. */
export class Unconfirmed extends TransferError {}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const sleep = (seconds) => new Promise((done) => setTimeout(done, Math.max(0, seconds) * 1000));
const monotonic = () => performance.now() / 1000;
const say = (text) => process.stdout.write(text + "\n");
const warn = (text) => process.stderr.write(text + "\n");
// What may stop a send or a wait: the host's own errors and the core's, never a fault in this program.
const stopped = (error) => error instanceof Error && !(error instanceof TypeError || error instanceof ReferenceError || error instanceof SyntaxError);

let held = null;
/**
 * The core this program runs on: aamio's runtime and add-on list, its client, and the command that runs the add-on. From
 * the aamio package beside this one, or with AAMIO_FILES_CORE from a checkout of aamio-js, as a test runs it.
 */
export async function core() {
  if (held) return held;
  const dir = process.env.AAMIO_FILES_CORE;
  const from = (name) => pathToFileURL(join(dir, "src", name)).href;
  const runtime = await import(dir ? from("node-runtime.js") : "aamio/runtime");
  const addons = await import(dir ? from("node-addons.js") : "aamio/addons");
  const client = await import(dir ? from("aamio.js") : "aamio");
  const bin = dir ? join(dir, "bin", "aamio.js") : join(dirname(dirname(fileURLToPath(import.meta.resolve("aamio")))), "bin", "aamio.js");
  held = { runtime, addons, client, bin };
  return held;
}

/**
 * The time frames take on a medium, as the terminal says it: whole seconds they have used for certain, so never more than
 * they take, and never at least 0 s.
 */
export function spoken(seconds) {
  return seconds < 1 ? "less than one second" : `at least ${Math.floor(seconds)} s`;
}

/** The bytes of content the data message of a file of size bytes takes over a transport: its body as the core sends it. */
export function carriedSize(size) {
  const packet = { v: 1, kind: "data", id: "0".repeat(32), sha256: "0".repeat(64), base64: "A".repeat(4 * Math.ceil(size / 3)) };
  const body = { from: "0".repeat(8), text: "aamio-files data", data: { files: packet }, seen: "0".repeat(64) };
  return Buffer.byteLength(JSON.stringify(body), "utf8");
}

/**
 * The files frame a message carries when it is one this transfer waits for: sealed, signed, verified, from the partner's
 * key, of one of kinds and, with an agreement, of the same transfer. null otherwise. The core's, as a page uses it.
 */
export function frameOf(entry, key, kinds, agreement = null) {
  // The handshake is opt-in. A request is independent of an offer, a ready always answers one exact request.
  const frame = entry?.body?.data?.files;
  if (frame?.kind === "ready" || frame?.kind === "ready_request") {
    if (!kinds.includes(frame.kind) || !verifiedBody(entry, key) || !isObject(frame)
        || Object.keys(frame).length !== 4 || !["v", "kind", "id", "sha256"].every((name) => Object.hasOwn(frame, name))
        || ![1, storage.FORMAT].includes(frame.v)
        || typeof frame.id !== "string" || !/^[0-9a-f]{32}$/.test(frame.id)
        || typeof frame.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(frame.sha256)) return null;
    if (frame.kind === "ready_request") return agreement ? null : frame;
    return agreement && sameFile(frame, agreement) ? frame : null;
  }
  if (agreement?.v === storage.FORMAT || (!agreement && entry?.body?.data?.files?.v === storage.FORMAT)) {
    return storage.frameOfEntry(entry, key, kinds, agreement);
  }
  return frameOfEntry(entry, key, kinds, agreement);
}

function sameFile(frame, expected) {
  return frame.v === expected.v && frame.id === expected.id && frame.sha256 === expected.sha256;
}

/** One transfer among those a receive has been asked about. */
function nameOf(frame) {
  return frame.v + ":" + frame.id + ":" + frame.sha256;
}

/** One channel the link reads, with a cursor of its own. */
class Reader {
  constructor(channel, after, instance) {
    this.channel = channel;
    this.after = after;
    this.instance = instance;
    // The newest message there when the receiver started: an offer at or below it came before, and is passed over.
    this.floor = null;
  }
}

function passedOver(frame) {
  say(`Skipped an offer that came before this receive started: transfer ${frame.id}. The sender can send it again.`);
}

export function response(kind, agreement) {
  if (kind === "ready_request" || kind === "ready") return { v: agreement.v, kind, id: agreement.id, sha256: agreement.sha256 };
  if (agreement.v === storage.FORMAT) return storage.control(kind, agreement);
  return { v: 1, kind, id: agreement.id, sha256: agreement.sha256 };
}

/** Invoke the enabled contract-2 add-on through the core, with its normal argument parsing and deadline. */
export class Addon {
  constructor(home, bin) {
    this.home = String(home);
    this.bin = bin;
  }

  call(command, ...args) {
    const child = spawnSync(process.execPath, [this.bin, "--home", this.home, "addon", "files", command, ...args.map(String)], { encoding: "utf8", timeout: 40_000, maxBuffer: 1 << 24 });
    if (child.error) throw new TransferError(`The add-on did not answer: ${child.error.message}`);
    let answer;
    try {
      answer = JSON.parse(child.stdout);
    } catch {
      throw new TransferError((child.stderr || "").trim() || "The add-on gave no JSON. Is files enabled?");
    }
    if (child.status) {
      // In the add-on's own words, as an agent gets them over MCP.
      const reason = isObject(answer) ? answer.reason : undefined;
      // Only for the offer: the same answer to a later call comes after the partner has heard of the file.
      const Kind = command === "offer" && NOT_OFFERED.includes(reason) ? Refused : TransferError;
      throw new Kind((isObject(answer) && (answer.fix || answer.error)) || "The add-on refused the call.");
    }
    return answer;
  }
}

/** Whether the partner is reached over a transport bound to it, as aamio send reaches it, and never over HTTPS. */
function boundPartner(runtime, key) {
  return runtime.transportService().config.routes(key).length > 0;
}

/**
 * One read of a channel at the service, with this reader's own cursor: [status, page], status 0 for no answer, and
 * status -1 when the deadline of the wait it belongs to came first. That is no word about the connection: a read begun
 * with a millisecond left was cut by its own deadline and said as "no connection" to an owner whose service answered
 * every time (the review of 1 January 2027).
 */
async function rawRead(runtime, AamioError, channel, after, wait, limit, deadline = Infinity, most = 60) {
  let path = "/" + channel.w;
  if (after > 0 || wait > 0) path += "/after/" + after;
  if (wait > 0) path += "/wait/" + wait;
  const left = deadline - monotonic();
  if (left <= 0) return [-1, null];
  try {
    // A connection that has gone quiet is let go here, after about the minute the Python and PHP editions give it: fetch
    // itself waits five. It is the time of the whole answer, which can be a megabyte over a slow line. In the ready
    // handshake, where an answer is a frame or two, it is READY_ASK seconds beyond the wait.
    const signal = AbortSignal.timeout(Math.max(1, Math.ceil(Math.min(wait + most, left) * 1000)));
    return [200, await runtime.client.request("GET", path, { headers: { "X-Read": channel.read_key, "X-Limit": String(limit) }, expect: [200], signal })];
  } catch (error) {
    if (error instanceof AamioError) return [error.status, error.body ?? null];
    // What fetch throws when no answer came: the connection was refused or broke, with the cause in the error, or it went
    // quiet. A TypeError without a cause is a fault in the program, and is said as it is. Which of the two times ended
    // the read is known from which was the shorter, not from the clock: a timer can come a moment before the time it
    // was set for, and the end of a wait was then said as a connection that gave no answer, once in fifteen runs.
    if (error?.name === "TimeoutError" || error?.name === "AbortError") return [left <= wait + most ? -1 : 0, null];
    if (error instanceof TypeError && error.cause) return [0, null];
    throw error;
  }
}

/** A partner reached through inboxes over HTTPS: the frames go to the partner's address, and come to a channel read here. */
export class Link {
  constructor(runtime, AamioError, partner, channel, timeout, address = null) {
    const peer = runtime.partnerByKey(partner) ?? runtime.partnerByName(partner);
    if (!peer) throw new TransferError("Unknown partner. Register the confirmed public key with aamio partner add.");
    this.runtime = runtime;
    this.AamioError = AamioError;
    this.partner = peer.name;
    this.key = peer.key;
    if (boundPartner(runtime, this.key)) throw new TransferError("The partner uses a local transport. This version supports AAMIO inboxes over HTTP(S).");
    if (address && runtime.state.peers[address] !== this.key) {
      throw new TransferError("The reply address is not confirmed for this partner. Read the signed answer to the poke first.");
    }
    this.address = address;
    this.timeout = timeout;
    this.pending = [];
    this.heldByOthers = new Set();
    // Offers declined in this receive because they came without a ready request.
    this.unasked = 0;
    this.silent = false;
    // In the ready handshake: each request to the service is given up after READY_ASK seconds and made again.
    this.asking = false;
    // The inbox is the runtime's, and the runtime renews it before it expires: a new address, while the old one is read
    // on until it ends, since a partner may have written there already.
    this.followsInbox = channel.label === "inbox";
    let after = channel.after ?? 0;
    let instance = channel.instance ?? null;
    // A file reader has its own cursor. Chat and other add-ons keep theirs.
    const slot = createHash("sha256").update(this.key + "\n" + channel.label).digest("hex");
    this.checkpoint = "files-received-" + slot + ".json";
    const path = join(runtime.home, this.checkpoint);
    if (existsSync(path) && statSync(path).isFile()) {
      const saved = JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, ""));
      if (saved.w === channel.w && (instance === null || saved.instance === instance)) {
        instance = saved.instance;
        after = Math.max(after, saved.seq);
      }
    }
    this.readers = [new Reader(channel, after, instance)];
  }

  /** The newest channel read: the one answers are asked to come to. */
  get channel() {
    return this.readers[this.readers.length - 1].channel;
  }

  /** Follows the runtime's inbox when it renews it, and reads the old one beside it until it ends. */
  async keepInbox() {
    if (!this.followsInbox) return;
    const current = await this.runtime.ensureInbox();
    if (current.w === this.channel.w) return;
    const reader = new Reader(current, current.after ?? 0, current.instance ?? null);
    // Opened by this runtime while this transfer was already waiting, so what is in it came after the start. Without a
    // floor no ready frame counted there, and a receive whose inbox was renewed answered nobody for the rest of its wait
    // (the review of 1 January 2027).
    reader.floor = current.after ?? 0;
    this.readers.push(reader);
    await this.runtime.publishPresence(true);
    warn(`The inbox is renewed, with the new address ${current.w}. The old one is read until it expires.`);
  }

  /** What to tell the owner when the service says the channel has ended, or null while it holds. */
  static ended(reader, status, page) {
    const channel = reader.channel;
    let why;
    if (status === 410) {
      why = "has expired";
    } else if (status === 200 && isObject(page) && (page.exists === false || page.reset
        || (reader.instance && page.instance !== reader.instance)
        || (channel.created_at && page.created_at !== channel.created_at))) {
      why = "is no longer at the service, or has been replaced by another thread";
    } else {
      return null;
    }
    if (channel.label === "inbox") return `The inbox (${channel.w}) ${why}. Start again to get a new inbox.`;
    return `The channel ${channel.label} (${channel.w}) ${why}. Open a new one with receive --open-channel, and give the partner the new address.`;
  }

  /**
   * Gives the service at most this long for each request the work makes, and the core's own fetch back afterwards. The
   * time is for the whole answer: when it has begun the timer goes on, without holding the process, while its text is
   * read. An answer that stops halfway is to the core one that never came.
   */
  async briefly(seconds, work) {
    const client = this.runtime.client;
    const fetch = client?.fetch;
    if (typeof fetch !== "function") return work();
    const most = Math.max(1, Math.ceil(seconds * 1000));
    client.fetch = async (url, init = {}) => {
      const ending = new AbortController();
      const given = init.signal ?? null;
      const stop = () => ending.abort(given.reason);
      const timer = setTimeout(() => ending.abort(new DOMException("No answer from the service in time.", "TimeoutError")), most);
      if (given?.aborted) stop();
      else given?.addEventListener("abort", stop, { once: true });
      try {
        const response = await fetch(url, { ...init, signal: ending.signal });
        timer.unref?.();
        return response;
      } catch (error) {
        clearTimeout(timer);
        given?.removeEventListener("abort", stop);
        throw error;
      }
    };
    try {
      return await work();
    } finally {
      client.fetch = fetch;
    }
  }

  /**
   * Whether a frame of the handshake got no answer from the service, which is the core's send_failed with the outcome
   * unknown: it may have arrived or not. The copy the core keeps to send again is dropped then, since the handshake asks
   * or answers anew and nothing of it is to go out after the transfer is over.
   */
  async drop(error) {
    if (error?.code !== "send_failed" || error.outcome !== "unknown" || typeof error.message_id !== "string") return false;
    try {
      await this.runtime.outboxForget(error.message_id);
    } catch {
      // The entry stays in the outbox, where aamio outbox shows it.
    }
    return true;
  }

  async send(frame, deadline = Infinity) {
    if (this.address === null) {
      // The selected full key, even if an alias looks like another address.
      try {
        this.address = await this.runtime.addressFor(this.runtime.partnerByKey(this.key));
      } catch (error) {
        if (NO_ROUTE.includes(error?.code)) throw Object.assign(error, { lookup: true });
        throw error;
      }
    }
    if (monotonic() >= deadline) {
      if (frame.kind === "ready") throw new TimedOut("The receive window closed before ready could be sent.");
      throw new Refused("The ready window closed. No offer or content was sent.");
    }
    // Archive the transfer, never the one-time file key or the storage locator.
    const archivedData = frame.v === storage.FORMAT && frame.kind === "data"
      ? { files: { v: frame.v, kind: frame.kind, id: frame.id, sha256: frame.sha256 } } : null;
    await this.runtime.sendTo({ w: this.address, key: this.key, partner: null },
      { text: "aamio-files " + frame.kind, data: { files: frame }, archivedData, replyTo: this.channel.w });
  }

  /**
   * One read of a channel, or null when it says nothing about the channel and is to be asked again: a rate limit, a
   * connection that broke, a service or a proxy on its way up. Until 0.5.1 one such answer ended a transfer that had
   * minutes left to wait. Said once for each stretch without an answer.
   */
  async ask(reader, wait, limit, deadline = Infinity) {
    const [status, page] = await rawRead(this.runtime, this.AamioError, reader.channel, reader.after, wait, limit, deadline,
      this.asking ? READY_ASK : 60);
    if (status === 429 || status === -1) return null;
    if (status === 0 || status >= 500) {
      if (!this.silent) warn(`No answer from aamio (${status ? "HTTP " + status : "no connection"}). Trying again.`);
      this.silent = true;
      return null;
    }
    this.silent = false;
    return [status, page];
  }

  async readBatch(end, deadline = Infinity) {
    let outcome = "empty";
    for (const reader of [...this.readers]) {
      const newest = reader === this.readers[this.readers.length - 1];
      // Only the newest channel is waited on; an older one is looked at in passing.
      const wait = newest ? Math.min(3, Math.max(0, Math.floor(end - monotonic()))) : 0;
      const answer = await this.ask(reader, wait, 32, deadline);
      if (answer === null) return "again";
      const [status, page] = answer;
      const why = Link.ended(reader, status, page);
      if (why !== null) {
        if (!newest) {
          // A renewed inbox's old address has run out: nothing more can come there.
          this.readers.splice(this.readers.indexOf(reader), 1);
          continue;
        }
        throw new ChannelGone(why);
      }
      if (status !== 200 || !isObject(page) || !Array.isArray(page.messages)) throw new TransferError(`Could not read the file channel (HTTP ${status}).`);
      reader.instance = page.instance ?? null;
      for (const raw of page.messages) {
        if (!isObject(raw)) continue;
        const seq = raw.seq;
        if (!Number.isInteger(seq) || seq <= reader.after) continue;
        reader.after = seq;
        if (raw.from === this.key && raw.verified === true) this.pending.push({ ...this.runtime.readEntry(reader.channel, raw), _reader: reader });
      }
      if (page.messages.length) outcome = "messages";
    }
    return outcome;
  }

  async wait(kinds, seconds, agreement = null, readyFilter = null) {
    const end = monotonic() + seconds;
    let backoff = 0.5;
    while (monotonic() < end) {
      if (!this.pending.length) {
        const upkeep = async () => {
          await this.keepInbox();
          // The runtime handles the refresh interval and backs off on refusal.
          if (kinds.includes("offer") && this.followsInbox) await this.runtime.publishPresence();
        };
        // An inbox that could not be renewed is read on while it holds, and presence is tried again soon.
        await (this.asking ? this.briefly(READY_ASK, upkeep) : upkeep());
        const outcome = await this.readBatch(end, readyFilter ? end : Infinity);
        if (outcome !== "messages") await sleep(Math.min(outcome === "again" ? backoff : 0.25, Math.max(0, end - monotonic())));
        backoff = outcome === "again" ? Math.min(8, backoff * 2) : 0.5;
        continue;
      }
      const entry = this.pending.shift();
      const reader = entry._reader ?? this.readers[this.readers.length - 1];
      const frame = frameOf(entry, this.key, kinds, agreement);
      if (frame === null) continue;
      if (frame.kind === "offer" && reader.floor !== null && (entry.seq ?? 0) <= reader.floor) {
        passedOver(frame);
        continue;
      }
      const reply = isObject(entry.body) ? entry.body.reply_to : undefined;
      if (typeof reply !== "string" || !ADDRESS.test(reply)) continue;
      // Reject stale or unrelated frames before recording their reply address or advancing the offer checkpoint.
      let verdict = true;
      if (readyFilter) {
        if (!Number.isSafeInteger(reader.floor) || !Number.isSafeInteger(entry.seq) || entry.seq <= reader.floor) continue;
        verdict = readyFilter(frame, reply);
        if (!verdict) continue;
      }
      const peers = this.runtime.state.peers;
      if ((peers[reply] ?? this.key) !== this.key) {
        // The signature proves who names the address, not who holds it: an address another key is bound to is not
        // answered and not rebound, as in a read. Said once for the address.
        if (!this.heldByOthers.has(reply)) {
          this.heldByOthers.add(reply);
          warn(`Skipped a message from ${this.partner}: it names the reply address ${reply}, which this home has bound to another key. `
            + "Nothing was sent there. The partner can send from another channel.");
        }
        continue;
      }
      if (verdict === "decline") {
        await this.declineUnasked(frame, reply);
        continue;
      }
      this.address = reply;
      if (peers[reply] === undefined) {
        // The address a verified frame of the partner's names is the partner's from now on, written down as a read binds
        // it, so a send --reply-to to it after this receive is taken.
        peers[reply] = this.key;
        try {
          await this.runtime.saveState();
        } catch (error) {
          warn(`The reply address from ${this.partner} is not saved in this home (${error.message}). The transfer continues. `
            + "Run aamio read to bind the address before a send --reply-to to it.");
        }
      }
      if (frame.kind === "offer") await this.runtime.saveJson(this.checkpoint, { w: reader.channel.w, instance: reader.instance, seq: entry.seq });
      return frame;
    }
    throw new TimedOut("Timed out waiting for " + kinds.join("/") + ". Check both terminals.");
  }

  /**
   * What the channels hold now came before this receive started: an offer among it is passed over, as one a sender gave
   * up on may be. The service's count of the thread marks it, so no clock is asked. Without that count an old offer
   * would be taken for a new one, so it is asked for until it comes.
   */
  async startFresh(deadline = Infinity) {
    if (deadline === Infinity || this.asking) return this.setFloor(deadline);
    // The first reads of a send that asks, or of a receive that waits to be asked, are part of the handshake too.
    this.asking = true;
    try {
      return await this.setFloor(deadline);
    } finally {
      this.asking = false;
    }
  }

  async setFloor(deadline) {
    const end = Math.min(monotonic() + this.timeout, deadline);
    let backoff = 0.5;
    for (const reader of this.readers) {
      let answer;
      while ((answer = await this.ask(reader, 0, 1, deadline)) === null) {
        if (monotonic() >= end) throw new TimedOut("Timed out waiting for aamio to answer.");
        await sleep(Math.min(backoff, Math.max(0, end - monotonic())));
        backoff = Math.min(8, backoff * 2);
      }
      const [status, page] = answer;
      const why = Link.ended(reader, status, page);
      if (why !== null) throw new ChannelGone(why);
      if (status === 200 && isObject(page) && Number.isInteger(page.count)) reader.floor = page.count;
      if (deadline !== Infinity && (!Number.isSafeInteger(reader.floor) || reader.floor < 0)) {
        throw new TransferError("Unable to establish a fresh ready window. Check the channel message count.");
      }
    }
  }

  // Only these control frames can repeat. The offer, consent, bytes and receipt follow their existing single path.
  async requestReady(offer, timeout) {
    const window = Math.min(timeout, READY_WINDOW);
    const end = monotonic() + window;
    const pinned = this.address;
    try {
      await this.startFresh(end);
    } catch (error) {
      if (!(error instanceof TimedOut)) throw error;
      // The service gave no answer, so nobody was asked: no ready signal, and nothing sent.
      throw new NotReady(`${error.message} No file offer was sent and nothing was uploaded.`);
    }
    const gaps = [...READY_GAPS, READY_WINDOW];
    this.asking = true;
    try {
      for (let attempt = 0; attempt < gaps.length && monotonic() < end; attempt++) {
        const next = Math.min(end, monotonic() + gaps[attempt]);
        this.address = pinned; // resolve again on each attempt unless the operator pinned an address
        try {
          await this.briefly(READY_ASK, () => this.send(response("ready_request", offer), end));
        } catch (error) {
          if (error?.lookup && error.code === "partner_offline") {
            if (!attempt) say(`Waiting for ready from ${this.partner} (offline) ...`);
            await sleep(next - monotonic());
            continue;
          }
          // No answer to the question. It may have arrived all the same, so its answer is waited for as after any
          // other question.
          if (!(await this.drop(error))) throw error;
        }
        if (!attempt) say(`Waiting for ready from ${this.partner} (request sent) ...`);
        try {
          // The inbox is looked at after every question, also one that took longer than to the next.
          const now = monotonic();
          await this.wait(["ready"], Math.min(Math.max(0.5, next - now), Math.max(0, end - now)), offer, (frame, reply) => reply === this.address);
          if (monotonic() < end) return end;
        } catch (error) {
          if (!(error instanceof TimedOut)) throw error;
        }
      }
    } finally {
      this.asking = false;
    }
    throw new NotReady(`No ready signal from ${this.partner} within ${Math.floor(window)} s. No file offer was sent and nothing was `
      + `uploaded. ${this.partner} must be receiving with --ready, with aamio-files 0.6 or later.`);
  }

  /**
   * A fresh, valid offer this receive was never asked to be ready for: the partner sends without --ready, or with an
   * aamio-files from before 0.6. It is answered, so that sender stops at once instead of waiting out its time, and the
   * owner here is told why nothing came (the review of 1 January 2027).
   */
  async declineUnasked(frame, reply) {
    if (this.unasked >= READY_DECLINES) return;
    this.unasked++;
    say(`Declined an offer from ${this.partner} that came without a ready request: transfer ${frame.id}. `
      + `This receive uses --ready, so ${this.partner} must send with --ready too, with aamio-files 0.6 or later.`);
    const address = this.address;
    this.address = reply;
    try {
      await this.briefly(READY_ASK, () => this.send(response("decline", frame)));
    } catch (error) {
      if (!(await this.drop(error)) && !stopped(error)) throw error;
      warn(`${this.partner} was not told of it. ${error.message}`);
    } finally {
      this.address = address;
    }
  }

  async waitForReadyOffer(end) {
    // The request answered last: the offer it announced is the one taken. A sender that starts again asks with a new id,
    // and is answered in place of the one that went away.
    let asked = null;
    const answers = new Map();
    let total = 0;
    let limit = end;
    this.unasked = 0;
    const eligible = (frame) => {
      if (frame.kind === "ready_request") {
        // Not after the wait that was asked for, where only an offer already announced is waited for.
        return monotonic() < end && (answers.get(nameOf(frame)) ?? 0) < READY_ANSWERS && total < READY_TOTAL;
      }
      try {
        (frame.v === storage.FORMAT ? storage.inspect : inspectDirect)(frame);
      } catch (error) {
        if (!stopped(error)) throw error;
        return false;
      }
      return asked !== null && sameFile(frame, asked) ? true : "decline";
    };
    this.asking = true;
    try {
      while (monotonic() < limit) {
        const next = await this.wait(["ready_request", "offer"], limit - monotonic(), null, eligible);
        if (next.kind === "offer") return next;
        asked = next;
        answers.set(nameOf(next), (answers.get(nameOf(next)) ?? 0) + 1);
        total++;
        try {
          await this.briefly(READY_ASK, () => this.send(response("ready", next)));
        } catch (error) {
          // No answer to the answer. If it did not come through the partner asks again, and is answered again.
          if (!(await this.drop(error))) throw error;
        }
        // The partner offers as soon as it hears this. An answer in the last second of the wait was followed by an offer
        // nobody took, and both sides ended without knowing (the review of 1 January 2027).
        limit = Math.max(limit, monotonic() + READY_GRACE);
      }
    } finally {
      this.asking = false;
    }
    throw new TimedOut("Timed out waiting for a ready request and its matching offer.");
  }

  // Over HTTPS the service carries a file at once: nothing to check before the offer, and no wait longer than asked.
  async beforeOffer() {}

  async phaseSeconds(timeout) {
    return timeout;
  }

  async describe() {
    return null;
  }

  /** The address this side's frames go to: in a receive the one the partner's verified offer named. */
  replyAddress() {
    return this.address;
  }

  // And the service has a message when send returns: no receipt to wait for before the program leaves.
  async answerSeconds(timeout) {
    return timeout;
  }

  async settle() {
    return [];
  }
}

function coreTooOld() {
  return "This version needs aamio 0.8.13 or later in the 0.8 series for files over a local transport. "
    + "Install aamio-files again with npm. Nothing was sent or received.";
}

/**
 * A partner bound to a transport: every frame goes as a message over it, and never over HTTPS instead. What comes over
 * the transport waits in the home. This takes only the partner's sealed frames of this transfer and leaves the rest, a
 * chat message too, to aamio read. There is no reply address on a transport: the binding is the route both ways.
 */
export class CarriedLink {
  static async open(runtime, bodyJson, peer, timeout, maxSeconds = MAX_SECONDS) {
    const link = new CarriedLink(runtime, bodyJson, peer, timeout, maxSeconds);
    if (!["limits", "outcome", "refused", "drain", "entries", "taken"].every((name) => typeof link.service[name] === "function")) {
      throw new TransferError(coreTooOld());
    }
    // The transport runs while this process holds the home, so the partner's frames have somewhere to come.
    await link.service.start();
    return link;
  }

  constructor(runtime, bodyJson, peer, timeout, maxSeconds) {
    this.runtime = runtime;
    this.bodyJson = bodyJson;
    this.partner = peer.name;
    this.key = peer.key;
    this.pk = new Uint8Array(Buffer.from(this.key, "base64url"));
    this.timeout = timeout;
    this.maxSeconds = maxSeconds;
    this.service = runtime.transportService();
    this.stale = new Set();
    this.said = new Set();
    // What this transfer sent that has no receipt yet, by the core's mark; the frames sent a second time, each once; and
    // what the core turned away of the partner's, said once.
    this.sent = new Map();
    this.again = new Set();
    this.turned = new Set();
    // A receipt is the partner's core saying it has the message: over a transport the host waits for it and says so.
    this.confirms = true;
  }

  /** What waits in the home now came before this receive started: an offer among it is passed over. */
  async startFresh() {
    this.stale = new Set(this.service.entries(this.bodyJson).map((entry) => entry.mark));
  }

  limits(size = 0) {
    return this.service.limits(this.pk, size);
  }

  async send(frame) {
    let sent;
    try {
      sent = await this.runtime.send(this.key, { text: "aamio-files " + frame.kind, data: { files: frame } });
    } catch (error) {
      if (NO_ROUTE.includes(error?.code)) throw Object.assign(error, { lookup: true });
      throw error;
    }
    if (sent.status === "unknown") {
      if (ENDED.includes(sent.ended)) return this.sendAgain(frame, sent.ended);
      throw new TransferError(`${sent.via} got no receipt for ${frame.kind}, and the partner may or may not have it. Check aamio transport list before you try again.`);
    }
    // The core goes on sending it while this program runs: what becomes of it is looked at in watch.
    if (sent.status !== "confirmed" && sent.mark) this.sent.set(sent.mark, frame);
  }

  /**
   * A frame the partner's aamio answered that it did not store, or whose session that aamio does not know: it goes once
   * more, and the core takes a new session for it. A second such answer for the same frame ends the transfer.
   */
  async sendAgain(frame, ended) {
    const what = `${frame.kind}:${frame.id}`;
    if (this.again.has(what)) {
      throw new TransferError(`${this.partner}'s aamio did not take ${frame.kind} in a new session either. Restart both sides and try again.`);
    }
    this.again.add(what);
    const why = ended === "not_stored"
      ? `${this.partner}'s aamio did not take ${frame.kind}, because the session it went in had ended there.`
      : `${this.partner}'s aamio does not know the session ${frame.kind} went in, and may or may not have it.`;
    warn(why + " Sending it again in a new session.");
    await this.send(frame);
  }

  /**
   * What has happened meanwhile to what this transfer sent, and to what the partner sent: a frame the partner's aamio did
   * not store goes again, one whose tries are used ends the transfer, and a message of the partner's that the core here
   * turned away is said, once.
   */
  async watch() {
    for (const [mark, frame] of [...this.sent]) {
      const now = this.service.outcome(mark);
      if (now.status === "confirmed") {
        this.sent.delete(mark);
      } else if (now.status === "unknown") {
        this.sent.delete(mark);
        if (ENDED.includes(now.ended)) {
          await this.sendAgain(frame, now.ended);
        } else {
          throw new TransferError(`No receipt for ${frame.kind} came from ${this.partner}, and all the tries are used. `
            + "The partner may or may not have it. Check aamio transport list before you try again.");
        }
      }
    }
    for (const refusal of this.service.refused(this.pk)) {
      const what = `${refusal.session}:${refusal.code}`;
      if (this.turned.has(what) || !Object.hasOwn(TURNED_AWAY, refusal.code)) continue;
      this.turned.add(what);
      const told = refusal.answered ? `${this.partner}'s aamio is told.` : `${this.partner}'s aamio is not told over the transport.`;
      warn(`A message from ${this.partner} was turned away here: ${TURNED_AWAY[refusal.code]}. ${told}`);
    }
  }

  async wait(kinds, seconds, agreement = null) {
    const end = monotonic() + seconds;
    while (monotonic() < end) {
      await this.watch();
      for (const entry of this.service.entries(this.bodyJson)) {
        const frame = frameOf(entry, this.key, kinds, agreement);
        if (frame === null) continue;
        if (frame.kind === "offer" && this.stale.has(entry.mark)) {
          if (!this.said.has(entry.mark)) {
            this.said.add(entry.mark);
            passedOver(frame);
          }
          continue;
        }
        this.service.taken([entry.mark]);
        // The partner's next frame shows that what went before it arrived: no receipt is waited for any more.
        this.sent.clear();
        return frame;
      }
      await sleep(Math.min(0.5, Math.max(0, end - monotonic())));
    }
    throw new TransferError("Timed out waiting for " + kinds.join("/") + ". Check both terminals.");
  }

  /**
   * Seconds the frames of the transfer of a file of size bytes take on the medium at the rate the transport gave: the
   * data, and the three small messages at the least they are. The waits, the core's own answers and frames sent again
   * come on top.
   */
  async least(size) {
    return (await this.limits(carriedSize(size))).least + 3 * (await this.limits(SMALL_LEAST)).least;
  }

  /**
   * Stops before the offer when the medium cannot carry the file in one message, goes readable, or its frames alone would
   * take longer than the owner allows; else says how long they take.
   */
  async beforeOffer(offer) {
    const need = carriedSize(offer.size);
    const said = await this.limits(need);
    const route = `${said.via} (profile ${said.profile})`;
    if (!said.sealed) {
      throw new Refused(`The route to ${this.partner} over ${route} is readable, and files are only sent sealed. Bind the partner with a sealed profile.`);
    }
    if (need > said.max_content) {
      const most = Math.max(0, 3 * Math.floor((said.max_content - carriedSize(0)) / 4));
      throw new Refused(`The file is too large for ${route}: ${offer.size} bytes, and at most ${most} bytes fit in one message there with frames of ${said.frame} bytes. Nothing was sent.`);
    }
    // The time the frames take is the least a transfer takes, and what the owner's limit is held against.
    const seconds = await this.least(offer.size);
    if (seconds > this.maxSeconds) {
      throw new Refused(`The frames take ${spoken(seconds)} over ${route}, and the limit is ${this.maxSeconds} s. Raise it with --max-seconds, or send a smaller file. Nothing was sent.`);
    }
    say(`Over ${said.via}: the frames take ${spoken(seconds)} on the medium. Waiting and frames sent again come on top.`);
  }

  /** The wait for the file and its receipt: as long as asked, and at least three times what a send of it waits. */
  async phaseSeconds(timeout, size) {
    return Math.max(timeout, Math.ceil(3 * (await this.limits(carriedSize(size))).seconds));
  }

  /** The wait for the receipt of this side's last message: as long as asked, and at least three times a small message's. */
  async answerSeconds(timeout) {
    return Math.max(timeout, Math.ceil(3 * (await this.limits(SMALL_CONTENT)).seconds));
  }

  async describe(offer) {
    return `Via: ${(await this.service.limits(this.pk)).via}, ${spoken(await this.least(offer.size))} on the medium`;
  }

  /** null: there is no reply address on a transport, where the binding is the route both ways. */
  replyAddress() {
    return null;
  }

  /**
   * Before the program leaves. The frames of kinds this transfer sent are waited for until each has its receipt, for
   * seconds at the most: the core sends them again only while this process runs. Then what the core has queued is let go
   * out, as the receipt it owes for the partner's last message. Gives the kinds that have no receipt yet.
   */
  async settle(kinds, seconds) {
    const end = monotonic() + seconds;
    let left;
    while (true) {
      await this.watch();
      left = [...this.sent.values()].map((frame) => frame.kind).filter((kind) => kinds.includes(kind));
      if (!left.length || monotonic() >= end) break;
      await sleep(Math.min(0.5, Math.max(0, end - monotonic())));
    }
    await this.service.drain(Math.max(1, Math.min(seconds, (await this.limits(SMALL_CONTENT)).seconds)));
    return left;
  }
}

/**
 * The last wait, after a transfer is decided: the kinds of this side's last word that have no receipt yet, as settle gives
 * them. What stops the wait is said and changes nothing that was decided before it.
 */
async function unconfirmed(link, kinds, timeout) {
  try {
    return await link.settle(kinds, await link.answerSeconds(timeout));
  } catch (error) {
    if (!stopped(error)) throw error;
    warn(error.message);
    return [];
  }
}

function storageNotice(options) {
  const base = storage.storageBase(options);
  const [where, service] = options.provider === "folder" ? [`Shared folder: ${base}`, "The sync service"]
    : [`External storage: ${options.provider} (${new URL(base).host})`, "The service"];
  return `${where}. ${service} can see your IP address, the time and the size of the encrypted file.`;
}

function approvedStorage(link, options, timeout) {
  return { ...options, seconds: secondsFor(timeout), partnerKey: link.key, approval: storage.approval(link.key, options) };
}

async function largeOffer(link, file, options) {
  if (link instanceof CarriedLink || options.provider === "off") {
    throw new Refused("The file is larger than 16 KiB, and external storage is off or the partner uses a local transport.");
  }
  let notice;
  let offer;
  try {
    notice = storageNotice(options);
    offer = await storage.offer(basename(file), readBytes(file, storage.LIMIT), options);
  } catch (error) {
    if (!stopped(error)) throw error;
    throw new Refused(error.message);
  }
  const question = `Allow upload of ${offer.name} via ${options.provider} after ${link.partner} (${link.key}) accepts? [y/N] `;
  if (!options.allowStorage && (!process.stdin.isTTY || !accepts(await askLine(notice + "\n" + question)))) {
    throw new Refused("External storage is not approved for this partner. Nothing was sent.");
  }
  if (options.allowStorage) say(notice);
  return offer;
}

export async function sendFile(link, addon, path, timeout, log = NO_LOG, options = optionsFor({}, link.key)) {
  if (options.ready && !(link instanceof Link)) throw new Refused("--ready requires an HTTP(S) file channel.");
  const file = realpathSync.native(String(path));
  const large = statSync(file).size > LIMIT;
  const offer = large ? await largeOffer(link, file, options) : addon.call("offer", file);
  await link.beforeOffer(offer);
  try {
    const deadline = options.ready ? await link.requestReady(offer, timeout) : Infinity;
    await link.send(offer, deadline);
  } catch (error) {
    if (error?.lookup) throw new TransferError(`No confirmed route to ${link.partner} was found. The offer was not sent. ${error.message}`);
    throw error;
  }
  log.event("offer_sent", offer);
  say(`Offer sent to ${link.partner}: ${offer.name} (${offer.size} bytes), transfer ${offer.id}.`);
  let decision;
  try {
    // saved at once: the partner has the file from an offer before this one, whose receipt was lost on the way.
    decision = await link.wait(large ? ["accept", "decline", "saved"] : ["accept", "decline"], timeout, offer);
  } catch (error) {
    if (!large || !(error instanceof TimedOut)) throw error;
    // An aamio-files from before format 3 passes the offer over without a word on either side.
    throw new TransferError(`${error.message} If ${link.partner} has an older aamio-files, it does not take files over 16 KiB.`);
  }
  if (decision.kind === "decline") {
    log.event("declined_by_peer");
    say("The receiver declined. No file content was sent.");
    // The receipt the core owes for the answer goes out before the transport stops.
    await unconfirmed(link, [], timeout);
    return false;
  }
  if (decision.kind === "saved") {
    await unconfirmed(link, [], timeout);
    say(`${link.partner} already has the file, so it was not uploaded again.`);
    return confirmed(link, offer, log);
  }
  log.event("accepted");
  let packet;
  try {
    packet = large ? await storage.pack(readBytes(file, storage.LIMIT), offer, approvedStorage(link, options, timeout))
      : addon.call("pack", file, compact(offer));
  } catch (error) {
    if (!stopped(error)) throw error;
    await link.send(response("cancel", offer));
    if ((await unconfirmed(link, ["cancel"], timeout)).length) warn(`${link.partner} has not acknowledged the cancellation, and may still be waiting for the file content.`);
    throw error;
  }
  // The upload took its time, and the partner answers at the address this message names.
  if (large) await link.keepInbox();
  await link.send(packet);
  log.event("data_sent");
  let result;
  try {
    result = await link.wait(["saved", "failed"], await link.phaseSeconds(timeout, offer.size), offer);
  } catch (error) {
    if (!stopped(error)) throw error;
    throw new TransferError(`The file content was sent. Saving is not confirmed. ${error.message}` + (large
      ? ` Send the same file again while ${link.partner} is receiving. If ${link.partner} already has it, the confirmation comes without a new upload.` : ""));
  }
  // The partner's last word has come. The receipt the core owes for it goes out before the transport stops.
  await unconfirmed(link, [], timeout);
  if (result.kind === "failed") {
    log.event("failed_by_peer");
    if (large) await discard(packet, approvedStorage(link, options, timeout), log);
    throw new TransferError("The receiver could not save and check the file.");
  }
  confirmed(link, offer, log);
  if (large) await discard(packet, approvedStorage(link, options, timeout), log);
  return true;
}

/**
 * The partner has answered, and fetches the encrypted file no more: it is deleted where it was uploaded. Without an answer
 * it is left until it expires, since the partner may still be fetching it. How this goes changes nothing that was decided
 * before it. One that is not confirmed may have been done all the same, with only the word of it lost.
 */
async function discard(packet, options, log) {
  try {
    if (!await storage.remove(packet, options)) return;
  } catch (error) {
    if (!stopped(error)) throw error;
    log.event("deletion_unconfirmed", null, { detail: error.message });
    warn(`Deletion of the encrypted file was not confirmed. ${error.message} The copy may remain until it expires.`);
    return;
  }
  log.event("object_deleted");
  say("The encrypted file is deleted from the storage service.");
}

function confirmed(link, offer, log) {
  log.event("saved_receipt");
  say(`Received by ${link.partner}: ${offer.name}  SHA-256 ${offer.sha256}`);
  return true;
}

// Windows PowerShell 5.1 puts a byte order mark before what it pipes when its window is UTF-8, and one more when
// $OutputEncoding is UTF-8. Nobody typed it.
function accepts(line) {
  return typeof line === "string" && /^\ufeff*[ \t\r\n]*(?:y|yes|ja)[ \t\r\n]*$/i.test(line);
}

/** A line the owner types, or null at the end of input. */
export function askLine(prompt) {
  return new Promise((done) => {
    // A pipe that whoever answered keeps open does not hold the program back once it has its answer.
    process.stdin.ref?.();
    const lines = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
    let answered = false;
    process.stdout.write(prompt);
    lines.once("line", (line) => {
      answered = true;
      lines.close();
      process.stdin.unref?.();
      // readline also emits the unfinished last line at EOF. Require Enter for consent.
      done(process.stdin.readableEnded ? null : line);
    });
    lines.once("close", () => {
      if (!answered) done(null);
    });
  });
}

export async function receiveFile(link, addon, directory, timeout, { confirm = askLine, rules = [], log = NO_LOG, options = optionsFor({}, link.key) } = {}) {
  if (options.ready && !(link instanceof Link)) throw new Refused("--ready requires an HTTP(S) file channel.");
  const folder = realpathSync.native(String(directory));
  if (!statSync(folder).isDirectory()) throw new TransferError("Choose an existing receiving folder.");
  const deadline = options.ready ? monotonic() + timeout : Infinity;
  await link.startFresh(deadline);
  say(`Waiting for a file offer from ${link.partner} ...`);
  const frame = options.ready ? await link.waitForReadyOffer(deadline) : await link.wait(["offer"], timeout);
  const large = frame.v === storage.FORMAT;
  const offer = large ? storage.inspect(frame) : addon.call("inspect", compact(frame));
  log.event("offer_received", offer);
  const via = large ? "External storage: " + offer.provider : await link.describe(offer);
  // The address the offer asked for answers at is the one a send --reply-to back to this partner takes.
  const reply = link.replyAddress();
  say(`Sender: ${link.partner} (${link.key})\n` + (typeof reply === "string" ? `Reply address: ${reply}\n` : "")
    + `Transfer: ${offer.id}\nFile: ${offer.name} (${offer.size} bytes)\n` + (typeof via === "string" ? via + "\n" : "")
    + `SHA-256: ${offer.sha256}\nDestination: ${join(folder, offer.name)}`);
  let approved;
  let why;
  const other = large && options.provider !== "off" && options.provider !== offer.provider;
  let denied = large && (link instanceof CarriedLink || options.provider !== offer.provider
    || (rules.length ? !options.allowStorage : !process.stdin.isTTY));
  // The same file offered again, as after a receipt that was lost: it is here, and nothing is fetched.
  let stored = null;
  // Another file has the name, and it is never overwritten: no content is asked for, on any medium.
  let taken = false;
  if (large && !denied) {
    try {
      if (options.provider === "folder") {
        const target = relative(storage.storageBase(options), folder);
        if (!isAbsolute(target) && target !== ".." && !target.startsWith(".." + sep)) {
          throw new Refused("Choose a private receiving folder outside the shared folder.");
        }
      }
      stored = already(offer, folder);
      taken = !stored && occupied(offer, folder);
      const notice = storageNotice(options);
      if (!stored && !taken) say(notice);
    } catch (error) {
      if (!stopped(error)) throw error;
      warn(error.message);
      denied = true;
    }
  }
  if (!large) taken = occupied(offer, folder);
  if (denied) {
    approved = false;
    why = other ? `${link.partner} offers the file through ${offer.provider}, and ${options.provider} is chosen here. Choose the same one at both ends with --big-files-storage`
      : "external storage is not approved for this partner, service or route";
    say("Declined: " + why);
  } else if (rules.length) {
    // The owner's own rules answer in place of the question; an offer none of them fits is declined.
    [approved, why] = acceptRules.decide(rules, offer);
    if (!approved || !taken) say((approved ? "Accepted: " : "Declined: ") + why);
  } else if (!taken) {
    why = "the question on the terminal";
    const question = stored ? `The same file is already here. Send a receipt to ${link.partner}?`
      : large ? `Download via ${options.provider} and save this file?` : "Accept and save this file?";
    approved = accepts(await confirm(question + " [y/N] "));
  }
  if (taken && !denied && (approved || !rules.length)) {
    approved = false;
    why = "the name is in use in the receiving folder";
    say(`Declined: the receiving folder has another file named ${offer.name}, and it is not overwritten. `
      + `Move it or choose another folder, and ask ${link.partner} to send again.`);
  }
  log.event(approved ? "approved" : "declined", null, { rule: why });
  if (!approved) {
    await link.send(response("decline", offer));
    say("Declined.");
    if ((await unconfirmed(link, ["decline"], timeout)).length) {
      warn(`${link.partner} has not acknowledged the decline. It is in the outbox and is sent again the next time aamio runs in this home, `
        + `and arrives only while the command at ${link.partner} is still waiting.`);
    }
    return false;
  }
  if (stored) {
    log.event("saved_local", null, { path: stored.path, already: true });
    say("The file was already here, and is checked: " + stored.path);
  } else {
    stored = await fetchFile(link, addon, offer, folder, timeout, log, large ? options : null);
    log.event("saved_local", null, { path: stored.path });
    say("Saved and checked: " + stored.path);
  }
  // The sender waits for this word, and the core sends it again only while this program runs: it stays until the receipt
  // for it has come. Over HTTPS the service has the message when send returns.
  let left;
  let waited;
  try {
    await link.send(stored.receipt);
    log.event("receipt_sent");
    waited = await link.answerSeconds(timeout);
    left = await link.settle(["saved"], waited);
  } catch (error) {
    if (!stopped(error) || link.confirms !== true) throw error;
    log.event("receipt_unconfirmed");
    throw new Unconfirmed(`The file is saved and checked here, but it is not confirmed that ${link.partner} has been told. ${error.message}`);
  }
  if (left.length) {
    log.event("receipt_unconfirmed");
    throw new Unconfirmed(`The file is saved and checked here, but ${link.partner} has not acknowledged the message about it after ${waited} s. `
      + "The message is in the outbox and is sent again the next time aamio runs in this home, for example with "
      + `aamio read --wait 25. It arrives only while the command at ${link.partner} is still waiting. If that has ended, `
      + `aamio at ${link.partner} does not take the message, and ${link.partner} must be told in another way that the file is saved.`);
  }
  if (link.confirms === true) say(`${link.partner} has acknowledged that the file is saved.`);
  return true;
}

/** The accepted file asked for, taken and saved in folder: its path and the receipt to send. options only for a large one. */
async function fetchFile(link, addon, offer, folder, timeout, log, options) {
  const large = options !== null;
  // The reference comes to the address this answer names, after an upload that may take its time.
  if (large) await link.keepInbox();
  await link.send(response("accept", offer));
  const packet = await link.wait(["data", "cancel"], await link.phaseSeconds(timeout, offer.size), offer);
  if (packet.kind === "cancel") {
    log.event("cancelled_by_peer");
    await unconfirmed(link, [], timeout);
    throw new TransferError("The sender cancelled before the file content was sent.");
  }
  try {
    if (large) return storeBytes(offer, await storage.unpack(offer, packet, approvedStorage(link, options, timeout)), folder);
    const scratch = mkdtempSync(join(tmpdir(), "aamio-files-"));
    try {
      const local = join(scratch, "packet.json");
      writeFileSync(local, compact(packet), "utf8");
      return addon.call("save", compact(offer), local, folder);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  } catch (error) {
    if (!stopped(error)) throw error;
    await link.send(response("failed", offer));
    if ((await unconfirmed(link, ["failed"], timeout)).length) warn(`${link.partner} has not acknowledged the message that saving failed, and may still be waiting.`);
    throw error;
  }
}

/** A channel only the partner may write to, its address handed over sealed and signed when handoverTo names where. */
export async function openChannel(runtime, partner, ttl, handoverTo = null) {
  const peer = runtime.partnerByKey(partner) ?? runtime.partnerByName(partner);
  if (!peer) throw new TransferError("Unknown partner. Register the confirmed public key with aamio partner add.");
  const opened = await runtime.channelOpenWith(peer.key, { ttl, label: `files-${Math.floor(Date.now() / 1000)}`, replyTo: handoverTo });
  const channel = runtime.channel(opened.label);
  const until = new Date(channel.expire_at * 1000).toISOString().slice(0, 19).replace("T", " ") + " UTC";
  say(`Channel opened for ${peer.name}: ${channel.label}, address ${channel.w}, expires ${until}.`);
  if (handoverTo) {
    say(`The address was sent sealed and signed to ${handoverTo}.`);
  } else {
    say("The address was not sent to anyone. aamio uses an address only when it comes in a signed message, "
      + "so give it with --handover-to, or in another way the partner can use.");
  }
  return channel;
}

const USAGE = "usage: aamio-files [-h] [--home HOME] [--channel CHANNEL] [--timeout TIMEOUT] [--log FILE] [--ready] {send,receive} ...";
const USAGE_SEND = "usage: aamio-files send [-h] [--ready] [--big-files-storage PROVIDER] [--allow-storage] [--reply-to REPLY_TO] [--max-seconds MAX_SECONDS] partner file";
const USAGE_RECEIVE = "usage: aamio-files receive [-h] [--ready] [--big-files-storage PROVIDER] [--allow-storage] [--accept-if RULE] [--open-channel] [--ttl TTL] [--handover-to ADDRESS] partner directory";
const STORAGE_HELP = `  --ready               exchange sealed readiness signals before the offer (HTTP(S), both sides, no automatic approval)
  --big-files-storage PROVIDER
                        storage for files over 16 KiB, up to 16 MiB: aisense (default), custom, webdav, folder or off
  --allow-storage       approve the chosen storage for this partner once. The service can see your IP address.
                        Receiving also needs an --accept-if rule that fits, or a yes on the terminal.

At [y/N], type y, yes or ja and press Enter to accept. Case does not matter. Enter alone, any other answer
and end of input decline. External storage cannot be approved with piped input.`;
const HELP = `${USAGE}

Send one file to a confirmed AAMIO partner, or receive one: up to 16 KiB directly, and up to 16 MiB over the
inbox through encrypted external storage both partners approve.

positional arguments:
  {send,receive}
    send                offer a file to a partner
    receive             wait for an offer and confirm on the terminal

options:
  -h, --help            show this help message and exit
  --home HOME
  --channel CHANNEL     a receiving channel of its own, for example the one from a poke
  --timeout TIMEOUT     seconds for each wait (default 180)
  --log FILE            write one JSON line for each event of the transfer to this file; without it no log is written
${STORAGE_HELP}
`;
const HELP_SEND = `${USAGE_SEND}

positional arguments:
  partner
  file

options:
  -h, --help            show this help message and exit
  --reply-to REPLY_TO   the partner's known write address: from a confirmed answer to a poke, or the one receive shows as Reply address when the partner has sent an offer
  --max-seconds MAX_SECONDS
                        over a local transport: stop before the offer when the frames alone would take longer on the medium (default 600)
${STORAGE_HELP}
`;
const HELP_RECEIVE = `${USAGE_RECEIVE}

positional arguments:
  partner
  directory

options:
  -h, --help            show this help message and exit
  --accept-if RULE      accept without a question when the offer fits, for example name=report-*.txt,max-bytes=4096 or sha256=...; may be given more than once, and an offer no rule fits is declined
  --open-channel        open a new channel only the partner may write to, and wait for the offer there
  --ttl TTL             the lifetime of the channel from --open-channel, 30 to 3600 seconds (default 1800)
  --handover-to ADDRESS
                        with --open-channel: send the channel's address sealed and signed to this write address
${STORAGE_HELP}
`;

/** A wrong command line: said as argparse says it, with exit code 2. */
export class Usage extends Error {
  constructor(message, usage = USAGE, prog = "aamio-files") {
    super(message);
    this.usage = usage;
    this.prog = prog;
  }
}

/** A help text asked for: printed, and exit code 0. */
class Help extends Error {
  constructor(text) {
    super("help");
    this.text = text;
  }
}

function integer(value, name, usage, prog) {
  if (value === undefined) throw new Usage(`argument ${name}: expected one argument`, usage, prog);
  if (!/^[-+]?\d+$/.test(value.trim())) throw new Usage(`argument ${name}: invalid int value: '${value}'`, usage, prog);
  return Number(value.trim());
}

/** The command line as aamio-python's argparse reads it. */
export function parse(argv) {
  const args = { home: null, channel: "inbox", timeout: 180, log: null, mode: null, partner: null, file: null, directory: null,
    replyTo: null, maxSeconds: MAX_SECONDS, acceptIf: [], openChannel: false, ttl: null, handoverTo: null,
    bigFilesStorage: null, allowStorage: false, ready: false };
  const words = [...argv];
  const value = (name, usage, prog) => {
    const next = words.shift();
    if (next === undefined || (next.startsWith("-") && next !== "-")) throw new Usage(`argument ${name}: expected one argument`, usage, prog);
    return next;
  };
  while (words.length) {
    const word = words[0];
    if (word === "-h" || word === "--help") throw new Help(HELP);
    if (!word.startsWith("-") || word === "-") break;
    words.shift();
    const [name, inline] = word.includes("=") ? [word.slice(0, word.indexOf("=")), word.slice(word.indexOf("=") + 1)] : [word, undefined];
    const take = () => (inline !== undefined ? inline : value(name, USAGE, "aamio-files"));
    if (name === "--home") args.home = take();
    else if (name === "--channel") args.channel = take();
    else if (name === "--timeout") args.timeout = integer(take(), "--timeout", USAGE, "aamio-files");
    else if (name === "--log") args.log = take();
    else if (name === "--big-files-storage") args.bigFilesStorage = take();
    else if (name === "--allow-storage" && inline === undefined) args.allowStorage = true;
    else if (name === "--ready" && inline === undefined) args.ready = true;
    else throw new Usage(`unrecognized arguments: ${word}`);
  }
  const mode = words.shift();
  if (mode === undefined) throw new Usage("the following arguments are required: mode");
  if (mode !== "send" && mode !== "receive") throw new Usage(`argument mode: invalid choice: '${mode}' (choose from send, receive)`);
  args.mode = mode;
  const usage = mode === "send" ? USAGE_SEND : USAGE_RECEIVE;
  const prog = `aamio-files ${mode}`;
  const positional = [];
  while (words.length) {
    const word = words.shift();
    if (word === "-h" || word === "--help") throw new Help(mode === "send" ? HELP_SEND : HELP_RECEIVE);
    if (!word.startsWith("-") || word === "-") {
      positional.push(word);
      continue;
    }
    const [name, inline] = word.includes("=") ? [word.slice(0, word.indexOf("=")), word.slice(word.indexOf("=") + 1)] : [word, undefined];
    const take = () => (inline !== undefined ? inline : value(name, usage, prog));
    if (name === "--big-files-storage") args.bigFilesStorage = take();
    else if (name === "--allow-storage" && inline === undefined) args.allowStorage = true;
    else if (name === "--ready" && inline === undefined) args.ready = true;
    else if (mode === "send" && name === "--reply-to") args.replyTo = take();
    else if (mode === "send" && name === "--max-seconds") args.maxSeconds = integer(take(), "--max-seconds", usage, prog);
    else if (mode === "receive" && name === "--accept-if") args.acceptIf.push(take());
    else if (mode === "receive" && name === "--open-channel" && inline === undefined) args.openChannel = true;
    else if (mode === "receive" && name === "--ttl") args.ttl = integer(take(), "--ttl", usage, prog);
    else if (mode === "receive" && name === "--handover-to") args.handoverTo = take();
    else throw new Usage(`unrecognized arguments: ${word}`);
  }
  const names = mode === "send" ? ["partner", "file"] : ["partner", "directory"];
  if (positional.length < 2) throw new Usage(`the following arguments are required: ${names.slice(positional.length).join(", ")}`, usage, prog);
  if (positional.length > 2) throw new Usage(`unrecognized arguments: ${positional.slice(2).join(" ")}`);
  args.partner = positional[0];
  args[names[1]] = positional[1];
  return args;
}

/** The checks aamio-python makes after argparse, with its words. A Usage when one fails. */
function check(args) {
  if (args.timeout < 1 || args.timeout > 3600) throw new Usage("--timeout must be from 1 to 3600 seconds");
  const provider = args.bigFilesStorage ?? process.env.AAMIO_BIG_FILES_STORAGE ?? "aisense";
  if (provider !== "off" && !storage.PROVIDERS.includes(provider)) throw new Usage("Choose aisense, custom, webdav, folder or off with --big-files-storage.");
  let rules = [];
  if (args.mode === "receive") {
    try {
      const allowLargeRule = provider !== "off" && (args.allowStorage || process.env.AAMIO_STORAGE_PARTNER_KEY);
      rules = acceptRules.parseRules(args.acceptIf, allowLargeRule ? storage.LIMIT : LIMIT);
    } catch (error) {
      throw new Usage(error.message);
    }
    if (args.openChannel && args.channel !== "inbox") throw new Usage("--open-channel opens a channel itself, so it cannot be used with --channel");
    if (!args.openChannel && (args.ttl !== null || args.handoverTo !== null)) throw new Usage("--ttl and --handover-to are used only with --open-channel");
    if (args.ttl !== null && !(args.ttl >= 30 && args.ttl <= 3600)) throw new Usage("--ttl must be from 30 to 3600 seconds");
    if (args.handoverTo !== null && !ADDRESS.test(args.handoverTo)) throw new Usage("--handover-to is a write address: 20 characters from a-z and 2-7");
  }
  if (args.mode === "send" && args.maxSeconds < 1) throw new Usage("--max-seconds is a whole number of seconds, at least 1");
  return rules;
}

/** The home as aamio-python takes it: --home, else AAMIO_HOME, else ~/.aamio, with ~ expanded, as an absolute path. */
function homeOf(given) {
  const home = given ?? (process.env.AAMIO_HOME || join(homedir(), ".aamio"));
  return resolve(home === "~" || home.startsWith("~/") || home.startsWith("~\\") ? join(homedir(), home.slice(1)) : home);
}

let running = null;

export async function run(argv) {
  const args = parse(argv);
  const rules = check(args);
  const home = homeOf(args.home);
  if (!existsSync(join(home, "key")) || !statSync(join(home, "key")).isFile()) throw new Usage("Choose an existing AAMIO home. Run aamio init before the first use.");
  const { runtime: runtimeModule, addons, client, bin } = await core();
  // Where the core runs it: enabled in the home.
  if (!(await addons.loaded(home)).some((manifest) => manifest.NAME === "files")) throw new Usage("Enable the add-on in this home first, with aamio addon enable files.");
  const runtime = await runtimeModule.NodeRuntime.open({ home });
  running = runtime;
  try {
    const addon = new Addon(home, bin);
    const peer = runtime.partnerByKey(args.partner) ?? runtime.partnerByName(args.partner);
    if (!peer) throw new TransferError("Unknown partner. Register the confirmed public key with aamio partner add.");
    let link;
    let where;
    if (boundPartner(runtime, peer.key)) {
      if (args.ready) throw new Refused("--ready requires an HTTP(S) file channel. Nothing was sent.");
      // A partner bound to a transport is reached over it, as aamio send reaches it, and never over HTTPS.
      if (args.channel !== "inbox" || args.openChannel || args.replyTo) {
        throw new Refused(`${peer.name} is bound to a local transport, and --channel, --open-channel and --reply-to are only for inboxes over HTTPS. Nothing was sent.`);
      }
      link = await CarriedLink.open(runtime, runtimeModule.bodyJson, peer, args.timeout, args.maxSeconds);
      where = "transport";
    } else {
      let channel;
      if (args.mode === "receive" && args.openChannel) {
        channel = await openChannel(runtime, args.partner, args.ttl === null ? 1800 : args.ttl, args.handoverTo);
      } else if (args.channel === "inbox") {
        channel = await runtime.ensureInbox();
        await runtime.publishPresence(true);
      } else {
        channel = runtime.channel(args.channel);
        if (channel === null || channel.gone || channel.muted || !(channel.expire_at > Date.now() / 1000)) throw new TransferError("The chosen channel is unknown, expired or inactive.");
      }
      link = new Link(runtime, client.AamioError, args.partner, channel, args.timeout, args.replyTo);
      where = channel.label;
    }
    const log = new TransferLog(args.log, args.mode, link.partner, link.key);
    const options = { ...optionsFor(args, link.key), ready: args.ready };
    log.event("start", null, { channel: where });
    let ok;
    try {
      ok = args.mode === "send"
        ? await sendFile(link, addon, args.file, args.timeout, log, options)
        : await receiveFile(link, addon, args.directory, args.timeout, { rules, log, options });
    } catch (error) {
      log.event("error", null, { error: error?.name ?? "Error", detail: String(error?.message ?? error).slice(0, 300) });
      throw error;
    }
    log.event("end", null, { ok: Boolean(ok) });
    return ok ? 0 : 2;
  } finally {
    running = null;
    await runtime.close();
  }
}

export async function main(argv = process.argv.slice(2)) {
  const interrupted = async () => {
    try {
      await running?.close();
    } finally {
      process.stderr.write("Interrupted.\n");
      process.exit(130);
    }
  };
  process.once("SIGINT", interrupted);
  try {
    return await run(argv);
  } catch (error) {
    if (error instanceof Help) {
      process.stdout.write(error.text);
      return 0;
    }
    if (error instanceof Usage) {
      process.stderr.write(`${error.usage}\n${error.prog}: error: ${error.message}\n`);
      return 2;
    }
    process.stderr.write(String(error?.message ?? error) + "\n");
    if (error instanceof ChannelGone) return 3;
    if (error instanceof Refused) return 2;
    if (error instanceof Unconfirmed) return 4;
    if (!stopped(error) && error?.stack) process.stderr.write(error.stack + "\n");
    return 1;
  } finally {
    process.removeListener("SIGINT", interrupted);
  }
}
