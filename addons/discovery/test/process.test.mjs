/**
 * The discovery add-on for the Node runtime: a signed card over the local network, sent in one datagram and heard for
 * a while. The process is called as the core calls it, with the network and the clock in the test's hands, and once
 * with real sockets on this machine's loopback. Nothing here leaves the machine. The same as aamio-python's
 * tests/test_discovery.py.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import dgram from "node:dgram";
import { readFileSync } from "node:fs";
import * as card from "../src/card.js";
import * as datagrams from "../src/datagrams.js";
import { handle, VERSION } from "../src/process.js";
import { Keys } from "../../../src/aamio.js";
import * as coreCards from "../../../src/node-cards.js";

const PROOFS = JSON.parse(readFileSync(new URL("../../../test/card_vectors.json", import.meta.url), "utf8")).proof;
const SIGNED = PROOFS.cases.find((one) => one.id === "valid");
const WRONG = PROOFS.cases.find((one) => one.id === "wrong_signer").proof;
const NOW = SIGNED.now;
const KNOCKS = { version: "0.8.8", runtime: "node", contact: 1 };

const request = (kind, call, args = {}, core = null) => ({
  aamio_addon: 2, kind, name: call, arguments: args, subject: null, own_key: null, state_dir: null, deadline_seconds: 90,
  aamio: core ?? { version: "0.8.8", runtime: "node" },
});

/** The network as the process sees it: what was sent, and what a listening hears. */
class Network {
  constructor(heard = [], error = null, afterMs = null) {
    this.sent = [];
    this.listened = [];
    this.heard = heard;
    this.error = error;
    this.afterMs = afterMs;
  }

  send = async (data, host, port, source = null, broadcast = false, repeat = 1, interval = 1) => {
    if (this.error) throw this.error;
    this.sent.push({ data, host, port, source, broadcast, repeat, interval });
    return repeat;
  };

  listen = async (bind, port, seconds, network = null) => {
    if (this.error) throw this.error;
    this.listened.push([bind, port, seconds, network === null ? null : `${network.address}/${network.prefix}`]);
    return { bound: [`${bind}:${port}`], heard: [...this.heard], received: this.heard.length, ignored: 0, reasons: {}, ...(this.afterMs !== null ? { after_ms: [...this.afterMs] } : {}) };
  };
}

const run = (asked, network = new Network(), now = NOW) => handle(asked, { send: network.send, receive: network.listen, clock: () => now });
const cardDatagram = (text = SIGNED.card, proof = SIGNED.proof) => datagrams.cardDatagram(text, proof);

test("a probe names the add-on, and a request on another contract or for another call is refused", async () => {
  assert.deepEqual(await run({ aamio_addon: 2, kind: "probe" }), { result: { ok: true, name: "discovery", version: VERSION, aamio_addon: 2 }, exit_code: 0, is_error: false });
  const other = await run({ aamio_addon: 1, kind: "command", name: "listen" });
  assert.deepEqual([other.exit_code, other.result.reason], [2, "not_contract_2"]);
  const unknown = await run(request("command", "scan"));
  assert.deepEqual([unknown.exit_code, unknown.result.reason], [2, "unknown_call"]);
  const manifest = JSON.parse(readFileSync(new URL("../aamio-addon.json", import.meta.url), "utf8"));
  const pack = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual([manifest.version, pack.version], [VERSION, VERSION]);
});

for (const [kind, call] of [["command", "announce"], ["tool", "aamio_addon_discovery_announce"]]) {
  test(`a signed card goes in one datagram to one machine: ${kind}`, async () => {
    const network = new Network();
    const said = await run(request(kind, call, { card: SIGNED.card, proof: SIGNED.proof, to: "192.168.1.31", source: "192.168.1.20", port: "47500", repeat: 3, interval: "2" }), network);
    assert.deepEqual([said.exit_code, said.is_error], [0, false]);
    const { result } = said;
    assert.deepEqual([result.status, result.to, result.datagrams, result.bytes], ["sent", "192.168.1.31:47500", 3, cardDatagram().length]);
    assert.deepEqual(result.card, card.read(SIGNED.card));
    assert.ok(result.note.includes("without a receipt"));
    assert.deepEqual(network.sent, [{ data: Buffer.from(`AC1\n${SIGNED.card}\n${SIGNED.proof}`, "ascii"), host: "192.168.1.31", port: 47500, source: "192.168.1.20", broadcast: false, repeat: 3, interval: 2 }]);
  });
}

