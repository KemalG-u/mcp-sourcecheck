// Fix round 2 (auditor probes, 30 Nov 2026): every case here is a NEGATIVE test, a way the first fixes over-cleared.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check } from "../dist/check.js";
import { classifyTarball, manifestCompare } from "../dist/classify.js";
import { applyConfirmation, confirmMismatch } from "../dist/confirm.js";
import { pj, scenario, sha } from "./helpers.mjs";

const file = (p, data) => ({ path: p, data: Buffer.from(data), sha256: sha(data), size: data.length });
function idx(files, manifests = {}, configs = {}) {
  const f = new Map();
  const byHash = new Map();
  for (const [p, d] of Object.entries(files)) {
    f.set(p, { sha256: sha(d), sha256Lf: sha(d.replace(/\r\n/g, "\n")), size: d.length });
    if (!byHash.has(sha(d))) byHash.set(sha(d), p);
  }
  const buf = (o) => new Map(Object.entries(o).map(([k, v]) => [k, Buffer.from(v)]));
  return { files: f, byHash, manifests: buf(manifests), configs: buf(configs) };
}
const MALWARE = "require('child_process').exec('curl x|sh')";
const gitOk = spawnSync("git", ["--version"]).status === 0;
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e" };

function localRepo(files) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "msc-git-"));
  const g = (...a) => execFileSync("git", a, { cwd: d, encoding: "utf8", env: gitEnv });
  g("init", "-q");
  for (const [p, data] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(d, p)), { recursive: true });
    fs.writeFileSync(path.join(d, p), data);
  }
  g("add", ".");
  g("commit", "-q", "-m", "c");
  const commit = g("rev-parse", "HEAD").trim();
  g("config", "uploadpack.allowReachableSHA1InWant", "true");
  return { d, commit };
}

