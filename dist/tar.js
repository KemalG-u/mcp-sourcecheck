// Small streaming tar reader (ustar + pax + GNU long names). No dependencies.
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import zlib from "node:zlib";
class ByteReader {
    maxBytes;
    chunks = [];
    len = 0;
    total = 0;
    it;
    done = false;
    constructor(src, maxBytes) {
        this.maxBytes = maxBytes;
        this.it = src[Symbol.asyncIterator]();
    }
    async fill() {
        if (this.done)
            return false;
        const r = await this.it.next();
        if (r.done) {
            this.done = true;
            return false;
        }
        const b = Buffer.from(r.value.buffer, r.value.byteOffset, r.value.byteLength);
        this.total += b.length;
        if (this.total > this.maxBytes)
            throw new Error(`tar stream exceeds ${this.maxBytes} bytes`);
        this.chunks.push(b);
        this.len += b.length;
        return true;
    }
    /** read up to n bytes (fewer only at EOF) */
    async read(n) {
        while (this.len < n)
            if (!(await this.fill()))
                break;
        const take = Math.min(n, this.len);
        if (take === 0)
            return Buffer.alloc(0);
        const out = [];
        let need = take;
        while (need > 0) {
            const c = this.chunks[0];
            if (c.length <= need) {
                out.push(c);
                this.chunks.shift();
                need -= c.length;
            }
            else {
                out.push(c.subarray(0, need));
                this.chunks[0] = c.subarray(need);
                need = 0;
            }
        }
        this.len -= take;
        return out.length === 1 ? out[0] : Buffer.concat(out);
    }
    async skip(n) {
        while (n > 0) {
            const b = await this.read(Math.min(n, 1 << 20));
            if (b.length === 0)
                throw new Error("unexpected end of tar stream");
            n -= b.length;
        }
    }
}
function cstr(b) {
    const z = b.indexOf(0);
    return b.toString("utf8", 0, z === -1 ? b.length : z);
}
function parseNum(b) {
    if (b[0] & 0x80) {
        // base-256
        let n = 0;
        for (let i = 1; i < b.length; i++)
            n = n * 256 + b[i];
        return n;
    }
    const s = cstr(b).trim();
    return s === "" ? 0 : parseInt(s, 8);
}
function parsePax(buf) {
    const out = {};
    let i = 0;
    while (i < buf.length) {
        const sp = buf.indexOf(0x20, i);
        if (sp === -1)
            break;
        const len = parseInt(buf.toString("utf8", i, sp), 10);
        if (!Number.isFinite(len) || len <= 0)
            break;
        const rec = buf.toString("utf8", sp + 1, i + len - 1);
        const eq = rec.indexOf("=");
        if (eq > 0)
            out[rec.slice(0, eq)] = rec.slice(eq + 1);
        i += len;
    }
    return out;
}
function verifyChecksum(h) {
    const stored = parseInt(cstr(h.subarray(148, 156)).trim() || "0", 8);
    let sum = 0;
    for (let i = 0; i < 512; i++)
        sum += i >= 148 && i < 156 ? 32 : h[i];
    return sum === stored;
}
export async function* tarEntries(src, opts = {}) {
    const rd = new ByteReader(src, opts.maxBytes ?? 2 * 1024 * 1024 * 1024);
    let nextPath;
    let nextLink;
    let paxNext = {};
    for (;;) {
        const h = await rd.read(512);
        if (h.length < 512)
            return;
        if (h.every((x) => x === 0))
            return;
        if (!verifyChecksum(h))
            throw new Error("tar header checksum mismatch");
        const name = cstr(h.subarray(0, 100));
        let size = parseNum(h.subarray(124, 136));
        const typeflag = String.fromCharCode(h[156] || 0x30);
        const linkname = cstr(h.subarray(157, 257));
        const magic = h.toString("latin1", 257, 262);
        const prefix = magic === "ustar" ? cstr(h.subarray(345, 500)) : "";
        let path = prefix ? `${prefix}/${name}` : name;
        const pad = (512 - (size % 512)) % 512;
        if (typeflag === "x" || typeflag === "g" || typeflag === "L" || typeflag === "K") {
            if (size > 1 << 20)
                throw new Error("tar metadata record too large");
            const body = await rd.read(size);
            await rd.skip(pad);
            if (typeflag === "x")
                paxNext = parsePax(body);
            else if (typeflag === "g")
                opts.onGlobal?.(parsePax(body));
            else if (typeflag === "L")
                nextPath = cstr(body);
            else
                nextLink = cstr(body);
            continue;
        }
        if (paxNext.path)
            path = paxNext.path;
        if (paxNext.size)
            size = parseInt(paxNext.size, 10);
        if (nextPath)
            path = nextPath;
        const link = nextLink ?? paxNext.linkpath ?? linkname;
        paxNext = {};
        nextPath = undefined;
        nextLink = undefined;
        const realPad = (512 - (size % 512)) % 512;
        let type = "other";
        if (typeflag === "0" || typeflag === "\0" || typeflag === "7")
            type = "file";
        else if (typeflag === "5")
            type = "dir";
        else if (typeflag === "2" || typeflag === "1")
            type = "symlink";
        if (type !== "file") {
            await rd.skip(size + realPad);
            yield { path, type, size: 0, sha256: "", linkname: link || undefined };
            continue;
        }
        const keep = opts.keep ? opts.keep(path, size) : false;
        const hash = createHash("sha256");
        const parts = [];
        let left = size;
        while (left > 0) {
            const b = await rd.read(Math.min(left, 1 << 16));
            if (b.length === 0)
                throw new Error("unexpected end of tar stream");
            hash.update(b);
            if (keep)
                parts.push(b);
            left -= b.length;
        }
        await rd.skip(realPad);
        yield { path, type, size, sha256: hash.digest("hex"), data: keep ? Buffer.concat(parts) : undefined };
    }
}
export function gunzipStream(src) {
    const gz = zlib.createGunzip();
    const rs = Readable.from(src);
    rs.on("error", (e) => gz.destroy(e));
    rs.pipe(gz);
    return gz;
}
export function bufferStream(b) {
    return (async function* () {
        yield b;
    })();
}
/** strip the first path segment ("package/" or "<repo>-<sha>/") */
export function stripFirst(p) {
    const i = p.indexOf("/");
    if (i === -1)
        return null;
    const rest = p.slice(i + 1);
    return rest === "" ? null : rest;
}
/** Read an npm .tgz (bytes) into a file list. */
export async function readPackedFiles(bytes) {
    const files = [];
    const entries = tarEntries(gunzipStream(bufferStream(bytes)), { keep: (_p, size) => size <= 2 * 1024 * 1024, maxBytes: 1024 * 1024 * 1024 });
    for await (const e of entries) {
        if (e.type !== "file")
            continue;
        const rel = stripFirst(e.path);
        if (!rel)
            continue;
        files.push({ path: rel, sha256: e.sha256, size: e.size, data: e.data });
    }
    return files;
}
