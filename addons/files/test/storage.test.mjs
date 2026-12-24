// Format 3 on both sides of the wire, without a public service.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import * as storage from "aamio-files/storage";
import { parseRules } from "../src/accept-rules.js";
import { direct, optionsFor } from "../src/node-storage.js";
import { secondsFor } from "../src/storage-http.js";
import { CarriedLink, ChannelGone, Link, Refused, frameOf, parse, receiveFile, sendFile } from "../src/transfer.js";
import { already, digest, occupied, storeBytes } from "../src/files.js";

const partnerKey = "P".repeat(43);
const other = "R".repeat(43);
const data = new Uint8Array(16385).fill(90);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const entry = (frame) => ({ verified: true, encrypted: true, signed: true, from_key: partnerKey, body: storage.message(frame) });
const approved = (options = {}) => ({ ...options, partnerKey, approval: storage.approval(partnerKey, options) });
const temp = (t) => {
  const folder = mkdtempSync(join(tmpdir(), "aamio-files-storage-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
};

function fake(options = {}) {
  const calls = [];
  const object = randomUUID();
  let blob;
  const fetch = async (url, init) => {
    if (url.endsWith(`/${object}/delete`)) return Response.json({ ok: true, id: object, deleted: true });
    calls.push({ url, ...init });
    if (init.method === "GET") return new Response(blob);
    if (init.method === "PUT") {
      blob = init.body;
      return new Response(null, { status: 201 });
    }
    const form = await new Response(init.body, { headers: init.headers }).formData();
    assert.deepEqual([...form.keys()], ["file"]);
    const file = form.get("file");
    assert.equal(file.name, "blob.bin");
    assert.equal(file.type, "application/octet-stream");
    blob = new Uint8Array(await file.arrayBuffer());
    return Response.json({ storage_id: object, storage_url: "https://other.invalid/donotuse", sha256_hash: sha(blob), bytes: blob.length, delete_token: "d".repeat(64) });
  };
  return { calls, options: approved({ ...options, fetch }), blob: () => blob };
}

test("the default is AiSense, only a matching partner grant can use it, and off wins", async () => {
  const env = { AAMIO_STORAGE_PARTNER_KEY: partnerKey };
  const args = parse(["send", "pc", "file"]);
  assert.equal(optionsFor(args, partnerKey, {}).provider, "aisense");
  assert.equal(optionsFor(args, partnerKey, {}).allowStorage, false);
  assert.equal(optionsFor(args, other, env).allowStorage, false);
  assert.equal(optionsFor(args, partnerKey, env).allowStorage, true);
  assert.equal(optionsFor({ bigFilesStorage: "custom" }, partnerKey, env).allowStorage, false);
  const off = parse(["receive", "pc", ".", "--allow-storage", "--big-files-storage=off"]);
  assert.equal(optionsFor(off, partnerKey, env).allowStorage, false);
  assert.throws(() => parseRules(["name=x,max-bytes=16385"]));
  assert.equal(parseRules(["name=x,max-bytes=16777216"], storage.LIMIT)[0]["max-bytes"], storage.LIMIT);
  assert.throws(() => parseRules(["name=x,max-bytes=16777217"], storage.LIMIT));
  const offer = await storage.offer("large.bin", data);
  const { options, calls } = fake();
  for (const change of [{ partnerKey: other }, { provider: "off" }, { approval: undefined }, { provider: "webdav" }]) {
    await assert.rejects(storage.pack(data, offer, { ...options, ...change }), { reason: "storage_disabled" });
  }
  await assert.rejects(storage.pack(new Uint8Array(data.length), offer, options), { reason: "content_changed" });
  assert.equal(calls.length, 0);
});

test("the reference is sealed between partners and every response must match its transfer and version", async () => {
  const offer = await storage.offer("large.bin", data);
  assert.equal(offer.provider, "aisense");
  assert.equal(offer.v, 3);
  assert.equal(offer.sha256, sha(data));
  assert.deepEqual(frameOf(entry(offer), partnerKey, ["offer"]), offer);
  assert.equal(frameOf({ ...entry(offer), encrypted: false }, partnerKey, ["offer"]), null);
  assert.equal(frameOf({ ...entry(offer), replay: true }, partnerKey, ["offer"]), null);
  assert.equal(frameOf(entry(offer), other, ["offer"]), null);
  for (const change of [{ size: 16384 }, { size: storage.LIMIT + 1 }, { provider: "off" }, { url: "http://host.invalid" }, { name: "../file" }]) {
    assert.throws(() => storage.inspect({ ...offer, ...change }));
  }
  assert.equal(storage.inspect({ ...offer, size: storage.LIMIT }).size, storage.LIMIT);
  const answer = storage.control("saved", offer);
  assert.deepEqual(frameOf(entry(answer), partnerKey, ["saved"], offer), answer);
  for (const change of [{ id: "0".repeat(32) }, { extra: true }, { v: 1 }, { sha256: "e".repeat(64) }]) {
    assert.equal(frameOf(entry({ ...answer, ...change }), partnerKey, ["saved"], offer), null);
  }
});

test("the sender's archive has the transfer id and checksum but no object or file key", async () => {
  const { options } = fake();
  const offer = await storage.offer("large.bin", data);
  const packet = await storage.pack(data, offer, options);
  let sent;
  const link = Object.assign(Object.create(Link.prototype), {
    address: "a".repeat(20), key: partnerKey, readers: [{ channel: { w: "b".repeat(20) } }],
    runtime: { sendTo(target, fields) { sent = fields; } },
  });
  await link.send(packet);
  assert.deepEqual(sent.data, { files: packet });
  assert.deepEqual(sent.archivedData, { files: { v: 3, kind: "data", id: offer.id, sha256: offer.sha256 } });
});

for (const provider of ["aisense", "custom", "webdav"]) {
  test(provider + " uploads only ciphertext and downloads only at the configured origin", async () => {
    const url = "https://storage.example/private";
    const { options, calls, blob } = fake({ provider, url, authorization: "Bearer test" });
    const offer = await storage.offer("large.bin", data, options);
    const packet = await storage.pack(data, offer, options);
    assert.ok(!Buffer.from(blob()).includes(data.slice(0, 32)));
    assert.equal(blob().length, data.length + 40);
    assert.equal(packet.blob_sha256, sha(blob()));
    assert.deepEqual(frameOf(entry(packet), partnerKey, ["data"], offer), packet);
    assert.equal(frameOf(entry({ ...packet, url }), partnerKey, ["data"], offer), null);
    for (const change of [{ object: "../other" }, { object: "https://other.invalid" }, { key: "12" }, { url }]) {
      await assert.rejects(storage.unpack(offer, { ...packet, ...change }, options), { reason: "wrong_transfer" });
    }
    await assert.rejects(storage.unpack(offer, packet, { ...options, partnerKey: other }), { reason: "storage_disabled" });
    assert.equal(calls.length, 1);
    assert.deepEqual(await storage.unpack(offer, packet, options), data);
    const [put, get] = calls;
    assert.equal(put.headers.Authorization, provider === "aisense" ? undefined : "Bearer test");
    assert.equal(get.headers.Authorization, put.headers.Authorization);
    assert.equal(get.redirect, "error");
    assert.equal(get.credentials, "omit");
    assert.equal(get.method, "GET");
    if (provider === "webdav") {
      assert.equal(put.method, "PUT");
      assert.equal(put.headers["Content-Type"], "application/octet-stream");
      assert.equal(put.body.length, data.length + 40);
      assert.equal(put.headers["If-None-Match"], "*");
      assert.equal(put.url, url + "/" + packet.object);
      assert.equal(get.url, put.url);
    } else {
      const base = provider === "aisense" ? "https://aisenseapi.com/services/v1/storage" : url;
      assert.equal(put.method, "POST");
      assert.match(put.headers["Content-Type"], /^multipart\/form-data; boundary=aamio-[0-9a-f]{32}$/);
      assert.ok(put.body.length > blob().length);
      assert.equal(Buffer.from(put.body).includes(offer.name), false);
      assert.equal(put.url, base + "/max_downloads/3");
      assert.equal(get.url, base + "/" + packet.object + "/sha256/" + sha(blob()));
    }
    await assert.rejects(storage.unpack(offer, { ...packet, key: "0".repeat(64) }, options), { reason: "content_changed" });
    blob()[42] ^= 1;
    await assert.rejects(storage.unpack(offer, packet, options));
    await assert.rejects(storage.unpack(offer, { ...packet, blob_sha256: sha(blob()) }, options), { reason: "content_changed" });
  });
}

test("reject unsafe URLs, redirects, oversized bodies and wrong upload receipts, with no secrets in errors", async () => {
  for (const url of ["http://example.org", "http://127.1", "https://me:password@host/a", "https://host/p?x", "https://host/#f",
    "https://host/../escape", "https://host/%2e", "https://host/a//b", "https://host:65536", "file:///path"]) {
    assert.throws(() => storage.storageBase({ provider: "custom", url }));
  }
  assert.throws(() => storage.storageBase({ provider: "folder" }));
  const offer = await storage.offer("large.bin", data);
  for (const fetch of [
    async () => { throw new Error("private-token"); },
    async () => Response.redirect("https://other.invalid"),
    async () => new Response(new Uint8Array(65537)),
    async () => Response.json({ storage_id: randomUUID(), sha256_hash: "private-token", bytes: data.length + 40 }),
    async () => Response.json({ storage_id: "private-token" }),
  ]) {
    await assert.rejects(storage.pack(data, offer, approved({ fetch })), (e) => !e.message.includes("private-token"));
  }
  const { options } = fake();
  const packet = await storage.pack(data, offer, options);
  await assert.rejects(storage.unpack(offer, packet, { ...options, fetch: async () => new Response(new Uint8Array(data.length + 41)) }));
});

test("folder objects are opaque, exclusive, bounded and await sync before publishing, never replacing", async (t) => {
  const root = temp(t);
  const env = { AAMIO_BIG_FILES_STORAGE: "folder", AAMIO_STORAGE_DIR: root };
  const options = approved(optionsFor({}, partnerKey, env));
  const offer = await storage.offer("large.bin", data, options);
  const packet = await storage.pack(data, offer, options);
  assert.deepEqual(readdirSync(root), [packet.object]);
  assert.match(packet.object, /^[a-f0-9]{32}$/);
  assert.throws(() => options.folder.put(packet.object, data));
  const blob = readFileSync(join(root, packet.object));
  assert.equal(blob.length, data.length + 40);
  assert.equal(sha(blob), packet.blob_sha256);
  const otherDir = join(root, "sync");
  mkdirSync(otherDir);
  const receive = approved(optionsFor({}, partnerKey, { ...env, AAMIO_STORAGE_DIR: otherDir }));
  const path = join(otherDir, packet.object);
  writeFileSync(path, blob.subarray(0, 10));
  setTimeout(() => writeFileSync(path, blob), 50);
  const bytes = await storage.unpack(offer, packet, receive);
  assert.deepEqual(bytes, data);
  const saved = storeBytes(offer, bytes, root);
  assert.deepEqual(saved.receipt, storage.control("saved", offer));
  writeFileSync(saved.path, "existing");
  assert.throws(() => storeBytes(offer, bytes, root), { reason: "name_in_use" });
  assert.equal(readFileSync(saved.path, "utf8"), "existing");
  await assert.rejects(storage.unpack(offer, { ...packet, object: "../file" }, receive));
  writeFileSync(path, new Uint8Array(data.length + 41));
  await assert.rejects(storage.unpack(offer, packet, receive));
});

test("a synced object may have its size before its bytes, or be held for a moment, and a part of one is not left behind", async (t) => {
  const root = temp(t);
  const options = { ...approved(optionsFor({}, partnerKey, { AAMIO_BIG_FILES_STORAGE: "folder", AAMIO_STORAGE_DIR: root })), seconds: 1 };
  const offer = await storage.offer("large.bin", data, options);
  const packet = await storage.pack(data, offer, options);
  const path = join(root, packet.object);
  const blob = readFileSync(path);
  writeFileSync(path, new Uint8Array(blob.length));
  setTimeout(() => writeFileSync(path, blob), 300);
  assert.deepEqual(await storage.unpack(offer, packet, options), data);
  if (process.platform !== "win32" && process.getuid() !== 0) {
    chmodSync(path, 0o000);
    setTimeout(() => chmodSync(path, 0o600), 300);
    assert.deepEqual(await storage.unpack(offer, packet, options), data);
  }
  writeFileSync(path, new Uint8Array(blob.length));
  await assert.rejects(storage.unpack(offer, packet, options), /has the wrong checksum/);
  rmSync(path);
  await assert.rejects(storage.unpack(offer, packet, options), /was not fully synced after 1 s/);
  // Bytes no file takes stop the write after the file is made, as a full disk does.
  assert.throws(() => options.folder.put("0".repeat(32), 5), /Could not write/);
  assert.deepEqual(readdirSync(root), []);
});

test("a slow line has its time, a silent store is given up, and one that refuses is quoted", async (t) => {
  assert.deepEqual([1, 6, 60, 180, 3600].map(secondsFor), [1, 5, 50, 150, 150]);
  const pause = (ms) => new Promise((done) => setTimeout(done, ms));
  const blob = randomBytes(1 << 20);
  let answer;
  const server = createServer((req, res) => answer(req, res).catch(() => res.destroy()));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => { server.close(done); server.closeAllConnections(); }));
  const url = `http://127.0.0.1:${server.address().port}/store`;
  const offer = { ...(await storage.offer("large.bin", data, { provider: "webdav" })) };
  // Nothing may stand still for a second here, and each of these takes more than twice that.
  const options = (seconds) => ({ ...approved({ provider: "webdav", url }), fetch: direct(1000), seconds });
  let stored;
  answer = async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    stored = Buffer.concat(parts);
    await pause(2500);
    res.writeHead(201).end();
  };
  const packet = await storage.pack(data, offer, options(10));
  assert.equal(sha(stored), packet.blob_sha256);
  answer = async (req, res) => {
    for (let at = 0; at < stored.length; at += 2048) { res.write(stored.subarray(at, at + 2048)); await pause(300); }
    res.end();
  };
  assert.deepEqual(await storage.unpack(offer, packet, options(10)), data);
  answer = async (req, res) => { res.writeHead(200, { "Content-Length": stored.length }).write(stored.subarray(0, 100)); };
  const stops = async (made, why, most) => {
    const began = performance.now();
    await assert.rejects(made, why);
    assert.ok(performance.now() - began < most, "given up in time");
  };
  await stops(storage.unpack(offer, packet, options(10)), /Could not fetch/, 6000);
  answer = async (req, res) => { for (;;) { res.write("x"); await pause(50); if (res.destroyed) return; } };
  await stops(storage.unpack(offer, packet, options(1)), /did not finish in 1 s\. Raise --timeout at both ends/, 5000);
  answer = async (req, res) => { req.resume(); await new Promise((done) => req.on("end", done)); res.writeHead(429).end(blob.subarray(0, 100)); };
  await assert.rejects(storage.pack(data, offer, options(10)), /HTTP 429/);
});

