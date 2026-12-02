// Adapts pi's existing tool definitions to Durable's execution and result channels.
import { type Context, withAbortSignal } from "@earendil-works/chord/context";
import { overlap } from "@earendil-works/chord/delta";
import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import { contentText, type ImageContent, type TextContent } from "@earendil-works/pi-ai";
import { defineTool, type JsonObject, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import type { ExtensionContext, ExtensionToolContext, ToolDefinition } from "../extensions/types.ts";
import { NestedCallRecorder } from "../nested-tool-calls.ts";
import { allToolNames, createToolDefinition, type ToolsOptions } from "../tools/index.ts";
import { combineUsage } from "../usage-totals.ts";

const durableNestedRecorders = new Map<string, NestedCallRecorder>();

function rootCallId(callId: string): string {
	return callId.split("/", 1)[0]!;
}

/** Use pi's implementations and only offer PowerShell on the platform that ships it. */
export function createDurableBuiltinTools(cwd: string, options?: ToolsOptions): ToolDefinition[] {
	return [...allToolNames]
		.filter((name) => name !== "powershell" || process.platform === "win32")
		.map((name) => createToolDefinition(name, cwd, options));
}

/** Adapt a built-in, SDK, or extension definition without replacing its implementation. */
export function adaptToolDefinition(
	definition: ToolDefinition,
	createContext?: () => ExtensionContext | undefined,
	onAfterExecute?: () => Promise<void> | void,
): ToolRegistration {
	const { name, description, parameters, outputSchema, prepareArguments, constrainedSampling, executionMode } =
		definition;
	return defineTool({
		name,
		description,
		parameters,
		structuredOutputSchema: outputSchema,
		prepareArguments: prepareArguments?.bind(definition),
		constrainedSampling,
		executionMode,
		callers: definition.exposure === "model-only" ? ["model"] : definition.exposure === "hidden" ? [] : undefined,
		// Both `deferred` and `codemode` tools stay hidden from default model declarations while remaining
		// callable from tools and declarable when explicitly loaded (e.g., via `tool_search`).
		deferred: definition.exposure === "deferred" || definition.exposure === "codemode" ? true : undefined,
		outputLimits: name === "bash" || name === "powershell" ? { retain: "tail" } : undefined,
		async execute(args, api, context) {
			const base = createContext?.();
			const root = rootCallId(api.callId);
			// Like the plain pi tool factories, a standalone host runs built-ins without a legacy session context.
			const toolContext = base ? await createToolContext(base, api, context) : undefined;
			let previousText = "";
			let running = true;
			try {
				const result = await definition.execute(
					api.callId,
					args,
					context.abortSignal,
					(partial) => {
						if (!running || context.abortSignal?.aborted) return;
						// Pi publishes snapshots; Durable expects appended text. Match the overlap when a shell tail slides.
						const text = partial.content
							.flatMap((block) => (block.type === "text" ? [block.text] : []))
							.join("\n");
						const shared = text.startsWith(previousText)
							? previousText.length
							: overlap(previousText, text, 65_536);
						if (shared < text.length) api.output(text.slice(shared));
						previousText = text;
						const details = durableDetails(partial.details);
						if (details !== undefined) void api.details(details, context).catch(() => {});
					},
					toolContext as ExtensionToolContext,
				);
				await onAfterExecute?.();
				const recorder = durableNestedRecorders.get(root);
				const nestedCalls = recorder?.snapshot();
				const nestedUsage = !api.callId.includes("/") ? recorder?.totalUsage : undefined;
				const usage =
					nestedUsage === undefined
						? result.usage
						: result.usage === undefined
							? nestedUsage
							: combineUsage(result.usage, nestedUsage);
				return {
					output: result.content,
					...(nestedCalls === undefined ? {} : { nestedCalls }),
					structuredOutput:
						outputSchema !== undefined && result.structuredContent !== undefined
							? copyJson(result.structuredContent, { omitUndefinedProperties: true })
							: undefined,
					details: durableDetails(result.details),
					isError: result.isError,
					usage,
					control: result.terminate ? { terminate: true } : undefined,
				};
			} finally {
				running = false;
				if (base && !api.callId.includes("/")) durableNestedRecorders.delete(root);
			}
		},
	});
}

/** Renderer details are arbitrary on pi's side; persist the JSON shape without undefined optional fields. */
function durableDetails(value: unknown): JsonValue | undefined {
	if (value === undefined) return undefined;
	try {
		return copyJson(value, { omitUndefinedProperties: true });
	} catch {
		// Non-JSON renderer state cannot survive persistence and should not lose the tool's actual output.
		return undefined;
	}
}

async function createToolContext(
	base: ExtensionContext,
	api: ToolExecutionApi,
	context: Context,
): Promise<ExtensionToolContext> {
	const agent = await api.agent(context);
	const root = rootCallId(api.callId);
	const recorder = durableNestedRecorders.get(root) ?? new NestedCallRecorder();
	durableNestedRecorders.set(root, recorder);
	const registrations = new Map(
		agent.extensions.flatMap((extension) => (extension.tools ?? []).map((tool) => [tool.name, tool] as const)),
	);
	let sequence = 0;
	const executeTool: ExtensionToolContext["executeTool"] = async (name, input, options) => {
		let args: JsonObject = {};
		let id = `${api.callId}/0`;
		let record: ReturnType<NestedCallRecorder["start"]>;
		try {
			const json = copyJson(input, { omitUndefinedProperties: true });
			if (json === null || typeof json !== "object" || Array.isArray(json)) {
				throw new TypeError("Nested tool arguments must be a JSON object");
			}
			args = json;
			id = `${api.callId}/${++sequence}`;
			const toolCall = { type: "toolCall" as const, id, name, arguments: args };
			record = recorder.start(toolCall);
			const callContext = options?.signal ? withAbortSignal(options.signal, context) : context;
			const nested = await api.executeTool(name, args, callContext);
			// Durable returns program data, not a second copy of the model output, for nested calls.
			const value = nested.structuredOutput;
			const hasSchema = registrations.get(name)?.structuredOutputSchema !== undefined;
			const diagnostics = nested.diagnostics
				.map(({ message }) => (message === `Tool ${name} is not available` ? `Tool ${name} not found` : message))
				.join("\n");
			const content = (hasSchema ? undefined : nestedContent(value)) ?? [
				{
					type: "text" as const,
					text:
						typeof value === "string" ? value : diagnostics || (value === undefined ? "" : JSON.stringify(value)),
				},
			];
			recorder.finish(record, nested.isError, contentText(content, ""));
			if (nested.usage) recorder.addUsage(nested.usage);
			return {
				toolCall,
				result: {
					content,
					details: nested.details,
					structuredContent: hasSchema ? value : undefined,
					usage: nested.usage,
					isError: nested.isError,
				},
				isError: nested.isError,
				durationMs: nested.durationMs,
			};
		} catch (error) {
			if (record !== undefined)
				recorder.finish(record, true, error instanceof Error ? error.message : String(error));
			return {
				toolCall: { type: "toolCall", id, name, arguments: args },
				result: {
					content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
					details: undefined,
					isError: true,
				},
				isError: true,
			};
		}
	};
	// Keep the runner's guarded UI/session getters lazy. Durable owns this invocation's signal and tool loadout.
	return Object.defineProperties(base as ExtensionToolContext, {
		cwd: { value: agent.cwd ?? base.cwd },
		model: { value: agent.model && api.models.getModel(agent.model.provider, agent.model.modelId) },
		thinkingLevel: { value: agent.thinkingLevel },
		signal: { value: context.abortSignal },
		tools: {
			value: agent.callable.map((tool) => ({
				...tool,
				label: tool.name,
				outputSchema: registrations.get(tool.name)?.structuredOutputSchema,
				execute: async (_id: string, args: unknown, signal?: AbortSignal) =>
					(await executeTool(tool.name, args, { signal })).result,
			})),
		},
		executeTool: { value: executeTool },
	});
}

/** Decode the persisted content blocks of a schema-less nested result. */
function nestedContent(value: JsonValue | undefined): (TextContent | ImageContent)[] | undefined {
	const blocks = Array.isArray(value) ? value : [value];
	const content: (TextContent | ImageContent)[] = [];
	for (const block of blocks) {
		if (block === undefined || block === null || typeof block !== "object" || Array.isArray(block)) return undefined;
		if (block.type === "text" && typeof block.text === "string") {
			content.push({ type: "text", text: block.text });
		} else if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
			content.push({ type: "image", data: block.data, mimeType: block.mimeType });
		} else {
			return undefined;
		}
	}
	return content;
}
