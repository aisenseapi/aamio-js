/**
 * aamio guide verify, against testdata/guide_vectors.json and against servers of the test's own.
 *
 * The file is made by tests/make_guide_vectors.py in aamio-python with signatures by OpenSSL, and that client is held to
 * it too, so a guide one client verifies or refuses is verified or refused alike by the other. The rest is what a file of
 * cases cannot show: how a file is fetched, how a name is looked up, what is written beside the home, and what the
 * command prints.
 *
 * Nothing here asks aamio.at, another domain or Verifyum. The servers listen on this machine alone, and AAMIO_HOME, HOME
 * and USERPROFILE point into the test's own folder.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { Resolver } from "node:dns/promises";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EXITS, GUIDE_URL, fetchFile, folderOf, lookUp, told, verifyGuide, world } from "../src/node-guide.js";
import { VECTORS, put } from "./guide-world.mjs";

const RELEASED = { keys: world.keys, newest: world.newest };
const CASES = Object.fromEntries(VECTORS.cases.map((one) => [one.name, one]));
const THREE = ["/llms.txt", "/llms.txt.jws", "/llms.txt.jws.verifyum.json"];
const bin = fileURLToPath(new URL("../bin/aamio.js", import.meta.url));
const FIRST = `Guide verified

  Revision      7
  Signatures    Ed448 (2/3)
  DNS           5/5 domains
  Verifyum      Finalized (+137s)
  Valid until   2028-02-19`;

/** A folder of the test's own, gone when the test is. */
function folder(t) {
  const root = mkdtempSync(join(tmpdir(), "aamio-guide-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function remembered(home, names) {
  mkdirSync(folderOf(home), { recursive: true });
  for (const name of names) writeFileSync(join(folderOf(home), name), "");
}

const statuses = (answer) => Object.fromEntries(Object.entries(answer.files ?? {}).map(([path, one]) => [path, one.status]));

test("every case ends as it has to", async (t) => {
  const root = folder(t);
  for (const [i, given] of VECTORS.cases.entries()) {
    const home = join(root, `home-${i}`);
    const made = put(given);
    if (given.known) remembered(home, given.known);
    const answer = await verifyGuide(home, given.all === true);
    const said = `${given.name}: ${JSON.stringify(answer)}`;
    assert.deepEqual([answer.status, answer.error_code], [given.status, given.error_code], said);
    if (answer.status !== "verified") assert.ok(answer.error && !answer.error.endsWith(".") && answer.fix.endsWith("."), said);
    if (given.matching !== undefined) assert.equal(answer.dns.matching, given.matching, said);
    if (given.expect_files) assert.deepEqual(statuses(answer), given.expect_files, said);
    assert.equal("files" in answer, given.status === "verified" || ["file_changed", "file_unavailable", "files_unclear"].includes(given.error_code), said);
    // Only what was wrong is looked at twice: what could not be had is not, and neither is a guide that has run out.
    assert.equal(made.asked.filter((url) => url === GUIDE_URL).length, given.status === "invalid" ? 2 : 1, said);
    assert.ok(!existsSync(home), "no home is made");
    const kept = existsSync(folderOf(home)) ? readdirSync(folderOf(home)) : [];
    const whole = "files" in answer || answer.error_code === "guide_conflict" ? [`${answer.revision}-${answer.package_id}`] : [];
    assert.deepEqual([...new Set([...(given.known ?? []), ...whole])].sort(), kept.sort(), `nothing but a verified guide is remembered: ${said}`);
  }
});

test("this client carries what was released", () => {
  assert.deepEqual(RELEASED, VECTORS.released);
});

test("the answer and the words for it", async (t) => {
  const home = join(folder(t), "home");
  put(CASES["with the three files it names"]);
  const answer = await verifyGuide(home, true);
  assert.deepEqual(Object.keys(answer), ["status", "revision", "issued_at", "valid_until", "signatures", "dns", "verifyum", "package_id", "history", "files"]);
  assert.deepEqual(Object.keys(answer.files), [...THREE, "/llms-verify.md", "/api.md", "/llms-full.txt"]);
  assert.ok(Object.values(answer.files).every((one) => /^[0-9a-f]{64}$/.test(one.sha256)));
  assert.deepEqual(answer.signatures, { algorithm: "Ed448", valid: 2, keys: 3, by: ["k1", "k2"] });
  assert.deepEqual(answer.dns, { matching: 5, needed: 3, domains: { "aamio.at": "match", "aamio.no": "match", "aamio.pl": "match", "aamio.org": "match", "aamio.la": "match" } });
  assert.deepEqual(answer.verifyum, { status: "finalized", proof: "https://70123456789abcdefghjkmnpqr.verifyum.com/", block_time: "2027-01-15T08:02:17Z", seconds: 137 });
  assert.deepEqual([answer.issued_at, answer.valid_until], ["2027-01-15T08:00:00Z", "2028-02-19T08:00:00Z"]);
  assert.deepEqual(answer.history, { first: true, saved: true, folder: `${home}-guide` });
  assert.equal(told(answer), `${FIRST}\n  Files         6/6 verified`);
  assert.equal(told(answer, true), `\u2713 ${FIRST}\n  Files         6/6 verified`);
  const again = await verifyGuide(home);
  assert.equal(again.history.first, false);
  assert.equal(told(again), FIRST);
});

test("a guide that fails is told in three lines, and a file that fails under what was verified", async (t) => {
  const root = folder(t);
  for (const [name, head] of [["the text a byte longer", "Guide not verified"], ["long after", "Guide expired"], ["not there: /llms.txt", "Guide could not be checked"]]) {
    put(CASES[name]);
    const answer = await verifyGuide(join(root, "home"));
    const lines = told(answer, true).split("\n");
    assert.deepEqual([lines.length, lines[0], lines[1], lines[3]], [4, `\u2717 ${head}`, "", `  ${answer.fix}`]);
    assert.equal(lines[2].toLowerCase(), `  ${answer.error}.`.toLowerCase());
  }
  put(CASES["a file it names, changed"]);
  assert.equal(told(await verifyGuide(join(root, "home"), true)), `${FIRST.replace("Guide verified", "Not every file verified")}
  Files         5/6 verified

  Not the file the guide names: https://aamio.at/api.md.
  The guide itself is verified. Do not follow a file that is not.`);
});

test("both kinds of trouble with the files are told", async (t) => {
  put(CASES["one changed and one not there"]);
  const answer = await verifyGuide(join(folder(t), "home"), true);
  assert.equal(answer.error, "not the file the guide names: https://aamio.at/llms-full.txt, and could not be fetched: https://aamio.at/api.md (HTTP 404)");
});

test("a second look does not take the first one's note for an older check", async (t) => {
  const home = join(folder(t), "home");
  const made = put(CASES["a file it names, changed"]);
  const answer = await verifyGuide(home, true);
  assert.equal(made.asked.filter((url) => url === GUIDE_URL).length, 2);
  assert.deepEqual([answer.error_code, answer.history.first, answer.history.saved], ["file_changed", true, true]);
  assert.equal((await verifyGuide(home, true)).history.first, false);
});

test("which domains were quiet is said", async (t) => {
  const home = join(folder(t), "home");
  put(CASES["two domains, two with none and one with other keys"]);
  const answer = await verifyGuide(home);
  assert.deepEqual(answer.dns.domains, { "aamio.at": "match", "aamio.no": "none", "aamio.pl": "differs", "aamio.org": "match", "aamio.la": "none" });
  assert.match(answer.error, /No record came from aamio\.no, aamio\.la$/);
  assert.doesNotMatch(answer.fix, /Do not follow/);
  put(CASES["two domains, and three that do not answer"]);
  assert.equal((await verifyGuide(home)).dns.domains["aamio.la"], "unanswered");
});

test("a guide put out between two of its files is fetched again", async (t) => {
  const made = put(CASES["the text a byte longer"]);
  const first = world.fetch;
  world.fetch = async (url, most) => {
    const data = await first(url, most);
    if (url.endsWith(THREE[2])) made.files = VECTORS.files;
    return data;
  };
  assert.equal((await verifyGuide(join(folder(t), "home"))).status, "verified");
  assert.equal(made.asked.filter((url) => url === GUIDE_URL).length, 2);
});

test("a newer guide refuses the older one from then on, and a conflict is remembered after one of the two is gone", async (t) => {
  const root = folder(t);
  const home = join(root, "home");
  put(CASES["the guide, its signatures and its proof"]);
  assert.equal((await verifyGuide(home)).status, "verified");
  writeFileSync(join(folderOf(home), `8-${"c".repeat(64)}`), "");
  const answer = await verifyGuide(home);
  assert.equal(answer.error_code, "guide_older");
  assert.match(answer.error, /revision 7.*revision 8/);
  assert.equal((await verifyGuide(join(root, "other"))).status, "verified", "another home has a memory of its own");
  const torn = join(root, "torn");
  remembered(torn, [`7-${"a".repeat(64)}`]);
  for (let i = 0; i < 2; i++) assert.equal((await verifyGuide(torn)).error_code, "guide_conflict");
  assert.equal(readdirSync(folderOf(torn)).length, 2);
});

test("many checks at once leave one note", async (t) => {
  const home = join(folder(t), "home");
  put(CASES["the guide, its signatures and its proof"]);
  const answers = await Promise.all(Array.from({ length: 12 }, () => verifyGuide(home)));
  assert.ok(answers.every((answer) => answer.status === "verified" && answer.history.saved));
  const names = readdirSync(folderOf(home));
  assert.equal(names.length, 1);
  const note = JSON.parse(readFileSync(join(folderOf(home), names[0]), "utf8"));
  assert.deepEqual(note, { revision: 7, package_id: answers[0].package_id, shake256: note.shake256, verified_at: "2027-01-15T09:00:00Z" });
  assert.match(note.shake256, /^[0-9a-f]{64}$/);
});

test("a memory that cannot be read verifies nothing, and one that cannot be written is said", async (t) => {
  const root = folder(t);
  const made = put(CASES["the guide, its signatures and its proof"]);
  writeFileSync(join(root, "home-guide"), "a file where the folder goes");
  const unread = await verifyGuide(join(root, "home"));
  assert.deepEqual([unread.status, unread.error_code], ["unavailable", "history_unreadable"]);
  assert.ok(unread.error.includes(join(root, "home-guide")));
  assert.deepEqual(made.asked, [], "and nothing is asked of the network for it");
  // The folder would lie in a folder that is a file, which no system lets anyone make.
  const home = join(root, "home-guide", "in", "it");
  const answer = await verifyGuide(home).catch((error) => error);
  if (answer.status === "verified") {
    assert.equal(answer.history.saved, false);
    assert.equal(told(answer), `${FIRST}\n\n  ${home}-guide could not be written (${answer.history.error}), so the next check cannot tell an older guide from this one.`);
  } else {
    assert.equal(answer.error_code, "history_unreadable", "where the system says of such a folder that it cannot be read");
  }
});

test("a link to nowhere where the folder goes is a memory that cannot be written", async (t) => {
  const root = folder(t);
  put(CASES["the guide, its signatures and its proof"]);
  // A junction is the link anyone can make on Windows, and elsewhere the word means nothing.
  symlinkSync(join(root, "gone"), join(root, "home-guide"), "junction");
  const { status, history } = await verifyGuide(join(root, "home"));
  assert.deepEqual([status, history.first, history.saved], ["verified", true, existsSync(join(root, "gone"))], JSON.stringify(history));
  assert.equal("error" in history, !history.saved);
});

/** A server on this machine that gives every connection the same bytes, and keeps what it was asked. */
async function answers(t, parts, pause = 0) {
  const asked = [];
  const open = new Set();
  const server = createServer((socket) => {
    open.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => open.delete(socket));
    socket.once("data", async (data) => {
      asked.push(data.toString("latin1"));
      for (const part of parts) {
        if (socket.destroyed) return;
        socket.write(part, "latin1");
        if (pause) await new Promise((done) => { setTimeout(done, pause); });
      }
      if (!pause) socket.end();
    });
  });
  await new Promise((done) => { server.listen(0, "127.0.0.1", done); });
  t.after(() => {
    for (const socket of open) socket.destroy();
    server.close();
  });
  return { url: `http://127.0.0.1:${server.address().port}/llms.txt`, asked };
}

test("a file comes whole and is asked for plainly, in one piece or in chunks", async (t) => {
  const whole = await answers(t, ["HTTP/1.1 200 OK\r\nContent-Length: 5\r\nSet-Cookie: a=b\r\n\r\nhe\r\nj"]);
  for (let i = 0; i < 2; i++) assert.equal((await fetchFile(whole.url, 5)).toString(), "he\r\nj");
  for (const head of whole.asked.map((text) => text.toLowerCase())) {
    assert.match(head, /^get \/llms\.txt http\/1\.1\r\n/);
    assert.match(head, /\r\naccept-encoding: identity\r\n/);
    assert.doesNotMatch(head, /cookie:|authorization:/);
  }
  const chunks = await answers(t, ["HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nhe\r\n", "3\r\nj\r\n\r\n", "0\r\n\r\n"]);
  assert.equal((await fetchFile(chunks.url, 10)).toString(), "hej\r\n");
});

test("what is not a whole file is none", async (t) => {
  for (const [name, text, said] of [
    ["moved", "HTTP/1.1 302 Found\r\nLocation: https://aamio.la/llms.txt\r\nContent-Length: 0\r\n\r\n", /^HTTP 302$/],
    ["not there", "HTTP/1.1 404 Not Found\r\nContent-Length: 2\r\n\r\nno", /^HTTP 404$/],
    ["a range", "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-1/5\r\nContent-Length: 2\r\n\r\nhe", /^HTTP 206$/],
    ["a range called whole", "HTTP/1.1 200 OK\r\nContent-Range: bytes 0-1/5\r\nContent-Length: 2\r\n\r\nhe", /^HTTP 200$/],
    ["another success", "HTTP/1.1 203 Non-Authoritative\r\nContent-Length: 2\r\n\r\nhe", /^HTTP 203$/],
    ["cut short", "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhe", /^(UND_ERR_SOCKET|UND_ERR_RES_CONTENT_LENGTH_MISMATCH|a part of the file)$/],
    ["cut short in chunks", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhe", /^(UND_ERR_SOCKET|HPE_[A-Z_]+)$/],
    ["no length at all", "HTTP/1.1 200 OK\r\n\r\nhej", /^an answer that cannot be read as the file it is$/],
    ["packed", "HTTP/1.1 200 OK\r\nContent-Encoding: x-other\r\nContent-Length: 3\r\n\r\nhej", /^an answer that cannot be read as the file it is$/],
    ["packed as gzip, which it is not", "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: 3\r\n\r\nhej", /^(Z_[A-Z_]+|TypeError|an answer that cannot be read as the file it is)$/],
    ["nothing in it", "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n", /^a part of the file$/],
    ["too long", `HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n${"x".repeat(11)}`, /^more than 10 bytes$/],
    ["no HTTP", "SSH-2.0-x\r\n", /HPE_|HTTP/],
    ["nothing", "", /^UND_ERR_SOCKET$/],
  ]) {
    const { url } = await answers(t, text ? [text] : []);
    await assert.rejects(fetchFile(url, 10), (error) => said.test(error.message) || assert.fail(`${name}: ${error.message}`));
  }
  const taken = createServer();
  await new Promise((done) => { taken.listen(0, "127.0.0.1", done); });
  const { port } = taken.address();
  await new Promise((done) => { taken.close(done); });
  await assert.rejects(fetchFile(`http://127.0.0.1:${port}/llms.txt`, 10), { message: "ECONNREFUSED" });
});

test("a server that never ends is left", async (t) => {
  const servers = await Promise.all([
    ["HTTP/1.1 200 OK\r\nContent-Length: 9000\r\n\r\n", "x"],
    ["HTTP/1.1 200 OK\r\nX-Slow: ", "x"],
    ["HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2;x=", "x"],
    ["HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nhi\r\n0\r\nX: ", "x"],
    ["", "HTTP/1.1 102 Processing\r\n\r\n"],
    ["", ""],
  ].map(([start, drop]) => answers(t, [start, ...Array(400).fill(drop)], 50)));
  world.requestMs = 1000;
  t.after(() => { world.requestMs = 30_000; });
  const began = Date.now();
  await Promise.all(servers.map(({ url }) => assert.rejects(fetchFile(url, 10_000), { message: "no whole file in 1 seconds" })));
  assert.ok(Date.now() - began < 10_000);
});

/** A name server on this machine. reply gives the records at a name for one kind of question, or a code instead of them. */
async function nameServer(t, reply) {
  const socket = createSocket("udp4");
  const asked = [];
  const written = (name) => Buffer.concat([...name.split(".").map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)])), Buffer.from([0])]);
  socket.on("message", (query, sender) => {
    const kind = query.readUInt16BE(query.length - 4);
    asked.push(kind);
    const said = reply(kind);
    if (said === null) return;
    const records = Array.isArray(said) ? said : [];
    const head = Buffer.alloc(12);
    query.copy(head, 0, 0, 2);
    head.writeUInt16BE(0x8180 | (Array.isArray(said) ? 0 : said), 2);
    head.writeUInt16BE(1, 4);
    head.writeUInt16BE(records.length, 6);
    const rows = records.map(({ name, type, value }) => {
      const data = type === 16 ? Buffer.concat(value.map((part) => Buffer.concat([Buffer.from([part.length]), Buffer.from(part)]))) : written(value);
      const about = Buffer.alloc(10);
      about.writeUInt16BE(type, 0);
      about.writeUInt16BE(1, 2);
      about.writeUInt32BE(300, 4);
      about.writeUInt16BE(data.length, 8);
      return Buffer.concat([name ? written(name) : Buffer.from([0xc0, 0x0c]), about, data]);
    });
    socket.send(Buffer.concat([head, query.subarray(12), ...rows]), sender.port, sender.address);
  });
  await new Promise((done) => { socket.bind(0, "127.0.0.1", done); });
  t.after(() => socket.close());
  const resolver = new Resolver({ timeout: 200, tries: 1 });
  const { port } = socket.address();
  resolver.setServers([`127.0.0.1:${port}`]);
  return { resolver, asked, port };
}

