// aamio-files/core, the format without a file system, against the vectors the Python edition writes
// (vectors/format1.json, from aamio-python's addons/files/vectors): names, offers, offers of bytes, answers,
// frames in messages, data packets and the owner's rules. The disk edition in files.js meets the same offers and
// packets through its own files. And the core stays loadable in a browser: it imports nothing outside this package.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "../src/core.js";
import * as files from "../src/files.js";
import { frameOf as transferFrameOf } from "../src/transfer.js";

const VECTORS = new URL("../vectors/format1.json", import.meta.url);
const vectors = JSON.parse(readFileSync(VECTORS, "utf8"));
const bytesOf = (content) => content.base64 !== undefined
  ? new Uint8Array(Buffer.from(content.base64, "base64"))
  : new Uint8Array(content.count).fill(content.repeat);

function outcome(call) {
  try {
    return { ok: true, value: call() };
  } catch (error) {
    if (!(error instanceof core.Invalid)) throw error;
    return { ok: false, reason: error.reason, fix: error.message };
  }
}

async function outcomeAsync(call) {
  try {
    return { ok: true, value: await call() };
  } catch (error) {
    if (!(error instanceof core.Invalid)) throw error;
    return { ok: false, reason: error.reason, fix: error.message };
  }
}

test("the vectors are the Python edition's and cover every part of the format", () => {
  assert.equal(vectors.format, 1);
  assert.match(vectors.edition, /^aamio-files \d+\.\d+\.\d+ \(Python\)$/);
  assert.equal(vectors.limit, core.LIMIT);
  for (const part of ["names", "offers", "offers_from_bytes", "controls", "frames", "packets"]) assert.ok(vectors[part].length > 0, part);
  assert.equal(vectors.rules.texts.length, 26);
  // Beside aamio-python, the copy here holds what that checkout writes, whichever version of the edition it is at.
  const python = new URL("../../../../aamio-python/addons/files/vectors/format1.json", import.meta.url);
  if (existsSync(python)) {
    const { edition: here, ...mine } = vectors;
    const { edition: there, ...theirs } = JSON.parse(readFileSync(python, "utf8"));
    assert.deepEqual(mine, theirs, `the vectors of ${here} and of ${there} differ`);
  }
});

test("a name is taken or refused as the Python edition takes or refuses it", () => {
  for (const { name, ok, reason, fix } of vectors.names) {
    const got = outcome(() => core.nameOnDisk(name));
    assert.deepEqual(ok ? { ok: got.ok } : got, ok ? { ok: true } : { ok, reason, fix }, JSON.stringify(name));
  }
});

test("an offer is inspected as the Python edition inspects it, read from its text the way Python reads it", () => {
  for (const { label, frame_json: text, ok, reason, fix } of vectors.offers) {
    const got = outcome(() => core.inspect(core.parsePy(text)));
    assert.deepEqual(ok ? { ok: got.ok } : got, ok ? { ok: true } : { ok, reason, fix }, label);
  }
});

test("the offer of bytes is the Python edition's offer of the same file, the id given", async () => {
  for (const { name, content, id, frame, reason } of vectors.offers_from_bytes) {
    const got = await outcomeAsync(() => core.offer(name, bytesOf(content), { id }));
    if (frame) assert.deepEqual(got, { ok: true, value: frame }, name);
    else assert.equal(got.reason, reason, name);
  }
});

test("the answers and the text of their messages are the Python edition's", () => {
  const agreement = vectors.frames[0].agreement;
  for (const { kind, frame, text } of vectors.controls) {
    assert.deepEqual(core.control(kind, agreement), frame);
    assert.deepEqual(core.message(frame), { text, data: { files: frame } });
  }
});

test("the frame a message carries is found as the Python edition's frame_of finds it, from the entry and from the body", () => {
  for (const { label, entry_json: text, key, kinds, agreement, body_only: bodyOnly, frame } of vectors.frames) {
    const entry = core.parsePy(text);
    assert.deepEqual(core.frameOfEntry(entry, key, kinds, agreement), frame, label);
    assert.deepEqual(transferFrameOf(entry, key, kinds, agreement), frame, label + " (the add-on's transfer)");
    if (bodyOnly) assert.deepEqual(core.frameOf(entry.body, kinds, agreement), frame, label + " (the body alone)");
  }
});

test("a data packet gives its bytes and the saved receipt, or is refused, as the Python edition's store", async () => {
  for (const { label, agreement, packet_json: text, ok, content, receipt, reason, fix } of vectors.packets) {
    const got = await outcomeAsync(() => core.unpack(agreement, core.parsePy(text)));
    if (ok) {
      assert.equal(got.ok, true, label);
      assert.deepEqual(got.value.bytes, bytesOf(content), label);
      assert.deepEqual(got.value.receipt, receipt, label);
    } else {
      assert.deepEqual(got, { ok, reason, fix }, label);
    }
  }
});

test("an owner's rule is read and decides the nine offers as the Python edition's accept_rules", () => {
  for (const { text, rule, error, decisions } of vectors.rules.texts) {
    let parsed;
    try {
      parsed = core.parseRule(text);
    } catch (caught) {
      assert.equal(caught.message, error, text);
      continue;
    }
    assert.equal(error, undefined, text);
    assert.deepEqual(parsed, rule, text);
    assert.deepEqual(vectors.rules.offers.map((offer) => core.decide([parsed], offer)), decisions, text);
  }
});

