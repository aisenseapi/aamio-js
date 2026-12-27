// The host side of contract 3, for Node: one transport process, its lines, its room and its frames.
//
// The specification is part B of docs/aamio-tillegg-kontrakt-3-2026-11-15.md in
// the service repository. A transport is a dumb pipe: it moves frames and says
// what its medium can. Room is only what a ready gives, credit after the sends
// the transport had read, so lines that cross still leave one answer (B3.1).
// The first answer for a frame decides its status, also after its deadline
// (B3.2). A transport is hung when three frames in a row reach their deadline
// unanswered, or when frames wait 60 seconds for room no ready gave; what else
// it says does not count as progress. A transport that says down gets no frames
// until it says up and a new ready gives room, and one that has said down for
// 60 seconds is stopped to be started again. Lines go to the transport through
// the stream of its standard input, which never holds up the owner.
//
// A ready may say where others reach the transport now (B3: here). That is a
// hint for cards and bindings: the latest one is kept, a change is an event,
// and one that cannot be taken is said and left out, never a reason to stop a
// transport that moves frames. What a transport says of a frame it could not
// send is kept too, for the send that ends without an answer.
//
// Standard error goes to the log at most 64 KiB a minute (B3). What the log has
// no room for is dropped and counted, and the count is said when the minute is
// over or the process has ended.

import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { b64url, unb64url } from "./aamio.js";
import * as carry from "./carry.js";
import { CarryRefused } from "./carry.js";
import { ENVIRONMENT, textOf } from "./node-addon-process.js";

export { textOf };

export const LINE_LIMIT = 262144;
// Standard error that goes to the log in a minute, in bytes.
export const STDERR_PER_MINUTE = 65536;
export const DESCRIBE_SECONDS = 10;
export const STOP_SECONDS = 5;
export const HANG_TIMEOUTS = 3;
export const HANG_ROOM_SECONDS = 60;
// A frame that settled is kept this long past its deadline, for a late answer and for status, and then forgotten.
export const FORGET_SECONDS = 600;
export const FRAME_GROUPS = 32;
export const FRAME_BYTES = 262144;
export const FRAME_SECONDS = 120;
// A group is held on a slow medium while the sender has this many of its longest turns to send the message again.
export const HOLD_TURNS = 3;
// here on a ready (B3): where others reach this transport now, at most this many addresses.
export const HERE_MOST = 4;
// An address in here is printable ASCII without spaces, as a card can carry it: medium:rest.
const HERE_ADDRESS = /^[\x21-\x7e]{1,128}$/;
const NEVER_PASSED = new Set(["AAMIO_HOME", "AAMIO_ADDONS", "AAMIO_ADDON"]);
const realSeconds = () => performance.now() / 1000;

/**
 * The addresses in a ready's here, or null when they cannot be taken: a list of at most HERE_MOST addresses, each
 * medium:rest in printable ASCII without spaces, at most 128 characters, each once.
 */
export function hereOf(value, medium) {
  if (!Array.isArray(value) || value.length > HERE_MOST) return null;
  if (value.some((address) => typeof address !== "string" || !HERE_ADDRESS.test(address) || !address.startsWith(`${medium}:`) || address.length === `${medium}`.length + 1)) {
    return null;
  }
  if (new Set(value).size !== value.length) return null;
  return [...value];
}

const sameList = (one, other) => Array.isArray(one) && Array.isArray(other) && one.length === other.length && one.every((item, index) => item === other[index]);

/** The transport cannot be used as it is: it said something the contract does not allow, or stopped answering. */
export class TransportFailed extends Error {
  constructor(code, detail = "") {
    super(code + (detail ? ": " + detail : ""));
    this.name = "TransportFailed";
    this.code = code;
  }
}

/** B2: a live transport reported an outage lasting a full minute. An exit can have the same code. */
class ReportedDown extends TransportFailed {
  reportedDown = true;
}

/** Contract 2's short list of variables, AAMIO_ADDON=3 and what the manifest declares; never the home's whereabouts. */
export function environment(declared, base = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(base)) if (ENVIRONMENT.has(key.toUpperCase())) env[key] = value;
  for (const name of declared) if (!NEVER_PASSED.has(name.toUpperCase()) && name in base) env[name] = base[name];
  env.AAMIO_ADDON = "3";
  return env;
}

const isWhole = (value) => Number.isInteger(value);
const isNumber = (value) => typeof value === "number" && Number.isFinite(value);

