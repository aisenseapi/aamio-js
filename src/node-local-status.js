// Private, unsigned observations of this owner. The reader never opens a runtime.
import { randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { actionKey } from "./node-contact.js";
import { LOCAL_STATUS_FILE as FILE, PRESENCE_TTL, outboxOpen } from "./node-runtime.js";

const MAX_BYTES = 4096;
const TTL = 30;
const GROUPS = {
  pokes: ["live", "unanswered"],
  outbox: ["pending", "unknown"],
  transports: ["up", "down"],
  carry: ["awaiting_receipt", "unknown"],
  wake: ["active", "uncertain"],
};
const MEDIA = ["lan", "tcp", "serial", "bt", "ble", "sim-radio", "earshot", "qrcast", "other"];
const OUTCOMES = ["confirmed", "queued", "handed_over", "unknown"];
const SENDS = [...OUTCOMES, "bytes", "confirmed_ms"];
const FIELDS = ["version", "generation", "sequence", "observed_at", "steady_s", "valid_for_s",
  "owner", "listeners", "presence", ...Object.keys(GROUPS)];
const integer = (n) => Number.isSafeInteger(n) && n >= 0;
const sendCount = (n) => integer(n) || (typeof n === "bigint" && n >= 0n && n < 2n ** 63n);
const object = (row) => row !== null && typeof row === "object" && !Array.isArray(row);
const exact = (row, fields) => object(row) && Object.keys(row).length === fields.length && fields.every((f) => Object.hasOwn(row, f));

function valid(row) {
  if (!object(row) || ![1, 2].includes(row.version) || !exact(row, row.version === 2 ? [...FIELDS, "sends"] : FIELDS)) return false;
  if (typeof row.generation !== "string" || !/^[a-f0-9]{16}$/.test(row.generation) || row.valid_for_s !== TTL ||
      ![row.sequence, row.observed_at, row.steady_s].every(integer) || !["running", "stopped"].includes(row.owner)) return false;
  if (!exact(row.listeners, ["board", "lan"]) || !["off", "listening", "retrying"].includes(row.listeners.board) ||
      !["off", "requested"].includes(row.listeners.lan) || !["off", "published", "failed", "unknown"].includes(row.presence)) return false;
  for (const [group, fields] of Object.entries(GROUPS)) {
    const counts = row[group];
    if (counts === null || counts === "error") continue;
    if (!exact(counts, fields) || !Object.values(counts).every(integer)) return false;
  }
  if (row.version === 1) return true;
  if (!object(row.sends) || !Object.keys(row.sends).length) return false;
  return Object.entries(row.sends).every(([name, counts]) =>
    MEDIA.includes(name) && exact(counts, SENDS) && Object.values(counts).every(sendCount));
}

// Parse the small JSON subset the snapshot permits. JSON.parse alone loses duplicate
// members, integer token types and high bits of 63-bit send counters on Node 20.
function decode(bytes) {
  if (bytes.length > MAX_BYTES) throw new Error();
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  // A number is 0, or digits with no zero first. One that starts with a minus sign is no token, -0 as much as -1 (a
  // decision of 14 December 2026): -0 was read as the count 0, and no writer writes a count so.
  const token = /[\x20\t\r\n]*("(?:[^"\\]|\\.)*"|[{},:]|null|0|[1-9]\d*)/y;
  function next() {
    const part = token.exec(text);
    if (!part) throw new Error();
    return part[1];
  }
  function read(depth) {
    const part = next();
    if (part === "null") return null;
    if (part[0] === '"') return JSON.parse(part);
    if (/^\d/.test(part)) return part.length < 16 || Number.isSafeInteger(Number(part)) ? Number(part) : BigInt(part);
    if (part !== "{" || depth > 2) throw new Error();
    const row = Object.create(null);
    // All objects in the schema are nonempty.
    for (;;) {
      const key = next();
      if (key[0] !== '"' || next() !== ":") throw new Error();
      const name = JSON.parse(key);
      if (Object.hasOwn(row, name)) throw new Error();
      row[name] = read(depth + 1);
      const sep = next();
      if (sep === "}") return row;
      if (sep !== ",") throw new Error();
    }
  }
  const row = read(0);
  if (/[^\x20\t\r\n]/.test(text.slice(token.lastIndex)) || !valid(row)) throw new Error();
  return row;
}

