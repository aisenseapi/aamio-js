import { constants, realpathSync } from "node:fs";
import { lstat, mkdtemp, open, rename, rmdir, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Keys } from "./aamio.js";

function identityError(code, message) {
  return Object.assign(new Error(message), { code });
}

const missingHome = () => identityError("home_not_initialized", "No Aamio home exists at the selected path.");
const badKey = () => identityError("key_unreadable", "The Aamio home must contain a readable key file with a 64-character lowercase hexadecimal seed.");
// A folder with no key file at all, as one that got its add-ons before its identity: the same refusal, said as it is,
// with what makes the home. aamio makes an identity only in a folder that is not there yet (the release check of
// 17 November 2026).
const noKey = (home) => identityError("key_unreadable", `${home} has no key file, so it has no identity yet. aamio makes a home only in a folder that is not there yet, `
  + `so that nothing is in it before the key. Move the folder aside, run aamio --home "${home}" init, and move what you want to keep from it, `
  + "such as addon-packages, into the new home.");
const initFailed = () => identityError("home_init_failed", "Could not create a private Aamio home. Choose a new directory under an existing writable parent on a local disk.");

function publicIdentity(keys) {
  return { key: keys.public, hash: keys.hash, hash_prefix: keys.hash.slice(0, 8) };
}

// A POSIX parent step is evaluated after its predecessor, even when the latter is a symlink.
// Never silently change an existing owner's identity. Ordinary ../ paths still work, including
// a new home below an existing parent. Check before resolving names or loading any add-on.
export function ownerHome(home) {
  if (process.platform !== "win32" && typeof home === "string") {
    const parts = home.split("/");
    const last = parts.lastIndexOf("..");
    if (last >= 0) {
      const prefix = parts.slice(0, last + 1).join("/");
      if (realpathSync.native(prefix) !== realpathSync.native(resolve(prefix))) {
        throw identityError("ambiguous_home", "A link before .. changes the selected home. Give the intended home without ..");
      }
    }
  }
  return home;
}

/** Read only the public identity of a local Aamio home. No runtime or owner lock is opened. */
export async function readIdentity(home) {
  return publicIdentity(await readKeys(home));
}

/** The keys of a local Aamio home, for a runtime that holds the home. The seed stays in memory. */
export async function readKeys(home) {
  if (typeof home !== "string" || !home) throw missingHome();
  try {
    await lstat(ownerHome(home));
  } catch (error) {
    if (error.code === "ENOENT") throw missingHome();
    // A home the spelling and the system place in two folders is said as that, not as a bad key.
    if (error.code === "ambiguous_home") throw error;
    throw badKey();
  }

  const file = join(home, "key");
  let handle;
  let absent = false;
  try {
    let entry;
    try {
      entry = await lstat(file);
    } catch (error) {
      absent = error.code === "ENOENT";
      throw error;
    }
    if (!entry.isFile()) throw badKey();
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 64 || stat.size > 4096) throw badKey();
    // Bound the read even if a different process changes the file after stat().
    const bytes = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const { bytesRead } = await handle.read(bytes, used, bytes.length - used, used);
      if (bytesRead === 0) break;
      used += bytesRead;
    }
    if (used !== stat.size) throw badKey();
    const match = /^[ \t\v\r\n]*([0-9a-f]{64})[ \t\v\r\n]*$/.exec(bytes.toString("utf8", 0, used));
    if (!match) throw badKey();
    return Keys.fromSeedHex(match[1]);
  } catch {
    throw absent ? noKey(home) : badKey();
  } finally {
    if (handle) await handle.close();
  }
}

// This empty folder receives the seed only after its DACL is protected and verified.
// The key inherits the current user's rule. No path or key is interpolated into a command.
const windowsAcl = `
$ErrorActionPreference = 'Stop'
$path = $env:AAMIO_INIT_STAGE
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = New-Object System.Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true, $false)
$inherit = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
$rule = New-Object System.Security.AccessControl.FileSystemAccessRule($me, 'FullControl', $inherit, 'None', 'Allow')
$acl.AddAccessRule($rule)
[System.IO.Directory]::SetAccessControl($path, $acl)
$actual = [System.IO.Directory]::GetAccessControl($path)
$rules = $actual.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
if (-not $actual.AreAccessRulesProtected -or $rules.Count -ne 1 -or
    $rules[0].IdentityReference.Value -ne $me.Value -or $rules[0].AccessControlType -ne 'Allow' -or
    $rules[0].InheritanceFlags -ne $inherit -or $rules[0].FileSystemRights -ne 'FullControl') { exit 1 }
`;

async function protectWindowsFolder(folder) {
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  const powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  await promisify(execFile)(powershell, ["-NoProfile", "-NoLogo", "-NonInteractive", "-Command", windowsAcl], {
    windowsHide: true, timeout: 15000,
    env: { SystemRoot: systemRoot, AAMIO_INIT_STAGE: folder },
  });
}

async function syncFolder(folder) {
  if (process.platform === "win32") return;
  const directory = await open(folder, constants.O_RDONLY);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

async function discardStage(folder) {
  // These are the only two paths this invocation created. Never walk a home or remove its locks.
  try {
    await unlink(join(folder, "key"));
  } catch (error) {
    if (error.code !== "ENOENT") throw initFailed();
  }
  try {
    await rmdir(folder);
  } catch (error) {
    if (error.code !== "ENOENT") throw initFailed();
  }
}

/** Initialize an absent home, or read its existing identity. No other runtime state is written. */
export async function initIdentity(home) {
  if (typeof home !== "string" || !home) throw missingHome();
  const destination = resolve(ownerHome(home));
  try {
    return await readIdentity(destination);
  } catch (error) {
    if (error.code !== "home_not_initialized") throw error;
  }
  const parent = dirname(destination);
  let stage;
  try {
    stage = await mkdtemp(join(parent, ".aamio-init-"));
    if (process.platform === "win32") await protectWindowsFolder(stage);
    const keys = Keys.generate();
    const keyFile = await open(join(stage, "key"), "wx", 0o600);
    try {
      await keyFile.writeFile(Buffer.from(keys.seed).toString("hex") + "\n", "utf8");
      await keyFile.sync();
    } finally {
      await keyFile.close();
    }
    await syncFolder(stage);
    try {
      return await readIdentity(destination);
    } catch (error) {
      if (error.code !== "home_not_initialized") throw error;
    }
    // POSIX rename can replace a completely empty directory created in this last instant.
    // It cannot replace a directory containing a key, an owner lock, or any runtime state.
    try {
      await rename(stage, destination);
    } catch (moveError) {
      try {
        return await readIdentity(destination);
      } catch (readError) {
        if (readError.code === "key_unreadable") throw readError;
        throw moveError;
      }
    }
    stage = undefined;
    await syncFolder(parent);
    return publicIdentity(keys);
  } catch (error) {
    if (error.code === "key_unreadable") throw error;
    throw initFailed();
  } finally {
    if (stage) await discardStage(stage);
  }
}
