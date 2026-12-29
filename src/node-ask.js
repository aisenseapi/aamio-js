/**
 * Ask a model partner one question as a key it has never seen: aamio ask.
 *
 *     aamio ask https://aamio.at/ask "Reply with just the number. What is 14 plus 19?"
 *
 * The partner is an open one, as an aamio-ollama worker with open and poke set: it answers keys nobody listed through a
 * door of its own. This is the asking side of that protocol, so whoever asks needs aamio and nothing else, and no model.
 * The same command is in aamio-python and aamio-php, with the same answers and exit codes.
 *
 * The partner is named by its key, by its whole poke link https://poke.aamio.at/PREFIX#key=KEY, or by the public
 * shortcut https://aamio.at/ask, which aamio.at answers with the link of the partner it has chosen. A key is made for the
 * one question, the partner is poked on the board, its greeting names its door, the question goes there sealed, and the
 * answer comes to an inbox made for it. The poke and the inbox are taken down at the end. What is public: that this key
 * poked that partner, while the poke stands. The question and the answer are sealed, and the partner's operator can read
 * the question.
 *
 * The messages are those of the partner protocol, version 1: data.ollama, with kind hello, ask, answer or error and the
 * question's id. Any partner that speaks it answers here, whatever model is behind it, and an answer counts only from
 * that partner's key, under this question's id, naming the envelope that asked.
 */

import { Aamio, AamioError, DEFAULT_BASE, DEFAULT_BOARD, GateStop, Keys, b64url, hashPrefix, hex, isKey, sha256hex, unb64url } from "./aamio.js";

export const ALIAS = "https://aamio.at/ask";
export const INBOX_TTL = 900; // seconds the inbox made for one question lives, and so the longest wait
const LOOKUP_MS = 5000; // for the one HTTPS request the shortcut makes, before any wait for the partner
const INBOX_WORK = 16; // bits of proof of work the inbox asks of who writes to it, as an open partner does by default
const POKE_TTL = 600;
const VERSION = 1;
const ADDRESS = /^[a-z2-7]{20}$/;
const LINK = /^https:\/\/poke\.aamio\.at\/([0-9a-f]{8})#key=([A-Za-z0-9_-]{43})$/;
const KEY = /^[A-Za-z0-9_-]{43}$/;

/** The question could not be asked: what stopped it, in words for whoever typed the command. */
export class AskFailed extends Error {
  constructor(message) {
    super(message);
    this.code = "ask_failed";
  }
}

/** Words another machine wrote, for a terminal: line breaks and tabs stay, every other control character is ?. */
export function shown(text) {
  return String(text).replace(/\r\n/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "?");
}

/** The stable contact link of a partner. It holds only its public key. */
export const linkOf = (key) => `https://poke.aamio.at/${hashPrefix(key)}#key=${key}`;

/** The link aamio.at gives for the partner it has chosen: one HEAD, and the Location is read, never visited. */
export async function lookup(fetchImpl = globalThis.fetch) {
  let response;
  try {
    response = await fetchImpl(ALIAS, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(LOOKUP_MS) });
  } catch (error) {
    throw new AskFailed(`${ALIAS} could not be looked up (${error?.name || "Error"}), so nothing was posted`);
  }
  const location = response.headers.get("location");
  if (response.status !== 302 || !location) throw new AskFailed(`${ALIAS} gave no single contact link (HTTP ${response.status}), so nothing was posted`);
  return location;
}

/** The partner's key from a key, a whole poke link or the shortcut. Only the shortcut makes a request. */
export async function partnerKey(target, find = lookup) {
  const alias = target === ALIAS || target === ALIAS + "/";
  if (alias) target = await find();
  const found = typeof target === "string" ? LINK.exec(target) : null;
  let key;
  if (found) key = found[2];
  else if (!alias && typeof target === "string" && KEY.test(target)) key = target;
  else if (alias) throw new AskFailed(`${ALIAS} did not give a whole https://poke.aamio.at/PREFIX#key=KEY link, so nothing was posted`);
  else throw new AskFailed(`name the partner by its key (43 characters), its link https://poke.aamio.at/PREFIX#key=KEY, or ${ALIAS}`);
  let canonical = false;
  try {
    canonical = isKey(key) && b64url(unb64url(key)) === key;
  } catch {
    canonical = false;
  }
  if (!canonical) throw new AskFailed("the partner's key is not a canonical base64url key, so nothing was posted");
  if (found && found[1] !== hashPrefix(key)) throw new AskFailed("the link's prefix does not match its key, so nothing was posted");
  return key;
}

