// Translate committed presentation changes to the modes' AgentSessionEvent contract.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type Message,
	retryDelayMs,
	type ToolCall,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
	type ContextEdit,
	type ConversationView,
	type EntryId,
	type EntryRecord,
	InboxDoc,
	type InboxState,
	LiveDoc,
	type LiveState,
	type RunFailure,
	SystemEntry,
	type TaskId,
} from "@earendil-works/pi-durable";
import type { AgentSessionEvent, AgentSessionEventListener } from "../agent-session.ts";
import type {
	BashExecutionMessage,
	BranchSummaryMessage,
	CompactionSummaryMessage,
	CustomMessage,
} from "../messages.ts";
import { appCompactionSummary } from "./compaction.ts";
import type { MirrorUpdate } from "./mirror.ts";

export const CUSTOM_ENTRY_KIND = "coding-agent.custom";

/** Why a truncated response's tool calls do not run; durable prefixes `Tool call "<name>" was not executed: `. */
export const TRUNCATED_TOOL_CALL_REASON =
	"the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.";

/** A response cut off by the output token limit whose tool calls form a round in which none runs (`rejectCalls`). */
export function isTruncatedToolRound(message: AssistantMessage): boolean {
	return message.stopReason === "length" && message.content.some((block) => block.type === "toolCall");
}

/** Project one committed durable entry into pi AgentMessages. */
export function projectEntryMessages(entry: EntryRecord): readonly AgentMessage[] {
	if (entry.kind === CUSTOM_ENTRY_KIND && entry.data !== undefined) {
		// The coding agent writes the original app message, including summaries from legacy import.
		return [
			entry.data as unknown as
				| CustomMessage
				| BashExecutionMessage
				| BranchSummaryMessage
				| CompactionSummaryMessage,
		];
	}
	const summary = appCompactionSummary(entry);
	return summary
		? [...(entry.model?.filter((message) => message.role === "system") ?? []), summary]
		: (entry.model ?? []);
}

/**
 * Project committed durable entries synchronously into pi's transcript order.
 *
 * Matches durable's context derivation (head-marker slicing, omit/replace edits, tool-result placement
 * directly after the calling assistant turn, and a baseline before the first prompt) while preserving
 * passive custom messages written before the prompt and keeping terminal error/aborted assistants visible.
 */
export function projectEntriesToMessages(entries: readonly EntryRecord[]): AgentMessage[] {
	if (entries.length === 0) return [];
	let head: (EntryRecord & { readonly head: EntryId }) | undefined;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i]!;
		if (entry.head !== undefined) {
			head = entry as EntryRecord & { readonly head: EntryId };
			break;
		}
	}
	const range = head === undefined ? entries : entries.filter((entry) => entry.id >= head.head);
	const edits = new Map<EntryId, ContextEdit>();
	for (const entry of range) {
		for (const edit of entry.edits ?? []) edits.set(edit.target, edit);
	}
	const active = head === undefined ? range : [head, ...range.filter((entry) => entry.head === undefined)];
	const messages: AgentMessage[] = [];
	for (const entry of active) {
		const edit = edits.get(entry.id);
		if (edit?.action === "omit") continue;
		const contributed = edit?.action === "replace" ? edit.messages : projectEntryMessages(entry);
		for (const message of contributed) messages.push(message);
	}
	const baseline = findBaselineSystemMessage(head, active);
	return positionSystemBaseline(omitSupersededErrorAssistants(orderCommittedToolResults(messages)), baseline);
}

/** Hide failed retry attempts superseded by a later assistant response in the same turn, keeping terminal errors. */
function omitSupersededErrorAssistants(messages: readonly AgentMessage[]): AgentMessage[] {
	const result: AgentMessage[] = [];
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]!;
		if (message.role === "assistant" && message.stopReason === "error") {
			let superseded = false;
			for (let next = index + 1; next < messages.length; next++) {
				const candidate = messages[next]!;
				if (candidate.role === "user") break;
				if (candidate.role === "assistant") {
					superseded = true;
					break;
				}
			}
			if (superseded) continue;
		}
		result.push(message);
	}
	return result;
}

function carriesSystemMessage(entry: EntryRecord): boolean {
	const isSystem = (message: Message) => message.role === "system";
	return (
		(entry.model?.some(isSystem) ?? false) ||
		(entry.edits?.some((edit) => edit.action === "replace" && edit.messages.some(isSystem)) ?? false)
	);
}

