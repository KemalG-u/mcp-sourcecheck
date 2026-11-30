#!/usr/bin/env node
// Census + check of the most-downloaded npm MCP servers in the official registry.
//   node bench/run.mjs --limit 10
//   node bench/run.mjs --limit 100 --rebuild-sample 30      (writes bench/snapshot-<date>.json + bench/results.json)
// Everything is cached in bench/cache (git-ignored) so a run can be resumed; --refresh ignores the cache.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check, isExactVersion, realFetcher, getJson, fetchAllRegistry, census, npmTargets, confirmMismatch, applyConfirmation, VERSION } from "../dist/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (k, d) => {
  const i = args.indexOf(`--${k}`);
  return i === -1 ? d : args[i + 1] ?? true;
};
const LIMIT = Number(opt("limit", 10));
const REBUILD_SAMPLE = Number(opt("rebuild-sample", 0));
const CONC = Number(opt("concurrency", 3));
const DATE = opt("date", new Date().toISOString().slice(0, 10));
const REFRESH = args.includes("--refresh");
const RECHECK = args.includes("--recheck"); // recompute the per-package checks, keep registry/downloads/rebuild caches
const CACHE = path.join(here, "cache");
fs.mkdirSync(path.join(CACHE, "checks"), { recursive: true });
fs.mkdirSync(path.join(CACHE, "rebuild"), { recursive: true });
const log = (...a) => console.error(new Date().toISOString().slice(11, 19), ...a);
const f = realFetcher();
const readJson = (p) => (fs.existsSync(p) && !REFRESH ? JSON.parse(fs.readFileSync(p, "utf8")) : null);
const writeJson = (p, o) => fs.writeFileSync(p, JSON.stringify(o, null, 2) + "\n");
const safe = (s) => s.replace(/[^A-Za-z0-9._-]/g, "_");

// ------------------------------------------------------------------ 1. registry
let reg = readJson(path.join(CACHE, "registry.json"));
if (!reg) {
  log("fetching the official MCP registry (all pages)...");
  const r = await fetchAllRegistry(f, (n, total) => n % 5 === 0 && log(`  page ${n}, ${total} rows`));
  reg = { fetchedAt: new Date().toISOString(), pages: r.pages, servers: r.servers };
  writeJson(path.join(CACHE, "registry.json"), reg);
}
const cen = census(reg.servers);
log("registry:", JSON.stringify(cen));

async function pool(items, n, fn) {
  const res = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < items.length) {
        const my = i++;
        res[my] = await fn(items[my], my);
      }
    }),
  );
  return res;
}
// ------------------------------------------------------------------ 2. downloads
const targets = npmTargets(reg.servers);
let dl = readJson(path.join(CACHE, "downloads.json")) ?? {};
const need = dl.__done ? [] : targets.map((t) => t.package).filter((n) => !(n in dl));
log(`downloads: ${targets.length} npm packages, ${need.length} to fetch`);
const API = "https://api.npmjs.org/downloads/point/last-week/";
const unscoped = need.filter((n) => !n.startsWith("@"));
for (let i = 0; i < unscoped.length; i += 100) {
  const chunk = unscoped.slice(i, i + 100);
  let j = null;
  try {
    j = await getJson(f, API + chunk.join(","));
  } catch (e) {
    log("bulk failed, falling back to single:", e.message);
  }
  if (j && chunk.length > 1) for (const n of chunk) dl[n] = j[n]?.downloads ?? null;
  else if (j && chunk.length === 1) dl[chunk[0]] = j.downloads ?? null;
  else
    for (const n of chunk) {
      try {
        dl[n] = (await getJson(f, API + n))?.downloads ?? null;
      } catch {
        dl[n] = null;
      }
    }
  writeJson(path.join(CACHE, "downloads.json"), dl);
}
// scoped packages cannot be bulk-queried. The npm search endpoint returns weekly downloads for 250 packages per call,
// so page through the MCP keyword results first and only query the remainder one by one.
const wanted = new Set(need);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function searchPage(q, from) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const r = await f(`https://registry.npmjs.org/-/v1/search?text=${q}&size=250&from=${from}`, { headers: { accept: "application/json" } });
    const chunks = [];
    for await (const c of r.body) chunks.push(Buffer.from(c));
    const text = Buffer.concat(chunks).toString("utf8");
    if (r.status === 200) return JSON.parse(text);
    await sleep(Math.min(60000, 2000 * 2 ** attempt));
  }
  return null;
}
const SEARCH_BUDGET_PAGES = Number(opt("search-pages", 100));
let searchHits = 0;
for (const q of ["keywords:mcp", "mcp-server", "modelcontextprotocol"]) {
  let pages = 0;
  for (let from = 0; pages < SEARCH_BUDGET_PAGES; from += 250, pages++) {
    if (!need.some((n) => n.startsWith("@") && !(n in dl))) break;
    const j = await searchPage(encodeURIComponent(q), from);
    if (!j || !j.objects?.length) break;
    for (const o of j.objects) {
      const n = o.package?.name;
      if (n && wanted.has(n) && !(n in dl) && o.downloads?.weekly !== undefined) {
        dl[n] = o.downloads.weekly;
        searchHits++;
      }
    }
    if (pages % 20 === 0) {
      writeJson(path.join(CACHE, "downloads.json"), dl);
      log(`  search "${q}" page ${pages}/${Math.ceil(j.total / 250)}: ${searchHits} scoped/other hits so far`);
    }
    await sleep(900);
  }
}
writeJson(path.join(CACHE, "downloads.json"), dl);
const remaining = need.filter((n) => !(n in dl));
log(`downloads: search covered ${searchHits}; ${remaining.length} packages still without a count`);
let k = 0;
const SINGLE_BUDGET_MS = Number(opt("single-minutes", 10)) * 60_000;
const tSingle = Date.now();
await pool(remaining, 2, async (n) => {
  if (Date.now() - tSingle > SINGLE_BUDGET_MS) return;
  try {
    dl[n] = (await getJson(f, API + n.replace("/", "%2f")))?.downloads ?? null;
  } catch (e) {
    /* leave unknown, do not record as zero */
  }
  await sleep(300);
  if (++k % 200 === 0) {
    writeJson(path.join(CACHE, "downloads.json"), dl);
    log(`  single lookups ${k}/${remaining.length}`);
  }
});
dl.__done = true; // the download stage is frozen for this snapshot; --refresh redoes it
writeJson(path.join(CACHE, "downloads.json"), dl);
const ranked = targets.map((t) => ({ ...t, weekly: dl[t.package] ?? null })).sort((a, b) => (b.weekly ?? -1) - (a.weekly ?? -1) || a.package.localeCompare(b.package));
const withDl = ranked.filter((r) => r.weekly !== null).length;
const unknownDl = ranked.length - withDl;
log(`ranked: ${withDl} of ${ranked.length} npm packages have a download count; top: ${ranked.slice(0, 3).map((r) => `${r.package}=${r.weekly}`).join(", ")}`);