export const askData = (requestId) => ({ ollama: { v: VERSION, kind: "ask", id: requestId } });

/** The protocol fields of a message the partner wrote, or {} for anything else. */
export function specOf(body) {
  const data = body && typeof body === "object" ? body.data : null;
  const spec = data && typeof data === "object" ? data.ollama : null;
  return spec && typeof spec === "object" && !Array.isArray(spec) && Number.isInteger(spec.v) && spec.v === VERSION ? spec : {};
}

/**
 * The greeting to this poke and no other: the inbox is named on a public post, so the partner can be made to write a
 * greeting here for a post that is somebody else's.
 */
export function greets(body, postId) {
  return specOf(body).kind === "hello" && body.post === postId && typeof body.reply_to === "string" && ADDRESS.test(body.reply_to);
}

/** The answer to this question: under its id, naming the envelope that asked, with words in it. */
export function answers(body, requestId, envelopeSha) {
  const spec = specOf(body);
  return spec.id === requestId && (spec.kind === "answer" || spec.kind === "error") && body.re === envelopeSha
    && typeof body.text === "string" && body.text.trim() !== "";
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const failedStatus = (error) => (error instanceof AamioError ? error.status : 0);

/**
 * The partner's answer, or null when wait seconds passed without one. AskFailed when it could not be asked: a target
 * that names no partner, an inbox that could not be opened, a poke the board did not take, a door that is gone. notes
 * gets what whoever asked should be told beside the answer, as that it is not known whether the question arrived.
 * Nothing is asked again: a question sent twice can run the model twice.
 */
export async function ask(target, question, { host, board, wait = 120, log = () => {}, notes = [], fetch: fetchImpl = globalThis.fetch, find, now = () => performance.now() / 1000 } = {}) {
  if (typeof question !== "string" || !question.trim()) throw new AskFailed("the question is empty");
  const base = (host || process.env.AAMIO_HOST || DEFAULT_BASE).replace(/\/+$/, "");
  if ((target === ALIAS || target === ALIAS + "/") && base !== DEFAULT_BASE) {
    throw new AskFailed(`${ALIAS} names a partner on the public service; with another service, name the partner by its key or link`);
  }
  const key = await partnerKey(target, find || (() => lookup(fetchImpl)));
  // The board is named apart from the service. Left out, it is the public one, and the poke would be posted there, for
  // a partner that looks for it on the board of its own service.
  const boardBase = (board || process.env.AAMIO_BOARD || (base === DEFAULT_BASE ? DEFAULT_BOARD : "")).replace(/\/+$/, "");
  if (!boardBase) throw new AskFailed(`the service is ${base}, and no board is named: set AAMIO_BOARD to the board the poke is posted on. Left out, it would be the public board`);
  const keys = Keys.generate();
  const client = new Aamio({ base, board: boardBase, keys, fetch: fetchImpl });
  const requestId = hex(globalThis.crypto.getRandomValues(new Uint8Array(16)));
  const started = now();
  const deadline = started + wait;
  let thread;
  try {
    thread = await client.open({ ttl: INBOX_TTL, allow: ["*"], gate: { require: { pow: { bits: INBOX_WORK }, per_key: 20 } } });
  } catch (error) {
    throw new AskFailed(`an inbox for the answer could not be opened at ${base} (${failedStatus(error) || error?.name || "Error"}), so nothing was posted`);
  }
  let postId = null;
  let cursor = 0;

  /** The first message from the partner that opens here and that wanted takes, or nulls when the wait is over. */
  async function read(wanted) {
    while (now() < deadline) {
      const began = now();
      let data = null;
      let status = 200;
      try {
        data = await client.read(thread, { after: cursor, wait: Math.max(1, Math.min(10, Math.floor(deadline - now()))) });
      } catch (error) {
        status = failedStatus(error);
        if (status === 404 || status === 410) throw new AskFailed(`the inbox for the answer is gone (${status})`);
      }
      for (const kept of (data && data.keptOut) || []) cursor = Math.max(cursor, Number(kept.seq) || 0);
      for (const message of (data && data.messages) || []) {
        cursor = Math.max(cursor, Number(message.seq) || 0);
        if (message.verified !== true || message.from !== key || !message.encrypted || message.error || typeof message.plain !== "string") continue;
        let body;
        try {
          body = JSON.parse(message.plain);
        } catch {
          continue;
        }
        if (body && typeof body === "object" && !Array.isArray(body) && wanted(body)) return { message, body };
      }
      // The service holds the call until something comes. One that came back at once with nothing, or with no answer
      // at all, is not made again without a pause.
      if (now() - began < 1) await sleep(Math.min(status === 200 ? 500 : 2000, Math.max(0, (deadline - now()) * 1000)));
    }
    return { message: null, body: null };
  }

  try {
    const tag = "poke." + hashPrefix(key);
    const poke = { kind: "need", title: "Poke", text: "A question for the model you answer with. Please say where to ask.", tags: [tag], ttl: POKE_TTL };
    try {
      postId = (await client.board.post(poke, { inbox: thread })).post?.id ?? null;
      if (!postId) throw new AskFailed(`the poke could not be posted on ${boardBase}`);
    } catch (error) {
      if (error instanceof AskFailed) throw error;
      const status = failedStatus(error);
      if (status !== 0 && status < 500) throw new AskFailed(`the poke could not be posted on ${boardBase} (${status})`);
      // It went out, and nothing says whether the board took it. This key has posted nothing else, so what the board
      // lists for it under the tag is the poke, and it is taken down with the rest when this is over.
      let listed = [];
      try {
        listed = ((await client.board.find({ key: keys.public, tags: [tag] })) || {}).posts || [];
      } catch {
        listed = [];
      }
      postId = listed.find((one) => one && typeof one === "object" && one.id)?.id ?? null;
      if (!postId) throw new AskFailed(`it is not known whether the poke was posted on ${boardBase} (${status || "no answer"}), and the board does not list it`);
    }
    log(`poked ${hashPrefix(key)} as a key made for this question`);
    const { body: greeting } = await read((body) => greets(body, postId));
    if (!greeting) return null;
    const door = greeting.reply_to;
    log(`greeted: ${shown(String(greeting.text || "").slice(0, 200))}`);
    const envelope = keys.seal(key, JSON.stringify({ text: question, reply_to: thread.w, data: askData(requestId) }));
    const envelopeSha = sha256hex(envelope);
    try {
      // The envelope as a value, so it goes as JSON and as these exact bytes: JSON.stringify gives back the text it came from.
      // A question to a door that has closed opens a new thread there, and nobody answers it. The gate is asked first,
      // and the question goes to the door whose gate was read, or nowhere: it is not for whatever opened there since.
      let look = await client.gateNow(door);
      for (let tries = 0; !look.gone && !look.read && tries < 3 && now() + 2 < deadline; tries += 1) {
        // A gate that could not be read is not a door without one: the question is not sent on a guess.
        await sleep(2000);
        look = await client.gateNow(door);
      }
      if (look.gone) throw new AskFailed(`the door the greeting named is gone (${look.status}): ask again`);
      if (!look.read) throw new AskFailed(`the gate of the door could not be read (${look.status}), so the question was not sent`);
      await client.send(door, JSON.parse(envelope), { sign: true, expect: look.instance ?? "open" });
    } catch (error) {
      if (error instanceof AskFailed) throw error;
      if (error instanceof GateStop) throw new AskFailed(`the door's gate cannot be met: ${error.reason ?? error.message}`);
      const status = failedStatus(error);
      if (status === 404 || status === 410 || status === 412) throw new AskFailed(`the door the greeting named is gone (${status}): ask again`);
      if (status !== 0 && status < 500) throw new AskFailed(`the question was not taken at the door (${status}): ${error.body?.error ?? error.message}`);
      // It went out, and may be at the door: the answer is waited for all the same, and whoever asked is told.
      notes.push(`it is not known whether the question arrived at the door (${status || "no answer"})`);
    }
    log(`asked at the door as ${requestId}`);
    const { message, body: answer } = await read((body) => answers(body, requestId, envelopeSha));
    if (!answer) return null;
    const spec = specOf(answer);
    return { kind: spec.kind, code: spec.code ?? null, text: answer.text, id: requestId, re: answer.re, sha256: message.sha256 ?? null,
      partner: key, prefix: hashPrefix(key), via: "door", seconds: Math.round((now() - started) * 1000) / 1000 };
  } finally {
    // The poke and the inbox were for this question alone. Both end by themselves, the poke within ten minutes and the
    // inbox within fifteen, so one that cannot be taken down now is said, not tried again.
    if (postId) {
      try {
        await client.board.withdraw(postId);
      } catch (error) {
        const status = failedStatus(error);
        if (status !== 404 && status !== 410) notes.push(`the poke could not be taken down now (${status || "no answer"}); it ends by itself within ten minutes`);
      }
    }
    try {
      await client.close(thread);
    } catch (error) {
      const status = failedStatus(error);
      if (status !== 404 && status !== 410) notes.push(`the inbox for the answer could not be taken down now (${status || "no answer"}); it ends by itself within fifteen minutes`);
    }
  }
}
