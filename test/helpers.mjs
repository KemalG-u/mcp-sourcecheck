// Test helpers: tiny tar writer + registry fixture builder. No network is ever used.
import { createHash } from "node:crypto";
import zlib from "node:zlib";
import { fixtureFetcher } from "../dist/net.js";

const pad = (n) => (512 - (n % 512)) % 512;
function octal(n, len) {
  return n.toString(8).padStart(len - 1, "0") + "\0";
}
function header(name, size, type = "0", extra = {}) {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0);
  h.write(octal(extra.mode ?? 0o644, 8), 100);
  h.write(octal(0, 8), 108);
  h.write(octal(0, 8), 116);
  h.write(octal(size, 12), 124);
  h.write(octal(0, 12), 136);
  h.write("        ", 148);
  h.write(type, 156);
  if (extra.linkname) h.write(extra.linkname, 157);
  h.write("ustar\0" + "00", 257);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(octal(sum, 7).slice(0, 6) + "\0 ", 148);
  return h;
}
function paxRecord(k, v) {
  const body = ` ${k}=${v}\n`;
  let len = body.length + 1;
  while (String(len).length + body.length !== len) len = String(len).length + body.length;
  return `${len}${body}`;
}
/** entries: {path, data?: Buffer|string, type?: 'file'|'dir'|'symlink', linkname?} ; opts.global = pax global fields */
export function makeTar(entries, opts = {}) {
  const parts = [];
  if (opts.global) {
    const body = Buffer.from(Object.entries(opts.global).map(([k, v]) => paxRecord(k, v)).join(""));
    parts.push(header("pax_global_header", body.length, "g"), body, Buffer.alloc(pad(body.length)));
  }
  for (const e of entries) {
    const data = Buffer.from(e.data ?? "");
    const type = e.type === "dir" ? "5" : e.type === "symlink" ? "2" : "0";
    let name = e.path;
    if (Buffer.byteLength(name) > 100) {
      const body = Buffer.from(paxRecord("path", name));
      parts.push(header("PaxHeader", body.length, "x"), body, Buffer.alloc(pad(body.length)));
      name = name.slice(0, 99);
    }
    const h = header(name, type === "0" ? data.length : 0, type, { linkname: e.linkname });
    parts.push(h);
    if (type === "0") parts.push(data, Buffer.alloc(pad(data.length)));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}
export const makeTgz = (entries, opts) => zlib.gzipSync(makeTar(entries, opts));
export const sha = (b, a = "sha256") => createHash(a).update(b).digest("hex");

const encName = (n) => (n.startsWith("@") ? n.replace("/", "%2f") : n);

/**
 * Build a complete offline registry+GitHub scenario for one package.
 * published: {path: content} (tarball, without the package/ prefix)
 * repoFiles: {fullPath: content} (inside the repo at the commit)
 */
export function scenario(o = {}) {
  const name = o.name ?? "demo-mcp";
  const version = o.version ?? "1.0.0";
  const owner = o.owner ?? "acme";
  const repo = o.repo ?? "demo";
  const commit = o.commit ?? "a".repeat(40);
  const published = o.published ?? {};
  const repoFiles = o.repoFiles ?? {};
  const tgz = makeTgz(Object.entries(published).map(([p, d]) => ({ path: `package/${p}`, data: d })));
  const integrity = "sha512-" + createHash("sha512").update(tgz).digest("base64");
  const sha512 = sha(tgz, "sha512");
  const tarballUrl = `https://registry.npmjs.org/${name}/-/${name.replace(/^@[^/]+\//, "")}-${version}.tgz`;
  const repository = o.repository === undefined ? { type: "git", url: `git+https://github.com/${owner}/${repo}.git`, ...(o.directory ? { directory: o.directory } : {}) } : o.repository;
  const manifest = {
    name, version, repository, scripts: o.scripts,
    ...(o.gitHead ? { gitHead: o.gitHead } : {}),
    dist: { tarball: tarballUrl, integrity: o.badIntegrity ? "sha512-" + Buffer.alloc(64, 1).toString("base64") : integrity, shasum: "0".repeat(40),
      ...(o.attest ? { attestations: { url: `https://registry.npmjs.org/-/npm/v1/attestations/${encName(name)}@${version}`, provenance: { predicateType: "https://slsa.dev/provenance/v1" } } } : {}) },
  };
  const map = new Map();
  const put = (url, body, status) => map.set(url, { body, status });
  put(`https://registry.npmjs.org/${encName(name)}/${version}`, manifest);
  put(`https://registry.npmjs.org/${encName(name)}/latest`, manifest);
  put(tarballUrl, tgz);
  if (o.attest) {
    const a = o.attest;
    const statement = {
      _type: "https://in-toto.io/Statement/v1",
      subject: [{ name: `pkg:npm/${name}@${version}`, digest: { sha512: a.tamperDigest ? "f".repeat(128) : sha512 } }],
      predicateType: "https://slsa.dev/provenance/v1",
      predicate: { buildDefinition: { buildType: "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1",
        externalParameters: { workflow: { ref: "refs/tags/v" + version, repository: a.sourceRepo ?? `https://github.com/${owner}/${repo}`, path: ".github/workflows/release.yml" } },
        resolvedDependencies: a.noCommit ? [] : [{ uri: "git+x", digest: { gitCommit: a.commit ?? commit } }] },
        runDetails: { builder: { id: "https://github.com/actions/runner/github-hosted" } } },
    };
    put(`https://registry.npmjs.org/-/npm/v1/attestations/${encName(name)}@${version}`, {
      attestations: [
        { predicateType: "https://github.com/npm/attestation/tree/main/specs/publish/v0.1", bundle: { dsseEnvelope: { payload: Buffer.from("{}").toString("base64") } } },
        { predicateType: "https://slsa.dev/provenance/v1", bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString("base64") } } },
      ],
    });
  }
  const repoTgz = makeTgz(Object.entries(repoFiles).map(([p, d]) => ({ path: `${repo}-${commit}/${p}`, data: d })), { global: { comment: commit } });
  put(`https://codeload.github.com/${owner}/${repo}/tar.gz/${o.repoCommit ?? commit}`, o.noRepo ? "Not Found" : zlibIf(repoTgz), o.noRepo ? 404 : 200);
  if (o.tags) {
    const lines = Object.entries(o.tags).map(([t, c]) => pkt(`${c} refs/tags/${t}`));
    put(`https://github.com/${owner}/${repo}.git/info/refs?service=git-upload-pack`, Buffer.concat([Buffer.from("001e# service=git-upload-pack\n0000"), ...lines, Buffer.from("0000")]));
  } else {
    put(`https://github.com/${owner}/${repo}.git/info/refs?service=git-upload-pack`, Buffer.concat([Buffer.from("001e# service=git-upload-pack\n0000"), pkt(`${"1".repeat(40)} refs/heads/main\0caps`), Buffer.from("0000")]));
  }
  return { map, fetch: fixtureFetcher(map), manifest, tgz, integrity, commit, name, version };
}
const zlibIf = (b) => b;
function pkt(s) {
  const body = Buffer.from(s + "\n");
  return Buffer.concat([Buffer.from((body.length + 4).toString(16).padStart(4, "0")), body]);
}
export const pj = (o) => JSON.stringify({ name: "demo-mcp", version: "1.0.0", ...o }, null, 2) + "\n";
