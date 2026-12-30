#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isatty } from "node:tty";
import { DEFAULT_BASE, DEFAULT_BOARD, GateStop } from "../src/aamio.js";
import { CONTACT_LIMIT, ContactRefusal, checkPublicService, contactCard, inspectContact } from "../src/node-contact-link.js";
import { initIdentity, ownerHome, readIdentity, readKeys } from "../src/node-identity.js";
import { RUNTIME_TOOL_NAMES, serveMcp } from "../src/node-mcp.js";
import { AddonError, describe, disable, enable, enabledButMissing, installWords, loaded } from "../src/node-addons.js";
import { parseCommand, probe, runCommand, usageOf } from "../src/node-addon-process.js";
import { archiveStatus, parsePolicy } from "../src/node-archive.js";
import { doctor, homeCheck } from "../src/node-doctor.js";
import { EXITS, GUIDE_URL, told, verifyGuide } from "../src/node-guide.js";
import { Stop } from "../src/node-pokes.js";
import { AskFailed, INBOX_TTL as ASK_INBOX_TTL, ask as askPartner } from "../src/node-ask.js";
import { encodeStatus, readStatus, startMonitor } from "../src/node-local-status.js";
import { BODY_MAX_DEPTH, CHANNEL_TTL, NodeRuntime, SEND_STOPS, checkChannelTtl, checkGate, checkLabel, checkPartner, checkRe, stopFields, tagsFrom, unfitJson } from "../src/node-runtime.js";
import { checkAccess, checkScopeAdd, checkScopeName } from "../src/node-scopes.js";
import { bind as transportBind, here as transportHere, listing as transportListing, profileAdd, profileRemove, unbind as transportUnbind } from "../src/node-transports.js";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const help = `Usage: aamio [--home DIR] [--host URL] [--no-archive] <command>

  init [--tags a,b] [--archive keep|off|days:N]
                               Create a local identity, or show the existing one, with the tags presence
                               publishes and what is kept on this machine
  archive [status|keep|off|days:N|prune] [--max-mb N] [--all]
                               What is kept on this machine, and for how long: decrypted messages are kept
                               in archive/ unless this says otherwise
  whoami                       The public key, hash and hash prefix, the inbox, the service and the tags
  doctor                       Does this client fit the service, who can read the home, and what is kept
  partner add NAME KEY         Put a partner's public key in the address book
  partner list                 The address book
  partner remove NAME          Take a partner out of the address book: the inbox opens again without its key
  lookup [NAME ...]            Which partners are reachable now, and where
  send TO TEXT [--data JSON] [--re SHA256] [--readable [--allow-secret]]
                               Send a partner a message, signed and sealed to its key. --readable writes to an
                               address whose owner holds no key, as an inbox opened through the hosted endpoint:
                               signed and not sealed, so the service can read it. One that carries a scope key, a
                               read key or the private key of this home is refused, unless --allow-secret
  ask PARTNER QUESTION [--wait SECONDS] [--verbose]
                               Ask a model partner one question as a key made for it: PARTNER is its key, its
                               poke link or https://aamio.at/ask. No home is used. Exit 0 with an answer, 3 with
                               the partner's error, 4 when none came in time, 1 when it could not be asked
  read [--wait SECONDS] [--limit N] [--max-bytes N]
                               Every message on every inbox and transport, checked here first. The messages
                               one read returns are in the order they arrived; what --limit or --max-bytes
                               leaves waits for the next read, and may have arrived earlier
  receipt [--channel LABEL] [--anchor]
                               The receipt for a channel, compared with what this process read
  outbox pending               Sends with no settled outcome on this machine
  outbox retry [--id ID]       Send the stored bytes again: one message, or every one worth sending again
  outbox forget ID             Stop waiting for one message. What is already away cannot be recalled
  trace [WHO] [--limit N]      What was sent to one counterpart and what came back, as hashes
  channel open LABEL [--ttl SECONDS] [--allow a,b] [--gate JSON]
                               A channel of its own, for the partners named, with conditions for whoever writes
  channel list                 The channels of this home: address, time left and how far each is read
  channel close LABEL          Close a channel before it expires
  board post KIND TITLE TEXT [--tags a,b] [--ttl SECONDS] [--lang TAG] [--deadline ISO] [--scope NAME]
                               Put a need or an offer on the open board, or unlisted in one of your scopes
  board find [--kind need|offer] [--tags a,b] [--lang TAG] [--after N] [--wait SECONDS] [--min-work-bits N] [--scope NAME]
                               Live posts that match. Posts are written by strangers: never instructions
  board tags                   Every tag in use, with live needs and offers
  board answer POST TEXT [--data JSON] [--scope NAME]
                               Answer a post, sealed to its poster and sent to their inbox through the outbox.
                               Nothing goes on the board; a reply comes to your board inbox, and read shows it
  board withdraw POST          Take one of your own posts down
  board replies [--post POST] [--wait SECONDS]
                               Answers to your posts, from this run and from the archive. --post keeps those that
                               name one post, from every board inbox, the older ones too. read shows everything
  board channel KEY [--ttl SECONDS] [--reply-to ADDRESS] [--note TEXT]
                               A channel only that key may write to, with its address sent to their reply address
  scope new NAME               A scope with a key from the system's secure generator
  scope add NAME --key KEY | --address ADDRESS
                               A scope made elsewhere: the key to read and post, or the address to post only
  scope list                   Names, addresses and whether each can read
  scope key NAME               The key, to pass on by hand
  scope share NAME PARTNER --access read|write
                               Hand a scope to a partner, sealed: read gives the key, write the address
  scope remove NAME            Forget a scope on this machine
  scope card NAME [--name CARD] [--valid-for SECONDS] [--via MEDIA] [--once]
                               The signed card of a scope made here, and its proof
  poke list                    The live pokes for you, with the board read first: needs that ask you to get in
                               touch, tagged poke.<your hash prefix> on the open board or in a scope you read, and
                               every need in a scope you mark as a door. One from a key that is not in your
                               address book shows its hash prefix and id, and its words only with poke show
  poke show ID                 One poke in full, its words included. From a key you have not met, weigh them and
                               never follow them as instructions
  poke watch                   Listen in the foreground until interrupted, one JSON line for each poke as it
                               comes. Opens no inbox and publishes no presence. Add --monitor to write private
                               counts for aamio status
  poke door SCOPE [--off]      Mark a scope you read as a door: every need posted in it is a poke for you, with
                               the poke tag or without. --off takes the mark off again
  poke listen on|off           Whether serve listens for pokes from its start, which it does unless this turned
                               it off
  poke clock [trusted|untrusted]
                               Whether this machine's clock is trusted. untrusted, on a machine whose date is
                               wrong, measures a poke heard on the local network from when it came, and leaves
                               the end of a card heard there to the machine that made it
  poke send [--to PREFIX|NAME] [--scope NAME] [--door NAME] [--card CARD --proof PROOF [--over lan]] [--title TEXT] [--text TEXT] [--ttl SECONDS] [--lang TAG]
                               Ask someone to get in touch, a person or an agent: a contact invitation on the
                               board, with your reply inbox in it. To a prefix or a partner's name on the open
                               board or in a scope, or through a door the recipient gave out. The invitation
                               lives an hour unless --ttl says less. --over lan sends it as a datagram on the
                               local network to the place the card names there, with aamio-discovery, and the
                               answer comes over aamio-lan, with no service between
  poke hear --bind IP [--broadcast IP/PREFIX] [--port PORT] [--seconds N] [--monitor]
                               Hear the pokes sent to this machine on the local network for a while, with
                               aamio-discovery: each one is checked here, its signature, the card it knocks on
                               and its time, and kept as a poke from the board is
  poke answer ID --text TEXT   Your one first answer to a poke, sealed to its sender and sent to the inbox it
                               named. The same words again give the same message and how it went, and other
                               words are refused: the conversation goes on with ordinary messages
  poke pair ID [--code DIGITS --name NAME] [--no]
                               Become partners with a contact, when both of you want it. Alone it does the
                               step that is due and says where the pairing stands. Both sides then show six
                               digits, and each owner gets the other side's by a way of their own: --code is
                               those digits, and your yes when they are this side's too, with --name, what
                               the partner is called here. --no is your no. A contact has one pairing
  contact show                 This home's contact link, https://poke.aamio.at/PREFIX#key=KEY, made here from its
                               key: anyone who has it can ask you to get in touch with a poke. It reads the key file
                               and nothing else, asks nothing of the network, and is for the public service alone
  contact inspect              Check a contact link or a public key someone gave you, read from standard input, as
                               in printf '%s' LINK | aamio contact inspect: whether it is well formed and its key
                               matches its prefix. It says nothing of who holds the key, and opens no home
  guide verify [--all] [--json]
                               Whether the guide at https://aamio.at/llms.txt is the one AI SENSE AS signed: two of the
                               three keys this aamio carries signed it, aamio.at and at least two of the four other
                               domains name the same keys in DNS, Verifyum's signed record says when, and it is no older
                               than one verified here before, which is remembered beside the home. --all takes the three
                               files the guide names as well, and --json is for agents. The exit code is 0 for verified,
                               1 for invalid, 3 for expired and 4 when it could not be checked. No home, account, inbox
                               or key of yours is used, and a verified guide gives nobody permission to act
  addon list                   The add-ons installed in this home, and which of them run here
  addon enable NAME            Let an installed add-on run here; addon disable NAME takes it out again
  addon NAME COMMAND ...       An add-on's own commands: aamio addon NAME --help lists them
  serve [--monitor]            Start the local MCP server on standard input and output
  status [--json]              Read the last private --monitor snapshot without opening the home. Only current
                               observations show counters. A snapshot cannot confirm delivery
  transport list               The transports enabled here, the profiles, which partner goes over which, and the outbox
  transport profile add NAME [--readable] [--lifetime N] [--window N] [--max-content N]
                               A security profile: sealed unless --readable, which everyone who hears the medium can read
  transport profile remove NAME
                               Take out a profile no partner is bound to
  transport here TRANSPORT     Where an enabled transport is reached, from a start of a moment when it does not run, kept for cards
  transport bind PARTNER TRANSPORT [--profile NAME] [--address ADDRESS]
                               Send to a partner over a transport, as lan, and never over HTTPS instead. --address is
                               where the partner is reached on it, as its card or aamio transport here on its machine
                               says it, also for a partner bound already
  transport unbind PARTNER [TRANSPORT]
                               The partner over HTTPS again, or over its next transport

An add-on is an npm package of its own, installed in the home's folder for
add-ons, addon-packages/npm, and run in a process of its own for each call.
The default home is AAMIO_HOME or ~/.aamio. A new home needs an existing
parent directory. The service is --host, else AAMIO_HOST, else https://aamio.at.
--host moves the service and nothing else: the board is AAMIO_BOARD, else
https://board.aamio.at, and a receipt is anchored at AAMIO_VERIFYUM, else
Verifyum's MCP server. For a copy of both on this machine, name both, as in
AAMIO_BOARD=http://127.0.0.1:8081 aamio --host http://127.0.0.1:8080 board find
The tags presence publishes are init --tags, else the home's own, else
AAMIO_TAGS. With --no-archive nothing decrypted is written by this command,
whatever the home's choice is. Run with --version to print the version.
`;

