# What the p2 suite actually covers

Measured, not remembered. This file exists because "251 test files pass" was repeated — by me — while 63 of those files
ran no tests at all and were recorded as OK.

## Measured 2026-12-12, node 24, no Chromium on the host, browser tests off

| | files |
|---|---|
| run at least one test | **188** |
| run no tests at all | **63** |
| — because they need a browser (`test/p2/browser.ts`) | 59 |
| — because a terminal daemon is `unavailable` | 3 |
| — because they skip below node 26 | 1 |

The 63 are **not** passing. They prove nothing either way, and `scripts/test-suite.mjs` names each one under
"Ran no tests at all" so a green run cannot quietly absorb them.

## The three classes

**Browser (59 files).** `browserTests` (`test/p2/browser.ts:17`) is true only where Chromium exists at `CHROMIUM_BIN`,
`$PREFIX/lib/chromium/chrome` or `/usr/bin/chromium`. Where it does not exist the suite's browser sections are skipped.
74 files import `browser.ts`; 15 of those also carry non-browser tests, which do run. These files are **unmeasured** in
this lane and need their own job with Chromium installed and longer timeouts. Evidence they are not merely idle:
`chat-mode-ui.test.ts` fails in ~7s on Linux where Chromium exists (measured by Lain on run 48971535120, 32 files in).

**Terminal daemon (3 files).** `terminal-agent-host`, `terminal-tool`, `terminals-host` skip when the terminal daemon is
`unavailable` on the host. Whether that daemon can exist on a GitHub `ubuntu-latest` runner is **unverified**.

**Node version (1 file).** `tui-radius.test.ts` skips when
`Number(process.versions.node.split(".")[0]) < 26`. This host runs 24 and CI pins 22, so the file has been
green-by-skip everywhere it has ever run. Pin a job to node 26 or record the file as waiting on it.

## Reproducing this count

```bash
cd apps/p2
node scripts/test-suite.mjs --jobs=4 --tsv=/tmp/run.tsv
# every file with n=p=0 f=0 in the TSV ran no tests
```

The runner passes `P2_BROWSER_TESTS=0` to every child so that the lane means the same thing on every OS, rather than
depending on which host happens to have Chromium.
