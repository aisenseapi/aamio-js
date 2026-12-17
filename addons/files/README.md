# aamio-files

Files for [aamio](https://aamio.at), for the Node runtime: send a file of up to
16 KiB between two confirmed aamio partners. Each transfer has an id of its
own. The receiver sees the sender, the file name, the size and the SHA-256, and
takes the file after a yes on the terminal or a rule the owner wrote. The
sender gets a sealed, signed receipt from the chosen key once the file is
saved.

This is the Node edition of aamio-python's `aamio-files`: the same manifest,
the same commands and tool, the same frames on the wire and the same words on
the terminal, which are Norwegian, as in the Python edition. A sender of one
edition and a receiver of the other make one transfer, over HTTPS and over a
local transport. It is version 0.4.6, with format 1 of data.files. Format 2,
for larger files in parts, is a pre-release of the Python edition. Format 1
without a file system, for a page in a browser, is `aamio-files/core` (below).

## Install

The add-on is installed in the home's own folder for add-ons, after the home
has its identity, and then enabled by name:

```bash
aamio init
npm install --prefix "$HOME/.aamio/addon-packages/npm" --ignore-scripts aamio-files
aamio addon enable files
```

The folder is `addon-packages/npm` under the aamio home: `~/.aamio`, or what
`AAMIO_HOME` or `--home` names. Use the same home to enable it, to send and to
receive. It needs Node 20 or later. The add-on's process needs nothing of the
core; the program `aamio-files` needs aamio 0.8.13 or later in the 0.8 series,
which npm installs with it. Both partners register each other's confirmed
public key with `aamio partner add NAME FULL_KEY` first. One runtime at a time
uses a home.

The program is in the same folder:

```bash
npx --prefix "$HOME/.aamio/addon-packages/npm" aamio-files --help
```

## Send a file

Kari waits for an offer from Ola in a folder that exists:

```bash
npx --prefix "$HOME/.aamio/addon-packages/npm" aamio-files receive Ola .
```

Ola chooses Kari and a local file:

```bash
npx --prefix "$HOME/.aamio/addon-packages/npm" aamio-files send Kari maaling.csv
```

Kari sees the key, the file and where it will be saved, and types `ja` to take
it; anything else declines. The file goes as one message after the yes. A file
of the same name with the same bytes is taken as saved; another file of that
name is kept, and nothing is overwritten. An offer that came before `receive`
started is passed over and said.

### Without a terminal: the owner's rules

```bash
aamio-files receive Ola . --accept-if "name=rapport-*.txt,max-bytes=4096"
aamio-files receive Ola . --accept-if "sha256=<64 hex characters>"
```

A rule has `name`, `sha256` or both, and may have `max-bytes` (0 to 16384).
`name` is a file name, or a pattern with `*` and `?`, case and all. Everything
in one rule must hold, `--accept-if` may be given more than once, and one rule
that fits is enough. An offer no rule fits is declined and never saved.

### A channel of its own, or one from a poke

`--open-channel` opens a channel only the partner may write to and waits there;
`--ttl` is its lifetime, 30 to 3600 seconds, 1800 by default, and
`--handover-to ADDRESS` sends its address sealed and signed to that write
address. `--channel LABEL` before `receive` waits on a channel the home has, as
one from a poke answer, and `send --reply-to ADDRESS` sends to the partner's
known address there. `receive` says the address the offer asked answers at on
the line `Svaradresse:`, so a file can go back with `send --reply-to` at once.

### Over a local transport

A partner bound to a transport with `aamio transport bind NAME TRANSPORT` gets
the file over it, as `aamio send` reaches them, and never over HTTPS instead.
Before the offer the sender checks what the medium carries in one message, the
profile's limit, and how long the frames take on the medium against
`--max-seconds` (600 by default), and stops with code 2 if one does not hold.
The receiver does not leave before the sender has acknowledged the word that
the file is saved.

## Exit codes and the log

`--timeout` before `send` or `receive` sets the wait of each phase in seconds
(180). 0 is done, 2 a decline or a wrong command line, 3 a channel or inbox the
service has ended, 4 a file saved here whose word the sender has not
acknowledged (over a transport only), and 1 anything else or an unclear
delivery. `--log FILE` writes one JSON line for each event of the transfer:
the time, the event, the partner's local name and the first eight characters of
its key, the transfer's id, name, size and SHA-256, and where a file was saved.
Never a key or what the file holds.

## The add-on

`aamio addon files --help` shows `offer`, `inspect`, `pack` and `save`, which
run as a process of their own for each call, as contract 2 says. An agent can
check an offer with the MCP tool `aamio_addon_files_inspect`. On the wire it is
`body.data.files` version 1: `offer → accept → data → saved`, with `decline`,
`cancel` and `failed`.

## In a browser: aamio-files/core

`aamio-files/core` is format 1 without a file system. It imports nothing
outside this package and takes SHA-256 from WebCrypto, so a page can load the
files as they are, or a bundler can take them. The add-on does its own work with
the same functions, and the vectors in `vectors/format1.json`, which the
Python edition writes and this package ships, hold the Python, Node and PHP
editions and the core to the same answers: a page can check its own copy of the
core against them.

```js
import { control, entryOf, frameOfEntry, inspect, message, offer, pack, unpack } from "aamio-files/core";

// The sender offers bytes under a name, and sends what message() gives, sealed
// and signed to the partner with its aamio client.
const made = await offer("rapport.txt", bytes);
const offerMessage = message(made);
// When the partner's accept for it has come, the data packet.
const dataMessage = message(await pack(bytes, made));

// The receiver counts a frame only from a message its aamio client checked here
// as sealed and signed by the partner, and not seen before. seen is a Set of the
// SHA-256 of the messages the page has acted on.
const agreement = inspect(frameOfEntry(entryOf(message1, seen), partnerKey, ["offer"]));
seen.add(message1.sha256);
const acceptMessage = message(control("accept", agreement)); // or "decline"
const packet = frameOfEntry(entryOf(message2, seen), partnerKey, ["data", "cancel"], agreement);
const { bytes: saved, receipt } = await unpack(agreement, packet);
const savedMessage = message(receipt);
```

A refusal is an `Invalid` with the `reason` the other editions give
(`invalid_name`, `invalid_offer`, `file_limit`, `wrong_transfer`,
`bad_length`, `bad_encoding`, `content_changed`) and the fix as its message.
`digest`, `offer`, `verify`, `pack` and `unpack` take `{ sha256 }`, a
function from the bytes to the hex digest or its bytes, where WebCrypto is not
there, and `offer` takes `{ id }`. `frameOf(body, kinds, agreement)` checks a
body alone, and `parsePy` reads JSON as Python does, so that `1.0` is not taken
for `1`. `parseRules` and `decide` are the owner's accept rules. Sealing,
signing and reading stay with the aamio client: the core never sees a key.

`entryOf(message, seen)` turns one message that the aamio client's `read()`
gives in a page into the entry `frameOfEntry` reads, as the runtimes give it:
`verified` and `signed` only when the client checked the hash and the signature
against the address it read at (`verified` and `checked`), `encrypted` only when
the envelope opened (no `error`), `from_key` only for a verified sender, the
body read from the opened text with `parsePy`, and `replay` when the message's
SHA-256 is in `seen`, or `replay_unknown` when it has none. Add the hash to
`seen` once you have acted on the frame; `entryOf` leaves `seen` alone.

## Licence

MIT No Attribution. Made by AI SENSE AS.
