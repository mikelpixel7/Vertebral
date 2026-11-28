import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Api,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getCurrentTools,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { ExtensionFactory } from "../src/core/extensions/types.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createToolSearchExtension } from "../src/extensions/tool-search/index.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

describe("P6 durable configuration writers (end-to-end provider request proof)", () => {
	const cleanups: (() => Promise<void> | void)[] = [];

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	async function createSession(
		options: {
			models?: Array<{ id: string; name?: string; reasoning?: boolean }>;
			defaultTools?: string[];
			tools?: string[];
			extensionFactories?: ExtensionFactory[];
		} = {},
	) {
		const cwd = mkdtempSync(join(tmpdir(), "pi-p6-writers-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		const faux = fauxProvider({ models: options.models });
		const modelRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			allowModelNetwork: false,
		});
		modelRuntime.registerNativeProvider(faux.provider);
		await modelRuntime.refresh({ allowNetwork: false });
		const model = faux.getModel();

		const extensionsResult = await createTestExtensionsResult(options.extensionFactories ?? [], cwd);
		const resourceLoader = createTestResourceLoader({ extensionsResult });
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model,
			modelRuntime,
			resourceLoader,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory({
				compaction: { enabled: false },
				...(options.defaultTools ? { defaultTools: options.defaultTools } : {}),
			}),
			tools: options.tools,
		});
		cleanups.push(async () => {
			session.dispose();
			await session.waitForDisposed();
		});
		return { session, faux, modelRuntime, model, cwd };
	}

	it("activates and deactivates tools in the actual served provider request", async () => {
		const { session, faux } = await createSession({ defaultTools: ["read"] });
		const servedTools: string[][] = [];
		faux.setResponses([
			(context: TranscriptContext) => {
				servedTools.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage("turn 1");
			},
			(context: TranscriptContext) => {
				servedTools.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage("turn 2");
			},
			(context: TranscriptContext) => {
				servedTools.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage("turn 3");
			},
		]);

		// Initial loadout reaches durable and the served request (no bash, no codemode).
		expect(session.getActiveToolNames()).toEqual(["read"]);
		await session.prompt("one");
		await session.waitForIdle();
		expect(servedTools[0]).toEqual(["read"]);

		// Activate grep: must appear in the next served provider request.
		session.setActiveToolsByName(["read", "grep"]);
		await session.prompt("two");
		await session.waitForIdle();
		expect(session.getActiveToolNames()).toEqual(["read", "grep"]);
		expect(servedTools[1]).toEqual(["read", "grep"]);

		// Deactivate grep: must disappear from the next served provider request.
		session.setActiveToolsByName(["read"]);
		await session.prompt("three");
		await session.waitForIdle();
		expect(session.getActiveToolNames()).toEqual(["read"]);
		expect(servedTools[2]).toEqual(["read"]);
	});

	it("delivers tool_search activation and mid-run pi.setActiveTools to the next turn request in the same run", async () => {
		const deferredExtension: ExtensionFactory = (pi) => {
			pi.registerTool({
				name: "mcp__docs__search",
				label: "Search docs",
				description: "Search product documentation",
				parameters: Type.Object({ query: Type.String() }),
				exposure: "deferred",
				execute: async (_id, params) => ({
					content: [{ type: "text", text: `found:${params.query}` }],
					details: {},
				}),
			});
			pi.registerTool({
				name: "switch_tools",
				label: "Switch tools",
				description: "Replace active tool set",
				parameters: Type.Object({}),
				execute: async () => {
					pi.setActiveTools(["after_switch"]);
					return { content: [{ type: "text", text: "switched" }], details: {} };
				},
			});
			pi.registerTool({
				name: "after_switch",
				label: "After switch",
				description: "Activated mid-run",
				parameters: Type.Object({}),
				defaultActive: false,
				execute: async () => ({ content: [{ type: "text", text: "after" }], details: {} }),
			});
		};

		const { session, faux } = await createSession({
			defaultTools: ["tool_search"],
			extensionFactories: [createToolSearchExtension(), deferredExtension],
		});
		const servedTools: string[][] = [];
		faux.setResponses([
			(context: TranscriptContext) => {
				servedTools.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage([fauxToolCall("tool_search", { query: "product documentation", limit: 1 })], {
					stopReason: "toolUse",
				});
			},
			(context: TranscriptContext) => {
				servedTools.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage([fauxToolCall("switch_tools", {})], { stopReason: "toolUse" });
			},
			(context: TranscriptContext) => {
				servedTools.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage("done");
			},
		]);

		await session.prompt("go");
		await session.waitForIdle();

		expect(servedTools[0]).toEqual(["tool_search", "switch_tools"]);
		expect(servedTools[1]).toEqual(["tool_search", "switch_tools", "mcp__docs__search"]);
		expect(servedTools[2]).toEqual(["after_switch"]);
		expect(session.getActiveToolNames()).toEqual(["after_switch"]);
	});

	it("writes setThinkingLevel and cycleModel into durable and serves them in provider requests", async () => {
		const { session, faux, modelRuntime } = await createSession({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
		});
		const observed: Array<{ modelId: string; reasoning: SimpleStreamOptions["reasoning"] }> = [];
		const origStreamSimple = modelRuntime.streamSimple.bind(modelRuntime);
		const spy = vi.spyOn(modelRuntime, "streamSimple").mockImplementation((requestModel, context, options) => {
			observed.push({ modelId: requestModel.id, reasoning: options?.reasoning });
			return origStreamSimple(requestModel, context, options);
		});
		try {
			faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);

			session.setThinkingLevel("high");
			await session.prompt("first");
			await session.waitForIdle();
			expect(session.thinkingLevel).toBe("high");
			expect(observed[0]).toEqual({ modelId: "faux-1", reasoning: "high" });

			await session.cycleModel();
			expect(session.model?.id).toBe("faux-2");
			session.setThinkingLevel("low");
			await session.prompt("second");
			await session.waitForIdle();
			expect(session.thinkingLevel).toBe("low");
			expect(observed[1]).toEqual({ modelId: "faux-2", reasoning: "low" });
		} finally {
			spy.mockRestore();
		}
	});

	it("preserves non-catalog models and in-place model mutations across session.model and durable requests", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-p6-noncatalog-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		const authStorage = AuthStorage.inMemory();
		await authStorage.modify("adhoc-provider", async () => ({ type: "api_key", key: "test-key" }));
		const modelRegistry = await createModelRegistry(authStorage, join(cwd, "models.json"));
		const seenModels: string[] = [];
		const adhocModel: Model<Api> = {
			id: "adhoc-model",
			name: "Adhoc Model",
			api: "openai-completions",
			provider: "adhoc-provider",
			baseUrl: "https://adhoc.invalid/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 4096,
		};
		modelRegistry.registerProvider("adhoc-provider", {
			api: "openai-completions",
			streamSimple: (requestModel) => {
				seenModels.push(requestModel.id);
				const stream = createAssistantMessageEventStream();
				stream.end({
					...fauxAssistantMessage("ok"),
					api: requestModel.api,
					provider: requestModel.provider,
					model: requestModel.id,
				});
				return stream;
			},
		});
		const modelRuntime = getModelRuntime(modelRegistry);
		expect(modelRuntime.getModel("adhoc-provider", "adhoc-model")).toBeUndefined();

		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model: adhocModel,
			modelRuntime,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
			resourceLoader: createTestResourceLoader(),
		});
		cleanups.push(async () => {
			session.dispose();
			await session.waitForDisposed();
		});

		expect(session.model).toBe(adhocModel);
		adhocModel.thinkingLevelMap = { xhigh: "xhigh", max: "max" };
		expect(session.getAvailableThinkingLevels()).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

		await session.prompt("hello");
		await session.waitForIdle();
		expect(seenModels).toEqual(["adhoc-model"]);
	});
});
