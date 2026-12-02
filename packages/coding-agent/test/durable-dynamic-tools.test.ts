import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { type JsonRpcRequest, LATEST_PROTOCOL_VERSION } from "@earendil-works/pi-mcp";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { DurableHost } from "../src/core/durable/host.ts";
import * as durableHost from "../src/core/durable/host.ts";
import type { ExtensionAPI, ExtensionFactory } from "../src/core/extensions/types.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createCodemodeExtension } from "../src/extensions/codemode/index.ts";
import type { McpServerEntry } from "../src/extensions/mcp/config.ts";
import { createMcpExtension } from "../src/extensions/mcp/index.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

function createFakeMcpServer(listTools: () => unknown[], calls: string[]) {
	const pair = createInMemoryTransportPair();
	pair.server.onMessage((message) => {
		if (!("id" in message) || !("method" in message)) return;
		const request = message as JsonRpcRequest;
		let result: unknown = {};
		switch (request.method) {
			case "initialize":
				result = {
					protocolVersion: LATEST_PROTOCOL_VERSION,
					capabilities: { tools: {} },
					serverInfo: { name: "docs", version: "1.0.0" },
				};
				break;
			case "tools/list":
				result = { tools: listTools() };
				break;
			case "tools/call": {
				const params = request.params as { name: string; arguments?: Record<string, unknown> };
				calls.push(`${params.name}:${JSON.stringify(params.arguments ?? {})}`);
				result = { content: [{ type: "text", text: `mcp:${params.name}` }] };
				break;
			}
		}
		queueMicrotask(() => void pair.server.send({ jsonrpc: "2.0", id: request.id, result }));
	});
	return pair;
}

