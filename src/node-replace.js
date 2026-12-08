// A file of the home replaced in one step, tried again on Windows while another program holds it for a moment.
//
// Windows refuses a rename over a file another program holds, and a sync client such as Dropbox opens a file the moment
// it changes. aamio-python measured it inside a Dropbox folder on 7 December 2026: between a fifth and a half of the
// writes of state.json were refused, each for under a second, and outside the folder none. A read whose write was
// refused could not write down what it had handed over, and what it had learned was gone when its process ended. Two
// seconds in all, as aamio-python 0.7.9 waits.
import { rename as fsRename } from "node:fs/promises";

export const REPLACE_TRIES = 40;
export const REPLACE_PAUSE_MS = 50;
// What Node says for a file another program has open: ERROR_ACCESS_DENIED is EPERM, ERROR_SHARING_VIOLATION is EBUSY.
const HELD = new Set(["EPERM", "EACCES", "EBUSY"]);

const REAL = Object.freeze({
  rename: fsRename,
  pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  windows: () => process.platform === "win32",
});
let use = REAL;

/** For tests: the rename, the pause and whether this is Windows, in place of the real ones; null puts the real ones back. */
export function useReplace(instead) {
  use = instead ? { ...REAL, ...instead } : REAL;
}

/**
 * rename, tried again on Windows while another program holds the target, for up to two seconds. A refusal that lasts
 * longer is thrown as it was. Elsewhere a refused rename is a fact about the folder, and other errors are what they
 * say: both are thrown at once.
 */
export async function replaceFile(source, target) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await use.rename(source, target);
      return;
    } catch (error) {
      if (!HELD.has(error?.code) || !use.windows() || attempt >= REPLACE_TRIES) throw error;
      await use.pause(REPLACE_PAUSE_MS);
    }
  }
}
