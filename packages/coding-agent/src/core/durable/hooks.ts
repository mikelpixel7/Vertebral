// Bridges coding-agent extension hooks, prompt sections, and prepareLoadout wraps into durable's registry.
import type { Context } from "@earendil-works/chord/context";
import { type AssistantMessage, getCurrentSystemMessage, type Message } from "@earendil-works/pi-ai";
import {
	type CompactionHooks,
	CompactionTask,
	defineExtension,
	type EntryRecord,
	type Extension,
	type GenerationHooks,
	GenerationTask,
	hook,
	type JsonObject,
	section,
	type ToolExecutionResult,
	type ToolHookCall,
	ToolTask,
	type Wrap,
	wrapSection,
} from "@earendil-works/pi-durable";

export const HOOKS_BRIDGE_EXTENSION = "pi-coding-agent-hooks";

type AfterResponseResult =
	| {
			readonly kind: "overflow";
			readonly allowAfterCompaction?: true;
			readonly omit?: { readonly kind: string };
			readonly errorMessage?: string;
	  }
	| { readonly kind: "rejectCalls"; readonly reason: string }
	// biome-ignore lint/suspicious/noConfusingVoidType: this hook may legitimately return nothing; `undefined` rejects void-returning callbacks
	| void;

export interface DurableHooksBridge {
	/** Structured system prompt sections to render into durable SystemEntry patches. */
	readonly sections: Readonly<Record<string, string>>;
	/** Tool description overrides produced by extension `prepareLoadout` hooks. */
	readonly preparedToolDescriptions: ReadonlyMap<string, string>;
	/** Suppress durable's built-in `codemode` section when pi's own codemode extension owns codemode presentation. */
	readonly suppressDurableCodemodeSection: boolean;
	/** Run `context`/`context_with_system`, hidden declaration filtering, and forced prompt projection. */
	beforeRequest(
		messages: readonly Message[],
		head: EntryRecord | undefined,
		compacted: Parameters<GenerationHooks["beforeRequest"]>[0]["compacted"],
		context: Context,
	): Promise<readonly Message[]>;
	resolveRequestModel: NonNullable<GenerationHooks["resolveRequestModel"]>;
	afterRun?: GenerationHooks["afterRun"];
	/** Run `before_provider_request` extension handlers. */
	beforeProviderRequest(payload: unknown): Promise<unknown>;
	/** Observe a terminal provider message before durable commits or classifies it. */
	afterResponse?(message: AssistantMessage, context: Context): Promise<AfterResponseResult> | AfterResponseResult;
	/** Preserve an aborted assistant entry even if the progress throttle never committed a partial. */
	abortResponse: NonNullable<GenerationHooks["abortResponse"]>;
	/** Translate the native cut into the coding-agent extension event. */
	beforeCompact?: CompactionHooks["beforeCompact"];
	/** Run `tool_call` extension handlers before durable commits tool intent. */
	beforeTool(
		call: ToolHookCall,
		context: Context,
	): Promise<{ arguments?: JsonObject; block?: string; sleep?: { readonly until?: number } } | undefined>;
	/** Run `tool_result` extension handlers and image normalization before durable commits the result. */
	afterTool(
		call: ToolHookCall,
		result: ToolExecutionResult,
		context: Context,
	): Promise<ToolExecutionResult | undefined>;
}

/** Build the durable extension that bridges pi's hooks, system prompt sections, and prepareLoadout wraps. */
export function createDurableHooksExtension(bridge: DurableHooksBridge): Extension {
	const promptSections = Object.entries(bridge.sections).map(([key, text]) =>
		section(key, () => text, { tag: false }),
	);
	const wraps: Wrap[] = [
		// Durable's built-in codemode extension always declares a `codemode` section; suppress it unless
		// the `codemode` tool is offered and pi's own codemode extension is not managing presentation.
		wrapSection("codemode", (base) => ({
			...base,
			render: (input, context) =>
				!bridge.suppressDurableCodemodeSection && input.agent.tools.some((tool) => tool.name === "codemode")
					? base.render(input, context)
					: undefined,
		})),
	];
	for (const [toolName, description] of bridge.preparedToolDescriptions) {
		wraps.push({
			kind: "tool",
			tool: toolName,
			wrap: (tool) => ({ ...tool, description }),
		});
	}

	return defineExtension({
		name: HOOKS_BRIDGE_EXTENSION,
		sections: promptSections,
		wraps,
		hooks: [
			hook(GenerationTask, {
				resolveRequestModel: bridge.resolveRequestModel,
				beforeRequest: async ({ messages, head, compacted }, _api, context) => ({
					messages: await bridge.beforeRequest(messages, head, compacted, context),
				}),
				beforeProviderRequest: async ({ payload }) => ({
					payload: await bridge.beforeProviderRequest(payload),
				}),
				afterResponse: async (message, _api, context) => bridge.afterResponse?.(message, context),
				abortResponse: bridge.abortResponse,
				...(bridge.afterRun ? { afterRun: bridge.afterRun } : {}),
			}),
			...(bridge.beforeCompact
				? [
						hook(CompactionTask, {
							beforeCompact: bridge.beforeCompact,
							checkpointSystem: (view) => getCurrentSystemMessage(view.messages),
						}),
					]
				: []),
			hook(ToolTask, {
				beforeTool: (call, _api, context) => bridge.beforeTool(call, context),
				afterTool: (call, result, _api, context) => bridge.afterTool(call, result, context),
			}),
		],
	});
}