test("the inbox is renewed before a message whose answer takes its time, and the terminal says what stopped a large file", async (t) => {
  const dir = temp(t);
  const path = join(dir, "large.bin");
  writeFileSync(path, data);
  const calls = [];
  const sent = [];
  let answers;
  const link = Object.assign(Object.create(Link.prototype), {
    key: partnerKey, partner: "pc", followsInbox: true, readers: [], async beforeOffer() {}, async startFresh() {},
    async send(frame) { calls.push(frame.kind); sent.push(frame); }, async keepInbox() { calls.push("inbox"); },
    async wait(kinds, seconds, agreement) { return answers.shift()(agreement); }, async settle() { return []; },
  });
  const { options } = fake({ provider: "aisense" });
  options.allowStorage = true;
  answers = [(offer) => storage.control("accept", offer), (offer) => storage.control("saved", offer)];
  assert.equal(await sendFile(link, null, path, 5, undefined, options), true);
  assert.deepEqual(calls.splice(0), ["offer", "inbox", "data"]);
  const [offer, packet] = sent;
  const folder = join(dir, "out");
  mkdirSync(folder);
  const rules = parseRules(["name=large.bin,max-bytes=20000"], storage.LIMIT);
  answers = [() => offer, () => packet];
  assert.equal(await receiveFile(link, null, folder, 5, { rules, options }), true);
  assert.deepEqual(calls.splice(0), ["inbox", "accept", "saved"]);
  // A partner whose aamio-files has no format 3 passes the offer over without a word.
  const timesOut = () => Link.prototype.wait.call(link, ["accept", "decline"], 0);
  answers = [timesOut];
  await assert.rejects(sendFile(link, null, path, 5, undefined, options), /Timed out .* If pc has an older aamio-files, it does not take files over 16 KiB\.$/);
  const small = join(dir, "small.bin");
  writeFileSync(small, "x");
  answers = [timesOut];
  await assert.rejects(sendFile(link, { call: () => ({ ...offer, v: 1 }) }, small, 5, undefined, options), (error) => /Timed out/.test(error.message) && !/older/.test(error.message));
  const odd = join(dir, "a (1).bin");
  writeFileSync(odd, data);
  await assert.rejects(sendFile(link, null, odd, 5, undefined, options), (error) => error instanceof Refused && /^Use a short filename/.test(error.message));
  writeFileSync(odd.replace(" (1)", ""), new Uint8Array(storage.LIMIT + 1));
  await assert.rejects(sendFile(link, null, odd.replace(" (1)", ""), 5, undefined, options), (error) => error instanceof Refused && /at most 16777216 bytes/.test(error.message));
  const rows = [];
  answers = [() => offer];
  assert.equal(await receiveFile(link, null, folder, 5, { rules, options: { ...options, provider: "webdav" }, log: { event: (...row) => rows.push(row) } }), false);
  assert.match(rows.at(-1)[2].rule, /pc offers the file through aisense, and webdav is chosen here/);
});

