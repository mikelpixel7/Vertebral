# Models

A model id is only valid inside the provider that serves it. The pair is what you choose; neither half
means anything alone.

## Log in first

A fresh install has no models. `--list-models` will tell you exactly that and nothing more:

```
No models available. Use /login to log into a provider via OAuth or API key.
```

`/login` is the only way to see which providers exist and to connect one — see
[providers.md](providers.md). Provider ids are not guesses and not aliases.

## List what your account can reach

```powershell
& C:\vertebral-test\vertebral.cmd --list-models
```

Six columns, printed in this order:

| Column | Meaning |
|---|---|
| `provider` | the provider id, as `--provider` expects it |
| `model` | the model id, as `--model` expects it |
| `context` | context window |
| `max-out` | maximum output tokens |
| `thinking` | `yes` if the model exposes a reasoning mode |
| `images` | `yes` if the model accepts image input |

A model your account is not entitled to may still be listed: the list describes the build's catalogue,
not your balance. The provider's refusal is the authority.

## Choose a model

Inside a session:

```
/model
```

For one run, without touching your saved choice:

```powershell
& C:\vertebral-test\vertebral.cmd -p --provider <provider-id> --model <model-id> "your prompt"
```

Provider and model are recorded in the transcript, so resuming that session does not ask again.

## Where the catalogue comes from

The list is embedded in the binary at build time from catalogue files tracked in the commit. A given
commit therefore carries the same metadata every time it is built, prices included — the catalogue dates
from that commit, not from the day the binary was built. Models released after that commit appear only
in a newer build. Treat the catalogue as a snapshot of the commit and the provider's own console as the
authority on cost.
