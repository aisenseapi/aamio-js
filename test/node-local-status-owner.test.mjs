// The owner that writes its local status: what a review of 14 December 2026 found in the writer, each with a test that failed before its fix.
import { test } from "node:test";
import assert from "node:assert/strict";
import { constants } from "node:fs";
import { mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { initIdentity } from "../src/node-identity.js";
import { GOODBYE_TRIES, LocalMonitor, STATUS_PAUSE_MS, STATUS_TRIES, observe, readStatus, startMonitor, useStatusFiles } from "../src/node-local-status.js";
import { NodeRuntime } from "../src/node-runtime.js";

async function owner(t) {
  const dir = await mkdtemp(join(tmpdir(), "aamio-status-review-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(dir, "home");
  await initIdentity(home);
  return home;
}
const fileOwner = async (home) => JSON.parse(await readFile(join(home, "local-status.json"), "utf8")).owner;

test("transports that could not be started are error in the snapshot, never zero up and zero down", async (t) => {
  const home = await owner(t);
  await mkdir(join(home, "transports"));
  await writeFile(join(home, "transports", "bindings.json"), "{");
  const runtime = await NodeRuntime.open({ home, fetch() { throw new Error("network"); } });
  try {
    assert.equal(await runtime.startTransports(), false);
    const sample = await observe(runtime);
    assert.equal(sample.transports, "error");
    assert.equal(sample.carry, "error");
  } finally {
    await runtime.close();
  }
});

test("a transport counts as up only after its first ready and while it does not say down", async (t) => {
  const home = await owner(t);
  const runtime = await NodeRuntime.open({ home, fetch() { throw new Error("network"); } });
  try {
    const service = runtime.transportService();
    const states = [
      [{ carrier: {}, down: null, process: { readied: false, downSince: null, afterDown: false } }, { up: 0, down: 1 }],
      [{ carrier: {}, down: null, process: { readied: true, downSince: 12, afterDown: true } }, { up: 0, down: 1 }],
      [{ carrier: {}, down: null, process: { readied: true, downSince: null, afterDown: true } }, { up: 0, down: 1 }],
      [{ carrier: {}, down: null, process: { readied: true, downSince: null, afterDown: false } }, { up: 1, down: 0 }],
      [{ carrier: null, down: null, process: null }, { up: 0, down: 1 }],
    ];
    const got = [];
    for (const [entry] of states) {
      service.running.clear();
      service.running.set("sim-radio", entry);
      got.push((await observe(runtime)).transports);
    }
    service.running.clear();
    assert.deepEqual(got, states.map(([, expected]) => expected));
  } finally {
    runtime.transportService().running.clear();
    await runtime.close();
  }
});

test("stopped is the owner's last write, made after the listener and the transports have stopped and before the home is let go of", async (t) => {
  const home = await owner(t);
  const runtime = await NodeRuntime.open({ home, fetch() { throw new Error("network"); } });
  const seen = {};
  runtime.transports = {
    status: () => ({}), running: new Map(), outbox: () => [],
    async drain() { await delay(150); seen.atDrain = await fileOwner(home); },
    async stop() { await delay(150); seen.atStop = await fileOwner(home); },
  };
  const release = runtime.owner.release.bind(runtime.owner);
  runtime.owner.release = async () => { seen.atRelease = await fileOwner(home); return release(); };
  startMonitor(runtime);
  await runtime.localMonitor.writing;
  assert.equal(await fileOwner(home), "running");
  await runtime.close();
  assert.deepEqual(seen, { atDrain: "running", atStop: "running", atRelease: "stopped" });
  assert.equal((await readStatus(home)).state, "stopped");
  // Nothing of the old owner is written once the home is let go of.
  const before = await readFile(join(home, "local-status.json"), "utf8");
  await runtime.localMonitor.sample();
  await runtime.localMonitor.close();
  assert.equal(await readFile(join(home, "local-status.json"), "utf8"), before);
});

test("a status file that cannot be replaced for a while does not keep the listener and the transports running", async (t) => {
  const home = await owner(t);
  const runtime = await NodeRuntime.open({ home, fetch() { throw new Error("network"); } });
  const order = [];
  runtime.transports = { status: () => ({}), running: new Map(), outbox: () => [], async drain() { order.push("drain"); }, async stop() { order.push("transports stopped"); } };
  startMonitor(runtime);
  await runtime.localMonitor.writing;
  runtime.localMonitor.save = async () => {
    order.push("status write begins");
    await delay(400);                     // stands for a file another program will not let go of
    order.push("status write refused");
    throw Object.assign(new Error("EPERM"), { code: "EPERM" });
  };
  const logs = []; runtime.log = (line) => logs.push(line);
  await runtime.close();
  assert.ok(order.indexOf("transports stopped") !== -1 && order.indexOf("transports stopped") < order.indexOf("status write begins"), order.join(" > "));
  assert.deepEqual(logs, ["local status could not be closed. The last sample will expire."]);
  assert.equal(runtime.closed, true);
  const next = await NodeRuntime.open({ home, fetch() { throw new Error("network"); } });   // the home was let go of
  await next.close();
});

test("a log that throws is never an unhandled rejection of the owner, and never keeps the home", async (t) => {
  const home = await owner(t);
  const runtime = await NodeRuntime.open({ home, fetch() { throw new Error("network"); } });
  const unhandled = [];
  const trap = (error) => unhandled.push(error);
  process.on("unhandledRejection", trap);
  t.after(() => process.removeListener("unhandledRejection", trap));
  startMonitor(runtime);
  const save = runtime.localMonitor.save;
  let refuse = false;
  runtime.localMonitor.save = async (...given) => {
    if (refuse) throw Object.assign(new Error("EIO"), { code: "EIO" });
    return save(...given);
  };
  await runtime.localMonitor.writing;
  runtime.log = () => { throw new Error("standard error is gone"); };
  refuse = true;
  runtime.localMonitor.last = null;       // the next sample writes
  const thrown = [];
  await runtime.localMonitor.sample()?.catch((error) => thrown.push("sample: " + error.message));
  runtime.localMonitor.last = {};         // and close tries its goodbye
  await runtime.close().catch((error) => thrown.push("close: " + error.message));
  await delay(20);
  runtime.log = null;
  if (!runtime.closed) { runtime.localMonitor = null; runtime.closing = false; await runtime.close(); }
  assert.deepEqual([...thrown, ...unhandled.map((error) => "unhandled: " + error.message)], []);
  const next = await NodeRuntime.open({ home, fetch() { throw new Error("network"); } });
  await next.close();
});

test("sent() never throws, whatever it is given: its caller has already handed the message over", () => {
  const monitor = new LocalMonitor({ closed: false }, { save: async () => {} });
  const odd = [undefined, null, "", "lan", "__proto__", "constructor", 0, -1, 1.5, NaN, Infinity, 2 ** 53, "5", 5n, {}, [], true, Symbol.iterator];
  for (const via of odd) for (const outcome of ["confirmed", "queued", "handed_over", "unknown", "refused", "__proto__", undefined]) for (const size of odd) for (const ms of odd) {
    assert.doesNotThrow(() => monitor.sent(via, outcome, size, ms));
  }
  assert.deepEqual(Object.keys(monitor.sends).sort(), ["lan", "other"]);
});

// ------------------------------------------------------------------ the decisions of 14 December 2026 after the reviews

const statusFile = (home) => join(home, "local-status.json");
const temporaries = async (home) => (await readdir(home)).filter((name) => name.endsWith(".tmp"));
const refusal = () => Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
const taken = (home) => NodeRuntime.open({ home, fetch() { throw new Error("network"); } });

test("the status file is replaced within a budget of its own: two tries for a sample, a quarter of a second for the goodbye", async (t) => {
  // It was replaced as the home's other files are, with forty tries over two seconds, so a program that held it kept
  // the owner two seconds at a sample and two to four at its end (a review of 14 December 2026).
  const home = await owner(t);
  const runtime = await taken(home);
  try {
    const logs = []; runtime.log = (line) => logs.push(line);
    startMonitor(runtime);
    const monitor = runtime.localMonitor;
    await monitor.writing;
    const good = await readFile(statusFile(home), "utf8");
    const kept = monitor.last;
    const tried = [], paused = [];
    const held = { pause: async (ms) => { paused.push(ms); }, rename: async (from, to) => { tried.push(to); throw refusal(); } };
    // A sample on Windows: two tries, one pause.
    useStatusFiles({ ...held, windows: () => true });
    monitor.last = null;                    // the next sample writes
    await monitor.sample();
    assert.deepEqual([tried.length, paused], [STATUS_TRIES, [STATUS_PAUSE_MS]]);
    assert.deepEqual([STATUS_TRIES, STATUS_PAUSE_MS], [2, 50]);
    assert.ok(tried.every((to) => to === statusFile(home)));
    // Elsewhere a refused rename is a fact about the folder: one try and no pause.
    tried.length = 0; paused.length = 0;
    useStatusFiles({ ...held, windows: () => false });
    await monitor.sample();
    assert.deepEqual([tried.length, paused], [1, []]);
    // What is refused for another reason is not tried again on Windows either.
    tried.length = 0;
    useStatusFiles({ ...held, windows: () => true, rename: async (from, to) => { tried.push(to); throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); } });
    await monitor.sample();
    assert.deepEqual([tried.length, paused], [1, []]);
    // The write is dropped each time: the last good snapshot stays, and no temporary file does.
    assert.equal(await readFile(statusFile(home), "utf8"), good);
    assert.deepEqual(await temporaries(home), []);
    assert.deepEqual(logs, ["local status unavailable"]);
    // The goodbye: six tries with a quarter of a second of pauses between them, and then the home is let go of.
    tried.length = 0; paused.length = 0;
    useStatusFiles({ ...held, windows: () => true });
    monitor.last = kept;
    await runtime.close();
    assert.deepEqual([tried.length, paused.length, paused.reduce((sum, ms) => sum + ms, 0)], [GOODBYE_TRIES, GOODBYE_TRIES - 1, 250]);
    assert.equal(await readFile(statusFile(home), "utf8"), good);
    assert.deepEqual(await temporaries(home), []);
    assert.deepEqual(logs, ["local status unavailable", "local status could not be closed. The last sample will expire."]);
  } finally {
    useStatusFiles(null);
    await runtime.close();
  }
  await (await taken(home)).close();
});

test("a temporary file a refused write could not take away is taken away by the next write", async (t) => {
  const home = await owner(t);
  const runtime = await taken(home);
  try {
    startMonitor(runtime);
    const monitor = runtime.localMonitor;
    await monitor.writing;
    // Another program holds the status file and the temporary one: neither the replace nor the tidying is let through.
    useStatusFiles({ windows: () => true, pause: async () => {}, rename: async () => { throw refusal(); }, unlink: async () => { throw refusal(); } });
    monitor.last = null;
    await monitor.sample();
    assert.equal((await temporaries(home)).length, 1);
    await monitor.sample();
    assert.equal((await temporaries(home)).length, 1, "one temporary file for one owner, however often it is refused");
    useStatusFiles(null);
    await monitor.sample();
    assert.deepEqual(await temporaries(home), []);
    const read = await readStatus(home);
    assert.deepEqual([read.state, read.sequence], ["current", 4]);
  } finally {
    useStatusFiles(null);
    await runtime.close();
  }
  assert.deepEqual(await temporaries(home), []);
});

test("a status file another program holds costs the owner a moment and not seconds, at a sample and at its end",
  { skip: process.platform !== "win32" && "only Windows refuses a rename over a file another program holds" }, async (t) => {
    const home = await owner(t);
    const runtime = await taken(home);
    const logs = []; runtime.log = (line) => logs.push(line);
    let good, sampled, closed;
    try {
      startMonitor(runtime);
      const monitor = runtime.localMonitor;
      await monitor.writing;
      good = await readFile(statusFile(home), "utf8");
      // Held with no sharing, as a scanner or a sync client holds a file for a moment: libuv's UV_FS_O_EXLOCK.
      const holder = await open(statusFile(home), constants.O_RDONLY | 0x10000000);
      try {
        const kept = monitor.last;
        monitor.last = null;                // the next sample writes
        let began = performance.now();
        await monitor.sample();
        sampled = performance.now() - began;
        monitor.last = kept;
        began = performance.now();
        await runtime.close();
        closed = performance.now() - began;
      } finally {
        await holder.close();
      }
    } finally {
      await runtime.close();
    }
    // Two tries 50 ms apart, and a quarter of a second: each was two seconds.
    assert.ok(sampled < 1000 && closed < 1500, `the sample took ${Math.round(sampled)} ms and the end ${Math.round(closed)} ms`);
    assert.deepEqual(logs, ["local status unavailable", "local status could not be closed. The last sample will expire."]);
    assert.equal(await readFile(statusFile(home), "utf8"), good);
    assert.deepEqual(await temporaries(home), []);
    await (await taken(home)).close();
  });

test("a folder that cannot be synced is never a note about local-status.json, and never keeps the home", async (t) => {
  // The home's writer notes a folder it could not sync, for the files an older copy of which matters after a power cut.
  // With --monitor the note was about local-status.json, and the agent was shown it from the owner's first sample (a
  // review of 14 December 2026).
  const home = await owner(t);
  const runtime = await taken(home);
  try {
    runtime.syncFolder = async () => { throw Object.assign(new Error("EINVAL: invalid argument, fsync"), { code: "EINVAL" }); };
    startMonitor(runtime);
    await runtime.localMonitor.writing;
    assert.equal((await readStatus(home)).state, "current");
    assert.deepEqual(runtime.attention, []);
    await runtime.close();
    assert.equal((await readStatus(home)).state, "stopped");
    assert.deepEqual(runtime.attention, []);
  } finally {
    await runtime.close();
  }
  await (await taken(home)).close();
});

test("an owner that takes the home takes away the local status it finds, and a reader never does", async (t) => {
  // stopped stood under an owner started without --monitor, and a killed owner's numbers read as current under the next
  // one (a review of 14 December 2026). The writer of a file found is gone once the home's lock is held.
  const home = await owner(t);
  const left = (generation) => JSON.stringify({ version: 1, generation, sequence: 7, observed_at: Math.floor(Date.now() / 1000),
    steady_s: Number(process.hrtime.bigint() / 1000000000n), valid_for_s: 30, owner: "running", listeners: { board: "listening", lan: "off" },
    presence: "published", pokes: { live: 3, unanswered: 2 }, outbox: { pending: 1, unknown: 1 }, transports: null, carry: null, wake: null });
  // What a killed owner left a moment ago. A reader reads it as often as it likes, and takes nothing away.
  const first = left("aaaaaaaaaaaaaaaa");
  await writeFile(statusFile(home), first);
  for (let i = 0; i < 3; i++) {
    const read = await readStatus(home);
    assert.deepEqual([read.state, read.generation, read.pokes.live], ["current", "aaaaaaaaaaaaaaaa", 3]);
  }
  assert.equal(await readFile(statusFile(home), "utf8"), first);
  // An owner without monitoring: nothing more is said of the one that is gone.
  const plain = await taken(home);
  try {
    assert.deepEqual(await readStatus(home), { state: "unknown", reason: "no_snapshot" });
    assert.equal(plain.localMonitor, undefined);
    // Never before the lock is held: who is refused the home takes nothing away.
    const held = left("cccccccccccccccc");
    await writeFile(statusFile(home), held);
    await assert.rejects(taken(home), (error) => error.code === "home_in_use");
    assert.equal(await readFile(statusFile(home), "utf8"), held);
  } finally {
    await plain.close();
  }
  // An owner with monitoring writes its own at once, in place of what it found.
  await writeFile(statusFile(home), left("bbbbbbbbbbbbbbbb"));
  const monitored = await taken(home);
  try {
    assert.deepEqual(await readStatus(home), { state: "unknown", reason: "no_snapshot" });
    startMonitor(monitored);
    await monitored.localMonitor.writing;
    const read = await readStatus(home);
    assert.deepEqual([read.state, read.generation, read.sequence], ["current", monitored.localMonitor.generation, 1]);
    assert.notEqual(read.generation, "bbbbbbbbbbbbbbbb");
  } finally {
    await monitored.close();
  }
  // What will not go is left, and is no trouble: a directory at the name.
  await rm(statusFile(home));
  await mkdir(statusFile(home));
  const over = await taken(home);
  try {
    assert.deepEqual(over.attention, []);
  } finally {
    await over.close();
  }
});
