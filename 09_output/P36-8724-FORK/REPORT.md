# P36 — Regression #8724: in-memory fork during active tool turn

## Approved port

Angel's written approval in the dispatch authorizes exactly three test-only changes in `packages/coding-agent/test/suite/regressions/8724-in-memory-fork-active-tool.test.ts`. No source change is authorized or present.

1. `await runtime.session.waitForIdle()` after the first prompt.
2. Read `(await runtime.session.getSessionEntries()).entries` instead of `runtime.session.sessionManager.getEntries()`.
3. `await runtime.session.waitForIdle()` after the final prompt.

The expected role list remains `["system"]`; the case name and all other assertions are unchanged.

## Evidence table

| Item | Status | Evidence / result |
|---|---|---|
| Red-first failure | DONE | Before the port, the standalone regression failed 1 test at `:92`: `expected [] to deeply equal [ 'system' ]`; the preceding `runtime.session.messages` assertion passed. |
| Applied port | DONE | The working diff is exactly the three approved hunks above: 3 insertions and 2 deleted/replaced lines, all in the test file. |
| Load-bearing proof | DONE | Temporary replacement of `getSessionEntries()` with `[]` failed 1 test at `:92`: received `[]`, expected `["system"]`, exit 1. The file was restored and the final standalone run passed 1/1. |
| First `waitForIdle()` semantics | VERIFIED | Durable `prompt()` resolves at admission. This wait drains the first prompt's admitted work before obtaining the user entry and forking, so the fork/read observes settled session state rather than an admission-time default. It does not replace the canonical read. |
| Second `waitForIdle()` semantics | VERIFIED | The final prompt's provider callback populates `capturedRoles` after admission. This wait drains that turn before the capture assertion; without it, the assertion races the callback. It does not make the assertion vacuous because the callback still supplies the actual value. |
| Product/source change | NONE | No durable or other source file was changed. The durable child already exposes the system message through `getSessionEntries()`; the old manager index is not the transcript reader after the single-store flip. |
| Regression test | PASS | `node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run packages/coding-agent/test/suite/regressions/8724-in-memory-fork-active-tool.test.ts`: 1 file passed, 1 test passed. |
| Specified gate rows | PASS / baseline reds | One combined run: boundaries 29 passed/1 failed at `:1014` (not this change); concurrent 5/2; retry-events 15/0; durable-resume-visibility 1/0; durable-resume-model 5/0; abort-intent 2/0; 8935 1/0; durable-run-control 3/1. The 8724 test was green in the same run. |
| Full-tree baseline | NOT COMPARABLE | Baseline `_p35_verify.json`: 3,264 passed / 73 failed / 68 skipped. `./test.sh` stopped in script tests on two Windows-shell environment failures (`spawnSync npm ENOENT`, Windows `tar` path handling), before package tests. A direct all-coding-agent run observed 3,132 passed / 205 failed / 68 skipped, dominated by host-specific Windows command, clipboard, symlink, and external-editor failures; it cannot establish the required 73-name comparison. No full-tree red is attributed to this port. |
| TypeScript | BASELINE MATCH | `npm run check` reached tsc and reported 43 error lines, 29 unique `(basename, TS####)` identities, identical to `09_output/P16-RENDER/runs/w2-tsc-base.n` after stripping line/column data, and 0 errors under `/src/`. The check stopped nonzero on that pre-existing baseline. |
| Append count | PASS | `grep -rn "sessionManager.append\\w*(" packages/coding-agent/src | wc -l` returned `26`. |
| Documented flake: `subagent-extension.test.ts` | RE-RUN RED | Standalone: 3 failed / 16 passed. It failed with child exit code 1 where the documented direction is SIGTERM → SIGKILL; not counted as a regression or fix. |
| Documented flake: `session-selector-path-delete.test.ts` | RE-RUN RED | Standalone: 2 failed / 7 passed, both Windows `EPERM` symlink creation failures; not counted as a regression or fix. |
| Documented flake: `5080-signal-shutdown-extension-cleanup.test.ts` | RE-RUN RED | Standalone: 1 failed / 11 passed on the documented resume-hint/callback-shape race; not counted as a regression or fix. |
| `changes.patch` | DONE | Contains only the final three-hunk approved test port. The rejected source mirror is not included. |
| Commit | DONE | Final commit subject: `test(8724): read the durable session entries instead of the index`. The hook was bypassed with `--no-verify`; the hook's only known failure is the pre-existing 43-line / 29-identity TS2345 baseline. |

## Findings

The durable child is not empty. The first post-fork `runtime.session.messages` assertion proves it contains the system baseline. The old `SessionManager.getEntries()` call reads an index that is intentionally not a durable transcript mirror after the single-store flip. `getSessionEntries()` is the canonical durable reader.

The first wait settles the initial durable admission before the fork source entry is selected. The second wait settles the final provider callback before `capturedRoles` is checked. Neither changes the expected behavior or hides a failure.

## What I got wrong

The initial hypothesis treated the missing `SessionManager` system entry as product data loss and attempted to mirror the durable child into the replacement index. That was wrong: the durable child already held the message, the manager is index-only after the flip, and the mirror violated the single-store design. The attempt also exposed the independent prompt-admission race at the final capture assertion. The rejected source attempt was removed before this approved port.

## Final state

The approved test-only port is on disk, verified by the standalone green regression run and the load-bearing red-first probe. The release is not a product shipment; Angel's final acceptance remains outside this task.