// ------------------------------------------------------------------ 3. check the top N
const top = ranked.slice(0, LIMIT);
const repoCache = new Map();
async function checkOne(t, opts = {}) {
  const file = path.join(CACHE, opts.rebuild ? "rebuild" : "checks", safe(`${t.package}@${t.version ?? "latest"}`) + ".json");
  const c = opts.rebuild || !RECHECK ? readJson(file) : null;
  if (c) return c;
  const spec = isExactVersion(t.version) ? `${t.package}@${t.version}` : `${t.package}@latest`;
  let out;
  try {
    let r = await check(spec, { fetch: f, repoCache, repoCacheMax: 4, rebuild: !!opts.rebuild, rebuildTimeoutMs: 20 * 60_000 });
    let second;
    if (r.verdict === "MISMATCH" && !opts.rebuild) {
      try {
        second = await confirmMismatch(r, { fetch: f });
        r = applyConfirmation(r, second);
      } catch (e) {
        second = { conclusion: "unconfirmed", note: String(e.message).slice(0, 200), files: [] };
      }
    }
    out = { ok: true, result: r, secondVerification: second };
  } catch (e) {
    out = { ok: false, error: { code: e.code ?? "error", message: String(e.message).slice(0, 300) }, spec };
  }
  writeJson(file, out);
  return out;
}
log(`checking top ${top.length}...`);
const checked = await pool(top, CONC, async (t, i) => {
  const o = await checkOne(t);
  log(`  [${i + 1}/${top.length}] ${t.package}@${t.version ?? "latest"} -> ${o.ok ? o.result.verdict : "ERROR " + o.error.code}`);
  return o;
});

// ------------------------------------------------------------------ 4. rebuild sample
let rebuildRows = {};
if (REBUILD_SAMPLE > 0) {
  const eligible = top.map((t, i) => ({ t, o: checked[i] })).filter((x) => x.o.ok && x.o.result.verdict === "SOURCE-MATCH").slice(0, REBUILD_SAMPLE);
  log(`rebuild sample: ${eligible.length} SOURCE-MATCH packages (top by downloads), up to ${REBUILD_SAMPLE}`);
  await pool(eligible, 2, async ({ t }, i) => {
    const o = await checkOne(t, { rebuild: true });
    const r = o.ok ? o.result : null;
    rebuildRows[t.package] = r ? { verdict: r.verdict, status: r.p5?.status ?? `not-run (verdict ${r.verdict} on re-check)`, detail: r.p5?.detail ?? null, differingFiles: r.p5?.differingFiles ?? null, durationMs: r.p5?.durationMs ?? null } : { verdict: null, status: "check-error", detail: o.error.message };
    log(`  rebuild [${i + 1}/${eligible.length}] ${t.package}: ${rebuildRows[t.package].status}`);
  });
}

