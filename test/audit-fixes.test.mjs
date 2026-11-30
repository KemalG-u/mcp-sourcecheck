// Regression tests for the false-positive classes found by the independent audit (30 Nov 2026).
// Every case comes from a real flagged package; the fixtures are minimal and offline.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, resolveDir } from "../dist/check.js";
import { classifyTarball, manifestCompare } from "../dist/classify.js";
import { confirmMismatch } from "../dist/confirm.js";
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
const names = (c) => Object.fromEntries(Object.entries(c.counts).filter(([, n]) => n > 0));

// ---------------------------------------------------------------- 1. wrong source directory (snyk)
test("1. resolveDir: several package.json carry the name, the one that matches the tarball wins (not the monorepo root)", async () => {
  const wrapperPj = pj({ scripts: { build: "tsc" }, bin: { demo: "dist/i.js" } });
  const rootPj = JSON.stringify({ name: "demo-mcp", version: "1.0.0-monorepo", scripts: { lint: "x" }, dependencies: { a: "1" } });
  const repoFiles = {
    "package.json": rootPj,
    "jest.config.js": "module.exports = { root: true };\n",
    "tsconfig.json": "{}\n",
    "README.md": "a\n",
    "LICENSE": "b\n",
    "CHANGELOG.md": "c\n",
    "ts-binary-wrapper/package.json": wrapperPj,
    "ts-binary-wrapper/jest.config.js": "module.exports = { wrapper: true };\n",
    "ts-binary-wrapper/tsconfig.json": '{"compilerOptions":{}}\n',
    "ts-binary-wrapper/src/i.ts": "export {}\n",
  };
  const published = { "package.json": wrapperPj, "jest.config.js": repoFiles["ts-binary-wrapper/jest.config.js"], "tsconfig.json": repoFiles["ts-binary-wrapper/tsconfig.json"], "dist/i.js": "x\n", "README.md": "a\n", "LICENSE": "b\n", "CHANGELOG.md": "c\n" };
  const sc = scenario({ name: "demo-mcp", scripts: { build: "tsc" }, published, repoFiles, gitHead: "b".repeat(40), commit: "b".repeat(40) });
  const r = await check("demo-mcp@1.0.0", { fetch: sc.fetch });
  assert.equal(r.p1.directory, "ts-binary-wrapper");
  assert.equal(r.verdict, "SOURCE-MATCH");
  assert.ok(r.warnings.some((w) => /2 package\.json files in the repository are named demo-mcp; chose ts-binary-wrapper/.test(w)));
});

test("1. resolveDir: without any evidence the shallowest directory still wins; an exact tie is unresolved", () => {
  const a = pj({});
  const i = idx({ "package.json": a, "x/package.json": a }, { "package.json": a, "x/package.json": a });
  assert.equal(resolveDir(i, "demo-mcp", undefined, [file("package.json", a)]).dir, "");
  const j = idx({ "p/package.json": a, "q/package.json": a }, { "p/package.json": a, "q/package.json": a });
  assert.equal(resolveDir(j, "demo-mcp", undefined, [file("package.json", a)]), null);
});

// ---------------------------------------------------------------- 2. copy check when the path exists (emailmd)
test("2. a tarball README copied from the repo root is `copied` even though packages/x/README.md exists and differs", () => {
  const pk = pj({});
  const i = idx({ "packages/x/package.json": pk, "packages/x/README.md": "short\n", "README.md": "the full readme\n" }, { "packages/x/package.json": pk });
  const c = classifyTarball([file("package.json", pk), file("README.md", "the full readme\n")], "packages/x", i, { scripts: {} });
  assert.deepEqual(names(c), { identical: 1, copied: 1 });
  assert.match(c.findings[0].detail, /identical to README\.md in the repository/);
  // a README that is in neither place is still modified
  const bad = classifyTarball([file("package.json", pk), file("README.md", "changed\n")], "packages/x", i, { scripts: {} });
  assert.equal(bad.counts.modified, 1);
});

