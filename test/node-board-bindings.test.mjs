// Whose an address is, when a post on the board names it. A post is signed, and that says who wrote it and nothing
// about the address it names: the board checks a key against an inbox only where the inbox has a list of keys. This
// runtime has always kept the key it knew first, where aamio-python until 0.7.23 and aamio-php until 0.4.16 took the
// last post read. It said nothing of it, though: a post by a stranger that named a partner's inbox was shown as any
// other, and an answer to it came back as delivered with no word that nobody may be able to open it. From 0.8.16 it is
// said as in the other two, with the same fields and the same words. The same as aamio-python's
// tests/test_bindings_are_not_taken_over.py.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { boardSigningInput, keyHash } from "../src/aamio.js";
import { initIdentity } from "../src/node-identity.js";
import { NodeRuntime } from "../src/node-runtime.js";
import { BOARD, FakeAamio } from "./fake-aamio.mjs";

const HOST = "https://fake.aamio";

/** Three homes on one service: the reader, whoever holds an inbox open to any signed key, and a stranger. */
async function three(t) {
  const fake = new FakeAamio();
  const root = await mkdtemp(join(tmpdir(), "aamio-node-bindings-"));
  const opened = [];
  t.after(async () => {
    for (const runtime of opened) await runtime.close();
    await rm(root, { recursive: true, force: true });
  });
  const made = { fake };
  for (const name of ["reader", "holder", "stranger"]) {
    const home = join(root, name);
    await initIdentity(home);
    made[name] = await NodeRuntime.open({ home, host: HOST, board: BOARD, fetch: (url, init) => fake.fetch(url, init), clock: () => fake.time });
    opened.push(made[name]);
  }
  made.w = (await made.holder.ensureBoardInbox(3000)).w;
  // A post by this home that names any address, signed as the board asks, as any client could write it.
  made.posted = async (runtime, w, title = "Looking for a translator") => {
    const body = JSON.stringify({ kind: "need", title, text: "x", w, ttl: 1800 });
    const answer = await fake.fetch(BOARD + "/", { method: "POST", body, headers: { "Content-Type": "application/json", "X-Key": runtime.keys.public, "X-Sig": runtime.keys.sign(boardSigningInput(runtime.keys.public, body)) } });
    assert.equal(answer.status, 201, "the board takes it: the inbox has no list of keys to check it against");
    return (await answer.json()).id;
  };
  made.shown = async (id) => (await made.reader.boardFind()).posts.find((post) => post.id === id);
  // What the last message at the address says to whoever holds these keys, or null when they cannot open it.
  made.opens = (runtime) => {
    try {
      return JSON.parse(new TextDecoder().decode(runtime.keys.open(made.reader.keys.public, fake.threads.get(made.w).messages.at(-1).body))).text;
    } catch {
      return null;
    }
  };
  made.conflict = (claimed, bound) => [{ field: "w", address: made.w, claimed_by: claimed.keys.public, bound_to: bound.keys.public }];
  return made;
}

test("a post cannot take over the address of a partner, and is shown with whose it is", async (t) => {
  const { reader, holder, stranger, w, posted, shown, opens, conflict } = await three(t);
  await reader.partnerAdd("holder", holder.keys.public);
  reader.state.peers[w] = holder.keys.public;
  const id = await posted(stranger, w);
  assert.deepEqual((await shown(id)).binding_conflicts, conflict(stranger, holder));
  assert.equal(reader.state.peers[w], holder.keys.public);
  await reader.send(w, { text: "still for the holder" });
  assert.deepEqual([opens(holder), opens(stranger)], ["still for the holder", null]);
});

test("the first post to name an address is learned, and its own again is no conflict", async (t) => {
  const { reader, holder, w, posted, shown } = await three(t);
  const id = await posted(holder, w);
  for (let i = 0; i < 2; i++) assert.ok(!("binding_conflicts" in (await shown(id))));
  assert.equal(reader.state.peers[w], holder.keys.public);
});

test("a post that names no address or no key binds nothing", async (t) => {
  const { reader, holder, w } = await three(t);
  const before = { ...reader.state.peers };
  for (const [address, key] of [["not-an-address", holder.keys.public], [w, "not-a-key"], [null, holder.keys.public], [w, undefined], [w, [holder.keys.public]], [[w], holder.keys.public]]) assert.equal(reader.bindPosted(address, key), null);
  assert.deepEqual(reader.state.peers, before);
});

