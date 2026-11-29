# Vertebral

A coding agent harness that runs in your terminal: it reads your repository, edits files, runs
commands, and keeps a durable transcript of every session on disk.

This package is invoked as **`vertebral`**. Its configuration lives in **`%USERPROFILE%\.vertebral-cli`**
on Windows (`~/.vertebral-cli` elsewhere), not in upstream's config directory — so it starts clean
and never touches an existing installation's settings, credentials or history.

## Read this before you install

> **This package shares its npm package name with the harness runtime that launches Lain and Rook (`@earendil-works/pi-coding-agent`), so it must not be installed into the global npm prefix on a machine that runs Lain or Rook: a global install replaces that runtime and renames its binaries, and `npm uninstall -g` then removes it entirely.**

### Install into a disposable prefix

```powershell
npm install -g .\vertebral-lite-rc2.tgz --prefix C:\vertebral-rc2
```

That writes the code and the `vertebral.cmd` shim under `C:\vertebral-rc2` and leaves the global
prefix untouched. `--prefix` is not optional on a machine with an existing global install.

Requires Node.js 22.19 or newer.

## First run

```powershell
& C:\vertebral-rc2\vertebral.cmd
```

- `/login` connects a provider (subscription or API key).
- Give it one task, e.g. `run this and show me the output: echo hello-from-vertebral`.
- Print mode works too: `& C:\vertebral-rc2\vertebral.cmd -p "your prompt"`. Print mode reports the
  transcript path on stderr as `Session: <path>`.

## Where your data lives

| What | Where |
|---|---|
| Settings, credentials, models | `%USERPROFILE%\.vertebral-cli\` |
| Session structure and tool state | `%USERPROFILE%\.vertebral-cli\agent\sessions\<encoded-cwd>\` |
| Conversation history | one JSONL transcript per session, `sessions/<encoded-cwd>/<timestamp>_<id>.jsonl` |

History is the JSONL transcript. The `durable` directory beside it holds session structure and tool
state, not messages, so nothing replays a conversation from it. Moving the agent directory and
resuming with `--session <path>` restores the conversation, including its model, without flags.

## Remove it

```powershell
Remove-Item C:\vertebral-rc2 -Recurse -Force
```

Deleting the prefix is the uninstall. **Never run `npm uninstall -g @earendil-works/pi-coding-agent`**
on a machine that runs Lain or Rook — that command removes the runtime those launchers start from.

## What is not in this candidate

- The durable-Harness migration. This candidate runs the ordinary session store.
- Package-name separation from upstream. Tracked as an open product defect; until it lands, the
  disposable-prefix install above is the only supported path.
- Windows is the verified platform. macOS and Linux paths are intended to be portable but are
  untested by us.

## Inherited from Pi

This package descends from **Pi** (`https://github.com/earendil-works/pi`) and inherits its source,
extension API, documentation and release history. The install and first-run instructions above
replace upstream's: upstream's README instructs a **global** install of this package name (no
`--prefix`) and tells you to run `pi`, which is exactly what must not happen on a machine that
already has the harness installed globally. Where upstream documentation describes installing or
updating globally, treat that as inherited history, not as a supported instruction for this build.

Upstream's extension, skill, theme and SDK documentation applies unchanged — config paths in those
documents refer to `%USERPROFILE%\.vertebral-cli` here.
