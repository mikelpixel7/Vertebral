# Quickstart

**Vertebral** is a coding agent for the terminal. The command is `vertebral`; its configuration lives
in `.vertebral-cli`.

## Read this before you install

This package shares its npm package name with the upstream harness it descends from
(`@earendil-works/pi-coding-agent`). **Do not install it into the global npm prefix on a machine whose
agents run from a global install of that name**: a global install replaces it and renames its binaries,
and the global uninstall command then removes it entirely.

## Install into a prefix

<!-- BEGIN GENERATED:install -->
```
npm install -g ./vertebral-lite.tgz --prefix C:\vertebral-test
C:\vertebral-test\vertebral.cmd --version
```

`--version` prints `1.7.0`. The tarball's hash and byte count are in `SHA256.txt` beside it — they are not repeated in this document, because an artifact cannot contain its own hash.
<!-- END GENERATED:install -->

`--prefix` is not optional; it is what keeps this away from the global prefix.

To remove it, delete the folder. Never run `npm uninstall -g @earendil-works/pi-coding-agent` on a
machine whose agents run from that name.

```powershell
Remove-Item C:\vertebral-test -Recurse -Force
```

## First session: log in before anything else

```powershell
& C:\vertebral-test\vertebral.cmd
```

A fresh install has **no models**. `/login` lists the providers this build knows and connects one; see
[providers.md](providers.md). Only after that does `/model` offer anything, and only after that can a
prompt run. If you skip this step, the binary will tell you so — that message is not an error in the
install.

## One prompt, and where it lands

```powershell
& C:\vertebral-test\vertebral.cmd -p "run this and show me the output: echo hello"
```

When the run produces a transcript, print mode writes its path to stderr:

```
Session: C:\Users\<you>\.vertebral-cli\agent\sessions\--C--work--\<timestamp>_<id>.jsonl
```

That path is the transcript, and print mode still reports it. The conversation itself is the session's
record under `durable\`, which is what resuming reads. A run that ends before the first turn — no
models, no credential — writes neither and prints no `Session:` line, because there would be nothing at
the path. Relocation has two subjects, the record and the transcript: both live inside the agent
directory, so moving that directory moves the session, and the moved transcript is opened by its new
path. See [sessions.md](sessions.md).

## Quitting

The command is `/quit`. `/exit` is not a command in this build and will be sent to the model as text.

## What this candidate is not

[limitations.md](limitations.md) lists what is deliberately missing, in one place, so no other
document has to repeat it.