test("a name has the records that stand at it, and no answer is not no record", async (t) => {
  const name = "k1._aamio-sign.aamio.at";
  const text = (...value) => ({ type: 16, value });
  const look = async (reply) => lookUp(name, (await nameServer(t, reply)).resolver);
  assert.deepEqual(await look((kind) => (kind === 16 ? [text("v=aamio1; ", "pk=abc")] : [])), ["v=aamio1; pk=abc"]);
  assert.deepEqual(await look((kind) => (kind === 16 ? [text("one"), text("two")] : [])), ["one", "two"]);
  assert.deepEqual(await look(() => []), []);
  assert.deepEqual(await look(() => 3), [], "a name that is not there has none");
  const alias = { type: 5, value: "k1.aamio.example" };
  assert.deepEqual(await look((kind) => (kind === 16 ? [alias, { ...text("one"), name: "k1.aamio.example" }] : [alias])), [], "an alias has none of its own");
  for (const reply of [() => 2, () => 5, () => null, (kind) => (kind === 16 ? [text("one")] : null), (kind) => (kind === 16 ? [text("one")] : 2)]) {
    await assert.rejects(look(reply), (error) => error.code !== "ENODATA" && error.code !== "ENOTFOUND");
  }
});

test("a question nobody answers does not hold the command when the other one has failed", async (t) => {
  // TXT is refused at once, and nothing is said to CNAME.
  const { port } = await nameServer(t, (kind) => (kind === 16 ? 2 : null));
  const code = `import { Resolver } from "node:dns/promises";
    import { lookUp } from ${JSON.stringify(new URL("../src/node-guide.js", import.meta.url).href)};
    const resolver = new Resolver({ timeout: 8000, tries: 2 });
    resolver.setServers(["127.0.0.1:${port}"]);
    await lookUp("k1._aamio-sign.aamio.at", resolver).catch((error) => console.log(error.code));`;
  const began = Date.now();
  const said = await new Promise((done, failed) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (part) => { out += part; });
    child.on("error", failed);
    child.on("close", (exit) => done(`${exit} ${out.trim()}`));
  });
  assert.equal(said, "0 ESERVFAIL");
  assert.ok(Date.now() - began < 7000, `the command ended after ${Date.now() - began} ms`);
});