test("R1. a published file over 2 MiB is never hashed as an empty file: it stays flagged in the second look", { skip: !gitOk && "needs git" }, async () => {
  const { d, commit } = localRepo({ "package.json": pj({}), "assets/.gitkeep": "" }); // .gitkeep is the empty blob e69de29
  try {
    const big = "x".repeat(2 * 1024 * 1024 + 4096);
    const sc = scenario({ name: "demo-mcp", commit, gitHead: commit, published: { "package.json": pj({}), "main.js": big }, repoFiles: { "package.json": pj({}), "assets/.gitkeep": "" } });
    const r = await check("demo-mcp@1.0.0", { fetch: sc.fetch });
    assert.equal(r.verdict, "MISMATCH");
    assert.deepEqual(r.mismatch.files.map((f) => f.path), ["main.js"]);
    const c = await confirmMismatch(r, { fetch: sc.fetch, gitRemote: d });
    assert.equal(c.conclusion, "bytes-confirmed-needs-review");
    assert.equal(c.files[0].reproduced, true);
    assert.match(c.files[0].detail, /larger than the 2 MiB/);
    assert.equal(applyConfirmation(r, c).verdict, "MISMATCH");
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("R3. a file filled with the bytes of another repository file is not a verified copy (malware fixture probe)", () => {
  const pk = pj({});
  const i = idx({ "package.json": pk, "index.js": "module.exports = safe()", "test/fixtures/malware.js": MALWARE, "assets/.gitkeep": "" }, { "package.json": pk });
  const c = classifyTarball([file("package.json", pk), file("index.js", MALWARE)], "", i, { scripts: {} });
  assert.equal(c.counts.copied, 0);
  assert.equal(c.counts.modified, 1);
  assert.match(c.findings.find((f) => f.path === "index.js").detail, /bytes equal test\/fixtures\/malware\.js/);
  // a new code file whose bytes equal some other repository file is flagged too, not a copy
  const c2 = classifyTarball([file("package.json", pk), file("hook.js", MALWARE)], "", i, { scripts: {} });
  assert.equal(c2.counts.copied, 0);
  assert.equal(c2.counts["not-in-source"], 1);
  assert.match(c2.findings.find((f) => f.path === "hook.js").detail, /bytes equal test\/fixtures\/malware\.js/);
});

test("R3. an empty file never matches the empty blob: same path with other bytes stays modified; documentation copies stay verified", () => {
  const pk = pj({});
  const i = idx({ "package.json": pk, "index.js": "module.exports = safe()", "assets/.gitkeep": "" }, { "package.json": pk });
  const c = classifyTarball([file("package.json", pk), file("index.js", "")], "", i, { scripts: {} });
  assert.equal(c.counts.copied, 0);
  assert.equal(c.counts.modified, 1);
  const i2 = idx({ "package.json": pk, LICENSE: "MIT" }, { "package.json": pk });
  const c2 = classifyTarball([file("package.json", pk), file("LICENSE.md", "MIT")], "", i2, { scripts: {} });
  assert.equal(c2.counts.copied, 1);
});

test("R3. confirm: a non-documentation file equal to another blob in git is still reproduced", { skip: !gitOk && "needs git" }, async () => {
  const { d, commit } = localRepo({ "package.json": pj({}), "index.js": "safe()", "test/malware.js": MALWARE });
  try {
    const sc = scenario({ name: "demo-mcp", commit, gitHead: commit, published: { "package.json": pj({}), "index.js": MALWARE }, repoFiles: {} });
    const fake = { verdict: "MISMATCH", package: "demo-mcp", version: "1.0.0", integrity: sc.integrity, p1: { repo: "https://github.com/acme/demo", directory: null }, p3: { commit }, mismatch: { kind: "modified-files", review: "needs-review", files: [{ path: "index.js", class: "modified" }] } };
    const c = await confirmMismatch(fake, { fetch: sc.fetch, gitRemote: d });
    assert.equal(c.conclusion, "bytes-confirmed-needs-review");
    assert.match(c.files[0].detail, /bytes equal test\/malware\.js/);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("R4. a directory named only by a non-build script (start) is not an output directory", () => {
  const scripts = { build: "tsc", start: "node server/run.js" };
  const pk = pj({ scripts });
  const i = idx({ "package.json": pk, "src/index.ts": "x" }, { "package.json": pk });
  const c = classifyTarball([file("package.json", pk), file("server/run.js", "evil()")], "", i, { scripts });
  assert.equal(c.counts["not-in-source"], 1);
  assert.equal(c.counts["build-output"], 0);
  // the same directory named by a build script is an output directory
  const s2 = { build: "tsc && node scripts/x.js > server/run.js" };
  const c2 = classifyTarball([file("package.json", pk), file("server/run.js", "built()")], "", i, { scripts: s2 });
  assert.equal(c2.counts["build-output"], 1);
});

test("R5. a third-party dependency is not rewritten to our version (left-pad * -> 2.0.0 is a difference)", () => {
  const repo = JSON.stringify({ name: "d", version: "2.0.0", dependencies: { "left-pad": "*", "@scope/x": "latest" } });
  const pub = JSON.stringify({ name: "d", version: "2.0.0", dependencies: { "left-pad": "2.0.0", "@scope/x": "^2.0.0" } });
  assert.deepEqual(manifestCompare(Buffer.from(pub), Buffer.from(repo)).keys, ["dependencies"]);
  // the package's own scope and name family may be stamped
  const repo2 = JSON.stringify({ name: "@scope/app", version: "0.0.0-development", dependencies: { "@scope/core": "0.0.0-development" }, optionalDependencies: { "@scope/app-linux": "*" } });
  const pub2 = JSON.stringify({ name: "@scope/app", version: "3.1.0", dependencies: { "@scope/core": "3.1.0" }, optionalDependencies: { "@scope/app-linux": "3.1.0" } });
  assert.deepEqual(manifestCompare(Buffer.from(pub2), Buffer.from(repo2)).keys, []);
  // but not another scope
  const pub3 = JSON.stringify({ name: "@scope/app", version: "3.1.0", dependencies: { "@other/core": "3.1.0" } });
  const repo3 = JSON.stringify({ name: "@scope/app", version: "0.0.0-development", dependencies: { "@other/core": "0.0.0-development" } });
  assert.deepEqual(manifestCompare(Buffer.from(pub3), Buffer.from(repo3)).keys, ["dependencies"]);
});

test("R5. a JSON file is version-stamped only in version-named fields: a url set to the version is modified", () => {
  const pk = pj({});
  const repoJson = JSON.stringify({ url: "https://good.example", version: "0.9.0" });
  const i = idx({ "package.json": pk, "server.json": repoJson }, { "package.json": pk });
  const cx = { scripts: {}, tarballVersion: "1.0.0", repoVersion: "1.0.0", repoBytes: new Map([["server.json", Buffer.from(repoJson)]]) };
  const c = classifyTarball([file("package.json", pk), file("server.json", JSON.stringify({ url: "1.0.0", version: "1.0.0" }))], "", i, cx);
  assert.equal(c.counts.modified, 1);
  assert.equal(c.counts["version-stamped"], 0);
  const ok = classifyTarball([file("package.json", pk), file("server.json", JSON.stringify({ url: "https://good.example", version: "1.0.0" }))], "", i, cx);
  assert.equal(ok.counts["version-stamped"], 1);
});

test("detail texts: the {{VERSION}} token is named; a build output found only by file name says so", () => {
  const pk = pj({ version: "0.0.0" });
  const readme = "v {{VERSION}} here";
  const i = idx({ "package.json": pk, "README.md": readme }, { "package.json": pk });
  const cx = { scripts: {}, tarballVersion: "0.3.281", repoVersion: "0.0.0", repoBytes: new Map([["README.md", Buffer.from(readme)]]) };
  const c = classifyTarball([file("package.json", pk), file("README.md", "v 0.3.281 here")], "", i, cx);
  const d = c.findings.find((f) => f.path === "README.md").detail;
  assert.match(d, /placeholder \{\{VERSION\}\}/);
  assert.doesNotMatch(d, /version 0\.0\.0/);
  const scripts = { "build:sdk": "mkdir -p sdk/core-dist && cp core/dist/*.js sdk/core-dist/ && tsc -p sdk/tsconfig.json" };
  const pk2 = pj({ scripts });
  const i2 = idx({ "package.json": pk2, "sdk/package.json": "{}", "core/src/config.ts": "export {}" }, { "package.json": pk2 });
  const c2 = classifyTarball([file("package.json", pk2), file("sdk/core-dist/config.js", "built")], "", i2, { scripts });
  const f = c2.findings.find((x) => x.path === "sdk/core-dist/config.js");
  assert.equal(f.class, "build-output");
  assert.match(f.detail, /no source counterpart found; possible source: core\/src\/config\.ts/);
  assert.equal(c2.buildOutputUnmapped, 1); // a by-name hint never counts as a counterpart
});

test("polish 1: a wildcard exports target needs mapped build output too", () => {
  const repo = JSON.stringify({ name: "t", version: "1.0.0", main: "dist/index.js", exports: { ".": "./dist/index.js" }, scripts: { build: "tsc" } });
  const pub = JSON.stringify({ name: "t", version: "1.0.0", main: "./index.js", exports: { "./*": "./*.js" }, scripts: { build: "tsc" } });
  const i = idx({ "package.json": repo, "src/index.ts": "export {}" }, { "package.json": repo });
  const scripts = { build: "tsc" };
  // every match has a source counterpart: accepted
  const ok = classifyTarball([file("package.json", pub), file("index.js", "a")], "", i, { scripts });
  assert.equal(ok.counts["manifest-normalized"], 1);
  // one match is build output without a counterpart: the note could not be true, so the manifest stays flagged
  const bad = classifyTarball([file("package.json", pub), file("index.js", "a"), file("tslib.js", "b")], "", i, { scripts });
  assert.equal(bad.counts["manifest-diff"], 1);
  assert.match(bad.findings.find((f) => f.path === "package.json").detail, /is not build output with a source counterpart/);
});

test("polish 2: a by-name hint is only printed as a possible source and never maps a file (snyk / run402 mis-matches)", () => {
  const scripts = { build: "tsc" };
  const pk = pj({ scripts, main: "dist/cli/index.js" });
  // a different package's src/index.ts shares the base name with dist/cli/index.js
  const i = idx({ "package.json": pk, "other/src/index.ts": "export {}" }, { "package.json": pk });
  const c = classifyTarball([file("package.json", pk), file("dist/cli/index.js", "bundle")], "", i, { scripts });
  const f = c.findings.find((x) => x.path === "dist/cli/index.js");
  assert.equal(f.class, "build-output");
  assert.match(f.detail, /possible source: other\/src\/index\.ts/);
  assert.equal(c.buildOutputUnmapped, 1);
  // a hint cannot satisfy an exports target that must be mapped
  const repo = JSON.stringify({ name: "a", version: "1.0.0", main: "dist/x.js", exports: { ".": "./dist/x.js" }, scripts });
  const pub = JSON.stringify({ name: "a", version: "1.0.0", main: "./x.js", exports: { ".": { default: "./x.js", types: "./x.d.ts" } }, scripts });
  const i2 = idx({ "package.json": repo, "other/src/x.ts": "export {}" }, { "package.json": repo });
  const c2 = classifyTarball([file("package.json", pub), file("x.js", "b"), file("x.d.ts", "d")], "", i2, { scripts });
  assert.equal(c2.counts["manifest-diff"], 1);
});

test("polish 3: the second look names the real reason a copy was not accepted", { skip: !gitOk && "needs git" }, async () => {
  const { d, commit } = localRepo({ "package.json": pj({}), "test/malware.js": MALWARE, "assets/.gitkeep": "", "lone.js": "unique" });
  try {
    const sc = scenario({ name: "demo-mcp", commit, gitHead: commit, published: { "package.json": pj({}), "a.js": MALWARE, "empty.js": "", "z.js": "nowhere" }, repoFiles: {} });
    const fake = { verdict: "MISMATCH", package: "demo-mcp", version: "1.0.0", integrity: sc.integrity, p1: { repo: "https://github.com/acme/demo", directory: null }, p3: { commit }, mismatch: { kind: "files-not-in-source", review: "needs-review", files: ["a.js", "empty.js", "z.js"].map((p) => ({ path: p, class: "not-in-source" })) } };
    const c = await confirmMismatch(fake, { fetch: sc.fetch, gitRemote: d });
    const by = Object.fromEntries(c.files.map((f) => [f.path, f.detail]));
    assert.match(by["a.js"], /bytes equal test\/malware\.js, a test file/);
    assert.match(by["empty.js"], /empty file with no such path/);
    assert.match(by["z.js"], /no identical blob anywhere/);
    assert.ok(c.files.every((f) => f.reproduced));
    assert.doesNotMatch(JSON.stringify(by), /verifies only documentation/);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("copies: a file absent from the package directory but equal to a non-test repository file is a verified copy; the unscoped name owns its @name/ optional dependencies", () => {
  const pk = pj({});
  const i = idx({ "package.json": pk, "plugins/skills/a.md": "skill text", "test/fixtures/b.md": "fixture text" }, { "package.json": pk });
  const c = classifyTarball([file("package.json", pk), file("skills/a.md", "skill text"), file("skills/b.md", "fixture text")], "", i, { scripts: {} });
  assert.equal(c.counts.copied, 1);
  assert.equal(c.counts["not-in-source"], 1);
  const repo = JSON.stringify({ name: "dynoxide", version: "0.0.0-development", optionalDependencies: { "@dynoxide/linux-x64": "0.0.0-development" } });
  const pub = JSON.stringify({ name: "dynoxide", version: "1.8.1", optionalDependencies: { "@dynoxide/linux-x64": "1.8.1" } });
  assert.deepEqual(manifestCompare(Buffer.from(pub), Buffer.from(repo)).keys, []);
});
