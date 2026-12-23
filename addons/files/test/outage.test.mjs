// A wait over HTTPS goes on when what comes back says nothing about the channel: the connection is refused, broken off or
// quiet, or something on the way answers for the service. With the core's own client, against a server on the loopback.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Aamio, AamioError } from "../../../src/aamio.js";
import { Link } from "../src/transfer.js";

const key = "P".repeat(43);
const w = "a".repeat(20);
const offer = { v: 1, kind: "offer", id: "ab".repeat(16), name: "a.txt", size: 1, sha256: "0".repeat(64) };
const message = (seq, frame) => ({ seq, from: key, verified: true, frame });
const page = (messages = [], more = {}) => ({ exists: true, messages, instance: "i", created_at: 1, ...more });

const hangUp = (req) => req.socket.destroy();
const cutShort = (req, res) => {
  res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "500" });
  res.write('{"exists": tr', () => setTimeout(() => req.socket.destroy(), 50));
};
const says = (status, body) => (req, res) => {
  res.writeHead(status, { "Content-Type": typeof body === "string" ? "text/html" : "application/json" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};

/** A link whose channel the server answers for, one of answers for each read and the last of them from then on. */
async function linked(t, answers, timeout = 10) {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(req.url);
    (answers.length > 1 ? answers.shift() : answers[0])(req, res);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const home = mkdtempSync(join(tmpdir(), "aamio-files-outage-"));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(home, { recursive: true, force: true });
  });
  const channel = { label: "inbox", w, read_key: "r".repeat(20), after: 0, instance: "i", created_at: 1, expire_at: 4102444800 };
  const runtime = {
    home, client: new Aamio({ base: `http://127.0.0.1:${server.address().port}` }), state: { peers: {} },
    partnerByKey: () => ({ name: "pc", key }), partnerByName: () => null, transportService: () => ({ config: { routes: () => [] } }),
    async ensureInbox() { return channel; }, async publishPresence() { return null; }, async saveState() {}, async saveJson() {},
    readEntry: (from, raw) => ({ seq: raw.seq, verified: true, encrypted: true, signed: true, from_key: key, body: { reply_to: "b".repeat(20), data: { files: raw.frame } } }),
  };
  const lines = [];
  t.mock.method(process.stderr, "write", (text) => lines.push(String(text)));
  return { link: new Link(runtime, AamioError, key, channel, timeout), runtime, server, seen, lines };
}

test("a wait goes on through dropped connections, an answer cut short and a 502, and says each stretch once", async (t) => {
  const { link, seen, lines } = await linked(t, [hangUp, says(502, "<html>"), says(200, page()), cutShort, says(200, page([message(1, offer)]))]);
  assert.deepEqual(await link.wait(["offer"], 30), offer);
  assert.equal(seen.length, 5);
  assert.deepEqual(lines, ["No answer from aamio (no connection). Trying again.\n", "No answer from aamio (no connection). Trying again.\n"]);
});

test("a break that lasts ends when the wait does, asked in growing pauses and said once", async (t) => {
  const { link, seen, lines } = await linked(t, [says(503, "")]);
  await assert.rejects(link.wait(["offer"], 2), /Timed out waiting for offer/);
  assert.ok(seen.length >= 2 && seen.length <= 4, `${seen.length} reads in two seconds`);
  assert.deepEqual(lines, ["No answer from aamio (HTTP 503). Trying again.\n"]);
});

test("a rate limit is waited out without a word, and a refused connection is a break too", async (t) => {
  const { link, server, lines } = await linked(t, [says(429, { error: "Too many" })]);
  assert.equal(await link.ask(link.readers[0], 0, 1), null);
  assert.deepEqual(lines, []);
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  assert.equal(await link.ask(link.readers[0], 0, 1), null);
  assert.deepEqual(lines, ["No answer from aamio (no connection). Trying again.\n"]);
});

test("a connection that goes quiet is let go a minute after the read should have been answered", async (t) => {
  const { link, lines } = await linked(t, [() => {}]);
  const asked = [];
  const real = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (milliseconds) => {
    asked.push(milliseconds);
    return real(100);
  });
  assert.equal(await link.ask(link.readers[0], 3, 32), null);
  assert.deepEqual(asked, [63000]);
  assert.deepEqual(lines, ["No answer from aamio (no connection). Trying again.\n"]);
});

test("an answer about the read itself still ends the wait at once, and a fault in the program is said as it is", async (t) => {
  for (const status of [302, 400, 401, 403, 404]) {
    const { link, seen } = await linked(t, [says(status, { error: "no" })]);
    await assert.rejects(link.wait(["offer"], 10), new RegExp(`Could not read the file channel \\(HTTP ${status}\\)`));
    assert.equal(seen.length, 1);
    t.mock.restoreAll();
  }
  const { link, runtime, lines } = await linked(t, [hangUp]);
  runtime.client = { request: async () => runtime.nothing.here };
  await assert.rejects(link.wait(["offer"], 10), TypeError);
  assert.deepEqual(lines, []);
});

test("a receive asks until it knows what was there before it started", async (t) => {
  const old = { ...offer, id: "cd".repeat(16) };
  const { link } = await linked(t, [hangUp, says(502, "<html>"), says(200, page([message(1, old)], { count: 1 })), says(200, page([message(1, old), message(2, offer)], { count: 2 }))]);
  const out = t.mock.method(process.stdout, "write");
  await link.startFresh();
  assert.equal(link.readers[0].floor, 1);
  assert.deepEqual(await link.wait(["offer"], 10), offer);
  assert.ok(out.mock.calls.some(({ arguments: [text] }) => String(text).includes(old.id)), "the offer from before is named as passed over");
  const { link: gone } = await linked(t, [hangUp], 1);
  await assert.rejects(gone.startFresh(), /Timed out waiting for aamio to answer/);
});
