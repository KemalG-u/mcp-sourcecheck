// P4: classify every file of the published tarball against the source commit.
import type { RepoIndex } from "./git.js";
import { lfNormalize, sha } from "./git.js";

export type FileClass =
  | "identical"
  | "eol-only"
  | "copied"
  | "manifest-normalized"
  | "version-stamped"
  | "build-output"
  | "bundled-dependency"
  | "modified"
  | "manifest-diff"
  | "unexplained";

/** classes that count as "verified against the source" */
export const VERIFIED_CLASSES: FileClass[] = ["identical", "eol-only", "copied", "manifest-normalized", "version-stamped"];
/** classes that are explained but NOT verified without a rebuild */
export const UNVERIFIED_CLASSES: FileClass[] = ["build-output", "bundled-dependency"];

export interface TarballFile {
  path: string; // relative to package root
  sha256: string;
  size: number;
  data?: Buffer;
}

export interface FileFinding {
  path: string;
  class: FileClass;
  detail?: string;
}

export interface Classification {
  counts: Record<FileClass, number>;
  total: number;
  findings: FileFinding[]; // every non-identical finding
  buildOutputUnmapped: number; // build outputs with no source counterpart in the repo
  hasBuildScript: boolean;
  manifestNotes: string[];
  /** repo-relative paths of `modified` files whose bytes could explain a version stamp if fetched */
  stampCandidates: string[];
}

export interface ClassifyContext {
  scripts: Record<string, string> | undefined;
  tarballVersion?: string;
  repoVersion?: string;
  /** bytes of repository files (full repo paths), fetched on demand for `modified` candidates */
  repoBytes?: Map<string, Buffer>;
  bundled?: boolean; // package.json declares bundleDependencies
}

const BUILD_SCRIPT_KEYS = new Set(["build", "compile", "prepare", "prepack", "prepublish", "prepublishOnly", "postbuild", "bundle", "dist", "tsc"]);
const BUILD_TOOLS = /\b(tsc|esbuild|rollup|webpack|vite|babel|tsup|swc|ncc|pkgroll|unbuild|bun build|parcel|microbundle|shx|nx|turbo|gulp|grunt|make|cargo|go build)\b/;
const OUTPUT_DIRS = new Set(["dist", "build", "lib", "out", "esm", "cjs", "es", "es6", "umd", "types", "typings", "generated", "compiled", "output", "target", "bundled", "bundle"]);
const SOURCE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".jsx", ".js", ".mjs", ".cjs", ".coffee", ".svelte", ".vue"];
const SRC_DIRS = ["", "src/", "source/", "lib/", "app/", "sources/"];
const LIFECYCLE = ["preinstall", "install", "postinstall", "prepare", "prepublish"];

export function hasBuildScript(scripts: Record<string, string> | undefined): boolean {
  if (!scripts) return false;
  for (const [k, v] of Object.entries(scripts)) {
    if (BUILD_SCRIPT_KEYS.has(k)) return true;
    if (typeof v === "string" && BUILD_TOOLS.test(v)) return true;
  }
  return false;
}

const IGNORABLE_KEYS = new Set([
  "gitHead", "readme", "readmeFilename", "_id", "_from", "_resolved", "_nodeVersion", "_npmVersion", "_npmUser", "_shasum", "_hasShrinkwrap",
  "_npmOperationalInternal", "_requested", "_where", "_phantomChildren", "_args", "_inBundle", "_inCache", "_location", "_optional", "_requiredBy",
  "_spec", "_development", "_integrity", "bugs", "homepage", "repository", "funding", "devDependencies", "directories", "mcpName", "contributors", "keywords",
]);
/** developer-tooling fields that publish tooling routinely strips; only REMOVAL is treated as benign */
const REMOVAL_OK = new Set(["packageManager", "pnpm", "nx", "workspaces", "volta", "husky", "lint-staged", "resolutions", "overrides", "publishConfig", "private", "jest", "eslintConfig", "prettier", "babel", "release", "commitlint", "config", "devEngines", "simple-git-hooks", "lint-staged"]);
const DEP_KEYS = ["dependencies", "peerDependencies", "optionalDependencies"];