test("interactive storage requires a complete yes before an offer, then the recipient's approval before upload", async (t) => {
  const path = join(temp(t), "large.bin");
  writeFileSync(path, data);
  const { options, calls } = fake({ provider: "aisense" });
  const sent = [];
  const link = Object.assign(Object.create(Link.prototype), {
    key: partnerKey, partner: "pc", async beforeOffer() {}, async send(frame) { sent.push(frame.kind); },
    async wait(kinds, seconds, offer) { return storage.control("decline", offer); },
  });
  let terminal;
  t.mock.getter(process, "stdin", () => terminal);
  const output = t.mock.method(process.stdout, "write");
  // Windows PowerShell 5.1 puts a byte order mark before what it pipes, and one more with $OutputEncoding set to UTF-8.
  const accepted = ["Y\n", " \tYeS \r\n", " Ja \n", "\ufeffy\r\n", "\ufeff\ufeffJA\r\n"];
  const declined = ["", "yes", "\n", "n\n", "no\n", "nei\n", "j\n", "yesterday\n", "yes please\n", "yes\0\n", "yeſ\n",
    "\ufeff\n", "\ufeffn\r\n", "\ufeffy", "y\ufeff\n", " \ufeffy\n"];
  for (const line of [...accepted, ...declined]) {
    terminal = Object.assign(Readable.from([line]), { isTTY: true });
    const attempt = sendFile(link, null, path, 5, undefined, options);
    if (accepted.includes(line)) {
      assert.equal(await attempt, false, "the partner declined");
      assert.deepEqual(sent.splice(0), ["offer"]);
    } else {
      await assert.rejects(attempt, Refused, JSON.stringify(line));
      assert.deepEqual(sent, []);
    }
  }
  assert.ok(output.mock.calls.some(({ arguments: [text] }) => String(text).includes(
    `Allow upload of large.bin via aisense after pc (${partnerKey}) accepts? [y/N]`)));
  assert.deepEqual(calls, [], "no upload without the partner's approval");
});

