# Template: telling a maintainer that the npm package does not match the repository

A draft for your own use; the tool never sends anything. Use it when `mcp-sourcecheck check` reports `MISMATCH` for an MCP
server and you have confirmed the finding. Edit freely, keep it short and kind. A mismatch is a byte-level fact, not a
claim about intent: in most cases it is a benign build step, a release job or a forgotten file.

Before you send it:

1. Run the check a second time with a fresh download, so archive effects (`export-ignore`, line endings) are ruled out:
   `npx github:KemalG-u/mcp-sourcecheck check <package>@<version> --confirm`
2. If the project has a security policy (`SECURITY.md` or a "Report a vulnerability" link), use that private channel for
   anything that could be a real compromise. A plain issue is fine for an ordinary packaging difference.
3. Do not post the finding publicly, or name the package in a roundup, before the maintainer has had time to answer.

---

**Subject:** `<package>@<version>`: published npm files differ from the repository at `<commit>`

Hello `<maintainer name or team>`,

Thank you for `<package>`. I run it as an MCP server and, before pinning it, I compared the published npm package with its
source repository using [mcp-sourcecheck](https://github.com/KemalG-u/mcp-sourcecheck).

**What I found.** For `<package>@<version>` (linked commit `<commit>`, found through `<attestation | gitHead | tag>`), the
tool reports `MISMATCH`: `<N>` file(s) in the npm tarball differ from the repository at that commit:

- `<path/one>`: `<one line, for example "not in the repository" or "bytes differ">`
- `<path/two>`: `<...>`

**How to reproduce it.**

```sh
npx github:KemalG-u/mcp-sourcecheck check <package>@<version> --confirm
```

The output lists each differing file and the exact commit it was compared with. The tool downloads the tarball and the
source archive and compares the bytes; it does not run any package code. `--confirm` repeats the comparison with a fresh
download and a `git fetch` of the commit. (Tool version: `<mcp-sourcecheck --version>`; date: `<YYYY-MM-DD>`.)

**This is probably harmless.** A difference like this is often a build step that writes a file at publish time (a key or
version substituted into a placeholder, a generated data file, a README written by the release job) or a file that was
never committed. I am not claiming anything about intent, and I may have misread the situation, in which case I apologise
for the noise.

**What would help me,** whenever you have time and only if it is easy:

- a short note on where the differing file(s) come from, or
- publishing from CI with npm provenance (`npm publish --provenance`), which lets users link a package version to a
  commit, or
- nothing at all: this message needs no action.

There is no deadline and no pressure from my side. I have not shared this with anyone else. If you prefer another channel
or want the full tool output, tell me and I will send it.

Thanks for your work on this,
`<your name>`

`<If you prepared this message with AI assistance, say so here.>`
