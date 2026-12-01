import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import type { AssistantMessage, Message, ToolResultMessage, Usage } from "@earendil-works/pi-ai/compat";
import { CompactionEntry, type EntryId, UsageDoc } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { CUSTOM_ENTRY_KIND } from "../src/core/durable/events.ts";
import { openDurableHost } from "../src/core/durable/host.ts";
import {
	COMPACTION_SUMMARY_PREFIX,
	COMPACTION_SUMMARY_SUFFIX,
	convertToLlm,
	createBranchSummaryMessage,
} from "../src/core/messages.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { combineUsage, getUsageCostBreakdown } from "../src/core/usage-totals.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { fauxModel } from "./test-harness.ts";
import { createDurableAgentSession } from "./utilities/durable-agent-session.ts";
import { createTestResourceLoader } from "./utilities.ts";

const model = { ...fauxModel, provider: "anthropic", contextWindow: 200_000, reasoning: true };

function createUsage(totalTokens: number): Usage {
	return {
		input: totalTokens,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens,
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		},
	};
}

function createAssistantMessage(text: string, totalTokens: number, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: createUsage(totalTokens),
		stopReason: "stop",
		timestamp,
	};
}

function createUserMessage(text: string, timestamp: number) {
	return {
		role: "user" as const,
		content: text,
		timestamp,
	};
}

function createToolResultMessage(usage: Usage): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "tool-call-1",
		toolName: "test_tool",
		content: [{ type: "text", text: "tool result" }],
		usage,
		isError: false,
		timestamp: 1,
	};
}

async function createSession() {
	const cwd = process.cwd();
	const settingsManager = SettingsManager.inMemory();
	const sessionManager = SessionManager.inMemory(cwd);
	const modelRuntime = getModelRuntime(await createInMemoryModelRegistry(AuthStorage.inMemory()));
	const durable = await openDurableHost({
		cwd,
		model,
		modelRuntime,
		settingsManager,
		thinkingLevel: "high",
		codemode: false,
		storage: new MemoryStorage(),
	});
	if (!durable) throw new Error("expected durable stats host");
	const session = createDurableAgentSession({
		durable,
		sessionManager,
		settingsManager,
		cwd,
		modelRuntime,
		resourceLoader: createTestResourceLoader(),
	});
	const conversation = durable.conversation;
	return {
		session,
		sessionManager,
		// Seed the native entry and its accounting together, as durable does for a completed response.
		appendMessage(message: Message) {
			return conversation.commit(async (tx) => {
				const entry = await tx.appendEntry(conversation.id, {
					kind: `pi.fixture.${message.role}`,
					model: [message],
				});
				if ((message.role === "assistant" || message.role === "toolResult") && message.usage) {
					const bucket = message.role === "assistant" ? "models" : "tools";
					const key = message.role === "assistant" ? `${message.provider}/${message.model}` : message.toolName;
					const totals = (await tx.doc(UsageDoc, conversation.id))[bucket];
					const previous = totals[key];
					const usage = message.usage;
					totals[key] = previous ? combineUsage(previous, usage) : usage;
				}
				return entry.id;
			}, BACKGROUND_CONTEXT);
		},
		appendCompaction(firstKept: EntryId, usage?: Usage) {
			return conversation.commit(async (tx) => {
				await tx.appendEntry(conversation.id, {
					kind: CompactionEntry.kind,
					data: { reason: "manual" },
					head: firstKept,
					model: [createUserMessage(`${COMPACTION_SUMMARY_PREFIX}summary${COMPACTION_SUMMARY_SUFFIX}`, 0)],
				});
				if (usage) (await tx.doc(UsageDoc, conversation.id)).models[`${model.provider}/${model.id}`] = usage;
			}, BACKGROUND_CONTEXT);
		},
		appendBranchSummary(usage: Usage) {
			return conversation.commit(async (tx) => {
				const message = createBranchSummaryMessage("summary", "other-branch", new Date(0).toISOString());
				await tx.appendEntry(conversation.id, {
					kind: CUSTOM_ENTRY_KIND,
					data: copyJson(message, { omitUndefinedProperties: true }),
					model: convertToLlm([message]),
				});
				(await tx.doc(UsageDoc, conversation.id)).tools["coding-agent.session_before_tree"] = usage;
			}, BACKGROUND_CONTEXT);
		},
	};
}

