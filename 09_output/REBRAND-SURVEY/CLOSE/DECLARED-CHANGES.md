# Declared changes — behavioural, not display

Release-note input for the rebrand line. Two changes made by step 1 (`3e07cce78`) are **not** cosmetic, and are
declared here as behavioural so the release note can quote them rather than bury them in a prose rename.

Everything else in step 1 was display: prose, doc headings, TUI titles, labels. These two are not.

---

## 1. The system prompt — MODEL-FACING, behavioural

**File:** `packages/coding-agent/src/core/system-prompt.ts:156`
**Shipped in:** `3e07cce78` · **test updated in:** `590d1edbd`

Before:

```
You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.
```

After:

```
You are a coding assistant running inside Vertebral, a coding agent harness. Help users inspect files, run commands, and modify code.
```

**Why this is behavioural and not display:** this string is sent to the model as its system prompt. It is not
rendered to a user. Changing the product noun in a model-facing instruction can change model behaviour — how it
refers to itself, and what it claims to be running inside — and it changes token counts: `pi` is 2 characters,
`Vertebral` is 9, so every request in a session carries seven additional characters in the system prompt.

**What a release note must say:** that the assistant is now told it runs inside Vertebral, quoting both
sentences, so a user comparing behaviour or token usage across the upgrade has the cause in front of them.

---

## 2. The busy-session refusal — USER-VISIBLE, behavioural

**File:** `packages/coding-agent/src/core/durable/storage-lock.ts:32`
**Shipped in:** `3e07cce78` · **tests updated in:** `590d1edbd`

Before:

```
That session is open in another pi (PID 5660). Quit it there, or --resume once it exits.
```

After:

```
That session is open in another Vertebral (PID 5660). Quit it there, or --resume once it exits.
```

**Why this is behavioural and not display:** a user meets this string at the moment a session is busy — the one
message that tells them what to do next. It names the other process by product name, so it changes what a person
reads while they are blocked. Support text, docs and any test asserting the message must match it exactly.

**What a release note must say:** that the refusal now names Vertebral, quoting both sentences.

---

## Where the evidence is

| claim | command |
|---|---|
| new system prompt in source | `grep -rn "You are a coding assistant running inside" packages/coding-agent/src` |
| old system prompt at the base commit | `git show 779bc1677:packages/coding-agent/src/core/system-prompt.ts \| sed -n '156p'` |
| new refusal in source | `grep -rn "is open in another" packages/coding-agent/src` |
| old refusal at the base commit | `git show 779bc1677:packages/coding-agent/src/core/durable/storage-lock.ts \| sed -n '32p'` |
| both assertions kept exact | `09_output/REBRAND-SURVEY/REDFIX/CHECK-RECEIPT.md` |

Neither string was reverted: both are the intended rename. The tests that asserted them were updated to the new
exact text in `590d1edbd`, with matchers unchanged.