/** B4: what describe says about the medium, inside its bounds, or TransportFailed. */
export function checkProperties(properties) {
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) throw new TransportFailed("transport_bad_describe", "properties is not an object");
  for (const key of ["max_frame_up", "max_frame_down"]) {
    if (!isWhole(properties[key]) || properties[key] < 10 || properties[key] > 65535) throw new TransportFailed("transport_bad_describe", `${key} is a whole number of 10 to 65535 bytes`);
  }
  for (const key of ["rate_up", "rate_down"]) {
    if (!isNumber(properties[key]) || properties[key] <= 0) throw new TransportFailed("transport_bad_describe", `${key} is a positive number of bytes a second`);
  }
  for (const [key, allowed] of [["direction", ["duplex", "half", "send_only", "receive_only"]], ["addressing", ["none", "device", "routed"]], ["metadata_visible_to", ["range", "local", "operator"]]]) {
    if (!allowed.includes(properties[key])) throw new TransportFailed("transport_bad_describe", `${key} is one of ${allowed.join(", ")}`);
  }
  for (const key of ["link_ack", "medium_encrypts"]) if (typeof properties[key] !== "boolean") throw new TransportFailed("transport_bad_describe", `${key} is true or false`);
  const airtime = properties.airtime;
  if (airtime !== null && airtime !== undefined && !(isNumber(airtime.percent) && airtime.percent > 0 && airtime.percent <= 100 && isWhole(airtime.window_s) && airtime.window_s > 0)) {
    throw new TransportFailed("transport_bad_describe", "airtime is null or {percent, window_s}");
  }
  return properties;
}

export class TransportProcess {
  // describeSeconds is the contract's 10 unless a test on a loaded machine needs longer for a process to start.
  constructor(name, version, command, cwd, env, { clock = realSeconds, log = () => {}, describeSeconds = DESCRIBE_SECONDS } = {}) {
    Object.assign(this, { name, version, command, cwd, env, clock, log, describeSeconds });
    this.child = null;
    this.lines = [];          // what has come and not been taken: ["line", text] | ["closed"] | ["too_long"]
    this.wake = null;
    this.early = [];          // what the transport said before start returned, for the first poll after it
    this.said = 0;            // lines taken from the transport in all
    this.lastWords = [];      // the last lines it wrote on standard error
    this.errorsFrom = null;   // when the minute of standard error under way began, on this clock
    this.errorsTaken = 0;     // the bytes of it that went to the log
    this.errorsDropped = 0;   // the bytes the log had no room for, not said yet
    this.buffer = "";
    this.properties = null;
    this.medium = null;
    this.written = 0;
    this.credit = 0;
    this.sendsRead = 0;
    this.frames = new Map();
    this.counter = 0;
    this.timeoutsInARow = 0;
    this.waitingForRoomSince = null;
    this.downSince = null;     // when the transport said down, while it has not said up again
    this.afterDown = false;    // down was said: no room until a ready that comes after up
    this.failed = null;
    this.here = null;          // where others reach it now, as its latest ready said, or null while it has said nothing
    this.readied = false;      // a ready has come since the start
    this.lastError = null;     // { at, code, message } of the latest error it gave for a frame, at on this clock
  }

  // ---------------------------------------------------------- the process

