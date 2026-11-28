# Verification gates — what each one actually executes

Every gate below was believed to be wider than it is. This file exists because four separate instruments in one
project-week reported "fine" while covering a fraction of what their names implied.

**The class is ASSUMED COVERAGE:** a gate whose *name* promises a scope that its *command* does not execute. The failure
is never a broken gate — every gate here works exactly as written. The failure is that nobody read the command.

Rule adopted from this: a gate result is only quotable together with the scope of the command that produced it, and a
subset floor is never accepted alone (it is paired with a full-suite name diff against the previous commit).

| Gate | What it ACTUALLY executes | Scope | What it provably CANNOT see |
|---|---|---|---|
| `.husky/pre-commit` | `scripts/check-lockfile-commit.mjs`, then `npm run check` (below); conditionally `npm --prefix apps/p2 run check` (only if `apps/p2` exists and a `packages/*`/`package.json`/tsconfig file is staged) and `npm run check:browser-smoke` (only if a `packages/ai/*` or `packages/web-ui/*` or lockfile file is staged) | staged-file-triggered, still whole-project checks | **Any test outcome. It runs zero vitest.** A tree with 415 failing tests commits cleanly. This is not a defect in the hook; it is the hook's job description, and it was read as "the tree is fine". |
| `npm run check` | `biome-check --write`, `check:pinned-deps`, `check:runtime-deps`, `check:ts-imports`, `check:entry-graphs`, `check:install-lock:coding-agent`, root `tsc --noEmit`, examples `tsc --noEmit`, `check:browser-smoke` | static: formatting, dependency pins, import graph, entry graph, types, browser smoke | Runtime behaviour, test outcomes, and **reachability**: a function that nothing calls type-checks perfectly. `add-only holds` was reported from symbol presence on a tree where the paths were dead. |
| root `tsc --noEmit` | TypeScript over `scripts/*`, `packages/*/src/**/*`, **`packages/*/test/**/*`**, `packages/ai/catalog/**/*`, examples | source **and** tests type-check | Whether a test asserts anything, whether its assertion is meaningful, or whether behaviour changed inside a passing test. Proof of the blind spot: at the flip tree `tsc` exited 0 while 415 tests were failing. |
| examples `tsc --noEmit` | `packages/coding-agent/examples/**/*` (excludes `examples/extensions/**`) | examples only | Everything else. Its own value is narrow: it caught `writer.ts(355,17) TS2339 onmessage` that root `tsc` missed because `lib` differed. |
| **G3 name diff** | Two vitest JSON runs compared **by test name**: `relative file > ancestors… > title`, flat separator normalisation, one known `test.each` collision | every test the run collects | Anything inside a passing test: weakened assertions, a test that stops exercising the product but still passes, a `skip`, an empty body. Also blind to behaviour of code no test names. **Its only question is "did a name change state", and that is exactly what it should be trusted for.** |
| floor file (`09_output/G0/agent-session-floor-post-2a.txt`) | A list of expected-green names, hand-maintained | `test/agent-session*` only — 62 names out of 388 test files | Everything outside its glob. It answered "did my chosen names survive" while the tree broke in 76 files. **Deprecated as a standalone gate.** Never accepted alone again. |

## The four instances

1. **Probe compared the mirror to itself** — shared state between probe and subject, so the comparison could not fail
   for the right reason.
2. **Floor file covered a sixth of the suite** — 62 names in `test/agent-session*`; 363 new failures lived outside it.
3. **Pre-commit hooks green on a tree with 66 red tests** — the hook runs no tests at all.
4. **"Add-only holds" reported from symbol presence** — `_runAutoCompaction`, `retryAttempt`, `maxRetries` existed with
   no callers. A definition is not a path. Retracted in the register.
5. **"REAL-DEFECT: 0" reported from a bucket count over test bodies** — 350 new reds were classified into buckets from
   their extracted bodies, no bucket was labelled a real defect, and the verdict "nothing here is a wrong result" was
   issued. Reading the implementation then showed the flip had broken live behaviour that was green at G3:
   `before_agent_start` was never emitted, so MCP direct servers stopped connecting on the first prompt;
   `setThinkingLevel`/`cycleModel` and `--tools`/`tool_search` activation never reached the provider request; idle
   `steer`/`followUp` returned RPC errors; extensions received no lifecycle events. The "0" was true only of the narrower
   question "does any red test body prove a wrong result".
   **A bucket count over test bodies cannot certify product health. Reading the implementation is part of the gate, not a
   bonus** — and a defect found by reading while the suite stayed silent (the `switchSession` teardown-before-create path,
   zero coverage) is the strongest evidence of that.

## Standing countermeasures

- **Mutation first.** No instrument counts until it has been shown to FAIL on the defect it exists to catch.
- **Never bypass the product path.** An instrument that opens raw storage where it claims to test the host is a forged
  instrument, even when it passes.
- **Measure the scope, don't read the name.** Quote the command with the result.
- **A green that cannot fail is not evidence.** Vacuous passes are registered by name as *not fixed*.
- **Author never accepts their own instrument.** A tool shipped by the party under audit confirms nothing.
- **A floor is a pair**: file + full-suite name diff at the same commit, reported together.
