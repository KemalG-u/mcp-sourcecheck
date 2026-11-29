// P4: classify every file of the published tarball against the source commit.
import type { RepoIndex } from "./git.js";
import { lfNormalize, sha } from "./git.js";

export type FileClass = "identical" | "eol-only" | "copied" | "manifest-normalized" | "build-output" | "modified" | "manifest-diff" | "unexplained";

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
}

const BUILD_SCRIPT_KEYS = new Set(["build", "compile", "prepare", "prepack", "prepublish", "prepublishOnly", "postbuild", "bundle", "dist", "tsc"]);
const BUILD_TOOLS = /\b(tsc|esbuild|rollup|webpack|vite|babel|tsup|swc|ncc|pkgroll|unbuild|bun build|parcel|microbundle|shx)\b/;
const OUTPUT_DIRS = new Set(["dist", "build", "lib", "out", "esm", "cjs", "es", "es6", "umd", "types", "typings", "generated", "compiled", "output", "target"]);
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

function normBin(b: unknown, name: unknown): unknown {
  const strip = (s: unknown) => (typeof s === "string" ? s.replace(/^\.\//, "") : s);
  if (typeof b === "string") return { [String(name ?? "")]: strip(b) };
  if (b && typeof b === "object") return Object.fromEntries(Object.entries(b as Record<string, unknown>).map(([k, v]) => [k, strip(v)]));
  return b;
}

/** Compare tarball package.json with the repo one. Returns null when only npm-normalisation differences exist. */
export function manifestDiff(published: Buffer, repoBuf: Buffer | undefined): { keys: string[]; hint?: string } | null {
  if (!repoBuf) return { keys: ["(no package.json in source directory)"] };
  let a: any;
  let b: any;
  try {
    a = JSON.parse(published.toString("utf8"));
    b = JSON.parse(repoBuf.toString("utf8"));
  } catch {
    return { keys: ["(unparseable)"] };
  }
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const diff: string[] = [];
  let workspaceHint = false;
  for (const k of keys) {
    if (IGNORABLE_KEYS.has(k)) continue;
    if (k === "bin") {
      if (JSON.stringify(normBin(a.bin, a.name)) !== JSON.stringify(normBin(b.bin, b.name))) diff.push(k);
      continue;
    }
    if (JSON.stringify(a[k]) === JSON.stringify(b[k])) continue;
    if (["dependencies", "peerDependencies", "optionalDependencies"].includes(k) && a[k] && b[k]) {
      // pnpm/yarn replace workspace:/catalog: specifiers at publish time
      const names = new Set([...Object.keys(a[k]), ...Object.keys(b[k])]);
      let onlyWs = true;
      for (const n of names) {
        const av = a[k][n];
        const bv = b[k][n];
        if (av === bv) continue;
        if (typeof bv === "string" && /^(workspace|catalog):/.test(bv) && typeof av === "string") {
          workspaceHint = true;
          continue;
        }
        onlyWs = false;
      }
      if (onlyWs) continue;
    }
    diff.push(k);
  }
  if (diff.length === 0) return null;
  return { keys: diff.sort(), hint: workspaceHint ? "workspace:/catalog: specifiers resolved at publish" : undefined };
}

export function classifyTarball(files: TarballFile[], dir: string, idx: RepoIndex, scripts: Record<string, string> | undefined): Classification {
  const counts: Record<FileClass, number> = {
    identical: 0, "eol-only": 0, copied: 0, "manifest-normalized": 0, "build-output": 0, modified: 0, "manifest-diff": 0, unexplained: 0,
  };
  const findings: FileFinding[] = [];
  const buildScript = hasBuildScript(scripts);
  const lifecycleText = LIFECYCLE.map((k) => scripts?.[k] ?? "").join("\n");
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
      const d = manifestDiff(f.data ?? Buffer.alloc(0), idx.manifests.get(prefix + "package.json"));
      if (d === null) add("manifest-normalized", f.path, "only npm-normalised fields differ");
      else add("manifest-diff", f.path, `differs in: ${d.keys.join(", ")}${d.hint ? ` (${d.hint})` : ""}`);
      continue;
    }
    if (rf && f.data && sha(lfNormalize(f.data)) === rf.sha256Lf) {
      add("eol-only", f.path, "identical after CRLF->LF");
      continue;
    }
    if (rf) {
      add("modified", f.path, `bytes differ from ${prefix + f.path} (tarball ${f.size} B, source ${rf.size} B)`);
      continue;
    }
    const orig = idx.byHash.get(f.sha256);
    if (orig) {
      add("copied", f.path, `identical to ${orig} in the repository`);
      continue;
    }
    // not in repo: build output?
    const referencedByInstallScript = lifecycleText.includes(f.path) || lifecycleText.includes("./" + f.path);
    const first = f.path.split("/")[0];
    const inOutDir = f.path.includes("/") && OUTPUT_DIRS.has(first);
    const counterpart = hasCounterpart(f.path, prefix, idx);
    if (buildScript && !referencedByInstallScript && (inOutDir || counterpart)) {
      add("build-output", f.path, counterpart ? undefined : "no source counterpart found");
      if (!counterpart) unmapped++;
      continue;
    }
    add("unexplained", f.path, referencedByInstallScript ? "not in repository and run by an install script" : buildScript ? "not in repository and not in a build output directory" : "not in repository and package has no build script");
  }
  return { counts, total: files.length, findings, buildOutputUnmapped: unmapped, hasBuildScript: buildScript };
}

function hasCounterpart(p: string, prefix: string, idx: RepoIndex): boolean {
  let rest = p;
  const segs = p.split("/");
  if (segs.length > 1 && OUTPUT_DIRS.has(segs[0])) rest = segs.slice(1).join("/");
  // strip .d.ts / .map / .js etc to a stem
  const stem = rest.replace(/\.map$/, "").replace(/\.d\.[mc]?ts$/, "").replace(/\.[mc]?jsx?$/, "");
  for (const sd of SRC_DIRS)
    for (const ext of SOURCE_EXTS) if (idx.files.has(prefix + sd + stem + ext)) return true;
  return false;
}