test("interactive consent distinguishes a download from a receipt for an identical file", async (t) => {
  const folder = temp(t);
  const { options, calls } = fake({ provider: "aisense" });
  const offer = await storage.offer("large.bin", data, options);
  const packet = await storage.pack(data, offer, options);
  const sent = [];
  const link = Object.assign(Object.create(Link.prototype), {
    key: partnerKey, partner: "pc", async startFresh() {}, async keepInbox() {},
    async send(frame) { sent.push(frame.kind); }, async wait(kinds) { return kinds.includes("offer") ? offer : packet; },
  });
  t.mock.getter(process, "stdin", () => ({ isTTY: true }));
  const download = "Download via aisense and save this file? [y/N] ";
  const receipt = "The same file is already here. Send a receipt to pc? [y/N] ";
  for (const [expected, answer, frames] of [[download, "j", ["decline"]], [download, "y", ["accept", "saved"]],
    [receipt, null, ["decline"]], [receipt, "yes please", ["decline"]], [receipt, " JA ", ["saved"]]]) {
    const confirm = t.mock.fn((question) => { assert.equal(question, expected); return answer; });
    assert.equal(await receiveFile(link, null, folder, 5, { options, confirm }), frames.includes("saved"));
    assert.equal(confirm.mock.callCount(), 1);
    assert.deepEqual(sent.splice(0), frames);
    if (expected === download && frames[0] === "decline") assert.deepEqual(readdirSync(folder), []);
  }
  assert.deepEqual(calls.map((c) => c.method), ["POST", "GET"]);
  assert.deepEqual(new Uint8Array(readFileSync(join(folder, "large.bin"))), data);
});

