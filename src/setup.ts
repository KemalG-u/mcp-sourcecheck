// setup: print (or write) an instruction block so a coding agent runs mcp-sourcecheck before adding an MCP server.
import fs from "node:fs";
import path from "node:path";

const CMD = "npx github:KemalG-u/mcp-sourcecheck";

export const AGENTS_BLOCK = `## MCP server provenance (mcp-sourcecheck)

Before adding or updating an MCP server that runs from npm, check that the published package is built from the code in its repository:

    ${CMD} check <package>@<exact-version>
    ${CMD} scan            # every MCP server already configured on this machine

Read the verdict:
- REBUILT: rebuilt from the linked commit in a sandbox, bytes identical. Safe to proceed.
- SOURCE-MATCH: every non-generated file is byte-identical to the linked commit. Proceed; build output is not verified.
- ATTESTED-ONLY: signed build provenance exists but the source could not be compared. Ask before proceeding.
- UNLINKED: the version cannot be tied to any commit. Ask before proceeding.
- MISMATCH: files differ from the linked source. Do not install. Report the file list to the user.

Never use a floating \`npx -y <package>\` in a persistent MCP config; pin an exact version and record it with \`${CMD} lock\`.
`;

export const SKILL_MD = `---
name: mcp-sourcecheck
description: Check that an MCP server (npm package) is built from the code in its repository before it is added to a config. Use when the user adds, updates or asks about an MCP server, or asks to audit the MCP servers they run.
---

${AGENTS_BLOCK}`;

export interface SetupResult {
  target: string;
  written: boolean;
  content: string;
  note?: string;
}

export function setup(opts: { kind: "agents-md" | "claude-skill"; dir: string; write: boolean }): SetupResult {
  if (opts.kind === "claude-skill") {
    const target = path.join(opts.dir, ".claude", "skills", "mcp-sourcecheck", "SKILL.md");
    if (!opts.write) return { target, written: false, content: SKILL_MD };
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, SKILL_MD);
    return { target, written: true, content: SKILL_MD };
  }
  const target = path.join(opts.dir, "AGENTS.md");
  if (!opts.write) return { target, written: false, content: AGENTS_BLOCK };
  const existing = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
  if (existing.includes("## MCP server provenance (mcp-sourcecheck)")) return { target, written: false, content: AGENTS_BLOCK, note: "block already present; nothing changed" };
  fs.writeFileSync(target, existing + (existing && !existing.endsWith("\n") ? "\n" : "") + (existing ? "\n" : "") + AGENTS_BLOCK);
  return { target, written: true, content: AGENTS_BLOCK };
}