// Never round a large counter in the CLI or emit a string where the wire type is a number.
export function encodeStatus(row) {
  if (typeof row === "bigint") return row.toString();
  if (!object(row)) return JSON.stringify(row);
  return "{" + Object.entries(row).map(([k, v]) => JSON.stringify(k) + ":" + encodeStatus(v)).join(",") + "}";
}

const REAL = Object.freeze({
  lstat,
  rename,
  unlink,
  pause: (ms) => delay(ms),
  windows: () => process.platform === "win32",
});
let use = REAL;

/**
 * For tests: what the reader asks of a name, the writer's rename, unlink and pause, and whether this is Windows, in
 * place of the real ones; null puts the real ones back.
 */
export function useStatusFiles(instead) {
  use = instead ? { ...REAL, ...instead } : REAL;
}

/**
 * The calendar clock and the steady clock, in whole seconds. The steady clock is the one the contract names (a decision
 * of 14 December 2026): on Windows QueryPerformanceCounter divided by its frequency, on Linux CLOCK_MONOTONIC, which is
 * what process.hrtime reads on each. On other systems nothing is promised: it is this runtime's own monotonic clock
 * there, and a reader in another runtime may answer clock_changed for an owner that runs.
 */
function clocks() {
  return { wall_s: Math.floor(Date.now() / 1000), steady_s: Number(process.hrtime.bigint() / 1000000000n) };
}

// What Node says when the name, or a directory on the way to it, is not there. A home that is itself a file is such a
// directory: ENOTDIR on Linux and macOS, where the path not found of Windows is ENOENT. It read unreadable on the
// first two and no_snapshot on the third (a review of 14 December 2026).
const MISSING = new Set(["ENOENT", "ENOTDIR"]);

/** A home Windows would ask another machine for: \\server\share and //server/share, also as \\?\UNC\server\share. */
function networkHome(home) {
  return use.windows() && typeof home === "string" &&
    (/^[\\/]{2}[^\\/.?]/.test(home) || /^[\\/]{2}\?[\\/]UNC[\\/]/i.test(home));
}

async function readBytes(path) {
  // Asked of the name itself, so a link at the name is never followed: an open follows one on Windows, which has no
  // flag against it. What is no regular file is not opened at all: a directory, a link, a device, or a pipe that an
  // open could wait on. A file a sync client keeps is a regular file here.
  if (!(await use.lstat(path)).isFile()) throw new Error();
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    if (!(await file.stat()).isFile()) throw new Error();
    const data = Buffer.alloc(MAX_BYTES + 1);
    let used = 0;
    while (used < data.length) {
      const { bytesRead } = await file.read(data, used, data.length - used, null);
      if (!bytesRead) break;
      used += bytesRead;
    }
    return data.subarray(0, used);
  } finally {
    await file.close();
  }
}

export async function readStatus(home, clock = clocks) {
  // Never the network, for a home that can be seen to be on it.
  if (networkHome(home)) return { state: "unknown", reason: "unreadable" };
  let bytes;
  for (let attempt = 0; ; attempt++) {
    try {
      // join() would erase a missing component or a link before ".." on POSIX.
      const path = process.platform === "win32" || !home ? join(home, FILE) : home + (home.endsWith("/") ? "" : "/") + FILE;
      bytes = await readBytes(path);
      break;
    } catch (e) {
      if (use.windows() && attempt < 9 && ["EPERM", "EACCES", "EBUSY"].includes(e?.code)) {
        await delay(20);
        continue;
      }
      return { state: "unknown", reason: MISSING.has(e?.code) ? "no_snapshot" : "unreadable" };
    }
  }
  try {
    const row = decode(bytes);
    const { observed_at, generation, sequence } = row;
    const header = { observed_at, generation, sequence };
    if (row.owner === "stopped") return { ...header, state: "stopped" };
    const { wall_s, steady_s } = clock();
    const wall = Math.floor(wall_s) - observed_at;
    const steady = Math.floor(steady_s) - row.steady_s;
    if (!integer(wall) || !integer(steady) || Math.abs(wall - steady) > 2) {
      return { ...header, state: "unknown", reason: "clock_changed" };
    }
    if (Math.max(wall, steady) >= TTL) return { ...header, state: "unknown", reason: "stale" };
    return { ...row, state: "current" };
  } catch {
    return { state: "unknown", reason: "unreadable" };
  }
}

const count = (measure) => {
  try { return measure(); }
  catch { return "error"; }
};

