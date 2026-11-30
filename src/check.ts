// check: P1 repository link, P2 attestation, P3 commit link, P4 byte comparison, P5 rebuild (opt-in).
import { classifyTarball, Classification, FileFinding, manifestCompare, TarballFile, VERIFIED_CLASSES } from "./classify.js";
import { fetchRepoFiles, fetchTags, lfNormalize, sha, indexRepoAtCommit, matchTag, parseRepository, RepoIndex, RepoRef, RepoUnavailable, sameRepo, tagCandidates } from "./git.js";
import { Fetcher } from "./net.js";
import { downloadTarball, fetchAttestations, fetchVersion, isExactVersion, parseProvenance, parseSpec, ProvenanceFacts, VersionManifest } from "./npm.js";
import { readPackedFiles } from "./tar.js";
import { TOOL, VERSION } from "./version.js";

export type Verdict = "REBUILT" | "SOURCE-MATCH" | "ATTESTED-ONLY" | "UNLINKED" | "MISMATCH";
export const VERDICT_RANK: Record<Verdict, number> = { MISMATCH: 0, UNLINKED: 1, "ATTESTED-ONLY": 2, "SOURCE-MATCH": 3, REBUILT: 4 };

export class CheckError extends Error {
  constructor(public code: string, msg: string) {
    super(msg);
  }
}

export interface CheckOptions {
  fetch: Fetcher;
  rebuild?: boolean;
  repoCache?: Map<string, Promise<RepoIndex>>;
  /** keep at most this many repo indexes in the cache (bench memory guard) */
  repoCacheMax?: number;
  rebuildTimeoutMs?: number;
  /**
   * Called once when P4 flags a MISMATCH (before any rebuild). It may return the result with the finding
   * dismissed (see applyConfirmation); a dismissed result goes on to P5 like any SOURCE-MATCH.
   */
  secondLook?: (r: CheckResult) => Promise<CheckResult>;
}

export interface Mismatch {
  kind: "attestation-digest-mismatch" | "attestation-repo-mismatch" | "integrity-mismatch" | "modified-files" | "files-not-in-source" | "manifest-diff";
  /** "needs-review": a human must look; this tool never calls a mismatch malicious */
  review: "needs-review";
  files: FileFinding[];
}

export interface RebuildResult {
  status: "identical" | "differs" | "build-failed" | "unsupported" | "sandbox-missing" | "error";
  detail?: string;
  differingFiles?: string[];
  durationMs?: number;
  packageManager?: string;
}

export interface CheckResult {
  schema: "mcp-sourcecheck/check@1";
  tool: { name: string; version: string };
  checkedAt: string;
  input: string;
  package: string;
  version: string;
  floating: boolean; // input did not pin an exact version
  verdict: Verdict;
  reasons: string[];
  warnings: string[];
  mismatch?: Mismatch;
  integrity: string;
  tarball: { files: number; bytes: number };
  p1: { repositoryField: unknown; repo: string | null; host: string | null; directory: string | null; directorySource: "field" | "detected" | "root" | null };
  p2: { attestation: "none" | "provenance"; subjectDigestMatches: boolean | null; sourceRepo: string | null; repoMatchesField: boolean | null; ref: string | null; builder: string | null; signatureVerified: false };
  p3: { commit: string | null; basis: "attestation" | "gitHead" | "tag" | null; tag: string | null; offered: { attestation: string | null; gitHead: string | null; tag: string | null } };
  p4: null | {
    status: "compared" | "unavailable";
    reason?: string;
    counts?: Classification["counts"];
    total?: number;
    verifiedFiles?: number;
    buildOutputFiles?: number;
    buildOutputUnmapped?: number;
    hasBuildScript?: boolean;
    findings?: FileFinding[];
    archiveCommit?: string | null;
  };
  p5: RebuildResult | null;
  /** set by applyConfirmation when a MISMATCH did not reproduce through git */
  dismissedMismatch?: Mismatch;
  reproduce: string;
}

export const reproduceCommand = (pkg: string, version: string) => `npx github:KemalG-u/mcp-sourcecheck check ${pkg}@${version} --json`;

