# Upstream pin

Vertebral is built on a fork of `github.com/earendil-works/pi`. This file records exactly what we forked and how to prove the tree is still honest.

## Pinned commit

| | |
| --- | --- |
| Commit | `2126569de40d5595dd3f41f7af126001f04c1de0` |
| Short | `2126569de` |
| Date | 2026-11-27 23:44:23 +0100 |
| Subject | chore(p2): update Elanor to elanor |
| Branch | `main` |
| Nearest tag | none at HEAD; `v1.7.0` exists on this history |
| History depth | full (9,017 commits) |

## Remotes

- `upstream` → `https://github.com/earendil-works/pi.git` — **fetch only. Push is deliberately set to an invalid URL.** Nothing can be sent to their repository by accident.
- **`origin`** = `https://github.com/mikelpixel7/Vertebral` (private), with **push enabled**. `main` tracks `origin/main`. Angel holds the credentials; pushes go through Git Credential Manager, and no agent holds a token. A bot account and branch protection are deferred until friction appears.
- **`upstream`** = `https://github.com/earendil-works/pi.git`, **fetch only** — its push URL is deliberately set to `DISABLED-never-push-upstream`.

## The one command that proves the rule

> Every file in Vertebral is either their code unmodified, or the thin wire between durable and their UI.

```bash
git diff upstream/main --stat
```

That prints the **complete** list of everything we have changed or added. If a file appears there, it must be justifiable as the wire. If it is not on that list, it is their code, untouched.

To check a specific package is still pristine:

```bash
git diff upstream/main -- packages/durable packages/codemode packages/ai packages/tui
```

Empty output means we have not touched the engine.

## Seeing their updates

```bash
git fetch upstream
git log --oneline HEAD..upstream/main          # what they added since our pin
git diff --stat HEAD..upstream/main -- packages/durable packages/codemode packages/ai packages/tui
git diff --stat HEAD..upstream/main -- packages/coding-agent
```

The second command shows breaking changes to the engine we consume. The third shows changes to the interface we ported — that is the part that costs us re-porting work, and it is why the wire stays thin.

## Update policy

There is no automatic update. Their releases do not reach Vertebral by installing anything. Updating is a deliberate, reviewed merge performed when Angel asks for it. When we do merge, we move the pin in this file and commit it together with the merge.

## Dependency model

We do **not** depend on their published npm packages. All `@earendil-works/*` code is consumed from this vendored tree. A breaking release upstream cannot break an installed Vertebral; it can only show up as a diff for us to evaluate.

## RC lineage edits — candidate `lite-rc1` (`9fd808a7b`)

One row per edit that is not upstream code. "Candidate upstream" means: it fixes a fork-hostile assumption in their tree and would plausibly be accepted as a PR. `No` means it is our product identity and stays ours.

