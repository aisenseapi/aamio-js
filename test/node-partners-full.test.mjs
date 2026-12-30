// A full address book. The inbox names every partner, and the service takes a hundred keys in one list. With partner 21,
// while it took twenty, partner add answered that the partner was added, and an hour later there was no inbox any more:
// the next could not be opened (found on 30 December 2026). So a full book says no. Against the fake aamio in memory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { Keys } from "../src/aamio.js";
import { initIdentity } from "../src/node-identity.js";
import { serveMcp } from "../src/node-mcp.js";
import { MAX_PARTNERS, NodeRuntime } from "../src/node-runtime.js";
import { FakeAamio } from "./fake-aamio.mjs";

const HOST = "https://fake.aamio";
const FULL = "the address book holds 100 partners, and an inbox names at most 100, so carol was not added";
const [bob, carol] = [Keys.generate().public, Keys.generate().public];

/** A home whose address book holds so many, and its inbox open for as many of them as an inbox can name. */
async function home(t, many) {
  const fake = new FakeAamio();
  const root = await mkdtemp(join(tmpdir(), "aamio-node-partners-full-"));
  const dir = join(root, "home");
  await initIdentity(dir);
  const book = Array.from({ length: many }, (_, number) => ({ name: `p${number}`, key: Keys.generate().public }));
  const write = (partners) => writeFile(join(dir, "partners.json"), JSON.stringify(partners));
  await write(book.slice(0, MAX_PARTNERS));
  let runtime = await NodeRuntime.open({ home: dir, host: HOST, fetch: (url, init) => fake.fetch(url, init), clock: () => fake.time });
  t.after(async () => {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.read();
  if (many > MAX_PARTNERS) {
    // As an earlier version, or a hand, left it.
    await runtime.close();
    await write(book);
    runtime = await NodeRuntime.open({ home: dir, host: HOST, fetch: (url, init) => fake.fetch(url, init), clock: () => fake.time });
  }
  return { fake, runtime, disk: async (name) => JSON.parse(await readFile(join(dir, name), "utf8")) };
}

const named = (fake, runtime) => fake.threads.get(runtime.channel("inbox").w).allow;

test("a full address book takes nobody more, and changes nothing", async (t) => {
  const { fake, runtime, disk } = await home(t, 99);
  assert.equal((await runtime.partnerAdd("bob", bob)).rotated, true);
  assert.deepEqual([MAX_PARTNERS, runtime.partners.length, named(fake, runtime).length, named(fake, runtime).includes(bob)], [100, 100, 100, true], "the hundredth is taken, and the inbox names it");
  const before = [await disk("partners.json"), await disk("state.json"), fake.requests.length];
  await assert.rejects(runtime.partnerAdd("carol", carol), { code: "partners_full", message: FULL + ". Take out one you no longer need with aamio partner remove NAME, then do this again" });
  assert.deepEqual([await disk("partners.json"), await disk("state.json"), fake.requests.length], before);
  assert.deepEqual([runtime.partners.length, (await runtime.attentionTaken()).length], [100, 0]);
  await runtime.partnerRemove("p0");
  await runtime.partnerAdd("carol", carol);
  assert.ok(named(fake, runtime).includes(carol), "with one taken out there is room for one");
});

test("a new key for a name and a new name for a key add nobody, and always go", async (t) => {
  const { fake, runtime } = await home(t, 100);
  assert.equal((await runtime.partnerAdd("p0", carol)).rotated, true);
  assert.equal((await runtime.partnerAdd("carol", carol)).rotated, false);
  assert.deepEqual([runtime.partners.length, runtime.partnerByKey(carol).name, named(fake, runtime).includes(carol)], [100, "carol", true]);
});

test("a book from before the limit says what to take out, and is well again at a hundred", async (t) => {
  const { fake, runtime } = await home(t, 102);
  const old = runtime.channel("inbox").w;
  const what = (many) => `the address book holds ${many} partners, and an inbox names at most 100. Take out those you no longer need with aamio partner remove NAME. `;
  const kept = (many) => `${what(many)}The old inbox stays in use with its old list.`;
  // Its key can be replaced, and the answer says why the inbox does not follow.
  const outcome = await runtime.partnerAdd("p0", carol);
  assert.deepEqual([outcome.rotated, outcome.inbox], [false, old]);
  assert.ok(outcome.error.endsWith(kept(102)), outcome.error);
  assert.ok((await runtime.partnerRemove("p1")).error.endsWith(kept(101)));
  assert.deepEqual([...new Set((await runtime.attentionTaken()).map((note) => note.state))], ["rotation_failed"]);
  // Once the old inbox is over there is none, and that says the same.
  fake.time += 3601;
  await assert.rejects(runtime.read(), (error) => error.code === "inbox_unavailable" && error.message === `could not open inbox: the inbox could not be opened: ${what(101)}There is none until it can be.`);
  assert.equal((await runtime.partnerRemove("p2")).rotated, true);
  assert.deepEqual([named(fake, runtime).length, named(fake, runtime).includes(carol)], [100, true]);
});

test("aamio_partner_add says it before the user is asked", async (t) => {
  const { runtime } = await home(t, 100);
  const call = async (name) => {
    const output = new PassThrough();
    let text = "";
    output.on("data", (chunk) => { text += chunk; });
    const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": { elicitation: {} } };
    const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "aamio_partner_add", arguments: { name }, _meta } };
    await serveMcp({ home: runtime.home, version: "test", runtime, input: Readable.from([JSON.stringify(request) + "\n"]), output });
    return JSON.parse(text.trim()).result;
  };
  const refused = await call("carol");
  assert.deepEqual([refused.isError, refused.resultType, "inputRequests" in refused], [true, "complete", false]);
  const { fix, by_hand: byHand, ...said } = refused.structuredContent;
  assert.deepEqual(said, { added: false, partner: "carol", error: FULL, error_code: "partners_full" });
  assert.ok(byHand.command.endsWith("partner remove NAME") && byHand.command.includes(runtime.home) && fix.includes(`by_hand in ${byHand.shell}`), JSON.stringify([fix, byHand]));
  assert.equal((await call("p5")).resultType, "input_required", "a new key for a partner in the book adds nobody, and is asked for as before");
});
