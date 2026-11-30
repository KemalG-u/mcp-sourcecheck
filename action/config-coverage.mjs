// Used by action.yml when the `config` input is set. For every config file:
//   - it must be readable, a file, valid JSON(C) in a known shape, and list at least one server (else exit 2);
//   - every npm server (npx-style launcher) must be pinned to an exact version and be listed in the lock file;
//   - npx-style entries that cannot be pinned (github:, git URLs, tarball URLs, local paths) are failures.
// Servers that are not npx-style (remote, PyPI, Docker, plain commands) are reported as not covered, not as failures.
// Reads files only; no network, no package code is run.
// usage: node action/config-coverage.mjs <lock> <config>...    exit 0 ok, 1 findings, 2 usage/read error
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readLock } from "../dist/lock.js";
import { parseJsonc, scan } from "../dist/scan.js";

const UNPINNABLE = /^(local path or git\/URL package|could not find a package argument)/;

function readConfig(file) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    throw new Error(`config file not found: ${file}`);
  }
  if (st.isDirectory()) throw new Error(`config path is a directory, not a file: ${file}`);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    throw new Error(`cannot read config file ${file}: ${e.message}`);
  }
  let json;
  try {
    json = parseJsonc(text);
  } catch (e) {
    throw new Error(`config file ${file} is not valid JSON: ${e.message}`);
  }
  const known = json && typeof json === "object" && (json.mcpServers || json.servers || json["mcp.servers"] || json.mcp?.servers || json.projects);
  if (!known) throw new Error(`config file ${file} has an unrecognised shape (expected mcpServers, servers, mcp.servers or projects)`);
}

export function coverage(lockFile, configFiles, cwd = process.cwd()) {
  const lock = readLock(path.resolve(cwd, lockFile));
  const locked = new Set(lock.entries.map((e) => `${e.package}@${e.version}`));
  const files = configFiles.map((f) => path.resolve(cwd, f));
  for (const f of files) readConfig(f);
  const problems = [];
  const notes = [];
  let npm = 0;
  const entries = scan({ files, cwd }).entries;
  for (const f of files) {
    if (!entries.some((e) => path.resolve(e.file) === f)) throw new Error(`config file ${f} contains zero servers`);
  }
  for (const e of entries) {
    const where = `${path.basename(e.file)}: server "${e.serverName}"`;
    if (e.kind === "npm" && e.package) {
      npm++;
      if (e.floating) problems.push(`${where} runs ${e.package}@${e.requested ?? "latest"}, which is not pinned to an exact version`);
      else if (!locked.has(`${e.package}@${e.requested}`)) problems.push(`${where} runs ${e.package}@${e.requested}, which is not in the lock file (run \`mcp-sourcecheck lock --from-scan\`)`);
    } else if (e.kind === "other" && e.note && UNPINNABLE.test(e.note)) {
      problems.push(`${where} cannot be pinned: ${[e.command, ...(e.args ?? [])].join(" ")} (${e.note})`);
    } else if (e.serverName === "(file)") {
      problems.push(`${path.basename(e.file)}: ${e.note}`);
    } else {
      notes.push(`${where} is not an npm package launcher (${e.kind}); not covered by the lock`);
    }
  }
  return { npm, problems, notes };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
if (isMain) {
  const [lockFile, ...configs] = process.argv.slice(2);
  if (!lockFile || configs.length === 0) {
    console.error("usage: config-coverage.mjs <lock> <config>...");
    process.exitCode = 2;
  } else {
    try {
      const { npm, problems, notes } = coverage(lockFile, configs);
      for (const n of notes) console.log(`note  ${n}`);
      for (const p of problems) console.log(`FAIL  ${p}`);
      console.log(problems.length ? `${problems.length} problem(s) in the config.` : `OK: ${npm} npm server(s) in the config are pinned and in the lock file.`);
      process.exitCode = problems.length ? 1 : 0;
    } catch (e) {
      console.error(`error: ${e.message}`);
      process.exitCode = 2;
    }
  }
}