| File:line | Edit | Why | Candidate upstream |
|---|---|---|---|
| `packages/ai/test/baseten-models.test.ts:18` | Removed the assertion naming `zai-org/GLM-5.2-Fast`; kept `zai-org/GLM-5.2` asserted text-only | The model is retired at models.dev. After a fresh `npm run hydrate:model-data`, the generated union no longer contains it and `tsc` fails with `TS2345` at `(18,30)`, which made `npm run check` red on `d9b5dda31`. Their commit `e5fe9777b` removed the siblings and left this one. | **Yes** — a stale assertion against a generated catalogue is their bug |
| `packages/coding-agent/package.json:7,11` | `piConfig.name` = `vertebral`, `piConfig.configDir` = `.vertebral-cli`, `bin.vertebral` = `dist/bundle/cli.js` (replaces `bin.pi`) | Product name is `vertebral` (Angel's U7 decision). The npm package name is deliberately unchanged, so install/uninstall still name `@earendil-works/pi-coding-agent`. | **No** — our identity; the `piConfig` mechanism itself is theirs and unchanged |
| `packages/coding-agent/src/config.ts:604-606,619` | Defaults become `vertebral` / `.vertebral-cli`; `readAppEnv()` added and used so legacy `PI_CODING_AGENT_DIR` and `PI_CODING_AGENT_SESSION_DIR` still work | Every name the fork shows must derive from one declaration instead of a literal. `ENV_AGENT_DIR`/`ENV_SESSION_DIR` now derive from `APP_NAME`. | **No** — naming; the derivation pattern is theirs |
| `packages/coding-agent/src/cli/startup-ui.ts:49,60` | `OFFICIAL_CONFIG_DIR_NAME = ".pi"` replaced by a `FIRST_PARTY_IDENTITIES` table with `.some()` | A hardcoded upstream identity made our build a non-first-party distribution, which silently disabled first-time setup; a fork could not fix it without editing the literal. | **Yes** — a distribution identity table is the general fix |
| `packages/coding-agent/src/cli/auth-command.ts:48` | Usage text and credentials path derive from `APP_NAME` / `CONFIG_DIR_NAME` | Same class: a user-visible path that named another product. | **Yes**, small |
| `packages/coding-agent/src/main.ts:1102` | Print mode reports `Session: <path>` on stderr | With no TUI, a non-interactive user had no way to learn where their only transcript was written. stderr keeps stdout parseable. | **Yes** — safe and useful upstream |
| `packages/coding-agent/src/main.ts` (`readAppEnv` for the session-dir env) | Session dir env read through `readAppEnv` | Keeps the legacy `PI_*` fallback while the primary name follows `APP_NAME`. | **No** |
| `packages/coding-agent/src/modes/interactive/components/earendil-announcement.ts` | First-run banner prints `APP_NAME` | Same class as `auth-command.ts`. | **No** |
| `package.json` (root) | Two scripts: `vertebral`, `build:vertebral` (P10/P11) | Convenience entry points for the product name; no behavioural change. | **No** |
| `packages/coding-agent/test/config-identity.test.ts` (new) | Asserts `getAgentDir()` ends `.vertebral-cli/agent`; neither `.pi` nor `.vertebral` is `CONFIG_DIR_NAME`; bin/`piConfig`/version agree; legacy env fallback; class-level scan that fails on a user-visible `.pi` literal | Turns the literal into a class: the scan fails on any reintroduced `.pi` string in help, errors, onboarding, banner and bug-report paths. | **No** |
| `packages/coding-agent/test/session-relocation.test.ts` (new) | Persistence proven by relocation: write, move the agent dir, change cwd, read the conversation back. Verified RED by muting `SessionManager._persist` | Recall can be served from memory; only relocation proves the conversation came from disk. | **Yes** — it guards a real invariant |
| `packages/coding-agent/install-lock/package-lock.json` | Regenerated | Mechanical consequence of the manifest change; `check-install-lock` passes. | **No** |

**Version:** unchanged at **1.7.0**; no bump in this candidate.


- `packages/durable` and `packages/codemode` are imported, never modified, never reimplemented.
- No new session manager, tool registry, agent loop, mode engine, conversation store, or model client may be written. Those exist.
- A file that is neither theirs nor the wire has no right to exist here.

## RC2 edit — shipped README (candidate `lite-rc2`)

| File:line | Edit | Why | Candidate upstream |
|---|---|---|---|
| `packages/coding-agent/README.md` (whole file) | Replaced upstream's Pi README with a Vertebral README: what this is; install into a disposable prefix with `--prefix`; `.vertebral-cli` data locations; first prompt and print mode; removal by deleting the prefix; a one-line statement that the package shares its name with the harness runtime and must not be installed into the global prefix on a machine that runs Lain or Rook. Upstream content is kept only as clearly marked inherited history; upstream's `npm install -g` line is gone. | The packed package ships `package/README.md` from this file, so **only this file reaches a stranger's hands** — everything we wrote in the repo does not. `lite-rc1`'s artifact told the reader to `npm install -g --ignore-scripts @earendil-works/pi-coding-agent` (line 40), which on this machine replaces the runtime that launches Lain and Rook and renames the bins. Raised by Lain from the artifact itself. | **No** — our product identity, and our install hazard |

### RC3 edits — shipped documentation surface (candidate `lite-rc3`)

| File | Change | Why | Candidate upstream |
|---|---|---|---|
| `packages/coding-agent/package.json` | `files`: replaced the `"docs"` directory entry and the stale `"containerization.md"` entry with the five pages we ship (`docs/quickstart.md`, `docs/sessions.md`, `docs/limitations.md`, `docs/providers.md`, `docs/models.md`) | Publishing the whole `docs/` directory shipped 42 upstream pages that name a different product, a different config directory and a global install command. Naming our five files publishes ours and nothing else; upstream pages stay in the repository untouched | **No** — packaging identity decision |
| `packages/coding-agent/docs/{quickstart,sessions,limitations,providers,models}.md` | New pages written for Vertebral | The published documentation must describe the artifact being installed. `providers.md` and `models.md` are not optional: `src/core/auth-guidance.ts:9-10` prints those two paths to a user who has no models | **No** — our product documentation |
| `packages/coding-agent/src/core/system-prompt.ts` | Docs section of the system prompt now names the five pages we ship and drops the upstream page index (13 files that no longer ship) | The prompt advertised 13 documents that would not exist in the package, and called them "Pi documentation" to every model | **No** — the claim would be false about our own artifact |
| `packages/coding-agent/test/system-prompt.test.ts` | Two assertions updated to the new text | The test asserts the exact prompt line; the behaviour it guards (docs resolve under absolute base paths) is unchanged | **No** — assertion follows the intended change |