test("the same file offered again is confirmed without a new upload", async (t) => {
  const dir = temp(t);
  const folder = join(dir, "out");
  mkdirSync(folder);
  const path = join(dir, "large.bin");
  writeFileSync(path, data);
  const offer = await storage.offer("large.bin", data);
  const saved = join(folder, "large.bin");
  for (const content of [Uint8Array.of(1, ...data.subarray(1)), Uint8Array.of(...data, 1), data.subarray(1), new Uint8Array()]) {
    writeFileSync(saved, content);
    assert.equal(already(offer, folder), null);
  }
  rmSync(saved);
  assert.equal(already(offer, folder), null);
  mkdirSync(saved);
  assert.equal(already(offer, folder), null);
  rmSync(saved, { recursive: true });
  writeFileSync(saved, data);
  const sent = [];
  const waited = [];
  let answers;
  const link = Object.assign(Object.create(Link.prototype), {
    key: partnerKey, partner: "pc", followsInbox: true, readers: [], async beforeOffer() {}, async startFresh() {}, async keepInbox() {},
    async send(frame) { sent.push(frame); }, async settle() { return []; },
    async wait(kinds, seconds, agreement) { waited.push(kinds); return answers.shift()(agreement); },
  });
  const { options, calls } = fake({ provider: "aisense" });
  options.allowStorage = true;
  const rules = parseRules(["name=large.bin,max-bytes=20000"], storage.LIMIT);
  const rows = [];
  const log = { event: (name, frame, more) => rows.push([name, more?.already]) };
  answers = [() => offer];
  assert.equal(await receiveFile(link, null, folder, 5, { rules, options, log }), true);
  assert.deepEqual(sent.splice(0), [storage.control("saved", offer)]);
  assert.deepEqual(rows.splice(0), [["offer_received", undefined], ["approved", undefined], ["saved_local", true], ["receipt_sent", undefined]]);
  answers = [() => offer];
  assert.equal(await receiveFile(link, null, folder, 5, { rules: parseRules(["name=other.bin"]), options }), false);
  assert.deepEqual(sent.splice(0), [storage.control("decline", offer)]);
  // The sender takes that answer to a large offer, with nothing uploaded, and not to a small one.
  answers = [(made) => storage.control("saved", made)];
  assert.equal(await sendFile(link, null, path, 5, log, options), true);
  assert.deepEqual(rows.splice(0), [["offer_sent", undefined], ["saved_receipt", undefined]]);
  assert.deepEqual(sent.splice(0).map((frame) => frame.kind), ["offer"]);
  assert.deepEqual(waited.at(-1), ["accept", "decline", "saved"]);
  assert.equal(calls.length, 0, "the store is not asked for anything");
  const timesOut = () => Link.prototype.wait.call(link, ["saved"], 0);
  const small = join(dir, "small.bin");
  writeFileSync(small, "x");
  answers = [timesOut];
  await assert.rejects(sendFile(link, { call: () => ({ ...offer, v: 1 }) }, small, 5, undefined, options));
  assert.deepEqual(waited.at(-1), ["accept", "decline"]);
  answers = [(made) => storage.control("accept", made), timesOut];
  await assert.rejects(sendFile(link, null, path, 5, undefined, options), /Saving is not confirmed\..* Send the same file again while pc is receiving\./);
});

