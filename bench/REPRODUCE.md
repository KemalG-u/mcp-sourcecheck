# Reproducing the numbers

Everything in the README table comes from `bench/results.json` and `bench/snapshot-2026-11-30.json`, written by one script.

```sh
git clone https://github.com/KemalG-u/mcp-sourcecheck && cd mcp-sourcecheck
npm ci && npm run build              # dist/ is committed too; this makes sure it matches
node bench/run.mjs --limit 100 --rebuild-sample 30
```

- Needs Node >= 20 and network access. The `--rebuild-sample` part needs Linux + bubblewrap (`apt install bubblewrap`) and runs
  repository build scripts: do it in a VM, container or WSL distribution you can throw away.
- The registry (https://registry.modelcontextprotocol.io/v0/servers) is read page by page with about 3 requests per second.
- Downloads come from `api.npmjs.org/downloads/point/last-week` at the time of the run. They change daily, so a re-run
  ranks a slightly different top 100. The snapshot file freezes the ranking that produced the published table.
- The version checked for each package is the one the registry entry declares. If that is not an exact version, `latest`.
- Intermediate responses are cached in `bench/cache/` (not committed). `--refresh` ignores the cache.

## One row

Each row of `results.json` has a `reproduce` command, for example

```sh
npx github:KemalG-u/mcp-sourcecheck check @modelcontextprotocol/server-filesystem@2.4.1 --json
```

Add `--confirm` to a row that says MISMATCH to repeat the comparison with a fresh tarball download and a `git fetch` of the
commit. Add `--rebuild` (Linux + bubblewrap) to rebuild from the linked commit.

## How to read a row

- `verdict`: REBUILT, SOURCE-MATCH, ATTESTED-ONLY, UNLINKED or MISMATCH (see README).
- `files.verified / total`: tarball files that are byte-identical to the commit (or explained copies). `buildOutput` files are not
  verified by SOURCE-MATCH; only a rebuild verifies them.
- `mismatch.review` is always `needs-review`: a byte-level fact, not a statement about intent. `secondVerification` says whether
  the difference reproduced through git.
- `rebuild.status`: `identical` (REBUILT), `differs`, `build-failed`, `unsupported` (pnpm/yarn/no lockfile), `sandbox-missing`, `error`.
- Rows with `error` are packages the tool could not check (not on npm any more, repository too large, ...). They are counted, not dropped.
