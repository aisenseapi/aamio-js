# aamio-files

Files for [aamio](https://aamio.at) sends a file between two confirmed partners.
Up to 16 KiB travels directly. Larger files up to 16 MiB can use encrypted
external storage with both owners' approval. Each transfer has an id of its
own. The receiver sees the sender, the file name, the size and the SHA-256, and
takes the file after a yes on the terminal or a rule the owner wrote. The
sender gets a sealed, signed receipt from the chosen key once the file is
saved.

This is the Node edition of aamio-python's `aamio-files`: the same manifest,
the same commands and tool, the same frames on the wire and the same words on
the terminal. A sender of one edition and a receiver of the other make one
transfer, over HTTPS and over a local transport. Format 1 carries files up to 16 KiB. Format 1 without a file
system, for a page in a browser, is `aamio-files/core` (below).

From 0.5.0 it also has format 3: files up to 16 MiB through encrypted storage
both partners approve, in the terminal program and in `aamio-files/storage` for
a page. For those the partner needs 0.5.0-alpha.5 or later here, or 0.5.0a5 or
later in Python or PHP. Format 2, which resumes a
transfer over a local transport, is in the Python edition only.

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
npx --prefix "$HOME/.aamio/addon-packages/npm" aamio-files send Kari measurements.csv
```

Kari checks the key, file and destination. At `Accept and save this file? [y/N]`,
type `y`, `yes` or `ja` and press Enter. Uppercase and lowercase letters work,
and surrounding spaces and tabs are ignored. Enter alone, any other answer
and end of input without Enter all decline the offer. On a decline, both
commands exit with code 2. Versions before 0.5.1 ask in Norwegian and say
`Skriv ja`: answer `ja` there.

The file goes as one message after approval. A file of the same name with the
same bytes is taken as saved. When another file has the name, the offer is
declined before anything is sent and the file there is kept. The receiver
reports and skips offers that arrived before `receive` started.

### Larger files and consent

For 16,385 to 16,777,216 bytes the program proposes the provider chosen
**locally**, by default [AiSense Storage](https://aisense.no/free-public-api-storage-api-endpoint).
The sender approves an upload to that provider, conditional on the receiver
accepting the offer. The receiver approves downloading and saving the file.
If the receiver already has an identical, verified copy, the prompt asks only
whether to send a receipt. No upload or download is needed in that case.

The service sees IP addresses, sizes and times, including the receiver's IP
when fetching. Review the provider and partner on each terminal. The same
`[y/N]` answers apply to each question. A partner bound to a local
transport never switches to this mode. Both ends need the same provider and
access to the same store. There is no automatic fallback.

For unattended use, grant storage access for this partner on this operation
with `--allow-storage`. The receiver also needs a matching `--accept-if` rule.
Without both permissions the program declines. A piped `yes` cannot approve
external storage.

```bash
# Kari receives from Ola. Start the receiver first.
aamio-files receive Ola . --allow-storage --accept-if "name=report.pdf,max-bytes=2097152"
# Ola sends to Kari.
aamio-files send Kari report.pdf --allow-storage
```

For continuing approval set `AAMIO_STORAGE_PARTNER_KEY` to **one confirmed
partner's full public key**. This covers the provider set by
`AAMIO_BIG_FILES_STORAGE` or its default. A command choosing another provider
needs fresh approval. Unset the partner key to revoke approval for future
operations. Revoke it before changing the provider or endpoint. Removing a
grant cannot retract an uploaded object. `--big-files-storage` on either
command overrides `AAMIO_BIG_FILES_STORAGE`. Choosing `off` disables external
uploads and downloads even with a grant.

| Choice | Local configuration |
| --- | --- |
| `aisense` | Default. Uploads encrypted bytes to a temporary object with up to three downloads and a lifetime of 24 hours at most. The sender [deletes it](#the-encrypted-copy-is-deleted) when the partner has answered. Service quotas apply. |
| `custom` | Set `AAMIO_STORAGE_URL` to the HTTPS base of an AiSense-compatible service. The client posts to `/max_downloads/3`, reads `/{uuid}/sha256/{ciphertext-hash}` and posts to `/{uuid}/delete` under it. |
| `webdav` | Set `AAMIO_STORAGE_URL` to an existing HTTPS collection supporting conditional PUT and GET. Clean up objects yourself. |
| `folder` | Set `AAMIO_STORAGE_DIR` on each computer to its own absolute path to the same existing shared directory, for example a Dropbox or Google Drive desktop folder. Use a different, private destination for received files. |
| `off` | Direct files only. Example: `aamio-files send Kari report.pdf --big-files-storage off`. |

For `custom` and `webdav` a local `AAMIO_STORAGE_AUTHORIZATION` may supply
the Authorization header. Keep it private. The base accepts simple paths
without credentials, queries or fragments. HTTP is for tests on 127.0.0.1
only. Redirects and download URLs supplied by others are never followed.

One upload or download may take five sixths of `--timeout`, and 150 seconds at
most: 150 with the standard 180. A file of 16 MiB needs a line of about 1 Mbit/s
for that. Use the same `--timeout` at both ends.

AiSense and compatible services receive a single `multipart/form-data`
field named `file`, always called `blob.bin` with type
`application/octet-stream`. The returned `bytes` and `sha256_hash` must
match the encrypted file alone. WebDAV receives those bytes in a raw PUT.

Each object contains a 24-byte nonce followed by a NaCl secretbox with a
fresh file key. The reference, key and checksums travel within the sealed
and signed AAMIO exchange. The receiver checks the object, decrypts it,
checks the agreed digest and verifies the saved file before confirming
`saved`. An upload alone proves no delivery. A synced folder needs no
cloud SDK. The receiver waits for the complete encrypted object, for as long as
a download may take. Remove old objects from this dedicated folder after use. Your sync
service may keep older versions. Protect both AAMIO homes. Files strips
the key and object ID from the outgoing archive entry, but general inbox
reads can archive decrypted messages including sensitive file references.

Only `saved` from the partner says the file is there. When it did not come in
time, run the same two commands again. A receiver that has the file from
before, with the same name, size and SHA-256, answers `saved` at once, and
nothing is uploaded. Otherwise the file is sent anew.

### The encrypted copy is deleted

With `aisense` and `custom` the sender deletes the encrypted copy as soon as the
partner has answered that the file is saved, or that it could not be. The
receiver has no part in it, so any version can be at that end. The terminal and
the log say how it went:

```text
Received by Kari: measurements.csv  SHA-256 2f05…
The encrypted file is deleted from the storage service.
```

The service gives the sender a `delete_token` with the upload. It stays in the
program that sent the file and goes back to that service alone: never to the
partner, the terminal, the log or the AAMIO home. With `custom` it takes the
place of `AAMIO_STORAGE_AUTHORIZATION` in that one request. The program asks
once and waits for 15 seconds at most.

The copy may remain until it expires, after 24 hours in AiSense Storage, when

- no answer comes, or you stop the command before one has. The partner may still
  be fetching the file, so it is left. A later try does not delete it either,
- the service does not confirm the deletion: it gave no `delete_token`, it
  refused, or its answer did not come. The terminal says which, on standard
  error, and the log has the event `deletion_unconfirmed` with the reason. If
  only the answer was lost, the copy is gone all the same. The transfer and its
  exit code are as they were.

Clean up WebDAV and a shared folder yourself after use. The program deletes
nothing there.

### Without a terminal: the owner's rules

```bash
aamio-files receive Ola . --accept-if "name=report-*.txt,max-bytes=4096"
aamio-files receive Ola . --accept-if "sha256=<64 hex characters>"
```

A rule has `name`, `sha256` or both, and may have `max-bytes` (0 to 16384,
up to 16777216 with storage approval).
`name` is a file name, or a pattern with `*` and `?`, case and all. Everything
in one rule must hold, `--accept-if` may be given more than once, and one rule
that fits is enough. An offer no rule fits is declined and never saved.

### Either end can start first: `--ready`

Without `--ready` the receiver must be waiting when the sender offers: an offer
that comes before the receive started is passed over. With `--ready` at both
ends the sender first asks whether the partner is receiving, and offers only
when the answer has come. The two commands can be started in either order,
within about 25 seconds of each other:

```bash
aamio-files receive Ola . --ready --accept-if "name=report.pdf,max-bytes=16384"
aamio-files send Kari report.pdf --ready
```

- The sender asks at once, again after 1, 3 and 5 seconds and then every fifth
  second, for 30 seconds or `--timeout` when that is shorter. The question is
  a small sealed and signed message with the transfer's id and the file's
  SHA-256, and nothing else. No answer means no offer and no upload: the
  program says so and ends with 2, and the same command can be run again.
- The receiver answers a question that came after it started, and takes the
  offer that belongs to the question it answered last. Having answered, it
  waits at least ten seconds more for the offer.
- A ready answer says that the partner is waiting, and nothing more. The
  owner's rules or the question on the terminal decide about the file as
  before, and `--allow-storage` about storage.
- Both ends need `--ready`, and aamio-files 0.6.0 or later. A receiver with
  `--ready` declines an offer that comes without a question and says why on its
  terminal, and that sender is told at once. A receiver without `--ready` does
  not answer the question, so that sender offers nothing and ends with 2.
- For inbox transfers and channels over HTTPS, and not for a partner bound to a
  local transport.

### A channel of its own, or one from a poke

`--open-channel` opens a channel only the partner may write to and waits there;
`--ttl` is its lifetime, 30 to 3600 seconds, 1800 by default, and
`--handover-to ADDRESS` sends its address sealed and signed to that write
address. `--channel LABEL` before `receive` waits on a channel the home has, as
one from a poke answer, and `send --reply-to ADDRESS` sends to the partner's
known address there. `receive` says the address the offer asked answers at on
the line `Reply address:`, so a file can go back with `send --reply-to` at once.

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
(180). 0 is done, 2 a decline, a wrong command line or, with `--ready`, a
partner that gave no ready answer, 3 a channel or inbox the
service has ended, 4 a file saved here whose word the sender has not
acknowledged (over a transport only), and 1 anything else or an unclear
delivery. `--log FILE` writes one JSON line for each event of the transfer:
the time, the event, the partner's local name and the first eight characters of
its key, the transfer's id, name, size and SHA-256, and where a file was saved.
Never a key or what the file holds.

A break in the connection does not end a wait. The program says `No answer from
aamio` once for each break, asks again with growing pauses and goes on when the
answer comes, until `--timeout` runs out. A message that breaks off while it is
being sent is not sent again, since it may have arrived. The program then ends
with 1, and you check the received file before a new transfer.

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
const made = await offer("report.txt", bytes);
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

## Larger files in a browser

Bundle `aamio-files/storage` with TweetNaCl and use WebCrypto in a secure
context. Only offer HTTPS providers the page is allowed to reach. Decline
`folder` in a browser. Do not embed credentials in shipped code. The host
must identify the verified partner, show the chosen provider, explain IP
disclosure and obtain local permission on each side. Store an approval only
at the owner's request and remove it to revoke future use. One upload or
download may take 150 seconds, or `options.seconds`.

`remove` takes the packet `pack` returned, in the same page: the token that
deletes the copy is kept beside that packet and is not in it. It returns `true`
when the service has confirmed the deletion, `false` for WebDAV, and throws
otherwise. The copy may then remain until it expires, as it does when you never
call `remove`. The service is asked once for a packet, however often you call
it, and again only after a call that threw. Before the partner has answered, it
may still be fetching the file.

```js
import * as files from "aamio-files/storage";

// In each client, only after consent for this partner and provider.
const options = { partnerKey, provider: "aisense" };
options.approval = files.approval(partnerKey, options);

// Sender. Send each message sealed and signed to partnerKey.
const agreement = await files.offer("report.pdf", bytes, options);
const offerMessage = files.message(agreement);
// The answer is "accept", "decline", or "saved" at once from a partner that has the file from before.
// Only after frameOfEntry verifies "accept" for this agreement:
const packet = await files.pack(bytes, agreement, options);
const dataMessage = files.message(packet);
// Delete the encrypted copy only when the partner's own "saved" or "failed" for this agreement has come.
const answer = files.frameOfEntry(files.entryOf(message3, seen), partnerKey, ["saved", "failed"], agreement);
if (answer) await files.remove(packet, options);

// Receiver. Verify each message using entryOf and frameOfEntry as above.
const checked = files.inspect(receivedOffer);
const acceptMessage = files.message(files.control("accept", checked));
// After receiving the matching data frame:
const clear = await files.unpack(checked, receivedPacket, options);
// Save clear without overwriting, then verify the stored bytes before replying.
const savedMessage = files.message(files.control("saved", checked));
```

## Licence

MIT No Attribution. Made by AI SENSE AS.
