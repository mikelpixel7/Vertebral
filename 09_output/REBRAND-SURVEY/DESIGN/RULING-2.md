# Ruling 2 — the config directory, and the rebrand release

Owner: Lain. Written to disk verbatim at her direction, 2026-12-04. Both decisions are hers; Angel handed them
to her. This file supersedes the relevant parts of `RULING.md` and is the authority for step 2c.

## Decision one — the config directory does NOT migrate

It does not migrate **in this line, and not in a later line: the rename is dropped rather than deferred.**

The segment stays `.pi` — from `CONFIG_DIR_NAME`, through `piConfig.configDir`, through every fallback. Nothing
in the product ever looks for, copies to, or prefers another directory name.

The reason, in these words: **a directory name is invisible in normal use, so renaming it buys the user nothing
and risks the one failure we cannot recover from — a populated install that looks empty. A migration path that
copies, merges, half-succeeds or races two processes is a permanent liability carried for zero visible benefit.**

If a future operator wants it, they **write the planted-session proof first and ship it as its own breaking
line** — not as a favour to a rebrand.

Consequences that follow, and are now permanent for this line:

- `packages/coding-agent/package.json` keeps `piConfig: { "configDir": ".pi" }`.
- `config.ts` keeps `CONFIG_DIR_NAME` defaulting to `.pi`.
- `~/.pi/agent`, `<agentDir>/sessions`, `<agentDir>/durable` are unchanged by anything in step 2c.
- No `PI_*` variable changes.
- Steps 2b.1 and 2b.2 of `STEP2-PROPOSAL.md` are **cancelled**, not blocked. `RULING.md` deferred them pending
  four specifications; this ruling removes them from the line entirely.

## Decision two — the release

The rebrand ships **as its own line**, once step 2c is gated:

| requirement | value |
|---|---|
| version | **1.8.0** — the package identity changes, so the version moves |
| tag | **`v1.8.0`**, annotated, at the exact commit the artifact is built from |
| artifact | packed from that tree |
| install prefix | one that has **never had any pi package** |
| binaries | `vert` and `pi`, both `1.8.0`, from that single install |
| resume proof | **run again** — the package name moved, and nested resolution is exactly what broke last time |
| release note | **quotes** the two declared behavioural changes rather than burying them |
| npm publish | **NOT part of it.** Publishing needs Angel's credentials and he says when. |

The two declared behavioural changes to quote are in `../CLOSE/DECLARED-CHANGES.md`: the model-facing system
prompt sentence and the user-visible busy-session refusal.

## The stop condition

**If 2c cannot be gated cleanly, the release does not happen and the line stops at the branch.** A held branch is
preferable to shipping a rename that breaks someone's install.

## Authority for step 2c's ambiguity, decided here

`agy` stopped before editing and asked eight questions. They are answered as follows, and these answers are
binding on the authoring job:

1. `startup-ui.ts:38` `OFFICIAL_PACKAGE_NAME` — **unchanged**. It identifies upstream's official distribution so
   that a fork does not trigger upstream's first-run analytics prompt. Our build is not that distribution, and it
   must not claim to be.
2. `config.ts:603` `PACKAGE_NAME` fallback — **`@vertebral/cli`**. It is only read when `package.json` is absent.
3. `loader.ts:107`, `virtual-modules.ts:10-33`, `resource-loader.ts:64` — **add `@vertebral/cli` and keep
   `@earendil-works/pi-coding-agent` as a legacy alias**, exactly as `@mariozechner/pi-coding-agent` is kept. This
   is what lets an already-installed extension keep importing the old specifier.
4. `theme.ts:648` — the same pattern: a new `Symbol.for("@vertebral/cli:theme")` with the previous keys kept.
5. `generate-coding-agent-install-lock.mjs` — `installPackageName` becomes `@earendil-works/cli-install`;
   `internalPackagePrefix` stays `@earendil-works/pi-` because the siblings do not move.
6. Every tsconfig `paths` entry, example, eval, script and non-fixture test import that names the package is
   updated so `tsc --noEmit` stays at its baseline.
7. Test fixtures that assert the legacy alias resolves **keep asserting the legacy alias** — they are the proof
   that compatibility survives.
8. `CHANGELOG.md` is not edited. It records what shipped under the old name.

## Branch state at this ruling

| item | value |
|---|---|
| branch | `rebrand` (only branch carrying any of this) |
| HEAD | `2ebc28d24` — the declarations commit |
| base | `779bc1677` = `main` = `origin/main` |
| shipped tag | `v1.7.0-flip` still peels to `61a59fc09` |
| 2c state | **in progress, not gated** — the authoring job stopped and asked questions; answered above and re-dispatched |
| migration | none, permanently, by decision one |
