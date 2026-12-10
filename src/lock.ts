// lock / verify: pin package@version + integrity + source commit; fail CI when anything drifts.
import fs from "node:fs";
import { check, CheckOptions, CheckResult, Verdict, VERDICT_RANK } from "./check.js";
import { fetchVersion } from "./npm.js";
import { TOOL, VERSION } from "./version.js";

export const LOCK_FILE = "mcp-sourcecheck.lock";

export interface LockEntry {
  package: string;
  version: string;
  integrity: string;
  repo: string | null;
  commit: string | null;
  commitBasis: "attestation" | "gitHead" | "tag" | null;
  attested: boolean;
  verdict: Verdict;
}
export interface LockFile {
  lockfileVersion: 1;
  generatedBy: string;
  entries: LockEntry[];
}

export function entryFromResult(r: CheckResult): LockEntry {
  return {
    package: r.package,
    version: r.version,
    integrity: r.integrity,
    repo: r.p1.repo,
    commit: r.p3.commit,
    commitBasis: r.p3.basis,
    attested: r.p2.attestation === "provenance" && r.p2.subjectDigestMatches === true,
    verdict: r.verdict,
  };
}

export function makeLock(results: CheckResult[]): LockFile {
  const entries = results.map(entryFromResult).sort((a, b) => a.package.localeCompare(b.package) || a.version.localeCompare(b.version));
  return { lockfileVersion: 1, generatedBy: `${TOOL}@${VERSION}`, entries };
}

export const serializeLock = (l: LockFile) => JSON.stringify(l, null, 2) + "\n";

export function readLock(file: string): LockFile {
  let j: any;
  try {
    j = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error(`${file} is not valid JSON: ${err.message}`);
    throw err;
  }
  if (j?.lockfileVersion !== 1 || !Array.isArray(j.entries)) throw new Error(`${file} is not a mcp-sourcecheck lockfile (lockfileVersion 1)`);
  return j as LockFile;
}

export interface Drift {
  package: string;
  version: string;
  kind: "integrity-changed" | "commit-changed" | "verdict-downgraded" | "attestation-lost" | "version-missing";
  locked: string;
  now: string;
}

/**
 * verify: cheap by default (registry manifest integrity only). `deep` re-runs the whole check per entry and also
 * compares source commit, attestation and verdict.
 */
export async function verify(lock: LockFile, opts: CheckOptions & { deep?: boolean }): Promise<{ drift: Drift[]; checked: number }> {
  const drift: Drift[] = [];
  for (const e of lock.entries) {
    if (opts.deep) {
      let r: CheckResult;
      try {
        r = await check(`${e.package}@${e.version}`, opts);
      } catch (err) {
        drift.push({ package: e.package, version: e.version, kind: "version-missing", locked: e.integrity, now: (err as Error).message });
        continue;
      }
      if (r.integrity !== e.integrity) drift.push({ package: e.package, version: e.version, kind: "integrity-changed", locked: e.integrity, now: r.integrity });
      if (e.commit && r.p3.commit !== e.commit) drift.push({ package: e.package, version: e.version, kind: "commit-changed", locked: e.commit, now: r.p3.commit ?? "(none)" });
      if (e.attested && !(r.p2.attestation === "provenance" && r.p2.subjectDigestMatches)) drift.push({ package: e.package, version: e.version, kind: "attestation-lost", locked: "attested", now: "no valid attestation" });
      if (VERDICT_RANK[r.verdict] < VERDICT_RANK[e.verdict]) drift.push({ package: e.package, version: e.version, kind: "verdict-downgraded", locked: e.verdict, now: r.verdict });
    } else {
      const m = await fetchVersion(opts.fetch, e.package, e.version);
      if (!m) {
        drift.push({ package: e.package, version: e.version, kind: "version-missing", locked: e.integrity, now: "(not on registry)" });
        continue;
      }
      if ((m.dist.integrity ?? "") !== e.integrity) drift.push({ package: e.package, version: e.version, kind: "integrity-changed", locked: e.integrity, now: m.dist.integrity ?? "" });
    }
  }
  return { drift, checked: lock.entries.length };
}
