// Behavioural proofs for P7b durable extension/hook bridge (proofs 1-6 + printed turn event ordering).
import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { type JsonRpcRequest, LATEST_PROTOCOL_VERSION } from "@earendil-works/pi-mcp";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import { createMcpExtension } from "../src/extensions/mcp/index.ts";
import { createHarness, createTestUiContext, type Harness } from "./suite/harness.ts";

function createDelayedDirectMcpServer(delayMs: number) {
	const pair = createInMemoryTransportPair();
	pair.server.onMessage((message) => {
		if (!("id" in message) || !("method" in message)) return;
		const request = message as JsonRpcRequest;
		let result: unknown = {};
		if (request.method === "initialize") {
			result = {
				protocolVersion: LATEST_PROTOCOL_VERSION,
				capabilities: { tools: {} },
				serverInfo: { name: "direct-docs", version: "1.0.0" },
			};
		} else if (request.method === "tools/list") {
			result = {
				tools: [
					{
						name: "lookup",
						description: "Lookup docs from direct MCP server.",
						inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
					},
				],
			};
		} else if (request.method === "tools/call") {
			const params = request.params as { arguments?: { q?: string } };
			result = { content: [{ type: "text", text: `mcp-hit:${params.arguments?.q ?? ""}` }] };
		}
		const send = () => void pair.server.send({ jsonrpc: "2.0", id: request.id, result });
		if (request.method === "initialize") setTimeout(send, delayMs);
		else queueMicrotask(send);
	});
	return pair;
}

