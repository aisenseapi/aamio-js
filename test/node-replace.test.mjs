// A file of the home replaced while another program holds it for a moment, as in aamio-python's
// tests/test_replace_held.py (a review of 7 December 2026). Windows refuses a rename over a file another program holds,
// and a sync client such as Dropbox opens a file the moment it changes: inside a Dropbox folder between a fifth and a
// half of the writes of state.json were refused, each for under a second. Node says it as EPERM, or EBUSY for a
// sharing violation. The rename is tried again on Windows for up to two seconds.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Keys } from "../src/aamio.js";
import * as carry from "../src/carry.js";
import { appendRecord, parsePolicy, pruneArchive } from "../src/node-archive.js";
import { CarryState, profile } from "../src/node-carry-state.js";
import { initIdentity } from "../src/node-identity.js";
import { PID_FILE } from "../src/node-lock.js";
import { NodeRuntime } from "../src/node-runtime.js";
import { Config } from "../src/node-transports.js";
import { BOARD, FakeAamio } from "./fake-aamio.mjs";

const HOST = "https://fake.aamio";
// Loaded in each test rather than at the top, so that without it each test that needs it fails, and the test that
// needs the runtime alone still runs.
const replacing = () => import("../src/node-replace.js");

const undoing = new WeakMap();

/**
 * What to undo after the test, the last first, and every step tried even when one before it failed. Hooks of their
 * own ran first registered first: the folder went before the runtime let go of owner.lock (EBUSY), the hooks after it
 * never ran, and the next test kept a pause that does not sleep, so its two seconds were gone in a moment.
 */
