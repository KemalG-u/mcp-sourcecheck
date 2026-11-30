// scan: find MCP server entries in the well-known client config files and say which npm package each one runs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isExactVersion, parseSpec } from "./npm.js";
export function knownLocations(opts = {}) {
    const home = opts.home ?? os.homedir();
    const cwd = opts.cwd ?? process.cwd();
    const platform = opts.platform ?? process.platform;
    // with an explicit --home, never fall back to the real %APPDATA% of the running user
    const appdata = opts.appdata ?? (opts.home ? undefined : process.env.APPDATA) ?? path.join(home, "AppData", "Roaming");
    const L = [
        { client: "claude-code", file: path.join(home, ".claude.json") },
        { client: "claude-code", file: path.join(cwd, ".mcp.json") },
        { client: "cursor", file: path.join(home, ".cursor", "mcp.json") },
        { client: "cursor", file: path.join(cwd, ".cursor", "mcp.json") },
        { client: "vscode", file: path.join(cwd, ".vscode", "mcp.json") },
    ];
    if (platform === "win32") {
        L.push({ client: "claude-desktop", file: path.join(appdata, "Claude", "claude_desktop_config.json") });
        L.push({ client: "vscode", file: path.join(appdata, "Code", "User", "mcp.json") });
        L.push({ client: "vscode", file: path.join(appdata, "Code", "User", "settings.json") });
    }
    else if (platform === "darwin") {
        L.push({ client: "claude-desktop", file: path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json") });
        L.push({ client: "vscode", file: path.join(home, "Library", "Application Support", "Code", "User", "mcp.json") });
        L.push({ client: "vscode", file: path.join(home, "Library", "Application Support", "Code", "User", "settings.json") });
    }
    else {
        L.push({ client: "claude-desktop", file: path.join(home, ".config", "Claude", "claude_desktop_config.json") });
        L.push({ client: "vscode", file: path.join(home, ".config", "Code", "User", "mcp.json") });
        L.push({ client: "vscode", file: path.join(home, ".config", "Code", "User", "settings.json") });
    }
    return L;
}
/** Pull `servers` maps out of a parsed config in any of the known shapes. */
function serverMaps(json) {
    const maps = [];
    const push = (m) => {
        if (m && typeof m === "object" && !Array.isArray(m))
            maps.push(m);
    };
    push(json?.mcpServers);
    push(json?.servers);
    push(json?.["mcp.servers"]);
    push(json?.mcp?.servers);
    if (json?.projects && typeof json.projects === "object")
        for (const p of Object.values(json.projects))
            push(p?.mcpServers);
    return maps;
}
/** Strip // and /* *\/ comments and trailing commas (VS Code settings are JSONC). */
export function parseJsonc(text) {
    let out = "";
    let inStr = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (inStr) {
            out += c;
            if (c === "\\")
                out += text[++i] ?? "";
            else if (c === '"')
                inStr = false;
            continue;
        }
        if (c === '"') {
            inStr = true;
            out += c;
        }
        else if (c === "/" && text[i + 1] === "/") {
            while (i < text.length && text[i] !== "\n")
                i++;
            out += "\n";
        }
        else if (c === "/" && text[i + 1] === "*") {
            i += 2;
            while (i < text.length && !(text[i] === "*" && text[i + 1] === "/"))
                i++;
            i++;
        }
        else
            out += c;
    }
    return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}
const NPX_LIKE = new Set(["npx", "npx.cmd", "bunx", "pnpx"]);
export function interpret(serverName, def) {
    if (!def || typeof def !== "object")
        return { kind: "other", note: "unreadable entry" };
    const url = typeof def.url === "string" ? def.url : typeof def.serverUrl === "string" ? def.serverUrl : undefined;
    if (url || def.type === "http" || def.type === "sse" || def.type === "streamable-http")
        return { kind: "remote", url, note: "remote server: cannot be verified by anyone but its operator" };
    const command = typeof def.command === "string" ? path.basename(def.command.replace(/\\/g, "/")) : "";
    const args = Array.isArray(def.args) ? def.args.map(String) : [];
    const base = { command, args };
    const lc = command.toLowerCase();
    let pkgArgs = null;
    if (NPX_LIKE.has(lc))
        pkgArgs = args;
    else if ((lc === "pnpm" || lc === "yarn" || lc === "bun") && args[0] === "dlx")
        pkgArgs = args.slice(1);
    else if (lc === "npm" && (args[0] === "exec" || args[0] === "x"))
        pkgArgs = args.slice(1);
    else if (lc === "uvx" || lc === "uv" || lc === "pipx")
        return { kind: "pypi", ...base, note: "PyPI servers are not supported in v0.1" };
    else if (lc === "docker" || lc === "podman")
        return { kind: "docker", ...base, note: "container images are not supported in v0.1" };
    if (!pkgArgs)
        return { kind: "other", ...base, note: "not an npx-style npm launcher" };
    let pkg;
    for (let i = 0; i < pkgArgs.length; i++) {
        const a = pkgArgs[i];
        if (a === "--")
            continue;
        if (a === "-p" || a === "--package") {
            pkg = pkgArgs[i + 1];
            break;
        }
        if (a.startsWith("--package=")) {
            pkg = a.slice("--package=".length);
            break;
        }
        if (a.startsWith("-"))
            continue;
        pkg = a;
        break;
    }
    if (!pkg)
        return { kind: "other", ...base, note: "could not find a package argument" };
    if (/^(\.|\/|~|file:|https?:|git\+|github:)/.test(pkg) || /^[A-Za-z]:[\\/]/.test(pkg))
        return { kind: "other", ...base, note: "local path or git/URL package: no registry release to check" };
    const spec = parseSpec(pkg);
    const floating = !isExactVersion(spec.version);
    return {
        kind: "npm",
        ...base,
        package: spec.name,
        requested: spec.version,
        floating,
        note: floating ? (spec.version ? `version "${spec.version}" is not pinned` : "no version pinned: every launch can fetch a different release") : undefined,
    };
}
export function scanFile(client, file) {
    let text;
    try {
        text = fs.readFileSync(file, "utf8");
    }
    catch {
        return [];
    }
    let json;
    try {
        json = parseJsonc(text);
    }
    catch {
        return [{ client, file, serverName: "(file)", kind: "other", note: "not valid JSON" }];
    }
    const out = [];
    const seen = new Set();
    for (const m of serverMaps(json)) {
        for (const [name, def] of Object.entries(m)) {
            const e = { client, file, serverName: name, ...interpret(name, def) };
            const key = `${name}|${e.package ?? e.url ?? e.command}|${e.requested ?? ""}`;
            if (seen.has(key))
                continue;
            seen.add(key);
            out.push(e);
        }
    }
    return out;
}
export function scan(opts = {}) {
    const locations = opts.files?.length ? opts.files.map((f) => ({ client: "explicit", file: path.resolve(f) })) : knownLocations(opts);
    const found = locations.filter((l) => fs.existsSync(l.file));
    const entries = found.flatMap((l) => scanFile(l.client, l.file));
    return { locations, found, entries };
}