// ------------------------------------------------------------------ 5. write outputs
const rows = top.map((t, i) => {
  const o = checked[i];
  const base = { rank: i + 1, package: t.package, version: t.version ?? null, weeklyDownloads: t.weekly, registryServers: t.servers };
  if (!o.ok) return { ...base, verdict: null, error: o.error };
  const r = o.result;
  const c = r.p4?.counts;
  return {
    ...base,
    resolvedVersion: r.version,
    verdict: r.verdict,
    attested: r.p2.attestation === "provenance" && r.p2.subjectDigestMatches === true,
    commit: r.p3.commit,
    commitBasis: r.p3.basis,
    repository: r.p1.repo,
    directory: r.p1.directory,
    files: r.p4?.status === "compared" ? { total: r.p4.total, verified: r.p4.verifiedFiles, buildOutput: r.p4.buildOutputFiles, flagged: c.modified + c.unexplained + c["manifest-diff"] } : null,
    reasons: r.reasons,
    mismatch: r.mismatch ? { kind: r.mismatch.kind, review: "needs-review", files: r.mismatch.files.map((x) => ({ path: x.path, class: x.class, detail: x.detail })) } : undefined,
    dismissedAfterSecondVerification: r.dismissedMismatch ? r.dismissedMismatch.files.map((x) => ({ path: x.path, class: x.class })) : undefined,
    secondVerification: o.secondVerification ? { conclusion: o.secondVerification.conclusion, files: o.secondVerification.files, note: o.secondVerification.note } : undefined,
    rebuild: rebuildRows[t.package],
    verdictAfterRebuild: rebuildRows[t.package]?.status === "identical" ? "REBUILT" : r.verdict,
    reproduce: r.reproduce,
  };
});
const ok = rows.filter((r) => r.verdict);
const count = (v) => ok.filter((r) => r.verdict === v).length;
const rebuiltTried = Object.keys(rebuildRows).length;
const rebuilt = Object.values(rebuildRows).filter((r) => r.status === "identical").length;
const flaggedPkgs = ok.filter((r) => r.verdict === "MISMATCH");
const summary = {
  checked: ok.length,
  errors: rows.length - ok.length,
  attested: ok.filter((r) => r.attested).length,
  sourceMatch: count("SOURCE-MATCH") + count("REBUILT"),
  rebuiltCandidatesMatch: Object.values(rebuildRows).filter((r) => r.status === "identical").length,
  attestedOnly: count("ATTESTED-ONLY"),
  unlinked: count("UNLINKED"),
  mismatchNeedsReview: flaggedPkgs.length,
  flaggedFiles: flaggedPkgs.reduce((s, r) => s + (r.mismatch?.files.length ?? 0), 0),
  rebuild: { tried: rebuiltTried, identical: rebuilt, differs: Object.values(rebuildRows).filter((r) => r.status === "differs").length, other: Object.values(rebuildRows).filter((r) => !["identical", "differs"].includes(r.status)).length },
  remoteServers: cen.remoteOnly,
};
const tableLine = `${summary.checked} checked | ${summary.attested} attested | ${summary.sourceMatch} source-match | ${summary.unlinked} unlinked | ${summary.flaggedFiles} flagged files in ${summary.mismatchNeedsReview} packages (needs review) | rebuilt ${summary.rebuild.identical}/${summary.rebuild.tried}`;
log("TABLE:", tableLine);

const full = LIMIT >= 100;
const meta = { npmPackagesInRegistry: ranked.length, packagesWithDownloadCount: withDl, packagesWithoutDownloadCount: unknownDl, tool: "mcp-sourcecheck", toolVersion: VERSION, date: DATE, node: process.version, limit: LIMIT, rankBy: "npm downloads, last 7 days (api.npmjs.org), at fetch time", versionChecked: "the version declared by the registry entry (latest when not an exact version)" };
const resultsPath = full ? path.join(here, "results.json") : path.join(CACHE, `results-limit${LIMIT}.json`);
writeJson(resultsPath, { meta, summary, tableLine, rows });
if (full) {
  writeJson(path.join(here, `snapshot-${DATE}.json`), {
    meta: { ...meta, registry: "https://registry.modelcontextprotocol.io/v0/servers", registryFetchedAt: reg.fetchedAt, pages: reg.pages },
    census: cen,
    npmPackages: ranked.map((r) => ({ package: r.package, registryVersion: r.version ?? null, weeklyDownloads: r.weekly, servers: r.servers })),
  });
  fs.writeFileSync(path.join(here, "table.txt"), tableLine + `\n${cen.remoteOnly} remote-only servers, cannot be verified by anyone but their operators (${cen.withRemote} servers offer a remote endpoint)\n`);
}
log("wrote", resultsPath);
console.log(JSON.stringify({ census: cen, summary, tableLine }, null, 2));
