/*
 * External storage, format 3. Only the owner's configuration chooses an origin, path and credentials.
 * Never use a provider-returned URL or a redirect. This file is also used by the browser API.
 */
import { newId, parsePy } from "./core.js";

export const PROVIDERS = Object.freeze(["aisense", "custom", "webdav", "folder"]);
const AISENSE = "https://aisenseapi.com/services/v1/storage";
const usesApi = (provider) => provider === "aisense" || provider === "custom";
// The most seconds one upload, one download or one wait for a synced file takes; options.seconds may say less. The
// inboxes set it: the runtime renews one with 180 seconds left, so the partner's answer still finds it.
export const SECONDS = 150;
/** The time one of them has with --timeout: five sixths, so the partner, who waits all of it, hears how it went. */
export const secondsFor = (timeout) => Math.max(1, Math.min(SECONDS, Math.floor(timeout * 5 / 6)));
// Deleting is the last a transfer does, after the outcome is told, so a slow store is not waited for longer than this.
const DELETING = 15;

export function validObject(provider, object) {
  return typeof object === "string" && (usesApi(provider)
    ? /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    : /^[0-9a-f]{32}$/).test(object);
}

/** Owner-provided base with unreserved path components. Plain HTTP is for loopback tests only. */
export function storageBase({ provider = "aisense", url, folder, authorization } = {}) {
  if (provider === "aisense") return AISENSE;
  if (provider === "folder") {
    if (!folder) throw new Error("A shared folder needs a local client.");
    return folder.base;
  }
  if (!PROVIDERS.includes(provider)) throw new Error("External storage is off or unknown.");
  if (authorization && (typeof authorization !== "string" || !/^[ -~]+$/.test(authorization))) {
    throw new Error("AAMIO_STORAGE_AUTHORIZATION is not valid.");
  }
  const match = typeof url === "string" && /^(https?):\/\/([a-zA-Z0-9.-]+)(?::([0-9]{1,5}))?((?:\/[a-zA-Z0-9._~-]+)*)\/?$/.exec(url);
  if (!match || (match[1] === "http" && match[2] !== "127.0.0.1")
      || match[4].split("/").some((part) => part === "." || part === "..")
      || (match[3] && (+match[3] < 1 || +match[3] > 65535))) {
    throw new Error("Choose an HTTPS address for external storage, without credentials, a query or a fragment.");
  }
  try {
    return new URL(url).href.replace(/\/$/, "");
  } catch {
    throw new Error("The address for external storage is not valid.");
  }
}

async function readBounded(response, limit) {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const bytes = new Uint8Array(limit);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, length);
      if (value.byteLength > limit - length) throw new Error("The answer is too large.");
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function request(options, method, path, limit, body, contentType = "application/octet-stream", token = null) {
  const { provider = "aisense", authorization, fetch = globalThis.fetch } = options;
  const seconds = token ? Math.min(options.seconds ?? DELETING, DELETING) : options.seconds ?? SECONDS;
  const url = storageBase(options) + path;
  const headers = {};
  if (method !== "GET" && contentType) headers["Content-Type"] = contentType;
  if (method === "PUT") headers["If-None-Match"] = "*";
  if (token) headers.Authorization = "Bearer " + token;
  else if ((provider === "webdav" || provider === "custom") && authorization) headers.Authorization = authorization;
  const signal = AbortSignal.timeout(seconds * 1000);
  let status = null;
  try {
    const response = await fetch(url, {
      method, body, headers, redirect: "error", credentials: "omit", referrerPolicy: "no-referrer",
      cache: "no-store", signal,
    });
    if (response.redirected || !(method === "GET" ? response.status === 200 : [200, 201, 204].includes(response.status))) {
      if (!response.redirected) status = response.status;
      await response.body?.cancel();
      throw new Error("Unexpected answer.");
    }
    return await readBounded(response, limit);
  } catch {
    // Fetch errors can include credentials or object locators. Only the operation, the time and the HTTP status are public.
    if (status) throw new Error(`The storage service answered with HTTP ${status}.`);
    if (token) throw new Error(signal.aborted ? `The storage service did not answer in ${seconds} s.` : "Could not complete the request to the storage service.");
    if (signal.aborted) {
      throw new Error(`The transfer to or from the storage service did not finish in ${seconds} s.`
        + (seconds < SECONDS ? " Raise --timeout at both ends." : ""));
    }
    throw new Error(method === "GET" ? "Could not fetch the encrypted file." : "Could not upload the encrypted file.");
  }
}

/** Uploads the encrypted bytes. The object is their name, and the token, where the store gives one, deletes them. */
export async function upload(blob, hash, options) {
  if (!usesApi(options.provider ?? "aisense")) {
    const object = newId();
    if (options.provider === "folder") options.folder.put(object, blob);
    else await request(options, "PUT", "/" + object, 65536, blob);
    return { object, token: null };
  }
  // AiSense accepts binary uploads in a multipart file field. The original filename stays inside AAMIO.
  const boundary = "aamio-" + newId();
  const encoder = new TextEncoder();
  const start = encoder.encode("--" + boundary + "\r\n"
    + 'Content-Disposition: form-data; name="file"; filename="blob.bin"\r\n'
    + "Content-Type: application/octet-stream\r\n\r\n");
  const end = encoder.encode("\r\n--" + boundary + "--\r\n");
  const body = new Uint8Array(start.length + blob.length + end.length);
  body.set(start);
  body.set(blob, start.length);
  body.set(end, start.length + blob.length);
  const raw = await request(options, "POST", "/max_downloads/3", 65536, body, "multipart/form-data; boundary=" + boundary);
  try {
    const result = parsePy(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    if (validObject("aisense", result?.storage_id) && result.sha256_hash === hash && result.bytes === blob.length) {
      const token = result.delete_token;
      return { object: result.storage_id, token: typeof token === "string" && /^[0-9a-f]{64}$/.test(token) ? token : null };
    }
  } catch {
    // Never reproduce an untrusted response.
  }
  throw new Error("The storage service did not confirm the upload.");
}

export async function download({ object, blob_sha256 }, length, options) {
  const provider = options.provider ?? "aisense";
  if (!validObject(provider, object) || typeof blob_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(blob_sha256)) {
    throw new Error("The file reference is not valid.");
  }
  if (provider === "folder") return options.folder.get(object, length, blob_sha256, options.seconds ?? SECONDS);
  const path = "/" + object + (usesApi(provider) ? "/sha256/" + blob_sha256 : "");
  return request(options, "GET", path, length);
}

/** Deletes one object before it expires, with the token its upload gave. False for webdav and folder: the owner cleans up. */
export async function remove(object, token, options) {
  if (!usesApi(options.provider ?? "aisense")) return false;
  if (!token) throw new Error("The storage service gave no token to delete it with.");
  // An empty body, so the length goes with the request.
  const raw = await request(options, "POST", "/" + object + "/delete", 65536, new Uint8Array(), null, token);
  let result = null;
  try {
    result = parsePy(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    // Never reproduce an untrusted response.
  }
  // ok is not asked for, but one that is there must not say the opposite.
  const { id, deleted, ok = true } = result ?? {};
  if (id !== object || deleted !== true || ok !== true) throw new Error("The storage service did not confirm the deletion.");
  return true;
}