async function countPokes(rt, now) {
  try {
    // state() is a local read of the atomically replaced file. It never marks an invitation as seen.
    const records = (await rt.pokes.state()).pokes;
    const reserved = new Set();
    // An alias can change the action key. The signed invitation keeps its post id.
    const replies = new Set();
    function index(row) {
      if (row?.action_kind !== "contact_reply" || typeof row.post_id !== "string") return;
      replies.add(row.post_id);
    }
    for (const row of Object.values(rt.outbox)) {
      reserved.add(row?.action_key);
      index(row);
    }
    for (const [id, effect] of Object.entries(rt.effects)) {
      if (effect?.action_kind === "contact_reply") reserved.add(id);
      index(effect);
    }
    let live = 0, unanswered = 0;
    for (const [id, record] of Object.entries(records)) {
      if (rt.pokes.left(record, now) <= 0) continue;
      live++;
      if (!replies.has(id) && !reserved.has(actionKey(rt.keys.hash, rt.boardIdentity(), id))) unanswered++;
    }
    return { live, unanswered };
  } catch {
    return "error";
  }
}

export async function observe(rt, lan) {
  const now = Math.floor(rt.now());
  const pokes = await countPokes(rt, now);
  const listener = rt.pokesHeld;
  // A pending request or SSE ready event alone cannot establish that we have caught up.
  const board = listener?.running ? (listener.boardReady && !listener.retrying ? "listening" : "retrying") : "off";
  const age = now - Math.floor(rt.presenceOkAt);
  const presence = rt.presenceFailed ? "failed" : age >= 0 && age < PRESENCE_TTL ? "published" :
    rt.presenceAt ? "unknown" : "off";
  const outbox = count(() => {
    let pending = 0, unknown = 0;
    for (const entry of Object.values(rt.outbox)) {
      if (!object(entry)) continue;
      if (outboxOpen(entry)) unknown++;
      else if (!["working", "sending"].includes(entry.status)) continue;
      pending++;
    }
    return { pending, unknown };
  });
  const service = rt.transports;
  // Up as aamio-python counts it: described, readied, and not saying down. A start that failed is no zero.
  const transports = rt.transportsFailed ? "error" : service ? count(() => {
    let up = 0, down = 0;
    for (const entry of service.running.values()) {
      const process = entry.process;
      if (entry.carrier && (entry.down ?? null) === null && process && process.readied === true && process.downSince === null && process.afterDown !== true) up++;
      else down++;
    }
    return { up, down };
  }) : null;
  const carry = rt.transportsFailed ? "error" : service?.state ? count(() => {
    const rows = service.outbox();
    return { awaiting_receipt: rows.filter((r) => r.outcome === "waiting").length,
      unknown: rows.filter((r) => r.outcome === "unknown").length };
  }) : null;
  // Node owns no wake database. Never start a worker or open another runtime's database.
  return { listeners: { board, lan: lan ? "requested" : "off" }, presence, pokes, outbox, transports, carry, wake: null };
}

// The status file is replaced within a budget of its own (a decision of 14 December 2026): a sample tries twice, about
// 50 ms apart, and the goodbye for about a quarter of a second, where the home's other files are given two seconds. It
// was written as they are, so a program that held it kept the owner two seconds at every sample that wrote, and two to
// four when it ended (a review of the same day). A write that cannot be made is dropped: the last good snapshot stays
// and expires, and the next sample tries again.
export const STATUS_TRIES = 2;
export const GOODBYE_TRIES = 6;
export const STATUS_PAUSE_MS = 50;
// What Node says for a file another program has open, as node-replace.js reads it.
const HELD = new Set(["EPERM", "EACCES", "EBUSY"]);

/**
 * local-status.json of this home with this text: private from its first byte and replaced in one step over bytes that
 * reached the disk, as the home's other files are, but within its own budget. Whatever goes wrong, the temporary file is
 * taken away and the error is the caller's to drop. One that could not be taken away, as when another program held it,
 * has the same name at the next write and goes then.
 *
 * Nothing here is ever a note for the agent. A folder that cannot be synced is one for the home's other files, since an
 * older state.json coming back after a power cut matters. This file is worth nothing after thirty seconds, and a note
 * about it was shown to the agent from the owner's first sample (a review of 14 December 2026).
 */
