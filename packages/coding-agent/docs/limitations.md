# Limitations

This is the single list. If another document disagrees with this page, this page is right.

## What this build deliberately does not do

1. **It does not separate the package name from upstream.** The package is still published under
   `@earendil-works/pi-coding-agent`, the same name under which the upstream harness is installed
   globally on some machines. That is why installing into the global prefix is forbidden — see
   [quickstart.md](quickstart.md). Name separation is pending work.

2. **Its build is reproducible, and you can check that yourself.** The model catalogue is 44 files
   tracked in the commit — 43 provider files and a manifest — and the build reads only those: it fetches
   nothing from the network and reads no clock. The same commit therefore produces the same bytes every
   time. Build it twice and compare.

## Verification status

- Exercised on Windows: a real prompt with a tool call, a transcript on disk, resume by path after
  moving the configuration root, and a session whose `.jsonl` index names a durable record.
- The full test suite has **53 known failures on this host**. They are not introduced by this build:
  every one of them also fails on the commit this work branched from, which was measured with the same
  rig. They are Windows-specific behaviour (editor, package manager, path and permission semantics) and
  known bidirectional flakes.
- The repository's own `./test.sh` is not usable as evidence on Windows: it strips `PI_OFFLINE` and
  stops in `test:scripts`. Run `cd packages/coding-agent && npx vitest run` instead.

## Not claimed

A model id present in a build is a claim about the catalogue that build was made from, not a promise
about a provider. Ids come and go with the catalogue; if one you rely on is missing, it is added in
source, visibly, not restored by hand in a shipped artifact.

Nothing here is a support contract, a compatibility promise across upstream releases, or a statement
that every provider and every model in the embedded catalogue works with every account. Provider
availability and account balance are yours to verify.
