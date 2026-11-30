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
  | "not-in-source";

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
  /** the package was published from a subdirectory of the source (main/types/bin lost this prefix), e.g. "dist" */
  publishRoot?: string;
  /**
   * `exports` was regenerated for a package published from a subdirectory: `keys` still contains "exports", and
   * the caller may drop it once every target here resolves to build output in the tarball (see classifyTarball).
   */
  pendingExports?: string[];
}

/** placeholder tokens a release script replaces with the published version */
const VERSION_TOKEN_G = /\{\{\s*version\s*\}\}|__VERSION__|%VERSION%|\$\{VERSION\}/gi;
const VERSION_TOKEN = /\{\{\s*version\s*\}\}|__VERSION__|%VERSION%|\$\{VERSION\}/i;
const PATH_KEYS = ["main", "module", "types", "typings", "browser"];
const noDot = (s: string) => s.replace(/^\.\//, "");

/** every string in a manifest value with a leading "./" removed and, when `strip` is set, that directory prefix removed */
function normPaths(x: unknown, strip?: string): unknown {
  if (typeof x === "string") {
    const n = noDot(x);
    return strip && n.startsWith(strip + "/") ? n.slice(strip.length + 1) : n;
  }
  if (Array.isArray(x)) return x.map((v) => normPaths(v, strip));
  if (x && typeof x === "object") return Object.fromEntries(Object.entries(x as object).map(([k, v]) => [k, normPaths(v, strip)]));
  return x;
}
/** relative file targets of an exports map (string leaves); null when a leaf is not a plain "./..." path */
function exportTargets(x: unknown, out: string[] = []): string[] | null {
  if (x === null) return out;
  if (typeof x === "string") {
    if (!x.startsWith("./") || x.includes("..")) return null;
    out.push(x.slice(2));
    return out;
  }
  if (Array.isArray(x)) return x.every((v) => exportTargets(v, out)) ? out : null;
  if (x && typeof x === "object") return Object.values(x as object).every((v) => exportTargets(v, out)) ? out : null;
  return null;
}

/** documentation files a prepack step copies from the repository root (README, LICENSE, CHANGELOG, NOTICE, ...) */
const DOC_FILE = /^(readme|licen[sc]e|copying|notice|changelog|changes|history|authors|contributors|security|code[_-]of[_-]conduct)(\.[a-z0-9]+)*$/i;
export const isDocFile = (p: string): boolean => DOC_FILE.test(p.split("/").pop() ?? "");
/** test fixtures are not the source of a published file */
const TEST_PATH = /(^|\/)(tests?|__tests__|__fixtures__|fixtures?|__mocks__|mocks?|testdata)\//i;
export const isTestPath = (p: string): boolean => TEST_PATH.test(p);
/**
 * May a published file be accepted as a verified copy of a repository file with the same bytes (`orig`)? Never when empty
 * or when the bytes come from a test directory. When the file's own path exists in the commit with other bytes, only for
 * documentation files (README, LICENSE, ...): code that was swapped for the bytes of another file is `modified`.
 */
export function acceptCopy(path: string, size: number, orig: string | undefined, ownPathExists: boolean): orig is string {
  if (!orig || size === 0 || isTestPath(orig)) return false;
  return ownPathExists ? isDocFile(path) && isDocFile(orig) : true;
}

/** `dist` when the repository says dist/index.js and the tarball says ./index.js (published from a subdirectory) */
function detectPublishRoot(a: any, b: any): string | null {
  let found: string | null = null;
  for (const k of ["main", "types", "module", "typings"]) {
    if (typeof a[k] !== "string" || typeof b[k] !== "string") continue;
    const x = noDot(b[k]);
    const y = noDot(a[k]);
    if (x === y) continue;
    if (x.length > y.length + 1 && x.endsWith("/" + y)) {
      const pre = x.slice(0, x.length - y.length - 1);
      if (found && found !== pre) return null;
      found = pre;
    } else return null;
  }
  return found;
}

/** a published dependency specifier that is just the published version where the commit holds a placeholder */
function stampSpec(dep: string, pkgName: unknown, pubSpec: unknown, repoSpec: unknown, pv: unknown, rv: unknown): boolean {
  if (typeof pubSpec !== "string" || typeof repoSpec !== "string" || typeof pv !== "string" || typeof pkgName !== "string") return false;
  // only the package's own family (same name, name-suffix or same scope) is released in lockstep with it
  const scope = pkgName.startsWith("@") ? pkgName.slice(0, pkgName.indexOf("/") + 1) : "";
  const base = scope ? pkgName.slice(scope.length) : pkgName;
  if (!(dep === pkgName || dep.startsWith(pkgName + "-") || (scope !== "" && dep.startsWith(scope)) || dep.startsWith(`@${base}/`))) return false;
  const pm = pubSpec.match(/^([\^~]|>=)?(.+)$/);
  const rm = repoSpec.match(/^([\^~]|>=)?(.+)$/);
  if (!pm || !rm || pm[2] !== pv) return false;
  const core = rm[2];
  return (typeof rv === "string" && core === rv) || /^0\.0\.0(-[0-9A-Za-z.-]+)?$/.test(core) || /^(\*|latest)$/.test(repoSpec) || VERSION_TOKEN.test(repoSpec);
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
  const publishRoot = detectPublishRoot(a, b) ?? undefined;
  let pendingExports: string[] | undefined;
  for (const k of keys) {
    if (IGNORABLE_KEYS.has(k)) continue;
    if (k === "bin") {
      const pubBin = normBin(a.bin, a.name);
      const repoBin = normBin(b.bin, b.name);
      if (same(pubBin, repoBin)) continue;
      // published from a subdirectory: the commit's bin with that prefix removed, nothing else
      if (publishRoot && b.bin !== undefined && same(normPaths(pubBin), normPaths(repoBin, publishRoot))) notes.push(`bin: ${publishRoot}/ prefix removed`);
      else diff.push(k);
      continue;
    }
    if (same(a[k], b[k])) continue;
    if (publishRoot && PATH_KEYS.includes(k) && b[k] !== undefined && same(normPaths(a[k]), normPaths(b[k], publishRoot))) {
      notes.push(`${k}: ${publishRoot}/ prefix removed`);
      continue;
    }
    if (publishRoot && k === "exports" && b.exports !== undefined) {
      if (same(normPaths(a.exports), normPaths(b.exports, publishRoot))) {
        notes.push(`exports: ${publishRoot}/ prefix removed`);
        continue;
      }
      const t = exportTargets(a.exports);
      if (t && t.length > 0) {
        diff.push(k);
        pendingExports = t;
        continue;
      }
    }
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
      let st = 0;
      let removed = 0;
      for (const n of Object.keys(av)) {
        if (!(n in bv)) ok = false; // a dependency that is not in the commit
        else if (av[n] !== bv[n]) {
          if (typeof bv[n] === "string" && /^(workspace|catalog):/.test(bv[n]) && typeof av[n] === "string") ws++;
          else if (stampSpec(n, a.name, av[n], bv[n], a.version, b.version)) st++;
          else ok = false;
        }
      }
      for (const n of Object.keys(bv)) if (!(n in av)) removed++;
      if (ok) {
        if (ws) notes.push(`${ws} workspace:/catalog: specifier(s) resolved in ${k}`);
        if (st) notes.push(`${st} specifier(s) in ${k} set to the published version ${a.version}`);
        if (removed) notes.push(`${removed} entr${removed === 1 ? "y" : "ies"} removed from ${k} (bundled or dev-only)`);
        continue;
      }
    }
    diff.push(k);
  }
  return { keys: diff.sort(), notes, publishRoot, pendingExports };
}

