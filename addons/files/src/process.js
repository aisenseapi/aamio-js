/*
 * Contract 2: one request per process, no network and no access to the aamio identity. The core runs process.js for
 * each call, with one request on standard input and one answer on standard output:
 *
 *     kind    command | tool | probe
 *     name    offer | inspect | pack | save | aamio_addon_files_inspect
 *
 * An answer is {"result": …, "exit_code": n, "is_error": bool}. The same as aamio-python's aamio_files.process, check
 * for check, so the two editions answer every request alike.
 */
import { closeSync, openSync, readSync } from "node:fs";
import { readFileSync } from "node:fs";
import * as files from "./files.js";
import { PyFloat, asciiJson, decode, parsePy } from "./json.js";

const ABOUT = JSON.parse(readFileSync(new URL("../aamio-addon.json", import.meta.url), "utf8"));
export const NAME = ABOUT.name;
export const VERSION = ABOUT.version;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof PyFloat);

/** What Python raises for a bad argument: TypeError, KeyError or ValueError, all answered invalid_input. */
class BadInput extends Error {}

export function result(value, code = 0) {
  return { result: value, exit_code: code, is_error: Boolean(code) };
}

export function refused(reason, fix) {
  return result({ reason, fix }, 2);
}

/** args[key], as Python's args[key] gives it: a KeyError when it is not there, a TypeError when args is no mapping. */
function argument(args, key) {
  if (!isObject(args) || !Object.hasOwn(args, key)) throw new BadInput(key);
  return args[key];
}

/** A path as Python's Path(value) takes it: a string, never a number or nothing. */
function path(value) {
  if (typeof value !== "string") throw new BadInput("path");
  return value;
}

/** The offer as json.loads reads it from a string, never from anything else. */
function offerOf(text) {
  if (typeof text !== "string") throw new BadInput("offer");
  return parsePy(text);
}

function readPacket(file) {
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(32769);
    let total = 0;
    while (total < buffer.length) {
      const n = readSync(fd, buffer, total, buffer.length - total, null);
      if (n === 0) break;
      total += n;
    }
    return buffer.subarray(0, total);
  } finally {
    closeSync(fd);
  }
}

const systemError = (error) => error instanceof Error && typeof error.code === "string" && typeof error.syscall === "string";

export function handle(request) {
  try {
    // 2, or 2.0, which Python's != 2 takes as the same number.
    const contract = isObject(request) ? request.aamio_addon : null;
    if (!(contract === 2 || (contract instanceof PyFloat && contract.value === 2))) return refused("contract", "Use AAMIO add-on contract 2.");
    const kind = request.kind;
    let name = request.name;
    if (kind === "probe") return result({ ok: true, aamio_addon: 2, name: NAME, version: VERSION });
    if (kind === "tool" && name === "aamio_addon_files_inspect") {
      name = "inspect";
    } else if (kind !== "command") {
      return refused("unknown_call", "Use a command or tool from the files manifest.");
    }
    if (!Object.hasOwn(request, "arguments")) throw new BadInput("arguments");
    const args = request.arguments;
    if (name === "offer") return result(files.offer(path(argument(args, "path"))));
    if (name === "inspect" || name === "pack" || name === "save") {
      const agreement = files.inspect(offerOf(argument(args, "offer")));
      if (name === "inspect") return result(agreement);
      if (name === "pack") return result(files.pack(path(argument(args, "path")), agreement));
      const raw = readPacket(path(argument(args, "packet")));
      if (raw.length > 32768) return refused("packet_limit", "Use a packet JSON file of at most 32768 bytes.");
      // The folder is looked at after the packet, as in aamio-python, where store resolves it last.
      return result(files.store(agreement, parsePy(decode(raw)), argument(args, "directory")));
    }
    return refused("unknown_call", "See aamio addon files --help.");
  } catch (error) {
    if (error instanceof files.Invalid) return refused(error.reason, error.message);
    if (systemError(error)) return refused("file_io", "Check the chosen local path, permissions and filesystem. " + error.message);
    if (error instanceof BadInput || error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError) {
      return refused("invalid_input", "Check the command arguments and the UTF-8 JSON offer and packet.");
    }
    throw error;
  }
}

/** One request from standard input, its answer on standard output, and the answer's exit code. */
export async function main(input = process.stdin, output = process.stdout) {
  const chunks = [];
  for await (const chunk of input) chunks.push(chunk);
  let request;
  try {
    // Standard input is text, as Python's json.load reads it: UTF-8, with a byte order mark read as a character.
    request = parsePy(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)));
  } catch {
    request = null;
  }
  const answer = handle(request);
  output.write(asciiJson(answer) + "\n");
  return answer.exit_code;
}