function findBaselineSystemMessage(
	head: (EntryRecord & { readonly head: EntryId }) | undefined,
	entries: readonly EntryRecord[],
): Message | null | undefined {
	for (const entry of entries) {
		if (head !== undefined && entry.id <= head.id) continue;
		if (SystemEntry.is(entry)) return entry.model?.find((message) => message.role === "system") ?? null;
		if (head === undefined && carriesSystemMessage(entry)) return null;
	}
	return undefined;
}

function positionSystemBaseline(messages: AgentMessage[], baseline: Message | null | undefined): AgentMessage[] {
	const index = messages.findIndex((message) => message.role === "system");
	if (index <= 0) return messages;
	const system = messages[index]!;
	if (system !== baseline && messages.slice(0, index).some((message) => message.role !== "user")) {
		return messages;
	}
	// The native baseline may commit after the first user input. Move it before that input,
	// not across passive custom messages already recorded when the operator sent the prompt.
	let start = 0;
	while (start < index && messages[start]!.role === "custom") start++;
	if (start === index) return messages;
	return [...messages.slice(0, start), system, ...messages.slice(start, index), ...messages.slice(index + 1)];
}

function orderCommittedToolResults(messages: readonly AgentMessage[]): AgentMessage[] {
	const consumed = new Set<number>();
	const ordered: AgentMessage[] = [];
	for (let index = 0; index < messages.length; index++) {
		if (consumed.has(index)) continue;
		const message = messages[index]!;
		ordered.push(message);
		if (message.role !== "assistant") continue;
		const calls = message.content.filter((content): content is ToolCall => content.type === "toolCall");
		if (calls.length === 0) continue;
		const results = new Map<string, number>();
		for (let next = index + 1; next < messages.length && messages[next]!.role !== "assistant"; next++) {
			const candidate = messages[next]!;
			if (candidate.role === "toolResult" && !results.has(candidate.toolCallId)) {
				results.set(candidate.toolCallId, next);
			}
		}
		for (const call of calls) {
			const resultIndex = results.get(call.id);
			if (resultIndex !== undefined) {
				consumed.add(resultIndex);
				ordered.push(messages[resultIndex]!);
			}
		}
	}
	return ordered;
}

function live(view: ConversationView | undefined): Readonly<LiveState> | undefined {
	return view?.docs[LiveDoc.definition.kind] as Readonly<LiveState> | undefined;
}

/** Durable can end one run and start another from follow-up in the same commit. Tool rounds retain `first`. */
export function runTransition({ previous, current }: MirrorUpdate) {
	const before = live(previous)?.run;
	const after = live(current)?.run;
	const replaced = before?.first !== undefined && after?.first !== undefined && before.first !== after.first;
	return {
		started: after !== undefined && (before === undefined || replaced),
		ended: before !== undefined && (after === undefined || replaced),
		replaced,
	};
}

/** Session-owned retry tracking bridged into durable mirror event publishing. */
export interface DurableRetryControl {
	/** Current retry policy used to report exact maxAttempts and delayMs. */
	getRetryPolicy(): { enabled: boolean; maxRetries: number; baseDelayMs: number; maxAgentDelayMs: number };
	/** Attempt count of the active retry cycle (0 when no retry has been scheduled). */
	readonly activeAttempt: number;
	/** Whether retry for `taskId` has already been cancelled by `abortRetry()` or `abort()`. */
	isCancelled(taskId: TaskId | undefined): boolean;
	/** Record that retry `attempt` has started, immediately before `auto_retry_start` fires. */
	onRetryStart(attempt: number): void;
	/** Clear active retry tracking after `auto_retry_end` is decided. */
	onRetryEnd(): void;
}

function runMessages(update: MirrorUpdate): AgentMessage[] {
	const first = live(update.previous)?.run?.first ?? live(update.current)?.run?.first;
	const nextFirst = runTransition(update).replaced ? live(update.current)?.run?.first : undefined;
	return update.current.entries
		.filter(
			(entry) => (first === undefined || entry.id >= first) && (nextFirst === undefined || entry.id < nextFirst),
		)
		.flatMap((entry) => entry.model ?? []);
}

