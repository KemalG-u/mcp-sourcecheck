import test from "node:test";
import assert from "node:assert/strict";
import { bufferStream, gunzipStream, readPackedFiles, tarEntries } from "../dist/tar.js";
import { parsePktRefs, parseRepository, matchTag, tagCandidates } from "../dist/git.js";
import { makeTar, makeTgz, sha } from "./helpers.mjs";

test("tar: files, dirs, long pax paths, global pax comment, symlinks", async () => {
  const long = "package/" + "d/".repeat(60) + "file.txt";
  const globals = [];
  const tar = makeTar([{ path: "package/", type: "dir" }, { path: "package/a.txt", data: "hello" }, { path: long, data: "x".repeat(1000) }, { path: "package/l", type: "symlink", linkname: "a.txt" }], { global: { comment: "c".repeat(40) } });
  const got = [];
  for await (const e of tarEntries(bufferStream(tar), { keep: () => true, onGlobal: (g) => globals.push(g) })) got.push(e);
  assert.deepEqual(globals, [{ comment: "c".repeat(40) }]);
  assert.equal(got.length, 4);
  assert.equal(got[1].sha256, sha("hello"));
  assert.equal(got[1].data.toString(), "hello");
  assert.equal(got[2].path, long);
  assert.equal(got[2].size, 1000);
  assert.equal(got[3].type, "symlink");
});

test("tar: gzip round trip through readPackedFiles strips the first segment", async () => {
  const files = await readPackedFiles(makeTgz([{ path: "package/package.json", data: "{}" }, { path: "package/dist/a.js", data: "1" }]));
  assert.deepEqual(files.map((f) => f.path), ["package.json", "dist/a.js"]);
});

test("tar: corrupted header is rejected", async () => {
  const t = Buffer.from(makeTar([{ path: "a", data: "x" }]));
  t[10] ^= 0xff;
  await assert.rejects(async () => { for await (const _ of tarEntries(bufferStream(t))) { /* */ } }, /checksum/);
});

test("tar: stream larger than maxBytes aborts (zip-bomb guard)", async () => {
  const t = makeTar([{ path: "a", data: "x".repeat(100000) }]);
  await assert.rejects(async () => { for await (const _ of tarEntries(bufferStream(t), { maxBytes: 5000 })) { /* */ } }, /exceeds/);
});

test("repository field shapes", () => {
  const cases = [
    ["git+https://github.com/o/r.git", "o", "r"],
    ["github:o/r", "o", "r"],
    ["o/r", "o", "r"],
    ["git@github.com:o/r.git", "o", "r"],
    ["git://github.com/o/r.git", "o", "r"],
    ["ssh://git@github.com/o/r.git", "o", "r"],
    ["https://github.com/o/r/tree/main/pkg", "o", "r"],
  ];
  for (const [u, o, r] of cases) {
    const p = parseRepository(u);
    assert.equal(p?.host, "github.com", u);
    assert.equal(p?.owner, o, u);
    assert.equal(p?.repo, r, u);
  }
  const d = parseRepository({ type: "git", url: "git+https://github.com/o/r.git", directory: "./packages/x/" });
  assert.equal(d.directory, "packages/x");
  assert.equal(parseRepository({}), null);
  assert.equal(parseRepository("gitlab:o/r").host, "gitlab.com");
});

test("pkt-line refs: annotated tags use the peeled commit", () => {
  const line = (s) => Buffer.from((s.length + 5).toString(16).padStart(4, "0") + s + "\n");
  const buf = Buffer.concat([Buffer.from("001e# service=git-upload-pack\n0000"), line(`${"a".repeat(40)} refs/tags/v1.0.0\0caps`), line(`${"b".repeat(40)} refs/tags/v1.0.0^{}`), line(`${"c".repeat(40)} refs/tags/pkg@2.0.0`), line(`${"d".repeat(40)} refs/heads/main`), Buffer.from("0000")]);
  const refs = parsePktRefs(buf);
  assert.equal(refs.tags.get("v1.0.0"), "b".repeat(40));
  assert.equal(refs.tags.get("pkg@2.0.0"), "c".repeat(40));
  assert.equal(refs.tags.size, 2);
  assert.deepEqual(matchTag(refs, "pkg", "2.0.0"), { tag: "pkg@2.0.0", commit: "c".repeat(40) });
  assert.equal(matchTag(refs, "pkg", "9.9.9"), null);
  assert.ok(tagCandidates("@s/n", "1.0.0").includes("n@1.0.0"));
});

test("tag matching: two different commits are ambiguous, not guessed", () => {
  const refs = { tags: new Map([["v1.0.0", "a".repeat(40)], ["1.0.0", "b".repeat(40)]]) };
  assert.ok("ambiguous" in matchTag(refs, "x", "1.0.0"));
});