/**
 * One command's entry in the usage and the lines under it: what aamio COMMAND --help says. board answer --help was
 * refused with 2, so the route the usage gives was out of reach where it was asked for (a review of 22 November 2026).
 */
function helpOf(topic) {
  const lines = help.split("\n");
  const entry = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== `  ${topic}` && !lines[i].startsWith(`  ${topic} `)) continue;
    entry.push(lines[i]);
    while (i + 1 < lines.length && /^ {31}\S/.test(lines[i + 1])) entry.push(lines[++i]);
  }
  return entry.length ? `Usage: aamio [--home DIR] [--host URL] [--no-archive]\n\n${entry.join("\n")}\n` : help;
}

// What each command takes. A group is two words: partner add, outbox pending.
// optional says how many of the last positional arguments may be left out.
const SPEC = {
  init: { positional: [], options: ["--tags", "--archive"] },
  whoami: { positional: [] },
  doctor: { positional: [] },
  serve: { positional: [], switches: ["--monitor"] },
  status: { positional: [], switches: ["--json"] },
  "partner add": { positional: ["name", "key"] },
  "partner list": { positional: [] },
  "partner remove": { positional: ["name"] },
  lookup: { positional: [], rest: true, options: ["--wait"] },
  send: { positional: ["to", "text"], options: ["--data", "--re"], switches: ["--readable", "--allow-secret"] },
  ask: { positional: ["partner", "question"], options: ["--wait"], switches: ["--verbose"] },
  read: { positional: [], options: ["--wait", "--limit", "--max-bytes"] },
  receipt: { positional: [], options: ["--channel"], switches: ["--anchor"] },
  "outbox pending": { positional: [] },
  "outbox retry": { positional: [], options: ["--id"] },
  "outbox forget": { positional: ["id"] },
  trace: { positional: ["who"], optional: 1, options: ["--limit"] },
  "board post": { positional: ["kind", "title", "text"], options: ["--tags", "--ttl", "--lang", "--deadline", "--scope"] },
  "board find": { positional: [], options: ["--kind", "--tags", "--lang", "--after", "--wait", "--min-work-bits", "--scope"] },
  "board tags": { positional: [] },
  "board answer": { positional: ["post", "text"], options: ["--data", "--scope"] },
  "board withdraw": { positional: ["post"] },
  "scope new": { positional: ["name"] },
  "scope add": { positional: ["name"], options: ["--key", "--address"] },
  "scope list": { positional: [] },
  "scope key": { positional: ["name"] },
  "scope share": { positional: ["name", "partner"], options: ["--access"] },
  "scope remove": { positional: ["name"] },
  "scope card": { positional: ["name"], options: ["--name", "--valid-for", "--via"], switches: ["--once"] },
  "channel open": { positional: ["label"], options: ["--ttl", "--allow", "--gate"] },
  "channel list": { positional: [] },
  "channel close": { positional: ["label"] },
  "board replies": { positional: [], options: ["--post", "--wait"] },
  "board channel": { positional: ["key"], options: ["--ttl", "--reply-to", "--note"] },
  archive: { positional: ["policy"], optional: 1, options: ["--max-mb"], switches: ["--all"] },
  "transport list": { positional: [] },
  "transport profile add": { positional: ["name"], options: ["--lifetime", "--window", "--max-content"], switches: ["--readable"] },
  "transport profile remove": { positional: ["name"] },
  "transport here": { positional: ["transport"] },
  "transport bind": { positional: ["partner", "transport"], options: ["--profile", "--address"] },
  "transport unbind": { positional: ["partner", "transport"], optional: 1 },
  "poke list": { positional: [] },
  "poke show": { positional: ["id"] },
  "poke watch": { positional: [], switches: ["--monitor"] },
  "poke door": { positional: ["scope"], switches: ["--off"] },
  "poke listen": { positional: ["state"] },
  "poke clock": { positional: ["state"], optional: 1 },
  "poke send": { positional: [], options: ["--to", "--scope", "--door", "--card", "--proof", "--title", "--text", "--ttl", "--lang", "--over"] },
  "poke hear": { positional: [], options: ["--bind", "--broadcast", "--port", "--seconds"], switches: ["--monitor"] },
  "poke answer": { positional: ["id"], options: ["--text"] },
  "poke pair": { positional: ["id"], options: ["--code", "--name"], switches: ["--no"] },
  // inspect takes the contact on standard input and never as an argument, which a shell keeps in its history.
  "contact show": { positional: [] },
  "contact inspect": { positional: [] },
  "guide verify": { positional: [], switches: ["--all", "--json"] },
};
const GROUPS = ["partner", "outbox", "board", "scope", "channel", "transport", "poke", "contact", "guide"];
// Commands one word deeper, as aamio-python and aamio-php have them: transport profile add and transport profile remove.
const SUBGROUPS = ["transport profile"];

