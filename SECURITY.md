# Security policy

## Report a vulnerability

Please report it privately with GitHub's private vulnerability reporting:

1. Open the repository's **Security** tab.
2. Choose **Report a vulnerability** (direct link: <https://github.com/KemalG-u/mcp-sourcecheck/security/advisories/new>).
3. Describe what you found and how to reproduce it.

Please do not open a public issue or pull request for a vulnerability before it is fixed.

**Response goal: we answer within 7 days.** This is a small project with one maintainer, so it is a goal, not a contract.
After the first answer we will tell you whether we can reproduce it and what happens next. If you want credit in the fix,
say so in the report.

## What counts

This tool is meant to be run on code you do not trust, so these are in scope:

- Any way to make the default mode (`check`, `scan`, `lock`, `verify`) execute package, repository or config code. It is
  designed never to.
- Any way to escape the `--rebuild` sandbox, or to make `--rebuild` run without bubblewrap.
- Path traversal, symlink or resource-exhaustion problems in the tar, archive or lock-file readers.
- Secret leaks: `scan` is designed never to copy `env` values into its output.
- A verdict bypass: a package whose files differ from the linked commit, in a way an attacker can control, but that the
  tool reports as `SOURCE-MATCH` or `REBUILT`. Please include the smallest tarball and commit that show it.

Not a vulnerability in this tool:

- A finding about someone else's package. A `MISMATCH` is a byte-level fact that needs a human look, often a benign build
  step. If you think a published package really is malicious, report it to the npm security team and the package's
  maintainers; [docs/disclosure-template.md](docs/disclosure-template.md) is a polite starting point for a note to a
  maintainer.
- The limits listed in the README under "What it does not do" (signatures are not verified, build output needs `--rebuild`).

## Supported versions

Only the latest release and the `main` branch get fixes.
