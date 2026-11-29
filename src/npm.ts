// npm registry access: version manifest, attestations, downloads, tarball.
import { createHash } from "node:crypto";
import { Fetcher, getBuffer, getJson, readAll } from "./net.js";

export const NPM = "https://registry.npmjs.org";
export const NPM_API = "https://api.npmjs.org";

export interface PackageSpec {
  name: string;
  version?: string; // exact version, range or tag as written
}

export function parseSpec(spec: string): PackageSpec {
  const s = spec.trim();
  const at = s.lastIndexOf("@");
  if (at > 0) return { name: s.slice(0, at), version: s.slice(at + 1) || undefined };
  return { name: s };
}

const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
export const isExactVersion = (v: string | undefined): v is string => !!v && EXACT.test(v);

export const encName = (name: string) => (name.startsWith("@") ? name.replace("/", "%2f") : name);

export interface VersionManifest {
  name: string;
  version: string;
  gitHead?: string | null;
  repository?: unknown;
  scripts?: Record<string, string>;
  dist: { tarball: string; integrity?: string; shasum?: string; fileCount?: number; unpackedSize?: number; attestations?: { url: string; provenance?: { predicateType: string } } };
  [k: string]: unknown;
}

export async function fetchVersion(f: Fetcher, name: string, versionOrTag: string): Promise<VersionManifest | null> {
  return getJson<VersionManifest>(f, `${NPM}/${name.startsWith("@") ? name.replace("/", "%2f") : name}/${encodeURIComponent(versionOrTag)}`);
}

export interface Attestations {
  attestations: Array<{ predicateType: string; bundle?: { dsseEnvelope?: { payload?: string } } }>;
}
export async function fetchAttestations(f: Fetcher, name: string, version: string): Promise<Attestations | null> {
  return getJson<Attestations>(f, `${NPM}/-/npm/v1/attestations/${encName(name)}@${version}`);
}

export async function weeklyDownloads(f: Fetcher, name: string): Promise<number | null> {
  const r = await getJson<{ downloads: number }>(f, `${NPM_API}/downloads/point/last-week/${name.startsWith("@") ? name.replace("/", "%2f") : name}`);
  return r ? r.downloads : null;
}

export interface Tarball {
  bytes: Buffer;
  sha512hex: string;
  integrity: string; // sha512-<base64>
  sha1hex: string;
}
export async function downloadTarball(f: Fetcher, url: string, maxBytes = 200 * 1024 * 1024): Promise<Tarball> {
  const r = await f(url);
  if (r.status !== 200) throw new Error(`tarball HTTP ${r.status}: ${url}`);
  const bytes = await readAll(r, maxBytes);
  const h = createHash("sha512").update(bytes).digest();
  return { bytes, sha512hex: h.toString("hex"), integrity: `sha512-${h.toString("base64")}`, sha1hex: createHash("sha1").update(bytes).digest("hex") };
}

// ------------------------------------------------------------ provenance parsing
export interface ProvenanceFacts {
  present: boolean;
  statementCount: number;
  subjectSha512?: string;
  subjectName?: string;
  sourceRepo?: string; // normalized https://github.com/o/r
  sourceRef?: string;
  commit?: string;
  builder?: string;
  buildType?: string;
  workflowPath?: string;
}

export function parseProvenance(att: Attestations | null): ProvenanceFacts {
  const out: ProvenanceFacts = { present: false, statementCount: att?.attestations?.length ?? 0 };
  for (const a of att?.attestations ?? []) {
    if (!a.predicateType?.startsWith("https://slsa.dev/provenance")) continue;
    const payload = a.bundle?.dsseEnvelope?.payload;
    if (!payload) continue;
    let st: any;
    try {
      st = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
    } catch {
      continue;
    }
    out.present = true;
    const subj = st.subject?.[0];
    out.subjectName = subj?.name;
    out.subjectSha512 = subj?.digest?.sha512;
    const bd = st.predicate?.buildDefinition;
    out.buildType = bd?.buildType;
    const wf = bd?.externalParameters?.workflow;
    if (wf?.repository) out.sourceRepo = String(wf.repository).replace(/\.git$/, "").replace(/\/$/, "");
    out.sourceRef = wf?.ref;
    out.workflowPath = wf?.path;
    const dep = (bd?.resolvedDependencies ?? []).find((d: any) => d?.digest?.gitCommit);
    out.commit = dep?.digest?.gitCommit;
    out.builder = st.predicate?.runDetails?.builder?.id;
    break;
  }
  return out;
}

export async function resolveLatest(f: Fetcher, name: string): Promise<string | null> {
  const m = await fetchVersion(f, name, "latest");
  return m ? m.version : null;
}

export { getBuffer };
