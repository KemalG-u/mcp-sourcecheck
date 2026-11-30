// Used by action.yml: a lock file with no entries verifies nothing, so the Action refuses it (exit 2).
// usage: node action/require-entries.mjs <lock>
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { readLock } from "../dist/lock.js";

export function entryCount(lockFile) {
  return readLock(lockFile).entries.length;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
if (isMain) {
  try {
    const n = entryCount(process.argv[2] ?? "mcp-sourcecheck.lock");
    if (n === 0) {
      console.error("error: the lock file has 0 entries, so there is nothing to verify (run `mcp-sourcecheck lock --from-scan`)");
      process.exitCode = 2;
    } else console.log(`lock file has ${n} entr${n === 1 ? "y" : "ies"}`);
  } catch (e) {
    console.error(`error: ${e.message}`);
    process.exitCode = 2;
  }
}
