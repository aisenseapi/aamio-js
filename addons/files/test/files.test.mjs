// aamio-files for Node on its own, with no core and no Python: the rules an owner writes, the log, saving without
// replacing anything, the manifest and the command line. What the Python edition answers alike is in parity-python, and
// whole transfers in roundtrip.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as rules from "../src/accept-rules.js";
import * as files from "../src/files.js";
import { asciiJson, compact, parsePy, PyFloat } from "../src/json.js";
import { handle } from "../src/process.js";
import { TransferLog } from "../src/translog.js";
import { Addon, Refused, Usage, carriedSize, frameOf, parse, spoken } from "../src/transfer.js";

function folder(t) {
  const made = mkdtempSync(join(tmpdir(), "aamio-files-unit-"));
  t.after(() => rmSync(made, { recursive: true, force: true }));
  return made;
}

const offerOf = (name, data) => ({ v: 1, kind: "offer", id: "ab".repeat(16), name, size: data.length, sha256: files.digest(data) });

test("the manifest is aamio-files 0.5.2's with the Node process beside it, the package says the same version and exports the core", () => {
  const manifest = JSON.parse(readFileSync(new URL("../aamio-addon.json", import.meta.url), "utf8"));
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.version, "0.5.2");
  assert.equal(pkg.version, manifest.version);
  assert.deepEqual(manifest.process, { python: "aamio_files.process", node: "process.js" });
  assert.deepEqual(Object.keys(manifest.commands), ["offer", "inspect", "pack", "save"]);
  assert.deepEqual(manifest.tools.map((tool) => tool.name), ["aamio_addon_files_inspect"]);
  assert.equal(pkg.aamioAddon, "./aamio-addon.json");
  assert.deepEqual(pkg.exports, { "./core": "./src/core.js", "./storage": "./src/storage.js", "./vectors/format1.json": "./vectors/format1.json", "./package.json": "./package.json" });
  assert.deepEqual(pkg.bin, { "aamio-files": "./bin/aamio-files.js" });
  for (const file of pkg.files) assert.ok(statSync(new URL("../" + file, import.meta.url)), file);
  assert.deepEqual(handle({ aamio_addon: 2, kind: "probe" }).result, { ok: true, aamio_addon: 2, name: "files", version: "0.5.2" });
});

test("a refusal of the add-on is said in its own words, and stops the send before any offer only for the file chosen", (t) => {
  const dir = folder(t);
  const bin = join(dir, "core.mjs");
  // Stands in for the core: the answer it is handed comes back, with the exit code a refusal has.
  writeFileSync(bin, "process.stdout.write(process.argv.at(-1));\nprocess.exitCode = 2;\n");
  const refusal = (command, answer) => {
    try {
      new Addon(dir, bin).call(command, JSON.stringify(answer));
    } catch (error) {
      return error;
    }
    return assert.fail("not refused: " + JSON.stringify(answer));
  };
  for (const [answer, said] of [
    [{ reason: "file_limit", fix: "A fix.", error: "An error." }, "A fix."],
    [{ reason: "something_new", fix: "A fix the program does not know." }, "A fix the program does not know."],
    [{ error: "An error." }, "An error."],
    [{}, "The add-on refused the call."],
  ]) assert.equal(refusal("offer", answer).message, said);
  const before = (command, reason) => refusal(command, { reason, fix: "A fix." }) instanceof Refused;
  assert.ok(before("offer", "file_limit") && before("offer", "invalid_name"));
  assert.ok(!before("pack", "file_limit") && !before("offer", "content_changed"));
});

