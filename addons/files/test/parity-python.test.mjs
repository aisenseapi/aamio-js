// The same requests to this edition's process and to aamio-python's aamio_files.process, and the same answers back:
// every check, its order and its reason. Each side gets its own copy of the same files, since a save changes them.
// Needs AAMIO_TEST_PYTHON, a Python 3.10 or newer, and AAMIO_FILES_PYTHON_SRC, the folder that holds the Python
// edition's aamio_files package (addons/files/python/src in aamio-python). Skipped without them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handle } from "../src/process.js";
import * as acceptRules from "../src/accept-rules.js";
import { parsePy } from "../src/json.js";

const PYTHON = process.env.AAMIO_TEST_PYTHON;
const SOURCE = process.env.AAMIO_FILES_PYTHON_SRC;

const content = Buffer.from("hei\n".repeat(100));
const sha = (data) => createHash("sha256").update(data).digest("hex");
const ID = "0123456789abcdef0123456789abcdef";
const offerFor = (name, data, extra = {}) => ({ v: 1, kind: "offer", id: ID, name, size: data.length, sha256: sha(data), ...extra });

/** The same files on each side. */
function files(root) {
  for (const dir of ["in", "out", "taken", "packets"]) mkdirSync(join(root, dir));
  writeFileSync(join(root, "in", "rapport.txt"), content);
  writeFileSync(join(root, "in", "tom.txt"), "");
  writeFileSync(join(root, "in", "full.bin"), Buffer.alloc(16384, 7));
  writeFileSync(join(root, "in", "over.bin"), Buffer.alloc(16385, 7));
  writeFileSync(join(root, "in", "Øvelse 1.txt"), "ø");
  writeFileSync(join(root, "taken", "rapport.txt"), content);
  writeFileSync(join(root, "taken", "annen.txt"), "noe annet");
  writeFileSync(join(root, "taken", "stor.bin"), Buffer.alloc(20000, 1));
  const good = { v: 1, kind: "data", id: ID, sha256: sha(content), base64: content.toString("base64") };
  const packets = {
    good: JSON.stringify(good),
    floatV: JSON.stringify(good).replace('"v":1', '"v":1.0'),
    floatBase64: JSON.stringify({ ...good, base64: "__F__" }).replace('"__F__"', "1.0"),
    extra: JSON.stringify({ ...good, more: 1 }),
    kind: JSON.stringify({ ...good, kind: "saved" }),
    short: JSON.stringify({ ...good, base64: good.base64.slice(4) }),
    badChar: JSON.stringify({ ...good, base64: "*" + good.base64.slice(1) }),
    nonAscii: JSON.stringify({ ...good, base64: "ø" + good.base64.slice(1) }),
    padMiddle: JSON.stringify({ ...good, base64: good.base64.slice(0, 2) + "=" + good.base64.slice(3) }),
    nan: JSON.stringify({ ...good, v: "__N__" }).replace('"__N__"', "NaN"),
    notJson: "{" + JSON.stringify(good),
  };
  for (const [name, text] of Object.entries(packets)) writeFileSync(join(root, "packets", name + ".json"), text);
  writeFileSync(join(root, "packets", "bom.json"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(packets.good)]));
  writeFileSync(join(root, "packets", "utf16.json"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(packets.good, "utf16le")]));
  writeFileSync(join(root, "packets", "big.json"), " ".repeat(40000) + packets.good);
}

