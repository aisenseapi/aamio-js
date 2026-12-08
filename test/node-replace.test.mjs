// A file of the home replaced while another program holds it for a moment, as in aamio-python's
// tests/test_replace_held.py (a review of 7 December 2026). Windows refuses a rename over a file another program holds,
// and a sync client such as Dropbox opens a file the moment it changes: inside a Dropbox folder between a fifth and a
// half of the writes of state.json were refused, each for under a second. Node says it as EPERM, or EBUSY for a
// sharing violation. The rename is tried again on Windows for up to two seconds.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { initIdentity } from "../src/node-identity.js";
import { NodeRuntime } from "../src/node-runtime.js";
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