function later(t, step) {
  if (!undoing.has(t)) {
    undoing.set(t, []);
    t.after(async () => {
      const failures = [];
      for (const undo of undoing.get(t).reverse()) {
        try {
          await undo();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length) throw failures[0];
    });
  }
  undoing.get(t).push(step);
}

async function folder(t) {
  const root = await mkdtemp(join(tmpdir(), "aamio-node-replace-"));
  later(t, () => rm(root, { recursive: true, force: true }));
  return root;
}

/** A rename that refuses its first TIMES calls as Windows refuses a file another program holds, then the real one. */
function held(times, { refused = null, code = "EPERM" } = {}) {
  const calls = [];
  const fake = async (source, target) => {
    calls.push(basename(target));
    if (refused !== null && basename(target) !== refused) return rename(source, target);
    if (calls.filter((name) => refused === null || name === refused).length <= times) {
      throw Object.assign(new Error(`${code}: operation not permitted, rename '${source}' -> '${target}'`), { code });
    }
    return rename(source, target);
  };
  return { fake, calls };
}

/** The replace as Windows sees a held file: its pauses recorded, not slept, and the real ones back after the test. */
async function asOnWindows(t, renameInstead, windows = true) {
  const { useReplace } = await replacing();
  const paused = [];
  useReplace({ rename: renameInstead, pause: async (ms) => { paused.push(ms); }, windows: () => windows });
  later(t, () => useReplace(null));
  return paused;
}

/** The same rename for a caller that cannot wait on a promise: refusing its first TIMES calls, then the real one. */
function heldSync(times, { refused = null, code = "EPERM" } = {}) {
  const calls = [];
  const fake = (source, target) => {
    calls.push(basename(target));
    if (refused !== null && basename(target) !== refused) return renameSync(source, target);
    if (calls.filter((name) => refused === null || name === refused).length <= times) {
      throw Object.assign(new Error(`${code}: operation not permitted, rename '${source}' -> '${target}'`), { code });
    }
    return renameSync(source, target);
  };
  return { fake, calls };
}

/** The replace without a promise as Windows sees a held file: its pauses recorded, and the thread not held. */
async function asOnWindowsSync(t, renameInstead, windows = true) {
  const { useReplace } = await replacing();
  const paused = [];
  useReplace({ renameSync: renameInstead, pauseSync: (ms) => { paused.push(ms); }, windows: () => windows });
  later(t, () => useReplace(null));
  return paused;
}

async function twoFiles(t, name = "state.json") {
  const root = await folder(t);
  const source = join(root, `${name}.tmp`);
  const target = join(root, name);
  await writeFile(source, "new");
  await writeFile(target, "old");
  return { source, target };
}

async function runtimeIn(t) {
  const home = join(await folder(t), "home");
  await initIdentity(home);
  const fake = new FakeAamio();
  const runtime = await NodeRuntime.open({ home, host: HOST, board: BOARD, fetch: (url, init) => fake.fetch(url, init), clock: () => fake.time });
  later(t, () => runtime.close());
  return { runtime, home };
}

test("a replace held for a moment on Windows is tried again", async (t) => {
  const { replaceFile, REPLACE_PAUSE_MS } = await replacing();
  const { source, target } = await twoFiles(t);
  const { fake, calls } = held(3);
  const paused = await asOnWindows(t, fake);
  await replaceFile(source, target);
  assert.equal(await readFile(target, "utf8"), "new");
  assert.equal(calls.length, 4);
  assert.deepEqual(paused, [REPLACE_PAUSE_MS, REPLACE_PAUSE_MS, REPLACE_PAUSE_MS]);
});

test("a replace held past two seconds is refused as before", async (t) => {
  const { replaceFile, REPLACE_PAUSE_MS, REPLACE_TRIES } = await replacing();
  const { source, target } = await twoFiles(t);
  const { fake, calls } = held(10 ** 6);
  const paused = await asOnWindows(t, fake);
  await assert.rejects(replaceFile(source, target), { code: "EPERM" });
  assert.equal(calls.length, REPLACE_TRIES);
  assert.equal(paused.length, REPLACE_TRIES - 1);
  assert.equal(REPLACE_TRIES * REPLACE_PAUSE_MS, 2000);
  assert.equal(await readFile(target, "utf8"), "old");
});

test("a sharing violation is a held file too", async (t) => {
  const { replaceFile } = await replacing();
  const { source, target } = await twoFiles(t);
  const { fake, calls } = held(2, { code: "EBUSY" });
  await asOnWindows(t, fake);
  await replaceFile(source, target);
  assert.equal(await readFile(target, "utf8"), "new");
  assert.equal(calls.length, 3);
});

test("elsewhere a refused replace is said at once", async (t) => {
  // On POSIX a refused rename is a fact about the folder, not a program holding the file for a moment.
  const { replaceFile } = await replacing();
  const { source, target } = await twoFiles(t);
  const { fake, calls } = held(1);
  const paused = await asOnWindows(t, fake, false);
  await assert.rejects(replaceFile(source, target), { code: "EPERM" });
  assert.equal(calls.length, 1);
  assert.equal(paused.length, 0);
});

test("other errors are not tried again", async (t) => {
  const { replaceFile } = await replacing();
  const { source, target } = await twoFiles(t);
  const { fake, calls } = held(1, { code: "ENOSPC" });
  const paused = await asOnWindows(t, fake);
  await assert.rejects(replaceFile(source, target), { code: "ENOSPC" });
  assert.equal(calls.length, 1);
  assert.equal(paused.length, 0);
});

test("the home's own files go through it: state.json held twice is written on the third try", async (t) => {
  const { runtime, home } = await runtimeIn(t);
  const { fake, calls } = held(2, { refused: "state.json" });
  const paused = await asOnWindows(t, fake);
  runtime.state.held_for_a_moment = true;
  await runtime.saveState();
  assert.equal(JSON.parse(await readFile(join(home, "state.json"), "utf8")).held_for_a_moment, true);
  assert.equal(calls.filter((name) => name === "state.json").length, 3);
  assert.equal(paused.length, 2);
  assert.deepEqual((await readdir(home)).filter((name) => name.endsWith(".tmp")), []);
});

// ------------------------------------------------------------------ the files that were renamed with one try
// carry.json, the transport settings, the archive and the lock were replaced with one try until 14 December 2026. A
// program that held carry.json for a moment ended the command that asked with carry_storage_failed, and its process
// took and sent nothing more over any transport.

test("without a promise the same: a replace held for a moment on Windows is tried again", async (t) => {
  const { replaceFileSync, REPLACE_PAUSE_MS } = await replacing();
  const { source, target } = await twoFiles(t, "carry.json");
  const { fake, calls } = heldSync(3);
  const paused = await asOnWindowsSync(t, fake);
  replaceFileSync(source, target);
  assert.equal(await readFile(target, "utf8"), "new");
  assert.equal(calls.length, 4);
  assert.deepEqual(paused, [REPLACE_PAUSE_MS, REPLACE_PAUSE_MS, REPLACE_PAUSE_MS]);
});

test("without a promise a replace held past two seconds is refused as before, and elsewhere at once", async (t) => {
  const { replaceFileSync, REPLACE_TRIES } = await replacing();
  const { source, target } = await twoFiles(t, "carry.json");
  const long = heldSync(10 ** 6);
  const paused = await asOnWindowsSync(t, long.fake);
  assert.throws(() => replaceFileSync(source, target), { code: "EPERM" });
  assert.equal(long.calls.length, REPLACE_TRIES);
  assert.equal(paused.length, REPLACE_TRIES - 1);
  assert.equal(await readFile(target, "utf8"), "old");
  const posix = heldSync(1);
  const elsewhere = await asOnWindowsSync(t, posix.fake, false);
  assert.throws(() => replaceFileSync(source, target), { code: "EPERM" });
  assert.equal(posix.calls.length, 1);
  assert.equal(elsewhere.length, 0);
  const full = heldSync(1, { code: "ENOSPC" });
  const other = await asOnWindowsSync(t, full.fake);
  assert.throws(() => replaceFileSync(source, target), { code: "ENOSPC" });
  assert.equal(full.calls.length, 1);
  assert.equal(other.length, 0);
});

test("the pause without a promise holds the thread for as long as it says", async (t) => {
  const { replaceFileSync, useReplace, REPLACE_PAUSE_MS } = await replacing();
  const { source, target } = await twoFiles(t, "carry.json");
  const { fake, calls } = heldSync(2);
  useReplace({ renameSync: fake, windows: () => true });
  later(t, () => useReplace(null));
  const before = performance.now();
  replaceFileSync(source, target);
  const waited = performance.now() - before;
  assert.equal(calls.length, 3);
  assert.equal(await readFile(target, "utf8"), "new");
  // Two pauses of fifty milliseconds, with what a timer may be early by, and far from the two seconds a held file gets.
  assert.ok(waited >= 2 * REPLACE_PAUSE_MS - 20 && waited < 1500, `waited ${waited} ms`);
});

const CARRY_A = Keys.fromSeedHex(Array.from({ length: 32 }, (_, n) => n.toString(16).padStart(2, "0")).join(""));
const CARRY_B = Keys.fromSeedHex(Array.from({ length: 32 }, (_, n) => (n + 32).toString(16).padStart(2, "0")).join(""));
const CARRY_T = 1794700000;
const carried = () => carry.write(CARRY_A, CARRY_B.publicRaw, carry.READABLE, carry.MESSAGE, 0, new Uint8Array(8), 1, CARRY_T + 300, Uint8Array.from([104, 101, 105]));
const oneWay = () => profile({ mode: "readable", challenge: false, acceptUnchallenged: true });
const refusal = (attempt) => {
  try {
    attempt();
  } catch (error) {
    if (error instanceof carry.CarryRefused) return error.code;
    throw error;
  }
  return null;
};

test("the carrier state held for a moment is written, and its receipt goes out", async (t) => {
  const { REPLACE_PAUSE_MS } = await replacing();
  const file = join(await folder(t), "transports", "carry.json");
  const receiver = new CarryState(CARRY_B, file);
  const { fake, calls } = heldSync(2, { refused: "carry.json" });
  const paused = await asOnWindowsSync(t, fake);
  const [result, receipt] = receiver.deliver(carried(), [CARRY_A.publicRaw], oneWay(), 0, CARRY_T);
  assert.equal(result, "accepted");
  assert.ok(receipt instanceof Uint8Array);
  assert.ok(calls.filter((name) => name === "carry.json").length >= 3);
  assert.deepEqual(paused, [REPLACE_PAUSE_MS, REPLACE_PAUSE_MS]);
  assert.deepEqual((await readdir(join(file, ".."))).filter((name) => name.endsWith(".tmp")), []);
  // The state goes on, and what a restart reads is what was answered: a copy gets the same receipt.
  const [again, same] = receiver.deliver(carried(), [CARRY_A.publicRaw], oneWay(), 0, CARRY_T);
  assert.equal(again, "duplicate");
  assert.deepEqual(same, receipt);
  const [after, kept] = new CarryState(CARRY_B, file).deliver(carried(), [CARRY_A.publicRaw], oneWay(), 0, CARRY_T);
  assert.equal(after, "duplicate");
  assert.deepEqual(kept, receipt);
});

test("a carrier state held past two seconds is refused as before", async (t) => {
  const { REPLACE_TRIES } = await replacing();
  const file = join(await folder(t), "transports", "carry.json");
  const receiver = new CarryState(CARRY_B, file);
  const { fake, calls } = heldSync(10 ** 6, { refused: "carry.json" });
  const paused = await asOnWindowsSync(t, fake);
  assert.equal(refusal(() => receiver.deliver(carried(), [CARRY_A.publicRaw], oneWay(), 0, CARRY_T)), "carry_storage_failed");
  assert.equal(calls.filter((name) => name === "carry.json").length, REPLACE_TRIES);
  assert.equal(paused.length, REPLACE_TRIES - 1);
  // No receipt for what was not kept, and nothing more from this state until a restart has read the file again.
  assert.equal(refusal(() => receiver.deliver(carried(), [CARRY_A.publicRaw], oneWay(), 0, CARRY_T)), "carry_storage_failed");
  const { useReplace } = await replacing();
  useReplace(null);
  assert.equal(new CarryState(CARRY_B, file).deliver(carried(), [CARRY_A.publicRaw], oneWay(), 0, CARRY_T)[0], "accepted");
});

test("the transport settings held for a moment are written", async (t) => {
  const home = join(await folder(t), "home");
  const { fake, calls } = heldSync(2, { refused: "here.json" });
  const paused = await asOnWindowsSync(t, fake);
  new Config(home).setHere("lan", "lan", ["192.0.2.7", 4011], 1794700000);
  assert.deepEqual(JSON.parse(readFileSync(join(home, "transports", "here.json"), "utf8")).transports.lan.here, ["192.0.2.7", 4011]);
  assert.equal(calls.filter((name) => name === "here.json").length, 3);
  assert.equal(paused.length, 2);
  assert.deepEqual((await readdir(join(home, "transports"))).filter((name) => name.endsWith(".tmp")), []);
});

test("an archive file held for a moment is tidied", async (t) => {
  const home = join(await folder(t), "home");
  const now = 1_800_000_000;
  for (const age of [40, 1]) await appendRecord(home, "inbox", { kind: "received", at: now - age * 86400, text: `inbox ${age}` });
  const { fake, calls } = held(2, { refused: "inbox.jsonl" });
  const paused = await asOnWindows(t, fake);
  const gone = await pruneArchive(home, parsePolicy("days:30"), { now });
  assert.equal(gone.removed, 1);
  const left = (await readFile(join(home, "archive", "inbox.jsonl"), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line).text);
  assert.deepEqual(left, ["inbox 1"]);
  assert.equal(calls.filter((name) => name === "inbox.jsonl").length, 3);
  assert.equal(paused.length, 2);
  assert.deepEqual((await readdir(join(home, "archive"))).filter((name) => name.endsWith(".tmp")), []);
});

test("the lock of a home held for a moment is written, and the home is opened", async (t) => {
  const { fake, calls } = held(2, { refused: PID_FILE });
  const paused = await asOnWindows(t, fake);
  const { runtime, home } = await runtimeIn(t);
  assert.equal(JSON.parse(await readFile(join(home, PID_FILE), "utf8")).pid, process.pid);
  assert.ok(calls.filter((name) => name === PID_FILE).length >= 3);
  assert.equal(paused.length, 2);
  assert.ok(runtime.keys.hash);
});

/** A program that really holds the file, as Dropbox does: open for reading, sharing reads only, for MS milliseconds. */
function holdFor(path, ms) {
  return new Promise((resolve, reject) => {
    const script = `$f = [System.IO.File]::Open('${path}', 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); Start-Sleep -Milliseconds ${ms}; $f.Close()`;
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: ["ignore", "pipe", "inherit"] });
    const ended = new Promise((done) => child.once("close", done));
    let said = "";
    const timer = setTimeout(() => reject(new Error("the program that holds the file never said that it held it")), 60_000);
    child.stdout.on("data", (chunk) => {
      said += chunk;
      if (said.includes("held")) {
        clearTimeout(timer);
        resolve({ ended });
      }
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

test("on Windows a file of the home that another program really holds is written once it lets go",
  { skip: process.platform !== "win32" && "only Windows refuses a rename over a file another program holds" }, async (t) => {
    const { runtime, home } = await runtimeIn(t);
    await runtime.saveJson("held.json", { n: 1 });
    const { ended } = await holdFor(join(home, "held.json"), 300);
    await runtime.saveJson("held.json", { n: 2 });
    await ended;
    assert.deepEqual(JSON.parse(await readFile(join(home, "held.json"), "utf8")), { n: 2 });
    assert.deepEqual((await readdir(home)).filter((name) => name.endsWith(".tmp")), []);
  });

test("on Windows a carrier state that another program really holds is written once it lets go",
  { skip: process.platform !== "win32" && "only Windows refuses a rename over a file another program holds" }, async (t) => {
    const file = join(await folder(t), "transports", "carry.json");
    const receiver = new CarryState(CARRY_B, file);
    // The first message writes the file there is to hold.
    assert.equal(receiver.deliver(carried(), [CARRY_A.publicRaw], oneWay(), 0, CARRY_T)[0], "accepted");
    const second = carry.write(CARRY_A, CARRY_B.publicRaw, carry.READABLE, carry.MESSAGE, 0, Uint8Array.from([1, 0, 0, 0, 0, 0, 0, 0]), 1, CARRY_T + 300, Uint8Array.from([104, 101, 105]));
    const { ended } = await holdFor(file, 300);
    assert.equal(receiver.deliver(second, [CARRY_A.publicRaw], oneWay(), 1, CARRY_T + 1)[0], "accepted");
    await ended;
    assert.equal(new CarryState(CARRY_B, file).deliver(second, [CARRY_A.publicRaw], oneWay(), 2, CARRY_T + 2)[0], "duplicate");
    assert.deepEqual((await readdir(join(file, ".."))).filter((name) => name.endsWith(".tmp")), []);
  });