/** backwards compatible wrapper: null when nothing unexplained remains */
export function manifestDiff(published: Buffer, repoBuf: Buffer | undefined): { keys: string[]; hint?: string; notes: string[]; publishRoot?: string } | null {
  const r = manifestCompare(published, repoBuf);
  return r.keys.length === 0 ? null : r;
}

/** text identical to the commit once the commit's version (or a {{VERSION}} style token) is read as the published version; returns what was read as the version, or null */
function stamped(tar: Buffer, repo: Buffer, tv: string, rv: string | undefined): string | null {
  if (tar.length > 2 * 1024 * 1024 || repo.length > 2 * 1024 * 1024) return null;
  const M = "\u0000V\u0000";
  const T = tar.toString("latin1").split(tv).join(M);
  const rt = repo.toString("latin1");
  const token = rt.match(VERSION_TOKEN)?.[0];
  let R = rt.replace(VERSION_TOKEN_G, M);
  if (rv && rv !== tv) R = R.split(rv).join(M);
  if (rv !== tv) R = R.split(tv).join(M);
  if (!(T === R && T.includes(M))) return null;
  const parts: string[] = [];
  if (token) parts.push(`the placeholder ${token}`);
  if (rv && rv !== tv && rt.includes(rv)) parts.push(`the commit's version ${rv}`);
  return parts.length ? parts.join(" and ") : "the commit's own version string";
}