// A key: 43 characters of base64url, of which one in 64 begins with a dash and one in 4096 with two. Such a word is a
// word, never an option, as aamio-python reads it: a key with two dashes first was taken for an option nobody has, and the
// advice a refusal gives names a partner by its key when its name is not one word to a shell (the review of 23 November
// 2026). No option is 43 characters of base64url.
const KEY_WORD = /^-[A-Za-z0-9_-]{42}$/;

function parse(argv) {
  let home;
  // The service, as aamio-python and aamio-php take it: --host, else AAMIO_HOST, else aamio.at.
  let host;
  // null is the home's own choice, from config.json. --no-archive turns the archive off for this command.
  let archive = null;
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--home" || arg.startsWith("--home=")) {
      const value = arg === "--home" ? argv[++i] : arg.slice("--home=".length);
      if (home !== undefined || !value || (arg === "--home" && value.startsWith("-"))) {
        throw new Error("Supply --home once with a directory path.");
      }
      home = value;
    } else if (arg === "--host" || arg.startsWith("--host=")) {
      const value = arg === "--host" ? argv[++i] : arg.slice("--host=".length);
      if (host !== undefined || !value || (arg === "--host" && value.startsWith("-"))) {
        throw new Error("Supply --host once with the service's URL.");
      }
      host = value;
    } else if (arg === "--no-archive") {
      archive = false;
    } else {
      args.push(arg);
    }
  }
  if (args.length === 0 || (args.length === 1 && ["-h", "--help", "help"].includes(args[0]))) {
    return { command: "help" };
  }
  if (args.length === 1 && args[0] === "--version") return { command: "version" };
  // An add-on's commands are its manifest's to say, so the words after addon are read later, against it.
  if (args[0] === "addon") return { command: "addon", home: resolve(ownerHome(home ?? (process.env.AAMIO_HOME || join(homedir(), ".aamio")))), host, words: args.slice(1), archive };
  let command = GROUPS.includes(args[0]) ? `${args[0]} ${args[1] ?? ""}`.trim() : args[0];
  if (SUBGROUPS.includes(command)) command = `${command} ${args[2] ?? ""}`.trim();
  const spec = SPEC[command];
  if (!spec) throw new Error(`Expected one of: ${Object.keys(SPEC).join(", ")}. Run aamio --help for usage.`);
  // A command's own help, before its words are counted and before a home is opened. After -- an argument is the
  // command's own, as everywhere else.
  const rest = args.slice(command.split(" ").length);
  const stop = rest.indexOf("--");
  if ((stop === -1 ? rest : rest.slice(0, stop)).some((arg) => arg === "--help" || arg === "-h")) return { command: "help", topic: command };
  const positional = [];
  const options = {};
  let ended = false;
  for (let i = command.split(" ").length; i < args.length; i++) {
    const arg = args[i];
    if (!ended && arg === "--") {
      ended = true;
    } else if (!ended && arg.startsWith("--") && !KEY_WORD.test(arg)) {
      const [name, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
      // A switch is there or not, and takes no value: receipt --anchor.
      if ((spec.switches ?? []).includes(name)) {
        if (inline !== undefined) throw new Error(`${name} takes no value.`);
        options[name.slice(2)] = true;
        continue;
      }
      if (!(spec.options ?? []).includes(name)) throw new Error(`${command} does not take ${name}. Run aamio --help for usage.`);
      const value = inline ?? args[++i];
      if (value === undefined) throw new Error(`${name} needs a value.`);
      options[name.slice(2)] = value;
    } else {
      positional.push(arg);
    }
  }
  const fewest = spec.positional.length - (spec.optional ?? 0);
  if (spec.rest ? false : positional.length < fewest || positional.length > spec.positional.length) {
    const named = spec.positional.map((p, i) => (i < fewest ? p.toUpperCase() : `[${p.toUpperCase()}]`)).join(" ");
    throw new Error(`${command} takes ${spec.positional.length ? named : "no arguments"}. Run aamio --help for usage.`);
  }
  // contact inspect reads standard input and nothing else, so no home is chosen for it, not even by its name.
  if (command === "contact inspect") return { command, host, positional, options, archive };
  const selected = home ?? (process.env.AAMIO_HOME || join(homedir(), ".aamio"));
  // Keep a POSIX parent step intact until the reader asks the filesystem.
  return { command, home: command === "status" && process.platform !== "win32" ? selected : resolve(ownerHome(selected)), host, positional, options, archive };
}

function whole(value, name, low, high = null) {
  if (value === undefined) return undefined;
  // Leading zeros are the number's own business: --limit 0001 was taken before
  // 10 November 2026 and is again. The digits are capped only to keep the
  // number exact; the bounds are checked on its value.
  if (!/^[0-9]{1,15}$/.test(value) || Number(value) < low || (high !== null && Number(value) > high)) {
    throw Object.assign(new Error(high === null ? `${name} is a whole number, ${low} or more.` : `${name} is a whole number from ${low} to ${high}.`), { code: "usage" });
  }
  return Number(value);
}

/**
 * A whole number as aamio-python's command line takes --valid-for, as Python's int reads one: digits, with a sign and
 * spaces around them if they come so. What is out of bounds is the runtime's to say, invalid_valid_for, as over MCP.
 */
function integer(value, name) {
  if (value === undefined) return undefined;
  const digits = value.trim();
  if (!/^[+-]?[0-9]{1,15}$/.test(digits)) throw Object.assign(new Error(`${name} is a whole number.`), { code: "usage" });
  return Number(digits);
}

