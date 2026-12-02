import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
/**
 * Tests for AgentSession concurrent prompt guard.
 */

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type ImageContent,
	type TextContent,
} from "@earendil-works/pi-ai/compat";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { openDurableHost } from "../src/core/durable/host.ts";
import type { ExtensionRunner } from "../src/core/extensions/index.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createToolDefinitionFromAgentTool } from "../src/core/tools/tool-definition-wrapper.ts";
import { fauxModel } from "./test-harness.ts";
import { createDurableAgentSession } from "./utilities/durable-agent-session.ts";
import { createDurableSession } from "./utilities/durable-session.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

function createAssistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: fauxModel.api,
		provider: fauxModel.provider,
		model: fauxModel.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

describe("AgentSession concurrent prompt guard", () => {
	let session: AgentSession;
	let tempDir: string;

	beforeEach(async () => {
		tempDir = join(tmpdir(), `pi-concurrent-test-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(async () => {
		delete (globalThis as typeof globalThis & { testExtensionApi?: unknown }).testExtensionApi;
		delete (globalThis as typeof globalThis & { testCommandRuns?: unknown }).testCommandRuns;
		if (session) {
			session.dispose();
			await session.waitForDisposed();
		}
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true });
		}
	});

	async function createStreamingSession() {
		const target = await createDurableSession({ tools: [], codemode: false });
		const gate = Promise.withResolvers<void>();
		target.faux.setResponses([
			async () => {
				await gate.promise;
				return fauxAssistantMessage("First answer");
			},
			fauxAssistantMessage("Queued answer"),
		]);
		return { ...target, release: gate.resolve };
	}

	// A fixed sleep is not enough under full-suite load; wait until the first prompt is streaming.
	async function waitForStreaming(timeoutMs = 5000): Promise<void> {
		const startedAt = Date.now();
		while (!session.isStreaming) {
			if (Date.now() - startedAt > timeoutMs) throw new Error("Timed out waiting for streaming");
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
	}

	// Keep the original baseline name; the 2a ruling explicitly replaces its old assertion.
	it("should throw when prompt() called while streaming", async () => {
		const target = await createDurableSession({ tools: [], codemode: false });
		const first = Promise.withResolvers<void>();
		let turns = 0;
		let turnsBeforeFollowUp: number | undefined;
		target.session.subscribe((event) => {
			if (event.type === "turn_end") turns++;
		});
		target.faux.setResponses([
			async () => {
				await first.promise;
				return fauxAssistantMessage("First answer");
			},
			() => {
				turnsBeforeFollowUp = turns;
				return fauxAssistantMessage("Second answer");
			},
		]);
		try {
			expect(await target.session.prompt("First message")).toBe("started");
			expect(target.session.isStreaming).toBe(true);
			// A bare prompt during a run is a caller error: it must say so rather than leave the answer in the wrong turn.
			await expect(target.session.prompt("Second message")).rejects.toThrow(
				"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
			);
			expect(target.session.isStreaming).toBe(true);
			expect(target.session.getFollowUpMessages()).toEqual([]);
			expect(await target.session.prompt("Second message", { streamingBehavior: "followUp" })).toBe("queued");
			expect(target.session.isStreaming).toBe(true);
			expect(target.session.getSteeringMessages()).not.toContain("Second message");
			expect(target.session.getFollowUpMessages()).toEqual(["Second message"]);
			first.resolve();
			await target.session.waitForIdle();
			expect(turnsBeforeFollowUp).toBe(1);
			expect(turns).toBe(turnsBeforeFollowUp! + 1);
			expect(await target.session.getMessages()).toContainEqual(
				expect.objectContaining({ role: "user", content: [{ type: "text", text: "Second message" }] }),
			);
		} finally {
			first.resolve();
			await target.dispose();
		}
	});

	it("should allow steer() while streaming", async () => {
		const target = await createStreamingSession();
		try {
			await target.session.prompt("First message");
			expect(target.session.isStreaming).toBe(true);
			await expect(target.session.steer("Steering message")).resolves.toBe("queued");
			expect(target.session.pendingMessageCount).toBe(1);
		} finally {
			target.release();
			await target.session.abort();
			await target.dispose();
		}
	});

	it("should allow followUp() while streaming", async () => {
		const target = await createStreamingSession();
		try {
			await target.session.prompt("First message");
			expect(target.session.isStreaming).toBe(true);
			await expect(target.session.followUp("Follow-up message")).resolves.toBe("queued");
			expect(target.session.pendingMessageCount).toBe(1);
		} finally {
			target.release();
			await target.session.abort();
			await target.dispose();
		}
	});

	it("should queue extension-origin steering messages while streaming", async () => {
		const model = fauxModel;
		let abortSignal: AbortSignal | undefined;
		let sawSteeringMessage = false;
		let lastInputSource: string | undefined;
		const initialResponse = Promise.withResolvers<void>();
		const steeringDelivered = Promise.withResolvers<void>();
		const queueEvents: Array<{ steering: readonly string[]; followUp: readonly string[] }> = [];

		const streamFn = (
			_model: unknown,
			context: { messages: Array<{ role: string; content: unknown }> },
			options?: { signal?: AbortSignal },
		) => {
			abortSignal = options?.signal;
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const userTexts = context.messages
					.filter((message) => message.role === "user")
					.map((message) => {
						if (typeof message.content === "string") {
							return message.content;
						}
						return (message.content as unknown[])
							.filter((part): part is TextContent | ImageContent => typeof part === "object" && part !== null)
							.filter((part): part is TextContent => part.type === "text")
							.map((part) => part.text)
							.join("\n");
					});

				if (userTexts.includes("Steer from extension")) {
					sawSteeringMessage = true;
					steeringDelivered.resolve();
					stream.push({ type: "start", partial: createAssistantMessage("") });
					stream.push({ type: "done", reason: "stop", message: createAssistantMessage("Steered") });
					return;
				}

				stream.push({ type: "start", partial: createAssistantMessage("") });
				initialResponse.promise.then(() => {
					stream.push({ type: "done", reason: "stop", message: createAssistantMessage("First answer") });
				});
			});
			return stream;
		};

		const sessionManager = SessionManager.inMemory();
		const settingsManager = SettingsManager.create(tempDir, tempDir);
		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		const modelRegistry = await createModelRegistry(authStorage, tempDir);
		await authStorage.modify(model.provider, async () => ({ type: "api_key", key: "test-key" }));
		modelRegistry.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			apiKey: "test-key",
			api: model.api,
			streamSimple: streamFn,
			models: [
				{
					id: model.id,
					name: model.name,
					api: model.api,
					reasoning: model.reasoning,
					input: model.input,
					cost: model.cost,
					contextWindow: model.contextWindow,
					maxTokens: model.maxTokens,
					baseUrl: model.baseUrl,
				},
			],
		});

		const extensionsResult = await createTestExtensionsResult([
			(pi) => {
				(globalThis as typeof globalThis & { testExtensionApi?: unknown }).testExtensionApi = pi;
			},
			(pi) => {
				pi.on("input", async (event) => {
					lastInputSource = event.source;
				});
			},
		]);

		const modelRuntime = getModelRuntime(modelRegistry);
		const extensionRunnerRef: { current?: ExtensionRunner } = {};
		const durable = await openDurableHost({
			modelRuntime,
			settingsManager,
			model,
			cwd: tempDir,
			toolDefinitions: [],
			codemode: false,
			createToolContext: () => extensionRunnerRef.current?.createContext(),
			storage: new MemoryStorage(),
		});

		session = createDurableAgentSession({
			sessionManager,
			settingsManager,
			cwd: tempDir,
			modelRuntime,
			resourceLoader: createTestResourceLoader({ extensionsResult }),
			extensionRunnerRef,
			durable,
		});
		session.subscribe((event) => {
			if (event.type === "queue_update") {
				queueEvents.push({ steering: event.steering, followUp: event.followUp });
			}
		});

		expect(await session.prompt("First message")).toBe("started");
		await waitForStreaming();
		expect(session.isStreaming).toBe(true);

		const pi = (
			globalThis as typeof globalThis & {
				testExtensionApi?: {
					sendUserMessage: (content: string, options?: { deliverAs?: "steer" | "followUp" }) => void;
				};
			}
		).testExtensionApi;
		expect(pi).toBeDefined();

		pi!.sendUserMessage("Steer from extension", { deliverAs: "steer" });
		await new Promise((resolve) => setTimeout(resolve, 25));

		expect(session.pendingMessageCount).toBe(1);
		expect(session.getSteeringMessages()).toContain("Steer from extension");
		expect(lastInputSource).toBe("extension");
		expect(queueEvents.some((event) => event.steering.includes("Steer from extension"))).toBe(true);

		// Abort cancels queued input; let the current turn finish and await steering delivery first.
		initialResponse.resolve();
		await steeringDelivered.promise;
		expect(sawSteeringMessage).toBe(true);
		await session.waitForIdle();
		await session.abort();
	});

	it("should allow prompt() after previous completes", async () => {
		// Create session with a stream that completes immediately
		const model = fauxModel;
		const streamFn = () => {
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: createAssistantMessage("") });
				stream.push({ type: "done", reason: "stop", message: createAssistantMessage("Done") });
			});
			return stream;
		};
		const sessionManager = SessionManager.inMemory();
		const settingsManager = SettingsManager.create(tempDir, tempDir);
		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		const modelRegistry = await createModelRegistry(authStorage, tempDir);
		await authStorage.modify(model.provider, async () => ({ type: "api_key", key: "test-key" }));
		modelRegistry.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			apiKey: "test-key",
			api: model.api,
			streamSimple: streamFn,
			models: [
				{
					id: model.id,
					name: model.name,
					api: model.api,
					reasoning: model.reasoning,
					input: model.input,
					cost: model.cost,
					contextWindow: model.contextWindow,
					maxTokens: model.maxTokens,
					baseUrl: model.baseUrl,
				},
			],
		});

		const modelRuntime = getModelRuntime(modelRegistry);
		const durable = await openDurableHost({
			modelRuntime,
			settingsManager,
			model,
			cwd: tempDir,
			toolDefinitions: [],
			codemode: false,
			storage: new MemoryStorage(),
		});

		session = createDurableAgentSession({
			sessionManager,
			settingsManager,
			cwd: tempDir,
			modelRuntime,
			resourceLoader: createTestResourceLoader(),
			durable,
		});

		// First prompt completes
		await session.prompt("First message");
		await session.waitForIdle();

		// Should not be streaming anymore
		expect(session.isStreaming).toBe(false);

		// Second prompt should work
		await expect(session.prompt("Second message")).resolves.toBe("started");
		await session.waitForIdle();
	});

	it("should wait for queued agent events before emitting tool_call", async () => {
		const model = fauxModel;
		const tool = {
			name: "dummy",
			description: "Dummy tool",
			label: "dummy",
			parameters: Type.Object({ q: Type.String() }),
			execute: async (_toolCallId: string, params: unknown) => {
				const q =
					typeof params === "object" && params !== null && "q" in params
						? String((params as { q: unknown }).q)
						: "";
				return {
					content: [{ type: "text" as const, text: `result:${q}` }],
					details: {},
				};
			},
		};

		const streamFn = (_model: unknown, context: { messages: Array<{ role: string }> }) => {
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const toolResultCount = context.messages.filter((message) => message.role === "toolResult").length;
				if (toolResultCount > 0) {
					const message: AssistantMessage = {
						role: "assistant",
						content: [{ type: "text", text: "done" }],
						api: fauxModel.api,
						provider: fauxModel.provider,
						model: fauxModel.id,
						usage: {
							input: 1,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: Date.now(),
					};
					stream.push({ type: "start", partial: { ...message, content: [] } });
					stream.push({ type: "done", reason: "stop", message });
					return;
				}

				const message: AssistantMessage = {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "toolu_1", name: "dummy", arguments: { q: "x" } },
						{ type: "toolCall", id: "toolu_2", name: "dummy", arguments: { q: "y" } },
					],
					api: fauxModel.api,
					provider: fauxModel.provider,
					model: fauxModel.id,
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: Date.now(),
				};

				stream.push({ type: "start", partial: { ...message, content: [] } });
				stream.push({ type: "done", reason: "toolUse", message });
			});
			return stream;
		};

		const sessionManager = SessionManager.inMemory();
		const settingsManager = SettingsManager.create(tempDir, tempDir);
		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		const modelRegistry = await createModelRegistry(authStorage, tempDir);
		await authStorage.modify(model.provider, async () => ({ type: "api_key", key: "test-key" }));
		modelRegistry.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			apiKey: "test-key",
			api: model.api,
			streamSimple: streamFn,
			models: [
				{
					id: model.id,
					name: model.name,
					api: model.api,
					reasoning: model.reasoning,
					input: model.input,
					cost: model.cost,
					contextWindow: model.contextWindow,
					maxTokens: model.maxTokens,
					baseUrl: model.baseUrl,
				},
			],
		});

		const modelRuntime = getModelRuntime(modelRegistry);
		const durable = await openDurableHost({
			modelRuntime,
			settingsManager,
			model,
			cwd: tempDir,
			toolDefinitions: [createToolDefinitionFromAgentTool(tool)],
			codemode: false,
			storage: new MemoryStorage(),
		});

		const snapshots: string[][] = [];
		const extensionsResult = await createTestExtensionsResult([
			(pi) => {
				pi.on("tool_call", async () => {
					snapshots.push((await session.getMessages()).map((message) => message.role));
				});
			},
		]);
		session = createDurableAgentSession({
			sessionManager,
			settingsManager,
			cwd: tempDir,
			modelRuntime,
			resourceLoader: createTestResourceLoader({ extensionsResult }),
			baseToolsOverride: { dummy: tool },
			durable,
		});

		await session.prompt("hi");
		await session.waitForIdle();

		expect(snapshots).toEqual([
			["system", "user", "assistant"],
			["system", "user", "assistant"],
		]);
	});

	it("should persist message_end events in order with slow extension handlers", async () => {
		const model = fauxModel;
		const tool = {
			name: "dummy",
			description: "Dummy tool",
			label: "dummy",
			parameters: Type.Object({ q: Type.String() }),
			execute: async (_toolCallId: string, params: unknown) => {
				const q =
					typeof params === "object" && params !== null && "q" in params
						? String((params as { q: unknown }).q)
						: "";
				return {
					content: [{ type: "text" as const, text: `result:${q}` }],
					details: {},
				};
			},
		};

		const streamFn = (_model: unknown, context: { messages: Array<{ role: string }> }) => {
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const hasToolResult = context.messages.some((message) => message.role === "toolResult");

				if (hasToolResult) {
					const message: AssistantMessage = {
						role: "assistant",
						content: [{ type: "text", text: "done" }],
						api: fauxModel.api,
						provider: fauxModel.provider,
						model: fauxModel.id,
						usage: {
							input: 1,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: Date.now(),
					};
					stream.push({ type: "start", partial: { ...message, content: [] } });
					stream.push({ type: "done", reason: "stop", message });
					return;
				}

				const message: AssistantMessage = {
					role: "assistant",
					content: [
						{ type: "text", text: "calling tool" },
						{ type: "toolCall", id: "toolu_1", name: "dummy", arguments: { q: "x" } },
					],
					api: fauxModel.api,
					provider: fauxModel.provider,
					model: fauxModel.id,
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: Date.now(),
				};

				stream.push({ type: "start", partial: { ...message, content: [] } });
				stream.push({ type: "done", reason: "toolUse", message });
			});
			return stream;
		};

		const sessionManager = SessionManager.inMemory();
		const settingsManager = SettingsManager.create(tempDir, tempDir);
		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		const modelRegistry = await createModelRegistry(authStorage, tempDir);
		await authStorage.modify(model.provider, async () => ({ type: "api_key", key: "test-key" }));
		modelRegistry.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			apiKey: "test-key",
			api: model.api,
			streamSimple: streamFn,
			models: [
				{
					id: model.id,
					name: model.name,
					api: model.api,
					reasoning: model.reasoning,
					input: model.input,
					cost: model.cost,
					contextWindow: model.contextWindow,
					maxTokens: model.maxTokens,
					baseUrl: model.baseUrl,
				},
			],
		});

		const modelRuntime = getModelRuntime(modelRegistry);
		const durable = await openDurableHost({
			modelRuntime,
			settingsManager,
			model,
			cwd: tempDir,
			toolDefinitions: [createToolDefinitionFromAgentTool(tool)],
			codemode: false,
			storage: new MemoryStorage(),
		});

		const extensionsResult = await createTestExtensionsResult([
			(pi) => {
				pi.on("message_end", async (event) => {
					if (event.message.role === "assistant") await new Promise((resolve) => setTimeout(resolve, 40));
				});
			},
		]);
		session = createDurableAgentSession({
			sessionManager,
			settingsManager,
			cwd: tempDir,
			modelRuntime,
			resourceLoader: createTestResourceLoader({ extensionsResult }),
			baseToolsOverride: { dummy: tool },
			durable,
		});

		await session.prompt("hi");
		await session.waitForIdle();

		const messageEntries = (await session.getSessionEntries()).entries.filter((entry) => entry.type === "message");
		// Durable persists the unchanged system prompt once; the legacy loop redeclared it on the second turn.
		expect(messageEntries.map((entry) => entry.message.role)).toEqual([
			"system",
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
	});
});