const HEX40 = /^[0-9a-f]{40}$/;

export interface ResolvedDir {
  dir: string;
  source: "field" | "detected" | "root";
  /** several package.json files carry the package name: they were scored against the tarball */
  scored?: { candidates: number; identical: number; manifestDiffKeys: number };
}

/**
 * Find the package directory in the source tree. A matching `repository.directory` wins. Otherwise every
 * package.json that carries the package name is a candidate; with several (a monorepo root that shares the
 * name with the real package, as snyk does) each is scored against the tarball: most byte-identical files,
 * then fewest unexplained package.json differences, then the shortest path.
 */
export function resolveDir(idx: RepoIndex, pkgName: string, fieldDir: string | undefined, files?: TarballFile[]): ResolvedDir | null {
  const nameAt = (p: string): string | undefined => {
    const b = idx.manifests.get(p);
    if (!b) return undefined;
    try {
      return JSON.parse(b.toString("utf8")).name;
    } catch {
      return undefined;
    }
  };
  if (fieldDir && nameAt(`${fieldDir}/package.json`) === pkgName) return { dir: fieldDir, source: "field" };
  const hits: string[] = [];
  for (const p of idx.manifests.keys()) {
    if (p.includes("node_modules/")) continue;
    if (nameAt(p) === pkgName) hits.push(p === "package.json" ? "" : p.slice(0, -"/package.json".length));
  }
  const pick = (dir: string, scored?: ResolvedDir["scored"]): ResolvedDir => ({ dir, source: dir === "" ? "root" : "detected", scored });
  if (hits.length === 0) return null;
  if (hits.length === 1) return pick(hits[0]);
  const pj = files?.find((x) => x.path === "package.json");
  const scores = hits.map((dir) => {
    const prefix = dir ? `${dir}/` : "";
    let identical = 0;
    for (const f of files ?? []) {
      if (f.path === "package.json") continue;
      const rf = idx.files.get(prefix + f.path);
      if (rf && (rf.sha256 === f.sha256 || (f.data && rf.sha256Lf === sha(lfNormalize(f.data))))) identical++;
      else if (prefix && idx.byHash.get(f.sha256)?.startsWith(prefix)) identical++; // copied from inside this directory
    }
    const keys = pj ? manifestCompare(pj.data ?? Buffer.alloc(0), idx.manifests.get(prefix + "package.json")).keys.length : 0;
    return { dir, identical, keys };
  });
  // the manifest is the package's identity: fewest unexplained package.json fields first, then file evidence, then depth
  scores.sort((a, b) => a.keys - b.keys || b.identical - a.identical || a.dir.length - b.dir.length);
  const [best, second] = scores;
  if (files && files.length > 0 && (best.identical !== second.identical || best.keys !== second.keys)) return pick(best.dir, { candidates: hits.length, identical: best.identical, manifestDiffKeys: best.keys });
  // no evidence either way: the shallowest directory, if it is unique
  const byLen = [...hits].sort((a, b) => a.length - b.length);
  if (byLen[0].length < byLen[1].length) return pick(byLen[0], { candidates: hits.length, identical: best.identical, manifestDiffKeys: best.keys });
  return null;
}

async function getRepoIndex(opts: CheckOptions, repo: RepoRef, commit: string): Promise<RepoIndex> {
  const cache = opts.repoCache;
  const key = `${repo.url}@${commit}`;
  if (cache?.has(key)) return cache.get(key)!;
  const p = indexRepoAtCommit(opts.fetch, repo, commit);
  if (cache) {
    cache.set(key, p);
    p.catch(() => cache.delete(key));
    const max = opts.repoCacheMax ?? 3;
    while (cache.size > max) cache.delete(cache.keys().next().value as string);
  }
  return p;
}

