/* CLI-only policy. No global grant, and transport bindings never opt into external storage. */
import { request as requestHttp } from "node:http";
import { request as requestHttps } from "node:https";
import { closeSync, fsyncSync, lstatSync, openSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as pause } from "node:timers/promises";
import { digest, readBytes } from "./files.js";

/** A connection on which nothing has moved for this long is given up, however much time is left. */
const IDLE = 30_000;
const PIECE = 64 * 1024;

/** Only opaque object names enter this directory. A sync client can deliver a file after its frame arrives. */
function syncedFolder(directory) {
  return {
    get base() {
      try {
        if (typeof directory === "string" && isAbsolute(directory) && lstatSync(directory).isDirectory()) {
          return realpathSync.native(directory);
        }
      } catch {
        // Do not copy local paths into failure logs.
      }
      throw new Error("Set AAMIO_STORAGE_DIR to the absolute path of an existing folder that is not a symbolic link.");
    },
    put(object, bytes) {
      let path;
      let fd;
      try {
        path = join(this.base, object);
        // With the rights the folder gives: on a shared disk the partner reads it as another user, and it is encrypted.
        fd = openSync(path, "wx");
        writeFileSync(fd, bytes);
        fsyncSync(fd);
        closeSync(fd);
      } catch {
        // A disk that filled up: the part that was written is nobody's, and would be synced to everyone.
        if (fd !== undefined) {
          for (const undo of [() => closeSync(fd), () => unlinkSync(path)]) try { undo(); } catch { /* closed, or gone */ }
        }
        throw new Error("Could not write the encrypted file to the shared folder.");
      }
    },
    /**
     * The object once it is whole. A sync program may bring it late, hold it while it writes, put another file in its
     * place, or give it its full size before its bytes, so until the time is out all of that is not yet.
     */
    async get(object, size, sha256, seconds) {
      const end = performance.now() + seconds * 1000;
      for (;;) {
        let why = `The file in the shared folder was not fully synced after ${seconds} s.`;
        let info;
        try {
          const path = join(this.base, object);
          info = lstatSync(path);
          if (info.isFile() && info.size === size) {
            const bytes = readBytes(path, size, true);
            if (digest(bytes) === sha256) return bytes;
            why = "The encrypted file in the shared folder has the wrong checksum.";
          }
        } catch (error) {
          if (error.code !== "ENOENT") why = "Could not read the encrypted file from the shared folder.";
        }
        if (info && (!info.isFile() || info.size > size)) throw new Error("The file in the shared folder is not the one that was uploaded.");
        if (performance.now() >= end) throw new Error(why);
        await pause(250);
      }
    },
  };
}

/** A direct request, independent of process proxy settings. Storage reads and bounds the response stream. */
export const direct = (idle = IDLE) => (url, { method, headers, body, signal }) => {
  const request = url.startsWith("https://") ? requestHttps : requestHttp;
  const sized = body ? { ...headers, "Content-Length": body.length } : headers;
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers: sized, signal, agent: false, timeout: idle }, (res) => {
      req.setTimeout(idle);
      resolve({ status: res.statusCode, body: Readable.toWeb(res) });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("idle")));
    // A little at a time. Given the whole body at once, the timer saw no movement on a slow line over TLS.
    let at = 0;
    const more = () => {
      while (body && at < body.length) {
        const piece = body.subarray(at, at + PIECE);
        at += piece.length;
        if (!req.write(piece)) return void req.once("drain", more);
      }
      req.end();
      // The system has taken it all, and on a slow line much is still on its way: the answer has the time left.
      if (body) req.setTimeout(0);
    };
    more();
  });
};

/** A standing approval is tied to the exact confirmed partner key and the selected provider. */
export function optionsFor(args, partnerKey, env = process.env) {
  const defaultProvider = env.AAMIO_BIG_FILES_STORAGE ?? "aisense";
  const provider = args.bigFilesStorage ?? defaultProvider;
  const granted = provider === defaultProvider && Boolean(partnerKey) && env.AAMIO_STORAGE_PARTNER_KEY === partnerKey;
  return {
    provider, allowStorage: provider !== "off" && (args.allowStorage === true || granted),
    url: env.AAMIO_STORAGE_URL, authorization: env.AAMIO_STORAGE_AUTHORIZATION,
    folder: provider === "folder" ? syncedFolder(env.AAMIO_STORAGE_DIR) : undefined,
    fetch: direct(),
  };
}
