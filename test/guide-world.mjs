/**
 * What aamio guide verify reaches for, from one case of testdata/guide_vectors.json: the keys, the files, the TXT records
 * and the clock. node-guide.test.mjs puts a case in place with it, and for the command it is loaded before the command
 * line, with the case's name in GUIDE_CASE. The command itself has no option or variable that does the same.
 */
import { readFileSync } from "node:fs";
import { world } from "../src/node-guide.js";

export const VECTORS = JSON.parse(readFileSync(new URL("../testdata/guide_vectors.json", import.meta.url), "utf8"));

/** Puts a case in place, and gives every address it is asked for, in turn, and the files, which a test can change. */
export function put(given) {
  const made = { asked: [], files: { ...VECTORS.files, ...given.files }, records: { ...VECTORS.dns, ...given.dns } };
  world.keys = VECTORS.keys;
  world.newest = given.newest ?? VECTORS.newest;
  world.clock = () => given.clock ?? VECTORS.clock;
  world.againMs = 0;
  world.fetch = async (url, most) => {
    made.asked.push(url);
    if (typeof made.files[url] !== "string") throw new Error("HTTP 404");
    const data = Buffer.from(made.files[url]);
    if (data.length > most) throw new Error("the test's file is too long");
    return data;
  };
  world.txt = async (name) => {
    if (!made.records[name]) throw Object.assign(new Error("no answer"), { code: "ETIMEOUT" });
    return made.records[name];
  };
  return made;
}

if (process.env.GUIDE_CASE) put(VECTORS.cases.find((one) => one.name === process.env.GUIDE_CASE));