  /** hello, and the describe that answers it. With probe, the transport is asked to take nothing of its medium in use (B3). */
  async start(aamioVersion, runtime, stateDir, { probe = false } = {}) {
    this.child = spawn(this.command[0], this.command.slice(1), { cwd: this.cwd, env: this.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => {
      this.buffer += chunk;
      let at;
      while ((at = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, at);
        this.buffer = this.buffer.slice(at + 1);
        this.#arrive(Buffer.byteLength(line) > LINE_LIMIT ? ["too_long"] : ["line", line]);
      }
      if (Buffer.byteLength(this.buffer) > LINE_LIMIT) this.#arrive(["too_long"]);
    });
    // Standard error as bytes, line by line, each read as UTF-8, as contract 3 asks, or else in the system's own code
    // page: a transport in Python on Windows writes its errors in the ANSI code page (textOf).
    let errors = Buffer.alloc(0);
    this.child.stderr.on("data", (chunk) => {
      this.#errorMinute(this.clock());
      errors = Buffer.concat([errors, chunk]);
      let at;
      while ((at = errors.indexOf(0x0a)) !== -1) {
        this.#errorLine(errors.subarray(0, at + 1));
        errors = errors.subarray(at + 1);
      }
      // A line longer than a minute's room is dropped whole, counted as it comes. One byte more than that room is kept of
      // it, so its end finds no room either and never goes to the log as a line of its own.
      const over = errors.length - STDERR_PER_MINUTE - 1;
      if (over > 0) {
        this.errorsDropped += over;
        errors = errors.subarray(over);
      }
    });
    this.child.stderr.on("close", () => {
      // What it wrote last says why it ended, and needs no line end.
      if (errors.length > 0) this.#errorLine(errors);
      this.#sayDropped();
    });
    this.child.on("error", () => this.#arrive(["closed"]));
    this.child.on("exit", () => this.#arrive(["closed"]));
    this.child.stdin.on("error", () => {});
    this.#write({ t: "hello", aamio_addon: 3, aamio: { version: aamioVersion, runtime }, state_dir: stateDir, ...(probe ? { probe: true } : {}) });
    const until = realSeconds() + this.describeSeconds;
    while (this.properties === null) {
      if (realSeconds() >= until) this.#fail(new TransportFailed("transport_timeout", `no describe within ${this.describeSeconds} seconds of hello: ${this.#silence()}`));
      // What comes before describe or with it is kept for whoever polls next: a status, or a frame that came in as
      // the medium opened. It was dropped here, so a port said as down in the same breath as describe was never
      // heard of (a full run of 16 November 2026). Each round waits for a line as before, whatever is kept
      // already: kept and then not waited behind, this loop never let the describe that came after be read.
      const heard = await this.#heard(200);
      this.early.push(...heard);
    }
    return this.properties;
  }

  /**
   * What is known of a transport that did not describe itself: whether the hello was written to it, whether its
   * process runs, what it said, and its last lines on standard error. Said alone, no describe told nothing of where the
   * start had stopped, and one that stopped once could not be told from any other (16 November 2026).
   */
  #silence() {
    const written = this.child.stdin.writableLength === 0 ? "the hello was written to it" : "the hello was not written to it";
    const runs = this.child.exitCode === null && this.child.signalCode === null ? "its process runs" : "its process has ended";
    const said = this.said === 0 ? "it said nothing" : this.said === 1 ? "it said 1 line that was no describe" : `it said ${this.said} lines, none of them a describe`;
    return `${written}, ${runs}, and ${said}${this.lastWords.length ? `. On standard error: ${this.lastWords.join(" | ")}` : ""}`;
  }

  /**
   * A line of standard error, to the log while the log has room for it this minute. The last lines are kept whatever room
   * there was: they say why a transport ended.
   */
  #errorLine(line) {
    const words = textOf(line).trimEnd();
    this.lastWords = [...this.lastWords, words.slice(0, 200)].slice(-3);
    if (this.errorsTaken + line.length > STDERR_PER_MINUTE) {
      this.errorsDropped += line.length;
      return;
    }
    this.errorsTaken += line.length;
    this.log(`transport ${this.name}: ${words}`);
  }

  /** The next minute of standard error, when the one under way is over. */
  #errorMinute(now) {
    if (this.errorsFrom !== null && now - this.errorsFrom < 60) return;
    this.#sayDropped();
    this.errorsFrom = now;
    this.errorsTaken = 0;
  }

