// P5 end to end on a tiny repo: needs Linux + bubblewrap + npm (skipped, and reported as skipped, otherwise).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check } from "../dist/check.js";
import { fixtureFetcher } from "../dist/net.js";
import { makeTgz, sha } from "./helpers.mjs";

const bw = spawnSync("bwrap", ["--ro-bind", "/", "/", "--unshare-net", "--die-with-parent", "true"]).status === 0;
const ok = process.platform === "linux" && bw && spawnSync("npm", ["--version"]).status === 0;

const PKG = { name: "tiny-mcp", version: "1.0.0", repository: { type: "git", url: "git+https://github.com/acme/tiny.git" }, scripts: { build: "node build.js" }, files: ["dist"] };
const LOCK = { name: "tiny-mcp", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "tiny-mcp", version: "1.0.0" } } };
const SRC = { "package.json": JSON.stringify(PKG, null, 2) + "\n", "package-lock.json": JSON.stringify(LOCK, null, 2) + "\n", "build.js": "const fs = require('fs');\nfs.mkdirSync('dist', { recursive: true });\nfs.writeFileSync('dist/index.js', 'console.log(\"hi\")' + String.fromCharCode(10));\n" };

function packLocally(extra, version) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "msc-test-"));
  try {
    for (const [p, c] of Object.entries(SRC)) fs.writeFileSync(path.join(d, p), c);
    if (version) fs.writeFileSync(path.join(d, "package.json"), JSON.stringify({ ...PKG, version }, null, 2) + String.fromCharCode(10));
    spawnSync("node", ["build.js"], { cwd: d });
    if (extra) fs.appendFileSync(path.join(d, "dist/index.js"), extra);
    const r = spawnSync("npm", ["pack", "--ignore-scripts", "--silent", "--pack-destination", d], { cwd: d, encoding: "utf8" });
    return fs.readFileSync(path.join(d, r.stdout.trim().split("\n").pop()));
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
}

function fx(publishedTgz, version = "1.0.0") {
  const commit = "9".repeat(40);
  const m = new Map();
  const integrity = "sha512-" + (sha(publishedTgz, "sha512") && Buffer.from(sha(publishedTgz, "sha512"), "hex").toString("base64"));
  const manifest = { ...PKG, version, gitHead: commit, dist: { tarball: "https://registry.npmjs.org/tiny-mcp/-/tiny-mcp-1.0.0.tgz", integrity } };
  m.set(`https://registry.npmjs.org/tiny-mcp/${version}`, { body: manifest });
  m.set(manifest.dist.tarball, { body: publishedTgz });
  m.set(`https://codeload.github.com/acme/tiny/tar.gz/${commit}`, { body: makeTgz(Object.entries(SRC).map(([p, d]) => ({ path: `tiny-${commit}/${p}`, data: d })), { global: { comment: commit } }) });
  return fixtureFetcher(m);
}

test("REBUILT: sandboxed npm ci + build + pack reproduces the published tarball bytes", { skip: !ok && "needs Linux + bwrap + npm" }, async () => {
  const r = await check("tiny-mcp@1.0.0", { fetch: fx(packLocally()), rebuild: true });
  assert.equal(r.p5?.status, "identical", JSON.stringify(r.p5));
  assert.equal(r.verdict, "REBUILT");
});

test("rebuild differs when the published build output was altered -> stays SOURCE-MATCH, rebuild says differs", { skip: !ok && "needs Linux + bwrap + npm" }, async () => {
  const r = await check("tiny-mcp@1.0.0", { fetch: fx(packLocally("//injected\n")), rebuild: true });
  assert.equal(r.p5?.status, "differs");
  assert.deepEqual(r.p5.differingFiles, ["dist/index.js"]);
  assert.equal(r.verdict, "SOURCE-MATCH");
});

test("rebuild refuses without a sandbox (never runs build scripts unsandboxed)", async () => {
  const saved = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    const { rebuild } = await import("../dist/rebuild.js");
    const r = await rebuild({ fetch: async () => { throw new Error("must not fetch"); }, repo: { host: "github.com", owner: "a", repo: "b", url: "https://github.com/a/b" }, commit: "1".repeat(40), dir: "", published: [], name: "x", version: "1.0.0" });
    assert.equal(r.status, "sandbox-missing");
  } finally {
    process.env.PATH = saved;
  }
});

test("REBUILT tolerates the release-time version stamp in package.json", { skip: !ok && "needs Linux + bwrap + npm" }, async () => {
  const r = await check("tiny-mcp@1.0.1", { fetch: fx(packLocally(undefined, "1.0.1"), "1.0.1"), rebuild: true });
  assert.equal(r.p5?.status, "identical", JSON.stringify(r.p5));
  assert.equal(r.verdict, "REBUILT");
});
