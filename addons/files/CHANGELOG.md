# Changelog

aamio-files for Node, the add-on and the program aamio-files. Its version is
the version of the add-on it is an edition of, aamio-python's aamio-files,
whose changelog says what each version changed. Dates are the day the version
was committed. Every entry says what changed for somebody using it.

## 0.4.4 - 2026-12-17

- The first Node edition, the same as aamio-files 0.4.4 for Python: a file of up to 16 KiB offered to a confirmed
  partner, taken after a yes on the terminal or the owner's `--accept-if` rules, checked by its SHA-256, saved without
  replacing another file, and answered with a sealed, signed receipt. The same manifest with a Node process beside the
  Python one, the same commands `offer`, `inspect`, `pack` and `save`, the same MCP tool `aamio_addon_files_inspect`,
  and the program `aamio-files` with the same options, the same Norwegian words on the terminal and the same exit
  codes. Over HTTPS through the inbox or a channel, and over a local transport bound to the partner. A sender of one
  edition and a receiver of the other make one transfer: tried both ways over HTTPS and over the lan transport. The
  program needs aamio 0.8.13 or later for Node.
