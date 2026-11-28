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

## Guardrails

- `packages/durable` and `packages/codemode` are imported, never modified, never reimplemented.
- No new session manager, tool registry, agent loop, mode engine, conversation store, or model client may be written. Those exist.
- A file that is neither theirs nor the wire has no right to exist here.