/** One run of the command, with a case in place of the network. */
function command(root, words, given = "the guide, its signatures and its proof", more = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(AAMIO_.*|GUIDE_CASE|.*_proxy)$/i.test(name)));
  return new Promise((done, failed) => {
    const child = spawn(process.execPath, ["--import", new URL("./guide-world.mjs", import.meta.url).href, bin, ...words],
      { cwd: root, env: { ...env, AAMIO_HOME: join(root, "default-home"), HOME: join(root, "user"), USERPROFILE: join(root, "user"), GUIDE_CASE: given, ...more } });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (part) => { out += part; });
    child.stderr.setEncoding("utf8").on("data", (part) => { err += part; });
    child.on("error", failed);
    child.on("close", (code) => done({ code, out, err }));
  });
}

test("the exit code is the status, for a person and as JSON, and no home is made", async (t) => {
  for (const [given, code, head] of [["the guide, its signatures and its proof", 0, "Guide verified"], ["signatures: a bit changed in the second", 1, "Guide not verified"],
    ["long after", 3, "Guide expired"], ["not there: /llms.txt", 4, "Guide could not be checked"]]) {
    const root = folder(t);
    const json = await command(root, ["guide", "verify", "--json"], given);
    assert.deepEqual([json.code, json.err], [code, ""]);
    assert.equal(EXITS[JSON.parse(json.out).status], code);
    const plain = await command(root, ["guide", "verify"], given);
    assert.deepEqual([plain.code, plain.err], [code, ""]);
    assert.ok(plain.out.startsWith(`${head}\n\n  `), "no mark goes into a pipe");
    assert.deepEqual(readdirSync(root), code === 0 ? ["default-home-guide"] : []);
  }
});

