// Second, independent verification of a MISMATCH: fresh tarball download + git fetch of the commit
// (instead of the codeload archive used by check). Never says "malicious": it only says whether the byte
// difference reproduces through a different path.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { CheckResult } from "./check.js";
import { acceptCopy, isTestPath, manifestDiff } from "./classify.js";
import { lfNormalize, parseRepository, sha } from "./git.js";
import { Fetcher } from "./net.js";
import { downloadTarball, fetchVersion } from "./npm.js";
import { readPackedFiles } from "./tar.js";

const exec = promisify(execFile);

export interface ConfirmFile {
  path: string;
  class: string;
  reproduced: boolean;
  detail: string;
}
export interface ConfirmResult {
  method: string;
  tarballStable: boolean | null;
  files: ConfirmFile[];
  conclusion: "bytes-confirmed-needs-review" | "not-reproduced" | "unconfirmed";
  note?: string;
}

const gitBlobSha1 = (b: Buffer) => createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");

export async function confirmMismatch(r: CheckResult, opts: { fetch: Fetcher; gitRemote?: string }): Promise<ConfirmResult> {
  const method = "fresh tarball download + `git fetch --depth 1` of the commit";
  if (r.verdict !== "MISMATCH" || !r.mismatch) return { method, tarballStable: null, files: [], conclusion: "unconfirmed", note: "not a MISMATCH" };
  const m = await fetchVersion(opts.fetch, r.package, r.version);
  if (!m) return { method, tarballStable: null, files: [], conclusion: "unconfirmed", note: "version no longer on registry" };
  const tb = await downloadTarball(opts.fetch, m.dist.tarball);
  const stable = tb.integrity === r.integrity;
  if (r.mismatch.kind === "integrity-mismatch" || r.mismatch.kind === "attestation-digest-mismatch" || r.mismatch.kind === "attestation-repo-mismatch") {
    return { method: "fresh registry fetch", tarballStable: stable, files: [], conclusion: stable ? "bytes-confirmed-needs-review" : "not-reproduced", note: stable ? "same bytes served again" : "tarball changed between fetches" };
  }
  const commit = r.p3.commit;
  const repo = parseRepository(r.p1.repo);
  if (!commit || !repo) return { method, tarballStable: stable, files: [], conclusion: "unconfirmed", note: "no commit/repository to fetch" };
  const remote = opts.gitRemote ?? `${repo.url}.git`;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "msc-confirm-"));
  try {
    const g = (...a: string[]) => exec("git", a, { cwd: work, maxBuffer: 512 * 1024 * 1024, encoding: "buffer" as any }) as Promise<{ stdout: Buffer }>;
    await g("init", "-q");
    await g("fetch", "-q", "--depth", "1", remote, commit);
    const listing = (await g("ls-tree", "-r", "FETCH_HEAD")).stdout.toString("utf8");
    const blobs = new Map<string, string>(); // blob sha1 -> path
    const paths = new Set<string>();
    for (const line of listing.split("\n")) {
      const mm = line.match(/^\d+ blob ([0-9a-f]{40})\t(.+)$/);
      if (mm) {
        blobs.set(mm[1], mm[2]);
        paths.add(mm[2]);
      }
    }
    const published = new Map((await readPackedFiles(tb.bytes)).map((f) => [f.path, f]));
    const dir = r.p1.directory ? `${r.p1.directory}/` : "";
    const files: ConfirmFile[] = [];
    for (const f of r.mismatch.files) {
      const pub = published.get(f.path);
      if (!pub) {
        files.push({ path: f.path, class: f.class, reproduced: false, detail: "file not in freshly downloaded tarball" });
        continue;
      }
      const full = dir + f.path;
      if (!pub.data) {
        // bytes of files over 2 MiB are not held; never hash a missing buffer as an empty file
        files.push({ path: f.path, class: f.class, reproduced: true, detail: `${pub.size} B file: larger than the 2 MiB the tool keeps, so git cannot be compared byte for byte; it stays flagged` });
        continue;
      }
      const data = pub.data;
      const blob = gitBlobSha1(data);
      const elsewhere = blobs.get(blob);
      if (f.path !== "package.json" && acceptCopy(f.path, data.length, elsewhere, paths.has(full))) {
        files.push({ path: f.path, class: f.class, reproduced: false, detail: `identical to ${elsewhere} in git` });
      } else if (paths.has(full)) {
        const src = (await g("show", `FETCH_HEAD:${full}`)).stdout;
        if (f.path === "package.json") {
          const d = manifestDiff(data, src);
          files.push({ path: f.path, class: f.class, reproduced: d !== null, detail: d ? `differs in ${d.keys.join(", ")}` : "only npm-normalised fields differ in git" });
        } else if (sha(src) === pub.sha256) files.push({ path: f.path, class: f.class, reproduced: false, detail: "git blob is byte-identical to the tarball file" });
        else if (sha(lfNormalize(src)) === sha(lfNormalize(data))) files.push({ path: f.path, class: f.class, reproduced: false, detail: "identical after CRLF->LF" });
        else files.push({ path: f.path, class: f.class, reproduced: true, detail: `git blob ${sha(src).slice(0, 12)} != tarball ${pub.sha256.slice(0, 12)}${elsewhere && data.length > 0 ? `; bytes equal ${elsewhere}` : ""}` });
      } else {
        // acceptCopy said no; say which reason applies
        const detail = !elsewhere
          ? "no such path and no identical blob anywhere in the commit"
          : data.length === 0
            ? "empty file with no such path; an empty file is never accepted as a copy of an empty blob"
            : isTestPath(elsewhere)
              ? `no such path; bytes equal ${elsewhere}, a test file, and bytes from test directories do not verify a published file`
              : `no such path; bytes equal ${elsewhere} in git but they were not accepted as a copy`;
        files.push({ path: f.path, class: f.class, reproduced: true, detail });
      }
    }
    const any = files.some((x) => x.reproduced);
    return { method, tarballStable: stable, files, conclusion: any ? "bytes-confirmed-needs-review" : "not-reproduced" };
  } catch (e) {
    return { method, tarballStable: stable, files: [], conclusion: "unconfirmed", note: `git step failed: ${(e as Error).message.slice(0, 200)}` };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/**
 * If the second look could not reproduce any flagged difference (the archive differed from git, for example
 * through export-ignore or export-subst), the first finding was an archive artefact: the verdict becomes
 * SOURCE-MATCH and the dismissed finding is kept for the record. Otherwise the result is returned unchanged.
 */
export function applyConfirmation(r: CheckResult, c: ConfirmResult): CheckResult {
  if (r.verdict !== "MISMATCH" || c.conclusion !== "not-reproduced" || !r.mismatch || r.mismatch.files.length === 0) return r;
  const { mismatch, ...rest } = r;
  return {
    ...rest,
    verdict: "SOURCE-MATCH",
    reasons: [...r.reasons, `the ${mismatch.files.length} flagged file(s) did not reproduce when compared with a git fetch of the commit (archive artefact such as export-ignore); first finding dismissed`],
    dismissedMismatch: mismatch,
  } as CheckResult;
}