test("a name another file has in the folder declines the offer before any content is asked for, small or large", async (t) => {
  const folder = temp(t);
  const place = join(folder, "file.bin");
  const small = Uint8Array.of(1, 2, 3, 4);
  const offers = [[{ v: 1, kind: "offer", id: "ab".repeat(16), name: "file.bin", size: small.length, sha256: digest(small) }, small], [await storage.offer("file.bin", data), data]];
  const sent = [];
  const asked = [];
  let offer;
  const link = Object.assign(Object.create(Link.prototype), {
    key: partnerKey, partner: "pc", followsInbox: true, readers: [], async startFresh() {}, async keepInbox() {}, async describe() { return null; },
    async send(frame) { sent.push(frame.kind); }, async settle() { return []; }, async wait() { return offer; }, replyAddress() { return null; },
  });
  const { options, calls } = fake({ provider: "aisense" });
  options.allowStorage = true;
  const addon = { call(command) { asked.push(command); return offer; } };
  const rules = parseRules(["name=*.bin,max-bytes=20000"], storage.LIMIT);
  for (const [one, bytes] of offers) {
    offer = one;
    assert.equal(occupied(offer, folder), false, "nothing is there");
    for (const other of [Uint8Array.of(bytes[0] ^ 1, ...bytes.subarray(1)), Uint8Array.of(...bytes, 1), bytes.subarray(1), new Uint8Array(), null]) {
      if (other) writeFileSync(place, other);
      else mkdirSync(place);
      const rows = [];
      assert.equal(await receiveFile(link, addon, folder, 5, { rules, options, log: { event: (name, frame, more) => rows.push([name, more?.rule]) } }), false);
      assert.deepEqual(sent.splice(0), ["decline"]);
      assert.deepEqual(rows, [["offer_received", undefined], ["declined", "the name is in use in the receiving folder"]]);
      if (other) assert.deepEqual(new Uint8Array(readFileSync(place)), other);
      rmSync(place, { recursive: true });
    }
    writeFileSync(place, "other");
    const rows = [];
    assert.equal(await receiveFile(link, addon, folder, 5, { rules: parseRules(["name=no.bin"]), options, log: { event: (name, frame, more) => rows.push(more?.rule) } }), false);
    assert.match(rows.at(-1), /^no rule fits/, "a rule that does not fit is the reason given");
    if (one.v === 1) {
      assert.equal(await receiveFile(link, addon, folder, 5, { confirm: async () => assert.fail("nobody is asked"), options }), false);
    }
    sent.length = 0;
    writeFileSync(place, bytes);
    assert.equal(occupied(offer, folder), false, "the file itself is not in its own way");
    rmSync(place);
  }
  assert.deepEqual([...new Set(asked)], ["inspect"], "the add-on is never asked to save");
  assert.equal(calls.length, 0, "the store is not asked for anything");
});

test("a local transport never uses storage or sends a large offer, even when allowed", async (t) => {
  const dir = temp(t);
  const path = join(dir, "large.bin");
  writeFileSync(path, data);
  const sent = [];
  const { options, calls } = fake();
  const link = Object.assign(Object.create(CarriedLink.prototype), {
    key: partnerKey, partner: "pc", async send(frame) { sent.push(frame); }, async wait() { return storage.offer("large.bin", data); },
    async startFresh() {}, async answerSeconds() { return 1; }, async settle() { return []; },
  });
  options.allowStorage = true;
  await assert.rejects(sendFile(link, null, path, 1, undefined, options), Refused);
  assert.deepEqual(sent, []);
  const accepted = await receiveFile(link, null, dir, 1, { rules: parseRules(["name=large.bin"]), options });
  assert.equal(accepted, false);
  assert.deepEqual(sent.map((frame) => frame.kind), ["decline"]);
  assert.equal(calls.length, 0);
});

/** An API on loopback that answers as AiSense Storage does, reached as the program reaches it. */
async function api(t) {
  const store = { objects: new Map(), seen: [], tokens: new Map(), answer: null, given: (token) => ({ delete_token: token, delete_url: "https://other.invalid/donotuse" }) };
  const server = createServer(async (req, res) => {
    store.seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization, length: req.headers["content-length"], type: req.headers["content-type"] });
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = Buffer.concat(parts);
    const json = (status, value) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    if (req.url === "/store/max_downloads/3") {
      const form = await new Response(body, { headers: req.headers }).formData();
      const blob = Buffer.from(await form.get("file").arrayBuffer());
      const [object, token] = [randomUUID(), randomBytes(32).toString("hex")];
      store.objects.set(object, blob);
      store.tokens.set(object, token);
      return json(200, { storage_id: object, sha256_hash: sha(blob), bytes: blob.length, ...store.given(token) });
    }
    const [, , object, action, digest] = req.url.split("/");
    if (req.method === "GET") {
      const blob = store.objects.get(object);
      return blob && action === "sha256" && sha(blob) === digest ? res.end(blob) : json(404, { error: "Storage id unknown" });
    }
    if (store.answer) return store.answer(res, object);
    if (action !== "delete" || body.length || req.headers.authorization !== "Bearer " + store.tokens.get(object)) return json(403, { error: "no" });
    store.objects.delete(object);
    return json(200, { ok: true, id: object, deleted: true });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => { server.close(done); server.closeAllConnections(); }));
  store.url = `http://127.0.0.1:${server.address().port}/store`;
  const reach = direct();
  // The address of AiSense Storage is fixed in the program, so the request is turned to loopback on its way.
  store.options = (provider) => ({ provider, url: store.url, authorization: "Basic b3duZXI6cGFzcw==", allowStorage: true,
    fetch: (url, init) => reach(url.replace("https://aisenseapi.com/services/v1/storage", store.url), init) });
  store.deletions = () => store.seen.filter(({ url }) => url.endsWith("/delete"));
  return store;
}

