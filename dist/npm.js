// npm registry access: version manifest, attestations, downloads, tarball.
import { createHash } from "node:crypto";
import { getBuffer, getJson, readAll } from "./net.js";
export const NPM = "https://registry.npmjs.org";
export const NPM_API = "https://api.npmjs.org";
export function parseSpec(spec) {
    const s = spec.trim();
    const at = s.lastIndexOf("@");
    if (at > 0)
        return { name: s.slice(0, at), version: s.slice(at + 1) || undefined };
    return { name: s };
}
const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
export const isExactVersion = (v) => !!v && EXACT.test(v);
export const encName = (name) => (name.startsWith("@") ? name.replace("/", "%2f") : name);
export async function fetchVersion(f, name, versionOrTag) {
    return getJson(f, `${NPM}/${name.startsWith("@") ? name.replace("/", "%2f") : name}/${encodeURIComponent(versionOrTag)}`);
}
export async function fetchAttestations(f, name, version) {
    return getJson(f, `${NPM}/-/npm/v1/attestations/${encName(name)}@${version}`);
}
export async function weeklyDownloads(f, name) {
    const r = await getJson(f, `${NPM_API}/downloads/point/last-week/${name.startsWith("@") ? name.replace("/", "%2f") : name}`);
    return r ? r.downloads : null;
}
export async function downloadTarball(f, url, maxBytes = 200 * 1024 * 1024) {
    const r = await f(url);
    if (r.status !== 200)
        throw new Error(`tarball HTTP ${r.status}: ${url}`);
    const bytes = await readAll(r, maxBytes);
    const h = createHash("sha512").update(bytes).digest();
    return { bytes, sha512hex: h.toString("hex"), integrity: `sha512-${h.toString("base64")}`, sha1hex: createHash("sha1").update(bytes).digest("hex") };
}
export function parseProvenance(att) {
    const out = { present: false, statementCount: att?.attestations?.length ?? 0 };
    for (const a of att?.attestations ?? []) {
        if (!a.predicateType?.startsWith("https://slsa.dev/provenance"))
            continue;
        const payload = a.bundle?.dsseEnvelope?.payload;
        if (!payload)
            continue;
        let st;
        try {
            st = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
        }
        catch {
            continue;
        }
        out.present = true;
        const subj = st.subject?.[0];
        out.subjectName = subj?.name;
        out.subjectSha512 = subj?.digest?.sha512;
        const bd = st.predicate?.buildDefinition;
        out.buildType = bd?.buildType;
        const wf = bd?.externalParameters?.workflow;
        if (wf?.repository)
            out.sourceRepo = String(wf.repository).replace(/\.git$/, "").replace(/\/$/, "");
        out.sourceRef = wf?.ref;
        out.workflowPath = wf?.path;
        const dep = (bd?.resolvedDependencies ?? []).find((d) => d?.digest?.gitCommit);
        out.commit = dep?.digest?.gitCommit;
        out.builder = st.predicate?.runDetails?.builder?.id;
        break;
    }
    return out;
}
export async function resolveLatest(f, name) {
    const m = await fetchVersion(f, name, "latest");
    return m ? m.version : null;
}
export { getBuffer };