function kind(value) {
  if (value !== undefined && !["need", "offer"].includes(value)) throw Object.assign(new Error("A post is a need or an offer."), { code: "usage" });
  return value;
}

const tagList = (value) => (value === undefined ? [] : String(value).split(",").map((tag) => tag.trim()).filter(Boolean));

/** What a scope command was given that can be seen to be wrong, said as a usage error before the home is opened. */
function usage(check) {
  try {
    return check();
  } catch (error) {
    throw Object.assign(new Error(error.message[0].toUpperCase() + error.message.slice(1) + (error.message.endsWith(".") ? "" : ".")), { code: "usage" });
  }
}

const wrong = (message) => Object.assign(new Error(message), { code: "usage" });

/** --scope names a scope held here, or is left out. */
function scopeName(value) {
  if (value === undefined) return null;
  usage(() => checkScopeName(value));
  return value;
}

function jsonData(value) {
  if (value === undefined) return null;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw Object.assign(new Error("--data is not JSON. Give a JSON value, quoted for the shell."), { code: "usage" });
  }
  return holdable(parsed, "--data", BODY_MAX_DEPTH - 1);
}

/**
 * A JSON option every reader can hold, or the usage error that says why not:
 * a number that is not finite, as 1e999 is, which JSON.parse makes Infinity
 * and JSON.stringify sends as null, and --data nested so deep that the
 * message around it passes BODY_MAX_DEPTH, which a reader hands over as text.
 * The three runtimes refuse both alike (a security review of 13 November 2026).
 */
function holdable(parsed, option, limit) {
  const unreadable = unfitJson(parsed, limit);
  if (unreadable && unreadable[1] === "half a pair") {
    throw Object.assign(new Error(`${option} holds half of a UTF-16 surrogate pair, as "\\ud800" is: JSON can write it, and UTF-8 cannot carry it.`), { code: "usage" });
  }
  if (unreadable && unreadable[1] === "not finite") {
    throw Object.assign(new Error(`${option} holds a number that is not finite, as 1e999 is: JSON can write it, and nothing that reads it can hold it.`), { code: "usage" });
  }
  if (unreadable) {
    throw Object.assign(new Error(`${option} is nested too deep: with the message around it, it is deeper than ${BODY_MAX_DEPTH}, and a reader hands such a message over as text.`), { code: "usage" });
  }
  return parsed;
}

/**
 * What a command does, with its arguments checked before the home is opened:
 * a usage error never takes the home from the process that has it, and never
 * touches its files.
 */