/** A send to a partner who answers decision to the offer, fetches the object and answers last. What was told is gathered. */
function sending(t, path, store) {
  const told = { out: "", err: "", frames: [], rows: [] };
  for (const [stream, name] of [[process.stdout, "out"], [process.stderr, "err"]]) {
    const write = stream.write.bind(stream);
    t.mock.method(stream, "write", (text, ...rest) => { told[name] += text; return write(text, ...rest); });
  }
  const send = async (last, { provider = "aisense", decision = "accept", timeout = 60, options = store.options(provider), fetches = true } = {}) => {
    Object.assign(told, { out: "", err: "", frames: [], rows: [] });
    const link = Object.assign(Object.create(Link.prototype), {
      key: partnerKey, partner: "pc", followsInbox: true, readers: [], async beforeOffer() {}, async keepInbox() {}, async settle() { return []; },
      async send(frame) { told.frames.push(frame); },
      async wait(kinds, seconds, offer) {
        if (kinds.includes("accept")) return storage.control(decision, offer);
        if (fetches) assert.deepEqual(await storage.unpack(offer, told.frames.at(-1), approved(options)), data);
        if (last instanceof Error) throw last;
        return storage.control(last, offer);
      },
    });
    return sendFile(link, null, path, timeout, { event: (name, frame, more) => told.rows.push([name, more]) }, options);
  };
  // The token is for the sender's process and the store, and nothing else gets it.
  const noToken = () => {
    for (const token of store.tokens.values()) assert.ok(!JSON.stringify(told).includes(token));
  };
  return { send, told, noToken };
}

test("the encrypted file is deleted when the partner has answered, and the token is told to nobody else", async (t) => {
  const path = join(temp(t), "large.bin");
  writeFileSync(path, data);
  const store = await api(t);
  const { send, told, noToken } = sending(t, path, store);
  for (const provider of ["aisense", "custom"]) {
    for (const last of ["saved", "failed"]) {
      store.seen.length = 0;
      if (last === "saved") {
        assert.equal(await send(last, { provider }), true);
        assert.match(told.out, /\nReceived by pc: .*\nThe encrypted file is deleted from the storage service\.\n$/);
      } else {
        await assert.rejects(send(last, { provider }), /could not save and check the file/);
        assert.match(told.out, /\nThe encrypted file is deleted from the storage service\.\n$/);
      }
      assert.deepEqual(told.rows.slice(-2).map(([name]) => name), [last === "saved" ? "saved_receipt" : "failed_by_peer", "object_deleted"]);
      const packet = told.frames.at(-1);
      assert.deepEqual(store.seen.map(({ method, url }) => [method, url]), [["POST", "/store/max_downloads/3"],
        ["GET", `/store/${packet.object}/sha256/${packet.blob_sha256}`], ["POST", `/store/${packet.object}/delete`]]);
      // The token takes the place of the owner's own authorization for the deletion, and of nothing else.
      const own = provider === "custom" ? "Basic b3duZXI6cGFzcw==" : undefined;
      assert.deepEqual(store.seen.map(({ authorization }) => authorization), [own, own, "Bearer " + store.tokens.get(packet.object)]);
      assert.deepEqual([store.seen.at(-1).length, store.seen.at(-1).type], ["0", undefined]);
      assert.equal(store.objects.size, 0);
      assert.equal(told.err, "");
      noToken();
    }
  }
});

test("without an answer, or in a store of the owner's, the encrypted file is left", async (t) => {
  const dir = temp(t);
  const path = join(dir, "large.bin");
  writeFileSync(path, data);
  const store = await api(t);
  const { send, told } = sending(t, path, store);
  // The partner may still be fetching it, and a file that arrives unconfirmed is better than one that does not.
  for (const last of [new Error("Timed out."), new ChannelGone("gone")]) {
    await assert.rejects(send(last), /Saving is not confirmed/);
    assert.equal(told.rows.at(-1)[0], "data_sent");
  }
  assert.equal(store.objects.size, 2);
  assert.deepEqual(store.deletions(), []);
  store.seen.length = 0;
  for (const decision of ["decline", "saved"]) assert.equal(await send("saved", { decision }), decision === "saved");
  assert.deepEqual(store.seen, []);
  const shared = join(dir, "shared");
  mkdirSync(shared);
  const folder = { ...optionsFor({}, partnerKey, { AAMIO_BIG_FILES_STORAGE: "folder", AAMIO_STORAGE_DIR: shared }), allowStorage: true };
  assert.equal(await send("saved", { options: folder }), true);
  assert.deepEqual(readdirSync(shared), [told.frames.at(-1).object]);
  const methods = [];
  const dav = { ...store.options("webdav"), fetch: async (url, { method }) => { methods.push(method); return new Response(null, { status: 201 }); } };
  assert.equal(await send("saved", { options: dav, fetches: false }), true);
  assert.deepEqual(methods, ["PUT"]);
  assert.equal(told.err, "");
  assert.doesNotMatch(told.out, /The encrypted file/);
});