test("a rule names the file or its SHA-256, may bound its size, and is refused with what to write when it is not one", () => {
  assert.deepEqual(rules.parseRule("name=rapport-*.txt,max-bytes=4096"), { name: "rapport-*.txt", "max-bytes": 4096 });
  assert.deepEqual(rules.parseRule("sha256=" + "AB".repeat(32)), { sha256: "ab".repeat(32) });
  const refused = (text, said) => assert.throws(() => rules.parseRule(text), (error) => error.message.includes(said), text);
  refused("max-bytes=10", "needs name or sha256");
  refused("name=*", "at least one ordinary character");
  refused("name=a/b", "no slashes");
  refused("name=[a].txt", "no slashes");
  refused("name=a,name=b", "is not a rule. Write name=...");
  refused("navn=a", "is not a rule. Write name=...");
  refused("name=", "is not a rule. Write name=...");
  refused("name=a,max-bytes=16385", "from 0 to 16384");
  refused("name=a,max-bytes=1e3", "from 0 to 16384");
  refused("sha256=abc", "64 hexadecimal characters");
});

test("an offer fits a rule when every condition holds, case and all, and any rule may take it", () => {
  const offer = { name: "Rapport-3.txt", size: 100, sha256: "cd".repeat(32) };
  assert.deepEqual(rules.decide([rules.parseRule("name=Rapport-?.txt")], offer), [true, "rule 1 fits"]);
  assert.deepEqual(rules.decide([rules.parseRule("name=rapport-?.txt")], offer), [false, "no rule fits (rule 1: the name Rapport-3.txt does not fit rapport-?.txt)"]);
  assert.deepEqual(rules.decide([rules.parseRule("name=*.txt,max-bytes=10"), rules.parseRule("sha256=" + "cd".repeat(32))], offer), [true, "rule 2 fits"]);
  assert.deepEqual(rules.decide([rules.parseRule("name=*.txt,max-bytes=10")], offer)[1], "no rule fits (rule 1: 100 bytes is more than 10)");
  assert.ok(rules.matches("a.b.txt", "*.txt") && !rules.matches("atxt", "a.txt") && rules.matches("a-b", "a?b"));
});

test("a file is saved under its offered name, never over another file, and an identical file already there is taken as saved", (t) => {
  const dir = folder(t);
  const data = Buffer.from("innhold");
  const offer = offerOf("fil.txt", data);
  writeFileSync(join(dir, "x"), data);
  const packet = files.pack(join(dir, "x"), offer);
  const stored = files.store(offer, packet, dir);
  assert.deepEqual(stored.receipt, { v: 1, kind: "saved", id: offer.id, sha256: offer.sha256 });
  assert.deepEqual(readFileSync(join(dir, "fil.txt")), data);
  assert.deepEqual(files.store(offer, packet, dir).receipt, stored.receipt, "the same file again is saved, not refused");
  writeFileSync(join(dir, "annen.txt"), "noe annet");
  assert.throws(() => files.store(offer, { ...packet, id: "cd".repeat(16) }, dir), (error) => error.reason === "wrong_transfer", "a packet of another transfer");
  const other = offerOf("annen.txt", data);
  assert.throws(() => files.store(other, { ...files.control("data", other), base64: data.toString("base64") }, dir), (error) => error.reason === "name_in_use");
  assert.equal(readFileSync(join(dir, "annen.txt"), "utf8"), "noe annet", "nothing was overwritten");
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith(".aamio-")), [], "no staging file is left");
});

test("JSON is read as Python reads it and written as it writes it", () => {
  assert.ok(parsePy("1.0") instanceof PyFloat && parsePy("NaN") instanceof PyFloat && parsePy("2") === 2);
  assert.throws(() => parsePy("[1,]"), SyntaxError);
  assert.equal(asciiJson({ a: "ø", b: [1, null, true] }), '{"a": "\\u00f8", "b": [1, null, true]}');
  assert.equal(compact({ v: 1, kind: "offer" }), '{"v":1,"kind":"offer"}');
});

