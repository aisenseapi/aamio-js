/*
 * A log of file transfers, one JSON line per event, written only to the file --log names.
 *
 * A line says what happened and to which transfer: the time, the event, the partner's local name and the first eight
 * characters of its key, the transfer's id, name, size and SHA-256, and where a received file was stored. Never a key, a
 * token or what a file holds. Every line is flushed to disk before the transfer goes on, and on Linux and macOS a new log
 * is readable by its owner only.
 *
 * The first line has to be written: it shows the log can be kept at all, and a transfer whose owner asked for a log does
 * not begin without one. A later line that cannot be written is said on stderr and the transfer goes on, since by then a
 * file may be stored or delivered, and the partner and the terminal are told of that whatever the log can take. The
 * same as aamio-python's aamio_files.translog.
 */
import { closeSync, constants, fsyncSync, openSync, writeSync } from "node:fs";

const FIELDS = ["id", "name", "size", "sha256"];

export class TransferLog {
  constructor(path = null, mode = null, partner = null, key = null) {
    this.path = path === null || path === undefined ? null : String(path);
    this.base = { mode, partner, key8: (key || "").slice(0, 8) || null };
    this.known = {};
    this.written = 0; // lines that reached the file
  }

  /**
   * One line for the event, or null without a log. A frame's id, name, size and SHA-256 are kept, so a later line of
   * the same transfer, an error too, says which transfer it was.
   */
  event(event, frame = null, extra = {}) {
    if (frame !== null && typeof frame === "object" && !Array.isArray(frame)) {
      for (const key of FIELDS) if (Object.hasOwn(frame, key)) this.known[key] = frame[key];
    }
    if (this.path === null) return null;
    const row = { ts: new Date().toISOString().slice(0, 19) + "Z", event, ...this.base, ...this.known };
    for (const [key, value] of Object.entries(extra)) if (value !== null && value !== undefined) row[key] = value;
    const line = Buffer.from(JSON.stringify(row) + "\n", "utf8");
    try {
      const fd = openSync(this.path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o600);
      try {
        let done = 0;
        while (done < line.length) done += writeSync(fd, line, done, line.length - done);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if (!this.written) throw error;
      process.stderr.write(`The line ${event} did not reach the log ${this.path} (${error.message}). The transfer continues.\n`);
      return null;
    }
    this.written += 1;
    return row;
  }
}

export const NO_LOG = new TransferLog(null);
