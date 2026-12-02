import { mkdir, writeFile } from "node:fs/promises";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxToolCall,
	type Model,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { compile, obj, str } from "@earendil-works/pi-schema";
import { expect, it } from "vitest";
import { createHarness } from "./suite/harness.ts";

it("captures both provider requests around a single tool call", async () => {
	const toolName = "snapshot_echo";
	const prompt = "Call snapshot_echo with the text hello.";
	const toolCall = fauxToolCall(toolName, { text: "hello" }, { id: "call_snapshot_1" });
	const parameters = obj({ text: str({ description: "Text to echo." }) });
	const { check } = compile(parameters);
	const tool = {
		name: toolName,
		label: "Snapshot Echo",
		description: "Echo the given text.",
		parameters,
		execute: async (_id: string, params: unknown) => {
			if (!check(params)) throw new Error("Invalid snapshot_echo arguments");
			return { content: [{ type: "text" as const, text: `echo: ${params.text}` }], details: {} };
		},
	};
	const harness = await createHarness({ tools: [tool], initialActiveToolNames: [toolName] });
	try {
		const requests: Array<{
			requestIndex: number;
			model: Pick<Model<string>, "provider" | "id" | "api" | "name" | "contextWindow" | "maxTokens">;
			options: unknown;
			droppedOptionKeys: string[];
			messages: TranscriptContext["messages"];
		}> = [];
		const capture =
			(response: ReturnType<typeof fauxAssistantMessage>): FauxResponseFactory =>
			(context, options, _state, { provider, id, api, name, contextWindow, maxTokens }) => {
				// Snapshot the actual provider input now; callbacks and the live signal are not request data.
				const { signal, ...providerOptions } = options ?? {};
				const droppedOptionKeys: string[] = [];
				const serializableOptions: unknown = JSON.parse(
					JSON.stringify(providerOptions, (key, value: unknown) => {
						if (typeof value !== "function") return value;
						droppedOptionKeys.push(key);
						return undefined;
					}),
				);
				if (signal !== undefined) droppedOptionKeys.push("signal");
				requests.push({
					requestIndex: requests.length,
					model: { provider, id, api, name, contextWindow, maxTokens },
					options: serializableOptions,
					droppedOptionKeys,
					messages: structuredClone(context.messages),
				});
				return response;
			};

		harness.setResponses([
			capture(fauxAssistantMessage(toolCall, { stopReason: "toolUse" })),
			capture(fauxAssistantMessage("hello back")),
		]);
		expect(await harness.session.prompt(prompt)).toBe("started");
		await harness.session.waitForIdle();

		expect(requests).toHaveLength(2);
		expect(requests.map(({ model }) => [model.provider, model.id])).toEqual([
			["faux", "faux-1"],
			["faux", "faux-1"],
		]);
		const [initial, continuation] = requests;
		expect(initial.messages.map(({ role }) => role)).toEqual(["system", "user"]);
		expect(initial.messages[0]).toMatchObject({
			sections: { preamble: expect.any(String) },
			toolsAdded: [{ name: toolName }],
		});
		expect(initial.messages[1]).toMatchObject({ content: [{ type: "text", text: prompt }] });
		expect(continuation.messages.map(({ role }) => role)).toEqual(["system", "user", "assistant", "toolResult"]);
		expect(continuation.messages.slice(0, 2)).toEqual(initial.messages);
		expect(continuation.messages[2]).toMatchObject({ content: [toolCall] });
		expect(continuation.messages[3]).toMatchObject({
			toolCallId: toolCall.id,
			toolName,
			content: [{ type: "text", text: "echo: hello" }],
			isError: false,
		});

		const output = new URL("../../../09_output/P1-C/", import.meta.url);
		await mkdir(output, { recursive: true });
		await writeFile(
			new URL("request-snapshot.json", output),
			`${JSON.stringify(
				{
					artifact: "durable-request-snapshot",
					packet: "P1 step 0 (consumed by P7b)",
					capturedFrom: "Faux provider response factory at the AgentSession provider boundary",
					fauxProvider: {
						provider: initial.model.provider,
						modelId: initial.model.id,
						modelName: initial.model.name,
					},
					turns: requests.length,
					toolCallRequestIndex: continuation.requestIndex,
					capturedRequests: requests.length,
					requests,
				},
				null,
				2,
			)}\n`,
		);
	} finally {
		harness.cleanup();
	}
});
