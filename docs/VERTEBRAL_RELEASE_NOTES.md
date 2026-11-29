# Vertebral — Release Notes and Known Limitations (Dual-Tree Prep)

This file records the tree-agnostic release notes, known platform defects, and verification boundaries that apply to both the fallback candidate (`d9b5dda31`) and the durable-flip branch (`feat/agent-session-durable-flip`).

## Scope (v1 lite)

- Durable-hosted coding-agent session with codemode enabled by default and coding-agent tools (`read`, `bash`, `edit`, `write`, `find`, `grep`, `ls`, and `powershell` on Windows).
- Configuration, transcripts/history, built CLI bundle (`packages/coding-agent/dist/bundle/cli.js`), clean-clone build instructions (`docs/VERTEBRAL_BUILD_AND_RUN.md`), and upstream MIT license preserved intact (`LICENSE`).
- Version: `1.7.0` (unchanged; lockstep with vendored `@earendil-works/*` packages).

## Known limitations

### 1. Windows: aborting `bash` does not kill grandchild processes (`ALT-VERT-011`)

On Windows (`win32`), aborting a running `bash` tool call does **not** terminate grandchild processes spawned inside the bash subshell (for example, `sleep.exe` remained alive 2,013.6 ms after abort during P2 verification).

- This reproduces with plain `bash.exe` + `taskkill /F /T` without `pi-durable` or `Harness`; the defect sits below the durable bridge in `packages/coding-agent/src/core/tools/bash.ts` and `packages/coding-agent/src/utils/shell.ts`.
- Upstream already skips `signal-terminated commands` on `win32` (`packages/coding-agent/test/exec.test.ts`).
- The P2 abort test assertion (e) in `packages/coding-agent/test/durable-tools.test.ts` is marked `skipIf(win32)` with reason `ALT-VERT-011`.

### 2. Clean-clone `npm run check` fails on live upstream model-catalogue drift

On a clean clone whose model data is freshly hydrated, `npm run check` exits `1` during root `tsc --noEmit` on:

```text
packages/ai/test/baseten-models.test.ts(18,30): error TS2345: Argument of type '"zai-org/GLM-5.2-Fast"' is not assignable to parameter of type ...
```

- Cause: `packages/ai/src/providers/data/baseten.json` is generated from live upstream data during hydration/build, and upstream removed `zai-org/GLM-5.2-Fast` from the Baseten catalogue while the upstream test still asserts it as a compile-time literal.
- Scope: affects `npm run check` (`tsc --noEmit` over `packages/ai/test/**`). Does **not** affect `npm run build`, `npm run build:offline`, or `npm run check:package-install`.
- `packages/ai` is consume-only and intentionally left unmodified.

### 3. First build requires network egress; `build:offline` fails closed before hydration

- `packages/ai/src/providers/data/` is gitignored and not committed as a snapshot.
- A first build on a clean clone contacts five third-party hosts (`models.dev` ×2, `integrate.api.nvidia.com`, `openrouter.ai`, `ai-gateway.vercel.sh`, `radius.pi.dev`).
- Running `npm run build:offline` before hydration fails closed by design; see `docs/VERTEBRAL_BUILD_AND_RUN.md`.

### 4. Windows test runner (`./test.sh`)

- Root `./test.sh` strips `PI_OFFLINE` via `env -i` and stops after `test:scripts` on Windows. Run `cd packages/coding-agent && PI_OFFLINE=1 npx vitest --run` instead.

### 5. Non-fatal npm install warnings

- `EBADENGINE` on `apps/p3` (`node >= 26.3.1` vs the documented `>= 22.19.0` floor).
- `Unknown project config "min-release-age-exclude"` from `.npmrc` under npm 11.x.

## History and persistence, plainly

- A session's conversation is stored in **one** transcript: `<agent dir>/sessions/<encoded-cwd>/<timestamp>_<session-id>.jsonl`. Written once as a user message, it is the only record of the conversation.
- Print mode (`-p`) prints `Session: <path>` on **stderr** so the transcript is never invisible; stdout stays parseable for scripts.
- `<agent dir>/durable/` holds the session's durable structure (conversation record, tool/codemode documents) and **not** message history. Nothing in this release reads conversation history from it, so do not expect it to replay a conversation.
- Persistence is proven by relocation, not recall: move the agent directory, change the working directory, and open the transcript from the new location. `test/session-relocation.test.ts` does exactly that, and fails if `SessionManager._persist` stops writing.

## Release status

- Not released, not published, and not accepted. Final acceptance requires Angel's verification against the chosen release tree (Gate A / Gate B).
- P10 package-level bin/config rebranding (`packages/coding-agent/package.json` `bin.vertebral` + `piConfig` + `install-lock` regeneration + `U7-FLIP` / `U7-P10` tests) is tracked outside these docs and must land with its paired test and lockfile updates.

## Naming, plainly

- The installed command is **`vertebral`**; the npm package is still **`@earendil-works/pi-coding-agent`**. This release does not rename the package, so `npm uninstall -g` names the package while you run the binary.
- Uninstalling removes the binaries and dependencies but can leave an empty `node_modules/@earendil-works` scope directory behind. It is empty and harmless; delete it if you like a tidy prefix.
- Vertebral is its own agent with its own auth and its own directory (`~/.vertebral-cli/agent`). Sessions written by `pi`, or by any earlier build, are **not importable**.
- There is no `pi` binary in this release, so a script that invokes `pi` must be updated to `vertebral`. The pre-rename `PI_*` environment variables are still honoured as fallbacks.
