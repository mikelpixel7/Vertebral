import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Agent, type AgentMessage, type AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { MirrorEnded } from "../src/core/durable/mirror.ts";
import { convertToLlm } from "../src/core/messages.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createDurableSession } from "./utilities/durable-session.ts";
import { createTestResourceLoader } from "./utilities.ts";

describe("P8b AgentSession.messages synchronous durable transcript reader", () => {
	const cleanups: (() => Promise<void> | void)[] = [];

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	async function createSession(options: { customTools?: AgentTool[] } = {}) {
		const cwd = mkdtempSync(join(tmpdir(), "pi-p8b-reader-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		const faux = fauxProvider();
		const modelRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			allowModelNetwork: false,
		});
		modelRuntime.registerNativeProvider(faux.provider);
		await modelRuntime.refresh({ allowNetwork: false });
		const model = faux.getModel();

		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model,
			modelRuntime,
			resourceLoader: createTestResourceLoader(),
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
			customTools: options.customTools?.map((tool) => ({
				name: tool.name,
				label: tool.label,
				description: tool.description,
				parameters: tool.parameters,
				execute: (toolCallId, params, signal, onUpdate) => tool.execute(toolCallId, params, signal, onUpdate),
			})),
		});
		cleanups.push(async () => {
			session.dispose();
			await session.waitForDisposed();
		});
		return { session, faux, modelRuntime, model, cwd };
	}

	it("agrees with getMessages() across prompt, multi-tool execution, and follow-up turns", async () => {
		const slowTool: AgentTool = {
			name: "slow_tool",
			label: "Slow Tool",
			description: "Resolves after a short delay",
			parameters: Type.Object({ label: Type.String() }),
			execute: async (_id, params) => {
				const label = (params as { label: string }).label;
				await new Promise((resolve) => setTimeout(resolve, 25));
				return { content: [{ type: "text", text: `slow:${label}` }], details: { label } };
			},
		};
		const fastTool: AgentTool = {
			name: "fast_tool",
			label: "Fast Tool",
			description: "Resolves immediately",
			parameters: Type.Object({ label: Type.String() }),
			execute: async (_id, params) => {
				const label = (params as { label: string }).label;
				return { content: [{ type: "text", text: `fast:${label}` }], details: { label } };
			},
		};

		const { session, faux } = await createSession({ customTools: [slowTool, fastTool] });
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("slow_tool", { label: "first" }), fauxToolCall("fast_tool", { label: "second" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("turn one complete"),
			fauxAssistantMessage("turn two complete"),
		]);

		await session.prompt("run both tools");
		await session.waitForIdle();
		await session.prompt("second question");
		await session.waitForIdle();

		const syncMessages = session.messages;
		const asyncMessages = await session.getMessages();

		// Strongest single check: sync reader and async durable context reader must agree exactly.
		expect(syncMessages).toEqual(asyncMessages);
		expect(syncMessages.map((m) => m.role)).toEqual([
			"system",
			"user",
			"assistant",
			"toolResult",
			"toolResult",
			"assistant",
			"user",
			"assistant",
		]);
		// Tool results are attached directly after the calling assistant in call order (slow before fast).
		expect(syncMessages[3]).toMatchObject({ role: "toolResult", toolName: "slow_tool" });
		expect(syncMessages[4]).toMatchObject({ role: "toolResult", toolName: "fast_tool" });
	});

	it("preserves custom messages and attaches tool results to their turn before interleaved custom writes", async () => {
		let injectCustom: (() => Promise<void>) | undefined;
		const waitTool: AgentTool = {
			name: "wait_tool",
			label: "Wait Tool",
			description: "Injects a custom message while running",
			parameters: Type.Object({}),
			execute: async () => {
				await injectCustom?.();
				return { content: [{ type: "text", text: "tool done" }], details: {} };
			},
		};

		const { session, faux } = await createSession({ customTools: [waitTool] });
		injectCustom = () =>
			session.sendCustomMessage(
				{
					customType: "subagent-reply",
					content: "subagent replied",
					display: true,
					details: { source: "worker" },
				},
				{ triggerTurn: false },
			);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("wait_tool", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("all done"),
		]);

		await session.prompt("kick off");
		await session.waitForIdle();

		const syncMessages = session.messages;
		expect(syncMessages.map((m) => m.role)).toEqual([
			"system",
			"user",
			"assistant",
			"toolResult",
			"custom",
			"assistant",
		]);
		expect(syncMessages[4]).toMatchObject({
			role: "custom",
			customType: "subagent-reply",
			content: "subagent replied",
			display: true,
			details: { source: "worker" },
		});
		// Converting the sync transcript to LLM messages matches durable's model context (where custom is projected via model).
		const asyncMessages = await session.getMessages();
		expect(convertToLlm(syncMessages)).toEqual(asyncMessages);
	});

	it("never reads sessionManager or legacy agent.state.messages for a durable session (cause-12 & no-fallback proof)", async () => {
		const { session, faux } = await createSession();
		const poisonLegacy: AgentMessage = { role: "user", content: "POISON_LEGACY_AGENT_STATE", timestamp: 1 };
		const poisonSessionManager: AgentMessage = { role: "user", content: "POISON_SESSION_MANAGER", timestamp: 2 };

		// Seed both legacy stores while durable's mirror is still empty.
		session.agent.state.messages = [poisonLegacy];
		session.sessionManager.appendMessage(poisonSessionManager);

		const getEntriesSpy = vi.spyOn(session.sessionManager, "getEntries");
		const getBranchSpy = vi.spyOn(session.sessionManager, "getBranch");
		const buildContextSpy = vi.spyOn(session.sessionManager, "buildSessionContext");
		const buildProjectionSpy = vi.spyOn(session.sessionManager, "buildSessionProjection");

		// Even with an empty durable mirror, a durable session never falls back to legacy state or sessionManager.
		expect(session.messages).toEqual([]);
		expect(getEntriesSpy).not.toHaveBeenCalled();
		expect(getBranchSpy).not.toHaveBeenCalled();
		expect(buildContextSpy).not.toHaveBeenCalled();
		expect(buildProjectionSpy).not.toHaveBeenCalled();

		// Run a real prompt round-trip, then clear spies and verify reading session.messages touches neither legacy store.
		faux.setResponses([fauxAssistantMessage("durable reply")]);
		await session.prompt("durable hello");
		await session.waitForIdle();

		getEntriesSpy.mockClear();
		getBranchSpy.mockClear();
		buildContextSpy.mockClear();
		buildProjectionSpy.mockClear();

		const messages = session.messages;
		expect(getEntriesSpy).not.toHaveBeenCalled();
		expect(getBranchSpy).not.toHaveBeenCalled();
		expect(buildContextSpy).not.toHaveBeenCalled();
		expect(buildProjectionSpy).not.toHaveBeenCalled();

		expect(messages).toEqual(await session.getMessages());
		expect(messages.map((m) => m.role)).toEqual(["system", "user", "assistant"]);
		expect(messages).not.toContainEqual(poisonLegacy);
		expect(messages).not.toContainEqual(poisonSessionManager);

		// Disposing ends the mirror; reading session.messages throws MirrorEnded rather than falling back to legacy state.
		session.dispose();
		await session.waitForDisposed();
		expect(() => session.messages).toThrow(MirrorEnded);
	});

	it("applies durable context edits and head markers identically to getMessages()", async () => {
		const target = await createDurableSession();
		cleanups.push(() => target.dispose());
		const { conversation, session } = target;

		const firstId = await conversation.commit(async (tx) => {
			const e1 = await tx.appendEntry(conversation.id, {
				kind: "pi.user",
				model: [{ role: "user", content: "first", timestamp: 10 }],
			});
			await tx.appendEntry(conversation.id, {
				kind: "pi.user",
				model: [{ role: "user", content: "second", timestamp: 20 }],
			});
			return e1.id;
		}, BACKGROUND_CONTEXT);

		// Omit the first entry via durable context edit.
		await conversation.commit(async (tx) => {
			await tx.appendEntry(conversation.id, {
				kind: "test.edit",
				edits: [{ target: firstId, action: "omit" }],
			});
		}, BACKGROUND_CONTEXT);

		expect(session.messages).toEqual(await session.getMessages());
		expect(session.messages).toEqual([{ role: "user", content: "second", timestamp: 20 }]);

		// Append a reset head marker; older entries before the head must disappear.
		await conversation.commit(async (tx) => {
			await tx.appendEntry(conversation.id, {
				kind: "pi.reset",
				head: "self",
				model: [{ role: "user", content: "fresh start", timestamp: 30 }],
			});
		}, BACKGROUND_CONTEXT);

		expect(session.messages).toEqual(await session.getMessages());
		expect(session.messages).toEqual([{ role: "user", content: "fresh start", timestamp: 30 }]);
	});

	it("uses legacy agent.state.messages only when constructed without a durable host", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-p8b-hostless-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		const faux = fauxProvider();
		const modelRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			allowModelNetwork: false,
		});
		modelRuntime.registerNativeProvider(faux.provider);
		const model = faux.getModel();

		const legacyMessages: AgentMessage[] = [{ role: "user", content: "hostless legacy message", timestamp: 42 }];
		const agent = new Agent({
			streamFn: modelRuntime.streamSimple.bind(modelRuntime),
			initialState: { model, messages: legacyMessages },
		});
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
			resourceLoader: createTestResourceLoader(),
			cwd,
			modelRuntime,
		});
		cleanups.push(() => session.dispose());

		expect(session.messages).toBe(agent.state.messages);
		expect(session.messages).toEqual(legacyMessages);
		expect(await session.getMessages()).toBe(agent.state.messages);
	});
});
