import test from "node:test";
import assert from "node:assert/strict";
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
  assert.deepEqual(r, { npm: 1, problems: [] });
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
  assert.deepEqual(coverage(lock, [f]), { npm: 0, problems: [] });
});