test("a log line says the event and the transfer, never what the file holds, and the first line has to be written", (t) => {
  const dir = folder(t);
  const path = join(dir, "logg.jsonl");
  const log = new TransferLog(path, "send", "pc", "KEY-abcdefghijklmnop");
  log.event("start", null, { channel: "inbox" });
  log.event("offer_sent", { v: 1, kind: "offer", id: "f".repeat(32), name: "a.txt", size: 3, sha256: "e".repeat(64), base64: "QUJD" });
  log.event("end", null, { ok: true, nothing: null });
  const rows = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(rows.map((row) => row.event), ["start", "offer_sent", "end"]);
  assert.deepEqual(Object.keys(rows[1]), ["ts", "event", "mode", "partner", "key8", "id", "name", "size", "sha256"]);
  assert.equal(rows[0].key8, "KEY-abcd");
  assert.equal(rows[2].name, "a.txt", "a later line still says which transfer");
  assert.ok(!("base64" in rows[1]) && !("nothing" in rows[2]));
  assert.match(rows[0].ts, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.throws(() => new TransferLog(join(dir, "borte", "logg.jsonl")).event("start"), (error) => error.code === "ENOENT");
  assert.equal(new TransferLog(null).event("start"), null, "without a log nothing is written");
});

test("the command line is read as aamio-python's argparse reads it, and refused in its words", () => {
  const args = parse(["--home", "h", "--timeout", "30", "receive", "card", "ut", "--accept-if", "name=a.txt", "--open-channel", "--ttl", "60"]);
  assert.deepEqual([args.home, args.timeout, args.mode, args.partner, args.directory, args.acceptIf, args.openChannel, args.ttl], ["h", 30, "receive", "card", "ut", ["name=a.txt"], true, 60]);
  assert.deepEqual([parse(["send", "pc", "f.txt", "--reply-to", "abcdefghijklmnopqrst"]).replyTo, parse(["send", "pc", "f.txt"]).maxSeconds], ["abcdefghijklmnopqrst", 600]);
  const refused = (argv, said) => assert.throws(() => parse(argv), (error) => error instanceof Usage && error.message.includes(said), argv.join(" "));
  refused([], "the following arguments are required: mode");
  refused(["fetch"], "invalid choice: 'fetch'");
  refused(["send", "pc"], "the following arguments are required: file");
  refused(["--timeout", "x", "send", "pc", "f"], "invalid int value: 'x'");
  refused(["send", "pc", "f", "--open-channel"], "unrecognized arguments: --open-channel");
});

test("what the terminal says of time on a medium, a carried size and which frames a transfer takes", () => {
  assert.equal(spoken(0.4), "less than one second");
  assert.equal(spoken(41.9), "at least 41 s");
  assert.equal(carriedSize(0), Buffer.byteLength(JSON.stringify({ from: "0".repeat(8), text: "aamio-files data", data: { files: { v: 1, kind: "data", id: "0".repeat(32), sha256: "0".repeat(64), base64: "" } }, seen: "0".repeat(64) })));
  assert.equal(carriedSize(16384) - carriedSize(0), 4 * Math.ceil(16384 / 3));
  const key = "K".repeat(43);
  const entry = (frame, more = {}) => ({ verified: true, encrypted: true, signed: true, from_key: key, body: { data: { files: frame } }, ...more });
  const accept = { v: 1, kind: "accept", id: "a".repeat(32), sha256: "b".repeat(64) };
  assert.deepEqual(frameOf(entry(accept), key, ["accept"], { id: accept.id, sha256: accept.sha256 }), accept);
  assert.equal(frameOf(entry(accept, { encrypted: false }), key, ["accept"], null), null, "a readable frame is not taken");
  assert.equal(frameOf(entry(accept, { replay: true }), key, ["accept"], null), null, "nor one seen before");
  assert.equal(frameOf(entry(accept), "other", ["accept"], null), null, "nor one from another key");
  assert.equal(frameOf(entry({ ...accept, more: 1 }), key, ["accept"], null), null, "nor a small frame with more in it");
  assert.equal(frameOf(entry(accept), key, ["accept"], { id: "c".repeat(32), sha256: accept.sha256 }), null, "nor one of another transfer");
});