test("a deletion that is not confirmed changes nothing", async (t) => {
  const path = join(temp(t), "large.bin");
  writeFileSync(path, data);
  const store = await api(t);
  const { send, told, noToken } = sending(t, path, store);
  const says = (body, status = 200) => (res, object) => res.writeHead(status, status === 302 ? { Location: store.url } : {}).end(body.replace("NAME", object));
  const unconfirmed = "The storage service did not confirm the deletion.";
  for (const [answer, why, timeout, left = 1] of [
    [says("no", 403), "The storage service answered with HTTP 403."], [says("", 500), "The storage service answered with HTTP 500."],
    [says("", 302), "The storage service answered with HTTP 302."],
    [says("<html>Welcome</html>"), unconfirmed], [says("", 204), unconfirmed], [says("[true]"), unconfirmed], [says("null"), unconfirmed],
    [says('{"ok":true,"id":"NAME","deleted":false}'), unconfirmed], [says('{"ok":true,"deleted":true}'), unconfirmed],
    [says('{"ok":true,"id":"x","deleted":true}'), unconfirmed], [says('{"ok":true,"id":"NAME","deleted":1}'), unconfirmed],
    [says('{"ok":false,"id":"NAME","deleted":true}'), unconfirmed], [says('{"ok":null,"id":"NAME","deleted":true}'), unconfirmed],
    [(res) => res.destroy(), "Could not complete the request to the storage service."],
    // The copy is gone and the word of it is lost, so nobody here knows: it must not be said to be there.
    [(res, object) => { store.objects.delete(object); res.destroy(); }, "Could not complete the request to the storage service.", undefined, 0],
    [() => {}, "The storage service did not answer in 2 s.", 3],
  ]) {
    store.answer = answer;
    store.seen.length = 0;
    store.objects.clear();
    assert.equal(await send("saved", { timeout }), true, why);
    assert.equal(told.err, `Deletion of the encrypted file was not confirmed. ${why} The copy may remain until it expires.\n`);
    assert.match(told.out, /\nReceived by pc: .*\n$/);
    assert.deepEqual(told.rows.at(-1), ["deletion_unconfirmed", { detail: why }]);
    assert.equal(store.deletions().length, 1);
    assert.equal(store.objects.size, left);
    noToken();
  }
});

test("only a token as the store makes them is sent, once, and to the store that gave it", async (t) => {
  const path = join(temp(t), "large.bin");
  writeFileSync(path, data);
  const store = await api(t);
  const { send, told } = sending(t, path, store);
  const good = "ab".repeat(32);
  for (const token of [undefined, null, "", good.slice(1), good + "0", good.toUpperCase(), "g".repeat(64), good + "\n", good + "\r\nX-Other: 1", 5, [good]]) {
    store.given = () => ({ delete_token: token });
    assert.equal(await send("saved"), true);
    assert.equal(told.err, "Deletion of the encrypted file was not confirmed. The storage service gave no token to delete it with. The copy may remain until it expires.\n");
  }
  assert.deepEqual(store.deletions(), []);
  store.given = (token) => ({ delete_token: token });
  const timeouts = t.mock.method(AbortSignal, "timeout").mock;
  const options = { ...approved(store.options("custom")), seconds: 150 };
  const packet = await storage.pack(data, await storage.offer("large.bin", data, options), options);
  assert.ok(!JSON.stringify(packet).includes(store.tokens.get(packet.object)));
  for (const [given, other] of [[{ ...packet }, options], [packet, { ...options, url: "https://other.invalid/store" }], [packet, { ...options, provider: "aisense" }]]) {
    await assert.rejects(storage.remove(given, other), { reason: "wrong_transfer" });
  }
  assert.deepEqual(store.deletions(), []);
  assert.equal(await storage.remove(packet, options), true);
  assert.deepEqual(timeouts.calls.slice(-2).map(({ arguments: [ms] }) => ms), [150_000, 15_000], "a slow store is not waited for as long as an upload");
  assert.equal(store.objects.has(packet.object), false);
});

test("remove deletes once for a packet, however often it is called, and again only after one that failed", async (t) => {
  const store = await api(t);
  const options = approved(store.options("custom"));
  const packed = async () => storage.pack(data, await storage.offer("large.bin", data, options), options);
  const packet = await packed();
  const remove = () => storage.remove(packet, options);
  store.answer = (res) => res.destroy();
  for (const outcome of await Promise.allSettled([remove(), remove()])) assert.match(outcome.reason?.message, /Could not complete the request/);
  assert.equal(store.deletions().length, 1);
  store.answer = null;
  assert.deepEqual(await Promise.all([remove(), remove()]), [true, true]);
  assert.equal(await remove(), true);
  assert.equal(store.deletions().length, 2);
  assert.equal(store.objects.size, 0);
  await assert.rejects(storage.remove(packet, { ...options, url: "https://other.invalid/store" }), { reason: "wrong_transfer" });
  // A confirmation need not say ok.
  store.answer = (res, id) => res.end(JSON.stringify({ id, deleted: true }));
  assert.equal(await storage.remove(await packed(), options), true);
});
