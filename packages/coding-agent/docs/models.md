# Models

A model id is only valid inside the provider that serves it. The pair is what you choose; neither half
means anything alone.

## List what your install can reach

```powershell
& C:\vertebral\vertebral.cmd --list-models
```

Columns are: provider, model id, context window, maximum output, whether the account is entitled to it,
and whether it is the default for that provider. Both the provider id and the model id are printed
exactly as the binary expects them.

## Choose a model

Inside a session:

```
/model
```

For one run, without touching your saved choice:

```powershell
& C:\vertebral\vertebral.cmd -p --provider <provider-id> --model <model-id> "your prompt"
```

The provider and model you use are recorded in the session transcript, so resuming that session does
not ask again.

## Free variants and balance

Some catalogue entries are marked free and some bill the provider account. A free-tier id is still
served by the same provider and still needs the login. If a request is refused for insufficient
balance, the model is reachable and the account is the problem — see
[providers.md](providers.md).

## Where the catalogue comes from

The list is embedded in the binary at build time. New models from the provider appear only in a newer
build, and the prices shown in metadata reflect the day it was built rather than today. Treat the
catalogue as a snapshot, and the provider's own console as the authority on cost.