test("a broadcast goes to the broadcast address the prefix gives, and never one guessed", async () => {
  for (const [cidr, broadcast] of [["192.168.1.20/24", "192.168.1.255"], ["192.168.1.20/25", "192.168.1.127"], ["192.168.0.200/23", "192.168.1.255"],
    ["10.1.2.3/8", "10.255.255.255"], ["172.16.5.9/30", "172.16.5.11"]]) {
    const network = new Network();
    const said = await run(request("command", "announce", { card: SIGNED.card, proof: SIGNED.proof, broadcast: cidr }), network);
    assert.deepEqual([said.exit_code, said.result.to], [0, `${broadcast}:47475`], cidr);
    assert.deepEqual([network.sent[0].host, network.sent[0].source, network.sent[0].broadcast], [broadcast, cidr.split("/")[0], true], cidr);
  }
});

test("an address, a port or a count that cannot be used sends nothing", async () => {
  for (const [args, reason] of [
    [{}, "invalid_target"],
    [{ to: "192.168.1.31", broadcast: "192.168.1.20/24" }, "invalid_target"],
    [{ broadcast: "192.168.1.20/24", source: "192.168.1.20" }, "invalid_source"],
    [{ to: "8.8.8.8" }, "invalid_to"],
    [{ to: "0.0.0.0" }, "invalid_to"],
    [{ to: "224.0.0.1" }, "invalid_to"],
    [{ to: "printer.local" }, "invalid_to"],
    [{ to: "100.64.0.1" }, "invalid_to"],
    [{ to: "192.168.01.31" }, "invalid_to"],
    [{ to: "192.168.1.31", source: "8.8.4.4" }, "invalid_source"],
    [{ broadcast: "192.168.1.20" }, "invalid_broadcast"],
    [{ broadcast: "192.168.1.20/255.255.255.0" }, "invalid_broadcast"],
    [{ broadcast: "192.168.01.20/24" }, "invalid_broadcast"],
    [{ broadcast: "192.168.1.20/31" }, "invalid_broadcast"],
    [{ broadcast: "192.168.1.255/24" }, "invalid_broadcast"],
    [{ broadcast: "192.168.1.0/24" }, "invalid_broadcast"],
    [{ broadcast: "127.0.0.1/8" }, "invalid_broadcast"],
    [{ broadcast: "8.8.8.8/24" }, "invalid_broadcast"],
    [{ to: "192.168.1.31", port: "0" }, "invalid_port"],
    [{ to: "192.168.1.31", port: 65536 }, "invalid_port"],
    [{ to: "192.168.1.31", repeat: 11 }, "invalid_repeat"],
    [{ to: "192.168.1.31", interval: "31" }, "invalid_interval"],
  ]) {
    const network = new Network();
    const said = await run(request("command", "announce", { card: SIGNED.card, proof: SIGNED.proof, ...args }), network);
    assert.deepEqual([said.exit_code, said.is_error, said.result.reason], [2, true, reason], JSON.stringify(args));
    assert.ok(said.result.fix.endsWith("Nothing was sent."));
    assert.deepEqual(network.sent, []);
  }
});

test("only a signed card that is good is announced", async () => {
  for (const [args, now, reason] of [
    [{ card: "aamio:scope/k7rq2m4xw5tbz3yd6ena", proof: SIGNED.proof }, NOW, "card_invalid_proof"],
    [{ card: SIGNED.card }, NOW, "card_unverified"],
    [{ card: SIGNED.card, proof: WRONG }, NOW, "card_invalid_proof"],
    [{ card: SIGNED.card, proof: SIGNED.proof }, 2000000000, "card_expired"],
    [{ card: "not a card", proof: SIGNED.proof }, NOW, "invalid_card"],
    [{ card: 7, proof: SIGNED.proof }, NOW, "invalid_card"],
  ]) {
    const network = new Network();
    const said = await run(request("command", "announce", { to: "192.168.1.31", ...args }), network, now);
    assert.deepEqual([said.exit_code, said.result.reason, network.sent], [2, reason, []], JSON.stringify(args));
  }
});