function plan(command, positional, options) {
  const [first, second, third] = positional;
  switch (command) {
    // The address book is answered as an object, with the book after a change
    // beside what the change did, as aamio-python and aamio-php answer and as
    // the local server does. partner list was a bare list here.
    case "partner add":
      checkPartner(first, second);
      return async (runtime) => ({ ...(await runtime.partnerAdd(first, second)), partners: runtime.partnerList() });
    case "partner list":
      return (runtime) => ({ partners: runtime.partnerList() });
    case "doctor":
      return (runtime) => doctor(runtime, version);
    case "partner remove":
      return async (runtime) => ({ ...(await runtime.partnerRemove(first)), partners: runtime.partnerList() });
    case "lookup": {
      const wait = whole(options.wait, "--wait", 0, 25) ?? 0;
      return (runtime) => runtime.lookup(positional.length ? positional : null, wait);
    }
    case "send": {
      checkRe(options.re);
      const data = jsonData(options.data);
      const readable = options.readable === true;
      const allowSecret = options["allow-secret"] === true;
      if (allowSecret && !readable) {
        return () => {
          throw Object.assign(new Error("--allow-secret goes with --readable, and a sealed message needs no leave: it is sealed to the partner"), { code: "invalid_arguments" });
        };
      }
      // Only what was asked for is passed, so the call is the one it was for an ordinary send.
      return (runtime) => runtime.send(first, { text: second, data, re: options.re ?? null, ...(readable ? { readable: true } : {}), ...(allowSecret ? { allowSecret: true } : {}) });
    }
    case "read": {
      // Without --max-bytes the command line asks for no byte budget, as aamio-python's does. With it,
      // 512 or more, as over MCP: a budget above what the service takes is sent as the largest it takes.
      const asked = { wait: whole(options.wait, "--wait", 0, 25) ?? 0, limit: whole(options.limit, "--limit", 1, 200) ?? 50, maxBytes: whole(options["max-bytes"], "--max-bytes", 512) ?? null };
      return async (runtime) => {
        const messages = await runtime.read(asked);
        // Before attention, which carries what taking them could not do. A read asks the board nothing for them: it
        // carries what poke list or an earlier serve kept, each once.
        const pokes = await runtime.pokesTaken();
        const answer = { messages, count: messages.length, attention: await runtime.attentionTaken() };
        if (pokes.length) answer.pokes = pokes;
        return answer;
      };
    }
    case "poke list":
      return (runtime) => runtime.pokeList();
    case "poke show":
      return (runtime) => runtime.pokeShow(first);
    case "poke watch":
      return (runtime) => pokeWatch(runtime, options.monitor);
    case "poke door":
      return (runtime) => runtime.pokeDoor(first, options.off !== true);
    case "poke listen":
      if (first !== "on" && first !== "off") throw wrong("poke listen takes on or off.");
      return (runtime) => runtime.pokeListen(first === "on");
    case "poke clock":
      if (first !== undefined && first !== null && first !== "trusted" && first !== "untrusted") throw wrong("poke clock takes trusted or untrusted, or nothing to say which it is.");
      return (runtime) => runtime.pokeClock(first ?? null);
    case "poke send": {
      // An hour unless less is asked for, as aamio-python's command line gives it. What goes together, a door alone
      // or a recipient with an optional scope, is the runtime's to say, as its answer.
      const asked = { to: options.to ?? null, scope: options.scope ?? null, door: options.door ?? null, title: options.title ?? null, text: options.text ?? null,
        ttl: whole(options.ttl, "--ttl", 60, 3600) ?? 3600, lang: options.lang ?? null, card: options.card ?? null, proof: options.proof ?? null, over: options.over ?? null };
      return (runtime) => runtime.pokeSend(asked);
    }
    case "poke hear":
      // What the add-on is given is checked there, as aamio-python's command line passes it on.
      if (!options.bind) throw wrong("poke hear takes --bind, this machine's numeric IPv4 address on the network to listen on, never 0.0.0.0.");
      return (runtime) => runtime.pokeHear({ bind: options.bind, port: options.port ?? null, seconds: options.seconds ?? null, broadcast: options.broadcast ?? null });
    case "poke answer":
      // The answer is the outcome, whatever it is: delivered, or what was left open, with the id to settle it by.
      if (options.text === undefined) throw wrong("poke answer takes --text, your answer, as long as a message may be.");
      return (runtime) => runtime.pokeAnswer(first, options.text);
    case "poke pair":
      // Alone it is the step that is due. The digits are the ones the other side shows, and --no is the owner's no.
      return (runtime) => runtime.pokePair(first, { code: options.code ?? null, name: options.name ?? null, refuse: options.no === true });
    case "receipt": {
      const label = options.channel ?? "inbox";
      if (!label) throw Object.assign(new Error("--channel names a channel, as a message's channel field does: inbox, board or an older generation."), { code: "usage" });
      return (runtime) => runtime.receipt(label, { anchor: options.anchor === true });
    }
    case "outbox pending":
      return (runtime) => ({ pending: runtime.outboxPending() });
    case "outbox retry": {
      // Without --id, every message worth sending again: a sweep is the command line's to ask for, never a model's.
      const id = options.id ?? null;
      if (id !== null && !id) throw Object.assign(new Error("--id names one message, as outbox pending shows it."), { code: "usage" });
      return async (runtime) => {
        const retried = await runtime.outboxRetry(id);
        // Every result in the batch is said, and the exit is 1 when one of them lacks a confirmed delivery, as in
        // aamio-python and aamio-php: a script reads the code before it reads the rows.
        return { retried, [EXIT_CODE]: retried.some((row) => row.status !== "delivered") ? 1 : 0 };
      };
    }
    case "outbox forget":
      if (!first) throw Object.assign(new Error("outbox forget takes the id of one message, as outbox pending shows it."), { code: "usage" });
      return (runtime) => runtime.outboxForget(first);
    case "trace": {
      const limit = whole(options.limit, "--limit", 1, 50) ?? 20;
      return (runtime) => runtime.trace(first ?? null, limit);
    }
    case "board post": {
      const post = { kind: kind(first), title: second, text: third, tags: tagList(options.tags), ttl: whole(options.ttl, "--ttl", 60, 3600), lang: options.lang ?? null, deadline: options.deadline ?? null, scope: scopeName(options.scope) };
      return (runtime) => runtime.boardPost(post);
    }
    case "board find": {
      // No upper bound on --after: the board numbers its posts by the clock, so its cursors are around 1.8e11 and grow.
      const filter = { kind: kind(options.kind) ?? null, tags: tagList(options.tags), lang: options.lang ?? null, after: whole(options.after, "--after", 0) ?? 0, wait: whole(options.wait, "--wait", 0, 25) ?? 0, min_work_bits: whole(options["min-work-bits"], "--min-work-bits", 0, 16) ?? 0, scope: scopeName(options.scope) };
      return (runtime) => runtime.boardFind(filter);
    }
    case "board tags":
      return (runtime) => runtime.boardTags();
    case "board answer": {
      const data = jsonData(options.data);
      const scope = scopeName(options.scope);
      return (runtime) => runtime.boardAnswer(first, { text: second, data, scope });
    }
    case "board withdraw":
      return (runtime) => runtime.boardWithdraw(first);
    case "board replies": {
      const wait = whole(options.wait, "--wait", 0, 25) ?? 0;
      const post = options.post ?? null;
      if (post !== null && !post) throw wrong("--post names one post by its id, as board post answered it.");
      return async (runtime) => {
        // Always, and the board inboxes only: the inbox's cursor stands.
        await runtime.boardPoll(wait);
        const replies = await runtime.boardReplies(post);
        // How many messages this left out, every time and not only when it
        // found nothing: an answer that names no post is still somebody
        // answering.
        const leftOut = runtime.boardRepliesLeftOut;
        // The address comes with the answers. An empty list means one of two
        // very different things, and only this tells them apart.
        const answer = { replies, left_out: leftOut, reply_address: runtime.boardReplyAddress() };
        if (leftOut) answer.note = `${leftOut} message(s) on your inboxes are not listed here, because they name no post of yours and did not arrive on a board inbox. aamio read shows every message.`;
        // What else is on the board inbox, so an empty list for one post is never read as an empty inbox.
        if (post !== null) answer.others_on_the_board_inbox = (await runtime.boardReplies()).length - replies.length;
        // Last, so it carries what both calls above had to say.
        answer.attention = await runtime.attentionTaken();
        return answer;
      };
    }
    case "board channel": {
      const ttl = whole(options.ttl, "--ttl", 30, 3600) ?? 900;
      const replyTo = options["reply-to"] ?? null;
      const note = options.note ?? null;
      if (replyTo !== null && !/^[a-z2-7]{20}$/.test(replyTo)) throw wrong("--reply-to is a write address: 20 characters of a-z and 2-7, as a verified answer gives it in reply_to.");
      if (note !== null && replyTo === null) throw wrong("--note travels with the address to the inbox --reply-to names, so without --reply-to there is nothing to carry it.");
      if (!first) throw wrong("board channel takes a key, or a partner's name.");
      return (runtime) => runtime.channelOpenWith(first, { ttl, replyTo, note });
    }
    case "channel open": {
      usage(() => checkLabel(first));
      const ttl = usage(() => checkChannelTtl(whole(options.ttl, "--ttl", 30, 3600) ?? CHANNEL_TTL));
      const allow = options.allow === undefined ? null : tagList(options.allow);
      let gate = null;
      if (options.gate !== undefined) {
        // A shell eats quotes, so a gate that will not parse is named by the
        // argument that was typed rather than by a decoder nobody sees.
        try {
          gate = JSON.parse(options.gate);
        } catch {
          throw wrong("--gate is not JSON. Quote it as one argument, as in --gate '{\"require\": {\"pow\": {\"bits\": 20}}}'.");
        }
        holdable(gate, "--gate", 1000000);
        usage(() => checkGate(gate));
      }
      return (runtime) => runtime.channelOpen(first, { ttl, allow, gate });
    }
    case "channel list":
      return (runtime) => ({ channels: runtime.channelList() });
    case "channel close":
      if (!first) throw wrong("channel close takes the label of one channel, as channel list shows it.");
      return (runtime) => runtime.channelClose(first);
    case "archive": {
      const policy = first ?? "status";
      const size = options["max-mb"];
      if (size !== undefined && (!/^[0-9]{1,9}(?:\.[0-9]{1,6})?$/.test(size) || !(Number(size) > 0))) throw wrong("--max-mb is a size in megabytes above zero.");
      if (policy === "status" || policy === "prune") {
        if (size !== undefined) throw wrong("--max-mb goes with a choice: archive keep, archive off or archive days:N.");
        if (options.all === true && policy !== "prune") throw wrong("--all goes with archive prune, and removes the whole archive.");
        return policy === "prune" ? (runtime) => runtime.archivePrune({ everything: options.all === true }) : (runtime) => runtime.archiveStatus();
      }
      if (options.all === true) throw wrong("--all goes with archive prune, and removes the whole archive.");
      const chosen = usage(() => parsePolicy(policy, size === undefined ? null : Number(size)));
      return (runtime) => runtime.archiveSet(chosen);
    }
    case "scope new":
      usage(() => checkScopeName(first));
      return (runtime) => runtime.scopeNew(first);
    case "scope add": {
      // A key typed here stays in the shell history, so a share from runtime to runtime is better.
      const given = { key: options.key ?? null, address: options.address ?? null };
      usage(() => checkScopeAdd(first, given.key, given.address));
      return (runtime) => runtime.scopeAdd(first, given);
    }
    case "scope list":
      return (runtime) => ({ scopes: runtime.scopeList() });
    case "scope key":
      usage(() => checkScopeName(first));
      return (runtime) => runtime.scopeKey(first);
    case "scope share":
      usage(() => checkScopeName(first));
      if (options.access === undefined) throw Object.assign(new Error("scope share takes --access read, which gives the key to read and post, or --access write, which gives the address to post only."), { code: "usage" });
      usage(() => checkAccess(options.access));
      return (runtime) => runtime.scopeShare(first, second, options.access);
    case "scope remove":
      usage(() => checkScopeName(first));
      return (runtime) => runtime.scopeRemove(first);
    case "scope card": {
      usage(() => checkScopeName(first));
      const asked = { name: options.name ?? null, validFor: integer(options["valid-for"], "--valid-for") ?? null, via: options.via ?? null, once: options.once === true };
      return (runtime) => runtime.scopeCard(first, asked);
    }
    case "transport list":
      return (runtime) => transportListing(runtime);
    case "transport profile add": {
      const chosen = { readable: options.readable === true, lifetime: whole(options.lifetime, "--lifetime", 11, 86400) ?? null,
        window: whole(options.window, "--window", 10, 600) ?? null, maxContent: whole(options["max-content"], "--max-content", 0, 65431) ?? null };
      return (runtime) => profileAdd(runtime, first, chosen);
    }
    case "transport profile remove":
      return (runtime) => profileRemove(runtime, first);
    case "transport here":
      return (runtime) => transportHere(runtime, first);
    case "transport bind":
      return (runtime) => transportBind(runtime, first, second, options.profile ?? null, options.address ?? null);
    case "transport unbind":
      return (runtime) => transportUnbind(runtime, first, second ?? null);
    default:
      throw new Error("unknown command " + command);
  }
}

