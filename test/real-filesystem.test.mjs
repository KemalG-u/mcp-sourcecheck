// Recorded real responses (2026-11-30) for @modelcontextprotocol/server-filesystem@2.4.1: registry manifest (gitHead null),
// SLSA attestation, tarball and the codeload archive of the attested commit.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check } from "../dist/check.js";
import { dirFixtureFetcher, readAll } from "../dist/net.js";
import { bufferStream, gunzipStream, tarEntries } from "../dist/tar.js";
import { makeTgz } from "./helpers.mjs";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "real-filesystem");
const real = dirFixtureFetcher(dir);
const SPEC = "@modelcontextprotocol/server-filesystem@2.4.1";
const CODELOAD = "https://codeload.github.com/modelcontextprotocol/servers/tar.gz/b502fd9fc711de7285977396db3b8a732d1c9f64";

test("real data: gitHead is empty, attestation gives the commit, monorepo directory is detected", async () => {
  const r = await check(SPEC, { fetch: real });
  assert.equal(r.verdict, "SOURCE-MATCH");
  assert.equal(r.p3.basis, "attestation");
  assert.equal(r.p3.commit, "b502fd9fc711de7285977396db3b8a732d1c9f64");
  assert.equal(r.p3.offered.gitHead, null);
  assert.equal(r.p2.subjectDigestMatches, true);
  assert.equal(r.p1.directory, "src/filesystem");
  assert.equal(r.p1.directorySource, "detected");
  assert.equal(r.p4.total, 14);
  assert.equal(r.p4.counts.identical, 2);
  assert.equal(r.p4.counts["build-output"], 12);
  assert.equal(r.p4.counts["not-in-source"], 0);
});

// serve the real data, but swap one response
function swap(url, fn) {
  return async (u, o) => {
    const res = await real(u, o);
    if (u !== url) return res;
    const body = await readAll(res);
    const out = await fn(body);
    return { ...res, body: bufferStream(out) };
  };
}

test("real data: README changed in the source archive -> MISMATCH needs-review", async () => {
  const f = swap(CODELOAD, async (gz) => {
    const entries = [];
    for await (const e of tarEntries(gunzipStream(bufferStream(gz)), { keep: () => true })) {
      if (e.type !== "file") continue;
      entries.push({ path: e.path, data: e.path.endsWith("src/filesystem/README.md") ? Buffer.concat([e.data, Buffer.from("tampered\n")]) : e.data });
    }
    return makeTgz(entries);
  });
  const r = await check(SPEC, { fetch: f });
  assert.equal(r.verdict, "MISMATCH");
  assert.equal(r.mismatch.kind, "modified-files");
  assert.deepEqual(r.mismatch.files.map((x) => x.path), ["README.md"]);
});

test("real data: tarball bytes changed -> attestation digest no longer matches", async () => {
  const URL = "https://registry.npmjs.org/@modelcontextprotocol/server-filesystem/-/server-filesystem-2.4.1.tgz";
  const f = swap(URL, async (b) => { const c = Buffer.from(b); c[c.length - 10] ^= 1; return c; });
  const r = await check(SPEC, { fetch: f });
  assert.equal(r.verdict, "MISMATCH");
  assert.ok(["integrity-mismatch", "attestation-digest-mismatch"].includes(r.mismatch.kind));
});

test("real data: --offline proof, an unrecorded URL is refused", async () => {
  await assert.rejects(check("left-pad@1.3.0", { fetch: real }), /offline fixture has no response/);
});
