import dgram from "node:dgram";
import { Refused } from "./errors.js";

/*
 * The datagrams of the discovery add-on: sent once or a few times, heard for a while, bounded in every way. The same
 * as aamio-python's aamio_discovery.datagrams and aamio-php's Datagrams.
 *
 * A card's datagram is AC1, a newline, the card, a newline and its proof, all of it ASCII: at most 4 + 128 + 1 + 105
 * bytes, far under MAX_DATAGRAM. What comes that is not one is counted and passed over: nothing from the network ends
 * a listener, and nothing it carries is more than text to be checked.
 *
 * Only private, loopback and link-local IPv4 addresses are used, given as numbers: never a name to resolve, the
 * wildcard, a multicast or a public address. A listening socket is bound to one address and its port, never to all of
 * them, and never shared with another program. Where the system hands a broadcast only to a socket bound to the
 * broadcast address, as Linux and macOS do, a second socket is bound there; Windows hands it to the one bound to the
 * machine's own address, and refuses a bind to a broadcast address.
 */

export const CARD_MAGIC = Buffer.from("AC1\n", "ascii");
export const MAX_DATAGRAM = 4096;
export const PORT = 47475;
// The most datagrams one listening keeps: a network that sends more is counted, not kept.
export const HEARD_MOST = 64;
const LOCAL_NETWORKS = [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["127.0.0.0", 8], ["169.254.0.0", 16]];
const PRIVATE_NETWORKS = LOCAL_NETWORKS.slice(0, 3);
// Four numbers from 0 to 255, none written with a leading zero: 192.168.01.1 is no address here, as in aamio-python.
const IPV4 = /^(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})$/;

/** The address as a whole number, or null when the text is not one. */
function numberOf(text) {
  const parts = typeof text === "string" ? IPV4.exec(text) : null;
  if (parts === null) return null;
  const octets = parts.slice(1).map(Number);
  if (octets.some((octet) => octet > 255)) return null;
  return ((octets[0] << 24) >>> 0) + (octets[1] << 16) + (octets[2] << 8) + octets[3];
}

const textOf = (number) => [24, 16, 8, 0].map((shift) => (number >>> shift) & 255).join(".");
const maskOf = (prefix) => (prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0);
const within = (number, [network, prefix]) => ((number & maskOf(prefix)) >>> 0) === numberOf(network);

/** value as a numeric private, loopback or link-local IPv4 address, or Refused. */
export function localIpv4(value, what) {
  const number = numberOf(value);
  if (number === null || !LOCAL_NETWORKS.some((network) => within(number, network))) {
    throw new Refused(`invalid_${what}`, `${what} is a numeric private, loopback or link-local IPv4 address, as 192.168.1.20: never a name, 0.0.0.0, a multicast or a public address`);
  }
  return textOf(number);
}

/** value as a port from 1 to 65535, PORT when it is left out, or Refused. */
export function portOf(value) {
  if (value === null || value === undefined || value === "") return PORT;
  let number = null;
  if (Number.isInteger(value)) number = value;
  else if (typeof value === "string" && /^[0-9]{1,5}$/.test(value)) number = Number(value);
  if (number === null || number < 1 || number > 65535) throw new Refused("invalid_port", `port is a whole number from 1 to 65535, ${PORT} if left out`);
  return number;
}

/**
 * The network the owner names as this machine's address on it with the network's prefix, as 192.168.1.20/24:
 * [the machine's address, {address, prefix, broadcast}], or Refused. The broadcast address is that network's, never
 * one guessed from the last number of an address: 192.168.1.127 is the broadcast of a /25 and an ordinary host on a
 * /24.
 */
export function networkOf(cidr, what) {
  const fix = `${what} is this machine's address on the network with the network's prefix, as 192.168.1.20/24`;
  const parts = typeof cidr === "string" ? /^([0-9.]{7,15})\/([0-9]{1,2})$/.exec(cidr) : null;
  const number = parts === null ? null : numberOf(parts[1]);
  const prefix = parts === null ? null : Number(parts[2]);
  if (number === null || prefix > 32) throw new Refused(`invalid_${what}`, fix);
  const mask = maskOf(prefix);
  const network = (number & mask) >>> 0;
  const broadcast = (network | (~mask >>> 0)) >>> 0;
  if (prefix < 8 || prefix > 30 || !PRIVATE_NETWORKS.some(([base, size]) => prefix >= size && within(network, [base, size]))) {
    throw new Refused(`invalid_${what}`, `a broadcast goes only on a private IPv4 network with a prefix from /8 to /30: ${fix}`);
  }
  if (number === network || number === broadcast) throw new Refused(`invalid_${what}`, `${textOf(number)} is no host address on ${textOf(network)}/${prefix}: ${fix}`);
  return [textOf(number), { address: textOf(network), prefix, broadcast: textOf(broadcast) }];
}