/** JSON files (server.json, ...) that differ from the commit only where a version-named field holds exactly the published version */
function jsonStamped(tar: Buffer, repo: Buffer, tv: string): boolean {
  if (tar.length > 2 * 1024 * 1024 || repo.length > 2 * 1024 * 1024) return false;
  let a: unknown;
  let b: unknown;
  try {
    a = JSON.parse(tar.toString("utf8"));
    b = JSON.parse(repo.toString("utf8"));
  } catch {
    return false;
  }
  let hits = 0;
  const walk = (x: unknown, y: unknown, key: string): boolean => {
    if (typeof x === "string" && typeof y === "string") {
      if (x === y) return true;
      if (x === tv && /version/i.test(key)) {
        hits++;
        return true;
      }
      return false;
    }
    if (Array.isArray(x) && Array.isArray(y)) return x.length === y.length && x.every((v, i) => walk(v, y[i], key));
    if (x && y && typeof x === "object" && typeof y === "object" && !Array.isArray(x) && !Array.isArray(y)) {
      const kx = Object.keys(x as object);
      const ky = Object.keys(y as object);
      return kx.length === ky.length && kx.every((k) => k in (y as object) && walk((x as any)[k], (y as any)[k], k));
    }
    return JSON.stringify(x) === JSON.stringify(y);
  };
  return walk(a, b, "") && hits > 0;
}

// ------------------------------------------------------------ output directories
const dirsCache = new WeakMap<RepoIndex, Set<string>>();
/** every directory that holds at least one tracked file */
function repoDirs(idx: RepoIndex): Set<string> {
  let d = dirsCache.get(idx);
  if (!d) {
    d = new Set<string>();
    for (const p of idx.files.keys()) {
      let i = p.lastIndexOf("/");
      while (i > 0) {
        const a = p.slice(0, i);
        if (d.has(a)) break;
        d.add(a);
        i = a.lastIndexOf("/");
      }
    }
    dirsCache.set(idx, d);
  }
  return d;
}

const joinNorm = (...parts: string[]): string | null => {
  const out: string[] = [];
  for (const seg of parts.join("/").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (!out.length) return null;
      out.pop();
    } else out.push(seg);
  }
  return out.join("/");
};

/** outDir / rootDir declared by tsconfig*.json files under the package directory, relative to it */
function tsconfigDirs(idx: RepoIndex, prefix: string): { outDirs: string[]; rootDirs: string[] } {
  const outDirs = new Set<string>();
  const rootDirs = new Set<string>();
  for (const [p, buf] of idx.configs ?? []) {
    if (prefix && !p.startsWith(prefix)) continue;
    const rel = p.slice(prefix.length);
    const here = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
    const text = buf.toString("utf8");
    const o = text.match(/"outDir"\s*:\s*"([^"]+)"/);
    const r = text.match(/"rootDir"\s*:\s*"([^"]+)"/);
    const od = o ? joinNorm(here, o[1]) : null;
    const rd = r ? joinNorm(here, r[1]) : null;
    if (od) outDirs.add(od);
    if (rd) rootDirs.add(rd);
  }
  return { outDirs: [...outDirs], rootDirs: [...rootDirs] };
}

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** what a compiler or bundler emits; a non-standard output directory only explains files like these */
const COMPILER_ARTEFACT = /\.(?:[cm]?jsx?|d\.[cm]?ts|map|tsbuildinfo)$/i;

