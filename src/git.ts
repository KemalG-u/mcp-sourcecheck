// GitHub-side helpers: repository field parsing, tag lookup (smart-HTTP ref advertisement), repo tarball index.
import { createHash } from "node:crypto";
import { Fetcher, HttpError } from "./net.js";
import { bufferStream, gunzipStream, stripFirst, tarEntries } from "./tar.js";

export interface RepoRef {
  host: string;
  owner: string;
  repo: string;
  directory?: string;
  url: string; // https://host/owner/repo
}

export function parseRepository(field: unknown): RepoRef | null {
  let url: string | undefined;
  let directory: string | undefined;
  if (typeof field === "string") url = field;
  else if (field && typeof field === "object") {
    const o = field as { url?: string; directory?: string };
    url = o.url;
    directory = o.directory;
  }
  if (!url) return null;
  let s = url.trim();
  let m: RegExpMatchArray | null;
  if ((m = s.match(/^(github|gitlab|bitbucket):([^/]+)\/([^/#]+)/))) {
    return mk(`${m[1]}.${m[1] === "bitbucket" ? "org" : "com"}`, m[2], m[3], directory);
  }
  if ((m = s.match(/^([\w.-]+)\/([\w.-]+)$/))) return mk("github.com", m[1], m[2], directory); // shorthand
  s = s.replace(/^git\+/, "");
  if ((m = s.match(/^git@([^:]+):([^/]+)\/(.+)$/))) return mk(m[1], m[2], m[3], directory);
  if ((m = s.match(/^(?:https?|git|ssh):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/([^/]+)\/([^/#?]+)/))) return mk(m[1], m[2], m[3], directory);
  return null;
}
function mk(host: string, owner: string, repo: string, directory?: string): RepoRef {
  repo = repo.replace(/\.git$/, "").replace(/\/$/, "");
  host = host.toLowerCase().replace(/^www\./, "");
  const dir = directory ? directory.replace(/^\.?\/+/, "").replace(/\/+$/, "") : undefined;
  return { host, owner, repo, directory: dir || undefined, url: `https://${host}/${owner}/${repo}` };
}

export const sameRepo = (a: string | undefined, b: RepoRef | null): boolean => {
  if (!a || !b) return false;
  const pa = parseRepository(a);
  return !!pa && pa.host === b.host && pa.owner.toLowerCase() === b.owner.toLowerCase() && pa.repo.toLowerCase() === b.repo.toLowerCase();
};

// ------------------------------------------------------------ tags
export interface Refs {
  tags: Map<string, string>; // tag name -> commit (peeled)
}

export function parsePktRefs(buf: Buffer): Refs {
  const tags = new Map<string, string>();
  const raw = new Map<string, string>();
  const peeled = new Map<string, string>();
  let i = 0;
  while (i + 4 <= buf.length) {
    const len = parseInt(buf.toString("latin1", i, i + 4), 16);
    if (!Number.isFinite(len)) break;
    if (len === 0) {
      i += 4;
      continue;
    }
    const line = buf.toString("utf8", i + 4, i + len).replace(/\0.*$/s, "").replace(/\n$/, "");
    i += len;
    const sp = line.indexOf(" ");
    if (sp !== 40) continue;
    const sha = line.slice(0, 40);
    const ref = line.slice(41);
    if (!ref.startsWith("refs/tags/")) continue;
    const name = ref.slice("refs/tags/".length);
    if (name.endsWith("^{}")) peeled.set(name.slice(0, -3), sha);
    else raw.set(name, sha);
  }
  for (const [n, sha] of raw) tags.set(n, peeled.get(n) ?? sha);
  return { tags };
}

export async function fetchTags(f: Fetcher, repo: RepoRef): Promise<Refs | null> {
  const url = `${repo.url}.git/info/refs?service=git-upload-pack`;
  const r = await f(url);
  if (r.status === 404 || r.status === 401 || r.status === 403) return null;
  if (r.status !== 200) throw new HttpError(r.status, url);
  const parts: Buffer[] = [];
  for await (const c of r.body) parts.push(Buffer.from(c.buffer, c.byteOffset, c.byteLength));
  return parsePktRefs(Buffer.concat(parts));
}

export function tagCandidates(name: string, version: string): string[] {
  const unscoped = name.replace(/^@[^/]+\//, "");
  const set = new Set<string>([
    `v${version}`,
    version,
    `${name}@${version}`,
    `${unscoped}@${version}`,
    `${name}-v${version}`,
    `${unscoped}-v${version}`,
    `${unscoped}-${version}`,
    `${unscoped}/v${version}`,
    `${unscoped}/${version}`,
    `${unscoped}_v${version}`,
    `release-${version}`,
    `release/${version}`,
  ]);
  return [...set];
}

export function matchTag(refs: Refs, name: string, version: string): { tag: string; commit: string } | { ambiguous: string[] } | null {
  const hits: Array<{ tag: string; commit: string }> = [];
  for (const c of tagCandidates(name, version)) {
    const sha = refs.tags.get(c);
    if (sha) hits.push({ tag: c, commit: sha });
  }
  if (hits.length === 0) return null;
  const commits = new Set(hits.map((h) => h.commit));
  if (commits.size > 1) return { ambiguous: hits.map((h) => `${h.tag}=${h.commit.slice(0, 10)}`) };
  return hits[0];
}

// ------------------------------------------------------------ repo index
export interface RepoFile {
  sha256: string;
  /** sha256 of the content with CRLF normalised to LF (text files <= 2 MiB), else same as sha256 */
  sha256Lf: string;
  size: number;
}
export interface RepoIndex {
  commit: string;
  archiveCommit?: string; // commit recorded in the archive's pax header, if any
  files: Map<string, RepoFile>; // repo-relative path
  byHash: Map<string, string>; // sha256 -> first path
  manifests: Map<string, Buffer>; // package.json files (<=256 KiB)
  /** tsconfig*.json files (<=64 KiB); optional so hand-built indexes stay valid */
  configs?: Map<string, Buffer>;
  fileCount: number;
  skippedSymlinks: number;
  archiveBytes: number;
}

export class RepoUnavailable extends Error {
  constructor(public reason: "not-found" | "too-large" | "error", msg: string) {
    super(msg);
  }
}

const MAX_REPO_BYTES = 600 * 1024 * 1024;

export async function indexRepoAtCommit(f: Fetcher, repo: RepoRef, commit: string): Promise<RepoIndex> {
  if (repo.host !== "github.com") throw new RepoUnavailable("error", `unsupported host ${repo.host}`);
  const url = `https://codeload.github.com/${repo.owner}/${repo.repo}/tar.gz/${commit}`;
  const r = await f(url);
  if (r.status === 404 || r.status === 422) throw new RepoUnavailable("not-found", `commit ${commit} not found in ${repo.url}`);
  if (r.status !== 200) throw new RepoUnavailable("error", `codeload HTTP ${r.status}`);
  const cl = Number(r.headers["content-length"]);
  if (Number.isFinite(cl) && cl > MAX_REPO_BYTES) throw new RepoUnavailable("too-large", `repository archive is ${cl} bytes`);
  const idx: RepoIndex = { commit, files: new Map(), byHash: new Map(), manifests: new Map(), configs: new Map(), fileCount: 0, skippedSymlinks: 0, archiveBytes: 0 };
  let counted = 0;
  const src = (async function* () {
    for await (const c of r.body) {
      counted += c.byteLength;
      if (counted > MAX_REPO_BYTES) throw new RepoUnavailable("too-large", `repository archive exceeds ${MAX_REPO_BYTES} bytes`);
      yield c;
    }
  })();
  const entries = tarEntries(gunzipStream(src), {
    maxBytes: 4 * 1024 * 1024 * 1024,
    onGlobal: (g) => {
      if (g.comment && /^[0-9a-f]{40}$/.test(g.comment)) idx.archiveCommit = g.comment;
    },
    keep: (_p, size) => size <= 2 * 1024 * 1024,
  });
  for await (const e of entries) {
    if (e.type === "symlink") {
      idx.skippedSymlinks++;
      continue;
    }
    if (e.type !== "file") continue;
    const rel = stripFirst(e.path);
    if (!rel) continue;
    idx.fileCount++;
    let lf = e.sha256;
    if (e.data && e.size <= 2 * 1024 * 1024) lf = sha(lfNormalize(e.data));
    idx.files.set(rel, { sha256: e.sha256, sha256Lf: lf, size: e.size });
    if (!idx.byHash.has(e.sha256)) idx.byHash.set(e.sha256, rel);
    if (e.data && e.size <= 256 * 1024 && /(^|\/)package\.json$/.test(rel)) idx.manifests.set(rel, e.data);
    if (e.data && e.size <= 64 * 1024 && /(^|\/)tsconfig[^/]*\.json$/.test(rel) && !rel.includes("node_modules/")) idx.configs!.set(rel, e.data);
  }
  idx.archiveBytes = counted;
  return idx;
}

export const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
export const lfNormalize = (b: Buffer): Buffer => (b.includes(13) ? Buffer.from(b.toString("latin1").replace(/\r\n/g, "\n"), "latin1") : b);

export { bufferStream };

/** Second pass over the archive: bytes (<= 2 MiB) of the given repo paths. Used only to explain `modified` candidates. */
export async function fetchRepoFiles(f: Fetcher, repo: RepoRef, commit: string, paths: Set<string>): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  if (paths.size === 0 || repo.host !== "github.com") return out;
  const r = await f(`https://codeload.github.com/${repo.owner}/${repo.repo}/tar.gz/${commit}`);
  if (r.status !== 200) return out;
  const entries = tarEntries(gunzipStream(r.body), { maxBytes: 4 * 1024 * 1024 * 1024, keep: (p, size) => size <= 2 * 1024 * 1024 && paths.has(stripFirst(p) ?? "") });
  for await (const e of entries) {
    if (e.type !== "file" || !e.data) continue;
    const rel = stripFirst(e.path);
    if (rel && paths.has(rel)) out.set(rel, e.data);
    if (out.size === paths.size) break;
  }
  return out;
}
