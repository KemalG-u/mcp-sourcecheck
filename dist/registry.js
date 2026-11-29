// Official MCP registry census (https://registry.modelcontextprotocol.io).
import { getJson } from "./net.js";
export const MCP_REGISTRY = "https://registry.modelcontextprotocol.io";
function slim(raw) {
    const s = raw.server ?? {};
    const meta = raw._meta?.["io.modelcontextprotocol.registry/official"] ?? {};
    return {
        name: s.name,
        version: s.version,
        status: meta.status ?? "unknown",
        isLatest: meta.isLatest === true,
        repository: s.repository?.url,
        packages: (s.packages ?? []).map((p) => ({
            registryType: p.registryType ?? p.registry_type ?? "unknown",
            identifier: p.identifier,
            version: p.version,
            transport: p.transport?.type,
        })),
        remotes: (s.remotes ?? []).map((r) => ({ type: r.type, url: r.url })),
    };
}
export async function fetchAllRegistry(f, onPage, pageLimit = 100) {
    const servers = [];
    let cursor;
    let pages = 0;
    for (;;) {
        const url = `${MCP_REGISTRY}/v0/servers?limit=${pageLimit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
        const j = await getJson(f, url);
        if (!j)
            throw new Error(`registry returned 404 for ${url}`);
        pages++;
        for (const s of j.servers ?? [])
            servers.push(slim(s));
        onPage?.(pages, servers.length);
        cursor = j.metadata?.nextCursor;
        if (!cursor || (j.servers ?? []).length === 0)
            break;
    }
    return { servers, pages };
}
export function census(servers) {
    const latest = servers.filter((s) => s.isLatest && s.status === "active");
    const npmIds = new Set();
    let withNpm = 0, remoteOnly = 0, withRemote = 0, withPypi = 0, withOci = 0, withOther = 0, none = 0;
    for (const s of latest) {
        const t = new Set(s.packages.map((p) => p.registryType));
        if (t.has("npm")) {
            withNpm++;
            for (const p of s.packages)
                if (p.registryType === "npm")
                    npmIds.add(p.identifier);
        }
        if (s.remotes.length)
            withRemote++;
        if (t.has("pypi"))
            withPypi++;
        if (t.has("oci"))
            withOci++;
        if ([...t].some((x) => !["npm", "pypi", "oci"].includes(x)))
            withOther++;
        if (s.remotes.length && s.packages.length === 0)
            remoteOnly++;
        if (!s.remotes.length && s.packages.length === 0)
            none++;
    }
    return { entriesTotal: servers.length, latestServers: latest.length, withNpm, npmPackages: npmIds.size, remoteOnly, withRemote, withPypi, withOci, withOtherPackage: withOther, noPackageNoRemote: none };
}
/** npm packages of latest, active servers with the version the registry entry declares. */
export function npmTargets(servers) {
    const m = new Map();
    for (const s of servers) {
        if (!(s.isLatest && s.status === "active"))
            continue;
        for (const p of s.packages) {
            if (p.registryType !== "npm" || !p.identifier)
                continue;
            const cur = m.get(p.identifier);
            if (cur) {
                cur.servers.push(s.name);
                if (!cur.version && p.version)
                    cur.version = p.version;
            }
            else
                m.set(p.identifier, { package: p.identifier, version: p.version, servers: [s.name] });
        }
    }
    return [...m.values()];
}