export async function check(input: string, opts: CheckOptions): Promise<CheckResult> {
  const spec = parseSpec(input);
  const floating = !isExactVersion(spec.version);
  const manifest: VersionManifest | null = await fetchVersion(opts.fetch, spec.name, spec.version ?? "latest");
  if (!manifest) throw new CheckError("not-found", `npm has no ${spec.name}@${spec.version ?? "latest"}`);
  const name = manifest.name;
  const version = manifest.version;
  const reasons: string[] = [];
  const warnings: string[] = [];
  if (floating) warnings.push(`input was not pinned to an exact version; resolved ${spec.version ?? "latest"} -> ${version}`);

  const res: CheckResult = {
    schema: "mcp-sourcecheck/check@1",
    tool: { name: TOOL, version: VERSION },
    checkedAt: new Date().toISOString(),
    input,
    package: name,
    version,
    floating,
    verdict: "UNLINKED",
    reasons,
    warnings,
    integrity: manifest.dist.integrity ?? "",
    tarball: { files: 0, bytes: 0 },
    p1: { repositoryField: manifest.repository ?? null, repo: null, host: null, directory: null, directorySource: null },
    p2: { attestation: "none", subjectDigestMatches: null, sourceRepo: null, repoMatchesField: null, ref: null, builder: null, signatureVerified: false },
    p3: { commit: null, basis: null, tag: null, offered: { attestation: null, gitHead: null, tag: null } },
    p4: null,
    p5: null,
    reproduce: reproduceCommand(name, version),
  };

  // ---- tarball
  const tb = await downloadTarball(opts.fetch, manifest.dist.tarball);
  res.tarball.bytes = tb.bytes.length;
  if (manifest.dist.integrity && manifest.dist.integrity !== tb.integrity) {
    res.verdict = "MISMATCH";
    res.integrity = tb.integrity;
    reasons.push(`downloaded tarball integrity ${tb.integrity.slice(0, 22)}... differs from the registry manifest ${manifest.dist.integrity.slice(0, 22)}...`);
    res.mismatch = { kind: "integrity-mismatch", review: "needs-review", files: [] };
    return res;
  }
  res.integrity = tb.integrity;
  const files = await readPackedFiles(tb.bytes);
  res.tarball.files = files.length;

  // ---- P1
  const repo = parseRepository(manifest.repository);
  if (repo) {
    res.p1.repo = repo.url;
    res.p1.host = repo.host;
    res.p1.directory = repo.directory ?? null;
  }

  // ---- P2
  let prov: ProvenanceFacts = { present: false, statementCount: 0 };
  if (manifest.dist.attestations) {
    const att = await fetchAttestations(opts.fetch, name, version);
    prov = parseProvenance(att);
  }
  let attestationValid = false;
  if (prov.present) {
    res.p2.attestation = "provenance";
    res.p2.sourceRepo = prov.sourceRepo ?? null;
    res.p2.ref = prov.sourceRef ?? null;
    res.p2.builder = prov.builder ?? null;
    res.p2.subjectDigestMatches = !!prov.subjectSha512 && prov.subjectSha512 === tb.sha512hex;
    res.p2.repoMatchesField = prov.sourceRepo ? sameRepo(prov.sourceRepo, repo) : null;
    if (!res.p2.subjectDigestMatches) {
      res.verdict = "MISMATCH";
      reasons.push("provenance attestation subject digest does not match the downloaded tarball");
      res.mismatch = { kind: "attestation-digest-mismatch", review: "needs-review", files: [] };
      return res;
    }
    if (res.p2.repoMatchesField === false) {
      res.verdict = "MISMATCH";
      reasons.push(`provenance says the package was built from ${prov.sourceRepo}, but its repository field points to ${repo?.url ?? "(nothing)"}`);
      res.mismatch = { kind: "attestation-repo-mismatch", review: "needs-review", files: [] };
      return res;
    }
    attestationValid = true;
    warnings.push("attestation subject digest matches the tarball; the Sigstore signature is NOT verified here (run `npm audit signatures`)");
  } else if (manifest.dist.attestations) {
    warnings.push("registry lists an attestation but no SLSA provenance statement could be read");
  }

  if (!repo) {
    reasons.push("no usable repository field in package.json");
    res.verdict = attestationValid ? "ATTESTED-ONLY" : "UNLINKED";
    return res;
  }

  // ---- P3
  const gitHead = typeof manifest.gitHead === "string" && HEX40.test(manifest.gitHead) ? manifest.gitHead : null;
  const attCommit = attestationValid && prov.commit && HEX40.test(prov.commit) ? prov.commit : null;
  res.p3.offered.attestation = attCommit;
  res.p3.offered.gitHead = gitHead;
  let commit: string | null = null;
  if (attCommit) {
    commit = attCommit;
    res.p3.basis = "attestation";
    if (gitHead && gitHead !== attCommit) warnings.push(`gitHead ${gitHead.slice(0, 10)} differs from the attested commit ${attCommit.slice(0, 10)}; using the attested one`);
  } else if (gitHead) {
    commit = gitHead;
    res.p3.basis = "gitHead";
  } else if (repo.host === "github.com") {
    try {
      const refs = await fetchTags(opts.fetch, repo);
      if (refs) {
        const m = matchTag(refs, name, version);
        if (m && "tag" in m) {
          commit = m.commit;
          res.p3.basis = "tag";
          res.p3.tag = m.tag;
          res.p3.offered.tag = m.commit;
        } else if (m && "ambiguous" in m) reasons.push(`tags are ambiguous: ${m.ambiguous.join(", ")}`);
        else reasons.push(`no tag matches ${tagCandidates(name, version).slice(0, 4).join(", ")}, ...`);
      } else reasons.push("repository is not readable without credentials (tags unavailable)");
    } catch (e) {
      throw new CheckError("tags-unavailable", `could not list tags of ${repo.url}: ${(e as Error).message}`);
    }
  }
  res.p3.commit = commit;

  if (!commit) {
    if (repo.host !== "github.com") reasons.push(`repository host ${repo.host} is not supported in v0.1 (GitHub only)`);
    if (!attestationValid) reasons.push("no provenance attestation, no gitHead, no matching tag: the version cannot be tied to a commit");
    else reasons.push("attestation carries no source commit");
    res.verdict = attestationValid ? "ATTESTED-ONLY" : "UNLINKED";
    return res;
  }
  if (repo.host !== "github.com") {
    reasons.push(`repository host ${repo.host} is not supported in v0.1 (GitHub only); source files not compared`);
    res.p4 = { status: "unavailable", reason: "unsupported-host" };
    res.verdict = attestationValid ? "ATTESTED-ONLY" : "UNLINKED";
    return res;
  }

  // ---- P4
  let idx: RepoIndex;
  try {
    idx = await getRepoIndex(opts, repo, commit);
  } catch (e) {
    if (e instanceof RepoUnavailable) {
      res.p4 = { status: "unavailable", reason: e.reason };
      reasons.push(e.message);
      if (e.reason === "not-found") {
        res.verdict = attestationValid ? "ATTESTED-ONLY" : "UNLINKED";
        return res;
      }
      if (attestationValid) {
        res.verdict = "ATTESTED-ONLY";
        return res;
      }
      throw new CheckError(`repo-${e.reason}`, e.message);
    }
    throw e;
  }
  const dirR = resolveDir(idx, name, repo.directory, files);
  if (!dirR) {
    res.p4 = { status: "unavailable", reason: "no-source-directory", archiveCommit: idx.archiveCommit ?? null };
    reasons.push(`no package.json named ${name} found in ${repo.url} at ${commit.slice(0, 10)}${repo.directory ? ` (repository.directory = ${repo.directory})` : ""}`);
    if (attestationValid) {
      res.verdict = "ATTESTED-ONLY";
      return res;
    }
    throw new CheckError("no-source-directory", reasons[reasons.length - 1]);
  }
  res.p1.directory = dirR.dir || null;
  res.p1.directorySource = dirR.source;
  if (dirR.scored) warnings.push(`${dirR.scored.candidates} package.json files in the repository are named ${name}; chose ${dirR.dir || "(root)"} (${dirR.scored.identical} byte-identical files, ${dirR.scored.manifestDiffKeys} unexplained package.json fields)`);
  if (idx.archiveCommit && idx.archiveCommit !== commit) warnings.push(`archive reports commit ${idx.archiveCommit} for requested ${commit}`);

  const repoManifest = idx.manifests.get(dirR.dir ? `${dirR.dir}/package.json` : "package.json");
  let scripts = manifest.scripts;
  if (repoManifest) {
    try {
      scripts = { ...(JSON.parse(repoManifest.toString("utf8")).scripts ?? {}), ...(scripts ?? {}) };
    } catch {
      /* keep tarball scripts */
    }
  }
  let repoVersion: string | undefined;
  try {
    repoVersion = repoManifest ? JSON.parse(repoManifest.toString("utf8")).version : undefined;
  } catch {
    /* no version */
  }
  const tarPj = files.find((x) => x.path === "package.json");
  let bundled = false;
  try {
    const tp = tarPj?.data ? JSON.parse(tarPj.data.toString("utf8")) : {};
    bundled = !!(tp.bundleDependencies || tp.bundledDependencies);
  } catch {
    /* ignore */
  }
  const ctx = { scripts, tarballVersion: version, repoVersion, bundled };
  let cls = classifyTarball(files, dirR.dir, idx, ctx);
  if (cls.stampCandidates.length > 0 && cls.stampCandidates.length <= 200) {
    // a few files differ and contain the package version: fetch the source bytes once and see if it is only a version stamp
    const bytes = await fetchRepoFiles(opts.fetch, repo, commit, new Set(cls.stampCandidates));
    cls = classifyTarball(files, dirR.dir, idx, { ...ctx, repoBytes: bytes });
  }
  const c = cls.counts;
  const verified = VERIFIED_CLASSES.reduce((n, k) => n + c[k], 0);
  res.p4 = {
    status: "compared",
    counts: c,
    total: cls.total,
    verifiedFiles: verified,
    buildOutputFiles: c["build-output"] + c["bundled-dependency"],
    buildOutputUnmapped: cls.buildOutputUnmapped,
    hasBuildScript: cls.hasBuildScript,
    findings: cls.findings,
    archiveCommit: idx.archiveCommit ?? null,
  };

  const bad = cls.findings.filter((f) => f.class === "modified" || f.class === "not-in-source" || f.class === "manifest-diff");
  if (bad.length > 0) {
    res.verdict = "MISMATCH";
    const kind: Mismatch["kind"] = bad.some((f) => f.class === "modified") ? "modified-files" : bad.some((f) => f.class === "not-in-source") ? "files-not-in-source" : "manifest-diff";
    res.mismatch = { kind, review: "needs-review", files: bad };
    reasons.push(`${bad.length} of ${cls.total} tarball files do not correspond to commit ${commit.slice(0, 10)} (${bad.map((b) => b.class).filter((v, i, a) => a.indexOf(v) === i).join(", ")}); needs review`);
    const second = opts.secondLook ? await opts.secondLook(res) : res;
    if (second.verdict === "MISMATCH") return second;
    // the second look dismissed the finding: carry on as a SOURCE-MATCH (and into P5)
    reasons.push(...second.reasons.slice(reasons.length));
    res.dismissedMismatch = second.dismissedMismatch;
    delete res.mismatch;
  }
  res.verdict = "SOURCE-MATCH";
  reasons.push(
    `${verified} of ${cls.total} files are byte-identical to ${repo.url}${dirR.dir ? "/" + dirR.dir : ""} at ${commit.slice(0, 10)} (${res.p3.basis}${res.p3.tag ? " " + res.p3.tag : ""})` +
      (c["build-output"] + c["bundled-dependency"] ? `; ${c["build-output"] + c["bundled-dependency"]} are build output or bundled dependencies that only --rebuild can verify` : ""),
  );

  // ---- P5
  if (opts.rebuild) {
    const { rebuild } = await import("./rebuild.js");
    res.p5 = await rebuild({ fetch: opts.fetch, repo, commit, dir: dirR.dir, published: files, name, version, timeoutMs: opts.rebuildTimeoutMs });
    if (res.p5.status === "identical") {
      res.verdict = "REBUILT";
      reasons.push("rebuilt from the commit in a sandbox: every published file is byte-identical to the rebuilt package");
    } else reasons.push(`rebuild: ${res.p5.status}${res.p5.detail ? " - " + res.p5.detail : ""}`);
  }
  return res;
}
