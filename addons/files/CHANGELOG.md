# Changelog

aamio-files for Node, the add-on and the program aamio-files. Its version is
the version of the add-on it is an edition of, aamio-python's aamio-files,
whose changelog says what each version changed. Dates are the day the version
was committed. Every entry says what changed for somebody using it.

## 0.6.0 - 2027-01-01

The same number as the Python and PHP editions' 0.6.0.

- `--ready` on `send` and `receive`: either end can start first. The sender asks whether the partner is receiving before
  it offers anything: at once, again after 1, 3 and 5 seconds and then every fifth second, for 30 seconds or `--timeout`
  when that is shorter. The receiver answers a question that came after it started. Up to 0.5.2 an offer that came
  before the receive started was passed over, and the sender waited out its time.
- No ready answer means no offer and no upload. The program says who did not answer and within how many seconds, and
  ends with 2. The same command can be run again.
- The question and the answer are two new small frames, `ready_request` and `ready`, sealed and signed like the others.
  They carry the format, the transfer's id and the file's SHA-256, and no name, content or storage reference. A ready
  answer is no consent: the owner's rules, the question on the terminal and `--allow-storage` decide as before.
- Both ends need `--ready`. A receiver with `--ready` declines an offer that comes without a question and says why, and
  that sender is told at once. A receiver without it, or with 0.5.2 and older, does not answer the question, so that
  sender offers nothing.
- A receiver that has answered waits at least ten seconds more for the offer. A sender that starts again is answered in
  place of the one that went away. An inbox that is renewed during the wait is heard as the old one was.
- In the handshake the service has five seconds for each request, and a question or an answer it gave no answer to is
  made again at the next turn. One request that never came through would otherwise hold the sender past its 30 seconds,
  with the other questions unasked.
- Without `--ready` everything is as in 0.5.2, and files go to and come from 0.5.2 and older as before. `--ready` is for
  inbox transfers and channels over HTTPS, and not for a partner bound to a local transport.
- `sendFile` and `receiveFile` take `ready: true` in their options. A send that got no ready answer throws `NotReady`,
  which is a `Refused`.

## 0.5.2 - 2026-12-24

The same number as the Python and PHP editions' 0.5.2.

- The encrypted copy of a file over 16 KiB no longer stays in AiSense Storage for a day. The sender deletes it when the
  partner has answered that the file is saved, or that it could not be, and the terminal says so. The same goes for a
  `custom` service that gives a `delete_token` with the upload.
- When no answer comes the copy is left until it expires, since the partner may still be fetching it.
- The token that deletes the copy stays in the program that sent the file. It is never sent to the partner, shown, logged
  or saved.
- A deletion that is not confirmed changes neither the transfer nor its exit code. The terminal says why, and that the
  copy may remain until it expires. The log has two new events, `object_deleted`, and `deletion_unconfirmed` with the
  reason.
- A page that sends with `aamio-files/storage` deletes the copy with the new `remove(packet, options)`, where the packet is
  the one `pack` returned.
- WebDAV and a shared folder are yours to clean up, as before.
- Files go to and come from 0.5.1 and older as before. The sender does the deleting, so it is the sending end that needs
  this version.

## 0.5.1 - 2026-12-23

The same number as the Python and PHP editions' 0.5.1.

- The program speaks English. Its questions, messages and help were Norwegian up to 0.5.0. The exit codes, the events in
  `--log` and what goes on the wire are the same, so a script that reads those needs no change. One that waits for words
  on the terminal does, and so does one that reads the words in the log's `rule` and `detail`.
- The questions end with `[y/N]`. Type `y`, `yes` or `ja` and press Enter to accept. An empty line, any other reply or
  EOF declines. The prompts distinguish saving a file, downloading it from storage, allowing a later upload and sending
  a receipt for a verified copy. Storage permissions are unchanged.
- An answer needs its Enter. 0.5.0 also took a `ja` from input that ended right after the word, as `printf ja` gives
  through a pipe. That is a no now, and `echo ja` is still a yes to an ordinary offer.
- A break in the connection no longer ends a transfer that is waiting. When the connection fails, or something on the way
  answers with HTTP 5xx, the program says so once, asks again with growing pauses and goes on when the answer comes, until
  `--timeout` runs out. Up to 0.5.0 one such answer stopped the wait at either end, also when the file was already saved.
- The program ends when it is done, also when whoever answered its question keeps the pipe open. Up to 0.5.0 it stood there
  until the pipe was closed, with the file saved and the receipt sent.
