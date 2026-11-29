// doctor: environment checks for check/scan and for the optional --rebuild.
import { spawnSync } from "node:child_process";
import { Fetcher } from "./net.js";
import { VERSION } from "./version.js";

export interface DoctorItem {
  name: string;
  ok: boolean;
  required: boolean;
  detail: string;
}

function has(cmd: string, args: string[] = ["--version"]): string | null {
  try {
    const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 10_000 });
    if (r.status === 0) return (r.stdout || r.stderr).split("\n")[0].trim();
  } catch {
    /* missing */
  }
  return null;
}

export async function doctor(f: Fetcher, opts: { offline?: boolean } = {}): Promise<DoctorItem[]> {
  const items: DoctorItem[] = [];
  const major = Number(process.versions.node.split(".")[0]);
  items.push({ name: "node >= 20", ok: major >= 20, required: true, detail: process.version });
  items.push({ name: "mcp-sourcecheck", ok: true, required: false, detail: VERSION });
  if (!opts.offline) {
    for (const [name, url] of [
      ["npm registry", "https://registry.npmjs.org/-/ping"],
      ["GitHub tags (github.com)", "https://github.com/octocat/Hello-World.git/info/refs?service=git-upload-pack"],
      ["GitHub archives (codeload)", "https://codeload.github.com/octocat/Hello-World/tar.gz/7fd1a60b01f91b314f59955a4e4d4e80d8edf11d"],
    ] as const) {
      try {
        const r = await f(url);
        for await (const _ of r.body) break;
        items.push({ name, ok: r.status === 200, required: true, detail: `HTTP ${r.status}` });
      } catch (e) {
        items.push({ name, ok: false, required: true, detail: (e as Error).message.slice(0, 120) });
      }
    }
  }
  const linux = process.platform === "linux";
  items.push({ name: "--rebuild: Linux", ok: linux, required: false, detail: process.platform });
  const bw = has("bwrap");
  items.push({ name: "--rebuild: bubblewrap", ok: !!bw, required: false, detail: bw ?? "not found (apt install bubblewrap)" });
  const npm = has("npm");
  items.push({ name: "--rebuild: npm", ok: !!npm, required: false, detail: npm ?? "not found" });
  const git = has("git");
  items.push({ name: "--confirm: git", ok: !!git, required: false, detail: git ?? "not found" });
  if (bw && linux) {
    const t = spawnSync("bwrap", ["--ro-bind", "/", "/", "--unshare-net", "--die-with-parent", "true"], { encoding: "utf8", timeout: 10_000 });
    items.push({ name: "--rebuild: sandbox works", ok: t.status === 0, required: false, detail: t.status === 0 ? "bwrap --unshare-net ok" : (t.stderr || "failed").trim().split("\n")[0] });
  }
  return items;
}