  /** What the log had no room for, said once: when its minute is over, or when the process has ended. */
  #sayDropped() {
    if (this.errorsDropped === 0) return;
    const dropped = this.errorsDropped;
    this.errorsDropped = 0;
    this.log(`transport ${this.name}: ${dropped} bytes of standard error dropped in the last minute`);
  }

  #arrive(item) {
    this.lines.push(item);
    if (this.wake) {
      const wake = this.wake;
      this.wake = null;
      wake();
    }
  }

  #write(message) {
    if (this.failed) throw this.failed;
    try {
      this.child.stdin.write(JSON.stringify(message) + "\n");
    } catch {
      this.#fail(new TransportFailed("transport_down", "the process does not take what is written to it"));
    }
  }

  #fail(failure) {
    if (!this.failed) {
      this.failed = failure;
      this.log(`transport ${this.name}: ${failure.message}`);
    }
    throw this.failed;
  }

  /** B2: stop, five seconds to go in real time, then killed. The stop line goes also after a failure. */
  async stop() {
    if (!this.child) return;
    const child = this.child;
    this.child = null;
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    try {
      child.stdin.write('{"t":"stop"}\n');
      child.stdin.end();
    } catch {
      // The process may be gone already.
    }
    let timer = null;
    const late = new Promise((resolve) => {
      timer = setTimeout(resolve, STOP_SECONDS * 1000, "late");
    });
    const how = await Promise.race([exited, late]);
    // Cleared once the process has ended: left to run, the timer kept a command that stopped a transport, as aamio
    // transport here, alive five seconds more (20 November 2026).
    clearTimeout(timer);
    if (how === "late") {
      // Killed, as B2 says: SIGKILL. The SIGTERM that kill() sends by default can be caught, or held up by a clean-up that
      // never ends, and the stop then waited for the exit with no end, and the close and the next owner with it (a review
      // of 21 November 2026). Windows ends the process whatever the signal.
      child.kill("SIGKILL");
      await exited;
    }
  }

  // ---------------------------------------------------------- room and frames

  room() {
    const free = this.credit - (this.written - this.sendsRead);
    // After a down, the room it had is not trusted: only a ready that comes after up gives room again.
    return this.afterDown ? Math.min(free, 0) : free;
  }

  /** Give the transport a frame if there is room: its id, or null when there is no room now. */
  send(frame, to = null, deadlineMs = 30000) {
    if (this.room() <= 0) {
      if (this.waitingForRoomSince === null) this.waitingForRoomSince = this.clock();
      return null;
    }
    this.counter += 1;
    const id = `f-${this.counter}`;
    // The frame and its deadline are known before the line goes, whatever the writing does.
    this.frames.set(id, { status: "waiting", deadline: this.clock() + deadlineMs / 1000, late: false, answered: false });
    this.written += 1;
    this.#write({ t: "send", id, to, frame: b64url(frame), deadline_ms: deadlineMs });
    return id;
  }

  /** What is known of a frame: waiting, sent, not_sent or unknown, and forgotten once it settled long ago. */
  status(id) {
    return this.frames.get(id)?.status ?? "forgotten";
  }

  /** How many frames wait for an answer from the transport. */
  waiting() {
    let count = 0;
    for (const entry of this.frames.values()) if (entry.status === "waiting") count += 1;
    return count;
  }

  /** B3.2: frames past their deadline become unknown and are cancelled; a transport without progress is hung. */
  checkTime() {
    const now = this.clock();
    // A frame that settled is kept for a while for a late answer and for status, and then forgotten, so a transport that
    // runs for days does not carry every frame it was ever given.
    for (const [id, entry] of [...this.frames]) if (entry.status !== "waiting" && now - entry.deadline > FORGET_SECONDS) this.frames.delete(id);
    for (const [id, entry] of this.frames) {
      if (entry.status === "waiting" && now > entry.deadline) {
        entry.status = "unknown";
        this.timeoutsInARow += 1;
        try {
          this.#write({ t: "cancel", id });
        } catch {
          // Failed already: the check below says so.
        }
      }
    }
    if (this.timeoutsInARow >= HANG_TIMEOUTS) this.#fail(new TransportFailed("transport_hung", `${this.timeoutsInARow} frames in a row reached their deadline without an answer`));
    const reported = this.downSince !== null && now - this.downSince >= HANG_ROOM_SECONDS;
    if (this.waitingForRoomSince !== null && now - this.waitingForRoomSince >= HANG_ROOM_SECONDS) {
      // Keep the room error code. Waiting because of a reported outage is distinct from an earlier silent stall.
      const Failure = reported && this.downSince <= this.waitingForRoomSince ? ReportedDown : TransportFailed;
      this.#fail(new Failure("transport_hung", "frames waited 60 seconds for room no ready gave"));
    }
    // Also with nothing to send: a transport that cannot hear is started again (B2).
    if (reported) this.#fail(new ReportedDown("transport_down", "the transport has said down for 60 seconds"));
    // Also when nothing more is written there: what was dropped of standard error is said when its minute is over.
    this.#errorMinute(now);
  }

  /** The owner has frames that wait for room, or has none: B3.2 counts the sixty seconds from the first moment. */
  waitingForRoom(waiting) {
    if (!waiting) this.waitingForRoomSince = null;
    else if (this.room() <= 0 && this.waitingForRoomSince === null) this.waitingForRoomSince = this.clock();
  }

  /**
   * What the transport said since last time, waiting up to timeoutMs for the first line: a list of events, each
   * ["received", from, frame], ["answer", id], ["status", state, reason] or ["here", addresses] when where it can be
   * reached changed. What it said before start returned comes first, and is not waited behind.
   */
  async poll(timeoutMs = 0) {
    const events = this.early;
    this.early = [];
    events.push(...(await this.#heard(events.length ? 0 : timeoutMs)));
    return events;
  }

  /** The lines that have come, taken in, after a wait of up to timeoutMs for the first: the events in them. */
  async #heard(timeoutMs) {
    if (this.lines.length === 0 && timeoutMs > 0) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.wake = null;
          resolve();
        }, timeoutMs);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    const events = [];
    while (this.lines.length) {
      for (const event of this.#take(this.lines.shift())) events.push(event);
    }
    return events;
  }

  /** A line put in by hand, for the tests. */
  inject(text) {
    this.lines.push(["line", text]);
  }

  #take(item) {
    if (item[0] === "closed") this.#fail(new TransportFailed("transport_down", "the process ended"));
    if (item[0] === "too_long") this.#fail(new TransportFailed("transport_protocol", `a line longer than ${LINE_LIMIT} bytes`));
    this.said += 1;
    let message;
    try {
      message = JSON.parse(item[1]);
    } catch {
      this.#fail(new TransportFailed("transport_protocol", "a line that is not JSON"));
    }
    if (!message || typeof message !== "object" || typeof message.t !== "string") this.#fail(new TransportFailed("transport_protocol", "a line without t"));
    switch (message.t) {
      case "describe":
        if (this.properties === null) {
          if (message.name !== this.name || message.version !== this.version || message.aamio_addon !== 3) {
            this.#fail(new TransportFailed("transport_bad_describe", "describe names another add-on, version or contract than its manifest"));
          }
          try {
            this.properties = checkProperties(message.properties);
          } catch (failure) {
            this.#fail(failure);
          }
          this.medium = typeof message.medium === "string" ? message.medium : null;
        }
        return [];
      case "ready": {
        const { credit, sends_read: sendsRead } = message;
        if (!isWhole(credit) || credit < 0 || !isWhole(sendsRead) || sendsRead < this.sendsRead || sendsRead > this.written) {
          this.#fail(new TransportFailed("transport_protocol", "ready with credit and sends_read that do not add up"));
        }
        const before = this.room();
        this.credit = credit;
        this.sendsRead = sendsRead;
        this.readied = true;
        if (this.downSince === null) this.afterDown = false;
        if (this.room() > Math.max(before, 0)) this.waitingForRoomSince = null;
        if (!Object.hasOwn(message, "here")) return [];
        // Where others reach it is a hint for cards and bindings, never a reason to stop a transport that moves frames:
        // one that cannot be taken is said and left out, and the one said before stands.
        const here = hereOf(message.here, this.medium);
        if (here === null) {
          this.log(`transport ${this.name}: here is not taken: it is a list of at most ${HERE_MOST} addresses, each ${this.medium}:... in printable ASCII `
            + "without spaces, at most 128 characters");
          return [];
        }
        if (sameList(here, this.here)) return [];
        this.here = here;
        return [["here", here]];
      }
      case "sent":
      case "error":
      case "link_ack": {
        if (message.t === "error" && message.id == null) {
          this.log(`transport ${this.name}: ${message.message ?? message.code}`);
          return [];
        }
        const answered = this.#answer(message);
        return answered ? [["answer", answered]] : [];
      }
      case "received": {
        const source = message.from ?? null;
        if (source !== null && (typeof source !== "string" || source.length > 128)) this.#fail(new TransportFailed("transport_protocol", "from is a string of at most 128 characters, or null"));
        if (typeof message.frame !== "string") this.#fail(new TransportFailed("transport_protocol", "a received frame that is not base64url"));
        return [["received", source, unb64url(message.frame)]];
      }
      case "status":
        if (message.state === "down") {
          // Room is gone until up and a new ready; the sixty seconds run also with nothing to send.
          this.afterDown = true;
          if (this.downSince === null) this.downSince = this.clock();
        } else if (message.state === "up") {
          this.downSince = null;
        }
        return [["status", message.state ?? null, message.reason ?? null]];
      default:
        this.#fail(new TransportFailed("transport_protocol", `an unknown line ${message.t}`));
    }
    return [];
  }

  #answer(message) {
    const entry = this.frames.get(message.id);
    if (!entry) {
      this.log(`transport ${this.name}: an answer for a frame it was never given`);
      return null;
    }
    if (message.t === "link_ack") {
      if (entry.status === "sent") entry.linkAck = true;
      return null;
    }
    if (!["waiting", "unknown"].includes(entry.status) || entry.answered) {
      this.log(`transport ${this.name}: a second answer for ${message.id} is not taken`);
      return null;
    }
    entry.answered = true;
    if (entry.status === "unknown") entry.late = true;
    else this.timeoutsInARow = 0;
    if (message.t === "sent") entry.status = "sent";
    else {
      entry.status = "not_sent";
      entry.reason = String(message.code ?? "error");
      // What the transport said, kept for a send that ends without an answer: its words name the medium's own trouble,
      // as a Bluetooth address no machine answers on, which the core cannot know (19 November 2026). At most 300
      // characters, counted as aamio-python counts them.
      const said = message.message;
      this.lastError = { at: this.clock(), code: entry.reason, message: typeof said === "string" ? Array.from(said).slice(0, 300).join("") : null };
    }
    return message.id;
  }
}

