# Contributing

Thanks for helping. Bug reports, a wrong verdict, a false positive and a missing-case test are all welcome as issues.
For anything that looks like a security problem in the tool itself, use [SECURITY.md](SECURITY.md) instead of an issue.

## Setup

Node 20 or newer, no runtime dependencies.

```sh
git clone https://github.com/KemalG-u/mcp-sourcecheck
cd mcp-sourcecheck
npm ci
npm run build      # tsc: src/ -> dist/
node dist/cli.js --help
```

`dist/` is committed on purpose (`npx github:...` and the GitHub Action run it as it is; see [DECISIONS.md](DECISIONS.md)
D2). After a change in `src/`, run `npm run build` and commit the new `dist/` with it. CI fails when `dist/` is stale;
`npm run check:dist` does the same check locally.

## Tests

```sh
npm test           # build + node --test "test/*.test.mjs"
```

The suite is offline: it uses recorded registry responses (`test/fixtures/real-filesystem`) and small tarballs built in
memory by `test/helpers.mjs`. A test must never reach the network or run package code.

## Adding a detection rule (with a test)

A "rule" is a reason the tool accepts or flags a file. See `classifyTarball` and its helpers in `src/classify.ts`, and the
verdicts in [DECISIONS.md](DECISIONS.md) D3 and D10.

1. Write the failing test first. In `test/classify.test.mjs` or `test/audit-round2.test.mjs`, build a small repository
   index and tarball and call `classifyTarball` (see the `idx` and `file` helpers there). For an end-to-end case use
   `scenario()` from `test/helpers.mjs` with `check()` or `main()`.
2. Add the rule in `src/classify.ts`, as narrowly as you can.
3. **Add a negative test for every rule that clears a file.** The first review of this tool found rules that accepted too
   much. For each case a rule explains away, include a near-identical case that must still be flagged (for example code
   swapped for another file's bytes, or an unrelated `bin`). A rule with only a positive test will not be merged.
4. Run `npm test`. Do not edit the bench numbers in the README by hand: they come from `bench/run.mjs`
   ([bench/REPRODUCE.md](bench/REPRODUCE.md)), and a change that moves them needs a rerun and an explanation.
5. The tool reports byte-level facts and never says "malicious". Keep new messages in that tone.

## Releases

Publishing to npm will go through a future release workflow that uses `id-token: write` (npm provenance, see
`publishConfig` in `package.json`). There is no such workflow yet and nothing is published by hand.

## Pull requests

- One topic per pull request, with its tests. Say in a few sentences what changed and why.
- No new runtime dependencies (DECISIONS D1).

### AI disclosure

If an AI tool wrote or substantially shaped your pull request (code, tests or description), say so in the description, for
example: `AI assistance: this change was prepared with <tool>.` You remain responsible for the change: read it, run it and
be able to explain it. This project follows the same rule: "AI assistance: this project was prepared with Claude Code
agents."
