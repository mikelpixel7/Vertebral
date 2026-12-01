// Adapt durable's chosen range and committed summary to coding-agent's compaction events.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonRepresentation } from "@earendil-works/chord/json";
import {
	contentText,
	type Context as ModelContext,
	normalizeContext,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";
import {
	CompactionEntry,
	type CompactionHooks,
	type CompactionResult,
	type ContextView,
	defineDoc,
	type EntryRecord,
	type SettledTask,
} from "@earendil-works/pi-durable";
import { type CompactionPreparation, type CompactionSettings, estimateTokens } from "../compaction/index.ts";
import { createFileOps, extractFileOpsFromMessage } from "../compaction/utils.ts";
import { COMPACTION_SUMMARY_PREFIX, COMPACTION_SUMMARY_SUFFIX, type CompactionSummaryMessage } from "../messages.ts";
import type { entryIds } from "./history.ts";
import type { DurableHost } from "./host.ts";

export type CompactionMetadata = { usage: JsonRepresentation<Usage>; tokensBefore: number };

/** Result metadata keyed by native entry ID, so forks can read it without copying or recounting usage. */
export const ManualCompactionMetadata = defineDoc<{ entries: Record<string, CompactionMetadata> }>({
	kind: "coding-agent.manual-compaction-metadata",
	version: 1,
	scope: "session",
	initial: () => ({ entries: {} }),
	checkpointWhen: () => false,
});

/** Keep the standalone Markdown heading inside the native transcript delimiters; the cut and text are unchanged. */
export function manualCompactionTranscript(context: ModelContext): TranscriptContext {
	const transcript = normalizeContext(context);
	return {
		...transcript,
		messages: transcript.messages.map((message) => {
			if (message.role !== "user" || typeof message.content === "string") return message;
			const content = message.content.map((block) =>
				block.type === "text" && block.text.startsWith("<conversation>\n")
					? { ...block, text: block.text.replace("<conversation>\n", "<conversation>\n# Conversation\n") }
					: block,
			);
			return { ...message, content };
		}),
	};
}

/** The native marker stores wrapped provider text, not coding-agent's result metadata. */
export function readCompactionSummary(entry: EntryRecord) {
	if (!CompactionEntry.is(entry) || entry.head === undefined) return undefined;
	const message = entry.model?.find((item) => item.role === "user");
	if (!message) return undefined;
	const text = contentText(message.content);
	if (!text.startsWith(COMPACTION_SUMMARY_PREFIX) || !text.endsWith(COMPACTION_SUMMARY_SUFFIX)) return undefined;
	return { summary: text.slice(COMPACTION_SUMMARY_PREFIX.length, -COMPACTION_SUMMARY_SUFFIX.length), message };
}

/** Decode the native marker for the app surface without guessing from ordinary user messages. */
export function appCompactionSummary(entry: EntryRecord): CompactionSummaryMessage | undefined {
	const parsed = readCompactionSummary(entry);
	if (!parsed) return undefined;
	return { role: "compactionSummary", summary: parsed.summary, tokensBefore: 0, timestamp: parsed.message.timestamp };
}

/** Describe the native cut without proposing a second cut on the legacy index. */
export function durableCompactionPreparation(
	cut: Parameters<CompactionHooks["beforeCompact"]>[0],
	view: ContextView,
	ids: ReturnType<typeof entryIds>,
	settings: CompactionSettings,
): CompactionPreparation {
	const previous = view.head && readCompactionSummary(view.head);
	const fileOps = createFileOps();
	const messages = cut.messages.filter((message) => message.role !== "system" && message !== previous?.message);
	for (const message of messages) extractFileOpsFromMessage(message, fileOps);
	// A kept assistant can split its turn. Find the user contribution in that turn by identity,
	// without reselecting the native cut or treating the previous summary as a new turn.
	const turnStart =
		view.contributions[cut.entries.length]?.[0]?.role === "assistant"
			? messages.findLastIndex((message) => message.role === "user")
			: -1;
	return {
		firstKeptEntryId: ids.format(cut.firstKept),
		messagesToSummarize: turnStart === -1 ? messages : messages.slice(0, turnStart),
		turnPrefixMessages: turnStart === -1 ? [] : messages.slice(turnStart),
		isSplitTurn: turnStart !== -1,
		tokensBefore: view.messages.reduce((total, message) => total + estimateTokens(message), 0),
		previousSummary: previous?.summary,
		fileOps,
		settings,
	};
}

/** Resolve a terminal task to its marker, waiting for admission if it was conversation-owned. */
export async function committedCompaction(host: DurableHost, receipt: SettledTask<CompactionResult>) {
	const { outcome } = receipt.state;
	if (outcome.status === "aborted") throw new Error("Compaction cancelled");
	if (outcome.status !== "completed") {
		const message = outcome.error?.message ?? outcome.reason;
		if (message === "Summarization hit the token limit; the summary is incomplete") {
			throw new Error("Compaction failed: generation hit the token cap and the summary is incomplete");
		}
		throw new Error(message);
	}
	let id = outcome.result.entryId;
	if (outcome.result.submissionId !== undefined) {
		const submission = await host.harness.submission(outcome.result.submissionId, BACKGROUND_CONTEXT);
		const record = await submission?.wait(BACKGROUND_CONTEXT);
		if (record?.type !== "write" || record.status !== "done") {
			throw new Error(`Could not place compaction summary: ${record?.reason ?? "missing write submission"}`);
		}
		id = record.entry;
	}
	if (id === undefined) return undefined;
	const entry = (await host.conversation.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, BACKGROUND_CONTEXT))
		.items[0];
	const parsed = entry && readCompactionSummary(entry);
	if (!entry || entry.head === undefined || !parsed) throw new Error(`Missing committed compaction ${id}`);
	return { entry, firstKept: entry.head, ...parsed };
}
