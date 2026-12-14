import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { actionKey } from "../src/node-contact.js";
import { initIdentity, readIdentity } from "../src/node-identity.js";
import { LocalMonitor, encodeStatus, observe, readStatus, startMonitor, useStatusFiles } from "../src/node-local-status.js";
import { NodeRuntime } from "../src/node-runtime.js";
import { FakeAamio } from "./fake-aamio.mjs";
import { serveFake } from "./serve-fake.mjs";

const bin = fileURLToPath(new URL("../bin/aamio.js", import.meta.url));
const vectors = JSON.parse(readFileSync(new URL("./local_status_vectors.json", import.meta.url), "utf8"));
assert.equal(vectors.format, "aamio-local-status-vectors/1");
// The shared corpus of 14 December 2026: 168 reader cases, and 2 writer cases of 6 and 2 steps. A copy cut short would
// pass with fewer, so the numbers are said here.
assert.equal(vectors.reader.length, 168);
assert.deepEqual(vectors.writer.map((vector) => vector.steps.length), [6, 2]);
assert.equal(new Set([...vectors.reader, ...vectors.writer].map((vector) => vector.id)).size, 170);
const file = (home) => join(home, "local-status.json");
const noSnapshot = { state: "unknown", reason: "no_snapshot" };
const unreadable = { state: "unknown", reason: "unreadable" };

// Parse expected and emitted JSON independently of the status parser, preserving long integer tokens
// as tagged arrays. Objects ignore key order and quoted counters stay distinct.
const comparable = (text) => JSON.parse(text.replace(/(:\s*)(\d{16,})(?=\s*[,}])/g, '$1["integer","$2"]'));

