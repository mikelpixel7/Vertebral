# Limitations

This is the single list. If another document disagrees with this page, this page is right.

## What this candidate deliberately does not do

1. **It does not include the durable-Harness migration.** Sessions run on the ordinary session store.
   The migration is developed separately and is not part of this artifact.
2. **It does not separate the package name from upstream.** The package is still published under
   `@earendil-works/pi-coding-agent`, the same name under which the upstream harness is installed
   globally on some machines. That is why installing into the global prefix is forbidden — see
   [quickstart.md](quickstart.md). Name separation is pending work.
3. **It does not ship the upstream Pi agent's documentation.** Those pages describe a product with a
   different name, a different configuration directory and a global install command. They remain in
   the source repository as inherited history and are not distributed here.
4. **Its build is reproducible, and you can check that yourself.** The model catalogue is 44 files
   tracked in the commit — 43 provider files and a manifest — and the build reads only those: it fetches
   nothing from the network and reads no clock. The same commit therefore produces the same bytes every
   time, which makes this artifact's provenance checkable rather than asked for: build the commit twice
   and compare, or compare against the hash in `SHA256.txt` beside the artifact.
5. **It does not import sessions from the upstream Pi agent.** See [sessions.md](sessions.md).
6. **Some inherited files still name upstream's `~/.pi` directory — do not follow it.** The `examples`
   folder and `CHANGELOG.md` ship as upstream left them: they mention the old configuration directory
   and, in historical entries, the old package name. They are inherited history, nothing on the
   first-run path reads them, and the real locations are in [sessions.md](sessions.md). Removing them
   is tracked as packet `P-HELP-IDENTITY`.

## Verification status

- Exercised on Windows: install into a separate prefix, `--version`, a real prompt with a tool call,
  a transcript on disk, resume by path after moving the configuration root, and removal by deleting
  the prefix.
- The global npm prefix was measured before, during and after an install-and-remove cycle over the
  whole package tree, and was unchanged.
- The test suite of this build has known failures inherited from the in-progress migration work. They
  are tracked, and none of them is newly introduced by this candidate.

## Not claimed

A model id present in a build is a claim about the catalogue that build was made from, not a promise
about a provider. Ids come and go with the catalogue; if one you rely on is missing, it is added in
source, visibly, not restored by hand in a shipped artifact.

Nothing here is a support contract, a compatibility promise across upstream releases, or a statement
that every provider and every model in the embedded catalogue works with every account. Provider
availability and account balance are yours to verify.