function normBin(b: unknown, name: unknown): unknown {
  const strip = (s: unknown) => (typeof s === "string" ? s.replace(/^\.\//, "") : s);
  if (typeof b === "string") return { [String(name ?? "")]: strip(b) };
  if (b && typeof b === "object") return Object.fromEntries(Object.entries(b as Record<string, unknown>).map(([k, v]) => [k, strip(v)]));
  return b;
}

export interface ManifestDiffResult {
  keys: string[]; // differences that remain unexplained
  notes: string[]; // differences that were explained (and how)
  hint?: string;
}

/** Compare tarball package.json with the repo one. Explained differences go to `notes`, the rest to `keys`. */
export function manifestCompare(published: Buffer, repoBuf: Buffer | undefined): ManifestDiffResult {
  if (!repoBuf) return { keys: ["(no package.json in source directory)"], notes: [] };
  let a: any;
  let b: any;
  try {
    a = JSON.parse(published.toString("utf8"));
    b = JSON.parse(repoBuf.toString("utf8"));
  } catch {
    return { keys: ["(unparseable)"], notes: [] };
  }
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const diff: string[] = [];
  const notes: string[] = [];
  const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
  for (const k of keys) {
    if (IGNORABLE_KEYS.has(k)) continue;
    if (k === "bin") {
      if (!same(normBin(a.bin, a.name), normBin(b.bin, b.name))) diff.push(k);
      continue;
    }
    if (same(a[k], b[k])) continue;
    if (k === "version" && typeof a.version === "string" && typeof b.version === "string") {
      notes.push(`version stamped at release (commit ${b.version}, published ${a.version})`);
      continue;
    }
    // publishConfig overrides (pnpm/yarn apply them at publish time)
    if (b.publishConfig && k in b.publishConfig && same(a[k], b.publishConfig[k])) {
      notes.push(`${k} taken from publishConfig`);
      continue;
    }
    if (a[k] === undefined && REMOVAL_OK.has(k)) {
      notes.push(`${k} removed (developer tooling field)`);
      continue;
    }
    if (k === "scripts" && a.scripts && b.scripts) {
      const added = Object.entries(a.scripts).filter(([n, v]) => b.scripts[n] !== v);
      if (added.length === 0) {
        notes.push(`${Object.keys(b.scripts).length - Object.keys(a.scripts).length} script(s) removed`);
        continue;
      }
    }
    if (k === "scripts" && a.scripts === undefined) {
      notes.push("scripts removed");
      continue;
    }
    if (DEP_KEYS.includes(k)) {
      const av = a[k] ?? {};
      const bv = b[k] ?? {};
      let ok = true;
      let ws = 0;
      let removed = 0;
      for (const n of Object.keys(av)) {
        if (!(n in bv)) ok = false; // a dependency that is not in the commit
        else if (av[n] !== bv[n]) {
          if (typeof bv[n] === "string" && /^(workspace|catalog):/.test(bv[n]) && typeof av[n] === "string") ws++;
          else ok = false;
        }
      }
      for (const n of Object.keys(bv)) if (!(n in av)) removed++;
      if (ok) {
        if (ws) notes.push(`${ws} workspace:/catalog: specifier(s) resolved in ${k}`);
        if (removed) notes.push(`${removed} entr${removed === 1 ? "y" : "ies"} removed from ${k} (bundled or dev-only)`);
        continue;
      }
    }
    diff.push(k);
  }
  return { keys: diff.sort(), notes };
}

/** backwards compatible wrapper: null when nothing unexplained remains */
export function manifestDiff(published: Buffer, repoBuf: Buffer | undefined): { keys: string[]; hint?: string; notes: string[] } | null {
  const r = manifestCompare(published, repoBuf);
  return r.keys.length === 0 ? null : r;
}

function stamped(tar: Buffer, repo: Buffer, tv: string, rv: string): boolean {
  if (tv === rv || tar.length > 2 * 1024 * 1024 || repo.length > 2 * 1024 * 1024) return false;
  const T = tar.toString("latin1").split(tv).join("\u0000V\u0000");
  const R = repo.toString("latin1").split(rv).join("\u0000V\u0000");
  return T === R && T.includes("\u0000V\u0000");
}

export function classifyTarball(files: TarballFile[], dir: string, idx: RepoIndex, ctx: ClassifyContext | Record<string, string> | undefined): Classification {
  const cx: ClassifyContext = ctx && "scripts" in (ctx as object) ? (ctx as ClassifyContext) : { scripts: ctx as Record<string, string> | undefined };
  const counts: Record<FileClass, number> = {
    identical: 0, "eol-only": 0, copied: 0, "manifest-normalized": 0, "version-stamped": 0, "build-output": 0, "bundled-dependency": 0, modified: 0, "manifest-diff": 0, unexplained: 0,
  };
  const findings: FileFinding[] = [];
  const manifestNotes: string[] = [];
  const stampCandidates: string[] = [];
  const buildScript = hasBuildScript(cx.scripts);
  const lifecycleText = LIFECYCLE.map((k) => cx.scripts?.[k] ?? "").join("\n");
  let unmapped = 0;
  const prefix = dir ? `${dir}/` : "";
  const add = (c: FileClass, path: string, detail?: string) => {
    counts[c]++;
    if (c !== "identical") findings.push({ path, class: c, detail });
  };

  for (const f of files) {
    const rf = idx.files.get(prefix + f.path);
    if (rf && rf.sha256 === f.sha256) {
      add("identical", f.path);
      continue;
    }
    if (f.path === "package.json") {
      const d = manifestCompare(f.data ?? Buffer.alloc(0), idx.manifests.get(prefix + "package.json"));
      if (d.keys.length === 0) {
        add("manifest-normalized", f.path, d.notes.length ? d.notes.join("; ") : "only npm-normalised fields differ");
        manifestNotes.push(...d.notes);
      } else add("manifest-diff", f.path, `differs in: ${d.keys.join(", ")}${d.notes.length ? ` (explained: ${d.notes.join("; ")})` : ""}`);
      continue;
    }
    if (rf && f.data && sha(lfNormalize(f.data)) === rf.sha256Lf) {
      add("eol-only", f.path, "identical after CRLF->LF");
      continue;
    }
    if (rf) {
      const rb = cx.repoBytes?.get(prefix + f.path);
      if (rb && f.data && cx.tarballVersion && cx.repoVersion && stamped(f.data, rb, cx.tarballVersion, cx.repoVersion)) {
        add("version-stamped", f.path, `identical to the commit once version ${cx.repoVersion} is read as ${cx.tarballVersion}`);
        continue;
      }
      if (!cx.repoBytes && f.data && cx.tarballVersion && cx.repoVersion && cx.tarballVersion !== cx.repoVersion && f.data.includes(cx.tarballVersion)) stampCandidates.push(prefix + f.path);
      add("modified", f.path, `bytes differ from ${prefix + f.path} (tarball ${f.size} B, source ${rf.size} B)`);
      continue;
    }
    const orig = idx.byHash.get(f.sha256);
    if (orig) {
      add("copied", f.path, `identical to ${orig} in the repository`);
      continue;
    }
    // not in the repo: bundled dependency or build output?
    if (cx.bundled && f.path.startsWith("node_modules/")) {
      add("bundled-dependency", f.path);
      continue;
    }
    const referencedByInstallScript = lifecycleText.includes(f.path) || lifecycleText.includes("./" + f.path);
    const segs = f.path.split("/");
    const inOutDir = segs.length > 1 && segs.slice(0, -1).some((s) => OUTPUT_DIRS.has(s));
    const counterpart = hasCounterpart(f.path, prefix, idx);
    if (buildScript && !referencedByInstallScript && (inOutDir || counterpart)) {
      add("build-output", f.path, counterpart ? undefined : "no source counterpart found");
      if (!counterpart) unmapped++;
      continue;
    }
    add("unexplained", f.path, referencedByInstallScript ? "not in repository and run by an install script" : buildScript ? "not in repository and not in a build output directory" : "not in repository and package has no build script");
  }
  return { counts, total: files.length, findings, buildOutputUnmapped: unmapped, hasBuildScript: buildScript, manifestNotes, stampCandidates };
}

function hasCounterpart(p: string, prefix: string, idx: RepoIndex): boolean {
  let rest = p;
  const segs = p.split("/");
  if (segs.length > 1 && OUTPUT_DIRS.has(segs[0])) rest = segs.slice(1).join("/");
  const stem = rest.replace(/\.map$/, "").replace(/\.d\.[mc]?ts$/, "").replace(/\.[mc]?jsx?$/, "");
  for (const sd of SRC_DIRS)
    for (const ext of SOURCE_EXTS) if (idx.files.has(prefix + sd + stem + ext)) return true;
  return false;
}