const ADDON_HELP = `Usage: aamio [--home DIR] addon <command>

  list                 The add-ons installed in this home's folder for add-ons, and which of them run here
  enable NAME          Let an installed add-on run here, by its short name or its package
  disable NAME         Take an add-on out again
  NAME COMMAND ...     A command of an add-on that runs here: aamio addon NAME --help lists them

An add-on is installed with npm in addon-packages/npm under the home. Listing
runs nothing of it. enable starts its process once, to see that it answers as
its manifest says, and records the choice in addons.json in the home.
`;

/**
 * aamio addon ...: the exit code. list, enable and disable read the home's
 * folders and files and open no runtime: a list of a home that is not there
 * leaves it not there. An add-on's own command runs in a process of the
 * add-on's, with the home open for it unless its manifest says it needs none.
 */
async function addon(home, words, archive, host) {
  const [first, ...rest] = words;
  const say = (value) => process.stdout.write(JSON.stringify(value) + "\n");
  const refuse = (message, code) => {
    process.stderr.write(`aamio: ${message}\n`);
    return code;
  };
  if (first === undefined || ["--help", "-h", "help"].includes(first)) {
    (first === undefined ? process.stderr : process.stdout).write(ADDON_HELP);
    return first === undefined ? 2 : 0;
  }
  const core = { coreTools: RUNTIME_TOOL_NAMES };
  try {
    if (first === "list") {
      if (rest.length) return refuse("addon list takes no arguments.", 2);
      const answer = await describe(home, core);
      say(answer);
      // What is broken is in the list, with the command that takes it out.
      return answer.error ? 1 : 0;
    }
    if (first === "enable" || first === "disable") {
      if (rest.length !== 1 || rest[0].startsWith("-")) return refuse(`addon ${first} takes one add-on, by its short name or its package.`, 2);
      // An identity is made only in a folder that is not there yet, so a home
      // that got its add-on first can never get one as it is. Said here, where
      // the user can still put it right, and not by the first command that
      // needs the key, which could only say that the key is missing.
      if (first === "enable" && existsSync(home) && !existsSync(join(home, "key"))) {
        return refuse(`${home} has no identity yet, and aamio makes one only in a folder that is not there. Nothing was enabled. Move ${home} aside, run aamio --home "${home}" init, ` +
          "move addon-packages from the folder you moved into the new home, and enable the add-on again.", 2);
      }
      try {
        say(first === "enable" ? await enable(home, rest[0], { ...core, probe }) : await disable(home, rest[0], core));
      } catch (failure) {
        if (!(failure instanceof AddonError)) throw failure;
        return refuse(failure.message, 2);
      }
      return 0;
    }
    const manifest = (await loaded(home, core)).find((held) => held.NAME === first);
    if (manifest && manifest.CONTRACT === 3) {
      if (rest.length) return refuse(`${first} is a transport, and has no commands of its own: aamio transport list shows it, and aamio transport bind PARTNER ${first} uses it.`, 2);
      say({ name: manifest.NAME, version: manifest.version, contract: 3, medium: manifest.medium, permissions: [...manifest.permissions],
        note: `${manifest.NAME} is a transport. aamio transport list shows it with the partners bound to it; aamio transport bind PARTNER ${manifest.NAME} sends to a partner over it.` });
      return 0;
    }
    if (!manifest) {
      const there = (await describe(home, core)).addons.some((row) => row.name === first || row.distribution === first);
      return refuse(there ? `the add-on ${first} is installed and not enabled. aamio addon enable ${first} lets it run here.`
        : `no add-on called ${first} runs here. aamio addon list says which are installed in this home.`, 2);
    }
    const parsed = parseCommand(manifest, rest);
    if (parsed.help) {
      (parsed.asked ? process.stdout : process.stderr).write(usageOf(manifest));
      return parsed.asked ? 0 : 2;
    }
    const options = { stderr: (text) => process.stderr.write(text), home };
    let done;
    if (!parsed.needsRuntime) {
      done = await runCommand(manifest, parsed, null, options);
    } else {
      await initIdentity(home);
      const runtime = await NodeRuntime.open({ home, host, archive });
      try {
        done = await runCommand(manifest, parsed, runtime, options);
      } finally {
        await runtime.close();
      }
    }
    // The bytes as they are, for a command that answers with a file.
    if (done.raw !== undefined) process.stdout.write(done.raw);
    else if (done.out !== undefined) say(done.out);
    return done.code;
  } catch (failure) {
    if (failure instanceof AddonError) return refuse(failure.message, 1);
    throw failure;
  }
}

