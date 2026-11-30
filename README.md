# mcp-sourcecheck

**Check that the MCP server you run is built from the code you can read.**

[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![node >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)
[![dependencies: 0](https://img.shields.io/badge/runtime%20dependencies-0-brightgreen.svg)](package.json)

An MCP server from npm runs with your files, tokens and shell. You read its GitHub repository, then `npx` runs a tarball
that was built somewhere else. `mcp-sourcecheck` ties the two together: it downloads the published tarball, finds the
commit it claims to come from, and compares the bytes. By default it never runs any server or package code.

```sh
npx github:KemalG-u/mcp-sourcecheck scan          # every MCP server in your Claude Code / Desktop / Cursor / VS Code config
npx github:KemalG-u/mcp-sourcecheck check @modelcontextprotocol/server-filesystem@2.4.1
```

## What we measured

{{MEASURED}}

## 30 seconds

```console
$ npx github:KemalG-u/mcp-sourcecheck check @modelcontextprotocol/server-filesystem@2.4.1 --rebuild
{{OUTPUT}}
```

Verdicts, strongest first:

| Verdict | Meaning |
|---|---|
| `REBUILT` | Rebuilt from the linked commit in a sandbox (`--rebuild`); every published file is byte-identical. |
| `SOURCE-MATCH` | A commit is linked and every tarball file is identical to it, except build output, which is counted and reported but not verified. |
| `ATTESTED-ONLY` | npm provenance exists and matches the tarball, but the source could not be compared. |
| `UNLINKED` | Nothing ties this version to a commit. |
| `MISMATCH` | Files differ from the linked source (or the attestation contradicts the tarball). Always marked `needs-review`: a byte-level fact, never a claim about intent. |

## How it works

```mermaid
flowchart LR
  A[package@version] --> P1[P1 repository field -> GitHub repo]
  A --> T[published tarball + SHA-512]
  T --> P2[P2 provenance subject digest == tarball?<br/>source repo == repository field?]
  P2 --> P3[P3 commit: attestation, else gitHead, else unambiguous tag]
  P1 --> P3
  P3 --> P4[P4 every tarball file vs the commit<br/>monorepo: repository.directory]
  P4 --> V{verdict}
  P4 -. --rebuild, Linux + bubblewrap .-> P5[P5 npm ci --ignore-scripts, build offline, npm pack, compare]
  P5 --> V
```

| Step | What it does | What it does not do |
|---|---|---|
| P1 | Resolves the `repository` field (GitHub) | Other hosts: reported, not compared |
| P2 | Reads the SLSA statement; checks subject digest and source repository | Does not verify the Sigstore signature: run `npm audit signatures` for that |
| P3 | Picks the commit from provenance, `gitHead` or a tag, in that order | Ambiguous tags are not guessed |
| P4 | Byte-compares every file; explains CRLF, copied LICENSE, npm-normalised `package.json`, build output | Build output is not verified without P5 |
| P5 | Opt-in rebuild inside bubblewrap, network off for the build | pnpm/yarn/no lockfile: reported `unsupported` |

## Other commands

```sh
mcp-sourcecheck scan [--home DIR] [--config FILE]   # find servers in client configs, flag floating `npx -y pkg`, check each
mcp-sourcecheck lock pkg@1.2.3 | --from-scan        # write mcp-sourcecheck.lock (version, integrity, source commit)
mcp-sourcecheck verify [--deep]                     # CI: exit 1 when integrity, commit, attestation or verdict drifted
mcp-sourcecheck check pkg --confirm                 # re-verify a MISMATCH with a fresh download + git fetch
mcp-sourcecheck setup [--claude-skill] [--write]    # AGENTS.md block / Claude skill so your agent checks before it adds a server
mcp-sourcecheck doctor                              # environment check, including what --rebuild needs
```

Every command takes `--json`. Exit codes: 0 ok, 1 findings (MISMATCH, lock drift), 2 error.

## Tell your coding agent

```sh
npx github:KemalG-u/mcp-sourcecheck setup --write       # appends the block to AGENTS.md
npx github:KemalG-u/mcp-sourcecheck setup --claude-skill --write
```

or paste: *"Before adding or updating an MCP server from npm, run `npx github:KemalG-u/mcp-sourcecheck check <package>@<exact version>`. Proceed on REBUILT or SOURCE-MATCH; ask me on ATTESTED-ONLY or UNLINKED; stop and show me the file list on MISMATCH. Never put an unpinned `npx -y <package>` in a persistent config."*

## What it does not do

- **PyPI, Docker/OCI and other registries.** npm only in v0.1.
- **Remote (HTTP/SSE) servers.** There is no package to compare; the operator's server is whatever it is. `scan` lists them as remote and says so.
- **Malware or vulnerability scanning, tool-description auditing.** Different problem; see Related work.
- **Verify signatures.** It checks that the attestation talks about this tarball and this repository. `npm audit signatures` verifies the signature.
- **Prove a rebuild is trustworthy.** `REBUILT` says the published bytes equal what the linked commit builds, with its lockfile, in that sandbox. It does not say the commit is good.
- **Verify build output without `--rebuild`.** `SOURCE-MATCH` reports how many files were covered (for example 2 of 14); the rest are build output.
- **Work on pnpm/yarn repositories for `--rebuild`**, or on hosts other than GitHub.

Where it lost in the bench is listed in [`bench/results.json`](bench/results.json): packages it could not check are rows, not omissions.

## `--rebuild` safety

`--rebuild` is the only mode that executes third-party code (the package's own build script). It refuses to run without
bubblewrap, runs `npm ci --ignore-scripts` with the network, then the build and `npm pack` with the network removed, a
read-only root, a hidden home directory and a scrubbed environment. Use a VM, container or WSL distribution you can
throw away. See [DECISIONS.md](DECISIONS.md) D7.

## Related work

- [snyk/agent-scan](https://github.com/snyk/agent-scan) scans MCP servers and agent skills for malicious content and tool poisoning. It does not tie a package to its source commit or pin versions.
- [mcp-drift](https://github.com/search?q=mcp-drift&type=repositories), mcp-lock and similar small tools pin or hash MCP tool definitions to detect change after you approved a server. They do not ask whether the code you approved matches the repository.
- `npm audit signatures` and `gh attestation verify` verify signatures and provenance. This tool starts where they stop: it compares the files.
- [reproducible-builds style tools](https://reproducible-builds.org/) rebuild everything; `--rebuild` does the same for npm, narrowly.

Corrections welcome: if a row of this table is wrong or a project is missing, open an issue.

## Reproduce

[`bench/REPRODUCE.md`](bench/REPRODUCE.md). `npm test` runs offline against recorded registry responses plus a recorded real
package (`@modelcontextprotocol/server-filesystem@2.4.1`).

## License

MIT. See [DECISIONS.md](DECISIONS.md) for the design decisions.

AI assistance: this project was prepared with Claude Code agents.
