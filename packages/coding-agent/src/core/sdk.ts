import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Agent, type AgentMessage, setDefaultStreamFn, type ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import {
	type AssistantMessage,
	clampThinkingLevel,
	type Message,
	type Model,
	streamSimple,
} from "@earendil-works/pi-ai/compat";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { getAgentDir } from "../config.ts";
import { resolvePath } from "../utils/paths.ts";
import { AgentSession, markRuntimeStreamFunction } from "./agent-session.ts";
import { formatNoModelsAvailableMessage } from "./auth-guidance.ts";
import { CacheWarmer } from "./cache-warmer.ts";
import { getClientIdentity } from "./client-identity.ts";
import { DEFAULT_THINKING_LEVEL } from "./defaults.ts";
import { entryIds, historyEntries, sessionMemoryStorage } from "./durable/history.ts";
import { openDurableHost } from "./durable/host.ts";
import { createDurableBuiltinTools } from "./durable/tools.ts";
import type { ExtensionRunner, LoadExtensionsResult, SessionStartEvent, ToolDefinition } from "./extensions/index.ts";
import { createToolNameMatcher, isMcpToolName } from "./mcp-servers.ts";
import { convertToLlm } from "./messages.ts";
import { findInitialModel } from "./model-resolver.ts";
import { ModelRuntime } from "./model-runtime.ts";
import type { ReloadProjectTrustResolver } from "./project-trust.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import { DefaultResourceLoader } from "./resource-loader.ts";
import { assertValidSessionId, getDefaultSessionDir, SessionManager } from "./session-manager.ts";
import {
	applyToolModifiers,
	DEFAULT_TOOL_NAMES,
	getToolListError,
	isToolModifier,
	SettingsManager,
} from "./settings-manager.ts";
import { time } from "./timings.ts";
import {
	createBashTool,
	createCodingTools,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createPowerShellTool,
	createReadOnlyTools,
	createReadTool,
	createWriteTool,
	withFileMutationQueue,
} from "./tools/index.ts";
import { getBranchSelection, isVirtualModel } from "./virtual-models.ts";

// Preserve the pre-0.81 fallback for extensions that construct Agent instances
// or invoke low-level agent loops without supplying streamFn. Agent core remains
// provider-agnostic and does not import pi-ai/compat itself.
setDefaultStreamFn(streamSimple);

export interface CreateAgentSessionOptions {
	/** Working directory for project-local discovery. Default: process.cwd() */
	cwd?: string;
	/** Global config directory. Default: ~/.pi/agent */
	agentDir?: string;

	/** Canonical model/auth runtime. Defaults to a runtime using agentDir/auth.json and models.json. */
	modelRuntime?: ModelRuntime;

	/** Model to use. Default: from settings, else first available */
	model?: Model<any>;
	/** Thinking level. Default: from settings, else 'medium' (clamped to model capabilities) */
	thinkingLevel?: ThinkingLevel;
	/** Models available for cycling (Ctrl+P in interactive mode) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	/**
	 * Optional default tool suppression mode when no explicit allowlist is provided.
	 *
	 * - "all": start with no tools enabled
	 * - "builtin": disable the default built-in tools (read, bash, edit, write)
	 *   but keep extension/custom tools enabled
	 */
	noTools?: "all" | "builtin";
	/**
	 * Optional allowlist of tool names or patterns, where `*` matches any characters.
	 *
	 * When omitted, pi uses the resolved `defaultTools` setting for the initial
	 * selection when configured. Otherwise it enables the default built-in tools
	 * (read, bash, edit, write). Extension/custom tools remain enabled unless
	 * `noTools` changes that default. When provided, only matching tools are
	 * enabled. MCP tools stay registered for codemode and tool search unless an
	 * entry starts with `mcp__`; then only matching MCP tools are kept. An empty
	 * list, like `noTools: "all"`, disables MCP tools too.
	 *
	 * A list of only `+name` and `-name` entries is not an allowlist: it adds tools
	 * to or removes them from the default selection, like the `defaultTools` setting.
	 * These entries take exact names. Mixing them with plain entries throws.
	 */
	tools?: string[];
	/**
	 * Optional denylist of tool names or patterns to disable. Applies after `tools` when both are
	 * provided, MCP tools included.
	 */
	excludeTools?: string[];
	/** Custom tools to register (in addition to built-in tools). */
	customTools?: ToolDefinition[];

