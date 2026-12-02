# Upstream pin

Vertebral is built on a fork of `github.com/earendil-works/pi`. This file records exactly what we forked and how to prove the tree is still honest.

## Pinned commit

| | |
| --- | --- |
| Commit | `2126569de40d5595dd3f41f7af126001f04c1de0` |
| Short | `2126569de` |
| Date | 2026-11-27 23:44:23 +0100 |
| Subject | chore(p2): update Elanor to elanor |
| Branch | `main` |
| Nearest tag | none at HEAD; `v1.7.0` exists on this history |
| History depth | full (9,017 commits) |

## Remotes

- `upstream` → `https://github.com/earendil-works/pi.git` — **fetch only. Push is deliberately set to an invalid URL.** Nothing can be sent to their repository by accident.
- **`origin`** = `https://github.com/mikelpixel7/Vertebral` (private), with **push enabled**. `main` tracks `origin/main`. Angel holds the credentials; pushes go through Git Credential Manager, and no agent holds a token. A bot account and branch protection are deferred until friction appears.
- **`upstream`** = `https://github.com/earendil-works/pi.git`, **fetch only** — its push URL is deliberately set to `DISABLED-never-push-upstream`.

## The one command that proves the rule

> Every file in Vertebral is either their code unmodified, or the thin wire between durable and their UI.

```bash
git diff upstream/main --stat
```

That prints the **complete** list of everything we have changed or added. If a file appears there, it must be justifiable as the wire. If it is not on that list, it is their code, untouched.

To check a specific package is still pristine:

```bash
git diff upstream/main -- packages/durable packages/codemode packages/ai packages/tui
```

Empty output means we have not touched the engine.

## Seeing their updates

```bash
git fetch upstream
git log --oneline HEAD..upstream/main          # what they added since our pin
git diff --stat HEAD..upstream/main -- packages/durable packages/codemode packages/ai packages/tui
git diff --stat HEAD..upstream/main -- packages/coding-agent
```

The second command shows breaking changes to the engine we consume. The third shows changes to the interface we ported — that is the part that costs us re-porting work, and it is why the wire stays thin.

## Update policy

There is no automatic update. Their releases do not reach Vertebral by installing anything. Updating is a deliberate, reviewed merge performed when Angel asks for it. When we do merge, we move the pin in this file and commit it together with the merge.

## Dependency model

We do **not** depend on their published npm packages. All `@earendil-works/*` code is consumed from this vendored tree. A breaking release upstream cannot break an installed Vertebral; it can only show up as a diff for us to evaluate.

## Guardrails

- `packages/durable` and `packages/codemode` are imported, never modified, never reimplemented.
- No new session manager, tool registry, agent loop, mode engine, conversation store, or model client may be written. Those exist.
- A file that is neither theirs nor the wire has no right to exist here.

## Local divergences — P8a-J2c compile gate (branch `feat/agent-session-durable-flip`, HEAD `227fd645a`)

Patch `09_output/2A-P8A-J-LONGTAIL/A8J_UNVERIFIED.patch` plus one type-level fix. Rows below are the whole recorded divergence under `packages/durable`; everything else there is still their code.