test("a datagram the system would not send is said as unreachable", async () => {
  const said = await run(request("command", "announce", { card: SIGNED.card, proof: SIGNED.proof, to: "192.168.1.31" }), new Network([], new Error("Network is unreachable")));
  assert.deepEqual([said.exit_code, said.result.reason], [5, "not_sent"]);
  assert.ok(said.result.fix.includes("Network is unreachable"));
});

test("cards heard come back once each with what their proof says", async () => {
  const other = "aamio:scope/m2n3p4q5r6s7t2u3v4w5?t=1900000000";
  const heard = [["192.168.1.31:51000", cardDatagram()], ["192.168.1.31:51000", cardDatagram()], ["192.168.1.40:52000", cardDatagram()],
    ["192.168.1.41:53000", cardDatagram(SIGNED.card, WRONG)], ["192.168.1.42:54000", Buffer.from(`AC1\n${other}\n${SIGNED.proof}`, "ascii")],
    ["192.168.1.43:55000", Buffer.from("hello")], ["192.168.1.44:56000", Buffer.from(`AC1\nnot a card\n${SIGNED.proof}`, "ascii")],
    ["192.168.1.45:57000", Buffer.from(`AC1\n${SIGNED.card}`, "ascii")], ["192.168.1.46:58000", Buffer.from([0x41, 0x43, 0x31, 0x0a, 0xff, 0xfe, 0x0a])]];
  const network = new Network(heard);
  const said = await run(request("command", "listen", { bind: "192.168.1.20", broadcast: "192.168.1.20/24", seconds: "20" }, KNOCKS), network);
  assert.deepEqual(network.listened, [["192.168.1.20", 47475, 20, "192.168.1.0/24"]]);
  const { result } = said;
  assert.deepEqual([said.exit_code, result.status, result.bound, result.seconds], [0, "heard", ["192.168.1.20:47475"], 20]);
  const [verified, wrong, unsigned] = result.cards;
  assert.deepEqual([verified.signature, verified.heard_from, verified.signed_by, verified.signed], ["verified", ["192.168.1.31:51000", "192.168.1.40:52000"], card.read(SIGNED.card).key,
    { card: SIGNED.card, proof: SIGNED.proof }]);
  assert.deepEqual(verified.card, card.read(SIGNED.card));
  assert.ok(verified.note.includes("untrusted input") && verified.note.includes("says nothing of whose key it is"));
  assert.equal(verified.knock, `aamio poke send --card "${SIGNED.card}" --proof ${SIGNED.proof} knocks on whoever made the card: they see your poke and may answer once, sealed to your key.`);
  assert.deepEqual([wrong.signature, wrong.heard_from, "signed" in wrong, "knock" in wrong], ["invalid_proof", ["192.168.1.41:53000"], false, false]);
  assert.deepEqual([unsigned.signature, unsigned.card.address, "knock" in unsigned], ["invalid_proof", "m2n3p4q5r6s7t2u3v4w5", false]);
  assert.deepEqual([result.received_datagrams, result.ignored_datagrams, result.ignored_reasons], [9, 4, { not_a_card: 3, not_understood: 1 }]);
});

test("a card is told how to knock only to a core that knocks, and in its own words over MCP", async () => {
  const network = new Network([["192.168.1.31:51000", cardDatagram()]]);
  assert.ok(!("knock" in (await run(request("command", "listen", { bind: "192.168.1.20" }), network)).result.cards[0]));
  const tool = await run(request("tool", "aamio_addon_discovery_listen", { bind: "192.168.1.20" }, KNOCKS), network);
  assert.ok(tool.result.cards[0].knock.startsWith("aamio_poke_send with the card and the proof in signed"));
});

test("a card that ended is passed over two minutes after its time", async () => {
  const network = new Network([["192.168.1.31:51000", cardDatagram()]]);
  const expires = card.read(SIGNED.card).expires_at;
  assert.equal((await run(request("command", "listen", { bind: "192.168.1.20" }), network, expires + 120)).result.status, "heard");
  const said = await run(request("command", "listen", { bind: "192.168.1.20" }), network, expires + 121);
  assert.deepEqual([said.exit_code, said.result.status, said.result.ignored_reasons], [3, "nothing_heard", { card_expired: 1 }]);
  assert.ok(said.result.note.includes("No card was heard in 10 seconds"));
});