async function folder(t) {
  const dir = await mkdtemp(join(tmpdir(), "aamio-node-status-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

for (const vector of vectors.reader) {
  test("local status reader: " + vector.id, async (t) => {
    const home = await folder(t);
    if (!vector.missing) {
      let input = vector.input_hex !== undefined ? Buffer.from(vector.input_hex, "hex") : Buffer.from(vector.input_utf8);
      if (vector.pad_to_bytes) input = Buffer.concat([input, Buffer.alloc(vector.pad_to_bytes - input.length, 32)]);
      await writeFile(file(home), input);
    }
    const reading = await readStatus(home, () => vector);
    assert.deepEqual(comparable(encodeStatus(reading)), comparable(vector.expected_utf8));
  });
}

for (const vector of vectors.writer) {
  test("local status writer: " + vector.id, async () => {
    const writes = [];
    let current;
    const monitor = new LocalMonitor({}, { generation: vector.generation, clock: () => current, sample: () => vector.observations,
      save: async (text) => { writes.push(JSON.parse(text)); } });
    for (const step of vector.steps) {
      current = { wall_s: vector.wall_s + step.elapsed_s, steady_s: vector.steady_s + step.elapsed_s };
      for (const send of step.sends) monitor.sent(...send);
      assert.ok(["sample", "close"].includes(step.action));
      await monitor[step.action]();
      assert.deepEqual(writes.splice(0), step.expected_write === null ? [] : [step.expected_write], "at +" + step.elapsed_s);
    }
  });
}

test("a send above the 63-bit limit cannot poison later samples or mutate the last good counters", async () => {
  const writes = [];
  let elapsed = 0;
  const monitor = new LocalMonitor({}, {
    clock: () => ({ wall_s: 1800000000 + elapsed, steady_s: 87000 + elapsed }),
    sample: () => vectors.writer[0].observations,
    save: async (text) => { writes.push(JSON.parse(text)); },
  });
  monitor.sent("lan", "confirmed", 1, 2 ** 63);
  await monitor.sample();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].sends, undefined);
  monitor.sent("lan", "confirmed", 4, 3);
  await monitor.sample();
  monitor.sent("lan", "confirmed", 100, 2 ** 63);
  elapsed += 41;
  await monitor.sample();
  await monitor.close();
  assert.deepEqual(writes.map((r) => r.owner), ["running", "running", "running", "stopped"]);
  for (const row of writes.slice(1)) {
    assert.deepEqual(row.sends.lan, { confirmed: 1, handed_over: 0, queued: 0, unknown: 0, bytes: 4, confirmed_ms: 3 });
  }
});

test("a failed observation or replacement does not stop sampling. One shutdown waits for the active write", async () => {
  const writes = [];
  let attempts = 0, samples = 0, resume;
  const gate = new Promise((resolve) => { resume = resolve; });
  const save = async (text) => {
    if (++attempts === 1) throw new Error("private-storage");
    await gate;
    writes.push(JSON.parse(text));
  };
  const monitor = new LocalMonitor({}, { save, sample() {
    if (++samples === 1) throw new Error("private-error");
    return vectors.writer[0].observations;
  } });
  for (const ms of [0.5, 1.5, 2.5, 3.5, -10]) monitor.sent("private-name", "confirmed", 12, ms);
  monitor.sent("private-name", "unknown", 1, 900);
  await monitor.sample();
  await monitor.sample();
  const busy = monitor.sample();
  assert.equal(monitor.sample(), busy);
  const closing = monitor.close();
  resume();
  await closing;
  await monitor.close();
  await monitor.sample();
  assert.deepEqual(writes.map((r) => [r.sequence, r.owner]), [[2, "running"], [3, "stopped"]]);
  assert.deepEqual(writes[1].sends.other, { confirmed: 5, handed_over: 0, queued: 0, unknown: 1, bytes: 61, confirmed_ms: 8 });
  assert.doesNotMatch(JSON.stringify(writes), /private-/);
});

test("CLI status never opens a runtime or changes the home, preserves 63-bit counters and rejects invalid input", async (t) => {
  const home = join(await folder(t), "untouched");
  const get = () => {
    const result = spawnSync(process.execPath, [bin, "--home", home, "--host", "invalid", "status", "--json"],
      { encoding: "utf8", windowsHide: true, timeout: 20000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    return result.stdout;
  };
  assert.deepEqual(JSON.parse(get()), noSnapshot);
  assert.equal(existsSync(home), false);
  await mkdir(home);
  await writeFile(join(home, "key"), "not a real key");
  await writeFile(join(home, "addons.json"), "invalid");
  await writeFile(file(home), '{"destination":"private-target"}');
  assert.deepEqual(JSON.parse(get()), unreadable);
  const text = vectors.reader.find((v) => v.id === "v2_max_bytes").input_utf8
    .replace(/"observed_at":\d+/, '"observed_at":' + Math.floor(Date.now() / 1000))
    .replace(/"steady_s":\d+/, '"steady_s":' + (process.hrtime.bigint() / 1000000000n));
  await writeFile(file(home), text);
  assert.match(get(), /"bytes":9223372036854775807\b/);
  assert.deepEqual((await readdir(home)).sort(), ["addons.json", "key", "local-status.json"]);
  assert.equal(await readFile(file(home), "utf8"), text);
});

test("a live owner exposes only counters, including alias reservations and prior effects. A new owner starts empty", async (t) => {
  const home = join(await folder(t), "home");
  await initIdentity(home);
  let now = Math.floor(Date.now() / 1000);
  const runtime = await NodeRuntime.open({ home, clock: () => now, fetch() { throw new Error("network"); } });
  try {
    const poke = { key: "private-key", expire_at: now + 3600, text: "private-text" };
    await runtime.saveJson("pokes.json", { pokes: { one: poke, two: poke, three: poke, four: poke, five: poke, six: poke, old: { ...poke, expire_at: now } } });
    runtime.outbox = {
      a: { status: "working", posting: true, action_key: actionKey(runtime.keys.hash, runtime.boardIdentity(), "one") },
      b: { status: "working" },
      c: { status: "unknown", action_kind: "contact_reply", post_id: "two", to_key: "private-key" },
      d: { status: "delivered", action_kind: "contact_reply", post_id: "three", to_key: "other-key" },
    };
    runtime.effects = {
      e: { action_kind: "contact_reply", post_id: "four" },
      f: { action_kind: "contact_reply", post_id: "five" },
      g: { action_kind: "other", post_id: "six" },
    };
    assert.deepEqual(await readStatus(home), noSnapshot);
    startMonitor(runtime);
    const monitor = runtime.localMonitor;
    startMonitor(runtime);
    assert.equal(runtime.localMonitor, monitor);
    await monitor.writing;
    const read = await readStatus(home);
    assert.equal(read.state, "current");
    assert.equal(read.version, 1);
    assert.deepEqual({ ...read.pokes }, { live: 6, unanswered: 1 });
    assert.deepEqual({ ...read.outbox }, { pending: 3, unknown: 2 });
    assert.equal(read.carry, null);
    assert.equal(read.wake, null);
    assert.equal(read.presence, "off");
    assert.doesNotMatch(await readFile(file(home), "utf8"), /private-|other-key/);
    if (process.platform !== "win32") assert.equal((await stat(file(home))).mode & 0o777, 0o600);
    runtime.pokes.running = runtime.pokes.retrying = true;
    runtime.presenceOkAt = runtime.presenceAt = now;
    assert.equal((await observe(runtime)).presence, "published");
    now += 120;
    assert.equal((await observe(runtime)).presence, "unknown");
    runtime.presenceFailed = true;
    await writeFile(join(home, "pokes.json"), "unreadable");
    const sample = await observe(runtime, true);
    assert.equal(sample.presence, "failed");
    assert.deepEqual(sample.listeners, { board: "retrying", lan: "requested" });
    assert.equal(sample.pokes, "error");
    await runtime.close();
    assert.equal((await readStatus(home)).state, "stopped");
    const newer = await NodeRuntime.open({ home });
    try {
      startMonitor(newer);
      await newer.localMonitor.writing;
      await monitor.sample();
      await monitor.close();
      const latest = await readStatus(home);
      assert.equal(latest.state, "current");
      assert.notEqual(latest.generation, read.generation);
      assert.equal(latest.sequence, 1);
    } finally {
      await newer.close();
    }
  } finally {
    await runtime.close();
  }
});

for (const args of [["serve"], ["poke", "watch"]]) {
  test("CLI " + args.join(" ") + " --monitor listens while status observes the locked home without presence", async (t) => {
    const fake = new FakeAamio({ now: Math.floor(Date.now() / 1000) });
    // Delay the first watch until the initial snapshot can be inspected. Exercise both the
    // event stream and a JSON fallback recovering from a refused watch.
    fake.boardStreams = args[0] === "serve";
    if (!fake.boardStreams) fake.watchFailures.push({ status: 503, body: {}, headers: { "Retry-After": "1" } });
    const fetch = fake.fetch.bind(fake);
    let resume, asked = false;
    const gate = new Promise((resolve) => { resume = resolve; });
    fake.fetch = async (url, init) => {
      if (String(url).endsWith("/watch")) {
        asked = true;
        await gate;
      }
      return fetch(url, init);
    };
    const { env, cli } = await serveFake(t, fake);
    const home = join(await folder(t), "live");
    const child = spawn(process.execPath, [bin, "--home", home, ...args, "--monitor"], { env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let error = "";
    child.stderr.on("data", (chunk) => { error += chunk; });
    const done = once(child, "close");
    const deadline = setTimeout(() => child.kill(), 25000);
    try {
      const end = Date.now() + 18000;
      while ((await readStatus(home)).state !== "current" || !asked) {
        assert.ok(child.exitCode === null && Date.now() < end, "listener did not start " + error);
        await delay(50);
      }
      assert.equal((await readStatus(home)).listeners.board, "retrying");
      resume();
      while ((await readStatus(home)).listeners?.board !== "listening") {
        assert.ok(child.exitCode === null && Date.now() < end, "listener did not catch up " + error);
        await delay(50);
      }
      assert.ok(fake.watches.length >= (fake.boardStreams ? 1 : 2));
      const observed = await cli(home, "status", "--json");
      assert.equal(observed.status, 0, observed.stderr);
      const row = JSON.parse(observed.stdout);
      assert.equal(row.state, "current");
      assert.equal(row.listeners.board, "listening");
      assert.equal(row.presence, "off");
      assert.equal(fake.presence.size, 0);
      if (args[0] === "serve") {
        child.stdin.end();
        const [code] = await done;
        assert.equal(code, 0, error);
        assert.equal((await readStatus(home)).state, "stopped");
      }
    } finally {
      resume();
      clearTimeout(deadline);
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await done;
    }
  });
}

// ------------------------------------------------- what a review of 14 December 2026 and the decisions after it settled

test("a number that starts with a minus sign is unreadable wherever a count stands, -0 as much as -1", async (t) => {
  // -0 was read as the count 0, so a file no writer writes gave numbers (a review of 14 December 2026).
  const home = await folder(t);
  const base = '{"version":2,"generation":"f00d10c0de451234","sequence":4,"observed_at":1800000000,"steady_s":87000,"valid_for_s":30,'
    + '"owner":"running","listeners":{"board":"listening","lan":"off"},"presence":"off","pokes":{"live":3,"unanswered":2},'
    + '"outbox":{"pending":1,"unknown":1},"transports":{"up":1,"down":0},"carry":{"awaiting_receipt":0,"unknown":0},'
    + '"wake":{"active":0,"uncertain":0},"sends":{"lan":{"confirmed":1,"queued":0,"handed_over":0,"unknown":0,"bytes":321,"confirmed_ms":56}}}';
  const clock = () => ({ wall_s: 1800000000, steady_s: 87000 });
  await writeFile(file(home), base);
  assert.equal((await readStatus(home, clock)).state, "current");
  const places = [...base.matchAll(/:(\d+)/g)];
  assert.equal(places.length, 21);
  for (const place of places) {
    for (const minus of ["-0", "-" + place[1]]) {
      const text = base.slice(0, place.index + 1) + minus + base.slice(place.index + 1 + place[1].length);
      await writeFile(file(home), text);
      assert.deepEqual(await readStatus(home, clock), unreadable, text.slice(Math.max(0, place.index - 20), place.index + 8));
    }
  }
});

test("documents nested 200, 600 and 2000 deep are unreadable, and no RangeError leaves the reader", async (t) => {
  const deep = ["nested_200_objects", "nested_600_objects_in_a_group", "nested_2000_arrays"].map((id) => vectors.reader.find((vector) => vector.id === id));
  assert.ok(deep.every(Boolean), "the three deep cases are in the corpus");
  const home = await folder(t);
  for (const vector of deep) {
    await writeFile(file(home), vector.input_utf8);
    assert.deepEqual(await readStatus(home, () => vector), unreadable, vector.id);
  }
  // As deep as the 4096 bytes of the file allow: one object in another 819 times, and the same with lists.
  for (const text of ['{"a":'.repeat(819) + "1", "[".repeat(4096), '{"version":' + "[".repeat(4085)]) {
    assert.equal(Buffer.byteLength(text), 4096);
    await writeFile(file(home), text);
    assert.deepEqual(await readStatus(home), unreadable);
  }
});

test("what is not there is no_snapshot, and a directory at the name is unreadable", async (t) => {
  // A home that is itself a file is a directory on the way that is not there. Linux and macOS say ENOTDIR for it, which
  // read unreadable, where Windows says the path is not found, which read no_snapshot (a review of 14 December 2026).
  const dir = await folder(t);
  await mkdir(join(dir, "empty"));
  await writeFile(join(dir, "a-file"), "x");
  for (const home of [join(dir, "empty"), join(dir, "nothing"), join(dir, "nothing", "deeper"), join(dir, "a-file"), join(dir, "a-file", "deeper")]) {
    assert.deepEqual(await readStatus(home), noSnapshot, home);
  }
  await mkdir(join(dir, "folder", "local-status.json"), { recursive: true });
  assert.deepEqual(await readStatus(join(dir, "folder")), unreadable);
  // The reader made nothing and took nothing away.
  assert.deepEqual((await readdir(dir)).sort(), ["a-file", "empty", "folder"]);
  assert.deepEqual(await readdir(join(dir, "empty")), []);
});

test("a POSIX home is walked before a parent step, also from the CLI", { skip: process.platform === "win32" }, async (t) => {
  const dir = await folder(t);
  const home = join(dir, "home");
  const other = join(dir, "other");
  await mkdir(home);
  await mkdir(join(other, "subdir"), { recursive: true });
  await symlink(join(other, "subdir"), join(home, "alias"));
  const row = JSON.parse(vectors.reader.find((v) => v.id === "v1_stop").input_utf8);
  const expected = (sequence) => ({ state: "stopped", generation: row.generation, observed_at: row.observed_at, sequence });
  await writeFile(file(home), JSON.stringify({ ...row, sequence: 5 }));
  await writeFile(file(other), JSON.stringify({ ...row, sequence: 101 }));
  for (const [literal, want] of [
    [home, expected(5)], [home + "/missing/..", noSnapshot], [file(home) + "/..", noSnapshot], [home + "/alias/..", expected(101)],
  ]) {
    assert.deepEqual(await readStatus(literal), want, literal);
    assert.deepEqual(JSON.parse(execFileSync(process.execPath, [bin, "--home", literal, "status"], { encoding: "utf8" })), want, literal);
  }
  assert.equal(existsSync(join(home, "missing")), false);
});

test("an ambiguous POSIX home cannot acquire an owner in a different folder", { skip: process.platform === "win32" }, async (t) => {
  const dir = await folder(t);
  const home = join(dir, "home");
  const other = join(dir, "other");
  await initIdentity(home);
  await initIdentity(other);
  await mkdir(join(other, "subdir"));
  await symlink(join(other, "subdir"), join(home, "alias"));
  await writeFile(file(home), "first");
  await writeFile(file(other), "second");
  for (const literal of [home + "/missing/..", file(home) + "/..", home + "/alias/.."]) {
    const result = spawnSync(process.execPath, [bin, "--home", literal, "whoami"], { encoding: "utf8" });
    assert.equal(result.status, 2, literal);
    await assert.rejects(NodeRuntime.open({ home: literal }), { code: /^(ENOENT|ENOTDIR|ambiguous_home)$/ });
    if (literal.endsWith("/alias/..")) await assert.rejects(readIdentity(literal), { code: "ambiguous_home" });
    assert.equal(await readFile(file(home), "utf8"), "first");
    assert.equal(await readFile(file(other), "utf8"), "second");
  }
  const owner = await NodeRuntime.open({ home: other + "/subdir/.." });
  try {
    assert.equal(existsSync(file(other)), false);
    assert.equal(await readFile(file(home), "utf8"), "first");
  } finally {
    await owner.close();
  }
});

test("what is a link at the name is not opened, and a link on the way to the name is followed", async (t) => {
  // An open follows a link on Windows, which has no flag against it, so the reader asks the name itself first (a
  // decision of 14 December 2026). What a system says of a link at the name is put in the reader's hands here, so that
  // this is tried where no link can be made: the good snapshot behind the name is not opened.
  const dir = await folder(t);
  const good = vectors.reader.find((vector) => vector.id === "v1_stop");
  await mkdir(join(dir, "real"));
  await writeFile(file(join(dir, "real")), good.input_utf8);
  assert.equal((await readStatus(join(dir, "real"))).state, "stopped");
  t.after(() => useStatusFiles(null));
  useStatusFiles({ lstat: async () => ({ isFile: () => false, isSymbolicLink: () => true }) });
  assert.deepEqual(await readStatus(join(dir, "real")), unreadable);
  useStatusFiles(null);
  // A link on the way to the name is the home's own and is followed, as it always was.
  await symlink(join(dir, "real"), join(dir, "by-link"), process.platform === "win32" ? "junction" : "dir");
  assert.equal((await readStatus(join(dir, "by-link"))).state, "stopped");
});

test("a link at the name is never followed, whether it leads to a good snapshot or nowhere", async (t) => {
  const dir = await folder(t);
  const good = vectors.reader.find((vector) => vector.id === "v1_stop");
  await mkdir(join(dir, "real"));
  await writeFile(file(join(dir, "real")), good.input_utf8);
  await mkdir(join(dir, "linked"));
  await mkdir(join(dir, "dangling"));
  try {
    await symlink(file(join(dir, "real")), file(join(dir, "linked")), "file");
    await symlink(join(dir, "nowhere"), file(join(dir, "dangling")), "file");
  } catch (error) {
    t.skip(`no symbolic link could be made here: ${error.code}`);
    return;
  }
  assert.deepEqual(await readStatus(join(dir, "linked")), unreadable);
  assert.deepEqual(await readStatus(join(dir, "dangling")), unreadable);
  assert.equal(await readFile(file(join(dir, "real")), "utf8"), good.input_utf8);
});

test("a pipe at the name is unreadable, and the reader does not wait on it", { skip: process.platform === "win32" && "a pipe is not made in a folder on Windows" }, async (t) => {
  const home = await folder(t);
  try {
    execFileSync("mkfifo", [file(home)], { stdio: "ignore" });
  } catch (error) {
    t.skip(`no pipe could be made here: ${error.code ?? error.status}`);
    return;
  }
  const began = Date.now();
  assert.deepEqual(await readStatus(home), unreadable);
  assert.ok(Date.now() - began < 2000, "the reader waited on the pipe");
});

test("a home on another machine is unreadable and is never asked for", async (t) => {
  // The reader never goes to the network for a home it can see is on it (a decision of 14 December 2026). What it
  // would ask of a name is put in a list here, and Windows is said to be the system. The machine the paths name is this
  // one, so that nothing leaves it where the rule is missing either.
  const asked = [];
  t.after(() => useStatusFiles(null));
  useStatusFiles({ windows: () => true, lstat: async (path) => { asked.push(path); return lstat(path); } });
  for (const home of ["\\\\127.0.0.1\\share\\home", "//127.0.0.1/share/home", "\\/127.0.0.1\\share", "\\\\?\\UNC\\127.0.0.1\\share\\home", "//?/unc/127.0.0.1/share/home"]) {
    assert.deepEqual(await readStatus(home), unreadable, home);
  }
  assert.deepEqual(asked, []);
  // A name on this machine is asked for, also by its long form and by a device's name. Nothing is there.
  const dir = await folder(t);
  for (const home of [dir, "\\\\?\\" + dir, "\\\\.\\NUL"]) await readStatus(home);
  assert.equal(asked.length, 3);
  assert.deepEqual(await readStatus(dir), noSnapshot);
  // Elsewhere two slashes first are a path on this machine as any other.
  asked.length = 0;
  useStatusFiles({ windows: () => false, lstat: async (path) => { asked.push(path); throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); } });
  assert.deepEqual(await readStatus("//127.0.0.1/share/home"), noSnapshot);
  assert.equal(asked.length, 1);
});