| file:line | what | why (compiler error) | candidate upstream |
| --- | --- | --- | --- |
| `packages/durable/src/harness/compaction.ts:158-162` | hoisted the hook-requested `firstKept` into `const requested` inside the narrowed `kind: "summary"` branch, then used `requested` in the `.some()` predicate | `TS2339: Property 'firstKept' does not exist on type '{ kind: "decline" } \| { kind: "summary"; summary: string; firstKept?: EntryId }'` — control-flow narrowing of the reassigned `let decision` is not carried into the arrow-function callback; `decision!.firstKept` only removed `undefined`, not the `decline` variant | no — compile-only narrowing fix, no API or behaviour change |
| `packages/durable/src/harness/compaction.ts:44-50` | added optional `foldTail?: true` to `CompactionInput` | patch content (overflow fold-tail recovery), not a compiler fix | yes — generic gap: no cut exists when a single oversized prompt fills the window |
| `packages/durable/src/harness/compaction.ts:136-138,344-380` | `selectCut` falls back to `selectFoldTailCut`; new exported `selectFoldTailCut` and `canFoldOverflowTail` | patch content (overflow fold-tail recovery) | yes — same generic gap |
| `packages/durable/src/harness/compaction.ts:151,162-165` | hook `summary` decision may carry `firstKept?: EntryId`, validated against the view | patch content (hook-requested first-kept) | yes — `beforeCompact` hook cannot currently move the cut |
| `packages/durable/src/harness/generation.ts:34,863-920,962-1005` | `afterResponse` results collected; hook-declared overflow drives compact-and-retry (with optional omit edit) or an omitted answer | patch content (declared overflow recovery) | yes — hook has no way to tell the loop "this was a truncated response" |
| `packages/durable/src/harness/types.ts:1116-1122` | `GenerationHooks.afterResponse` returns `HookResult<{ kind: "overflow"; omit?; errorMessage? } \| void>` | patch content (declared overflow recovery) | yes |
| `packages/durable/src/harness/types.ts:1243-1246` | `CompactionHooks.beforeCompact` `summary` result may carry `firstKept?: EntryId` | patch content (hook-requested first-kept) | yes |
| `packages/durable/src/harness/types.ts:1126-1127` | `GenerationHooks.abortResponse?(api: HookApi, context: Context): HookResult<AssistantMessage>` — a fallback assistant response for an aborted, unanswered turn with no committed partial; first result wins | patch content (aborted-run persistence): `convertPartial` (`generation.ts:732-736`) returns early while `live.generation.message` is undefined, and the partial only lands on the 100 ms flush, so an abort before the first flush left **no** assistant record at all | **yes** — the harness has no way for a consumer to settle an interrupted attempt that produced no partial; the consumer knows what the interrupted turn was, the harness cannot |
| `packages/durable/src/harness/generation.ts:464-489` | abort path collects `abortResponse` hooks before the commit and, inside the same commit, appends the fallback with `stopReason: "aborted"` **only when** `live.generation?.message === undefined`, `live.run?.taskId === runtime.taskId`, and a fallback was supplied — a committed checkpoint always wins | same | **yes** — generic gap: an interrupted attempt with nothing to convert is a state the loop can reach and cannot record |
| `packages/durable/src/harness/types.ts:1263` | `CompactionHooks.checkpointSystem?(view: ContextView, api: HookApi, context: Context): HookResult<SystemMessage>` — the compaction marker may carry a system checkpoint plus retained-patch edits, published atomically with the summary head (`compaction.ts:505,562`); `planSystemEntries` recognises the already-baselined marker (`prompt.ts:66`) and `beforeRequest` receives `head: view.head` (`generation.ts:345`) | patch content (A2, post-compaction context baseline): before it, only native placement knew both the selected range and the transaction publishing the summary head — a hook could return text and a cut id but could not atomically attach system state, and could not name the exact summary contribution in `beforeRequest({ messages })` without guessing which user message was the marker. No behaviour change for clients that do not opt in | **yes** — a compaction summary that replaces the system baseline has to publish baseline and summary in one commit; nothing else can close that window |
| `packages/durable/src/harness/types.ts:1101`, `generation.ts:83,256` | `resolveRequestModel?` and `route?: RoutedRequest` — a request model resolved and pinned **before** threshold selection, with `compacted` passed to `beforeRequest` alongside that request's head (`generation.ts:345`) | patch content (A5, routed-window compaction): virtual routing in the host stream adapter happened after the scheduler had already checked the context window, so a selection routed to a smaller model never triggered compaction. Only generation can both block on a native compaction and persist the route for the resumed request | **yes** — the window that decides compaction must be the window the request is actually sent with; today routing happens one layer too late |
| `packages/durable/src/harness/types.ts:1286`, `compaction.ts:532` | `readonly modelUsage?: { readonly model: ModelRef; readonly usage: Usage }` on a supplied summary — usage of a hook-provided summary attributed atomically in the native marker transaction | patch content (A6, split summary requests): `beforeCompact` may supply a replacement summary, but native placement had no argument for that model's usage, so a later coding-agent write would leave a crash window between summary placement and usage accounting, and the extension bucket would misattribute two provider calls | **yes** — summary text and the spend it cost have to commit together or the ledger is wrong after a crash |
| `packages/durable/src/harness/types.ts:1187`, `generation.ts:422` | `readonly compaction?: Exclude<CompactionReason, "manual">` — a native after-run maintenance compaction admitted as an after-run child | patch content (A12, post-run preparation hook): generic hook tasks reject built-ins (`generation.ts:1169`), and `Conversation.compact()` is manual-only, so an extension could not enqueue a threshold/overflow task with the right reason, ownership and status. This adds only the opt-in request for the existing task | **yes** — the product compacts after a run as well as before one, and there is no supported way to ask for that |
| `packages/durable/src/harness/types.ts:97-103`, `submissions.ts:211-215,274-282` | `whenIdle?: "reject" \| "queue"` on a user-input draft: an idle conversation queues the input in `pi.inbox` and does nothing else — no entry placed, no run started, no boundary prepared (the boundary is skipped for this draft exactly as for a busy one) | patch content (A7, idle steer/follow-up): the idle branch could only place-and-run or reject with `ConversationIdle`, so a steer the product accepts while idle either started a spurious run or was refused. Queueing it is the product's behaviour and there is no boundary to run yet | **yes** — "accept this input but do not act on it until something else runs" is a normal queueing need, and durable only offered busy-queue or reject |
| `packages/durable/src/harness/inbox.ts:78-100`, `types.ts` (`applyBoundary` signature) | `applyBoundary(…, at: "postTools" \| "final" \| "steer", …)`: the `steer` variant selects only the steers (writes are not placed, follow-ups wait, a queued reset does not promote it to `final`) | patch content (A11, steering queued during a blocking compaction): the run blocked inside the `postTools` boundary while compaction summarized, so the steers queued meanwhile reached no boundary — applying the interrupted boundary wholesale would have placed writes and follow-ups into the resumed request instead of the boundary that owns them | **yes** — a boundary that was interrupted needs to be resumable in part, and today `at` admits only the two whole-boundary cases |
| `packages/durable/src/harness/generation.ts:299-302,1129-1147` | `placeInputsQueuedDuringCompaction(runtime, context)` — when the run's own blocking compaction returned, the interrupted `postTools` boundary is applied for steers inside the commit that ends the context, and the placed submissions join `live.run.inputs` when the run is still this task's | patch content (A11): a queued input fresh from the inbox has no submission of its own, and only the generation task knows which boundary its blocked compaction interrupted, so the coding agent cannot place them without guessing | **yes** — same generic gap as the row above, at the only layer that can see it |
| `packages/durable/src/harness/tool.ts:89-96,769-797,1200-1209,1274-1320`, `types.ts:381-430` (`ToolExecutionApi.executeTool` overloads) | `executeTool(…, { recordUsage: false })` on both overload option types, threaded through `startAttempt`/`startNestedCall` into the settle path: a nested call's `usage` is not written to `pi.usage` under `tools.<name>`; a caller that passes that usage on in its own result counts the spend once, there | patch content (A15, nested spend counted twice): before the flip a nested call's result never became a transcript entry, so its spend entered `pi.usage` once, via the owning tool's result. Durable records every nested call, so aggregation onto the codemode result double-counted session totals — the harness needs a way to say "the caller counts this", and the settlement commit is the only place that knows the nested result's usage | yes — a nested-call owner has no way to take over the spend |
| `packages/durable/src/harness/tool.ts:1047-1060` (`finalResult`) | a nested call whose `tool_result` hook dropped the `structuredOutput` the tool returned resolves with its replaced output as a schema-less success (`structuredOutput` taken from the bounded content) instead of `invalid_structured_output` | patch content (A16, hook-dropped structured value): the `afterTool` contract allows a hook to replace the result's output, and the codemode hook does exactly that for nested calls; judging the replacement against the tool's own schema broke a contract the tool itself kept, so the script threw `Script error:` instead of receiving its value | yes — the hook contract cannot express "I replaced a structured value" |
| `packages/durable/src/codemode/codemode.ts:90,371-379,600-604,875-906` | `CODEMODE_MODULE_VERSION` 2 → 3; a `usage` field on the call that aggregates every non-model nested tool result (`addNestedUsage`/`addUsage`) and is emitted in the codemode result; nested tool calls are made with `recordUsage: false` so the spend is counted once | patch content (A15): the codemode result is the only durable carrier of the script's spend, and the pre-flip behaviour was that the script's tool spend appeared in the codemode tool result and in session totals exactly once. The version bump makes a recorded VM fingerprint from the old contract re-fingerprint rather than replay across it | yes |
| `packages/durable/src/codemode/codemode.ts:120,243,418-431,991-999` (`Start["namespaces"]`, `CodemodeToolOptions.aliasesOf`) | `aliasesOf?: (namespace: string) => readonly string[] \| undefined`; `aliases` on a started namespace, with `describeNamespace()`/`searchTools()` matching any of `[name, ...aliases]` | patch content (A17, namespaces keyed by script identifier): durable's `ToolNamespace` carries only name, description and instructions — the shape the registry is read with — so codemode cannot learn the other names a namespace answers to on its own, and `describeNamespace()` returned `null` for a server whose script identifier differs from its name. The aliases come from the caller (`packages/coding-agent/src/core/durable/host.ts`, per-registry `WeakMap`, wire side, not a durable API) | yes — a namespace declaration has no alias field |