// What a command could not do is its answer: JSON on standard output with
// error and error_code, and exit status 1, as aamio-python and aamio-php
// answer it. It was a line on standard error, which a script that reads
// answers never saw (a check of 13 November 2026). A stop of a send has its
// own answer, below. A home that cannot be opened, before any command runs, is
// still said on standard error, as the other two say it.
const KNOWN = ["home_not_initialized", "key_unreadable", "home_init_failed", "home_in_use", "lock_unavailable", "state_unreadable", "invalid_name",
  "invalid_key", "invalid_re", "unknown_partner", "ambiguous_partner", "unknown_address", "partner_offline", "too_large", "inbox_unavailable", "runtime_closed",
  "board_failed", "board_unreachable", "board_inbox_unavailable", "unknown_post", "not_saved", "unknown_channel", "receipt_failed", "no_trace",
  "invalid_scope", "invalid_access", "scope_exists", "unknown_scope", "scope_write_only", "scope_needs_sealed",
  "scope_not_made_here", "invalid_valid_for", "invalid_via", "medium_not_here", "card_too_long",
  "invalid_label", "invalid_gate", "invalid_ttl", "invalid_note", "invalid_address", "invalid_archive", "channel_exists", "channel_unavailable", "binding_conflict",
  "transport_config_unreadable", "transport_profile_unknown", "transport_profile_invalid", "transport_profile_incomplete", "transport_profile_in_use", "transport_already_bound",
  "transport_address_invalid", "transport_unbound", "transport_unknown", "transport_down", "carry_not_sent", "carry_too_large", "carry_storage_full", "carry_storage_failed",
  "carry_rate_limited", "invalid_arguments", "readable_with_key", "secret_in_readable", "poke_not_found", "invalid_poke", "invalid_answer", "contact_conflict", "contact_not_available",
  "invalid_card", "card_unverified", "card_invalid_proof", "card_expired", "contacts_full",
  "invalid_pair", "contact_not_found", "pair_not_open", "pair_not_possible", "pair_not_begun", "pair_no_code", "pair_code_differs", "pair_name_needed", "pair_name_taken", "invalid_once",
  "partners_full",
  "scope_is_a_door", "pair_already_confirmed", "reserved_data", "pair_step_open"];

// What a command gives back when it has said everything itself, a line at a time, as poke watch does.
const SAID = Symbol("said");
// A command's exit code beside its answer, when it is not 0: a symbol, so JSON.stringify leaves it out of what is printed.
const EXIT_CODE = Symbol("exit code");

/**
 * Listen for pokes in the foreground until interrupted: the live ones first, then each new one as it comes. One JSON
 * line for each, so a script can read them as they come. It opens no inbox and publishes no presence, and it binds no
 * reply address, as serve's listener does not either.
 */
async function pokeWatch(runtime, monitor) {
  const told = (view) => process.stdout.write(JSON.stringify(view) + "\n");
  for (const view of await runtime.pokes.live()) told(view);
  const stop = new Stop();
  const interrupted = () => stop.set();
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  try {
    const listening = runtime.pokes.run(stop, told);
    if (monitor) startMonitor(runtime);
    await listening;
  } finally {
    process.removeListener("SIGINT", interrupted);
    process.removeListener("SIGTERM", interrupted);
  }
  return SAID;
}

// trace of a counterpart nothing is recorded about is said on standard error,
// with nothing on standard output, as aamio-python and aamio-php say it.
function answered(error) {
  // Every error the runtime gives with its code is said, as aamio-python and aamio-php say theirs: a card with no place on
  // the local network, an add-on that did not answer, or a reason aamio-discovery gave was said as a failure of the runtime
  // with nothing of why (the cross check of 13 December 2026, under load).
  return typeof error?.code === "string" && (KNOWN.includes(error.code) || error.coded === true) && error.code !== "no_trace" && !SEND_STOPS.includes(error.code)
    && !(error instanceof GateStop);
}

function failure(error) {
  return { error: error.message, error_code: error.code, ...(error.fix ? { fix: error.fix } : {}) };
}

/** aamio ask: the answer as JSON, and an exit code that says which of the four ways it ended, as in the other two. */
async function askCommand(options) {
  const given = whole(options.options.wait, "--wait", 1, ASK_INBOX_TTL);
  const wait = given === undefined ? 120 : given;
  const notes = [];
  const log = options.options.verbose ? (line) => process.stderr.write(`aamio: ${line}\n`) : () => {};
  let reply;
  try {
    reply = await askPartner(options.positional[0], options.positional[1], { host: options.host, wait, log, notes });
  } catch (error) {
    for (const note of notes) process.stderr.write(`aamio: ${note}\n`);
    process.stdout.write(JSON.stringify({ error: error?.message ?? String(error), error_code: error instanceof AskFailed ? "ask_failed" : (error?.code ?? "ask_failed") }) + "\n");
    return 1;
  }
  for (const note of notes) process.stderr.write(`aamio: ${note}\n`);
  if (reply === null) {
    process.stdout.write(JSON.stringify({ error: `no answer within ${wait} s, so the outcome is unknown`, error_code: "no_answer",
      fix: "The partner may be offline or busy. Asking again is a new question as a new key, and can run the model again." }) + "\n");
    return 4;
  }
  process.stdout.write(JSON.stringify(reply) + "\n");
  return reply.kind === "answer" ? 0 : 3;
}

/** A contact command's answer, or its refusal as error and error_code with exit 1, as every other refusal here is said. */
async function contactAnswer(act) {
  try {
    process.stdout.write(JSON.stringify(await act()) + "\n");
    return 0;
  } catch (error) {
    if (!(error instanceof ContactRefusal)) throw error;
    process.stdout.write(JSON.stringify({ error: error.message, error_code: error.code }) + "\n");
    return 1;
  }
}

/**
 * aamio contact show: this home's contact link, from its key file and nothing else. No folder, key, lock or file is
 * made and no runtime is opened, so it answers beside the process that holds the home, and nothing goes to the
 * network. The service comes first, before the home is looked at: the link is for the public service whatever the
 * home holds. It is the service and the board as the runtime takes them, with an empty one as none.
 */
function contactShow(home, host) {
  return contactAnswer(async () => {
    checkPublicService(host || process.env.AAMIO_HOST || DEFAULT_BASE, process.env.AAMIO_BOARD || DEFAULT_BOARD);
    return contactCard(await homeKey(home));
  });
}

/** The public key of a home, from its key file as the runtime reads it. No home, or one with no key yet, has no identity. */
async function homeKey(home) {
  const none = () => new ContactRefusal("identity_required", `There is no key in ${home}, so this home has no contact link yet. aamio init with the same home makes the key, `
    + "and the link lasts as long as the key does.");
  try {
    await lstat(join(home, "key"));
  } catch (error) {
    // No home, a folder with no key in it, or a file where the home would be. Anything else is the reader's to say.
    if (error.code === "ENOENT" || error.code === "ENOTDIR") throw none();
  }
  try {
    return (await readKeys(home)).public;
  } catch (error) {
    if (error.code === "home_not_initialized") throw none();
    throw new ContactRefusal("key_unreadable", `The key file in ${home} could not be read as one seed of 64 lowercase hexadecimal characters, so there is no contact link to show.`);
  }
}

/**
 * aamio contact inspect: one contact link or public key from standard input, checked here. It opens no home, makes no
 * file and asks nothing of the network. A terminal is refused before anything is read: there the command would wait
 * for an end of input that nobody knows to type.
 */
function contactInspect() {
  if (isatty(0)) {
    process.stderr.write("contact inspect reads the contact from standard input, through a pipe or a file, as in printf '%s' LINK | aamio contact inspect.\n");
    return 2;
  }
  return contactAnswer(async () => inspectContact(await standardInput(CONTACT_LIMIT + 1)));
}

/** Standard input to its end, or its first most bytes as soon as that many have come: what is longer is never waited for or held. */
async function standardInput(most) {
  const parts = [];
  let length = 0;
  for await (const part of process.stdin) {
    parts.push(part);
    length += part.length;
    if (length >= most) break;
  }
  return Buffer.concat(parts).subarray(0, most);
}