describe("AgentSession.getSessionStats", () => {
	it("exposes the current context usage alongside token totals", async () => {
		const { session, appendMessage } = await createSession();

		try {
			await appendMessage(createUserMessage("hello", 1));
			await appendMessage(createAssistantMessage("hi", 200, 2));

			const stats = await session.getSessionStats();
			expect(stats.contextUsage).toEqual(await session.getContextUsage());
			expect(stats.contextUsage?.tokens).toBe(200);
			expect(stats.contextUsage?.contextWindow).toBe(model.contextWindow);
			expect(stats.contextUsage?.percent).toBe((200 / model.contextWindow) * 100);
		} finally {
			session.dispose();
			await session.waitForDisposed();
		}
	});

	it("reports unknown current context usage immediately after compaction", async () => {
		const { session, appendMessage, appendCompaction } = await createSession();

		try {
			await appendMessage(createUserMessage("first", 1));
			await appendMessage(createAssistantMessage("response1", 180_000, 2));
			const keptUserId = await appendMessage(createUserMessage("second", 3));
			await appendMessage(createAssistantMessage("response2", 195_000, 4));
			await appendCompaction(keptUserId);
			await appendMessage(createUserMessage("third", 5));

			const stats = await session.getSessionStats();
			// Totals cover ALL entries, including history compacted away (180k + 195k).
			expect(stats.tokens.input).toBe(375_000);
			expect(stats.contextUsage).toBeDefined();
			expect(stats.contextUsage?.tokens).toBeNull();
			expect(stats.contextUsage?.percent).toBeNull();
		} finally {
			session.dispose();
			await session.waitForDisposed();
		}
	});

	it("uses post-compaction usage for current context instead of stale kept usage", async () => {
		const { session, appendMessage, appendCompaction } = await createSession();

		try {
			await appendMessage(createUserMessage("first", 1));
			await appendMessage(createAssistantMessage("response1", 180_000, 2));
			const keptUserId = await appendMessage(createUserMessage("second", 3));
			await appendMessage(createAssistantMessage("response2", 195_000, 4));
			await appendCompaction(keptUserId);
			await appendMessage(createUserMessage("third", 5));
			await appendMessage(createAssistantMessage("response3", 25_000, 6));

			const stats = await session.getSessionStats();
			// Totals cover ALL entries, including history compacted away (180k + 195k + 25k).
			expect(stats.tokens.input).toBe(400_000);
			expect(stats.contextUsage).toBeDefined();
			expect(stats.contextUsage?.tokens).toBe(25_000);
			expect(stats.contextUsage?.percent).toBe((25_000 / model.contextWindow) * 100);
		} finally {
			session.dispose();
			await session.waitForDisposed();
		}
	});

	it("includes branch summary usage in session totals", async () => {
		const { session, appendBranchSummary } = await createSession();

		try {
			await appendBranchSummary({
				input: 10,
				output: 20,
				cacheRead: 30,
				cacheWrite: 40,
				totalTokens: 100,
				cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
			});

			const stats = await session.getSessionStats();
			expect(stats.tokens).toEqual({ input: 10, output: 20, cacheRead: 30, cacheWrite: 40, total: 100 });
			expect(stats.cost).toBe(1);
		} finally {
			session.dispose();
			await session.waitForDisposed();
		}
	});

	it("includes compaction usage in session totals", async () => {
		const { session, appendMessage, appendCompaction } = await createSession();

		try {
			const firstKeptEntryId = await appendMessage(createUserMessage("hello", 1));
			await appendCompaction(firstKeptEntryId, {
				input: 10,
				output: 20,
				cacheRead: 30,
				cacheWrite: 40,
				totalTokens: 100,
				cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
			});

			const stats = await session.getSessionStats();
			expect(stats.tokens).toEqual({ input: 10, output: 20, cacheRead: 30, cacheWrite: 40, total: 100 });
			expect(stats.cost).toBe(1);
		} finally {
			session.dispose();
			await session.waitForDisposed();
		}
	});

	it("includes cache-warming usage exactly once without adding messages", async () => {
		const { session, sessionManager } = await createSession();

		try {
			sessionManager.appendUsage(
				"cache_warm",
				"anthropic",
				model.id,
				{
					input: 2,
					output: 1,
					cacheRead: 97,
					cacheWrite: 0,
					totalTokens: 100,
					cost: { input: 0.001, output: 0.002, cacheRead: 0.007, cacheWrite: 0, total: 0.01 },
				},
				"extension override",
			);

			const [entry] = sessionManager.getEntries();
			expect(entry).toMatchObject({ type: "usage", kind: "cache_warm", note: "extension override" });
			const stats = await session.getSessionStats();
			expect(stats.tokens).toEqual({ input: 2, output: 1, cacheRead: 97, cacheWrite: 0, total: 100 });
			expect(stats.totalMessages).toBe(0);
			expect(await session.getMessages()).toEqual([]);
			expect(getUsageCostBreakdown(sessionManager.getEntries())).toEqual([
				{ key: `anthropic/${model.id}`, cost: 0.01, tokens: 100 },
			]);
		} finally {
			session.dispose();
			await session.waitForDisposed();
		}
	});

	it("includes tool result usage in session totals", async () => {
		const { session, appendMessage } = await createSession();

		try {
			await appendMessage(
				createToolResultMessage({
					input: 10,
					output: 20,
					cacheRead: 30,
					cacheWrite: 40,
					totalTokens: 100,
					cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
				}),
			);

			const stats = await session.getSessionStats();
			expect(stats.tokens).toEqual({ input: 10, output: 20, cacheRead: 30, cacheWrite: 40, total: 100 });
			expect(stats.cost).toBe(1);
		} finally {
			session.dispose();
			await session.waitForDisposed();
		}
	});

	it("groups tool and summary usage separately from model-attributed usage", () => {
		const sessionManager = SessionManager.inMemory();
		const rootId = sessionManager.appendMessage(createUserMessage("hello", 1));
		sessionManager.appendMessage({
			...createAssistantMessage("response", 100, 2),
			usage: { ...createUsage(100), cost: { ...createUsage(100).cost, total: 0.5 } },
		});
		sessionManager.appendMessage(
			createToolResultMessage({ ...createUsage(100), cost: { ...createUsage(100).cost, total: 1 } }),
		);
		sessionManager.appendCompaction("summary", rootId, 100, undefined, false, {
			...createUsage(100),
			cost: { ...createUsage(100).cost, total: 2 },
		});
		sessionManager.branchWithSummary(null, "branch summary", undefined, false, {
			...createUsage(100),
			cost: { ...createUsage(100).cost, total: 3 },
		});

		expect(getUsageCostBreakdown(sessionManager.getEntries())).toEqual([
			{ key: "Tools/summaries", cost: 6, tokens: 300 },
			{ key: `${model.provider}/${model.id}`, cost: 0.5, tokens: 100 },
		]);
	});

	it("ignores zero-usage messages when checking for post-compaction context usage", async () => {
		const { session, appendMessage, appendCompaction } = await createSession();

		try {
			await appendMessage(createUserMessage("first", 1));
			await appendMessage(createAssistantMessage("response1", 180_000, 2));
			const keptUserId = await appendMessage(createUserMessage("second", 3));
			await appendMessage(createAssistantMessage("response2", 195_000, 4));
			await appendCompaction(keptUserId);
			await appendMessage(createUserMessage("third", 5));
			await appendMessage(createAssistantMessage("response3", 25_000, 6));
			await appendMessage(createUserMessage("continue", 7));
			await appendMessage(createAssistantMessage("partial", 0, 8));

			const stats = await session.getSessionStats();
			expect(stats.contextUsage).toBeDefined();
			expect(stats.contextUsage?.tokens).not.toBeNull();
			expect(stats.contextUsage?.tokens ?? 0).toBeGreaterThan(25_000);
		} finally {
			session.dispose();
			await session.waitForDisposed();
		}
	});
});