test("an answer goes as the post asks, and says whose the address is here", async (t) => {
  const { reader, holder, stranger, w, posted, opens, conflict } = await three(t);
  await reader.partnerAdd("holder", holder.keys.public);
  reader.state.peers[w] = holder.keys.public;
  const answer = await reader.boardAnswer(await posted(stranger, w), { text: "Yes, I can" });
  assert.deepEqual(answer.binding_conflicts, conflict(stranger, holder));
  assert.equal(answer.warning, `The address ${w} belongs to your partner holder here, and what you answered is signed by another key. A signature proves who wrote it, not who holds the address it names, so this answer may have reached somebody who cannot open it. Messages to that address go on being sealed to holder. To write to holder, send to them by name.`, "in the words of the other two");
  assert.equal(opens(stranger), "Yes, I can", "sealed to the key that signed the post, as it says");
  assert.equal(reader.state.peers[w], holder.keys.public);
  await reader.send(w, { text: "and this is for the holder" });
  assert.equal(opens(holder), "and this is for the holder");
});

test("a stranger's post read first does not stop the real one from being answered", async (t) => {
  const { reader, holder, stranger, w, posted, shown, opens, conflict } = await three(t);
  const copy = await posted(stranger, w, "A copy");
  assert.ok(!("binding_conflicts" in (await shown(copy))));
  const real = await posted(holder, w, "The real one");
  assert.deepEqual((await shown(real)).binding_conflicts, conflict(holder, stranger));
  const answer = await reader.boardAnswer(real, { text: "Yes, I can" });
  assert.equal(opens(holder), "Yes, I can");
  assert.ok(answer.warning.includes(`the key ${stranger.keys.public}`) && !answer.warning.includes("partner"), answer.warning);
});

test("a poke whose address somebody else has named is answered, and takes nothing over", async (t) => {
  const { fake, reader, holder, stranger, posted } = await three(t);
  const sent = await holder.pokeSend({ to: keyHash(reader.keys.public).slice(0, 8), text: "May I ask you something?" });
  await posted(stranger, sent.inbox);
  await reader.boardFind();
  assert.equal((await reader.pokes.readOnce(0))[0], 200);
  const answer = await reader.pokeAnswer(sent.post.id, "Yes, go on");
  assert.deepEqual([answer.outcome, answer.binding_conflicts], ["delivered", [{ field: "w", address: sent.inbox, claimed_by: holder.keys.public, bound_to: stranger.keys.public }]]);
  assert.ok(answer.warning.includes(stranger.keys.public));
  assert.equal(reader.state.peers[sent.inbox], stranger.keys.public);
  assert.deepEqual((await holder.read()).map((message) => message.body.text), ["Yes, go on"]);
  // And nothing is said where there is nothing to say.
  fake.time += 1;
  const clean = await holder.pokeSend({ to: keyHash(reader.keys.public).slice(0, 8), text: "And this?" });
  await reader.pokes.readOnce(0);
  const plain = await reader.pokeAnswer(clean.post.id, "Yes");
  assert.ok(!("warning" in plain) && !("binding_conflicts" in plain));
});

test("board find --after takes a cursor as large as the board gives", async (t) => {
  // The board numbers its posts by the clock, so its cursors are around 1.8e11 and grow. A ceiling of 999999 refused
  // the very cursor the board gave. A scope this home does not hold, so that nothing is asked of any board: the number
  // is taken, and the answer comes first.
  const root = await mkdtemp(join(tmpdir(), "aamio-node-cursor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await initIdentity(join(root, "home"));
  const cli = (...words) => new Promise((resolve) => execFile(process.execPath, [fileURLToPath(new URL("../bin/aamio.js", import.meta.url)), "--home", join(root, "home"), "--host", "http://127.0.0.1:9", ...words],
    { env: { ...process.env, AAMIO_BOARD: "http://127.0.0.1:9" }, windowsHide: true }, (error, stdout, stderr) => resolve([error?.code ?? 0, stdout, stderr])));
  const [code, out, err] = await cli("board", "find", "--after", "179572988926", "--scope", "nosuch");
  assert.equal(code, 1, err);
  assert.equal(JSON.parse(out).error_code, "unknown_scope", out);
  const [refused, , said] = await cli("board", "find", "--after", "-1", "--scope", "nosuch");
  assert.equal(refused, 2);
  assert.match(said, /--after/);
});
