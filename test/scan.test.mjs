import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scan, knownLocations, parseJsonc, interpret } from "../dist/scan.js";

const fx = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const home = path.join(fx, "scan-home");
const cwd = path.join(fx, "scan-project");

test("known locations cover Claude Code, Desktop, Cursor and VS Code on every platform", () => {
  for (const platform of ["linux", "darwin", "win32"]) {
    const L = knownLocations({ home: "/h", cwd: "/p", platform, appdata: "/h/AppData/Roaming" });
    for (const c of ["claude-code", "claude-desktop", "cursor", "vscode"]) assert.ok(L.some((l) => l.client === c), `${platform} ${c}`);
    assert.ok(L.some((l) => l.file.endsWith(".claude.json")));
    assert.ok(L.some((l) => l.file.endsWith(".mcp.json")));
  }
});

test("scan reads only fixture configs and finds floating npx servers", () => {
  const s = scan({ home, cwd, platform: "linux" });
  assert.equal(s.found.length, 6);
  const by = Object.fromEntries(s.entries.map((e) => [e.serverName, e]));
  assert.equal(by.filesystem.floating, false);
  assert.equal(by.filesystem.package, "@modelcontextprotocol/server-filesystem");
  assert.equal(by.filesystem.requested, "2.4.1");
  assert.equal(by.memory.floating, true);
  assert.equal(by["pinned-range"].floating, true);
  assert.equal(by["latest-tag"].floating, true);
  assert.equal(by["project-floating"].floating, true);
  assert.equal(by["vs-npx"].package, "demo-mcp");
  assert.equal(by["vs-npx"].floating, false);
  assert.equal(by["pnpm-dlx"].package, "@scope/tool");
  assert.equal(by["remote-thing"].kind, "remote");
  assert.equal(by["vscode-http"].kind, "remote");
  assert.equal(by.py.kind, "pypi");
  assert.equal(by.dock.kind, "docker");
  assert.equal(by.local.kind, "other");
  assert.equal(s.entries.filter((e) => e.floating).length, 4);
});

test("env values (secrets) never end up in scan results", () => {
  const s = scan({ home, cwd, platform: "linux" });
  assert.ok(!JSON.stringify(s).includes("sk-example"));
});

test("explicit --config files replace the well-known locations", () => {
  const s = scan({ files: [path.join(cwd, ".mcp.json")] });
  assert.equal(s.entries.length, 1);
  assert.equal(s.entries[0].client, "explicit");
});

test("jsonc and interpret edge cases", () => {
  assert.deepEqual(parseJsonc('{ /* c */ "a": "//not a comment", }'), { a: "//not a comment" });
  const bs = String.fromCharCode(92);
  assert.equal(interpret("x", { command: ["C:", "Program Files", "nodejs", "npx.cmd"].join(bs), args: ["-y", "pkg@1.2.3"] }).package, "pkg");
  assert.equal(interpret("x", { command: "npx", args: ["-y", "github:user/repo"] }).kind, "other");
});

test("--home on win32 never reads the real %APPDATA%; an explicit appdata still wins", () => {
  const prev = process.env.APPDATA;
  process.env.APPDATA = path.join("/real", "user", "AppData", "Roaming");
  try {
    const under = (L, dir) => L.filter((l) => l.file.includes(dir));
    const withHome = knownLocations({ home: "/h", cwd: "/p", platform: "win32" });
    assert.equal(under(withHome, "real").length, 0, "real APPDATA must not be used when --home is given");
    assert.ok(withHome.some((l) => l.client === "claude-desktop" && l.file === path.join("/h", "AppData", "Roaming", "Claude", "claude_desktop_config.json")));
    assert.ok(knownLocations({ home: "/h", cwd: "/p", platform: "win32", appdata: "/x/ad" }).some((l) => l.file === path.join("/x/ad", "Claude", "claude_desktop_config.json")));
    // without --home the real APPDATA is still the default
    const noHome = knownLocations({ cwd: "/p", platform: "win32" });
    assert.ok(under(noHome, "real").length > 0);
  } finally {
    if (prev === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = prev;
  }
});
