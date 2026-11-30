// Used by action.yml when the `config` input is set: every npm server in the MCP config file(s) must be pinned to an
// exact version and listed in the lock file. Reads files only; no network, no package code is run.
// usage: node action/config-coverage.mjs <lock> <config>...    exit 0 ok, 1 findings, 2 usage/read error
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readLock } from "../dist/lock.js";
import { scan } from "../dist/scan.js";

export function coverage(lockFile, configFiles, cwd = process.cwd()) {
  const lock = readLock(path.resolve(cwd, lockFile));
  const locked = new Set(lock.entries.map((e) => `${e.package}@${e.version}`));
  const files = configFiles.map((f) => path.resolve(cwd, f));
  const missing = files.filter((f) => !fs.existsSync(f));
  if (missing.length) throw new Error(`config file not found: ${missing.join(", ")}`);
  const problems = [];
  let npm = 0;
  for (const e of scan({ files, cwd }).entries) {
    if (e.kind === "npm" && e.package) {
      npm++;
      const where = `${path.basename(e.file)}: server "${e.serverName}"`;
      if (e.floating) problems.push(`${where} runs ${e.package}@${e.requested ?? "latest"}, which is not pinned to an exact version`);
      else if (!locked.has(`${e.package}@${e.requested}`)) problems.push(`${where} runs ${e.package}@${e.requested}, which is not in the lock file (run \`mcp-sourcecheck lock --from-scan\`)`);
    } else if (e.serverName === "(file)") problems.push(`${path.basename(e.file)}: ${e.note}`);
  }
  return { npm, problems };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
if (isMain) {
  const [lockFile, ...configs] = process.argv.slice(2);
  if (!lockFile || configs.length === 0) {
    console.error("usage: config-coverage.mjs <lock> <config>...");
    process.exitCode = 2;
  } else {
    try {
      const { npm, problems } = coverage(lockFile, configs);
      for (const p of problems) console.log(`FAIL  ${p}`);
      console.log(problems.length ? `${problems.length} problem(s) in ${npm} npm server(s).` : `OK: ${npm} npm server(s) in the config are pinned and in the lock file.`);
      process.exitCode = problems.length ? 1 : 0;
    } catch (e) {
      console.error(`error: ${e.message}`);
      process.exitCode = 2;
    }
  }
}
