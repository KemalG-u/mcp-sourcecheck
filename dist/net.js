// Network layer: one Fetcher interface so every check can run offline against recorded responses.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { VERSION } from "./version.js";
export class HttpError extends Error {
    status;
    url;
    constructor(status, url, msg) {
        super(msg ?? `HTTP ${status} for ${url}`);
        this.status = status;
        this.url = url;
    }
}
export class FixtureMiss extends Error {
    url;
    constructor(url) {
        super(`offline fixture has no response for ${url}`);
        this.url = url;
    }
}
export async function readAll(r, maxBytes = 512 * 1024 * 1024) {
    const parts = [];
    let n = 0;
    for await (const c of r.body) {
        const b = Buffer.from(c.buffer, c.byteOffset, c.byteLength);
        n += b.length;
        if (n > maxBytes)
            throw new Error(`response from ${r.url} exceeds ${maxBytes} bytes`);
        parts.push(b);
    }
    return Buffer.concat(parts);
}
/** GET a URL, return null on 404, throw on other non-2xx. */
export async function getBuffer(f, url, opts) {
    const r = await f(url, opts);
    if (r.status === 404) {
        await drain(r);
        return null;
    }
    if (r.status < 200 || r.status >= 300) {
        await drain(r);
        throw new HttpError(r.status, url);
    }
    return readAll(r, opts?.maxBytes);
}
export async function getJson(f, url, opts) {
    const b = await getBuffer(f, url, { ...opts, headers: { accept: "application/json", ...(opts?.headers ?? {}) } });
    if (b === null)
        return null;
    return JSON.parse(b.toString("utf8"));
}
async function drain(r) {
    try {
        for await (const _ of r.body) {
            /* discard */
        }
    }
    catch {
        /* ignore */
    }
}
// ---------------------------------------------------------------- real fetcher
const lastHit = new Map();
const MIN_INTERVAL = {
    "api.npmjs.org": 250,
    "registry.modelcontextprotocol.io": 300,
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function politeWait(host) {
    const gap = MIN_INTERVAL[host];
    if (!gap)
        return;
    const now = Date.now();
    const next = Math.max(now, (lastHit.get(host) ?? 0) + gap);
    lastHit.set(host, next);
    if (next > now)
        await sleep(next - now);
}
export function realFetcher(o = {}) {
    const retries = o.retries ?? 4;
    const timeoutMs = o.timeoutMs ?? 300_000;
    return async (url, opts = {}) => {
        const host = new URL(url).host;
        let lastErr;
        for (let attempt = 0; attempt <= retries; attempt++) {
            await politeWait(host);
            try {
                const res = await fetch(url, {
                    redirect: "follow",
                    headers: { "user-agent": `mcp-sourcecheck/${VERSION}`, ...(opts.headers ?? {}) },
                    signal: AbortSignal.timeout(timeoutMs),
                });
                if ((res.status === 429 || res.status >= 500) && attempt < retries) {
                    const ra = Number(res.headers.get("retry-after"));
                    await res.arrayBuffer().catch(() => undefined);
                    await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 60) * 1000 : 1000 * 2 ** attempt);
                    continue;
                }
                const headers = {};
                res.headers.forEach((v, k) => (headers[k] = v));
                const body = (res.body ?? (async function* () { })());
                return { status: res.status, url: res.url || url, headers, body };
            }
            catch (e) {
                lastErr = e;
                if (attempt < retries)
                    await sleep(1000 * 2 ** attempt);
            }
        }
        throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
    };
}
function toBuffer(b) {
    if (Buffer.isBuffer(b))
        return b;
    if (typeof b === "string")
        return Buffer.from(b);
    return Buffer.from(JSON.stringify(b));
}
/** In-memory fixture fetcher. Unknown URL -> FixtureMiss (proves a test never touched the network). */
export function fixtureFetcher(map) {
    const m = map instanceof Map ? map : new Map(Object.entries(map).map(([k, v]) => [k, isEntry(v) ? v : { body: v }]));
    return async (url) => {
        const e = m.get(url);
        if (!e)
            throw new FixtureMiss(url);
        const buf = toBuffer(e.body);
        return {
            status: e.status ?? 200,
            url,
            headers: {},
            body: (async function* () {
                yield buf;
            })(),
        };
    };
}
function isEntry(v) {
    return typeof v === "object" && v !== null && !Buffer.isBuffer(v) && "body" in v && Object.keys(v).every((k) => k === "body" || k === "status");
}
const urlKey = (url) => createHash("sha1").update(url).digest("hex");
/** Fixture directory: index.json {url: {file,status}} + body files. */
export function dirFixtureFetcher(dir) {
    const index = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
    return async (url) => {
        const e = index[url];
        if (!e)
            throw new FixtureMiss(url);
        const buf = fs.readFileSync(path.join(dir, e.file));
        return {
            status: e.status,
            url,
            headers: {},
            body: (async function* () {
                yield buf;
            })(),
        };
    };
}
/** Wrap a fetcher and record small responses into a fixture directory. */
export function recordingFetcher(inner, dir, maxRecordBytes = 3 * 1024 * 1024) {
    fs.mkdirSync(dir, { recursive: true });
    const idxPath = path.join(dir, "index.json");
    const index = fs.existsSync(idxPath) ? JSON.parse(fs.readFileSync(idxPath, "utf8")) : {};
    return async (url, opts) => {
        const r = await inner(url, opts);
        const parts = [];
        let n = 0;
        let tooBig = false;
        const body = (async function* () {
            for await (const c of r.body) {
                const b = Buffer.from(c.buffer, c.byteOffset, c.byteLength);
                n += b.length;
                if (n <= maxRecordBytes)
                    parts.push(b);
                else
                    tooBig = true;
                yield b;
            }
            if (!tooBig) {
                const file = `${urlKey(url)}.bin`;
                fs.writeFileSync(path.join(dir, file), Buffer.concat(parts));
                index[url] = { file, status: r.status };
                fs.writeFileSync(idxPath, JSON.stringify(index, null, 1));
            }
        })();
        return { ...r, body };
    };
}
export function defaultFetcher() {
    const fx = process.env.MCP_SOURCECHECK_FIXTURES;
    if (fx)
        return dirFixtureFetcher(fx);
    const rec = process.env.MCP_SOURCECHECK_RECORD;
    const real = realFetcher();
    return rec ? recordingFetcher(real, rec) : real;
}