/** Every request, as JSON text, with paths under root. */
function requests(root) {
  const p = (...parts) => join(root, ...parts);
  const req = (kind, name, args) => JSON.stringify({ aamio_addon: 2, kind, name, arguments: args });
  const command = (name, args) => req("command", name, args);
  const offer = (o) => JSON.stringify(o);
  const good = offerFor("rapport.txt", content);
  const list = [
    ["probe", JSON.stringify({ aamio_addon: 2, kind: "probe" })],
    ["probe 2.0", '{"aamio_addon": 2.0, "kind": "probe"}'],
    ["contract 1", JSON.stringify({ aamio_addon: 1, kind: "probe" })],
    ["contract true", JSON.stringify({ aamio_addon: true, kind: "probe" })],
    ["contract text", JSON.stringify({ aamio_addon: "2", kind: "probe" })],
    ["no request", "null"],
    ["a list", "[]"],
    ["unknown kind", JSON.stringify({ aamio_addon: 2, kind: "event", name: "offer", arguments: {} })],
    ["another tool", req("tool", "aamio_addon_files_offer", {})],
    ["unknown command", command("delete", {})],
    ["no arguments", JSON.stringify({ aamio_addon: 2, kind: "command", name: "offer" })],
    ["arguments a list", command("offer", [])],
    ["offer", command("offer", { path: p("in", "rapport.txt") })],
    ["offer empty", command("offer", { path: p("in", "tom.txt") })],
    ["offer 16384", command("offer", { path: p("in", "full.bin") })],
    ["offer 16385", command("offer", { path: p("in", "over.bin") })],
    ["offer a folder", command("offer", { path: p("in") })],
    ["offer missing", command("offer", { path: p("in", "borte.txt") })],
    ["offer path number", command("offer", { path: 5 })],
    ["offer no path", command("offer", {})],
    ["offer unicode name", command("offer", { path: p("in", "Øvelse 1.txt") })],
  ];
  for (const name of ["CON.txt", "con .txt", "Nul .tar.gz", "lpt9", "COM¹.txt", ".skjult", "x.", "x ", "a+b.txt", "a😀.txt", "a".repeat(97), "日本語.txt", "ø".repeat(91)]) {
    list.push([`offer name ${name.slice(0, 12)}`, command("offer", { path: p("in", name) })]);
  }
  const bad = {
    "v 1.0": offer(good).replace('"v":1', '"v":1.0'),
    "size 1e2": offer({ ...good, size: "__S__" }).replace('"__S__"', "1e2"),
    "size NaN": offer({ ...good, size: "__S__" }).replace('"__S__"', "NaN"),
    "size -1": offer({ ...good, size: -1 }),
    "size 16385": offer({ ...good, size: 16385 }),
    "extra key": offer({ ...good, more: 1 }),
    "no sha256": offer((({ sha256, ...rest }) => rest)(good)),
    "id upper": offer({ ...good, id: ID.toUpperCase() }),
    "sha short": offer({ ...good, sha256: "ab" }),
    "kind data": offer({ ...good, kind: "data" }),
    "v true": offer({ ...good, v: true }),
    "name CON": offer({ ...good, name: "CON" }),
    "name number": offer({ ...good, name: 7 }),
    "not json": "{",
    "a number": "7",
    "duplicate": offer(good).replace('"v":1', '"v":2,"v":1'),
  };
  list.push(["inspect", command("inspect", { offer: offer(good) })]);
  list.push(["tool inspect", req("tool", "aamio_addon_files_inspect", { offer: offer(good) })]);
  list.push(["inspect offer number", command("inspect", { offer: 5 })]);
  for (const [label, text] of Object.entries(bad)) list.push([`inspect ${label}`, command("inspect", { offer: text })]);
  list.push(["pack", command("pack", { path: p("in", "rapport.txt"), offer: offer(good) })]);
  list.push(["pack changed", command("pack", { path: p("in", "tom.txt"), offer: offer(good) })]);
  list.push(["pack bad offer", command("pack", { path: p("in", "rapport.txt"), offer: bad["v 1.0"] })]);
  list.push(["pack no path", command("pack", { offer: offer(good) })]);
  const save = (packet, directory, o = good) => command("save", { offer: offer(o), packet: p("packets", packet + ".json"), directory });
  list.push(["save", save("good", p("out"))]);
  list.push(["save again same", save("good", p("out"))]);
  list.push(["save taken same", save("good", p("taken"))]);
  list.push(["save taken other", save("good", p("taken"), offerFor("annen.txt", content))]);
  list.push(["save over a big file", save("good", p("taken"), offerFor("stor.bin", content))]);
  for (const packet of ["floatV", "floatBase64", "extra", "kind", "short", "badChar", "nonAscii", "padMiddle", "nan", "notJson", "big"]) {
    list.push([`save ${packet}`, save(packet, p("out"), offerFor("ny.txt", content))]);
  }
  list.push(["save bom", save("bom", p("out"), offerFor("bom.txt", content))]);
  list.push(["save utf16", save("utf16", p("out"), offerFor("utf16.txt", content))]);
  list.push(["save missing folder", save("good", p("borte"), offerFor("x.txt", content))]);
  list.push(["save folder a file", save("good", p("in", "rapport.txt"), offerFor("x.txt", content))]);
  list.push(["save folder number and a bad packet", command("save", { offer: offer(good), packet: p("packets", "kind.json"), directory: 5 })]);
  list.push(["save folder number", command("save", { offer: offer(good), packet: p("packets", "good.json"), directory: 5 })]);
  list.push(["save missing packet", command("save", { offer: offer(good), packet: p("packets", "borte.json"), directory: p("out") })]);
  return list;
}

/** An answer with what cannot be the same on two machines taken out: a new offer's id, the side's own folder, and the system's words for a failed path. */
function comparable(answer, root) {
  const text = JSON.stringify(answer).replaceAll(JSON.stringify(root).slice(1, -1), "<root>").replaceAll("\\\\", "/");
  const value = JSON.parse(text);
  if (value?.result?.id && /^[0-9a-f]{32}$/.test(value.result.id) && value.result.kind === "offer") value.result.id = "<new id>";
  if (value?.result?.reason === "file_io") value.result.fix = "<system words>";
  return value;
}