- A connection that goes quiet while the program reads is given up after about a minute, and the program asks again. It
  could be held for five minutes.
- In a page, the reasons `decide` and `parseRules` give and the errors of `aamio-files/storage` are in English too, and
  the vectors hold those reasons. A page that keeps its own copy of the core takes the copy and the vectors from the
  same version.
- Files go to and come from 0.5.0 and 0.4.6 as before.

## 0.5.0 - 2026-12-21

The first stable release since 0.4.6, the same number as the Python and PHP editions' 0.5.0.

- A file over 16 KiB and up to 16 MiB goes through storage both partners approve (format 3), from the program and from
  `aamio-files/storage` in a page. A partner with 0.4.x takes files up to 16 KiB as before.
- The same file sent again is confirmed at once by a partner that has it, and a name another file has in the receiver's
  folder is declined before anything is sent.
- Format 2, which resumes a transfer over a local transport, is in the Python edition only.
- `npm install aamio-files` gives this release. Nothing changes since 0.5.0-alpha.6.

## 0.5.0-alpha.6 - alpha, 2026-12-20

- An offer is declined at once when another file in the folder has its name, and the terminal says why. Before this the
  whole content was sent first, up to 16 MiB through the storage or minutes over a radio, and refused as it was saved.
  Both programs end with 2 now, as for any other no, where they ended with 1. Nothing is overwritten, as before.
- The same pre-release as the Python and PHP editions' 0.5.0a6.

## 0.5.0-alpha.5 - alpha, 2026-12-20

- A file over 16 KiB and up to 16 MiB can go to a partner through storage both of you approve (format 3). It is
  encrypted on your computer, and the key goes sealed to the partner. Choose AiSense Storage (the default), a
  compatible API, WebDAV, a shared folder or `off`.
- Did the word that the file was saved not come? Send the same file again. A partner that has it answers at once, and
  nothing is uploaded.
- `aamio-files/storage`: format 3 for a page in a browser, with an approval for one partner and one provider.
- The same pre-release as the Python and PHP editions' 0.5.0a5, written as npm writes it. Format 2, for resuming over a
  local transport, is in the Python edition only.
- Format 1 is unchanged. `npm install aamio-files` still gives 0.4.6, and `aamio-files@next` this one.

## 0.4.6 - 2026-12-17

- `entryOf(message, seen)` in `aamio-files/core`: one message as the aamio client's `read()` gives it in a page,
  turned into the entry `frameOfEntry` reads, as the runtimes give it. A frame counts only when the client checked the
  hash and the signature here, the envelope opened, the sender is the partner, and the message's SHA-256 is not among
  those the page has acted on. A page no longer writes that mapping itself.
- The vectors ship with the package, as `vectors/format1.json` and the export `aamio-files/vectors/format1.json`, so a
  page can check its own copy of the core against them without fetching anything.
- The same number as the Python edition's 0.4.6, which writes UTF-8 on a pipe on Windows, and the PHP edition's.

## 0.4.5 - 2026-12-17

- `aamio-files/core`: format 1 without a file system, for a page in a browser or any JavaScript runtime with
  WebCrypto. It makes an offer of bytes, inspects one, answers it, packs the accepted bytes, checks a data packet back
  to bytes and a saved receipt, and finds the frame a message carries, with the reasons the other editions give. It
  imports nothing outside this package. The add-on and the program `aamio-files` do their own work with the same
  functions, so nothing they do changes.
- The format is held to vectors the Python edition writes, `test/vectors/format1.json`: names, offers, offers of bytes,
  answers, frames in messages, data packets and the owner's rules, for the core and for the add-on's own files.
- The same number as the Python edition's 0.4.5, in which nothing changes, and as the first PHP edition.

## 0.4.4 - 2026-12-17

- The first Node edition, the same as aamio-files 0.4.4 for Python: a file of up to 16 KiB offered to a confirmed
  partner, taken after a yes on the terminal or the owner's `--accept-if` rules, checked by its SHA-256, saved without
  replacing another file, and answered with a sealed, signed receipt. The same manifest with a Node process beside the
  Python one, the same commands `offer`, `inspect`, `pack` and `save`, the same MCP tool `aamio_addon_files_inspect`,
  and the program `aamio-files` with the same options, the same Norwegian words on the terminal and the same exit
  codes. Over HTTPS through the inbox or a channel, and over a local transport bound to the partner. A sender of one
  edition and a receiver of the other make one transfer: tried both ways over HTTPS and over the lan transport. The
  program needs aamio 0.8.13 or later for Node.