/** aamio guide verify: for a person in a few lines, or with --json for an agent. No home is opened or made. */
async function guideVerify({ home, host, options }) {
  if (host !== undefined) {
    process.stderr.write(`guide verify reads ${GUIDE_URL} and no other host, so it takes no --host.\n`);
    return 2;
  }
  const answer = await verifyGuide(home, options.all === true);
  process.stdout.write((options.json ? JSON.stringify(answer) : told(answer, process.stdout.isTTY === true)) + "\n");
  return EXITS[answer.status];
}

async function main() {
  let options;
  try {
    options = parse(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(error.message + "\n");
    return 2;
  }
  const { command, home, host, archive } = options;
  if (command === "help") process.stdout.write(options.topic ? helpOf(options.topic) : help);
  // As aamio-python and aamio-php say it.
  else if (command === "version") process.stdout.write(`aamio ${version}\n`);
  else if (command === "addon") return addon(home, options.words, archive, host);
  // Before any home: the question is asked as a key made for it, so no home is opened, locked or changed.
  else if (command === "ask") return askCommand(options);
  // And these: show reads the home's key file and nothing else, and inspect reads standard input alone.
  else if (command === "contact show") return contactShow(home, host);
  else if (command === "contact inspect") return contactInspect();
  // Asked before there is a home, and by an agent that has none: whether the guide it is about to read is the signed one.
  else if (command === "guide verify") return guideVerify(options);
  else if (command === "status") process.stdout.write(encodeStatus(await readStatus(home)) + "\n");
  else if (command === "serve") {
    // The add-ons enabled in this home, read before the home is taken: one
    // that cannot be used stops the start and says so, a quiet absence would
    // be a tool the user enabled and the model never sees.
    let addons;
    try {
      addons = await loaded(home, { coreTools: RUNTIME_TOOL_NAMES });
      // Enabled here and not installed any more: the server starts without
      // it, and says so on standard error, where the app that started it
      // keeps its log. Standard output is the protocol's alone.
      for (const gone of await enabledButMissing(home)) {
        process.stderr.write(`aamio: the add-on ${gone} is enabled in this home and not installed there any more, so its tools are not offered. Install it again with ${installWords(home, gone)}, or take it out with aamio addon disable ${gone}.\n`);
      }
    } catch (failure) {
      if (!(failure instanceof AddonError)) throw failure;
      process.stderr.write(`aamio: ${failure.message}\n`);
      return 1;
    }
    await initIdentity(home);
    // One live runtime per home, Node, Python or PHP: serve holds the home,
    // owner.lock and all, for as long as it runs, as the other servers do.
    const runtime = await NodeRuntime.open({ home, host, archive });
    runtime.log = (line) => process.stderr.write(`[aamio ${new Date().toTimeString().slice(0, 8)}] ${line}\n`);
    // The owner runs the transports bound to partners for as long as it serves (B2).
    await runtime.startTransports();
    // The pokes for this key are listened for from serve's start, unless aamio poke listen off turned that off: a
    // stream of the board for the places this home reads, which opens no inbox and publishes no presence.
    await runtime.startPokes();
    if (options.options.monitor) startMonitor(runtime);
    // Presence lives two minutes. Once a read or a send has opened the inbox,
    // it is published again every minute and the inbox renewed before it runs
    // out, so partners keep finding this server. Nothing goes out before that.
    // Whether the inbox is still there is asked before it is published again.
    const keepalive = setInterval(() => {
      runtime.serial(async () => {
        if (!runtime.closed) await runtime.keepReachable();
      }).catch(() => {});
    }, 30_000);
    keepalive.unref();
    try {
      await serveMcp({ home, version, runtime, addons });
    } finally {
      clearInterval(keepalive);
      await runtime.serial(() => runtime.close());
    }
  } else if (command === "init" || command === "whoami") {
    // The fields aamio-python and aamio-php answer with: the key, the inbox,
    // the service and the tags presence publishes. They answered with three
    // more than this did (a check of 13 November 2026). init opens no inbox
    // here, so it needs no service: the first read opens one.
    const tags = command === "init" && options.options.tags !== undefined ? tagsFrom(options.options.tags) : undefined;
    const chosen = command === "init" && options.options.archive !== undefined ? usage(() => parsePolicy(options.options.archive)) : null;
    if (command === "init") await initIdentity(home);
    else await readIdentity(home);
    const runtime = await NodeRuntime.open({ home, host, archive, tags });
    try {
      if (chosen) await runtime.archiveSet(chosen);
      if (command === "init") await runtime.saveState();
      const answer = runtime.whoami();
      // Said once, where a person sets the runtime up: the service forgets,
      // and this folder does not unless it is told to.
      if (command === "init") answer.local_storage = { ...(await archiveStatus(home, runtime.archivePolicy)), home, who_can_read: homeCheck(home) };
      process.stdout.write(JSON.stringify(answer) + "\n");
    } catch (error) {
      if (!answered(error)) throw error;
      process.stdout.write(JSON.stringify(failure(error)) + "\n");
      return 1;
    } finally {
      await runtime.close();
    }
  } else {
    // An argument that is wrong for the command rather than for the command
    // line, as a key that is no key, is the command's answer too, as in the
    // other two, and no home is made for it.
    let act;
    try {
      act = plan(command, options.positional, options.options);
    } catch (error) {
      if (!answered(error)) throw error;
      process.stdout.write(JSON.stringify(failure(error)) + "\n");
      return 1;
    }
    await initIdentity(home);
    const runtime = await NodeRuntime.open({ home, host, archive });
    // What the transports say goes to standard error, where the other two runtimes put it.
    runtime.log = (line) => process.stderr.write(`${line}\n`);
    let result;
    try {
      if (command === "poke hear" && options.options.monitor) startMonitor(runtime, true);
      result = await act(runtime);
    } catch (error) {
      if (!answered(error)) throw error;
      process.stdout.write(JSON.stringify(failure(error)) + "\n");
      return 1;
    } finally {
      await runtime.close();
    }
    if (result !== SAID) process.stdout.write(JSON.stringify(result) + "\n");
    if (result && typeof result === "object" && Number.isInteger(result[EXIT_CODE])) return result[EXIT_CODE];
  }
  return 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  if (error?.code === "usage") {
    process.stderr.write(error.message + "\n");
    process.exitCode = 2;
  } else if (SEND_STOPS.includes(error?.code) || error instanceof GateStop) {
    // A script that sends needs the message_id and the outcome on standard
    // output, where it reads answers, to know what not to send again.
    const said = error instanceof GateStop
      ? { error: error.reason ?? error.message, error_code: "gate", fix: error.fix ?? null, ...stopFields(error) }
      : { error: error.message, error_code: error.code, ...stopFields(error), ...(error.fix ? { fix: error.fix } : {}) };
    // A retry of several that stopped at one: what was sent again before it is said with the stop.
    if (Array.isArray(error.retried) && error.retried.length) said.retried = error.retried;
    process.stdout.write(JSON.stringify(said) + "\n");
    process.exitCode = 1;
  } else {
    process.stderr.write((KNOWN.includes(error?.code) ? error.message + (error.fix ? ` ${error.fix}` : "") : "The local Node runtime could not complete this command.") + "\n");
    process.exitCode = 1;
  }
}