test("all, the home given, and the service in use", async (t) => {
  const root = folder(t);
  const all = await command(root, ["--home", join(root, "mine"), "guide", "verify", "--all"]);
  assert.deepEqual([all.code, all.out], [0, `${FIRST}\n  Files         6/6 verified\n`]);
  assert.deepEqual(readdirSync(root), ["mine-guide"]);
  assert.equal((await command(root, ["guide", "verify"], undefined, { AAMIO_HOST: "http://127.0.0.1:9", AAMIO_BOARD: "http://127.0.0.1:9" })).code, 0);
  const host = await command(root, ["--host", "https://aamio.la", "guide", "verify"]);
  assert.deepEqual([host.code, host.out], [2, ""]);
  assert.match(host.err, /takes no --host/);
});

test("other words are wrong use, and the help says what it is and is not", async (t) => {
  const root = folder(t);
  for (const words of [["guide"], ["guide", "read"], ["guide", "verify", "https://aamio.la/llms.txt"], ["guide", "verify", "--all=no"], ["guide", "verify", "--key"]]) {
    const said = await command(root, words);
    assert.deepEqual([said.code, said.out], [2, ""], words.join(" "));
    assert.ok(said.err);
  }
  assert.deepEqual(readdirSync(root), []);
  const help = (await command(root, ["guide", "verify", "--help"])).out.replace(/\s+/g, " ");
  assert.match(help, /nobody permission to act/);
  assert.match(help, /0 for verified, 1 for invalid, 3 for expired and 4 when it could not be checked/);
});