/**
 * Is any ancestor directory of `path` a build output? `std`: a conventional name (dist, build, lib, ...).
 * Otherwise (`std: false`) the directory was derived: a tsconfig outDir, a directory a script names and the
 * repository does not track, or the package root of a package published from a subdirectory.
 */
function outputDirOf(path: string, prefix: string, idx: RepoIndex, derived: string[], scriptsText: string, publishRoot: boolean): { dir: string; std: boolean } | null {
  const segs = path.split("/");
  if (segs.length >= 2) {
    const std = segs.slice(0, -1).find((sg) => OUTPUT_DIRS.has(sg));
    if (std) return { dir: std, std: true };
  }
  if (publishRoot) return { dir: "(package root, published from a subdirectory)", std: false };
  if (segs.length < 2) return null;
  const dirs = repoDirs(idx);
  for (let n = 1; n < segs.length; n++) {
    const a = segs.slice(0, n).join("/");
    if (derived.includes(a)) return { dir: a, std: false };
    if (scriptsText && !dirs.has(prefix + a) && new RegExp(`(^|[\\s"'=:>(])(\\./)?${escRe(a)}(/|[\\s"';&|)]|$)`).test(scriptsText)) return { dir: a, std: false };
  }
  return null;
}

/** scripts that produce files for the package: only these can name an output directory */
const BUILD_SCRIPT_KEY = /^(?:pre|post)?(?:build|compile|bundle|dist|generate|codegen|assets)(?:[:._-].*)?$|^(?:prepare|prepack|prepublish|prepublishOnly|postpack)$/;

