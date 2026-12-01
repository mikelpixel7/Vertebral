# Providers

A provider is the account this build talks to. Log in once; the credential is stored under
`%USERPROFILE%\.vertebral-cli\agent\`.

## A fresh install has no models, and that is expected

Before you log in, there is nothing to run and nothing to list. Any model command in that state —
including `--list-models` — reports only this:

```
Warning: No models available. Use /login to log into a provider via OAuth or API key. See:
  <install>\docs\providers.md
  <install>\docs\models.md
No models available. ...
```

That is not a broken install. **`/login` is the way forward**; the two paths in the message lead back
here and to [models.md](models.md), and neither will give you a provider id before you have logged in.

## Log in

```
/login
```

The picker lists every provider this build knows, with the account flows each supports. Choosing one
either starts an OAuth flow (the browser opens, or the URL is printed for you to open) or asks for an
API key. The result is written to `agent\auth.json`.

For unattended runs there are two supported routes: set the provider's API key in the environment
variable that provider documents, or pass `--api-key` for a single run. Neither writes into
`auth.json`.

## After you are logged in

```powershell
& C:\vertebral-test\vertebral.cmd --list-models
```

The first column is the **provider id** and the second is the **model id** — the exact strings
`--provider` and `--model` expect. See [models.md](models.md) for the other columns.

## When it fails anyway

- **`Unknown provider "<name>"`** — the id is not one this build registers. With no models loaded,
  `--list-models` cannot show you the list, so use `/login` to see the providers that exist; after
  logging in, `--list-models` prints the ids verbatim.
- **`Warning: Model "<name>" not found for provider "<provider>". Using custom model id.`** — the build
  does not know that id, so it passes it to the provider unchanged and the provider decides. A wrong
  model id therefore usually surfaces as the provider rejecting the request, not as a local error.
- **A 401 from the provider** — the request reached the provider and the credential was rejected. The
  transcript is written for this case, so you can read exactly what was sent and returned.
- **A 402 or "insufficient balance"** — the request authenticated and the provider refused it on
  billing. That is an account state, not an install defect.
- **A run that ends before the first turn** (no models, no credential) writes **no transcript**, so no
  `Session:` line is printed. Nothing is broken; there was nothing to record.

Provider terms, quotas and spending limits belong to the provider. This page documents only what the
binary does.