	/** Resource loader. When omitted, DefaultResourceLoader is used. */
	resourceLoader?: ResourceLoader;

	/** Session manager. Default: SessionManager.create(cwd) */
	sessionManager?: SessionManager;

	/** Settings manager. Default: SettingsManager.create(cwd, agentDir) */
	settingsManager?: SettingsManager;
	/** Session start event metadata for extension runtime startup. */
	sessionStartEvent?: SessionStartEvent;
	/** Optional resolver supplying resolveProjectTrust during session reload. */
	resolveProjectTrustOnReload?: ReloadProjectTrustResolver;
}

/** Result from createAgentSession */
export interface CreateAgentSessionResult {
	/** The created session */
	session: AgentSession;
	/** Extensions result (for UI context setup in interactive mode) */
	extensionsResult: LoadExtensionsResult;
	/** Warning if session was restored with a different model than saved */
	modelFallbackMessage?: string;
}

// Re-exports

export * from "./agent-session-runtime.ts";
export type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionFactory,
	InlineExtension,
	SlashCommandInfo,
	SlashCommandSource,
	ToolDefinition,
} from "./extensions/index.ts";
export type { PromptTemplate } from "./prompt-templates.ts";
export type { Skill } from "./skills.ts";
export type { Tool } from "./tools/index.ts";

export {
	withFileMutationQueue,
	// Tool factories (for custom cwd)
	createCodingTools,
	createReadOnlyTools,
	createReadTool,
	createBashTool,
	createEditTool,
	createWriteTool,
	createGrepTool,
	createFindTool,
	createLsTool,
	createPowerShellTool,
};

// Helper Functions

function getDefaultAgentDir(): string {
	return getAgentDir();
}

/** Prompt size of the latest committed assistant response, for cache-warming economics. */
function lastRequestPromptTokens(messages: readonly AgentMessage[]): number {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role !== "assistant") continue;
		const usage = message.usage;
		return usage.input + usage.cacheRead + usage.cacheWrite;
	}
	return 0;
}

async function readDurableResumeState(
	sessionManager: SessionManager,
	modelRuntime: ModelRuntime,
	settingsManager: SettingsManager,
	cwd: string,
	agentDir: string,
): Promise<
	| {
			model?: { provider: string; modelId: string };
			thinkingLevel?: ThinkingLevel;
	  }
	| undefined
> {
	const location = sessionManager.getDurableLocation();
	if (location === undefined && !sessionManager.hasDurableTranscript()) return undefined;
	const storageId = location?.storageId ?? sessionManager.getSessionId();
	assertValidSessionId(storageId);
	const host = await openDurableHost({
		modelRuntime,
		settingsManager,
		cwd,
		storage: sessionManager.isPersisted() ? undefined : sessionMemoryStorage(sessionManager, storageId),
		storageDirectory: join(agentDir, "durable", storageId),
		transcript: { kind: "linked", conversationId: location?.active },
	});
	try {
		const entries = historyEntries(entryIds(storageId), host.mirror.entries);
		const selected = getBranchSelection(entries, (provider, modelId) => modelRuntime.getModel(provider, modelId));
		const configured = host.mirror.agent?.model;
		const configuredModel = configured && modelRuntime.getModel(configured.provider, configured.modelId);
		const model = configuredModel && isVirtualModel(configuredModel) ? configured : (selected ?? configured);
		const assistant = [...entries].findLast(
			(entry): entry is Extract<(typeof entries)[number], { type: "message" }> =>
				entry.type === "message" && entry.message.role === "assistant",
		);
		// Durable's projected assistant message carries the request level; the shared AgentMessage type predates it.
		const recordedThinking =
			assistant?.message.role === "assistant" ? (assistant.message as AssistantMessage).thinkingLevel : undefined;
		return {
			model,
			thinkingLevel: (recordedThinking ?? host.mirror.agent?.thinkingLevel) as ThinkingLevel | undefined,
		};
	} finally {
		await host.close();
	}
}

