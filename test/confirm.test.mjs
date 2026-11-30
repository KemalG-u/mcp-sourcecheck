// second verification through git, against a local repository (no network)
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check } from "../dist/check.js";
import { applyConfirmation, confirmMismatch } from "../dist/confirm.js";
import { pj, scenario } from "./helpers.mjs";

const gitOk = spawnSync("git", ["--version"]).status === 0;

test("confirm: a flagged README difference reproduces through git; an archive-only difference does not", { skip: !gitOk && "needs git" }, async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "msc-git-"));
  try {
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e" };
    const g = (...a) => execFileSync("git", a, { cwd: d, encoding: "utf8", env });
    g("init", "-q");
    fs.writeFileSync(path.join(d, "package.json"), pj({}));
    fs.writeFileSync(path.join(d, "README.md"), "line\n");
    g("add", ".");
    g("commit", "-q", "-m", "c");
    const commit = g("rev-parse", "HEAD").trim();
    g("config", "uploadpack.allowReachableSHA1InWant", "true");

    const files = { "package.json": pj({}), "README.md": "line\n" };
    const sc = scenario({ name: "demo-mcp", commit, gitHead: commit, published: { ...files, "README.md": "line\nEXTRA\n" }, repoFiles: files });
    const r = await check("demo-mcp@1.0.0", { fetch: sc.fetch });
    assert.equal(r.verdict, "MISMATCH");
    const c = await confirmMismatch(r, { fetch: sc.fetch, gitRemote: d });
    assert.equal(c.conclusion, "bytes-confirmed-needs-review");
    assert.equal(c.files[0].reproduced, true);
    assert.equal(c.tarballStable, true);

    // the codeload archive disagrees with git (as with export-subst) while the tarball equals git: not reproduced
    const sc2 = scenario({ name: "demo-mcp", commit, gitHead: commit, published: files, repoFiles: { ...files, "README.md": "other\n" } });
    const r2 = await check("demo-mcp@1.0.0", { fetch: sc2.fetch });
    assert.equal(r2.verdict, "MISMATCH");
    const c2 = await confirmMismatch(r2, { fetch: sc2.fetch, gitRemote: d });
    assert.equal(c2.conclusion, "not-reproduced");
    const dismissed = applyConfirmation(r2, c2);
    assert.equal(dismissed.verdict, "SOURCE-MATCH");
    assert.ok(dismissed.dismissedMismatch);
    assert.equal(applyConfirmation(r, c).verdict, "MISMATCH");
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});
