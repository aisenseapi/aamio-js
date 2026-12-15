// B2 and B3.2. Keep the real process protocol, carrier and restart loop. Fake the child's launch and the clock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keys } from "../src/aamio.js";
import { TransportProcess } from "../src/node-transport-host.js";
import { Service, workingFolder } from "../src/node-transports.js";

const down = '{"t":"status","state":"down"}';
const up = '{"t":"status","state":"up"}';
const ready = '{"t":"ready","sends_read":0,"credit":1}';

async function setup(t, name = "lan") {
  let at = 1000;
  t.mock.method(performance, "now", () => at * 1000);
  const home = mkdtempSync(join(tmpdir(), "transport-down-"));
  const starts = [], logs = [];
  const owner = new Service({ home, keys: Keys.fromSeedHex("01".repeat(32)), log: (line) => logs.push(line) });
  owner.wanted = () => [name];
  owner.manifests = async () => new Map([[name, { version: "1", medium: name, entry: "fake.js", environment: [] }]]);
  t.after(async () => {
    await owner.stop();
    rmSync(workingFolder(home, name, { make: false }), { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
  t.mock.method(TransportProcess.prototype, "start", async function () {
    starts.push(at);
    this.properties = { max_frame_up: 128, max_frame_down: 128, rate_up: 1024, rate_down: 1024 };
    return this.properties;
  });
  await owner.pump(0);
  const entry = owner.running.get(name);
  return { owner, entry, starts, logs, status: () => owner.status()[name], async step(seconds, ...lines) {
    at += seconds;
    for (const line of lines) entry.process.inject(line);
    await owner.pump(0);
  } };
}

for (const name of ["lan", "serial"]) {
  test(name + ": a reported outage is retried indefinitely, with or without frames waiting", async (t) => {
    const f = await setup(t, name);
    for (const delay of [1, 5, 30, 60, 120, 120, 120]) {
      const before = f.starts.length;
      if (name === "serial") f.entry.carrier.queue.push([[new Uint8Array(10)], null, null, [], false]);
      await f.step(0, down);
      await f.step(59.75, down);  // a repeated report cannot restart the minute
      assert.ok(f.entry.process);
      await f.step(0.25);
      assert.equal(f.entry.process, null);
      assert.deepEqual(f.entry.crashes, []);
      assert.equal(f.entry.down, null);
      assert.equal(f.status(), "down: retry in " + delay + " seconds");
      await f.step(delay - 0.25);
      assert.equal(f.status(), "down: retry in 1 seconds");
      assert.equal(f.starts.length, before);
      await f.step(0.25);
      assert.equal(f.starts.length, before + 1);
      assert.equal(f.entry.carrier.queue.length, 0);
    }
    await f.step(0, ready);
    assert.equal(f.status(), "up");
    assert.equal(f.entry.process.room(), 1);
  });
}

test("describe, down, up, and ready after up have different status and only the last restores room", async (t) => {
  const f = await setup(t);
  assert.equal(f.status(), "down: waiting for first ready");
  const upLines = () => f.logs.filter((s) => /^transport lan: up(?:\s|$)/.test(s));
  assert.deepEqual(upLines(), []);
  await f.step(0, down, ready);
  assert.equal(f.status(), "down: reported by transport");
  await f.step(59, up);
  assert.equal(f.status(), "down: waiting for ready after reconnect");
  assert.equal(f.entry.process.room(), 0);
  assert.deepEqual(upLines(), []);
  await f.step(2, ready);
  assert.equal(f.status(), "up");
  assert.equal(f.entry.process.room(), 1);
  assert.equal(f.starts.length, 1);
  assert.deepEqual(upLines(), ["transport lan: up"]);
});

for (const gap of [599, 600]) {
  test("the next delay " + gap + " seconds after the last reported outage", async (t) => {
    const f = await setup(t);
    await f.step(0, down);
    await f.step(60);
    await f.step(1);
    await f.step(0, ready);
    await f.step(gap - 61, down);
    await f.step(60);
    assert.equal(f.status(), gap < 600 ? "down: retry in 5 seconds" : "down: retry in 1 seconds");
  });
}

test("a reported outage between real crashes neither counts as a crash nor clears their history", async (t) => {
  const f = await setup(t);
  await f.step(0, down);
  f.entry.process.lines.push(["closed"]);
  await f.step(60);
  await f.step(1);
  await f.step(0, down);
  await f.step(60);
  assert.equal(f.entry.crashes.length, 1);
  await f.step(1);
  await f.step(0, down);
  await f.step(60, "bad protocol");
  assert.equal(f.entry.crashes.length, 2);
  await f.step(5);
  f.entry.carrier.queue.push([[new Uint8Array(10)], null, null, [], false]);
  await f.step(0);
  await f.step(60);
  assert.match(f.status(), /stopped 3 times.*transport_hung/);
  await f.step(700);
  assert.equal(f.starts.length, 4);
});

test("an earlier silent stall and three unanswered frames still count against the crash budget", async (t) => {
  const f = await setup(t);
  f.entry.carrier.queue.push([[new Uint8Array(10)], null, null, [], false]);
  await f.step(0);
  await f.step(5, down);
  await f.step(60);
  assert.equal(f.entry.crashes.length, 1);
  await f.step(1);
  await f.step(0, down);
  f.entry.process.timeoutsInARow = 3;
  await f.step(60);
  assert.equal(f.entry.crashes.length, 2);
});