function legacyTranscriptMessages(sessionManager: SessionManager): AgentMessage[] {
	const { entries, messages } = sessionManager.buildSessionProjection();
	const checkpoint = entries[0]?.sourceEntry;
	const baseline = messages[0];
	if (checkpoint?.type !== "compaction" || baseline?.role !== "system") return messages;

	// The legacy checkpoint preserves active declarations, but replay also needs to distinguish tools
	// removed before it from newly registered tools. Carry those names without importing compacted turns.
	const active = new Set(baseline.toolsAdded?.map(({ name }) => name));
	const removed = new Set(baseline.toolsRemoved?.map(({ name }) => name));
	for (const entry of sessionManager.getBranch(checkpoint.id)) {
		if (entry.type !== "message" || entry.message.role !== "system") continue;
		for (const { name } of entry.message.toolsRemoved ?? []) {
			if (!active.has(name)) removed.add(name);
		}
	}
	if (removed.size === 0) return messages;
	return [{ ...baseline, toolsRemoved: [...removed].map((name) => ({ name })) }, ...messages.slice(1)];
}

/**
 * Create an AgentSession with the specified options.
 *
 * @example
 * ```typescript
 * // Minimal - uses defaults
 * const { session } = await createAgentSession();
 *
 * // With explicit model
 * import { getModel } from '@earendil-works/pi-ai';
 * const { session } = await createAgentSession({
 *   model: getModel('anthropic', 'claude-opus-4-5'),
 *   thinkingLevel: 'high',
 * });
 *
 * // Continue previous session
 * const { session, modelFallbackMessage } = await createAgentSession({
 *   continueSession: true,
 * });
 *
 * // Full control
 * const loader = new DefaultResourceLoader({
 *   cwd: process.cwd(),
 *   agentDir: getAgentDir(),
 *   settingsManager: SettingsManager.create(),
 * });
 * await loader.reload();
 * const { session } = await createAgentSession({
 *   model: myModel,
 *   tools: ["read", "bash"],
 *   resourceLoader: loader,
 *   sessionManager: SessionManager.inMemory(),
 * });
 * ```
 */
