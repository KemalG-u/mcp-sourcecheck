import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../dist/cli.js";
import { pj, scenario } from "./helpers.mjs";

const fx = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const SC = { name: "demo-mcp", published: { "package.json": pj({}), "README.md": "r\n" }, repoFiles: { "package.json": pj({}), "README.md": "r\n" }, gitHead: "a".repeat(40) };

function io(sc, cwd) {
  const out = [];
  const err = [];
  return { out, err, io: { out: (s) => out.push(s), err: (s) => err.push(s), fetch: sc.fetch, cwd } };
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "msc-cli-"));

test("check --json prints the documented schema", async () => {
  const sc = scenario(SC);
  const { out, io: i } = io(sc, tmp());
  const code = await main(["check", "demo-mcp@1.0.0", "--json"], i);
  assert.equal(code, 0);
  const j = JSON.parse(out.join("\n"));
  assert.equal(j.schema, "mcp-sourcecheck/check@1");
  assert.equal(j.verdict, "SOURCE-MATCH");
  for (const k of ["p1", "p2", "p3", "p4", "reproduce", "integrity", "reasons"]) assert.ok(k in j, k);
  assert.match(j.reproduce, /npx github:KemalG-u\/mcp-sourcecheck check demo-mcp@1\.0\.0/);
});

test("check exits 1 on MISMATCH and 0 otherwise; --fail-on widens it", async () => {
  const bad = scenario({ ...SC, published: { "package.json": pj({}), "README.md": "CHANGED\n" } });
  assert.equal(await main(["check", "demo-mcp@1.0.0"], io(bad, tmp()).io), 1);
  const unl = scenario({ ...SC, gitHead: undefined });
  assert.equal(await main(["check", "demo-mcp@1.0.0"], io(unl, tmp()).io), 0);
  assert.equal(await main(["check", "demo-mcp@1.0.0", "--fail-on", "UNLINKED"], io(unl, tmp()).io), 1);
});

test("lock then verify: unchanged lock passes, a modified lock exits 1", async () => {
  const sc = scenario(SC);
  const dir = tmp();
  assert.equal(await main(["lock", "demo-mcp@1.0.0"], io(sc, dir).io), 0);
  const lockPath = path.join(dir, "mcp-sourcecheck.lock");
  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  assert.equal(lock.entries[0].commit, "a".repeat(40));
  assert.equal(lock.entries[0].commitBasis, "gitHead");
  assert.equal(await main(["verify"], io(sc, dir).io), 0);
  assert.equal(await main(["verify", "--deep"], io(sc, dir).io), 0);
  lock.entries[0].integrity = "sha512-" + Buffer.alloc(64, 7).toString("base64");
  fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2));
  const v = io(sc, dir);
  assert.equal(await main(["verify"], v.io), 1);
  assert.match(v.out.join("\n"), /integrity-changed/);
  lock.entries[0].integrity = sc.integrity;
  lock.entries[0].commit = "f".repeat(40);
  fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2));
  assert.equal(await main(["verify", "--deep", "--json"], io(sc, dir).io), 1);
});

test("verify without a lockfile is a usage error (2)", async () => {
  assert.equal(await main(["verify"], io(scenario(SC), tmp()).io), 2);
});

test("scan on the fixture home: finds floating servers, checks npm ones offline, soft-fails the unknown ones", async () => {
  const sc = scenario({ ...SC });
  const home = path.join(fx, "scan-home");
  const { out, io: i } = io(sc, path.join(fx, "scan-project"));
  const code = await main(["scan", "--home", home, "--json"], i);
  assert.equal(code, 0);
  const j = JSON.parse(out.join("\n"));
  assert.equal(j.summary.floating, 4);
  assert.equal(j.summary.remote, 2);
  assert.ok(j.servers.some((s) => s.serverName === "project-floating" && s.check?.verdict === "SOURCE-MATCH"));
  assert.ok(!JSON.stringify(j).includes("sk-example"));
});

test("setup prints a block; --write appends once", async () => {
  const dir = tmp();
  const sc = scenario(SC);
  const a = io(sc, dir);
  assert.equal(await main(["setup"], a.io), 0);
  assert.ok(a.out.join("\n").includes("mcp-sourcecheck"));
  assert.ok(!fs.existsSync(path.join(dir, "AGENTS.md")));
  await main(["setup", "--write"], io(sc, dir).io);
  await main(["setup", "--write"], io(sc, dir).io);
  const t = fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8");
  assert.equal(t.split("## MCP server provenance").length, 2);
  await main(["setup", "--claude-skill", "--write"], io(sc, dir).io);
  assert.ok(fs.existsSync(path.join(dir, ".claude/skills/mcp-sourcecheck/SKILL.md")));
});

test("doctor --offline --json lists node and rebuild prerequisites", async () => {
  const { out, io: i } = io(scenario(SC), tmp());
  const code = await main(["doctor", "--offline", "--json"], i);
  assert.equal(code, 0);
  const j = JSON.parse(out.join("\n"));
  assert.ok(j.items.some((x) => x.name === "node >= 20" && x.ok));
  assert.ok(j.items.some((x) => x.name.includes("bubblewrap")));
});

test("unknown command and --help", async () => {
  assert.equal(await main(["nope"], io(scenario(SC), tmp()).io), 2);
  assert.equal(await main(["--help"], io(scenario(SC), tmp()).io), 0);
});
