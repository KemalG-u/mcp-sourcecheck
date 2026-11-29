// Official MCP registry census (https://registry.modelcontextprotocol.io).
import { Fetcher, getJson } from "./net.js";

export const MCP_REGISTRY = "https://registry.modelcontextprotocol.io";

export interface RegistryPackage {
  registryType: string;
  identifier: string;
  version?: string;
  transport?: string;
}
export interface RegistryServer {
  name: string;
  version: string;
  status: string;
  isLatest: boolean;
  repository?: string;
  packages: RegistryPackage[];
  remotes: Array<{ type: string; url: string }>;
}

function slim(raw: any): RegistryServer {
  const s = raw.server ?? {};
  const meta = raw._meta?.["io.modelcontextprotocol.registry/official"] ?? {};
  return {
    name: s.name,
    version: s.version,
    status: meta.status ?? "unknown",
    isLatest: meta.isLatest === true,
    repository: s.repository?.url,
    packages: (s.packages ?? []).map((p: any) => ({
      registryType: p.registryType ?? p.registry_type ?? "unknown",
      identifier: p.identifier,
      version: p.version,
      transport: p.transport?.type,
    })),
    remotes: (s.remotes ?? []).map((r: any) => ({ type: r.type, url: r.url })),
  };
}

export async function fetchAllRegistry(f: Fetcher, onPage?: (n: number, total: number) => void, pageLimit = 100): Promise<{ servers: RegistryServer[]; pages: number }> {
  const servers: RegistryServer[] = [];
  let cursor: string | undefined;
  let pages = 0;
  for (;;) {
    const url = `${MCP_REGISTRY}/v0/servers?limit=${pageLimit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const j = await getJson<{ servers: any[]; metadata?: { nextCursor?: string } }>(f, url);
    if (!j) throw new Error(`registry returned 404 for ${url}`);
    pages++;
    for (const s of j.servers ?? []) servers.push(slim(s));
    onPage?.(pages, servers.length);
    cursor = j.metadata?.nextCursor;
    if (!cursor || (j.servers ?? []).length === 0) break;
  }
  return { servers, pages };
}

export interface Census {
  entriesTotal: number; // all rows incl. old versions
  latestServers: number; // distinct servers (isLatest, active)
  withNpm: number;
  npmPackages: number; // distinct npm identifiers
  remoteOnly: number; // servers with remotes and no packages
  withRemote: number;
  withPypi: number;
  withOci: number;
  withOtherPackage: number;
  noPackageNoRemote: number;
}

export function census(servers: RegistryServer[]): Census {
  const latest = servers.filter((s) => s.isLatest && s.status === "active");
  const npmIds = new Set<string>();
  let withNpm = 0, remoteOnly = 0, withRemote = 0, withPypi = 0, withOci = 0, withOther = 0, none = 0;
  for (const s of latest) {
    const t = new Set(s.packages.map((p) => p.registryType));
    if (t.has("npm")) {
      withNpm++;
      for (const p of s.packages) if (p.registryType === "npm") npmIds.add(p.identifier);
    }
    if (s.remotes.length) withRemote++;
    if (t.has("pypi")) withPypi++;
    if (t.has("oci")) withOci++;
    if ([...t].some((x) => !["npm", "pypi", "oci"].includes(x))) withOther++;
    if (s.remotes.length && s.packages.length === 0) remoteOnly++;
    if (!s.remotes.length && s.packages.length === 0) none++;
  }
  return { entriesTotal: servers.length, latestServers: latest.length, withNpm, npmPackages: npmIds.size, remoteOnly, withRemote, withPypi, withOci, withOtherPackage: withOther, noPackageNoRemote: none };
}

/** npm packages of latest, active servers with the version the registry entry declares. */
export function npmTargets(servers: RegistryServer[]): Array<{ package: string; version?: string; servers: string[] }> {
  const m = new Map<string, { package: string; version?: string; servers: string[] }>();
  for (const s of servers) {
    if (!(s.isLatest && s.status === "active")) continue;
    for (const p of s.packages) {
      if (p.registryType !== "npm" || !p.identifier) continue;
      const cur = m.get(p.identifier);
      if (cur) {
        cur.servers.push(s.name);
        if (!cur.version && p.version) cur.version = p.version;
      } else m.set(p.identifier, { package: p.identifier, version: p.version, servers: [s.name] });
    }
  }
  return [...m.values()];
}