test("a listening on an address that cannot be used hears nothing", async () => {
  for (const [args, reason] of [[{}, "invalid_bind"], [{ bind: "0.0.0.0" }, "invalid_bind"], [{ bind: "8.8.8.8" }, "invalid_bind"],
    [{ bind: "192.168.1.20", broadcast: "192.168.1.21/24" }, "invalid_broadcast"], [{ bind: "192.168.1.20", seconds: 61 }, "invalid_seconds"],
    [{ bind: "192.168.1.20", seconds: "0" }, "invalid_seconds"], [{ bind: "192.168.1.20", port: "x" }, "invalid_port"]]) {
    const network = new Network();
    const said = await run(request("command", "listen", args), network);
    assert.deepEqual([said.exit_code, said.result.reason, network.listened], [2, reason, []], JSON.stringify(args));
  }
});

test("a port that cannot be listened on is said as unreachable", async () => {
  const said = await run(request("command", "listen", { bind: "192.168.1.20" }), new Network([], new Error("bind EADDRINUSE 192.168.1.20:47475")));
  assert.deepEqual([said.exit_code, said.result.reason], [5, "cannot_listen"]);
  assert.ok(said.result.fix.includes("another program holds the port"));
});

/** A port on the loopback that nothing holds now, as a probe bound to port 0 is given. */
async function freePort() {
  const probe = dgram.createSocket("udp4");
  await new Promise((resolve) => probe.bind(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

test("a card announced on the loopback is heard, and a second listener cannot share the port", async () => {
  const port = await freePort();
  let ready;
  const bound = new Promise((resolve) => {
    ready = resolve;
  });
  const receive = (bind, number, seconds, network) => datagrams.listen(bind, number, seconds, network, { ready });
  const listening = handle(request("command", "listen", { bind: "127.0.0.1", port: String(port), seconds: "2" }, KNOCKS), { receive, clock: () => NOW });
  await bound;
  const second = await handle(request("command", "listen", { bind: "127.0.0.1", port: String(port), seconds: "1" }), { clock: () => NOW });
  const sent = await handle(request("command", "announce", { card: SIGNED.card, proof: SIGNED.proof, to: "127.0.0.1", port: String(port), repeat: 2 }), { clock: () => NOW });
  const heard = await listening;
  assert.deepEqual([second.exit_code, second.result.reason], [5, "cannot_listen"], "the port is held by one listener alone");
  assert.deepEqual([sent.exit_code, sent.result.datagrams], [0, 2]);
  const { result } = heard;
  assert.deepEqual([heard.exit_code, result.bound, result.cards.length, result.received_datagrams], [0, [`127.0.0.1:${port}`], 1, 2]);
  assert.equal(result.cards[0].signature, "verified");
  assert.ok(result.cards[0].heard_from[0].startsWith("127.0.0.1:") && "knock" in result.cards[0]);
});

test("a listening says when each datagram came", async () => {
  // The milliseconds from the start of the listening to each datagram it keeps, in the order they came.
  const port = await freePort();
  let ready;
  const bound = new Promise((resolve) => {
    ready = resolve;
  });
  const listening = datagrams.listen("127.0.0.1", port, 2, null, { ready });
  await bound;
  const sock = dgram.createSocket("udp4");
  await new Promise((resolve) => sock.bind(0, "127.0.0.1", resolve));
  await new Promise((resolve, reject) => sock.send(Buffer.from(KNOCK), port, "127.0.0.1", (error) => (error ? reject(error) : resolve())));
  await new Promise((resolve) => setTimeout(resolve, 300));
  await new Promise((resolve, reject) => sock.send(Buffer.from(KNOCK), port, "127.0.0.1", (error) => (error ? reject(error) : resolve())));
  await new Promise((resolve) => sock.close(resolve));
  const got = await listening;
  assert.equal(got.heard.length, 2);
  assert.ok(got.after_ms.length === 2 && got.after_ms.every((one) => Number.isSafeInteger(one) && one >= 0 && one <= 2500) && got.after_ms[1] >= got.after_ms[0] + 200, JSON.stringify(got.after_ms));
});

test("a datagram larger than the most is counted and passed over", async () => {
  const port = await freePort();
  let ready;
  const bound = new Promise((resolve) => {
    ready = resolve;
  });
  const listening = datagrams.listen("127.0.0.1", port, 1, null, { ready });
  await bound;
  const sock = dgram.createSocket("udp4");
  await new Promise((resolve) => sock.bind(0, "127.0.0.1", resolve));
  const sender = `127.0.0.1:${sock.address().port}`;
  await new Promise((resolve, reject) => sock.send(Buffer.alloc(datagrams.MAX_DATAGRAM + 1, 0x78), port, "127.0.0.1", (error) => (error ? reject(error) : resolve())));
  await new Promise((resolve, reject) => sock.send(cardDatagram(), port, "127.0.0.1", (error) => (error ? reject(error) : resolve())));
  await new Promise((resolve) => sock.close(resolve));
  const got = await listening;
  assert.deepEqual([got.received, got.reasons, got.heard.map(([from, data]) => [from, data.toString("ascii")])], [2, { too_large: 1 }, [[sender, cardDatagram().toString("ascii")]]]);
});

// ----------------------------------------------------------------- a poke on the local network (step 4b)

const KNOCK = `AK1\n{"v":1}\n${"s".repeat(86)}`;

test("a knock the core made goes as it is to one machine, and only on the command line", async () => {
  let network = new Network();
  let said = await run(request("command", "knock", { knock: KNOCK, to: "192.168.1.31", repeat: "3" }), network);
  assert.deepEqual([said.exit_code, said.result.status, said.result.to, said.result.datagrams], [0, "sent", "192.168.1.31:47475", 3]);
  assert.ok(said.result.note.includes("aamio poke hear"));
  assert.deepEqual(network.sent, [{ data: Buffer.from(KNOCK, "utf8"), host: "192.168.1.31", port: 47475, source: null, broadcast: false, repeat: 3, interval: 1 }]);
  for (const [args, reason] of [[{ knock: "AC1\nnot a knock", to: "192.168.1.31" }, "invalid_knock"], [{ knock: KNOCK + "x".repeat(2048), to: "192.168.1.31" }, "invalid_knock"],
    [{ knock: KNOCK }, "invalid_to"], [{ knock: KNOCK, to: "8.8.8.8" }, "invalid_to"], [{ knock: KNOCK, to: "192.168.1.31", port: "0" }, "invalid_port"]]) {
    network = new Network();
    said = await run(request("command", "knock", args), network);
    assert.deepEqual([said.exit_code, said.result.reason, network.sent], [2, reason, []], JSON.stringify(args));
  }
  said = await run(request("tool", "aamio_addon_discovery_knock", { knock: KNOCK, to: "192.168.1.31" }));
  assert.equal(said.result.reason, "unknown_call", "no model sends a knock");
});

test("knocks heard come back as text for the core, and count as heard", async () => {
  const heard = [["192.168.1.31:51000", Buffer.from(KNOCK)], ["192.168.1.31:51000", Buffer.from(KNOCK)], ["192.168.1.40:52000", Buffer.from(KNOCK)],
    ["192.168.1.41:53000", Buffer.concat([Buffer.from("AK1\n"), Buffer.alloc(10, 0xff)])], ["192.168.1.42:54000", Buffer.concat([Buffer.from("AK1\n"), Buffer.alloc(2048, 0x78)])]];
  const { exit_code: code, result } = await run(request("command", "listen", { bind: "192.168.1.20" }), new Network(heard));
  assert.deepEqual([code, result.status, result.cards], [0, "heard", []]);
  assert.deepEqual(result.knocks, [{ knock: KNOCK, heard_from: ["192.168.1.31:51000", "192.168.1.40:52000"] }]);
  assert.ok(result.knocks_note.includes("aamio poke hear"));
  assert.deepEqual(result.ignored_reasons, { not_a_card: 2 }, "a knock that is no text or too large is passed over");
  const plain = (await run(request("command", "listen", { bind: "192.168.1.20" }), new Network([["192.168.1.31:51000", cardDatagram()]]))).result;
  assert.ok(!("knocks" in plain) && !("knocks_note" in plain));
});

test("the add-on says when each poke was first heard, counted from the start of the listening", async () => {
  // A core whose clock is not trusted counts a poke's time from when it came, so the add-on says it: the milliseconds from
  // the start of the listening to the first time each poke was heard. A receiver that gives no times gives none, and neither
  // does one whose times do not fit what it heard (a review of 13 December 2026).
  const heard = [["192.168.1.31:51000", Buffer.from(KNOCK)], ["192.168.1.40:52000", Buffer.from(KNOCK)], ["192.168.1.31:51000", cardDatagram()]];
  const timed = (await run(request("command", "listen", { bind: "192.168.1.20" }), new Network(heard, null, [1250, 4000, 4100]))).result;
  assert.deepEqual(timed.knocks, [{ knock: KNOCK, heard_from: ["192.168.1.31:51000", "192.168.1.40:52000"], heard_after_ms: 1250 }]);
  for (const times of [null, [1250, 4000], [-1, 4000, 4100], ["1250", 4000, 4100], [true, 4000, 4100], [1.5, 4000, 4100]]) {
    const untimed = (await run(request("command", "listen", { bind: "192.168.1.20" }), new Network(heard, null, times))).result;
    assert.deepEqual(untimed.knocks, [{ knock: KNOCK, heard_from: ["192.168.1.31:51000", "192.168.1.40:52000"] }], JSON.stringify(times));
  }
});

test("a card heard after its end is shown without a way to knock on it", async () => {
  const network = new Network([["192.168.1.31:51000", cardDatagram()]]);
  const expires = card.read(SIGNED.card).expires_at;
  const before = (await run(request("command", "listen", { bind: "192.168.1.20" }, KNOCKS), network, expires - 1)).result.cards[0];
  assert.ok("knock" in before && before.note.includes("It is good until") && !before.note.includes("ended"));
  for (const now of [expires, expires + 1, expires + 120]) {
    const heard = (await run(request("command", "listen", { bind: "192.168.1.20" }, KNOCKS), network, now)).result.cards[0];
    assert.ok(heard.signature === "verified" && !("knock" in heard) && heard.note.includes("It has ended") && !heard.note.includes("good until"), String(now));
  }
});

test("a card heard by a machine whose clock is not trusted is shown and offered whatever its end where it names a place there", async () => {
  // A core whose owner does not trust its clock says so. The end of a card with a place on the local network is left to the
  // machine that made it, which checks a poke sent with it there (step 4d of first contact). One with no place there goes
  // through the board, where the core judges its end by this clock, so once it has ended by it, it is shown with no way to
  // knock and what to do instead (a review of 13 December 2026).
  const keys = Keys.fromSeedHex("40".repeat(32));
  const placedText = coreCards.text("k7rq2m4xw5tbz3yd6ena", keys.public, NOW + 600, "field", ["lan:192.168.1.31:47476"]);
  const placed = new Network([["192.168.1.31:51000", cardDatagram(placedText, coreCards.proof(keys, placedText))]]);
  const plain = new Network([["192.168.1.31:51000", cardDatagram()]]);
  const untrusted = { ...KNOCKS, clock: "untrusted" };
  for (const now of [NOW + 599, NOW + 600, NOW + 721, NOW + 10 ** 6]) {
    const [heard] = (await run(request("command", "listen", { bind: "192.168.1.20" }, untrusted), placed, now)).result.cards;
    assert.ok(heard.knock.includes("--over lan") && heard.note.includes("not trusted") && !heard.note.includes("good until") && !heard.note.includes("It has ended"), String(now));
  }
  const expires = card.read(SIGNED.card).expires_at;
  const [before] = (await run(request("command", "listen", { bind: "192.168.1.20" }, untrusted), plain, expires - 1)).result.cards;
  assert.ok(before.knock.startsWith("aamio poke send") && !before.knock.includes("--over lan") && before.note.includes("good until"), before.note);
  for (const now of [expires, expires + 121, expires + 10 ** 6]) {
    for (const [kind, call] of [["command", "listen"], ["tool", "aamio_addon_discovery_listen"]]) {
      const [heard] = (await run(request(kind, call, { bind: "192.168.1.20" }, untrusted), plain, now)).result.cards;
      assert.ok(!("knock" in heard) && heard.note.includes("ended by this machine's clock, which is not trusted") && heard.note.includes("set the clock"), `${now} ${kind}`);
    }
  }
  const passed = (await run(request("command", "listen", { bind: "192.168.1.20" }, KNOCKS), plain, expires + 121)).result;
  assert.deepEqual([passed.cards, passed.ignored_reasons], [[], { card_expired: 1 }], "a clock that is trusted passes over a card long ended");
});

test("on a machine whose clock is not trusted the advice knocks over the local network where the card names a place", async () => {
  // Through the board the end of a card is judged by this clock, so the advice for a card shown whatever its end goes over
  // the local network, where the machine that made the card judges it. Over MCP a poke goes through the board.
  const keys = Keys.fromSeedHex("40".repeat(32));
  const text = coreCards.text("k7rq2m4xw5tbz3yd6ena", keys.public, NOW + 600, "field", ["lan:192.168.1.31:47476"]);
  const proof = coreCards.proof(keys, text);
  const network = new Network([["192.168.1.31:51000", cardDatagram(text, proof)]]);
  const untrusted = { ...KNOCKS, clock: "untrusted" };
  const [heard] = (await run(request("command", "listen", { bind: "192.168.1.20" }, untrusted), network, NOW + 10 ** 6)).result.cards;
  assert.ok(heard.knock.startsWith(`aamio poke send --card "${text}" --proof ${proof} --over lan knocks on whoever made the card, on the local network`), heard.knock);
  const [trusted] = (await run(request("command", "listen", { bind: "192.168.1.20" }, KNOCKS), network, NOW)).result.cards;
  assert.ok(trusted.knock.startsWith(`aamio poke send --card "${text}" --proof ${proof} knocks`), "a clock that is trusted keeps the advice it had");
  const [tool] = (await run(request("tool", "aamio_addon_discovery_listen", { bind: "192.168.1.20" }, untrusted), network, NOW + 10 ** 6)).result.cards;
  assert.equal(tool.knock, `A poke on the local network goes from the command line only: ${heard.knock}`, "over MCP the board would judge the card here");
  const [board] = (await run(request("tool", "aamio_addon_discovery_listen", { bind: "192.168.1.20" }, KNOCKS), network, NOW)).result.cards;
  assert.ok(board.knock.startsWith("aamio_poke_send"), "a clock that is trusted keeps the board's advice over MCP");
  const [plain] = (await run(request("command", "listen", { bind: "192.168.1.20" }, untrusted), new Network([["192.168.1.31:51000", cardDatagram()]]), NOW)).result.cards;
  assert.ok(!plain.knock.includes("--over lan"), "a card that names no place on the local network keeps the board's advice");
});

const SENDS = [["announce", { card: SIGNED.card, proof: SIGNED.proof, to: "192.168.1.31" }], ["knock", { knock: KNOCK, to: "192.168.1.31" }]];

for (const [call, args] of SENDS) {
  test(`a send that stopped says whether anything went: ${call}`, async () => {
    for (const [went, reason] of [[0, "not_sent"], [2, "partial_send"]]) {
      const said = await run(request("command", call, { repeat: "3", ...args }), new Network([], new datagrams.NotAllSent(new Error("Network is unreachable"), went)));
      assert.deepEqual([said.exit_code, said.result.reason, said.result.datagrams], [5, reason, went]);
      assert.equal(said.result.fix.includes("may have been heard"), went > 0);
    }
  });

  test(`datagrams that would outlast the call are not begun: ${call}`, async () => {
    let network = new Network();
    assert.deepEqual([(await run(request("command", call, { repeat: "10", interval: "9", ...args }), network)).exit_code, network.sent.length], [0, 1], "81 seconds fit in 85");
    network = new Network();
    let said = await run(request("command", call, { repeat: "10", interval: "10", ...args }), network);
    assert.deepEqual([said.exit_code, said.result.reason, network.sent], [2, "too_long", []]);
    const asked = request("command", call, { repeat: "4", interval: "10", ...args });
    asked.deadline_seconds = 30;
    network = new Network();
    said = await run(asked, network);
    assert.deepEqual([said.result.reason, network.sent], ["too_long", []], "the call's own time, when the request gives it");
  });
}

test("the system turning a datagram down is said with how many went", async () => {
  await assert.rejects(datagrams.send(Buffer.alloc(70000, 0x78), "127.0.0.1", 9, null, false, 2, 0, async () => {}),
    (error) => error instanceof datagrams.NotAllSent && error.sent === 0);
});
