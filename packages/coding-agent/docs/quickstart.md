# Quickstart

**Vertebral** is a coding agent for the terminal. The command is `vertebral`; the package version is
`1.7.0`. Its configuration lives in `.vertebral-cli`, not in any other agent's directory.

## Read this before you install

This package shares its npm package name with the runtime that launches Lain and Rook
(`@earendil-works/pi-coding-agent`). **Do not install it into the global npm prefix on a machine that
runs them**: a global install replaces that runtime and renames its binaries, and the global uninstall
command then removes it entirely.

## Install into a disposable prefix

```powershell
npm install -g .\vertebral-lite-rc3.tgz --prefix C:\vertebral
& C:\vertebral\vertebral.cmd --version
```

Expect `1.7.0`. `--prefix` is what keeps this away from the global prefix, so it is not optional.

To remove it, delete the folder. Never run `npm uninstall -g @earendil-works/pi-coding-agent` on a
machine that runs Lain or Rook.

```powershell
Remove-Item C:\vertebral -Recurse -Force
```

## First session

```powershell
& C:\vertebral\vertebral.cmd
```

Use `/login` to connect a provider — see [providers.md](providers.md) — then `/model` to pick a model
from those your account can reach. [models.md](models.md) explains how to list them.

## One prompt, and where it lands

Interactive use is the normal path. For scripts:

```powershell
& C:\vertebral\vertebral.cmd -p "run this and show me the output: echo hello"
```

Print mode writes the transcript path to stderr:

```
Session: C:\Users\<you>\.vertebral-cli\agent\sessions\--C--work--\2026-11-29T14-01-49-733Z_<id>.jsonl
```

That file is the history. Everything else the harness writes sits beside it — see
[sessions.md](sessions.md) — and settings, credentials and model choices live in
`%USERPROFILE%\.vertebral-cli\agent\`.

## What this candidate is not

[limitations.md](limitations.md) lists what is deliberately missing, in one place, so no other
document has to repeat it.
