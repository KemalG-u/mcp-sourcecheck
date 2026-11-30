// P5: rebuild the package from the linked commit inside a bubblewrap sandbox and compare bytes.
// Never runs server code. Lifecycle scripts of dependencies are disabled (npm ci --ignore-scripts); the package's
// own build script runs with the network namespace removed and the home directory hidden.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipStream, readPackedFiles, stripFirst, tarEntries } from "./tar.js";
import { manifestCompare } from "./classify.js";
function which(bin) {
    for (const d of (process.env.PATH ?? "").split(path.delimiter)) {
        const p = path.join(d, bin);
        try {
            fs.accessSync(p, fs.constants.X_OK);
            return p;
        }
        catch {
            /* next */
        }
    }
    return null;
}
function run(cmd, args, env, timeoutMs) {
    return new Promise((resolve) => {
        const p = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
        let out = "";
        const add = (b) => {
            out += b.toString("utf8");
            if (out.length > 200_000)
                out = out.slice(-100_000);
        };
        p.stdout.on("data", add);
        p.stderr.on("data", add);
        let timedOut = false;
        const t = setTimeout(() => {
            timedOut = true;
            try {
                process.kill(-p.pid, "SIGKILL");
            }
            catch {
                /* gone */
            }
        }, timeoutMs);
        p.on("close", (code) => {
            clearTimeout(t);
            resolve({ code, out, timedOut });
        });
        p.on("error", (e) => {
            clearTimeout(t);
            resolve({ code: -1, out: String(e), timedOut });
        });
    });
}
async function extractRepo(f, repo, commit, dest) {
    const r = await f(`https://codeload.github.com/${repo.owner}/${repo.repo}/tar.gz/${commit}`);
    if (r.status !== 200)
        throw new Error(`codeload HTTP ${r.status}`);
    const root = path.resolve(dest);
    const entries = tarEntries(gunzipStream(r.body), { keep: (_p, size) => size <= 64 * 1024 * 1024, maxBytes: 4 * 1024 * 1024 * 1024 });
    for await (const e of entries) {
        const rel = stripFirst(e.path);
        if (!rel || rel.split("/").includes("..") || path.isAbsolute(rel))
            continue;
        const target = path.resolve(root, rel);
        if (!target.startsWith(root + path.sep))
            continue;
        if (e.type === "dir")
            fs.mkdirSync(target, { recursive: true });
        else if (e.type === "file" && e.data) {
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, e.data);
        }
        // symlinks are not materialised
    }
}
export async function rebuild(inp) {
    const t0 = Date.now();
    const done = (r) => ({ ...r, durationMs: Date.now() - t0 });
    if (process.platform !== "linux")
        return done({ status: "sandbox-missing", detail: "--rebuild needs Linux (run it in WSL, a VM or a container)" });
    const bwrap = which("bwrap");
    const npm = which("npm");
    const node = which("node");
    if (!bwrap)
        return done({ status: "sandbox-missing", detail: "bubblewrap (bwrap) not found; --rebuild refuses to run build scripts without a sandbox" });
    if (!npm || !node)
        return done({ status: "error", detail: "npm/node not found on PATH" });
    const timeout = inp.timeoutMs ?? 15 * 60_000;
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "msc-rebuild-"));
    try {
        const src = path.join(work, "src");
        fs.mkdirSync(src);
        await extractRepo(inp.fetch, inp.repo, inp.commit, src);
        if (fs.existsSync(path.join(src, "pnpm-lock.yaml")))
            return done({ status: "unsupported", detail: "pnpm-lock.yaml: pnpm repositories are not supported in v0.1", packageManager: "pnpm" });
        if (fs.existsSync(path.join(src, "yarn.lock")))
            return done({ status: "unsupported", detail: "yarn.lock: yarn repositories are not supported in v0.1", packageManager: "yarn" });
        if (!fs.existsSync(path.join(src, "package-lock.json")))
            return done({ status: "unsupported", detail: "no package-lock.json at the repository root; an unlocked install is not reproducible", packageManager: "none" });
        const pkgDir = path.join(src, inp.dir);
        const home = path.join(work, "home");
        fs.mkdirSync(home);
        const outDir = path.join(work, "out");
        fs.mkdirSync(outDir);
        const nodeRoot = path.dirname(path.dirname(fs.realpathSync(node)));
        const userHome = os.homedir();
        const base = [
            "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--tmpfs", "/run",
            "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--die-with-parent", "--new-session",
        ];
        // hide the real home directory, then re-expose only the node installation (read only)
        if (userHome && userHome !== "/") {
            base.push("--tmpfs", userHome);
            if (nodeRoot.startsWith(userHome + "/"))
                base.push("--ro-bind", nodeRoot, nodeRoot);
        }
        base.push("--bind", work, work);
        const env = {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: home,
            npm_config_cache: path.join(work, "npmcache"),
            npm_config_update_notifier: "false",
            npm_config_fund: "false",
            npm_config_audit: "false",
            CI: "true",
            LANG: "C.UTF-8",
            SOURCE_DATE_EPOCH: "0",
        };
        const sandbox = (net, cwd, argv) => [...base, ...(net ? ["--share-net"] : ["--unshare-net"]), "--chdir", cwd, ...argv];
        // A: dependencies (network on, dependency lifecycle scripts off)
        const a = await run(bwrap, sandbox(true, src, [npm, "ci", "--ignore-scripts", "--no-audit", "--no-fund"]), env, timeout);
        if (a.code !== 0)
            return done({ status: "build-failed", detail: `npm ci failed${a.timedOut ? " (timeout)" : ""}: ${tail(a.out)}`, packageManager: "npm" });
        // B: build (network off)
        const pj = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
        const rootPj = JSON.parse(fs.readFileSync(path.join(src, "package.json"), "utf8"));
        const scripts = pj.scripts ?? {};
        const steps = [];
        if (scripts.build)
            steps.push({ cwd: pkgDir, script: "build" });
        else
            for (const s of ["prepack", "prepare", "prepublishOnly"])
                if (scripts[s])
                    steps.push({ cwd: pkgDir, script: s });
        let built = steps.length === 0;
        let lastFail = "";
        for (const s of steps) {
            const b = await run(bwrap, sandbox(false, s.cwd, [npm, "run", s.script]), env, timeout);
            if (b.code === 0)
                built = true;
            else
                lastFail = `npm run ${s.script} failed${b.timedOut ? " (timeout)" : ""}: ${tail(b.out)}`;
        }
        if (!built && inp.dir && (rootPj.scripts ?? {}).build) {
            const b = await run(bwrap, sandbox(false, src, [npm, "run", "build"]), env, timeout);
            if (b.code === 0)
                built = true;
            else
                lastFail += ` | root build failed: ${tail(b.out)}`;
        }
        if (!built)
            return done({ status: "build-failed", detail: lastFail, packageManager: "npm" });
        // C: pack (scripts off: build already ran)
        const c = await run(bwrap, sandbox(false, pkgDir, [npm, "pack", "--ignore-scripts", "--pack-destination", outDir, "--silent"]), env, timeout);
        if (c.code !== 0)
            return done({ status: "build-failed", detail: `npm pack failed: ${tail(c.out)}`, packageManager: "npm" });
        const tgz = fs.readdirSync(outDir).find((n) => n.endsWith(".tgz"));
        if (!tgz)
            return done({ status: "error", detail: "npm pack produced no tarball", packageManager: "npm" });
        const rebuilt = await readPackedFiles(fs.readFileSync(path.join(outDir, tgz)));
        const rb = new Map(rebuilt.map((f) => [f.path, f.sha256]));
        const diff = [];
        const notes = [];
        const rebuiltByPath = new Map(rebuilt.map((x) => [x.path, x]));
        for (const p of inp.published) {
            const h = rb.get(p.path);
            if (h === undefined)
                diff.push(`${p.path} (missing in rebuild)`);
            else if (h !== p.sha256) {
                if (p.path === "package.json" && p.data && rebuiltByPath.get(p.path)?.data) {
                    // the release job stamps the version / strips dev fields: same rule as in the source comparison
                    const d = manifestCompare(p.data, rebuiltByPath.get(p.path).data);
                    if (d.keys.length === 0) {
                        notes.push(`package.json: ${d.notes.join("; ") || "npm-normalised"}`);
                        continue;
                    }
                }
                diff.push(p.path);
            }
        }
        const pub = new Set(inp.published.map((p) => p.path));
        for (const p of rb.keys())
            if (!pub.has(p))
                diff.push(`${p} (only in rebuild)`);
        return done(diff.length === 0 ? { status: "identical", packageManager: "npm", detail: notes.length ? notes.join(" | ") : undefined } : { status: "differs", differingFiles: diff.slice(0, 50), detail: `${diff.length} file(s) differ`, packageManager: "npm" });
    }
    catch (e) {
        return done({ status: "error", detail: e.message });
    }
    finally {
        fs.rmSync(work, { recursive: true, force: true });
    }
}
const tail = (s) => s.trim().split("\n").slice(-6).join(" / ").slice(0, 600);
