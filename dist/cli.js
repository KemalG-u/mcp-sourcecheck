#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { check, CheckError } from "./check.js";
import { applyConfirmation, confirmMismatch } from "./confirm.js";
import { doctor } from "./doctor.js";
import { LOCK_FILE, makeLock, readLock, serializeLock, verify } from "./lock.js";
import { defaultFetcher } from "./net.js";
import { renderCheck, renderDrift, renderScan } from "./render.js";
import { scan } from "./scan.js";
import { setup } from "./setup.js";
import { TOOL, VERSION } from "./version.js";
const HELP = `${TOOL} ${VERSION}
Check that the MCP server you run is built from the code you can read.

Usage:
  mcp-sourcecheck check <package[@version]>... [--rebuild] [--confirm] [--json] [--fail-on MISMATCH,UNLINKED]
  mcp-sourcecheck scan [--config <file>]... [--home <dir>] [--no-check] [--json]
  mcp-sourcecheck lock <package@version>... | --from-scan  [--out ${LOCK_FILE}]
  mcp-sourcecheck verify [--lock ${LOCK_FILE}] [--deep] [--json]
  mcp-sourcecheck setup [--claude-skill] [--write] [--dir <dir>]
  mcp-sourcecheck doctor [--offline] [--json]

Verdicts: REBUILT, SOURCE-MATCH, ATTESTED-ONLY, UNLINKED, MISMATCH.
Exit codes: 0 ok, 1 findings (MISMATCH, drift or --fail-on hit), 2 usage or runtime error.
--rebuild builds the commit's code and therefore needs Linux + bubblewrap; run it in a throw-away VM, container or WSL distro.
Default mode never executes the MCP server or any package code.
`;
const BOOL = new Set(["json", "rebuild", "confirm", "deep", "no-check", "from-scan", "write", "claude-skill", "offline", "help", "version", "h"]);
function parse(argv) {
    const flags = new Map();
    const pos = [];
    let cmd = "";
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a.startsWith("--")) {
            const eq = a.indexOf("=");
            const k = eq === -1 ? a.slice(2) : a.slice(2, eq);
            let v = eq === -1 ? undefined : a.slice(eq + 1);
            if (v === undefined && !BOOL.has(k))
                v = argv[++i];
            flags.set(k, [...(flags.get(k) ?? []), v ?? "true"]);
        }
        else if (a === "-h")
            flags.set("help", ["true"]);
        else if (!cmd)
            cmd = a;
        else
            pos.push(a);
    }
    return { cmd, pos, flags };
}
const flag = (p, k) => p.flags.get(k)?.[0];
const has = (p, k) => p.flags.has(k);
export async function main(argv, io) {
    const p = parse(argv);
    if (has(p, "version") || p.cmd === "version") {
        io.out(`${TOOL} ${VERSION}`);
        return 0;
    }
    if (!p.cmd || has(p, "help") || p.cmd === "help") {
        io.out(HELP);
        return p.cmd || has(p, "help") ? 0 : 2;
    }
    const json = has(p, "json");
    try {
        switch (p.cmd) {
            case "check":
                return await cmdCheck(p, io, json);
            case "scan":
                return await cmdScan(p, io, json);
            case "lock":
                return await cmdLock(p, io);
            case "verify":
                return await cmdVerify(p, io, json);
            case "setup": {
                const r = setup({ kind: has(p, "claude-skill") ? "claude-skill" : "agents-md", dir: path.resolve(io.cwd, flag(p, "dir") ?? "."), write: has(p, "write") });
                if (json)
                    io.out(JSON.stringify(r, null, 2));
                else {
                    io.out(r.written ? `wrote ${r.target}` : `${r.note ?? "dry run (add --write to write)"}: ${r.target}\n`);
                    if (!r.written)
                        io.out(r.content);
                }
                return 0;
            }
            case "doctor": {
                const items = await doctor(io.fetch, { offline: has(p, "offline") });
                if (json)
                    io.out(JSON.stringify({ tool: TOOL, version: VERSION, items }, null, 2));
                else
                    for (const i of items)
                        io.out(`${i.ok ? "ok  " : i.required ? "FAIL" : "warn"}  ${i.name}: ${i.detail}`);
                return items.some((i) => i.required && !i.ok) ? 1 : 0;
            }
            default:
                io.err(`unknown command "${p.cmd}"\n`);
                io.err(HELP);
                return 2;
        }
    }
    catch (e) {
        io.err(`error: ${e.message}`);
        return 2;
    }
}
async function runCheck(spec, p, io, repoCache, secondLook) {
    return check(spec, { fetch: io.fetch, rebuild: has(p, "rebuild"), repoCache, secondLook });
}
async function cmdCheck(p, io, json) {
    if (p.pos.length === 0) {
        io.err("check needs at least one package, e.g. `check @modelcontextprotocol/server-filesystem@2.4.1`");
        return 2;
    }
    const failOn = new Set((flag(p, "fail-on") ?? "MISMATCH").split(",").map((s) => s.trim().toUpperCase()));
    const cache = new Map();
    const out = [];
    let code = 0;
    for (const spec of p.pos) {
        try {
            let conf;
            // with --confirm the second look runs inside check(), so a dismissed finding still gets its --rebuild
            const second = has(p, "confirm")
                ? async (m) => {
                    conf = await confirmMismatch(m, { fetch: io.fetch });
                    return applyConfirmation(m, conf);
                }
                : undefined;
            const r = await runCheck(spec, p, io, cache, second);
            out.push({ result: r, confirm: conf });
            if (failOn.has(r.verdict))
                code = 1;
            if (!json)
                io.out(renderCheck(r, conf) + "\n");
        }
        catch (e) {
            const ce = e instanceof CheckError ? e : null;
            out.push({ error: { code: ce?.code ?? "error", message: e.message, input: spec } });
            if (!json)
                io.err(`error: ${spec}: ${e.message}`);
            code = Math.max(code, 2);
        }
    }
    if (json)
        io.out(JSON.stringify(out.length === 1 ? (out[0].result ? { ...out[0].result, ...(out[0].confirm ? { secondVerification: out[0].confirm } : {}) } : out[0]) : out, null, 2));
    return code;
}
async function cmdScan(p, io, json) {
    const s = scan({ home: flag(p, "home"), cwd: io.cwd, files: p.flags.get("config")?.map((f) => path.resolve(io.cwd, f)) });
    const results = new Map();
    if (!has(p, "no-check")) {
        const cache = new Map();
        for (const e of s.entries) {
            if (e.kind !== "npm" || !e.package)
                continue;
            const key = `${e.package}@${e.requested ?? "latest"}`;
            if (results.has(key))
                continue;
            try {
                results.set(key, await runCheck(key, p, io, cache));
            }
            catch (err) {
                results.set(key, err);
            }
        }
    }
    const worst = [...results.values()].some((r) => !(r instanceof Error) && r.verdict === "MISMATCH");
    if (json) {
        io.out(JSON.stringify({
            tool: TOOL,
            version: VERSION,
            filesRead: s.found.map((f) => ({ client: f.client, file: f.file })),
            servers: s.entries.map((e) => {
                const key = `${e.package}@${e.requested ?? "latest"}`;
                const r = e.kind === "npm" ? results.get(key) : undefined;
                return { ...e, check: r instanceof Error ? { error: r.message } : r ?? undefined };
            }),
            summary: summarize(s.entries, results),
        }, null, 2));
    }
    else {
        io.out(`Read ${s.found.length} config file(s):${s.found.length ? "" : " none found"}`);
        for (const f of s.found)
            io.out(`  ${f.client}: ${f.file}`);
        io.out("");
        io.out(renderScan(s.entries, results));
        const sm = summarize(s.entries, results);
        io.out(`\n${sm.npm} npm server(s), ${sm.floating} floating (unpinned), ${sm.remote} remote (cannot be verified), ${sm.otherKinds} other.`);
    }
    return worst ? 1 : 0;
}
function summarize(entries, results) {
    const verdicts = {};
    for (const r of results.values())
        if (!(r instanceof Error))
            verdicts[r.verdict] = (verdicts[r.verdict] ?? 0) + 1;
    return {
        npm: entries.filter((e) => e.kind === "npm").length,
        floating: entries.filter((e) => e.floating).length,
        remote: entries.filter((e) => e.kind === "remote").length,
        otherKinds: entries.filter((e) => e.kind !== "npm" && e.kind !== "remote").length,
        verdicts,
    };
}
async function cmdLock(p, io) {
    const specs = [...p.pos];
    if (has(p, "from-scan")) {
        const s = scan({ home: flag(p, "home"), cwd: io.cwd, files: p.flags.get("config")?.map((f) => path.resolve(io.cwd, f)) });
        for (const e of s.entries)
            if (e.kind === "npm" && e.package)
                specs.push(`${e.package}@${e.requested ?? "latest"}`);
    }
    if (specs.length === 0) {
        io.err("lock needs packages (`lock pkg@1.2.3`) or --from-scan");
        return 2;
    }
    const cache = new Map();
    const results = [];
    for (const s of [...new Set(specs)]) {
        const r = await runCheck(s, p, io, cache);
        if (r.floating)
            io.err(`warning: ${s} is not pinned; locking the resolved version ${r.version}`);
        results.push(r);
    }
    const lock = makeLock(results);
    const file = path.resolve(io.cwd, flag(p, "out") ?? LOCK_FILE);
    fs.writeFileSync(file, serializeLock(lock));
    io.out(`wrote ${file} (${lock.entries.length} entries)`);
    for (const r of results)
        io.out(`  ${r.verdict.padEnd(13)} ${r.package}@${r.version}`);
    return 0;
}
async function cmdVerify(p, io, json) {
    const file = path.resolve(io.cwd, flag(p, "lock") ?? LOCK_FILE);
    if (!fs.existsSync(file)) {
        io.err(`no lockfile at ${file}; run \`lock\` first`);
        return 2;
    }
    const lock = readLock(file);
    const r = await verify(lock, { fetch: io.fetch, deep: has(p, "deep"), repoCache: new Map() });
    if (json)
        io.out(JSON.stringify({ ok: r.drift.length === 0, checked: r.checked, drift: r.drift }, null, 2));
    else
        io.out(renderDrift(r.drift, r.checked));
    return r.drift.length === 0 ? 0 : 1;
}
// run when invoked as a script
const isMain = process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
if (isMain) {
    main(process.argv.slice(2), { out: (s) => console.log(s), err: (s) => console.error(s), fetch: defaultFetcher(), cwd: process.cwd() }).then(
    // exitCode, not exit(): process.exit() truncates a large --json result when stdout is a pipe
    (c) => {
        process.exitCode = c;
    }, (e) => {
        console.error(e);
        process.exitCode = 2;
    });
}
