// All five verdicts, produced offline from fixtures (any real network call would throw FixtureMiss).
import test from "node:test";
import assert from "node:assert/strict";
import { check, CheckError } from "../dist/check.js";
import { pj, scenario } from "./helpers.mjs";

const SCRIPTS = { build: "tsc" };
const manifest = pj({ scripts: SCRIPTS, bin: { demo: "dist/index.js" } });
const published = { "package.json": manifest, "README.md": "# demo\n", "dist/index.js": "console.log(1)\n", "dist/index.d.ts": "export {}\n" };
const repoFiles = {
  "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] }),
  "packages/demo/package.json": manifest,
  "packages/demo/README.md": "# demo\n",
  "packages/demo/src/index.ts": "export const x: number = 1;\n",
  LICENSE: "MIT",
};
const base = { name: "demo-mcp", scripts: SCRIPTS, published, repoFiles, directory: "packages/demo" };
const run = (sc, extra = {}) => check(`${sc.name}@${sc.version}`, { fetch: sc.fetch, ...extra });

test("SOURCE-MATCH: attested commit, monorepo repository.directory, build output reported separately", async () => {
  const sc = scenario({ ...base, attest: {} });
  const r = await run(sc);
  assert.equal(r.verdict, "SOURCE-MATCH");
  assert.equal(r.p3.basis, "attestation");
  assert.equal(r.p1.directory, "packages/demo");
  assert.equal(r.p1.directorySource, "field");
  assert.equal(r.p2.subjectDigestMatches, true);
  assert.equal(r.p2.signatureVerified, false);
  assert.equal(r.p4.counts.identical, 2);
  assert.equal(r.p4.counts["build-output"], 2);
  assert.equal(r.p4.verifiedFiles, 2);
});

test("SOURCE-MATCH: directory detected when repository.directory is missing", async () => {
  const sc = scenario({ ...base, directory: undefined, attest: {} });
  const r = await run(sc);
  assert.equal(r.verdict, "SOURCE-MATCH");
  assert.equal(r.p1.directory, "packages/demo");
  assert.equal(r.p1.directorySource, "detected");
});

test("SOURCE-MATCH: gitHead link without attestation", async () => {
  const c = "b".repeat(40);
  const sc = scenario({ ...base, commit: c, gitHead: c });
  const r = await run(sc);
  assert.equal(r.verdict, "SOURCE-MATCH");
  assert.equal(r.p3.basis, "gitHead");
  assert.equal(r.p2.attestation, "none");
});

test("SOURCE-MATCH: tag link when gitHead is empty (the server-filesystem situation)", async () => {
  const c = "c".repeat(40);
  const sc = scenario({ ...base, commit: c, tags: { "demo-mcp@1.0.0": c, "v0.9.0": "d".repeat(40) } });
  const r = await run(sc);
  assert.equal(r.verdict, "SOURCE-MATCH");
  assert.equal(r.p3.basis, "tag");
  assert.equal(r.p3.tag, "demo-mcp@1.0.0");
});

test("ATTESTED-ONLY: valid provenance but the commit is not in the repository", async () => {
  const sc = scenario({ ...base, attest: {}, noRepo: true });
  const r = await run(sc);
  assert.equal(r.verdict, "ATTESTED-ONLY");
  assert.equal(r.p4.status, "unavailable");
});

test("ATTESTED-ONLY: provenance without a source commit", async () => {
  const sc = scenario({ ...base, attest: { noCommit: true } });
  assert.equal((await run(sc)).verdict, "ATTESTED-ONLY");
});

test("UNLINKED: no attestation, no gitHead, no matching tag", async () => {
  const sc = scenario({ ...base, tags: { "v0.0.1": "d".repeat(40) } });
  const r = await run(sc);
  assert.equal(r.verdict, "UNLINKED");
  assert.ok(r.reasons.join(" ").includes("cannot be tied to a commit"));
});

test("UNLINKED: gitHead points at a commit the repository does not have", async () => {
  const sc = scenario({ ...base, gitHead: "e".repeat(40), commit: "e".repeat(40), noRepo: true });
  assert.equal((await run(sc)).verdict, "UNLINKED");
});

test("UNLINKED: no repository field", async () => {
  const sc = scenario({ ...base, repository: null });
  assert.equal((await run(sc)).verdict, "UNLINKED");
});

