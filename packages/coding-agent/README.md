# Vertebral

A coding agent harness that runs in your terminal: it reads your repository, edits files, runs
commands, and keeps a durable transcript of every session on disk.

<!-- BEGIN GENERATED:identity -->
- command: `vertebral`
- configuration directory: `%USERPROFILE%\.vertebral-cli` on Windows (`~/.vertebral-cli` elsewhere)
- version: `1.7.0`
<!-- END GENERATED:identity -->

Those three facts are generated from the package and the runtime's own constants, so they cannot
drift from the binary. Configuration lives there so it starts clean and does not touch another
agent's settings, credentials or history.

## Read this before you install

> **This package shares its npm package name with the upstream harness it descends from, `@earendil-works/pi-coding-agent`. If a global npm install of that name already exists on the machine — some machines run other agents from it — a global install here replaces it and renames its binaries, and the global uninstall command then removes it entirely. Never install it into the global prefix; install into a prefix, as below.**

### Install into a prefix

<!-- BEGIN GENERATED:install -->
```
npm install -g ./vertebral-lite.tgz --prefix C:\vertebral-test
C:\vertebral-test\vertebral.cmd --version
```

`--version` prints `1.7.0`. The tarball's hash and byte count are in `SHA256.txt` beside it — they are not repeated in this document, because an artifact cannot contain its own hash.
<!-- END GENERATED:install -->

The install writes the code and the command shim under that prefix and leaves the global npm prefix
untouched.

Requires Node.js 22.19 or newer.

## First run

Run the command from the prefix above with no arguments.

1. **`/login` first.** A fresh install has no models, and until you log in nothing else will work.
   `/login` lists the providers this build knows and connects the one you choose.
2. Give it one task, e.g. `run this and show me the output: echo hello-from-vertebral`.
3. Print mode: `& C:\vertebral-test\vertebral.cmd -p "your prompt"`. When the run writes a transcript,
   its path is reported on stderr as `Session: <path>`.

## Where your data lives

| What | Where |
|---|---|
| Credentials, model state | `%USERPROFILE%\.vertebral-cli\agent\auth.json`, `models-store.json` |
| The conversation record | `%USERPROFILE%\.vertebral-cli\agent\durable\<session-id>\` |
| A transcript of each session, for tools that read one | `%USERPROFILE%\.vertebral-cli\agent\sessions\<encoded-cwd>\<timestamp>_<id>.jsonl` |

The conversation is the `durable\` record. Each session's history, the structure it sits in and its tool
state are committed there under one directory per session, and resuming reads that record. The `.jsonl`
under `sessions\` is an **index**, not a copy: a header carrying the session's durable location and one link
entry naming the session, and no messages at all. Everything that lists or resumes a session goes through
it — the picker's message count and preview are read from the `durable\` record, not from this file.
**Do not delete it.** The conversation survives deletion, but the CLI finds a session through that file, so
deleting it strands the session: the record is still on disk and nothing lists or resumes it any more.
Relocation therefore has two subjects, the record and the index — both live inside the agent directory, so
moving that directory moves the session. Set `VERTEBRAL_CODING_AGENT_DIR` to the new location and open the
moved index by its **new** path with `--session <path>`.

## Remove it

```powershell
Remove-Item C:\vertebral-test -Recurse -Force
```

Deleting the prefix is the uninstall. **Never run `npm uninstall -g @earendil-works/pi-coding-agent`**
on a machine whose agents run from a global install of that name — it removes the runtime they start
from. Your data in `%USERPROFILE%\.vertebral-cli` stays until you delete it yourself.

## What is not in this candidate

- Package-name separation from upstream. Tracked as an open product defect; until it lands the
  prefixed install above is the only supported path.
- The upstream documentation set. It is not distributed with this package; `docs/` holds five pages
  written for this build. The `examples/` folder is inherited upstream content and is **not** a set of
  instructions for this product — its READMEs reference another product's config directory.
- Windows is the verified platform. macOS and Linux are intended to be portable but untested here.

## Inherited from Pi

This package descends from **Pi** (`https://github.com/earendil-works/pi`) and inherits its source,
extension API, examples and release history. The install and first-run instructions above replace
upstream's: upstream's README instructs a **global** install of this package name (no `--prefix`) and
tells you to run `pi`, which is exactly what must not happen on a machine whose agents already run from
a global install. Where inherited material describes installing or updating globally, treat it as
history, not as a supported instruction for this build.