const hintCache = new WeakMap<RepoIndex, Map<string, Map<string, string>>>();
/** a source file with the same base name somewhere under src/ source/ lib/ of the package directory (a hint, not proof) */
function sourceHint(p: string, prefix: string, idx: RepoIndex): string | null {
  let byPrefix = hintCache.get(idx);
  if (!byPrefix) hintCache.set(idx, (byPrefix = new Map()));
  let m = byPrefix.get(prefix);
  if (!m) {
    m = new Map();
    for (const f of idx.files.keys()) {
      if (!f.startsWith(prefix) || !/(^|\/)(src|source|sources|lib)\//.test(f) || /(^|\/)(test|tests|__tests__|spec)\//.test(f)) continue;
      if (/\.(test|spec)\./.test(f) || /\.d\.[mc]?ts$/.test(f)) continue;
      const ext = SOURCE_EXTS.find((e) => f.endsWith(e));
      if (!ext) continue;
      const stem = f.slice(f.lastIndexOf("/") + 1, f.length - ext.length);
      if (!m.has(stem)) m.set(stem, f);
    }
    byPrefix.set(prefix, m);
  }
  const base = (p.split("/").pop() ?? "").replace(/\.map$/, "").replace(/\.d\.[mc]?ts$/, "").replace(/\.[mc]?jsx?$/, "");
  return m.get(base) ?? null;
}

export function classifyTarball(files: TarballFile[], dir: string, idx: RepoIndex, ctx: ClassifyContext | Record<string, string> | undefined): Classification {
  const cx: ClassifyContext = ctx && "scripts" in (ctx as object) ? (ctx as ClassifyContext) : { scripts: ctx as Record<string, string> | undefined };
  const counts: Record<FileClass, number> = {
    identical: 0, "eol-only": 0, copied: 0, "manifest-normalized": 0, "version-stamped": 0, "build-output": 0, "bundled-dependency": 0, modified: 0, "manifest-diff": 0, "not-in-source": 0,
  };
  const findings: FileFinding[] = [];
  const manifestNotes: string[] = [];
  const stampCandidates: string[] = [];
  const buildScript = hasBuildScript(cx.scripts);
  const scriptsText = Object.entries(cx.scripts ?? {})
    .filter(([k, v]) => BUILD_SCRIPT_KEY.test(k) && typeof v === "string")
    .map(([, v]) => v)
    .join("\n");
  const ts = tsconfigDirs(idx, dir ? `${dir}/` : "");
  const tarPkg = files.find((x) => x.path === "package.json");
  const pjCompare = tarPkg ? manifestCompare(tarPkg.data ?? Buffer.alloc(0), idx.manifests.get((dir ? `${dir}/` : "") + "package.json")) : undefined;
  const publishRoot = !!pjCompare?.publishRoot;
  const lifecycleText = LIFECYCLE.map((k) => cx.scripts?.[k] ?? "").join("\n");
  let unmapped = 0;
  let pkgJudged = false;
  const prefix = dir ? `${dir}/` : "";
  const info = new Map<string, { cls: FileClass; mapped: boolean }>();
  const add = (c: FileClass, path: string, detail?: string, mapped = false) => {
    counts[c]++;
    info.set(path, { cls: c, mapped });
    if (c !== "identical") findings.push({ path, class: c, detail });
  };

  for (const f of files) {
    const rf = idx.files.get(prefix + f.path);
    if (rf && rf.sha256 === f.sha256) {
      add("identical", f.path);
      if (f.path === "package.json") pkgJudged = true;
      continue;
    }
    if (f.path === "package.json") continue; // judged after the other files (its exports map may point at them)
    if (rf && f.data && sha(lfNormalize(f.data)) === rf.sha256Lf) {
      add("eol-only", f.path, "identical after CRLF->LF");
      continue;
    }
    // The bytes exist elsewhere in the commit (a prepack copy of LICENSE, docs/ copied into the package). Not a verified
    // copy when empty, when they come from a test directory, or when this path exists with other bytes and the file is
    // not a documentation file (see acceptCopy); then it stays flagged with the other path in the detail.
    const orig = f.size > 0 ? idx.byHash.get(f.sha256) : undefined;
    if (acceptCopy(f.path, f.size, orig, !!rf)) {
      add("copied", f.path, rf ? `identical to ${orig} in the repository (${prefix + f.path} holds different bytes)` : `identical to ${orig} in the repository`);
      continue;
    }
    const equalNote = orig ? `; bytes equal ${orig}` : "";
    if (rf) {
      const rb = cx.repoBytes?.get(prefix + f.path);
      if (rb && f.data && cx.tarballVersion) {
        const how = stamped(f.data, rb, cx.tarballVersion, cx.repoVersion);
        if (how) {
          add("version-stamped", f.path, `identical to the commit once ${how} is read as ${cx.tarballVersion}`);
          continue;
        }
        if (/\.json$/i.test(f.path) && jsonStamped(f.data, rb, cx.tarballVersion)) {
          add("version-stamped", f.path, `identical to the commit except for version-named field(s) set to the published ${cx.tarballVersion}`);
          continue;
        }
      }
      if (!cx.repoBytes && f.data && cx.tarballVersion && f.data.includes(cx.tarballVersion)) stampCandidates.push(prefix + f.path);
      add("modified", f.path, `bytes differ from ${prefix + f.path} (tarball ${f.size} B, source ${rf.size} B)${equalNote}`);
      continue;
    }
    // not in the repo: bundled dependency or build output?
    if (cx.bundled && f.path.startsWith("node_modules/")) {
      add("bundled-dependency", f.path);
      continue;
    }
    const referencedByInstallScript = lifecycleText.includes(f.path) || lifecycleText.includes("./" + f.path);
    const od = buildScript ? outputDirOf(f.path, prefix, idx, ts.outDirs, scriptsText, publishRoot) : null;
    const counterpart = hasCounterpart(f.path, prefix, idx, ts.outDirs, ts.rootDirs);
    // a derived output directory explains compiler artefacts (and files with a source counterpart), not arbitrary data files
    const outDir = od && (od.std || COMPILER_ARTEFACT.test(f.path)) ? od.dir : null;
    const nonArtefact = !!od && !outDir;
    const hint = !counterpart && od ? sourceHint(f.path, prefix, idx) : null;
    if (buildScript && !referencedByInstallScript && (outDir || counterpart || /\.tsbuildinfo$/.test(f.path))) {
      // a by-name hint is only a hint: it is printed, but it never makes the file "mapped" or lowers the unmapped count
      add("build-output", f.path, counterpart ? undefined : hint ? `no source counterpart found; possible source: ${hint}` : "no source counterpart found", !!counterpart);
      if (!counterpart) unmapped++;
      continue;
    }
    add(
      "not-in-source",
      f.path,
      (referencedByInstallScript
        ? buildScript && counterpart
          ? `build output of ${counterpart}, run by an install script (only --rebuild can verify it)`
          : buildScript && outDir
            ? `in a build output directory with no source counterpart${hint ? ` (possible source: ${hint})` : ""}, run by an install script`
            : "not in repository and run by an install script"
        : buildScript
          ? nonArtefact
            ? "in a generated directory, but not a compiler artefact and not in the repository"
            : "not in repository and not in a build output directory"
          : "not in repository and package has no build script") + equalNote,
    );
  }

  if (tarPkg && pjCompare && !pkgJudged) {
    let keys = pjCompare.keys;
    const notes = [...pjCompare.notes];
    let why = "";
    if (keys.includes("exports") && pjCompare.pendingExports && pjCompare.publishRoot) {
      const bad = badExportTarget(pjCompare.pendingExports, files, info);
      if (!bad) {
        keys = keys.filter((k) => k !== "exports");
        notes.push(`exports regenerated for publishing from ${pjCompare.publishRoot}/; every target is build output with a source counterpart in this tarball`);
      } else why = ` (exports target ${bad} is not build output with a source counterpart in the tarball)`;
    }
    if (keys.length === 0) {
      add("manifest-normalized", "package.json", notes.length ? notes.join("; ") : "only npm-normalised fields differ");
      manifestNotes.push(...notes);
    } else add("manifest-diff", "package.json", `differs in: ${keys.join(", ")}${why}${notes.length ? ` (explained: ${notes.join("; ")})` : ""}`);
  }
  return { counts, total: files.length, findings, buildOutputUnmapped: unmapped, hasBuildScript: buildScript, manifestNotes, stampCandidates };
}

/** first exports target that is not build output (with a source counterpart) or verified content in the tarball; null when all are */
function badExportTarget(targets: string[], files: TarballFile[], info: Map<string, { cls: FileClass; mapped: boolean }>): string | null {
  const okClass = (c: FileClass) => VERIFIED_CLASSES.includes(c);
  for (const t of targets) {
    if (t.includes("*")) {
      const re = new RegExp("^" + t.split("*").map(escRe).join(".*") + "$");
      const hits = files.filter((f) => f.path !== "package.json" && re.test(f.path)).map((f) => info.get(f.path));
      if (hits.length === 0 || hits.some((h) => !h || !(okClass(h.cls) || (h.cls === "build-output" && h.mapped)))) return t;
      if (!hits.some((h) => h && h.cls === "build-output")) return t;
    } else {
      const h = info.get(t);
      if (!h || !(okClass(h.cls) || (h.cls === "build-output" && h.mapped))) return t;
    }
  }
  return null;
}

/** the repository path a published (built) file most plausibly comes from, or null */
function hasCounterpart(p: string, prefix: string, idx: RepoIndex, outDirs: string[], rootDirs: string[]): string | null {
  let rest = p;
  const segs = p.split("/");
  const derived = outDirs.find((d) => d && p.startsWith(d + "/"));
  if (derived) rest = p.slice(derived.length + 1);
  else if (segs.length > 1 && OUTPUT_DIRS.has(segs[0])) rest = segs.slice(1).join("/");
  const stem = rest.replace(/\.map$/, "").replace(/\.d\.[mc]?ts$/, "").replace(/\.[mc]?jsx?$/, "");
  const srcDirs = [...rootDirs.map((r) => (r ? r + "/" : "")), ...SRC_DIRS];
  for (const sd of srcDirs)
    for (const ext of SOURCE_EXTS) if (idx.files.has(prefix + sd + stem + ext)) return prefix + sd + stem + ext;
  if (derived || rest !== p) for (const sd of srcDirs) if (idx.files.has(prefix + sd + rest)) return prefix + sd + rest; // a non-code asset copied by the build
  return null;
}