describe("P7b durable extension hooks bridge (behavioural proofs)", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("proof 1: emits before_agent_start before the first provider request and exposes MCP direct-server tools in that first request", async () => {
		const order: string[] = [];
		const firstRequestToolNames: string[][] = [];
		const harness = await createHarness({
			initialActiveToolNames: [],
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.on("before_agent_start", async (event) => {
						order.push("before_agent_start");
						event.systemPromptOptions.sections.p7b_check = "before-agent-start-ran";
					});
				},
				createMcpExtension({
					loadConfig: () => ({
						servers: [
							{
								name: "docs",
								config: { url: "http://direct-docs.invalid", exposure: "direct" },
								source: "test",
							},
						],
						errors: [],
					}),
					createTransport: () => {
						const pair = createDelayedDirectMcpServer(30);
						void pair.server.start();
						return pair.client;
					},
				}),
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({ uiContext: createTestUiContext() });

		let firstPrompt = "";
		harness.setResponses([
			(context: TranscriptContext) => {
				order.push("provider_request");
				firstPrompt = getCurrentSystemPrompt(context.messages);
				firstRequestToolNames.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage("ready with mcp");
			},
		]);

		await harness.session.prompt("use my mcp tool");
		await harness.session.waitForIdle();

		expect(order).toEqual(["before_agent_start", "provider_request"]);
		expect(firstRequestToolNames).toHaveLength(1);
		expect(firstRequestToolNames[0]).toContain("mcp__docs__lookup");
		expect(firstPrompt).toContain("before-agent-start-ran");
	});

	it("proof 2: emits message_end once per completed assistant message with payload equal to durable getMessages()", async () => {
		const assistantEnds: AssistantMessage[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.on("message_end", (event) => {
						if (event.message.role === "assistant") {
							assistantEnds.push(event.message);
						}
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("exact durable reply")]);

		await harness.session.prompt("hello");
		await harness.session.waitForIdle();

		const committed = (await harness.session.getMessages()).filter(
			(message): message is AssistantMessage => message.role === "assistant",
		);
		expect(assistantEnds).toHaveLength(1);
		expect(committed).toHaveLength(1);
		expect(assistantEnds[0]).toEqual(committed[0]);
	});

	it("proof 3: fires tool_call and tool_result around a real tool execution in order with durable tool name and result", async () => {
		const sequence: string[] = [];
		const observedResults: Array<{ toolName: string; text: string; isError: boolean }> = [];
		const harness = await createHarness({
			initialActiveToolNames: ["real_adder"],
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.registerTool({
						name: "real_adder",
						label: "Real Adder",
						description: "Adds two numbers",
						parameters: Type.Object({ a: Type.Number(), b: Type.Number() }),
						execute: async (_id, params) => {
							sequence.push("tool_execute");
							return {
								content: [{ type: "text", text: `sum=${params.a + params.b}` }],
								details: { total: params.a + params.b },
							};
						},
					});
					pi.on("tool_call", (event) => {
						sequence.push(`tool_call:${event.toolName}`);
					});
					pi.on("tool_result", (event) => {
						sequence.push(`tool_result:${event.toolName}`);
						const text = event.content
							.filter((part): part is { type: "text"; text: string } => part.type === "text")
							.map((part) => part.text)
							.join("\n");
						observedResults.push({ toolName: event.toolName, text, isError: event.isError });
						return {
							content: [{ type: "text", text: `${text}|patched` }],
							details: { total: 5, patched: true },
						};
					});
				},
			],
		});
		harnesses.push(harness);

		let providerSawToolResultText = "";
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("real_adder", { a: 2, b: 3 })], { stopReason: "toolUse" }),
			(context: TranscriptContext) => {
				const tr = context.messages.find((message) => message.role === "toolResult");
				providerSawToolResultText =
					tr?.role === "toolResult"
						? tr.content
								.filter((part): part is { type: "text"; text: string } => part.type === "text")
								.map((part) => part.text)
								.join("\n")
						: "";
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("add 2 and 3");
		await harness.session.waitForIdle();

		expect(sequence).toEqual(["tool_call:real_adder", "tool_execute", "tool_result:real_adder"]);
		expect(observedResults).toEqual([{ toolName: "real_adder", text: "sum=5", isError: false }]);
		expect(providerSawToolResultText).toBe("sum=5|patched");
		const committedToolResult = (await harness.session.getMessages()).find(
			(message) => message.role === "toolResult",
		);
		expect(committedToolResult).toMatchObject({
			role: "toolResult",
			toolName: "real_adder",
			content: [{ type: "text", text: "sum=5|patched" }],
			isError: false,
		});
	});

	it("proof 4: agent_start and agent_end bracket one turn exactly once each and prints full event order", async () => {
		const extEvents: string[] = [];
		const harness = await createHarness({
			initialActiveToolNames: ["ping"],
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.registerTool({
						name: "ping",
						label: "Ping",
						description: "Ping tool",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "pong" }], details: {} }),
					});
					pi.on("before_agent_start", () => {
						extEvents.push("before_agent_start");
					});
					pi.on("agent_start", () => {
						extEvents.push("agent_start");
					});
					pi.on("turn_start", (event) => {
						extEvents.push(`turn_start:${event.turnIndex}`);
					});
					pi.on("message_start", (event) => {
						extEvents.push(`message_start:${event.message.role}`);
					});
					pi.on("message_end", (event) => {
						extEvents.push(`message_end:${event.message.role}`);
					});
					pi.on("tool_call", (event) => {
						extEvents.push(`tool_call:${event.toolName}`);
					});
					pi.on("tool_execution_start", (event) => {
						extEvents.push(`tool_execution_start:${event.toolName}`);
					});
					pi.on("tool_result", (event) => {
						extEvents.push(`tool_result:${event.toolName}`);
					});
					pi.on("tool_execution_end", (event) => {
						extEvents.push(`tool_execution_end:${event.toolName}`);
					});
					pi.on("turn_end", (event) => {
						extEvents.push(`turn_end:${event.turnIndex}`);
					});
					pi.on("agent_end", () => {
						extEvents.push("agent_end");
					});
					pi.on("agent_settled", () => {
						extEvents.push("agent_settled");
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("ping", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("all done"),
		]);

		await harness.session.prompt("run ping");
		await harness.session.waitForIdle();

		console.log("P7B_TURN_EVENT_ORDER:", JSON.stringify(extEvents));
		expect(extEvents.filter((event) => event === "agent_start")).toHaveLength(1);
		expect(extEvents.filter((event) => event === "agent_end")).toHaveLength(1);
		expect(extEvents.filter((event) => event === "agent_settled")).toHaveLength(1);
		expect(extEvents.indexOf("before_agent_start")).toBeLessThan(extEvents.indexOf("agent_start"));
		expect(extEvents.indexOf("agent_start")).toBeLessThan(extEvents.indexOf("agent_end"));
		expect(extEvents.indexOf("agent_end")).toBeLessThan(extEvents.indexOf("agent_settled"));
	});

	it("proof 5: no run hooks fire when aborted before generation starts", async () => {
		const fired: string[] = [];
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const harness = await createHarness({
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.on("before_agent_start", async () => {
						entered.resolve();
						await gate.promise;
					});
					pi.on("agent_start", () => {
						fired.push("agent_start");
					});
					pi.on("agent_end", () => {
						fired.push("agent_end");
					});
					pi.on("agent_settled", () => {
						fired.push("agent_settled");
					});
					pi.on("turn_start", () => {
						fired.push("turn_start");
					});
					pi.on("turn_end", () => {
						fired.push("turn_end");
					});
					pi.on("message_end", () => {
						fired.push("message_end");
					});
					pi.on("tool_call", () => {
						fired.push("tool_call");
					});
					pi.on("tool_result", () => {
						fired.push("tool_result");
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("should never run")]);

		const promptPromise = harness.session.prompt("do not run");
		await entered.promise;
		const abortPromise = harness.session.abort();
		gate.resolve();
		await Promise.all([promptPromise, abortPromise]);

		expect(harness.faux.state.callCount).toBe(0);
		expect(fired).toEqual([]);
		expect(harness.session.isIdle).toBe(true);
	});

	it("proof 6: prepareLoadout description changes reach the provider request tool definitions", async () => {
		const providerToolDescriptions = new Map<string, string>();
		const harness = await createHarness({
			initialActiveToolNames: ["report", "orchestrator"],
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.registerTool({
						name: "report",
						label: "Report",
						description: "report tool",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					});
					pi.registerTool({
						name: "orchestrator",
						label: "Orchestrator",
						description: "orchestrator base",
						parameters: Type.Object({}),
						prepareLoadout: () => ({
							descriptions: {
								report: "report tool\n\nCodemode: `tools.report(args)` resolves to `{ total }`.",
								orchestrator: "orchestrator prepared description",
							},
						}),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			(context: TranscriptContext) => {
				for (const tool of getCurrentTools(context.messages)) {
					providerToolDescriptions.set(tool.name, tool.description);
				}
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("inspect tool definitions");
		await harness.session.waitForIdle();

		expect(providerToolDescriptions.get("report")).toBe(
			"report tool\n\nCodemode: `tools.report(args)` resolves to `{ total }`.",
		);
		expect(providerToolDescriptions.get("orchestrator")).toBe("orchestrator prepared description");
		expect(harness.session.state.tools.find((tool) => tool.name === "report")?.description).toBe(
			"report tool\n\nCodemode: `tools.report(args)` resolves to `{ total }`.",
		);
	});
});