describe("Durable registry dynamic tool registration and unregistration", () => {
	const cleanups: (() => Promise<void> | void)[] = [];

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	async function createSession(
		extensionFactories: ExtensionFactory[],
		options: {
			reloadFactories?: () => ExtensionFactory[];
			excludeTools?: string[];
		} = {},
	) {
		const cwd = mkdtempSync(join(tmpdir(), "pi-durable-dyn-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		const faux = fauxProvider();
		const modelRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			allowModelNetwork: false,
		});
		modelRuntime.registerNativeProvider(faux.provider);
		const model = faux.getModel();

		let extensions = await createTestExtensionsResult(extensionFactories, cwd);
		const resourceLoader = {
			...createTestResourceLoader(),
			getExtensions: () => extensions,
			reload: async () => {
				const factories = options.reloadFactories ? options.reloadFactories() : extensionFactories;
				extensions = await createTestExtensionsResult(factories, cwd);
			},
		};

		let host: DurableHost | undefined;
		const realOpen = durableHost.openDurableHost;
		const spy = vi.spyOn(durableHost, "openDurableHost").mockImplementation(async (openOptions) => {
			host = await realOpen(openOptions);
			return host;
		});
		try {
			const { session } = await createAgentSession({
				cwd,
				agentDir: cwd,
				model,
				modelRuntime,
				resourceLoader,
				sessionManager: SessionManager.inMemory(cwd),
				settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
				excludeTools: options.excludeTools,
			});
			cleanups.push(async () => {
				session.dispose();
				await session.waitForDisposed();
			});
			if (!host) throw new Error("Expected durable host");
			return { session, host, faux };
		} finally {
			spy.mockRestore();
		}
	}

	it("installs late registerTool definitions into durable registry and executes them in a durable run", async () => {
		let api: ExtensionAPI | undefined;
		const { session, host, faux } = await createSession([
			(pi) => {
				api = pi;
				pi.on("session_start", () => {
					pi.registerTool({
						name: "late_echo",
						label: "Late Echo",
						description: "Echo from session_start",
						parameters: Type.Object({ text: Type.String() }),
						execute: async (_id, params) => ({
							content: [{ type: "text", text: `echo:${params.text}` }],
							details: {},
						}),
					});
				});
			},
		]);

		expect(session.getActiveToolNames()).not.toContain("late_echo");
		await session.bindExtensions({});
		expect(session.getActiveToolNames()).toContain("late_echo");

		const agent = await host.conversation.agent(ctx);
		expect(agent.tools.map((tool) => tool.name)).toContain("late_echo");

		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("late_echo", { text: "hello" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await session.prompt("run late_echo");
		await session.waitForIdle();

		const messages = await session.getMessages();
		const toolResult = messages.find((m) => m.role === "toolResult" && m.toolName === "late_echo");
		expect(toolResult).toBeDefined();
		expect(toolResult?.role === "toolResult" && toolResult.isError).toBe(false);
		expect(toolResult?.role === "toolResult" && toolResult.content).toEqual([{ type: "text", text: "echo:hello" }]);

		// Post-bind dynamic overwrite replaces the tool in place without leaving a stale definition.
		api!.registerTool({
			name: "late_echo",
			label: "Late Echo v2",
			description: "Updated echo v2",
			parameters: Type.Object({ text: Type.String() }),
			execute: async (_id, params) => ({
				content: [{ type: "text", text: `v2:${params.text}` }],
				details: {},
			}),
		});
		const updatedAgent = await host.conversation.agent(ctx);
		const matching = updatedAgent.tools.filter((tool) => tool.name === "late_echo");
		expect(matching).toHaveLength(1);
		expect(matching[0]?.description).toBe("Updated echo v2");

		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("late_echo", { text: "again" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done2"),
		]);
		await session.prompt("run updated late_echo");
		await session.waitForIdle();

		const messages2 = await session.getMessages();
		const results = messages2.filter((m) => m.role === "toolResult" && m.toolName === "late_echo");
		const lastResult = results.at(-1);
		expect(lastResult?.role === "toolResult" && lastResult.content).toEqual([{ type: "text", text: "v2:again" }]);

		// Hiding a dynamic tool removes it cleanly from host.registry (no stale tool entry).
		api!.registerTool({
			name: "late_echo",
			label: "Late Echo v2",
			description: "Updated echo v2",
			parameters: Type.Object({ text: Type.String() }),
			exposure: "hidden",
			execute: async () => ({ content: [], details: {} }),
		});
		expect(session.getActiveToolNames()).not.toContain("late_echo");
		expect(
			host.registry
				.snapshot()
				.tools()
				.map(({ tool }) => tool.name),
		).not.toContain("late_echo");
	});

	it("installs MCP tools on connect, updates on list_changed, and uninstalls on disconnect", async () => {
		let api: ExtensionAPI | undefined;
		const calls: string[] = [];
		let serverTools = [
			{ name: "search", description: "Search docs", inputSchema: { type: "object", properties: {} } },
			{ name: "drop_me", description: "Dropped later", inputSchema: { type: "object", properties: {} } },
		];
		let serverTransport: ReturnType<typeof createFakeMcpServer>["server"] | undefined;

		const { session, host, faux } = await createSession([
			(pi) => {
				api = pi;
			},
			createMcpExtension({
				loadConfig: () => ({ servers: [], errors: [] }),
				createTransport: () => {
					const pair = createFakeMcpServer(() => serverTools, calls);
					serverTransport = pair.server;
					void pair.server.start();
					return pair.client;
				},
			}),
		]);

		await session.bindExtensions({});

		// Register a direct MCP server after the host is already open.
		api!.registerMcpServer("docs", { url: "http://docs.invalid", exposure: "direct", description: "Product docs" });
		await vi.waitFor(() => expect(session.getActiveToolNames()).toContain("mcp__docs__search"));
		expect(session.getActiveToolNames()).toContain("mcp__docs__drop_me");
		expect(host.registry.snapshot().extension("pi-coding-agent-tools:mcp__docs")?.namespace).toEqual({
			name: "mcp__docs",
			description: "Product docs",
		});

		// Execute the direct MCP tool through durable.
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("mcp__docs__search", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await session.prompt("search");
		await session.waitForIdle();
		expect(calls).toEqual(["search:{}"]);

		// Server withdraws `drop_me` via notifications/tools/list_changed: removed from durable registry.
		serverTools = [serverTools[0]!];
		await serverTransport!.send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
		await vi.waitFor(() => expect(session.getActiveToolNames()).not.toContain("mcp__docs__drop_me"));
		expect(
			host.registry
				.snapshot()
				.tools()
				.map(({ tool }) => tool.name),
		).not.toContain("mcp__docs__drop_me");
		expect(session.getActiveToolNames()).toContain("mcp__docs__search");

		// Unregistering the MCP server disconnects it and uninstalls its durable extension cleanly.
		api!.unregisterMcpServer("docs");
		await vi.waitFor(() =>
			expect(host.registry.snapshot().extension("pi-coding-agent-tools:mcp__docs")).toBeUndefined(),
		);
		expect(session.getActiveToolNames()).not.toContain("mcp__docs__search");
		expect(session.getCallableToolNames()).not.toContain("mcp__docs__search");
		expect(
			host.registry
				.snapshot()
				.tools()
				.map(({ tool }) => tool.name),
		).not.toContain("mcp__docs__search");
	});

	it("exposes codemode-only MCP tools to durable codemode without offering them directly to the model", async () => {
		const calls: string[] = [];
		const entry: McpServerEntry = {
			name: "kb",
			config: { url: "http://kb.invalid", exposure: "codemode", description: "Knowledge base" },
			source: "test",
		};
		const { session, host, faux } = await createSession([
			createCodemodeExtension(),
			createMcpExtension({
				loadConfig: () => ({ servers: [entry], errors: [] }),
				createTransport: () => {
					const pair = createFakeMcpServer(
						() => [
							{ name: "lookup", description: "Lookup entry", inputSchema: { type: "object", properties: {} } },
						],
						calls,
					);
					void pair.server.start();
					return pair.client;
				},
			}),
		]);

		await session.bindExtensions({});
		await vi.waitFor(() => expect(session.getCallableToolNames()).toContain("mcp__kb__lookup"));

		// Not directly offered to the model, but callable from durable's codemode sandbox.
		expect(session.getActiveToolNames()).not.toContain("mcp__kb__lookup");
		const agent = await host.conversation.agent(ctx);
		expect(agent.tools.map((tool) => tool.name)).not.toContain("mcp__kb__lookup");
		expect(agent.callable.map((tool) => tool.name)).toContain("mcp__kb__lookup");

		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("codemode", { code: "const r = await tools.mcp__kb__lookup({}); return r;" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await session.prompt("run codemode");
		await session.waitForIdle();
		expect(calls).toEqual(["lookup:{}"]);
	});

	it("uninstalls removed extension tools and installs new ones on reload", async () => {
		let phase: "first" | "second" = "first";
		const firstFactory: ExtensionFactory = (pi) => {
			pi.registerTool({
				name: "temp_tool",
				label: "Temp",
				description: "Only in first load",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "first" }], details: {} }),
			});
		};
		const secondFactory: ExtensionFactory = (pi) => {
			pi.registerTool({
				name: "reloaded_tool",
				label: "Reloaded",
				description: "Only in second load",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "second" }], details: {} }),
			});
		};

		const { session, host } = await createSession([firstFactory], {
			reloadFactories: () => (phase === "first" ? [firstFactory] : [secondFactory]),
		});
		expect(session.getActiveToolNames()).toContain("temp_tool");

		phase = "second";
		await session.reload();

		expect(session.getActiveToolNames()).not.toContain("temp_tool");
		expect(session.getActiveToolNames()).toContain("reloaded_tool");
		expect(
			host.registry
				.snapshot()
				.tools()
				.map(({ tool }) => tool.name),
		).not.toContain("temp_tool");
	});
});
