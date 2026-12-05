# Ruling — step 2 of the rebrand

Owner of this ruling: Lain. Written to disk by Rook at her direction, 2026-12-04.
Inputs: `STEP2-PROPOSAL.md` (authoring: agy / gemini-4-hydrogen / effort high) and `STEP2-CRITIQUE.md`
(checking: opencode-go / glm-5.3 — a different family, as required).

## Decisions

### 2a — the `vert` binary alias: ACCEPTED, and already landed

`bf054f956`, verified by Lain from the packed artifact rather than from a receipt: the manifest inside the
tarball carries `bin { pi, vert }`, both pointing at `dist/bundle/cli.js`; the commit is three files and five
insertions (`package.json`, `install-lock/package-lock.json`, `scripts/coding-agent-smoke.mjs`).
`pi` is unchanged. Gate evidence: both versions print `1.7.0` from one throwaway install, both shims resolve to
the same target, `pi --resume` still renders the session list.

### 2a-docs — documenting `vert`: **HELD**

Not because the critique was wrong, but because of what it found: a document that shows a command before a
released artifact carries that command is the same class of lie this line keeps catching. It lands **in the same
commit as the rebrand release**, never before it. Nothing in this branch may show `vert` in an example until the
artifact that ships carries `vert`.

### 2b.1 — the new default agent directory with a detected migration: **NOT TODAY**

Deferred, and gated on four things the critique named being specified first. Without all four written down, it
does not start:

1. **Migration trigger** — what condition proves a user has an old install to move, and what proves they do not.
2. **Hook point** — the exact place the detection runs, and whether it can run before any reader needs the path.
3. **Copy-failure fallback semantics** — what happens when the copy fails halfway: which directory is read next,
   and how the user is told without being asked to make a decision mid-startup.
4. **Concurrency** — two processes starting at once, one migrating, one reading.

### 2b.2 — flipping `CONFIG_DIR_NAME` / `piConfig.configDir`: **REJECTED as written**

The critique found both of its proofs pass on an unmodified tree, so they prove nothing, and that the manifest
switch silently disables 2b.1's migration for any user who upgrades past the intermediate release. That is the
silent empty install in a different coat.

## Consequence, stated plainly

**In this line the config directory does not move.** `CONFIG_DIR_NAME` stays `.pi`, `piConfig.configDir` stays
`.pi`, no user's home directory is touched, and no migration of any kind runs.

The reason is recorded here so it is not re-litigated by accident: **an install that looks empty to a user is the
one failure we cannot apologise our way out of.** Sessions, auth and durable records are not recoverable by
explanation, and nothing in a rebrand commit is worth that risk.

The rebrand therefore ships as **a display name plus a `vert` binary beside an unchanged `pi`**. The config
migration becomes its own line of work, with `STEP2-CRITIQUE.md` attached as its justification and the four
specifications above as its entry conditions.

## Branch state at this ruling

| item | value |
|---|---|
| branch | `rebrand` (only branch carrying any of this) |
| HEAD | `bf054f956` — `feat(rebrand): add vert as a second bin entry; pi unchanged` |
| prior commit | `3e07cce78` — `docs(rebrand): name the product Vertebral in prose, docs and user-facing text` |
| base | `779bc1677` = `main` = `origin/main` at the time of writing |
| shipped tag | `v1.7.0-flip` still peels to `61a59fc09`, untouched |
| `main` | not moved, not merged into, not tagged |
| what shipped on this branch | display name "Vertebral" in prose/docs/user text (96 files); `vert` bin alias with `pi` unchanged, install lock regenerated, smoke loop extended |
| what is deferred | 2a-docs (held to the release commit); 2b.1 (blocked on four specifications); 2b.2 (rejected as written) |
| what is out of scope for this line | any move of the config directory, any `PI_*` rename, any provider-facing identifier |
| open finding | `3e07cce78` carries 11 NEW suite failures and 0 GONE against the 53-name baseline — tests asserting strings that step 1 renamed; recorded in `../STEP1-SUITE-GLM/`, not fixed here |

## Evidence

| document | route | what it is |
|---|---|---|
| `STEP2-PROPOSAL.md` | agy / gemini-4-hydrogen / high | the four-step plan under review |
| `STEP2-CRITIQUE.md` | opencode-go / glm-5.3 | verdicts: 2a SOUND, 2a-docs WEAK, 2b.1 WEAK, 2b.2 WRONG; six labelled disagreements |
| `../DELTA_SHEET.md` | inventory + classification lanes | 515 identity surfaces the proposal reasons from |
| `../ALIAS/GATE-RECEIPT.md` | opencode-go / glm-5.3 | the install gate that proves 2a |

Nothing from this ruling is implemented beyond what is listed as shipped. No config work was started.
