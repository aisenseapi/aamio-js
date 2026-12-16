/*
 * Version one of data.files: describe a file of up to 16 KiB, check an offer and its name, pack the accepted file, and
 * save it without replacing anything. All paths are local choices, except the checked basename. The same as
 * aamio-python's aamio_files.files in aamio-files 0.4.4, check for check and in the same order, so the two editions
 * refuse the same offers and packets with the same reasons.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readSync, realpathSync, statSync, unlinkSync, writeSync } from "node:fs";
import { basename, join } from "node:path";
import { PyFloat } from "./json.js";

export const LIMIT = 16 * 1024;
export const RESERVED = new Set(["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$",
  ...["COM", "LPT"].flatMap((prefix) => [..."123456789¹²³"].map((digit) => prefix + digit))]);

// A letter or a number in any script: Python's str.isalnum.
const ALNUM = /^[\p{L}\p{N}]$/u;

export class Invalid extends Error {
  constructor(reason, fix) {
    super(fix);
    this.name = "Invalid";
    this.reason = reason;
  }
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof PyFloat);
const isInteger = (value) => typeof value === "number" && Number.isInteger(value);
const sameKeys = (object, keys) => {
  const have = Object.keys(object);
  return have.length === keys.length && keys.every((key) => Object.hasOwn(object, key));
};

export function nameOnDisk(name) {
  const chars = typeof name === "string" ? [...name] : null;
  if (chars === null || chars.length < 1 || chars.length > 96
      || !ALNUM.test(chars[0]) || name.endsWith(".") || name.endsWith(" ")
      || !chars.every((c) => ALNUM.test(c) || " ._-".includes(c))
      || RESERVED.has(name.split(".", 1)[0].trimEnd().toUpperCase())
      || Buffer.byteLength(name, "utf8") > 180) {
    throw new Invalid("invalid_name", "Use a short filename with letters, digits, spaces, dots, dashes or underscores.");
  }
  return name;
}

export function readBytes(path) {
  // Never waits on a pipe that has no writer, where the system can open without waiting.
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(fd);
    // Windows does not open a folder as a file: Python's open is refused there with PermissionError, and so is this.
    if (process.platform === "win32" && info.isDirectory()) {
      throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: "EACCES", syscall: "open", path: String(path) });
    }
    if (!info.isFile() || info.size > LIMIT) throw new Invalid("file_limit", "Select a regular file of at most 16384 bytes.");
    const buffer = Buffer.alloc(LIMIT + 1);
    let total = 0;
    while (total < buffer.length) {
      const n = readSync(fd, buffer, total, buffer.length - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total > LIMIT) throw new Invalid("file_limit", "Select a file of at most 16384 bytes.");
    return buffer.subarray(0, total);
  } finally {
    closeSync(fd);
  }
}

export function digest(data) {
  return createHash("sha256").update(data).digest("hex");
}

export function offer(path) {
  const name = nameOnDisk(basename(String(path)));
  const data = readBytes(path);
  return { v: 1, kind: "offer", id: randomUUID().replaceAll("-", ""), name, size: data.length, sha256: digest(data) };
}

/** The offer, when it is one of version 1 that this edition takes. A number read as a float (PyFloat) is no integer. */
export function inspect(frame) {
  if (!isObject(frame) || !sameKeys(frame, ["v", "kind", "id", "name", "size", "sha256"])
      || !isInteger(frame.v) || frame.v !== 1 || frame.kind !== "offer"
      || typeof frame.id !== "string" || !/^[0-9a-f]{32}$/.test(frame.id)
      || typeof frame.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(frame.sha256)
      || !isInteger(frame.size) || !(frame.size >= 0 && frame.size <= LIMIT)) {
    throw new Invalid("invalid_offer", "Request a new version-1 offer of at most 16384 bytes.");
  }
  nameOnDisk(frame.name);
  return frame;
}

export function control(kind, agreement) {
  return { v: 1, kind, id: agreement.id, sha256: agreement.sha256 };
}

export function verify(data, agreement) {
  if (data.length !== agreement.size || digest(data) !== agreement.sha256) {
    throw new Invalid("content_changed", "The contents do not match the accepted offer. Make a new offer.");
  }
}

export function pack(path, agreement) {
  inspect(agreement);
  const data = readBytes(path);
  verify(data, agreement);
  return { ...control("data", agreement), base64: data.toString("base64") };
}

/** Standard base64 with its padding, as Python's b64decode(validate=True) takes it; null when it is not. */
function strictBase64(encoded) {
  if (encoded.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return null;
  return Buffer.from(encoded, "base64");
}

function writeAll(fd, data) {
  let done = 0;
  while (done < data.length) done += writeSync(fd, data, done, data.length - done);
}

/** The file at stage put at destination, never over another: a hard link, or where the filesystem has none, a new file only. */
function publish(stage, destination, data) {
  try {
    linkSync(stage, destination);
    return;
  } catch (error) {
    if (error.code === "EEXIST") return;
    if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK"].includes(error.code)) throw error;
  }
  // FAT and exFAT have no hard links. A file made only where no name is, written and flushed, replaces nothing either.
  let fd;
  try {
    fd = openSync(destination, "wx", 0o600);
  } catch (error) {
    if (error.code === "EEXIST") return;
    throw error;
  }
  try {
    writeAll(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The accepted file saved in directory under its offered name, checked, and never over another file. */
export function store(agreement, packet, directory) {
  inspect(agreement);
  const expected = control("data", agreement);
  if (!isObject(packet) || !sameKeys(packet, [...Object.keys(expected), "base64"]) || !isInteger(packet.v)
      || Object.entries(expected).some(([key, value]) => packet[key] !== value)) {
    throw new Invalid("wrong_transfer", "Use the data packet for the accepted offer.");
  }
  const encoded = packet.base64;
  if (typeof encoded !== "string" || [...encoded].length !== 4 * Math.floor((agreement.size + 2) / 3)) {
    throw new Invalid("bad_length", "Request the complete data packet again.");
  }
  const data = strictBase64(encoded);
  if (data === null) throw new Invalid("bad_encoding", "Request a valid base64 data packet.");
  verify(data, agreement);
  // A folder is a path: Python's Path refuses anything else with a TypeError, here as there.
  if (typeof directory !== "string") throw new TypeError("a directory is a path");
  const folder = realpathSync.native(directory);
  const destination = join(folder, agreement.name);
  // A complete, flushed file goes into place; publishing must never replace an existing name.
  const stage = join(folder, ".aamio-" + randomBytes(6).toString("base64url"));
  let fd = openSync(stage, "wx", 0o600);
  try {
    writeAll(fd, data);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    publish(stage, destination, data);
    let link = false;
    try {
      link = lstatSync(destination).isSymbolicLink();
    } catch {
      link = false;
    }
    let file = false;
    try {
      file = statSync(destination).isFile();
    } catch {
      file = false;
    }
    if (link || !file || !readBytes(destination).equals(data)) {
      throw new Invalid("name_in_use", "Check the destination file or choose another folder. No file was overwritten.");
    }
    // The directory entry flushed where the system allows it, before a receipt is given.
    if (process.platform !== "win32") {
      const dir = openSync(folder, "r");
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
    }
  } finally {
    if (fd !== null) closeSync(fd);
    try {
      unlinkSync(stage);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return { path: destination, receipt: control("saved", agreement) };
}