/**
 * Frames from the medium, sorted by tag into envelopes, within the limits of A10. A copy of a frame already held is not
 * held again, and room is made before a frame is held, so what is held never passes FRAME_BYTES, whatever comes before
 * anything is verified.
 *
 * A group is let go FRAME_SECONDS after its first frame, or on a slow medium after twice the time its frames take there,
 * or once the sender has had HOLD_TURNS of its longest turns to send the message again and the last try has had its time
 * on the medium, whichever is longest. frameSeconds is a full frame's time on the medium, as the transport's rate says,
 * and turn the longest a sender waits there before it sends a message of so many frames again, as the carrier works it
 * out; without it, a turn is nothing.
 *
 * Over sound a frame takes 16 seconds and more, so a message of more than six frames could never be put together within
 * 120 seconds, and went again and again for nothing. A message goes again whole, and what one try lacks is filled in from
 * the next, but over LoRa the next try at eight frames began 76 to 115 seconds after one and took 34 seconds on the air:
 * a group let go 120 seconds after its first frame never had more than about one try, and a file of 1 KiB never came
 * (the field test of 9 December 2026, finding 2).
 */
export class Reassembly {
  constructor(clock = realSeconds, frameSeconds = 0, turn = () => 0) {
    this.clock = clock;
    this.frameSeconds = frameSeconds;
    this.turn = turn;
    this.groups = new Map();   // tag -> { first, frames: Map(index -> frame), bytes, count }
    this.dropped = 0;          // groups and frames let go to stay within A10, counted
  }

