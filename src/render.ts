import type { CheckResult, Verdict } from "./check.js";
import type { ConfirmResult } from "./confirm.js";
import type { Drift } from "./lock.js";
import type { ScanEntry } from "./scan.js";

const tty = !!process.stdout.isTTY && !process.env.NO_COLOR;
const c = (n: number, s: string) => (tty ? `\x1b[${n}m${s}\x1b[0m` : s);
const COLOR: Record<Verdict, (s: string) => string> = {
  REBUILT: (s) => c(32, s),
  "SOURCE-MATCH": (s) => c(32, s),
  "ATTESTED-ONLY": (s) => c(33, s),
  UNLINKED: (s) => c(33, s),
  MISMATCH: (s) => c(31, s),
};
export const verdictText = (v: Verdict) => COLOR[v](v);

export function renderCheck(r: CheckResult, confirm?: ConfirmResult): string {
  const L: string[] = [];
  L.push(`${verdictText(r.verdict).padEnd(tty ? 22 : 14)} ${r.package}@${r.version}${r.floating ? "  (floating input)" : ""}`);
  for (const x of r.reasons) L.push(`  ${x}`);
  L.push(`  repository : ${r.p1.repo ?? "(none)"}${r.p1.directory ? `/${r.p1.directory}${r.p1.directorySource === "detected" ? " (directory detected)" : ""}` : ""}`);
  L.push(`  provenance : ${r.p2.attestation === "provenance" ? `present, subject digest ${r.p2.subjectDigestMatches ? "matches" : "DOES NOT match"} the tarball; signature not verified here` : "none"}`);
  L.push(`  commit     : ${r.p3.commit ? `${r.p3.commit.slice(0, 12)} via ${r.p3.basis}${r.p3.tag ? ` (${r.p3.tag})` : ""}` : "(none)"}`);
  if (r.p4?.status === "compared" && r.p4.counts) {
    const k = r.p4.counts;
    L.push(
      `  files      : ${r.p4.total} in tarball: ${k.identical} identical, ${k["eol-only"] + k.copied + k["manifest-normalized"] + k["version-stamped"]} explained copies/normalised, ${k["build-output"] + k["bundled-dependency"]} build output or bundled (unverified)` +
        `, ${k.modified + k.unexplained + k["manifest-diff"]} flagged`,
    );
  } else if (r.p4) L.push(`  files      : not compared (${r.p4.reason})`);
  if (r.p5) L.push(`  rebuild    : ${r.p5.status}${r.p5.detail ? ` - ${r.p5.detail}` : ""}`);
  if (r.mismatch) {
    L.push(`  ${c(31, "needs review")}: ${r.mismatch.kind}. This is a byte-level fact, not a verdict about intent.`);
    for (const f of r.mismatch.files.slice(0, 12)) L.push(`    - ${f.path}  [${f.class}] ${f.detail ?? ""}`);
    if (r.mismatch.files.length > 12) L.push(`    ... ${r.mismatch.files.length - 12} more (use --json)`);
  }
  if (confirm) {
    L.push(`  second look: ${confirm.conclusion} (${confirm.method})`);
    for (const f of confirm.files.slice(0, 12)) L.push(`    - ${f.path}: ${f.reproduced ? "reproduced" : "NOT reproduced"} - ${f.detail}`);
    if (confirm.note) L.push(`    ${confirm.note}`);
  }
  for (const w of r.warnings) L.push(`  note: ${w}`);
  return L.join("\n");
}

export function renderScan(entries: ScanEntry[], results: Map<string, CheckResult | Error>): string {
  const L: string[] = [];
  if (entries.length === 0) return "No MCP server entries found in the known config locations.";
  for (const e of entries) {
    const head = `${e.client.padEnd(14)} ${e.serverName.padEnd(24)}`;
    if (e.kind === "npm") {
      const key = `${e.package}@${e.requested ?? "latest"}`;
      const r = results.get(key);
      const flag = e.floating ? c(33, " FLOATING") : "";
      if (r instanceof Error) L.push(`${head} ${key}${flag}  check failed: ${r.message}`);
      else if (r) L.push(`${head} ${key}${flag}  ${verdictText(r.verdict)} (${r.package}@${r.version})`);
      else L.push(`${head} ${key}${flag}`);
      if (e.note) L.push(`${" ".repeat(40)}${e.note}`);
    } else if (e.kind === "remote") L.push(`${head} remote ${e.url ?? ""}  - remote, cannot be verified by anyone but its operator`);
    else L.push(`${head} ${e.kind}${e.command ? ` (${e.command})` : ""}  - ${e.note ?? ""}`);
  }
  return L.join("\n");
}

export function renderDrift(drift: Drift[], checked: number): string {
  if (drift.length === 0) return `OK: ${checked} locked entries unchanged.`;
  return [`DRIFT in ${new Set(drift.map((d) => d.package + "@" + d.version)).size} of ${checked} locked entries:`, ...drift.map((d) => `  ${d.package}@${d.version}: ${d.kind}  locked=${d.locked.slice(0, 40)} now=${d.now.slice(0, 40)}`)].join("\n");
}