export async function createAgentSession(options: CreateAgentSessionOptions = {}): Promise<CreateAgentSessionResult> {
	const cwd = resolvePath(options.cwd ?? options.sessionManager?.getCwd() ?? process.cwd());
	const agentDir = options.agentDir ? resolvePath(options.agentDir) : getDefaultAgentDir();
	let resourceLoader = options.resourceLoader;

	const authPath = options.agentDir ? join(agentDir, "auth.json") : undefined;
	const modelsPath = options.agentDir ? join(agentDir, "models.json") : undefined;
	const modelRuntime = options.modelRuntime ?? (await ModelRuntime.create({ authPath, modelsPath }));

	const settingsManager = options.settingsManager ?? SettingsManager.create(cwd, agentDir);
	const sessionManager = options.sessionManager ?? SessionManager.create(cwd, getDefaultSessionDir(cwd, agentDir));

	if (!resourceLoader) {
		resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
		await resourceLoader.reload();
		time("resourceLoader.reload");
	}

	// Check if session has existing data to restore. Durable history is not in the index branch, so read its active
	// record before resolving defaults; the probe is closed before the real host opens below.
	const existingSession = sessionManager.buildSessionContext();
	const hasExistingSession = sessionManager.hasDurableTranscript() || existingSession.messages.length > 0;
	const durableResume = hasExistingSession
		? await readDurableResumeState(sessionManager, modelRuntime, settingsManager, cwd, agentDir)
		: undefined;
	const hasThinkingEntry =
		sessionManager.getBranch().some((entry) => entry.type === "thinking_level_change") ||
		durableResume?.thinkingLevel !== undefined;

	let model = options.model;
	let modelFallbackMessage: string | undefined;

	// Assistant messages name the physical model that answered, so a virtual selection is only in
	// model_change entries. Durable resume uses the same rule over its projected active entries.
	const sessionModel =
		durableResume?.model ??
		getBranchSelection(sessionManager.getBranch(), (provider, modelId) => modelRuntime.getModel(provider, modelId));

	// If session has data, try to restore model from it
	if (!model && hasExistingSession && sessionModel) {
		const restoredModel = modelRuntime.getModel(sessionModel.provider, sessionModel.modelId);
		if (restoredModel && modelRuntime.hasConfiguredAuth(restoredModel.provider)) {
			model = restoredModel;
		}
		if (!model) {
			modelFallbackMessage = `Could not restore model ${sessionModel.provider}/${sessionModel.modelId}`;
		}
	}

	// If still no model, use findInitialModel (checks settings default, then provider defaults)
	if (!model) {
		const result = await findInitialModel({
			scopedModels: [],
			isContinuing: hasExistingSession,
			defaultProvider: settingsManager.getDefaultProvider(),
			defaultModelId: settingsManager.getDefaultModel(),
			defaultThinkingLevel: settingsManager.getDefaultThinkingLevel(),
			modelThinkingLevels: settingsManager.getAllModelThinkingLevels(),
			modelRuntime,
		});
		model = result.model;
		if (!model) {
			modelFallbackMessage = formatNoModelsAvailableMessage();
		} else if (modelFallbackMessage) {
			modelFallbackMessage += `. Using ${model.provider}/${model.id}`;
		}
	}

	let thinkingLevel = options.thinkingLevel;

	// If session has data, restore thinking level from it
	if (thinkingLevel === undefined && hasExistingSession) {
		thinkingLevel = hasThinkingEntry
			? (durableResume?.thinkingLevel ?? (existingSession.thinkingLevel as ThinkingLevel))
			: (settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL);
	}

	// Fall back to per-model override, then global default
	if (thinkingLevel === undefined && model) {
		const perModel = settingsManager.getModelThinkingLevel(model.provider, model.id);
		if (perModel) {
			thinkingLevel = perModel;
		}
	}
	if (thinkingLevel === undefined) {
		thinkingLevel = settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL;
	}

	// Clamp to model capabilities
	if (!model) {
		thinkingLevel = "off";
	} else {
		thinkingLevel = clampThinkingLevel(model, thinkingLevel) as ThinkingLevel;
	}

	const toolListError = options.tools ? getToolListError(options.tools) : undefined;
	if (toolListError) throw new Error(`Invalid tools option: ${toolListError}`);
	const defaultToolNames = options.noTools ? [] : (settingsManager.getDefaultTools() ?? DEFAULT_TOOL_NAMES);
	// A `tools` list of only `+name`/`-name` entries changes the default selection instead of
	// replacing it, like the `defaultTools` setting.
	const toolModifiers = options.tools?.some(isToolModifier) ? options.tools : undefined;
	const selectedToolNames = toolModifiers ? applyToolModifiers(defaultToolNames, toolModifiers) : options.tools;
	const allowedToolNames = toolModifiers
		? options.noTools === "all"
			? selectedToolNames
			: undefined
		: (options.tools ?? (options.noTools === "all" ? [] : undefined));
	const excludedToolNames = options.excludeTools;
	const isExcludedTool = excludedToolNames ? createToolNameMatcher(excludedToolNames) : undefined;
	const initialActiveToolNames = (selectedToolNames ?? defaultToolNames).filter((name) => !isExcludedTool?.(name));

	// Create convertToLlm wrapper that filters images if blockImages is enabled (defense-in-depth)
	const convertToLlmWithBlockImages = (messages: AgentMessage[]): Message[] => {
		const converted = convertToLlm(messages);
		// Check setting dynamically so mid-session changes take effect
		if (!settingsManager.getBlockImages()) {
			return converted;
		}
		// Filter out ImageContent from all messages, replacing with text placeholder
		return converted.map((msg) => {
			if (msg.role === "user" || msg.role === "toolResult") {
				const content = msg.content;
				if (Array.isArray(content)) {
					const hasImages = content.some((c) => c.type === "image");
					if (hasImages) {
						const filteredContent = content
							.map((c) =>
								c.type === "image" ? { type: "text" as const, text: "Image reading is disabled." } : c,
							)
							.filter(
								(c, i, arr) =>
									// Dedupe consecutive "Image reading is disabled." texts
									!(
										c.type === "text" &&
										c.text === "Image reading is disabled." &&
										i > 0 &&
										arr[i - 1].type === "text" &&
										(arr[i - 1] as { type: "text"; text: string }).text === "Image reading is disabled."
									),
							);
						return { ...msg, content: filteredContent };
					}
				}
			}
			return msg;
		});
	};

	const extensionRunnerRef: { current?: ExtensionRunner } = {};
	const sessionRef: { current?: AgentSession } = {};
	const cacheWarmer = new CacheWarmer(
		modelRuntime,
		sessionManager,
		() => settingsManager.getCacheWarmingMode(),
		async (event) => extensionRunnerRef.current?.emitCacheWarmingDecision(event) ?? event.action,
		// The session index carries no durable traffic, so read the committed transcript the request was built from.
		() => lastRequestPromptTokens(sessionRef.current?.messages ?? []),
	);
	const buildRequestOptions = (options: ModelsSimpleStreamOptions = {}): ModelsSimpleStreamOptions => {
		const providerRetrySettings = settingsManager.getProviderRetrySettings();
		const httpIdleTimeoutMs = settingsManager.getHttpIdleTimeoutMs();
		const effectiveTimeoutMs = httpIdleTimeoutMs === 0 ? 2147483647 : httpIdleTimeoutMs;
		const headerRunner = extensionRunnerRef.current;
		return {
			...options,
			timeoutMs: options.timeoutMs ?? providerRetrySettings.timeoutMs ?? effectiveTimeoutMs,
			websocketConnectTimeoutMs: options.websocketConnectTimeoutMs ?? settingsManager.getWebSocketConnectTimeoutMs(),
			maxRetries: options.maxRetries ?? providerRetrySettings.maxRetries,
			maxRetryDelayMs: options.maxRetryDelayMs ?? providerRetrySettings.maxRetryDelayMs,
			// Replaces the agent loop's default identity.
			identity: getClientIdentity(),
			transformHeaders: async (headers) =>
				headerRunner?.hasHandlers("before_provider_headers")
					? headerRunner.emitBeforeProviderHeaders(headers)
					: headers,
		};
	};
	// Warm only requests for the selected model. Requests a virtual selection routed, or that an
	// extension redirected, may not be repeated by the next request, so warming them could be wasted.
	const cacheContextIsCurrent = (requestModel: Model<any>) => {
		const messages = agent.state.messages;
		return () => {
			const currentModel = agent.state.model;
			const currentMessages = agent.state.messages;
			return (
				currentModel.provider === requestModel.provider &&
				currentModel.id === requestModel.id &&
				messages.length <= currentMessages.length &&
				messages.every((message, index) => currentMessages[index] === message)
			);
		};
	};
	const transformProviderPayload = async (payload: unknown) => {
		const runner = extensionRunnerRef.current;
		if (!runner?.hasHandlers("before_provider_request")) return payload;
		return runner.emitBeforeProviderRequest(payload);
	};
	const handleProviderResponse: NonNullable<ModelsSimpleStreamOptions["onResponse"]> = async (response) => {
		const runner = extensionRunnerRef.current;
		if (!runner?.hasHandlers("after_provider_response")) return;
		await runner.emit({
			type: "after_provider_response",
			status: response.status,
			headers: response.headers,
		});
	};
	const handleProviderStreamEvent: NonNullable<ModelsSimpleStreamOptions["onProviderStreamEvent"]> = async (
		data,
		model,
	) => {
		const runner = extensionRunnerRef.current;
		if (!runner?.hasHandlers("provider_stream_event")) return;
		await runner.emit({
			data,
			type: "provider_stream_event",
			provider: model.provider,
			api: model.api,
			model: model.id,
		});
	};

	const agent = new Agent({
		initialState: {
			systemPrompt: "",
			model,
			thinkingLevel,
			tools: [],
			messages: existingSession.messages,
		},
		convertToLlm: convertToLlmWithBlockImages,
		streamFn: async (model, context, options) => {
			const requestOptions = buildRequestOptions(options);
			// Compaction and summaries use their own routing ids; only session requests
			// replace the cache entry, so warming restarts from them. Keep warming while
			// the current transcript still extends the request's prefix. Agent state may
			// shallow-copy the messages array or refresh the model object without changing
			// the provider request, so top-level object identity is not a valid cache key.
			if (options?.sessionId === sessionManager.getSessionId()) {
				cacheWarmer.start({ model, context, options: requestOptions }, cacheContextIsCurrent(model));
			}
			return modelRuntime.streamSimple(model, context, requestOptions);
		},
		onPayload: transformProviderPayload,
		onResponse: handleProviderResponse,
		onProviderStreamEvent: handleProviderStreamEvent,
		sessionId: sessionManager.getSessionId(),
		transformContext: async (messages) => {
			const runner = extensionRunnerRef.current;
			if (!runner) return messages;
			return runner.emitContext(messages);
		},
		steeringMode: settingsManager.getSteeringMode(),
		followUpMode: settingsManager.getFollowUpMode(),
		transport: settingsManager.getTransport(),
		thinkingBudgets: settingsManager.getThinkingBudgets(),
		maxRetryDelayMs: settingsManager.getProviderRetrySettings().maxRetryDelayMs,
	});
	// This stream resolves auth through modelRuntime, so summaries must not pre-resolve it (#11520).
	markRuntimeStreamFunction(agent.streamFunction, modelRuntime);

	// Restore missing settings metadata for older sessions.
	if (hasExistingSession) {
		if (!hasThinkingEntry) {
			sessionManager.appendThinkingLevelChange(thinkingLevel);
		}
	} else {
		// Save initial model and thinking level for new sessions so they can be restored on resume
		if (model) {
			sessionManager.appendModelChange(model.provider, model.id);
		}
		sessionManager.appendThinkingLevelChange(thinkingLevel);
	}

	const extensionsResult = resourceLoader.getExtensions();
	// Built-ins and SDK custom tools form the host's static base (SDK overrides built-in); extension
	// tools (initial and late, including MCP) are synced into `host.registry` by `AgentSession` so
	// overwrites, removals, and reloads never leave stale definitions behind.
	const toolDefinitions = new Map<string, ToolDefinition>();
	for (const definition of options.customTools ?? []) toolDefinitions.set(definition.name, definition);
	for (const definition of createDurableBuiltinTools(cwd, {
		read: { autoResizeImages: settingsManager.getImageAutoResize() },
		bash: { commandPrefix: settingsManager.getShellCommandPrefix(), shellPath: settingsManager.getShellPath() },
	})) {
		if (!toolDefinitions.has(definition.name)) toolDefinitions.set(definition.name, definition);
	}
	const isAllowedTool = allowedToolNames && createToolNameMatcher(allowedToolNames);
	const keepUnmatchedMcp = allowedToolNames?.length && !allowedToolNames.some((name) => name.startsWith("mcp__"));

	// Use the existing session identity to isolate durable roots and keep in-memory sessions off disk.
	const openDurable = async (sessionId: string) => {
		const location = sessionManager.getDurableLocation();
		const storageId = location?.storageId ?? sessionId;
		assertValidSessionId(storageId);
		const linked = location !== undefined || sessionManager.hasDurableTranscript();
		const messages = linked ? [] : legacyTranscriptMessages(sessionManager);
		const host = await openDurableHost({
			modelRuntime,
			settingsManager,
			model,
			// pi's `off` means "no reasoning", which durable expresses as an absent level rather than a seventh value.
			thinkingLevel: thinkingLevel === "off" ? undefined : thinkingLevel,
			cwd,
			toolDefinitions: [...toolDefinitions.values()].filter(
				({ name }) =>
					!isExcludedTool?.(name) &&
					(!isAllowedTool || isAllowedTool(name) || (keepUnmatchedMcp && isMcpToolName(name))),
			),
			createToolContext: () => extensionRunnerRef.current?.createContext(),
			onAfterToolExecute: () => sessionRef.current?.flushDurableConfig(),
			prepareStreamOptions: (streamOptions) => ({
				onResponse: handleProviderResponse,
				onProviderStreamEvent: handleProviderStreamEvent,
				...buildRequestOptions(streamOptions),
			}),
			onSessionRequest: (requestModel, requestContext, requestOptions) => {
				cacheWarmer.start(
					{ model: requestModel, context: requestContext, options: buildRequestOptions(requestOptions) },
					cacheContextIsCurrent(requestModel),
					estimateContextTokens(requestContext.messages).tokens,
				);
			},
			storage: sessionManager.isPersisted() ? undefined : sessionMemoryStorage(sessionManager, storageId),
			storageDirectory: join(agentDir, "durable", storageId),
			transcript: linked ? { kind: "linked", conversationId: location?.active } : { kind: "legacy", messages },
		});
		try {
			// The session index is the only discovery surface `--resume` and the picker have. Write it at session
			// start, before any message lands: a link written only on the first `message_end` (agent-session) or only
			// when a resumed session already has messages (below) leaves a fresh session invisible - the user cannot
			// find a conversation that demonstrably exists in `durable/`. `setDurableLocation` writes the header with
			// the location and the durable-transcript link in one flush, and appends the link itself if it is missing.
			sessionManager.setDurableLocation({
				storageId,
				active: host.conversation.id,
				branches: [host.conversation.id],
				directory: join(agentDir, "durable", storageId),
			});
			return host;
		} catch (error) {
			await host.close();
			throw error;
		}
	};
	const initialId = sessionManager.getSessionId();
	const durable = await openDurable(initialId);
	if (durableResume) {
		const restoredModel =
			!options.model &&
			sessionModel &&
			model &&
			model.provider === sessionModel.provider &&
			model.id === sessionModel.modelId
				? sessionModel
				: undefined;
		const selectedModel = options.model
			? { provider: options.model.provider, modelId: options.model.id }
			: restoredModel;
		const restoredThinking = options.thinkingLevel === undefined ? durableResume.thinkingLevel : undefined;
		if (selectedModel || restoredThinking !== undefined) {
			await durable.conversation.configure(
				{
					...(selectedModel ? { model: selectedModel } : {}),
					...(restoredThinking === undefined
						? {}
						: { thinkingLevel: restoredThinking === "off" ? null : restoredThinking }),
				},
				BACKGROUND_CONTEXT,
			);
		}
	}

	const session = new AgentSession({
		agent,
		sessionManager,
		settingsManager,
		cwd,
		scopedModels: options.scopedModels,
		resourceLoader,
		customTools: options.customTools,
		modelRuntime,
		cacheWarmer,
		initialActiveToolNames,
		usesDefaultTools: (options.tools === undefined || toolModifiers !== undefined) && !options.noTools,
		defaultToolModifiers: toolModifiers,
		allowedToolNames,
		excludedToolNames,
		extensionRunnerRef,
		sessionStartEvent: options.sessionStartEvent,
		resolveProjectTrustOnReload: options.resolveProjectTrustOnReload,
		durable,
		durableReopen: { initialId, open: openDurable },
	});
	sessionRef.current = session;
	await session.flushDurableConfig();

	return {
		session,
		extensionsResult,
		modelFallbackMessage,
	};
}