test("this edition answers every request as aamio-python's process does", { skip: !(PYTHON && SOURCE) && "AAMIO_TEST_PYTHON and AAMIO_FILES_PYTHON_SRC name the Python edition" }, () => {
  const base = mkdtempSync(join(tmpdir(), "aamio-files-parity-"));
  try {
    const [py, js] = [join(base, "py"), join(base, "js")];
    for (const side of [py, js]) {
      mkdirSync(side);
      files(side);
    }
    const [pyRoot, jsRoot] = [realpathSync.native(py), realpathSync.native(js)];
    const [pyList, jsList] = [requests(py), requests(js)];
    const code = "import json, sys\nsys.path.insert(0, sys.argv[1])\nfrom aamio_files import process\n"
      + "texts = json.load(sys.stdin)\nout = []\nfor text in texts:\n    try:\n        request = json.loads(text)\n    except ValueError:\n        request = None\n"
      + "    out.append(process.handle(request))\nprint(json.dumps(out))\n";
    const ran = spawnSync(PYTHON, ["-I", "-B", "-X", "utf8", "-c", code, SOURCE], { input: JSON.stringify(pyList.map(([, text]) => text)), encoding: "utf8", maxBuffer: 1 << 26 });
    assert.equal(ran.status, 0, ran.stderr);
    const pyAnswers = JSON.parse(ran.stdout);
    const jsAnswers = jsList.map(([, text]) => {
      let request;
      try {
        request = parsePy(text);
      } catch {
        request = null;
      }
      return handle(request);
    });
    const differ = [];
    const pyVersion = JSON.parse(readFileSync(join(SOURCE, "aamio_files", "aamio-addon.json"), "utf8")).version;
    const jsVersion = JSON.parse(readFileSync(new URL("../aamio-addon.json", import.meta.url), "utf8")).version;
    for (const [index, [label]] of jsList.entries()) {
      const [one, other] = [comparable(pyAnswers[index], pyRoot), comparable(jsAnswers[index], jsRoot)];
      // Format 1 is shared. Each independently released package must report its own manifest version.
      if (label === "probe" || label === "probe 2.0") {
        assert.equal(one.result.version, pyVersion);
        assert.equal(other.result.version, jsVersion);
        one.result.version = jsVersion;
      }
      try {
        assert.deepEqual(other, one);
      } catch {
        differ.push(`${label}:\n  python ${JSON.stringify(one)}\n  node   ${JSON.stringify(other)}`);
      }
    }
    assert.deepEqual(differ, [], differ.join("\n"));
    assert.ok(jsList.length >= 80, `${jsList.length} requests`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("an owner's rules are read and decided as aamio-python's accept_rules reads and decides them", { skip: !(PYTHON && SOURCE) && "AAMIO_TEST_PYTHON and AAMIO_FILES_PYTHON_SRC name the Python edition" }, () => {
  const texts = ["name=rapport-*.txt", "name=Rapport-?.txt,max-bytes=100", "name=*.bin", "name=a b.txt", "name=*", "name=?*", "name=ø*.txt",
    "name=a.b.c", "sha256=" + "AB".repeat(32), "max-bytes=10", "name=a,name=b", "name=a/b", "name=[a]", "navn=a", "name=", "name",
    "name=a,max-bytes=16384", "name=a,max-bytes=16385", "name=a,max-bytes=00012", "name=a,max-bytes=123456", "name=a,max-bytes=-1", "sha256=xyz",
    "name=" + "a".repeat(96), "name=" + "a".repeat(97), "name=日本*.txt", "name=a😀"];
  const offers = [["rapport-2026.txt", 50], ["Rapport-3.txt", 100], ["Rapport-3.txt", 101], ["data.bin", 16384], ["a b.txt", 1],
    ["ø-liste.txt", 5], ["a.b.c", 0], ["abc", 7], ["日本語.txt", 9]].map(([name, size]) => ({ name, size, sha256: (name === "abc" ? "ab" : "cd").repeat(32) }));
  const nodeSide = texts.map((text) => {
    let rule;
    try {
      rule = acceptRules.parseRule(text);
    } catch (error) {
      return { error: error.message };
    }
    return { rule, decisions: offers.map((offer) => acceptRules.decide([rule], offer)) };
  });
  const code = "import json, sys\nsys.path.insert(0, sys.argv[1])\nfrom aamio_files import accept_rules\n"
    + "texts, offers = json.load(sys.stdin)\nout = []\nfor text in texts:\n    try:\n        rule = accept_rules.parse_rule(text)\n    except ValueError as e:\n        out.append({'error': str(e)})\n        continue\n"
    + "    out.append({'rule': rule, 'decisions': [list(accept_rules.decide([rule], o)) for o in offers]})\nprint(json.dumps(out))\n";
  const ran = spawnSync(PYTHON, ["-I", "-B", "-X", "utf8", "-c", code, SOURCE], { input: JSON.stringify([texts, offers]), encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(nodeSide, JSON.parse(ran.stdout));
});
