# Changelog

aamio-files for Node, the add-on and the program aamio-files. Its version is
the version of the add-on it is an edition of, aamio-python's aamio-files,
whose changelog says what each version changed. Dates are the day the version
was committed. Every entry says what changed for somebody using it.

## Unreleased

- Files above 16 KiB and up to 16 MiB can use external storage after both
  partners approve. Choose AiSense (default), a compatible API, WebDAV,
  a synced desktop folder or `off`. A recipient also approves the file.
  Direct transfers and the add-on process continue using format 1.
- `aamio-files/storage` provides format 3 for browser clients with an
  explicit partner and provider approval.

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
