# Providers

A provider is the account this build talks to. You log in once; the credential is stored under
`.vertebral-cli\agent\`.

## Log in

```
/login
```

`/login <provider>` signs in with an account flow when the provider supports one, and otherwise asks
for an API key. Non-interactive runs read the key from the provider's environment variable, so a script
never needs a browser session.

## Which provider ids exist here

Run this and read the first column — it is the exact id:

```powershell
& C:\vertebral\vertebral.cmd --list-models
```

Ids are not guesses and not aliases. A name that is not printed there is not registered, and starting
a session with it fails with `Unknown provider "<name>"`.

## When login seems to work but nothing runs

- **`Unknown provider`** — the id you passed is not in this build's catalogue. Re-read the first column
  of `--list-models`.
- **A 402 or "insufficient balance" from the provider** — the request authenticated and the provider
  refused it for billing. That is an account state, not an install defect; top up or switch accounts.
  The transcript for that attempt still exists, so you can read exactly what was sent and returned.
- **No models offered** — the account is not entitled to any model in the embedded catalogue. The
  catalogue is fetched when the package is built, so it reflects the provider's state at that time.

Provider terms, quotas and spending limits belong to the provider. This page documents only what the
binary does.