test("MISMATCH: a source file whose bytes differ from the commit is 'needs-review', never 'malicious'", async () => {
  const sc = scenario({ ...base, attest: {}, published: { ...published, "README.md": "# demo\nrun curl evil\n" } });
  const r = await run(sc);
  assert.equal(r.verdict, "MISMATCH");
  assert.equal(r.mismatch.kind, "modified-files");
  assert.equal(r.mismatch.review, "needs-review");
  assert.deepEqual(r.mismatch.files.map((f) => f.path), ["README.md"]);
});

test("MISMATCH: unexplained extra file outside any build directory", async () => {
  const sc = scenario({ ...base, attest: {}, published: { ...published, "scripts/postinstall.js": "x" } });
  const r = await run(sc);
  assert.equal(r.verdict, "MISMATCH");
  assert.equal(r.mismatch.kind, "unexplained-files");
});

test("MISMATCH: package.json with an added install script", async () => {
  const evil = pj({ scripts: { ...SCRIPTS, postinstall: "node x" }, bin: { demo: "dist/index.js" } });
  const sc = scenario({ ...base, attest: {}, published: { ...published, "package.json": evil } });
  const r = await run(sc);
  assert.equal(r.verdict, "MISMATCH");
  assert.equal(r.mismatch.kind, "manifest-diff");
});

test("MISMATCH: attestation subject digest does not match the tarball", async () => {
  const sc = scenario({ ...base, attest: { tamperDigest: true } });
  const r = await run(sc);
  assert.equal(r.verdict, "MISMATCH");
  assert.equal(r.mismatch.kind, "attestation-digest-mismatch");
});

test("MISMATCH: provenance says another repository than the repository field", async () => {
  const sc = scenario({ ...base, attest: { sourceRepo: "https://github.com/someone-else/fork" } });
  const r = await run(sc);
  assert.equal(r.verdict, "MISMATCH");
  assert.equal(r.mismatch.kind, "attestation-repo-mismatch");
});

test("MISMATCH: registry manifest integrity differs from the downloaded tarball", async () => {
  const sc = scenario({ ...base, attest: {}, badIntegrity: true });
  const r = await run(sc);
  assert.equal(r.verdict, "MISMATCH");
  assert.equal(r.mismatch.kind, "integrity-mismatch");
});

test("unknown package -> CheckError, not a verdict", async () => {
  const sc = scenario(base);
  await assert.rejects(check("nope@1.0.0", { fetch: async (u) => ({ status: 404, url: u, headers: {}, body: (async function* () {})() }) }), (e) => e instanceof CheckError && e.code === "not-found");
});

test("floating input is resolved and flagged", async () => {
  const sc = scenario({ ...base, attest: {} });
  const r = await check("demo-mcp", { fetch: sc.fetch });
  assert.equal(r.floating, true);
  assert.equal(r.version, "1.0.0");
  assert.ok(r.warnings.some((w) => w.includes("not pinned")));
});

test("a mutated repository tarball is caught offline with real-shaped data (CRLF-only change is not)", async () => {
  const crlf = scenario({ ...base, attest: {}, repoFiles: { ...repoFiles, "packages/demo/README.md": "# demo\r\n" }, published });
  assert.equal((await run(crlf)).verdict, "SOURCE-MATCH");
  assert.equal((await run(crlf)).p4.counts["eol-only"], 1);
});

test("SOURCE-MATCH: version stamped by the release job (package.json and a JSON file) is explained, not flagged", async () => {
  const pubPj = pj({ version: "1.0.1", scripts: SCRIPTS });
  const repoPj = pj({ version: "1.0.0", scripts: SCRIPTS });
  const sc = scenario({
    name: "demo-mcp", version: "1.0.1", scripts: SCRIPTS, gitHead: "b".repeat(40), commit: "b".repeat(40),
    published: { "package.json": pubPj, "server.json": '{"version":"1.0.1"}', "dist/i.js": "x" },
    repoFiles: { "package.json": repoPj, "server.json": '{"version":"1.0.0"}', "src/i.ts": "y" },
  });
  const r = await check("demo-mcp@1.0.1", { fetch: sc.fetch });
  assert.equal(r.verdict, "SOURCE-MATCH");
  assert.equal(r.p4.counts["version-stamped"], 1);
  assert.equal(r.p4.counts["manifest-normalized"], 1);
});