test("the disk edition makes the same offers of the same files and stores or refuses the same packets", (t) => {
  const root = mkdtempSync(join(tmpdir(), "aamio-files-vectors-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [index, { name, content, id, frame, reason }] of vectors.offers_from_bytes.entries()) {
    if (!frame && reason === "invalid_name") continue; // a name Windows cannot hold as a file is refused before any file
    const dir = join(root, "o" + index);
    mkdirSync(dir);
    const path = join(dir, name);
    writeFileSync(path, bytesOf(content));
    const got = outcome(() => files.offer(path));
    if (frame) {
      assert.equal(got.ok, true, name);
      assert.deepEqual({ ...got.value, id }, frame, name);
    } else {
      assert.equal(got.reason, reason, name);
    }
  }
  for (const [index, { label, agreement, packet_json: text, ok, content, receipt, reason, fix }] of vectors.packets.entries()) {
    const dir = mkdtempSync(join(root, "p" + index + "-"));
    const got = outcome(() => files.store(agreement, core.parsePy(text), dir));
    if (ok) {
      assert.equal(got.ok, true, label);
      assert.deepEqual(new Uint8Array(readFileSync(join(dir, agreement.name))), bytesOf(content), label);
      assert.deepEqual(got.value.receipt, receipt, label);
    } else {
      assert.deepEqual(got, { ok, reason, fix }, label);
    }
  }
});

test("SHA-256 may come from the caller, as hex or bytes, at once or as a promise; WebCrypto otherwise", async () => {
  const data = new TextEncoder().encode("hei\n");
  const expected = createHash("sha256").update(data).digest("hex");
  assert.equal(await core.digest(data), expected);
  assert.equal(await core.digest(data, { sha256: () => expected.toUpperCase() }), expected);
  assert.equal(await core.digest(data, { sha256: async (b) => createHash("sha256").update(b).digest() }), expected);
  assert.equal(await core.digest(data.buffer), expected);
  await assert.rejects(core.digest(data, { sha256: () => "short" }), TypeError);
  const made = await core.offer("hei.txt", data);
  assert.match(made.id, /^[0-9a-f]{32}$/);
  assert.notEqual((await core.offer("hei.txt", data)).id, made.id);
  await assert.rejects(core.offer("hei.txt", data, { id: "ABC" }), TypeError);
  const packet = await core.pack(data, made);
  assert.deepEqual(packet, { v: 1, kind: "data", id: made.id, sha256: expected, base64: "aGVpCg==" });
  assert.deepEqual((await core.unpack(made, packet)).bytes, data);
  await assert.rejects(core.pack(new TextEncoder().encode("hai\n"), made), (error) => error.reason === "content_changed");
});

test("the core loads in a browser: no import outside the package, no Node globals, and package.json exports it", () => {
  const src = new URL("../src/", import.meta.url);
  for (const name of ["core.js", "json.js", "accept-rules.js"]) {
    const text = readFileSync(new URL(name, src), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const [, spec] of text.matchAll(/(?:import|export)\s[^;]*?from\s+"([^"]+)"/g)) assert.match(spec, /^\.\/[a-z-]+\.js$/, `${name} imports ${spec}`);
    assert.doesNotMatch(text, /\bimport\s*\(/, `${name} imports at run time`);
    for (const global of ["Buffer", "process", "require", "__dirname", "__filename"]) {
      assert.doesNotMatch(text, new RegExp(`\\b${global}\\b`), `${name} uses ${global}`);
    }
  }
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.exports["./core"], "./src/core.js");
  for (const name of ["src/core.js", "src/json.js", "src/accept-rules.js"]) assert.ok(pkg.files.includes(name), name);
});

test("entryOf takes a message as the aamio client's read gives it in a page, and frameOfEntry finds its frame only when it should", () => {
  const key = "partner-key-as-the-core-gives-it-0000000000";
  const agreement = vectors.frames[0].agreement;
  const accept = core.control("accept", agreement);
  const plain = JSON.stringify({ from: "0".repeat(8), ...core.message(accept), seen: "0".repeat(64) });
  const good = { seq: 3, verified: true, checked: true, from: key, encrypted: true, plain, error: undefined, sha256: "ab".repeat(32) };
  const find = (message, seen) => core.frameOfEntry(core.entryOf(message, seen), key, ["accept", "decline"], agreement);
  assert.deepEqual(find(good), accept);
  assert.deepEqual(core.entryOf(good), { verified: true, signed: true, encrypted: true, from_key: key, body: core.parsePy(plain), replay: false, replay_unknown: false });
  assert.equal(find({ ...good, checked: false }), null, "the service's word alone is not a check here");
  assert.equal(find({ ...good, verified: false, from: null }), null, "not verified");
  assert.equal(find({ ...good, encrypted: false }), null, "not sealed");
  assert.equal(find({ ...good, error: "envelope does not open with these keys" }), null, "sealed but not opened");
  assert.equal(find({ ...good, from: "another-key-000000000000000000000000000000" }), null, "another sender");
  assert.equal(find(good, new Set([good.sha256])), null, "a message acted on before is a replay");
  assert.equal(find({ ...good, sha256: undefined }), null, "a message with no hash cannot be told from a replay");
  assert.equal(find({ ...good, plain: plain.replace('"v":1', '"v":1.0') }), null, "1.0 is no 1, as Python reads it");
  assert.equal(find({ ...good, plain: "hei" }), null, "text that is no JSON");
  assert.equal(find(null), null, "no message");
  assert.equal(find({ ...good, plain: null }), null, "nothing opened");
});