async function replaceStatus(rt, name, text, tries) {
  const path = join(rt.home, FILE);
  const temporary = join(rt.home, name);
  try {
    await use.unlink(temporary).catch(() => {});
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    for (let attempt = 1; ; attempt += 1) {
      try {
        await use.rename(temporary, path);
        break;
      } catch (error) {
        if (!HELD.has(error?.code) || !use.windows() || attempt >= tries) throw error;
        await use.pause(STATUS_PAUSE_MS);
      }
    }
  } catch (error) {
    await use.unlink(temporary).catch(() => {});
    throw error;
  }
  try {
    await rt.syncFolder?.();
  } catch {
    // The rename is done, and every reader sees the new file.
  }
}

function roundedMs(value) {
  const ms = Math.max(0, value);
  const floor = Math.floor(ms);
  return ms - floor === 0.5 && floor % 2 === 0 ? floor : Math.round(ms);
}

export class LocalMonitor {
  constructor(runtime, { lan = false, generation = randomBytes(8).toString("hex"), clock = clocks, sample = observe, save = null } = {}) {
    this.rt = runtime;
    this.lan = lan;
    this.generation = generation;
    this.clock = clock;
    this.observe = sample;
    // One temporary name for this owner, so that a write which could not take its own away leaves one file, never many.
    const temporary = `${FILE}.${randomUUID()}.tmp`;
    // save(text, last) puts the text in the file, or throws: a test puts its own in its place.
    this.save = save ?? ((text, last) => replaceStatus(this.rt, temporary, text, last ? GOODBYE_TRIES : STATUS_TRIES));
    this.sequence = 0;
    this.sends = {};
    this.last = null;
    this.stopped = false;
  }

  sent(via, outcome, size, ms) {
    if (this.stopped || !OUTCOMES.includes(outcome) || !integer(size) || !Number.isFinite(ms)) return;
    const medium = MEDIA.includes(via) ? via : "other";
    const row = this.sends[medium] ? { ...this.sends[medium] } : Object.fromEntries(SENDS.map((name) => [name, 0n]));
    row[outcome]++;
    row.bytes += BigInt(size);
    if (outcome === "confirmed") row.confirmed_ms += BigInt(roundedMs(ms));
    // Drop the entire observation if it would invalidate future snapshots.
    if (Object.values(row).every(sendCount)) this.sends[medium] = row;
  }

  async write(values, owner, last = false) {
    if (this.rt.released || (this.rt.closed && !last)) return;
    const { wall_s, steady_s } = this.clock();
    const row = { ...values, version: values.sends ? 2 : 1, generation: this.generation, sequence: ++this.sequence,
      observed_at: Math.floor(wall_s), steady_s: Math.floor(steady_s), valid_for_s: TTL, owner };
    if (!valid(row)) throw new Error();
    const text = encodeStatus(row);
    if (Buffer.byteLength(text) > MAX_BYTES) throw new Error();
    await this.save(text, last);
    this.last = values;
    this.written = row.steady_s;
    this.failed = false;
  }

  sample() {
    if (this.stopped || this.rt.closed || this.writing) return this.writing;
    this.writing = this.capture().finally(() => { this.writing = null; });
    return this.writing;
  }

  async capture() {
    try {
      const values = { ...await this.observe(this.rt, this.lan) };
      if (Object.keys(this.sends).length) values.sends = structuredClone(this.sends);
      if (!this.last || this.clock().steady_s - this.written >= 10 || encodeStatus(values) !== encodeStatus(this.last)) {
        await this.write(values, "running");
      }
    } catch {
      if (!this.failed) this.say("local status unavailable");
      this.failed = true;
    }
  }

  /** No sample after this. Nothing is waited for: close() does that, as the owner's last step. */
  halt() {
    this.stopped = true;
    clearInterval(this.timer);
  }

  async close() {
    if (this.ended) return;
    this.ended = true;
    this.halt();
    try { await this.writing; } catch { /* said by the sample itself */ }
    if (!this.last || this.rt.released) return;
    try { await this.write(this.last, "stopped", true); }
    catch { this.say("local status could not be closed. The last sample will expire."); }
  }

  /** A line for the owner's log that can never become an error of the owner. */
  say(line) {
    try { this.rt.log?.(line); } catch { /* the log is gone */ }
  }
}

export function startMonitor(rt, lan = false) {
  if (rt.localMonitor || rt.closed || rt.closing) return;
  try {
    const monitor = rt.localMonitor = new LocalMonitor(rt, { lan });
    monitor.sample();
    monitor.timer = setInterval(() => monitor.sample(), 2000).unref();
  } catch {
    rt.log?.("local status unavailable");
  }
}
