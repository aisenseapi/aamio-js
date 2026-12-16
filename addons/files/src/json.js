/*
 * JSON as the add-on takes it and gives it, the same as aamio-python's json module does for aamio-files.
 *
 * Python's json reads 1.0, 1e0, NaN and Infinity as floats, which a version-1 offer or packet refuses where it asks for
 * an integer, and JavaScript cannot tell 1 from 1.0 once JSON.parse has read a text. So texts are read here as Python
 * reads them, a float as a PyFloat. Bytes are decoded as json.loads decodes them, by their byte order mark or their
 * zeros, and an answer is written as json.dumps(..., ensure_ascii=True) writes it.
 */

/** A number Python's json reads as a float: written with a fraction or an exponent, or NaN or Infinity. */
export class PyFloat {
  constructor(value) {
    this.value = value;
  }
}

const NUMBER = /-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][-+]?[0-9]+)?/y;
const ESCAPES = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
const DEPTH = 990;

/**
 * text as Python's json.loads reads it: standard JSON, and NaN, Infinity and -Infinity besides, with every number written
 * with a fraction or an exponent a PyFloat, so a check that asks for an integer refuses it as aamio-python does. A key
 * seen twice keeps its first place and its last value, as a dict does. A SyntaxError when it is not JSON.
 */
export function parsePy(text) {
  let i = 0;
  const fail = (what) => {
    throw new SyntaxError(`${what} at character ${i}`);
  };
  const space = () => {
    while (i < text.length && " \t\n\r".includes(text[i])) i += 1;
  };
  const string = () => {
    i += 1;
    let out = "";
    while (true) {
      if (i >= text.length) fail("unterminated string");
      const c = text[i];
      if (c === '"') {
        i += 1;
        return out;
      }
      if (c < " ") fail("invalid control character");
      if (c !== "\\") {
        out += c;
        i += 1;
        continue;
      }
      const e = text[i + 1];
      if (e === "u") {
        const hex = text.slice(i + 2, i + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("invalid \\u escape");
        out += String.fromCharCode(parseInt(hex, 16));
        i += 6;
      } else if (e !== undefined && Object.hasOwn(ESCAPES, e)) {
        out += ESCAPES[e];
        i += 2;
      } else {
        fail("invalid escape");
      }
    }
  };
  const value = (depth) => {
    if (depth > DEPTH) fail("too deep");
    space();
    const c = text[i];
    if (c === "{") {
      i += 1;
      const object = {};
      space();
      if (text[i] === "}") {
        i += 1;
        return object;
      }
      while (true) {
        space();
        if (text[i] !== '"') fail("expecting a property name");
        const key = string();
        space();
        if (text[i] !== ":") fail("expecting ':'");
        i += 1;
        const one = value(depth + 1);
        Object.defineProperty(object, key, { value: one, enumerable: true, writable: true, configurable: true });
        space();
        if (text[i] === ",") {
          i += 1;
          continue;
        }
        if (text[i] === "}") {
          i += 1;
          return object;
        }
        fail("expecting ',' or '}'");
      }
    }
    if (c === "[") {
      i += 1;
      const array = [];
      space();
      if (text[i] === "]") {
        i += 1;
        return array;
      }
      while (true) {
        array.push(value(depth + 1));
        space();
        if (text[i] === ",") {
          i += 1;
          continue;
        }
        if (text[i] === "]") {
          i += 1;
          return array;
        }
        fail("expecting ',' or ']'");
      }
    }
    if (c === '"') return string();
    for (const [word, made] of [["true", true], ["false", false], ["null", null], ["NaN", new PyFloat(NaN)], ["Infinity", new PyFloat(Infinity)], ["-Infinity", new PyFloat(-Infinity)]]) {
      if (text.startsWith(word, i)) {
        i += word.length;
        return made;
      }
    }
    NUMBER.lastIndex = i;
    const number = NUMBER.exec(text);
    if (number === null) fail("expecting a value");
    i = NUMBER.lastIndex;
    return number[1] !== undefined || number[2] !== undefined ? new PyFloat(Number(number[0])) : Number(number[0]);
  };
  const result = value(0);
  space();
  if (i < text.length) fail("extra data");
  return result;
}

/** The encoding json.loads gives bytes, as json.detect_encoding does it. */
export function detectEncoding(b) {
  const starts = (...bytes) => bytes.every((byte, index) => b[index] === byte);
  if (starts(0x00, 0x00, 0xfe, 0xff) || starts(0xff, 0xfe, 0x00, 0x00)) return "utf-32";
  if (starts(0xfe, 0xff) || starts(0xff, 0xfe)) return "utf-16";
  if (starts(0xef, 0xbb, 0xbf)) return "utf-8-sig";
  if (b.length >= 4) {
    if (!b[0]) return b[1] ? "utf-16-be" : "utf-32-be";
    if (!b[1]) return b[2] || b[3] ? "utf-16-le" : "utf-32-le";
  } else if (b.length === 2) {
    if (!b[0]) return "utf-16-be";
    if (!b[1]) return "utf-16-le";
  }
  return "utf-8";
}

function utf32(b, littleEndian) {
  if (b.length % 4) throw new SyntaxError("truncated UTF-32");
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let out = "";
  for (let i = 0; i < b.length; i += 4) {
    const point = view.getUint32(i, littleEndian);
    if (point > 0x10ffff) throw new SyntaxError("not UTF-32");
    out += String.fromCodePoint(point);
  }
  return out;
}

/** bytes as the text json.loads reads from them. A SyntaxError when they are not that encoding. */
export function decode(b) {
  const encoding = detectEncoding(b);
  const fatal = (label, bytes) => new TextDecoder(label, { fatal: true, ignoreBOM: true }).decode(bytes);
  switch (encoding) {
    case "utf-32": {
      const little = b[0] === 0xff;
      return utf32(b.subarray(4), little);
    }
    case "utf-32-be": return utf32(b, false);
    case "utf-32-le": return utf32(b, true);
    case "utf-16": return fatal(b[0] === 0xff ? "utf-16le" : "utf-16be", b.subarray(2));
    case "utf-16-be": return fatal("utf-16be", b);
    case "utf-16-le": return fatal("utf-16le", b);
    case "utf-8-sig": return fatal("utf-8", b.subarray(3));
    default: return fatal("utf-8", b);
  }
}

/** A string as json.dumps writes it with ensure_ascii: every character outside space to tilde escaped, in lowercase hex. */
function pyString(text) {
  return '"' + JSON.stringify(String(text)).slice(1, -1).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")) + '"';
}

/** value as json.dumps(value, ensure_ascii=True, separators=(item, key)) writes it, keys in their order. */
export function pyDumps(value, item = ", ", key = ": ") {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return JSON.stringify(value);
  if (typeof value === "string") return pyString(value);
  if (Array.isArray(value)) return "[" + value.map((one) => pyDumps(one, item, key)).join(item) + "]";
  return "{" + Object.entries(value).filter(([, one]) => one !== undefined).map(([name, one]) => pyString(name) + key + pyDumps(one, item, key)).join(item) + "}";
}

/** value as json.dumps(value, ensure_ascii=True) writes it: how an answer goes to standard output. */
export const asciiJson = (value) => pyDumps(value);

/** value as json.dumps(value, ensure_ascii=True, separators=(",", ":")) writes it: compact, every character past ASCII escaped. */
export const compact = (value) => pyDumps(value, ",", ":");
