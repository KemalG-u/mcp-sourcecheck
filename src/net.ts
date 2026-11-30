// Network layer: one Fetcher interface so every check can run offline against recorded responses.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { VERSION } from "./version.js";

export interface FetchOpts {
  headers?: Record<string, string>;
  /** abort when the body is larger than this */
  maxBytes?: number;
}
export interface FetchResult {
  status: number;
  url: string;
  headers: Record<string, string>;
  body: AsyncIterable<Uint8Array>;
}
export type Fetcher = (url: string, opts?: FetchOpts) => Promise<FetchResult>;

export class HttpError extends Error {
  constructor(public status: number, public url: string, msg?: string) {
    super(msg ?? `HTTP ${status} for ${url}`);
  }
}
export class FixtureMiss extends Error {
  constructor(public url: string) {
    super(`offline fixture has no response for ${url}`);
  }
}

export async function readAll(r: FetchResult, maxBytes = 512 * 1024 * 1024): Promise<Buffer> {
  const parts: Buffer[] = [];
  let n = 0;
  for await (const c of r.body) {
    const b = Buffer.from(c.buffer, c.byteOffset, c.byteLength);
    n += b.length;
    if (n > maxBytes) throw new Error(`response from ${r.url} exceeds ${maxBytes} bytes`);
    parts.push(b);
  }
  return Buffer.concat(parts);
}

/** GET a URL, return null on 404, throw on other non-2xx. */
export async function getBuffer(f: Fetcher, url: string, opts?: FetchOpts): Promise<Buffer | null> {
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
export async function getJson<T = any>(f: Fetcher, url: string, opts?: FetchOpts): Promise<T | null> {
  const b = await getBuffer(f, url, { ...opts, headers: { accept: "application/json", ...(opts?.headers ?? {}) } });
  if (b === null) return null;
  return JSON.parse(b.toString("utf8")) as T;
}
async function drain(r: FetchResult) {
  try {
    for await (const _ of r.body) {
      /* discard */
    }
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------- real fetcher
const lastHit = new Map<string, number>();
const MIN_INTERVAL: Record<string, number> = {
  "api.npmjs.org": 150,
  "registry.modelcontextprotocol.io": 300,
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function politeWait(host: string) {
  const gap = MIN_INTERVAL[host];
  if (!gap) return;
  const now = Date.now();
  const next = Math.max(now, (lastHit.get(host) ?? 0) + gap);
  lastHit.set(host, next);
  if (next > now) await sleep(next - now);
}

export interface RealFetcherOptions {
  retries?: number;
  timeoutMs?: number;
}

export function realFetcher(o: RealFetcherOptions = {}): Fetcher {
  const retries = o.retries ?? 4;
  const timeoutMs = o.timeoutMs ?? 300_000;
  return async (url, opts = {}) => {
    const host = new URL(url).host;
    let lastErr: unknown;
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
        const headers: Record<string, string> = {};
        res.headers.forEach((v, k) => (headers[k] = v));
        const body = (res.body ?? (async function* () {})()) as unknown as AsyncIterable<Uint8Array>;
        return { status: res.status, url: res.url || url, headers, body };
      } catch (e) {
        lastErr = e;
        if (attempt < retries) await sleep(1000 * 2 ** attempt);
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  };
}

// ---------------------------------------------------------------- fixtures
export type FixtureBody = Buffer | string | object;
export interface FixtureEntry {
  status?: number;
  body: FixtureBody;
}

function toBuffer(b: FixtureBody): Buffer {
  if (Buffer.isBuffer(b)) return b;
  if (typeof b === "string") return Buffer.from(b);
  return Buffer.from(JSON.stringify(b));
}

/** In-memory fixture fetcher. Unknown URL -> FixtureMiss (proves a test never touched the network). */
export function fixtureFetcher(map: Map<string, FixtureEntry> | Record<string, FixtureEntry | FixtureBody>): Fetcher {
  const m = map instanceof Map ? map : new Map(Object.entries(map).map(([k, v]) => [k, isEntry(v) ? v : { body: v as FixtureBody }]));
  return async (url) => {
    const e = m.get(url);
    if (!e) throw new FixtureMiss(url);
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
function isEntry(v: unknown): v is FixtureEntry {
  return typeof v === "object" && v !== null && !Buffer.isBuffer(v) && "body" in (v as object) && Object.keys(v as object).every((k) => k === "body" || k === "status");
}

const urlKey = (url: string) => createHash("sha1").update(url).digest("hex");

/** Fixture directory: index.json {url: {file,status}} + body files. */
export function dirFixtureFetcher(dir: string): Fetcher {
  const index: Record<string, { file: string; status: number }> = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
  return async (url) => {
    const e = index[url];
    if (!e) throw new FixtureMiss(url);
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
export function recordingFetcher(inner: Fetcher, dir: string, maxRecordBytes = 3 * 1024 * 1024): Fetcher {
  fs.mkdirSync(dir, { recursive: true });
  const idxPath = path.join(dir, "index.json");
  const index: Record<string, { file: string; status: number }> = fs.existsSync(idxPath) ? JSON.parse(fs.readFileSync(idxPath, "utf8")) : {};
  return async (url, opts) => {
    const r = await inner(url, opts);
    const parts: Buffer[] = [];
    let n = 0;
    let tooBig = false;
    const body = (async function* () {
      for await (const c of r.body) {
        const b = Buffer.from(c.buffer, c.byteOffset, c.byteLength);
        n += b.length;
        if (n <= maxRecordBytes) parts.push(b);
        else tooBig = true;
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

export function defaultFetcher(): Fetcher {
  const fx = process.env.MCP_SOURCECHECK_FIXTURES;
  if (fx) return dirFixtureFetcher(fx);
  const rec = process.env.MCP_SOURCECHECK_RECORD;
  const real = realFetcher();
  return rec ? recordingFetcher(real, rec) : real;
}
