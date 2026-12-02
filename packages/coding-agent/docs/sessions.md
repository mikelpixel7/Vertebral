# Sessions and history

Every conversation is a file on disk. Nothing is held only in memory, and nothing depends on the
process that started it.

## Where sessions live

```
%USERPROFILE%\.vertebral-cli\agent\sessions\--<mangled-cwd>--\<timestamp>_<uuid>.jsonl
```

The configuration root is `.vertebral-cli`. Inside it, `agent\` holds `auth.json`, the model store
(`models-store.json`), the `sessions\` folder and the `durable\` folder. One session is one directory
under `durable\`, keyed by its session id: the conversation itself — every message, the structure it
sits in and the tool state beside it — is committed there, turn by turn, and resuming reads it.

That directory can hold **more than one conversation**, and normally does. Branching inside a running
session keeps the branch where it is: same directory, an extra conversation beside the first. A session
started with `--fork` is the exception — it is a new session id, so it gets its own directory.

The `.jsonl` under `sessions\` is an **index**. It holds a header carrying the session's durable location
and a single link entry naming the session — it contains no messages. It is not the record, and it is
**not safe to delete**: the conversation survives, but this file is how the CLI finds a session at all, so
deleting it leaves the record on disk with nothing listing or resuming it. If you are looking for what was
said, read the durable record under `durable\`; the picker does exactly that, which is where its message
count, preview and search text come from.

## Resuming

```powershell
& C:\vertebral-test\vertebral.cmd --session C:\Users\<you>\.vertebral-cli\agent\sessions\--C--work--\<timestamp>_<id>.jsonl
```

The index points at the record, and the conversation is restored from there, so a session opens where it
left off. Print mode reports the path it wrote on stderr as `Session: <path>`, which is how a script finds
the file it just created.

### Resuming from a different directory: the fork prompt

Sessions are grouped by the directory they were started in. If you resume a session while your shell is
somewhere else, the binary asks before it opens it:

```
Session found in different project: C:\00_Workspace\some-project
Fork this session into current directory? [y/N]
```

- **`y`** forks the session into the directory you are in now and continues. The original file is not
  modified; you get a new transcript whose history starts with the old one.
- **`N`**, or just pressing Enter, is the default: it prints `Aborted.` and exits with status 0. **You get
  no conversation and no error**, which reads like a failure when it is not.

So a resume that appears to do nothing is usually this prompt answered by default. Answer `y` to work in
that directory, or run the command from the session's own directory to skip the question entirely.

If a session id is passed instead of a path, the same prompt appears — the id is resolved across all
projects, and the answer decides where the fork lands.

## Moving the root

The root is resolved from `VERTEBRAL_CODING_AGENT_DIR` when that is set. Pointing it at a moved
directory and opening a session by path works, and is the test that the transcript is self-sufficient
rather than a cache of a live process.

For compatibility this build also honours `PI_CODING_AGENT_DIR` if you already have it in your
environment. If you want a clean root, unset it.

## Importing from the upstream Pi agent

Not supported. Sessions written by the upstream Pi agent are not converted, merged or discovered —
this build reads its own root. Nothing is imported behind your back, and nothing of yours is modified.
