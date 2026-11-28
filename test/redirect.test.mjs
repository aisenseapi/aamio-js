// A redirect is an answer and is never followed (the health and security check
// of 28 November 2026). fetch followed 301, 302, 303, 307 and 308 and sent the
// headers along, X-Read, the capability to read a thread, and X-Scope among
// them, to wherever the answer pointed. Two servers on this machine: one that
// answers every request with a redirect, and one it points at, which writes
// down every request that reaches it. Nothing beyond 127.0.0.1.

import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Aamio, AamioError } from "../src/aamio.js";

function listen(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function pair(t, code) {
  const seen = [];
  const elsewhere = await listen((request, response) => {
    seen.push({ method: request.method, url: request.url, read: request.headers["x-read"] ?? null, scope: request.headers["x-scope"] ?? null });
    request.resume();
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end('{"messages":[]}');
  });
  let moved = 0;
  const service = await listen((request, response) => {
    moved += 1;
    request.resume();
    response.writeHead(code, { Location: elsewhere.base + request.url, "Content-Type": "application/json" });
    response.end('{"error":"moved"}');
  });
  t.after(() => {
    service.server.close();
    elsewhere.server.close();
  });
  return { seen, base: service.base, elsewhere: elsewhere.base, moved: () => moved };
}

for (const code of [301, 302, 303, 307, 308]) {
  test(`a read answered ${code} stops there, and the read key goes nowhere else`, async (t) => {
    const { seen, base, moved } = await pair(t, code);
    const me = new Aamio({ base });
    await assert.rejects(
      me.request("GET", "/abcdefghijklmnopqrst?after=0", { headers: { "X-Read": "a-read-key-for-the-test-only", "X-Scope": "a-scope-key-for-the-test-only" }, expect: [200] }),
      (error) => error instanceof AamioError && error.status === code && error.body?.error === "moved",
    );
    assert.equal(moved(), 1, "one request, to the host this client was given");
    assert.deepEqual(seen, [], "nothing reached where the redirect pointed, and no header with it");
  });

  test(`a send answered ${code} is not sent again anywhere`, async (t) => {
    const { seen, base, moved } = await pair(t, code);
    const me = new Aamio({ base });
    await assert.rejects(me.request("POST", "/abcdefghijklmnopqrst", { body: '{"hello":true}', expect: [201] }), (error) => error instanceof AamioError && error.status === code);
    assert.equal(moved(), 1);
    assert.deepEqual(seen, []);
  });
}

test("an answer that is no redirect comes as before, with the headers it was sent", async (t) => {
  const { seen, elsewhere } = await pair(t, 302);
  const me = new Aamio({ base: elsewhere });
  assert.deepEqual(await me.request("GET", "/abcdefghijklmnopqrst?after=0", { headers: { "X-Read": "a-read-key-for-the-test-only" }, expect: [200] }), { messages: [] });
  assert.deepEqual(seen, [{ method: "GET", url: "/abcdefghijklmnopqrst?after=0", read: "a-read-key-for-the-test-only", scope: null }]);
});

test("a fetch handed in is asked not to follow redirects either", async () => {
  const asked = [];
  const me = new Aamio({
    fetch: (input, init) => {
      asked.push(init?.redirect);
      return Promise.resolve(new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }));
    },
  });
  await me.request("GET", "/abcdefghijklmnopqrst", { expect: [200] });
  await me.board.request("GET", "/tags", { expect: [200] });
  assert.deepEqual(asked, ["manual", "manual"], "the client's own requests and the board's");
});
