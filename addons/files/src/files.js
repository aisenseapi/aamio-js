/*
 * Version one of data.files on a disk: describe a file of up to 16 KiB, pack the accepted file, and save it without
 * replacing anything. All paths are local choices, except the checked basename. The format itself, the name, the
 * offer, the answers and the checks of a data packet, is aamio-files/core (core.js), which this file uses as a page
 * would. Together the same as aamio-python's aamio_files.files in aamio-files 0.4.4, check for check and in the same
 * order, so the editions refuse the same offers and packets with the same reasons.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readSync, realpathSync, statSync, unlinkSync, writeSync } from "node:fs";
import { basename, join } from "node:path";
import { Invalid, LIMIT, RESERVED, control, inspect, nameOnDisk, packetBytes } from "./core.js";

export { Invalid, LIMIT, RESERVED, control, inspect, nameOnDisk };

export function readBytes(path, limit = LIMIT, noFollow = false) {
  // Never waits on a pipe that has no writer, where the system can open without waiting.
  const before = noFollow ? lstatSync(path) : null;
  if (before && !before.isFile()) throw new Invalid("file_limit", "Select a regular file.");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (noFollow ? constants.O_NOFOLLOW ?? 0 : 0));
  try {
    const info = fstatSync(fd);
    if (before && (before.ino !== info.ino || before.dev !== info.dev)) throw new Invalid("content_changed", "File replaced.");
    // Windows does not open a folder as a file: Python's open is refused there with PermissionError, and so is this.
    if (process.platform === "win32" && info.isDirectory()) {
      throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: "EACCES", syscall: "open", path: String(path) });
    }
    if (!info.isFile() || info.size > limit) throw new Invalid("file_limit", `Select a regular file of at most ${limit} bytes.`);
    const buffer = Buffer.alloc(limit + 1);
    let total = 0;
    while (total < buffer.length) {
      const n = readSync(fd, buffer, total, buffer.length - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total > limit) throw new Invalid("file_limit", `Select a file of at most ${limit} bytes.`);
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
  // The packet checked as the core checks it (wrong_transfer, bad_length, bad_encoding), then its digest, here at once.
  return storeBytes(agreement, packetBytes(agreement, packet), directory);
}

/**
 * The offered file when the folder has it from before, checked as after a transfer, with its receipt. null when it has
 * not, or has another file of that name.
 */
export function already(agreement, folder) {
  const path = join(folder, nameOnDisk(agreement.name));
  try {
    verify(readBytes(path, agreement.size, true), agreement);
  } catch {
    return null;
  }
  return { path, receipt: { ...control("saved", agreement), v: agreement.v } };
}

/**
 * Whether something other than the offered file has its name in the folder, so that storeBytes would refuse it. Known
 * before anything is asked for. False for the file itself, and for one that cannot be read now, as while a sync program
 * holds it: storeBytes decides that one, as it decides what comes after this.
 */
export function occupied(agreement, folder) {
  const path = join(folder, nameOnDisk(agreement.name));
  try {
    if (!lstatSync(path).isFile()) return true;
    verify(readBytes(path, agreement.size), agreement);
  } catch (error) {
    return error instanceof Invalid;
  }
  return false;
}

/** Publish checked bytes from a direct packet or a decrypted storage object. */
export function storeBytes(agreement, bytes, directory) {
  nameOnDisk(agreement.name);
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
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
    if (link || !file || !readBytes(destination, Math.max(LIMIT, data.length)).equals(data)) {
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
  return { path: destination, receipt: { ...control("saved", agreement), v: agreement.v } };
}