/** The datagram that carries a card and its proof. */
export function cardDatagram(card, proof) {
  return Buffer.concat([CARD_MAGIC, Buffer.from(card, "ascii"), Buffer.from("\n", "ascii"), Buffer.from(proof, "ascii")]);
}

/** [card, proof] from a datagram that carries a card, or null for one that does not. */
export const KNOCK_MAGIC = Buffer.from("AK1\n", "ascii");
// A knock is a poke on the local network, made and signed by the core (aamio poke send --over lan): this add-on carries
// it as it is and checks nothing in it but its start, its size and that it is text.
export const KNOCK_MOST = 2048;
const strictText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** A datagram that carries a knock, as text, or null for one that does not. */
export function knockOf(data) {
  if (data.length < KNOCK_MAGIC.length || data.length > KNOCK_MOST || !Buffer.from(data.subarray(0, KNOCK_MAGIC.length)).equals(KNOCK_MAGIC)) return null;
  try {
    return strictText.decode(data);
  } catch {
    return null;
  }
}

export function cardOf(data) {
  if (data.length < CARD_MAGIC.length || !data.subarray(0, CARD_MAGIC.length).equals(CARD_MAGIC)) return null;
  const rest = data.subarray(CARD_MAGIC.length);
  if (rest.some((byte) => byte > 127)) return null;
  const parts = rest.toString("ascii").split("\n");
  return parts.length === 2 ? parts : null;
}

const pause = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

function bound(sock, address, port) {
  return new Promise((resolve, reject) => {
    const failed = (error) => reject(error);
    sock.once("error", failed);
    sock.bind({ address, port, exclusive: true }, () => {
      sock.removeListener("error", failed);
      resolve();
    });
  });
}

/**
 * data to host:port, repeat times with interval seconds between: how many went. From source when it is given, an
 * address of this machine. Sent without a receipt: an error when the system would not send one whole.
 */
/** A send that stopped: sent is how many datagrams the system took before it, 0 when none did. */
export class NotAllSent extends Error {
  constructor(cause, sent) {
    super(cause?.message ?? String(cause));
    this.name = "NotAllSent";
    this.code = cause?.code;
    this.sent = sent;
  }
}

export async function send(data, host, port, source = null, broadcast = false, repeat = 1, interval = 1, sleep = pause) {
  const sock = dgram.createSocket({ type: "udp4", reuseAddr: false });
  let sent = 0;
  try {
    await bound(sock, source ?? undefined, 0);
    if (broadcast) sock.setBroadcast(true);
    for (let index = 0; index < repeat; index++) {
      if (index) await sleep(interval);
      await new Promise((resolve, reject) => sock.send(data, port, host, (error, bytes) => {
        if (error) reject(error);
        else if (bytes !== data.length) reject(new Error("the whole datagram was not sent"));
        else resolve();
      }));
      sent += 1;
    }
  } catch (error) {
    // How many went before it: one that went may be heard.
    throw error instanceof NotAllSent ? error : new NotAllSent(error, sent);
  } finally {
    sock.close();
  }
  return sent;
}

/** Whether this system hands a broadcast only to a socket bound to the broadcast address: Linux, the BSDs and macOS do. */
export const ownBroadcastSocket = () => process.platform !== "win32";

/**
 * What came to bind:port for seconds, and to the broadcast address of network as well when it is given:
 * {bound, heard: [[source, data]], received, ignored, reasons}. An error when a socket cannot be bound. ready, when
 * given, is called once every socket is bound, and never when one could not be.
 */
export async function listen(bind, port, seconds, network = null, { ready = null } = {}) {
  const addresses = [[bind, port]];
  if (network !== null && ownBroadcastSocket()) addresses.push([network.broadcast, port]);
  const heard = [];
  // For each one heard, the milliseconds from the start of the listening to when it came.
  const after = [];
  const reasons = {};
  let received = 0;
  let start = null;
  const passedOver = (reason) => {
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  };
  const sockets = [];
  try {
    for (const [address, number] of addresses) {
      const sock = dgram.createSocket({ type: "udp4", reuseAddr: false });
      sockets.push(sock);
      await bound(sock, address, number);
      sock.on("error", () => {});
      sock.on("message", (data, from) => {
        received += 1;
        if (data.length > MAX_DATAGRAM) return passedOver("too_large");
        try {
          localIpv4(from.address, "source");
        } catch {
          return passedOver("not_local");
        }
        if (heard.length >= HEARD_MOST) return passedOver("too_many");
        heard.push([`${from.address}:${from.port}`, data]);
        after.push(start === null ? 0 : Math.max(0, Math.floor(performance.now() - start)));
      });
    }
    start = performance.now();
    if (ready !== null) ready();
    await pause(seconds);
  } finally {
    for (const sock of sockets) {
      try {
        sock.close();
      } catch {
        // One that never bound has nothing to close.
      }
    }
  }
  return { bound: addresses.map(([address, number]) => `${address}:${number}`), heard, after_ms: after, received, ignored: Object.values(reasons).reduce((a, b) => a + b, 0), reasons };
}
