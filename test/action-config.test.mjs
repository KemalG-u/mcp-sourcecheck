import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { coverage } from "../action/config-coverage.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const lock = path.join(root, "examples", "mcp-sourcecheck.lock");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "msc-action-"));
const write = (dir, name, servers) => {
  const f = path.join(dir, name);
  fs.writeFileSync(f, JSON.stringify({ mcpServers: servers }));
  return f;
};
const fsServer = (version) => ({ command: "npx", args: ["-y", `@modelcontextprotocol/server-filesystem${version}`, "."] });

test("the example config is pinned and covered by the example lock", () => {
  const r = coverage(lock, [path.join(root, "examples", "mcp.json")]);
  assert.deepEqual(r, { npm: 1, problems: [], notes: [] });
});

test("a floating server fails", () => {
  const f = write(tmp(), "mcp.json", { fs: fsServer("") });
  const r = coverage(lock, [f]);
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /not pinned/);
});

test("a pinned server that is missing from the lock fails", () => {
  const f = write(tmp(), "mcp.json", { fs: fsServer("@2.4.0") });
  const r = coverage(lock, [f]);
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /not in the lock file/);
});

test("a config file that does not exist is an error, not a pass", () => {
  assert.throws(() => coverage(lock, [path.join(tmp(), "nope.json")]), /config file not found/);
});

test("remote servers are not a coverage problem", () => {
  const f = write(tmp(), "mcp.json", { remote: { type: "http", url: "https://example.com/mcp" } });
  const r = coverage(lock, [f]);
  assert.equal(r.npm, 0);
  assert.deepEqual(r.problems, []);
  assert.equal(r.notes.length, 1);
});

test("npx entries that cannot be pinned (github:, git URL, tarball URL, local path) fail and are named", () => {
  const specs = ["github:owner/repo", "git+https://github.com/o/r.git", "https://example.com/pkg.tgz", "./local-server", "/abs/server"];
  for (const spec of specs) {
    const f = write(tmp(), "mcp.json", { x: { command: "npx", args: ["-y", spec] } });
    const r = coverage(lock, [f]);
    assert.equal(r.problems.length, 1, spec);
    assert.match(r.problems[0], /cannot be pinned/);
    assert.ok(r.problems[0].includes(spec), spec);
  }
});

test("non-npx launchers are notes, not failures", () => {
  const f = write(tmp(), "mcp.json", { py: { command: "uvx", args: ["tool"] }, plain: { command: "node", args: ["server.js"] } });
  const r = coverage(lock, [f]);
  assert.equal(r.problems.length, 0);
  assert.equal(r.notes.length, 2);
});

test("an unreadable, directory, unknown-shape, invalid or empty config is an error", () => {
  const d = tmp();
  assert.throws(() => coverage(lock, [d]), /is a directory/);
  const odd = path.join(d, "odd.json");
  fs.writeFileSync(odd, JSON.stringify({ hello: "world" }));
  assert.throws(() => coverage(lock, [odd]), /unrecognised shape/);
  const arr = path.join(d, "arr.json");
  fs.writeFileSync(arr, "[]");
  assert.throws(() => coverage(lock, [arr]), /unrecognised shape/);
  const bad = path.join(d, "bad.json");
  fs.writeFileSync(bad, "{ not json");
  assert.throws(() => coverage(lock, [bad]), /not valid JSON/);
  const empty = write(d, "empty.json", {});
  assert.throws(() => coverage(lock, [empty]), /zero servers/);
  // one good file does not hide a bad one
  assert.throws(() => coverage(lock, [path.join(root, "examples", "mcp.json"), empty]), /zero servers/);
});

function cli(script, args) {
  return spawnSync(process.execPath, [path.join(root, "action", script), ...args], { encoding: "utf8" });
}

test("the config script exits 1 on findings and 2 on unreadable input", () => {
  const bad = write(tmp(), "mcp.json", { x: { command: "npx", args: ["-y", "github:o/r"] } });
  assert.equal(cli("config-coverage.mjs", [lock, bad]).status, 1);
  assert.equal(cli("config-coverage.mjs", [lock, tmp()]).status, 2);
  assert.equal(cli("config-coverage.mjs", [lock, path.join(root, "examples", "mcp.json")]).status, 0);
});

test("an empty lock is refused by the action (exit 2); the CLI itself is unchanged", () => {
  const d = tmp();
  const empty = path.join(d, "empty.lock");
  fs.writeFileSync(empty, JSON.stringify({ lockfileVersion: 1, generatedBy: "t", entries: [] }));
  const r = cli("require-entries.mjs", [empty]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /0 entries/);
  assert.equal(cli("require-entries.mjs", [lock]).status, 0);
  assert.equal(cli("require-entries.mjs", [path.join(d, "missing.lock")]).status, 2);
});
