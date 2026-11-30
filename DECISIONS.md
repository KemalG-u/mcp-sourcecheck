# Decisions

Short log of the choices that shape what the tool claims. Newest last.

## D1. No runtime dependencies
Node >= 20 only. Tar reading is a ~150 line streaming parser in `src/tar.ts` (ustar, pax, GNU long names, global pax
header for the archive commit) on top of the built-in `zlib`. Reason: `npx github:...` must start fast and a supply-chain
checker should not have a supply chain. Cost: no full tar edge cases (sparse files, GNU volume headers); unknown entry
types are skipped, a corrupt header aborts with an error (tested).

## D2. `dist/` is committed, there is no `prepare` script
`npx github:KemalG-u/mcp-sourcecheck` installs from a git checkout. A `prepare: tsc` would make every first run download
TypeScript. `npm test` rebuilds `dist/`; `npm run check:dist` fails if the committed build is stale.

## D3. What each verdict means (and does not mean)
- REBUILT: P5 ran (Linux + bubblewrap), `npm ci --ignore-scripts` + the package's build script + `npm pack` from the
  linked commit produced a file set that is byte-identical to the published tarball (file by file, SHA-256).
- SOURCE-MATCH: a commit is linked (attestation, else `gitHead`, else an unambiguous tag) and every tarball file is
  either byte-identical to the same path in that commit (monorepo: under `repository.directory`, or the directory whose
  `package.json` has the same name), identical after CRLF->LF, an identical copy of another file in the repository
  (LICENSE copied from the root), a `package.json` that differs only in npm-normalised fields, or build output.
  Build output (not in the repo, package has a build script, lives in an output directory or has a source
  counterpart, and is not run by an install script) is NOT verified by SOURCE-MATCH; it is counted and printed. Only
  `--rebuild` verifies it. The coverage (`verified of total`) is part of every result. An output directory is a
  `dist/`-like name, a tsconfig `outDir`, a directory that a package script names and the repository does not track
  (`mkdir -p sdk/core-dist`), or the tarball root when the package was published from `dist/` (main/types/bin lost the
  prefix). A built file that an install script runs stays flagged (`build output of src/x.ts, run by an install script`).
- ATTESTED-ONLY: npm provenance exists and its subject digest equals the tarball's SHA-512, but the source could not be
  compared (commit missing from the repository, unsupported host, attestation without commit).
- UNLINKED: nothing ties this version to a commit (no repository, no provenance commit, no `gitHead`, no matching tag),
  or the linked commit does not exist in the repository.
- MISMATCH: a concrete contradiction. Every MISMATCH carries `review: "needs-review"`. The tool never says "malicious".
  `check --confirm` repeats the byte comparison with a fresh tarball download and a `git fetch` of the commit; that is
  how benign archive effects (export-subst, eol) are separated from differences that reproduce.

## D4. The attestation signature is not verified
`npm audit signatures` and `gh attestation verify` do that. We only check that the SLSA statement's subject digest is the
tarball's SHA-512 and that its source repository equals the `repository` field. Every result says so.

## D5. Commit sources, in order
1. SLSA provenance `resolvedDependencies[].digest.gitCommit` (only when the subject digest matched),
2. `gitHead` from the registry manifest,
3. a tag (`v1.2.3`, `1.2.3`, `name@1.2.3`, `unscoped@1.2.3`, ...) read from the git smart-HTTP ref advertisement
   (no GitHub API, so no 60 requests/hour limit). Two tags pointing at different commits = ambiguous = no link.
Disagreement between `gitHead` and the attested commit is printed as a note; the attested one is used.

## D6. Source archives come from codeload.github.com
`https://codeload.github.com/<owner>/<repo>/tar.gz/<commit>` (a `git archive`). Not rate limited like the API, one
request per commit, shared by all packages of a monorepo. Known blind spot: `export-ignore`/`export-subst` attributes
change archive bytes. That is why a MISMATCH is re-checked against `git fetch` (`--confirm`, and always in `bench/`).

## D7. P5 safety
`--rebuild` runs the repository's build script, so it is the only mode that executes third-party code. It refuses to run
without bubblewrap (no unsandboxed fallback, no flag to force one). Sandbox: read-only root, the real home directory
hidden behind a tmpfs, a throw-away work directory, scrubbed environment (no inherited secrets), `npm ci
--ignore-scripts` with network, then the build and `npm pack` with the network namespace removed. pnpm, yarn and
repositories without `package-lock.json` are reported as `unsupported`, not guessed. Run it in a VM, container or WSL
distribution you can throw away: bubblewrap is defence in depth, not a security boundary you should bet on.

## D8. Scan reads, it does not execute
`scan` parses the known config files (Claude Code `~/.claude.json` + `.mcp.json`, Claude Desktop, Cursor, VS Code) and
never launches a server. `env` values are not copied into results. `--home` and `--config` redirect it, which is how the
tests use only fixture files.

## D9. Naming policy for the bench (decided by the maintainer)
README shows totals and positive examples only. `bench/results.json` has the full named list, restricted to byte-level
facts (which path differs, which commit) plus the command that reproduces the row. No row says "unexplained"; files the tool cannot find in the source are classed `not-in-source` and anything
the tool cannot explain is `needs-review`, and each such row was re-checked a second time before it was written down.

## D10. Audit round (30 Nov 2026): five false-positive classes removed
An independent review of the first bench found that 51 of 155 flagged files were the tool's own mistakes. Fixed, each with a
regression test in `test/audit-fixes.test.mjs`: (1) when several `package.json` carry the package name, each directory is
scored against the tarball (identical files, then unexplained manifest fields) instead of taking the repository root;
(2) a file whose bytes exist elsewhere in the commit is `copied` (the second look in `confirm.ts` applies the same
rule), see round 2 for its limits; (3) output directories also come from tsconfig `outDir`/`rootDir` and from
directories a script names that the repository does not track; (4) a package published from `dist/` is recognised by
`main`/`types` having lost the prefix; (5) a version, a dependency specifier or a `{{VERSION}}` token that equals the
published version is a stamp. A dismissed second look now continues into `--rebuild` instead of ending the check.

Round 2 (second review: the first fixes over-cleared), each with a negative test in `test/audit-round2.test.mjs` and
`test/audit-fixes.test.mjs`:
- Files over 2 MiB are not held in memory. The second look no longer hashes a missing buffer as an empty file (that made
  a 2.3 MB `main.js` "equal" an empty `.gitkeep`); such a file stays flagged because git cannot be compared byte for byte.
- A copy is never accepted for an empty file or for bytes that come from a test directory (`test/`, `fixtures/`, ...).
  When the file's own path exists in the commit with other bytes, only documentation files (README, LICENSE, CHANGELOG,
  NOTICE, ...) may be copies; code swapped for the bytes of another file is `modified`, with "bytes equal <path>".
- Publishing from `dist/`: `bin`, `main`, `types`, `module` and `exports` are accepted only as the commit's value with
  that prefix removed. A regenerated `exports` map (as the Stainless-style build writes) is accepted only when every
  target is a file of the tarball that is build output with a source counterpart (patterns: no match may be flagged).
- Only build-type scripts (build, compile, prepare, prepack, bundle, generate, ...) can name an output directory; `start`
  or `test` cannot. A derived output directory explains compiler artefacts and files with a source counterpart only.
- A dependency specifier may be rewritten to the published version only for the package's own family (same name, `name-`,
  same scope, or `@name/`). A JSON file is a version stamp only in version-named fields.