  /** How long a group of count frames is kept after its first frame. */
  lifetime(count) {
    return Math.max(FRAME_SECONDS, 2 * count * this.frameSeconds, HOLD_TURNS * this.turn(count) + count * this.frameSeconds);
  }

  held() {
    let bytes = 0;
    for (const group of this.groups.values()) bytes += group.bytes;
    return bytes;
  }

  add(frame) {
    const now = this.clock();
    for (const [tag, group] of this.groups) if (now - group.first > this.lifetime(group.count)) this.groups.delete(tag);
    if (frame.length < carry.FRAME_HEADER + 1) throw new CarryRefused("frame_bad_length");
    const tag = Array.from(frame.slice(3, 7)).join(",");
    const index = frame[7];
    let group = this.groups.get(tag);
    if (group && group.frames.has(index)) {
      if (carry.equal(group.frames.get(index), frame)) return null;
      this.groups.delete(tag);
      throw new CarryRefused("frame_conflict");
    }
    if (frame.length > FRAME_BYTES) {
      this.dropped += 1;
      return null;
    }
    while (this.groups.size && (this.held() + frame.length > FRAME_BYTES || (!group && this.groups.size >= FRAME_GROUPS))) {
      let oldest = null;
      for (const [key, g] of this.groups) if (oldest === null || g.first < this.groups.get(oldest).first) oldest = key;
      this.groups.delete(oldest);
      this.dropped += 1;
      if (oldest === tag) group = undefined;
    }
    if (!group) {
      group = { first: now, frames: new Map(), bytes: 0, count: frame[8] };
      this.groups.set(tag, group);
    }
    group.frames.set(index, frame);
    group.bytes += frame.length;
    const frames = [...group.frames.values()];
    if (frames.length < frame[8]) {
      try {
        carry.reassemble(frames);
      } catch (error) {
        if (error instanceof CarryRefused && error.code !== "frame_incomplete") {
          this.groups.delete(tag);
          throw error;
        }
      }
      return null;
    }
    this.groups.delete(tag);
    return carry.reassemble(frames);
  }
}