/** Report the end of the previous run, including errors without an assistant transcript entry. */
export function publishRunEnd(update: MirrorUpdate, emit: AgentSessionEventListener, retry?: DurableRetryControl) {
	const failure = live(update.current)?.runFailure;
	const messages = runMessages(update);
	emit({ type: "agent_end", messages, willRetry: false, ...(failure ? { failure } : {}) });
	if (retry && retry.activeAttempt > 0) {
		const attempt = retry.activeAttempt;
		retry.onRetryEnd();
		emit({
			type: "auto_retry_end",
			success: false,
			attempt,
			finalError: failure?.reason === "aborted" ? "Retry cancelled" : failure?.detail || "Unknown error",
		});
	}
	emit({ type: "agent_settled", aborted: failure?.reason === "aborted" });
}

/** Publish presentation events without performing I/O, awaiting listeners, or retaining another view. */
export function publishMirrorAdvance(
	update: MirrorUpdate,
	emit: AgentSessionEventListener,
	queues: Pick<Extract<AgentSessionEvent, { type: "queue_update" }>, "steering" | "followUp">,
	retry?: DurableRetryControl,
	liveAssistantStarted = false,
	suppressEntryPresentation = false,
	turnActive = false,
) {
	const { previous, current } = update;
	const before = live(previous);
	const after = live(current);
	const { started, ended, replaced } = runTransition(update);
	let turnOpen = turnActive;
	const taskId = after?.run?.taskId ?? before?.run?.taskId;
	const previousInbox = previous?.docs[InboxDoc.definition.kind] as InboxState | undefined;
	const nextInbox = current.docs[InboxDoc.definition.kind] as InboxState | undefined;
	if (previousInbox !== nextInbox) emit({ type: "queue_update", ...queues });
	if (started && !replaced) {
		emit({ type: "agent_start" });
		emit({ type: "turn_start" });
		turnOpen = true;
	}

	const previousId = previous?.entries.at(-1)?.id ?? previous?.before ?? -1;
	const previousPartial = before?.generation?.message;
	const partial = after?.generation?.message;
	const added = current.entries.filter(({ id }) => id > previousId);
	const nextFirst = replaced ? after?.run?.first : undefined;
	const calls = current.entries
		.flatMap((entry) => entry.model ?? [])
		.flatMap((message) =>
			message.role === "assistant" ? message.content.filter((block) => block.type === "toolCall") : [],
		);
	const previousSlots = [...(before?.tools ?? []), ...(before?.nestedTools ?? [])];
	const slots = [
		...(after?.tools ?? []).map((slot) => ({
			...slot,
			args: calls.findLast((call) => call.id === slot.callId)?.arguments,
			parentToolCallId: undefined,
		})),
		...(after?.nestedTools ?? []).map((slot) => ({
			...slot,
			args: slot.arguments,
			parentToolCallId: slot.parentCallId,
			entry: undefined,
		})),
	];
	let toolSlotsEmitted = false;
	const emitToolSlots = () => {
		if (toolSlotsEmitted) return;
		toolSlotsEmitted = true;
		for (const slot of slots) {
			const old = previousSlots.find(
				(previous) => previous.callId === slot.callId && previous.taskId === slot.taskId,
			);
			const fields = {
				toolCallId: slot.callId,
				toolName: slot.name,
				...(slot.parentToolCallId ? { parentToolCallId: slot.parentToolCallId } : {}),
			};
			const unstarted = old === undefined || old.status === "pending" || old.status === "sleeping";
			// A call that ends without running (rejected at preflight, aborted while pending or parked) gets its start too:
			// the pre-flip loop emitted a start for every call of the round before preparing it (agent-loop.ts:603).
			if ((slot.status === "running" || slot.status === "done") && unstarted) {
				emit({ type: "tool_execution_start", ...fields, args: slot.args ?? {} });
			}
			if (slot.status === "running" && (slot.output !== old?.output || slot.details !== old?.details)) {
				emit({
					type: "tool_execution_update",
					...fields,
					args: slot.args ?? {},
					partialResult: { content: [{ type: "text", text: slot.output ?? "" }], details: slot.details },
				});
			}
			if (slot.status === "done" && old?.status !== "done") {
				const result = current.entries
					.find((entry) => entry.id === slot.entry)
					?.model?.find((message): message is ToolResultMessage => message.role === "toolResult");
				emit({
					type: "tool_execution_end",
					...fields,
					result,
					isError: result?.isError ?? slot.entry === undefined,
				});
			}
		}
	};
	const publish = (
		entries: typeof added,
		activePartial: AssistantMessage | undefined,
		preStartedAssistant: boolean,
	) => {
		let consumedPreStart = false;
		for (const entry of entries) {
			for (const message of projectEntryMessages(entry)) {
				// User bash results never emit message events; the caller of executeBash presents them.
				if (message.role === "bashExecution") continue;
				if (message.role === "toolResult") emitToolSlots();
				const assistantAlreadyStarted = activePartial !== undefined || (preStartedAssistant && !consumedPreStart);
				if (message.role === "assistant") consumedPreStart = true;
				if (message.role === "assistant" && !assistantAlreadyStarted) {
					if (!turnOpen) {
						emit({ type: "turn_start" });
						turnOpen = true;
					}
				}
				if (message.role !== "assistant" || !assistantAlreadyStarted) emit({ type: "message_start", message });
				emit({ type: "message_end", message });
				if (message.role === "assistant" && message.stopReason !== "error" && retry && retry.activeAttempt > 0) {
					const attempt = retry.activeAttempt;
					retry.onRetryEnd();
					emit({ type: "auto_retry_end", success: true, attempt });
				}
				if (message.role === "assistant" && message.stopReason !== "toolUse" && !isTruncatedToolRound(message)) {
					emit({ type: "turn_end", message, toolResults: [] });
					turnOpen = false;
				}
			}
		}
	};
	publish(
		suppressEntryPresentation ? [] : nextFirst === undefined ? added : added.filter(({ id }) => id < nextFirst),
		previousPartial,
		liveAssistantStarted,
	);
	// Tool calls may settle in a commit without a tool-result entry in the same view.
	emitToolSlots();
	if (before?.tools?.length && !after?.tools?.length) {
		const messages = current.entries.flatMap((entry) => entry.model ?? []);
		const ids = new Set(before.tools.map((slot) => slot.callId));
		// The round's assistant: a `toolUse` response, or a truncated one whose calls were rejected.
		const message = messages.findLast(
			(message) =>
				message.role === "assistant" &&
				message.content.some((block) => block.type === "toolCall" && ids.has(block.id)),
		);
		if (message) {
			emit({
				type: "turn_end",
				message,
				toolResults: messages.filter(
					(item): item is ToolResultMessage => item.role === "toolResult" && ids.has(item.toolCallId),
				),
			});
			turnOpen = false;
		}
	}

	if (ended && !replaced) emit({ type: "conversation_update" });
	if (ended) publishRunEnd(update, emit, retry);
	const retryState =
		!ended &&
		after?.generation?.retry !== undefined &&
		(before?.generation?.retry === undefined || before.generation.attempt !== after.generation.attempt)
			? { attempt: after.generation.attempt, error: after.generation.retry.error }
			: undefined;
	if (retryState && retry && !retry.isCancelled(taskId)) {
		emit({ type: "agent_end", messages: runMessages(update), willRetry: true });
		if (!retry.isCancelled(taskId)) {
			const policy = retry.getRetryPolicy();
			const delayMs = retryDelayMs(policy, retryState.attempt);
			retry.onRetryStart(retryState.attempt);
			emit({
				type: "auto_retry_start",
				attempt: retryState.attempt,
				maxAttempts: policy.maxRetries,
				delayMs,
				errorMessage: retryState.error || "Unknown error",
			});
		}
	}
	if (replaced) {
		emit({ type: "agent_start" });
		emit({ type: "turn_start" });
		turnOpen = true;
		publish(
			added.filter(({ id }) => id >= nextFirst!),
			undefined,
			false,
		);
	}
	if (partial && partial !== previousPartial && !liveAssistantStarted) {
		if (!previousPartial || replaced) {
			if (!turnOpen) {
				emit({ type: "turn_start" });
				turnOpen = true;
			}
			emit({ type: "message_start", message: partial });
		}
		const assistantMessageEvent: AssistantMessageEvent = { type: "start", partial };
		let updateEvent = assistantMessageEvent as AssistantMessageEvent;
		for (const [contentIndex, block] of partial.content.entries()) {
			if (block.type !== "text") continue;
			const old = replaced ? undefined : previousPartial?.content[contentIndex];
			const oldText = old?.type === "text" ? old.text : "";
			if (block.text !== oldText) {
				updateEvent = {
					type: "text_delta",
					partial,
					contentIndex,
					delta: block.text.startsWith(oldText) ? block.text.slice(oldText.length) : block.text,
				};
				break;
			}
		}
		emit({ type: "message_update", message: partial, assistantMessageEvent: updateEvent });
	}
	if (!ended || replaced) emit({ type: "conversation_update" });
}

export type DurableRunFailure = RunFailure;