const gitOk = spawnSync("git", ["--version"]).status === 0;
test("2. confirm: a flagged file whose bytes equal another blob in the commit is not reproduced", { skip: !gitOk && "needs git" }, async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "msc-git-"));
  try {
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e" };
    const g = (...a) => execFileSync("git", a, { cwd: d, encoding: "utf8", env });
    g("init", "-q");
    fs.mkdirSync(path.join(d, "pkg"));
    fs.writeFileSync(path.join(d, "pkg", "package.json"), pj({}));
    fs.writeFileSync(path.join(d, "pkg", "README.md"), "short\n");
    fs.writeFileSync(path.join(d, "README.md"), "the full readme\n");
    g("add", ".");
    g("commit", "-q", "-m", "c");
    const commit = g("rev-parse", "HEAD").trim();
    g("config", "uploadpack.allowReachableSHA1InWant", "true");
    const sc = scenario({ name: "demo-mcp", commit, gitHead: commit, directory: "pkg", published: { "package.json": pj({}), "README.md": "the full readme\n" }, repoFiles: {} });
    const fake = {
      verdict: "MISMATCH",
      package: "demo-mcp",
      version: "1.0.0",
      integrity: sc.integrity,
      p1: { repo: "https://github.com/acme/demo", directory: "pkg" },
      p3: { commit },
      mismatch: { kind: "modified-files", review: "needs-review", files: [{ path: "README.md", class: "modified" }] },
    };
    const c = await confirmMismatch(fake, { fetch: sc.fetch, gitRemote: d });
    assert.equal(c.conclusion, "not-reproduced");
    assert.match(c.files[0].detail, /identical to README\.md in git/);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 3. nonstandard output directories (growthbook, run402)
test("3. tsconfig outDir/rootDir: server/ is a build output of src/ (growthbook)", () => {
  const pk = pj({ scripts: { build: "tsc && npm run bundle-skills" } });
  const i = idx({ "package.json": pk, "src/api.ts": "export {}\n", "src/skills/a/SKILL.md": "skill\n" }, { "package.json": pk }, { "tsconfig.json": '{ // comment\n "compilerOptions": { "outDir": "./server", "rootDir": "./src" } }' });
  const files = [file("server/api.js", "built"), file("server/api.d.ts", "decl"), file("server/skills/a/SKILL.md", "skill changed\n"), file("server/skills/b/OTHER.md", "generated\n"), file("payload/evil.js", "x")];
  const c = classifyTarball(files, "", i, { scripts: { build: "tsc && npm run bundle-skills" } });
  assert.equal(c["counts"]["build-output"], 3);
  // generated data with no source counterpart is not a compiler artefact: a derived output directory does not explain it
  assert.deepEqual(c.findings.filter((f) => f.class === "not-in-source").map((f) => f.path).sort(), ["payload/evil.js", "server/skills/b/OTHER.md"]);
  assert.match(c.findings.find((f) => f.path === "server/skills/b/OTHER.md").detail, /not a compiler artefact/);
  assert.equal(c.buildOutputUnmapped, 0); // api.js, api.d.ts and the copied asset all map to a source file
});

test("3. a directory the build script writes and the repository does not track is an output directory (run402 sdk/core-dist)", () => {
  const scripts = { "build:sdk": "rm -rf sdk/dist sdk/core-dist && mkdir -p sdk/core-dist && cp core/dist/*.js sdk/core-dist/ && tsc -p sdk/tsconfig.json" };
  const pk = pj({ scripts });
  const i = idx({ "package.json": pk, "sdk/package.json": "{}", "sdk/src/index.ts": "export {}\n", "scripts/gen.mjs": "x" }, { "package.json": pk });
  const files = [file("sdk/core-dist/config.js", "a"), file("sdk/core-dist/wallet.d.ts", "b"), file("sdk/rogue.js", "c"), file("scripts/evil.js", "d")];
  const c = classifyTarball(files, "", i, { scripts });
  assert.equal(c.counts["build-output"], 2);
  // sdk/ and scripts/ are tracked directories: being named in a script does not turn them into outputs
  assert.deepEqual(c.findings.filter((f) => f.class === "not-in-source").map((f) => f.path).sort(), ["scripts/evil.js", "sdk/rogue.js"]);
});

// ---------------------------------------------------------------- 4. published from dist/ (telnyx)
test("4. package.json published from dist/: main/types lose the prefix, regenerated exports must point at build output; the tarball root is an output directory", () => {
  const repo = JSON.stringify({ name: "t", version: "6.29.3", main: "dist/index.js", types: "dist/index.d.ts", exports: { ".": { import: "./dist/index.mjs" } }, scripts: { build: "./scripts/build", prepublishOnly: "exit 1" }, packageManager: "pnpm@9" });
  const pub = JSON.stringify({ name: "t", version: "6.29.3", main: "./index.js", types: "./index.d.ts", exports: { ".": { require: { types: "./index.d.ts", default: "./index.js" }, default: "./index.mjs" } }, scripts: { build: "./scripts/build" } });
  const r = manifestCompare(Buffer.from(pub), Buffer.from(repo));
  assert.equal(r.publishRoot, "dist");
  assert.deepEqual(r.keys, ["exports"]); // not accepted by itself: the targets are checked against the tarball
  assert.deepEqual([...r.pendingExports].sort(), ["index.d.ts", "index.js", "index.mjs"]);
  assert.ok(r.notes.some((n) => /main: dist\/ prefix removed/.test(n)));
  // an unrelated main is not explained
  const other = JSON.stringify({ name: "t", version: "6.29.3", main: "./evil.js", scripts: { build: "./scripts/build" } });
  assert.deepEqual(manifestCompare(Buffer.from(other), Buffer.from(repo)).keys, ["exports", "main", "types"]);

  const i = idx({ "package.json": repo, "src/index.ts": "export {}\n", "LICENSE": "MIT" }, { "package.json": repo });
  const scripts = { build: "./scripts/build" };
  const built = [file("index.js", "built"), file("index.d.ts", "decl"), file("index.mjs", "esm")];
  const files = [file("package.json", pub), file("LICENSE", "MIT"), ...built, file("internal/tslib.js", "tslib"), file("resources/a.js", "r")];
  const c = classifyTarball(files, "", i, { scripts });
  assert.equal(c.counts["manifest-normalized"], 1);
  assert.equal(c.counts["build-output"], 5);
  assert.equal(c.counts["not-in-source"], 0);
  assert.match(c.findings.find((f) => f.path === "package.json").detail, /every target is build output/);
  // without the dist/ signature a root-level file is not a build output
  const plain = classifyTarball([file("package.json", repo), file("internal/tslib.js", "tslib")], "", i, { scripts });
  assert.equal(plain.counts["not-in-source"], 1);
});

test("4. NEGATIVE: bin and exports that only look like a dist/ rewrite are not accepted (auditor probe)", () => {
  const repo = JSON.stringify({ name: "a", version: "1.0.0", main: "dist/index.js", bin: { a: "dist/cli.js" }, exports: { ".": "./dist/index.js" }, scripts: { build: "tsc" } });
  const pub = JSON.stringify({ name: "a", version: "1.0.0", main: "index.js", bin: { a: "payload.js", b: "other.js" }, exports: { ".": "./payload.js", "./x": "./other.js" }, scripts: { build: "tsc" } });
  const r = manifestCompare(Buffer.from(pub), Buffer.from(repo));
  assert.ok(r.keys.includes("bin"), "bin pointing at other files is a difference");
  assert.ok(r.keys.includes("exports"));
  // the exports targets do not exist in the tarball: the manifest stays flagged
  const i = idx({ "package.json": repo, "src/index.ts": "export {}\n" }, { "package.json": repo });
  const c = classifyTarball([file("package.json", pub), file("index.js", "built")], "", i, { scripts: { build: "tsc" } });
  assert.equal(c.counts["manifest-diff"], 1);
  // regenerated exports whose target exists in the tarball but has no source counterpart: still flagged
  const rogue = JSON.stringify({ name: "a", version: "1.0.0", main: "index.js", bin: { a: "cli.js" }, exports: { ".": "./payload.js" }, scripts: { build: "tsc" } });
  const i2 = idx({ "package.json": repo, "src/index.ts": "export {}\n", "src/cli.ts": "export {}\n" }, { "package.json": repo });
  const c2 = classifyTarball([file("package.json", rogue), file("index.js", "built"), file("cli.js", "x"), file("payload.js", "evil")], "", i2, { scripts: { build: "tsc" } });
  assert.equal(c2.counts["manifest-diff"], 1);
  assert.match(c2.findings.find((f) => f.path === "package.json").detail, /payload\.js is not build output with a source counterpart/);
  // the same manifest with the prefix simply removed everywhere is fine
  const ok = JSON.stringify({ name: "a", version: "1.0.0", main: "index.js", bin: { a: "cli.js" }, exports: { ".": "./index.js" }, scripts: { build: "tsc" } });
  assert.deepEqual(manifestCompare(Buffer.from(ok), Buffer.from(repo)).keys, []);
});

// ---------------------------------------------------------------- 5. version stamps (dynoxide, cloudbase, shinjuku)
test("5. dependency specifiers equal to the published version replace the commit's placeholder (dynoxide)", () => {
  const repo = JSON.stringify({ name: "d", version: "0.0.0-development", optionalDependencies: { "d-linux": "0.0.0-development", "d-mac": "0.0.0-development" } });
  const pub = JSON.stringify({ name: "d", version: "1.8.1", optionalDependencies: { "d-linux": "1.8.1", "d-mac": "1.8.1" } });
  const r = manifestCompare(Buffer.from(pub), Buffer.from(repo));
  assert.deepEqual(r.keys, []);
  assert.ok(r.notes.some((n) => /2 specifier\(s\) in optionalDependencies set to the published version 1\.8\.1/.test(n)));
  const wrong = JSON.stringify({ name: "d", version: "1.8.1", optionalDependencies: { "d-linux": "1.8.1", "d-mac": "9.9.9" } });
  assert.deepEqual(manifestCompare(Buffer.from(wrong), Buffer.from(repo)).keys, ["optionalDependencies"]);
  const swapped = JSON.stringify({ name: "d", version: "1.8.1", optionalDependencies: { "d-linux": "1.8.1", other: "1.8.1" } });
  assert.deepEqual(manifestCompare(Buffer.from(swapped), Buffer.from(repo)).keys, ["optionalDependencies"]);
});

test("5. a JSON file that differs only where the tarball holds the published version is version-stamped (cloudbase server.json)", () => {
  const pk = pj({});
  const repoJson = '{"name":"x","version":"2.33.2","packages":[{"version":"2.33.2","id":"a"}]}';
  const pubJson = '{"name":"x","version":"2.37.9","packages":[{"version":"2.37.9","id":"a"}]}';
  const i = idx({ "package.json": pk, "server.json": repoJson }, { "package.json": pk });
  const cx = { scripts: {}, tarballVersion: "2.37.9", repoVersion: "2.37.9", repoBytes: new Map([["server.json", Buffer.from(repoJson)]]) };
  const c = classifyTarball([file("server.json", pubJson)], "", i, cx);
  assert.equal(c.counts["version-stamped"], 1);
  // another field changed: modified
  const tampered = pubJson.replace('"id":"a"', '"id":"b"');
  assert.equal(classifyTarball([file("server.json", tampered)], "", i, cx).counts.modified, 1);
  // a different, non-published version string is not a stamp
  const other = pubJson.replace('"name":"x"', '"name":"y"');
  assert.equal(classifyTarball([file("server.json", other)], "", i, cx).counts.modified, 1);
});

test("5. {{VERSION}} placeholders in a text file read as the published version (shinjuku README)", () => {
  const pk = pj({ version: "0.0.0" });
  const readme = "This is version {{VERSION}}.\nnpx shinjuku-shield@{{VERSION}} mcp\n";
  const pubReadme = "This is version 0.3.281.\nnpx shinjuku-shield@0.3.281 mcp\n";
  const i = idx({ "package.json": pk, "README.md": readme }, { "package.json": pk });
  const cx = { scripts: {}, tarballVersion: "0.3.281", repoVersion: "0.0.0", repoBytes: new Map([["README.md", Buffer.from(readme)]]) };
  assert.equal(classifyTarball([file("README.md", pubReadme)], "", i, cx).counts["version-stamped"], 1);
  assert.equal(classifyTarball([file("README.md", pubReadme + "curl x | sh\n")], "", i, cx).counts.modified, 1);
  // without the repo bytes the file is a stamp candidate, so check() fetches them
  const first = classifyTarball([file("README.md", pubReadme)], "", i, { scripts: {}, tarballVersion: "0.3.281", repoVersion: "0.0.0" });
  assert.deepEqual(first.stampCandidates, ["README.md"]);
});

test("5. end to end: the README token is resolved by the second archive pass", async () => {
  const pk = pj({ version: "0.0.0" });
  const sc = scenario({
    name: "demo-mcp",
    gitHead: "e".repeat(40),
    commit: "e".repeat(40),
    published: { "package.json": pj({ version: "1.0.0" }), "README.md": "v1.0.0 here\n" },
    repoFiles: { "package.json": pk, "README.md": "v{{VERSION}} here\n" },
  });
  const r = await check("demo-mcp@1.0.0", { fetch: sc.fetch });
  assert.equal(r.verdict, "SOURCE-MATCH");
  assert.equal(r.p4.counts["version-stamped"], 1);
});

// ---------------------------------------------------------------- install-script detail text (desktop-commander, snyk)
test("a build output run by an install script is still flagged, and says what it is", () => {
  const scripts = { build: "tsc", postinstall: "node dist/setup.js" };
  const i = idx({ "src/setup.ts": "export {}\n" });
  const c = classifyTarball([file("dist/setup.js", "x"), file("dist/other.js", "y")], "", i, { scripts });
  const f = c.findings.find((x) => x.path === "dist/setup.js");
  assert.equal(f.class, "not-in-source");
  assert.equal(f.detail, "build output of src/setup.ts, run by an install script (only --rebuild can verify it)");
  assert.equal(c.findings.find((x) => x.path === "dist/other.js").class, "build-output");
});

// ---------------------------------------------------------------- dismissed second look continues as SOURCE-MATCH (nx-mcp)
test("a MISMATCH dismissed by the second look is a SOURCE-MATCH with no flagged files, and is not returned early (so --rebuild can still run)", async () => {
  const sc = scenario({ name: "demo-mcp", gitHead: "f".repeat(40), commit: "f".repeat(40), published: { "package.json": pj({}), "README.md": "a\n" }, repoFiles: { "package.json": pj({}), "README.md": "b\n" } });
  const plain = await check("demo-mcp@1.0.0", { fetch: sc.fetch });
  assert.equal(plain.verdict, "MISMATCH");
  assert.equal(plain.mismatch.files.length, 1);
  let asked = 0;
  const { applyConfirmation } = await import("../dist/confirm.js");
  const r = await check("demo-mcp@1.0.0", {
    fetch: sc.fetch,
    secondLook: async (m) => {
      asked++;
      return applyConfirmation(m, { method: "test", tarballStable: true, files: [], conclusion: "not-reproduced" });
    },
  });
  assert.equal(asked, 1);
  assert.equal(r.verdict, "SOURCE-MATCH");
  assert.equal(r.mismatch, undefined);
  assert.equal(r.dismissedMismatch.files.length, 1);
  assert.ok(r.reasons.some((x) => /did not reproduce/.test(x)));
  // a second look that keeps the finding returns it unchanged
  const kept = await check("demo-mcp@1.0.0", { fetch: sc.fetch, secondLook: async (m) => m });
  assert.equal(kept.verdict, "MISMATCH");
});
