/**
 * AgentSession - Core abstraction for agent lifecycle and session management.
 *
 * This class is shared between all run modes (interactive, print, rpc).
 * It encapsulates:
 * - Agent state access
 * - Event subscription with automatic session persistence
 * - Model and thinking level management
 * - Compaction (manual and auto)
 * - Bash execution
 * - Session switching and branching
 *
 * Modes use this class and add their own I/O layer on top.
 */

import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { BACKGROUND_CONTEXT, type Context, withCancel } from "@earendil-works/chord/context";
import { copyJson, type JsonRepresentation, type JsonValue } from "@earendil-works/chord/json";
import {
	type AfterToolCallContext,
	type AfterToolCallResult,
	type Agent,
	type AgentContext,
	type AgentEvent,
	type AgentMessage,
	type AgentState,
	type AgentTool,
	type AgentToolCallOutcome,
	type BeforeToolCallContext,
	type BeforeToolCallResult,
	type PrepareNextTurnContext,
	runToolCall,
	type StreamFn,
	type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
	type AssistantMessageEvent,
	contentText,
	getCurrentSystemMessage,
	getCurrentTools,
	lazyStream,
	type Context as ModelContext,
	type ModelsSimpleStreamOptions,
	retryDelayMs,
} from "@earendil-works/pi-ai";
import type {
	Api,
	AssistantMessage,
	AuthResult,
	ImageContent,
	Message,
	Model,
	ProviderHeaders,
	SystemMessage,
	TextContent,
	ToolResultMessage,
	Usage,
} from "@earendil-works/pi-ai/compat";
import {
	clampThinkingLevel,
	cleanupSessionResources,
	getSupportedThinkingLevels,
	isContextOverflow,
	isRecoverableLength,
	isRetryableAssistantError,
	modelsAreEqual,
	type RetryCallbacks,
	resetApiProviders,
	streamSimple,
} from "@earendil-works/pi-ai/compat";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
	type AgentChange,
	AssistantEntry,
	type CompactionHooks,
	type CompactionReason,
	type ContextEdit,
	type Conversation,
	ConversationBusy,
	type Cursor,
	CompactionEntry as DurableCompactionEntry,
	type EntryDraft,
	type EntryId,
	type EntryRecord,
	type GenerationHooks,
	type HookApi,
	type InputSubmissionDraft,
	type JsonObject,
	LiveDoc,
	type LiveState,
	type CompactionResult as NativeCompactionResult,
	type RunFailure,
	type SettledSubmissionRecord,
	SystemEntry,
	type TaskId,
	type ToolExecutionResult,
	type ToolHookCall,
	type ToolRegistration,
	UsageDoc,
	UserEntry,
} from "@earendil-works/pi-durable";
import { CODEMODE_STORE_ENTRY_TYPE } from "@earendil-works/pi-durable/codemode";
import { getThemeByName, theme } from "../modes/interactive/theme/theme.ts";
import { stripFrontmatter } from "../utils/frontmatter.ts";
import { processImage } from "../utils/image-process.ts";
import { sleep } from "../utils/sleep.ts";
import { normalizeToolResultImages } from "../utils/tool-result-images.ts";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "./auth-guidance.ts";
import { type BashResult, executeBashWithOperations } from "./bash-executor.ts";
import { generateBugReportSummary } from "./bug-report.ts";
import type { CacheWarmer, CacheWarmingStatus } from "./cache-warmer.ts";
import {
	type CompactionPreparation,
	type CompactionResult,
	calculateContextTokens,
	collectEntriesForBranchSummary,
	compact,
	estimateContextTokens,
	estimateProjectedContextTokens,
	estimateTokens,
	generateBranchSummary,
	prepareCompaction,
	shouldCompact,
} from "./compaction/index.ts";
import { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "./defaults.ts";
import {
	appCompactionSummary,
	committedCompaction,
	durableCompactionPreparation,
	ManualCompactionMetadata,
	manualCompactionTranscript,
	readCompactionSummary,
} from "./durable/compaction.ts";
import {
	CUSTOM_ENTRY_KIND,
	type DurableRetryControl,
	isTruncatedToolRound,
	projectEntriesToMessages,
	projectEntryMessages,
	publishMirrorAdvance,
	runTransition,
	TRUNCATED_TOOL_CALL_REASON,
} from "./durable/events.ts";
import {
	CONTEXT_EDIT_ENTRY_KIND,
	entryIds,
	exactEntry,
	historyEntries,
	historyTree,
	inheritSessionMemory,
	scanHistory,
	TREE_LABEL_KIND,
} from "./durable/history.ts";
import { createDurableHooksExtension } from "./durable/hooks.ts";
import {
	CODEMODE_INTERNAL_PREFIX,
	type DurableHost,
	type PendingToolLoadout,
	readToolLoadout,
	syncDurableExtensionTools,
} from "./durable/host.ts";
import { exportSessionToHtml, type ToolHtmlRenderer } from "./export-html/index.ts";
import { createToolHtmlRenderer } from "./export-html/tool-renderer.ts";
import {
	type AgentActivityOutcome,
	type BeforeAgentStartEventResult,
	type BoundaryContextPreview,
	type ContextUsage,
	type ExecuteToolOptions,
	type ExtensionCommandContextActions,
	type ExtensionErrorListener,
	type ExtensionMode,
	ExtensionRunner,
	type ExtensionUIContext,
	type InputSource,
	type MessageEndEvent,
	type MessageStartEvent,
	type MessageUpdateEvent,
	type ProjectTrustContext,
	type ReplacedSessionContext,
	type SessionBeforeCompactResult,
	type SessionBeforeTreeResult,
	type SessionBoundaryDraft,
	type SessionCompactFailedEvent,
	type SessionStartEvent,
	type ShutdownHandler,
	type ToolDefinition,
	type ToolExecutionEndEvent,
	type ToolExecutionStartEvent,
	type ToolExecutionUpdateEvent,
	type ToolExposure,
	type ToolInfo,
	type ToolLoadout,
	type TreePreparation,
	type TurnStartEvent,
	wrapRegisteredTools,
} from "./extensions/index.ts";
import { emitSessionShutdownEvent } from "./extensions/runner.ts";
import { createToolNameMatcher, isMcpToolName } from "./mcp-servers.ts";
import {
	type BashExecutionMessage,
	COMPACTION_SUMMARY_PREFIX,
	COMPACTION_SUMMARY_SUFFIX,
	type CustomMessage,
	convertToLlm,
	createBranchSummaryMessage,
} from "./messages.ts";
import { ModelRegistry } from "./model-registry.ts";
import type { ModelRuntime } from "./model-runtime.ts";
import { NestedToolCallRunner } from "./nested-tool-calls.ts";
import type { ReloadProjectTrustResolver } from "./project-trust.ts";
import { expandPromptTemplate, type PromptTemplate } from "./prompt-templates.ts";
import type { ResourceExtensionPaths, ResourceLoader, ResourceLoaderReloadOptions } from "./resource-loader.ts";
import { exportSessionToJsonl } from "./session-export.ts";
import {
	type BranchSummaryEntry,
	type CompactionEntry,
	type ContextEditEntry,
	getLatestCompactionEntry,
	type ReadonlySessionManager,
	type SessionEntry,
	SessionManager,
	type SessionProjection,
	type UsageEntry,
} from "./session-manager.ts";
import {
	applyToolModifiers,
	type CacheWarmingMode,
	DEFAULT_TOOL_NAMES,
	type SettingsManager,
} from "./settings-manager.ts";
import type { SlashCommandInfo } from "./slash-commands.ts";
import { BUILTIN_PATH_PREFIX, createSyntheticSourceInfo, isSyntheticPath, type SourceInfo } from "./source-info.ts";
import {
	buildSystemPrompt,
	buildSystemPromptSections,
	diffSystemPromptSections,
	type NormalizedBuildSystemPromptOptions,
	normalizeBuildSystemPromptOptions,
} from "./system-prompt.ts";
import { type BashOperations, createLocalBashOperations } from "./tools/bash.ts";
import { createAllToolDefinitions } from "./tools/index.ts";
import { createToolDefinitionFromAgentTool } from "./tools/tool-definition-wrapper.ts";
import { addUsageToTotals, combineUsage, createUsageTotals } from "./usage-totals.ts";
import {
	findLatestResponse,
	getBranchSelection,
	getVirtualModelState,
	isVirtualModel,
	type ModelRoute,
	VIRTUAL_MODEL_STATE_ENTRY,
	type VirtualModelStateData,
} from "./virtual-models.ts";

/**
 * Stream functions that resolve auth through a given ModelRuntime themselves, such as the one
 * createAgentSession installs. Summaries sent through them must not pass pre-resolved credentials:
 * the runtime would take them as an explicit API key instead of the stored OAuth login (#11520).
 */
const runtimeStreamFunctions = new WeakMap<StreamFn, ModelRuntime>();

/** Mark `streamFn` as resolving auth through `modelRuntime` on its own. */
export function markRuntimeStreamFunction(streamFn: StreamFn, modelRuntime: ModelRuntime): void {
	runtimeStreamFunctions.set(streamFn, modelRuntime);
}

// ============================================================================
// Skill Block Parsing
// ============================================================================

/** Parsed skill block from a user message */
export interface ParsedSkillBlock {
	name: string;
	location: string;
	content: string;
	userMessage: string | undefined;
}

/**
 * Parse a skill block from message text.
 * Returns null if the text doesn't contain a skill block.
 */
export function parseSkillBlock(text: string): ParsedSkillBlock | null {
	const match = text.match(/^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/);
	if (!match) return null;
	return {
		name: match[1],
		location: match[2],
		content: match[3],
		userMessage: match[4]?.trim() || undefined,
	};
}

/** Tool execution events of calls a tool made through `ctx.executeTool()` carry `parentToolCallId`. */
type WithParentToolCallId<E> = E extends {
	type: "tool_execution_start" | "tool_execution_update" | "tool_execution_end";
}
	? E & { parentToolCallId?: string }
	: E;

/** Session-specific events that extend the core AgentEvent */
export type AgentSessionEvent =
	| WithParentToolCallId<Exclude<AgentEvent, { type: "agent_end" }>>
	| {
			type: "agent_end";
			messages: AgentMessage[];
			willRetry: boolean;
			failure?: RunFailure;
	  }
	| { type: "conversation_update" }
	| { type: "agent_settled"; aborted: boolean }
	| {
			type: "queue_update";
			steering: readonly string[];
			followUp: readonly string[];
	  }
	| { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
	| { type: "entry_appended"; entry: SessionEntry }
	| { type: "session_info_changed"; name: string | undefined }
	| { type: "thinking_level_changed"; level: ThinkingLevel }
	| {
			type: "compaction_end";
			reason: "manual" | "threshold" | "overflow";
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| {
			type: "summarization_retry_scheduled";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| { type: "summarization_retry_attempt_start"; source: "branchSummary" }
	| {
			type: "summarization_retry_attempt_start";
			source: "compaction";
			reason: "manual" | "threshold" | "overflow";
	  }
	| { type: "summarization_retry_finished" }
	| { type: "bash_execution_update"; id?: string; delta: string };

/** Listener function for agent session events */
export type AgentSessionEventListener = (event: AgentSessionEvent) => void;

// ============================================================================
// Types
// ============================================================================

function withoutDeletedHeaders(headers: ProviderHeaders | undefined): Record<string, string> | undefined {
	return headers
		? Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== null))
		: undefined;
}

const GENERATED_SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface AgentSessionConfig {
	agent: Agent;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	cwd: string;
	/** Models to cycle through with Ctrl+P (from --models flag) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	/** Resource loader for extensions, skills, prompts, themes, context files, and system prompt */
	resourceLoader: ResourceLoader;
	/** SDK custom tools registered outside extensions */
	customTools?: ToolDefinition[];
	/** Canonical model/auth runtime used by coding-agent internals. */
	modelRuntime: ModelRuntime;
	/**
	 * Durable host opened beside this session (packet P1). Present only when the session was created through
	 * `createAgentSession()` with a model. Nothing reads it yet: the pi-agent-core path stays authoritative until the
	 * mirror packets land. `dispose()` closes it.
	 */
	durable?: DurableHost;
	/** Reopen the SDK's host if the existing SessionManager changes identity in place. */
	durableReopen?: { initialId: string; open: (sessionId: string) => Promise<DurableHost> };
	/** Keeps the prompt cache entry of the last session request warm. */
	cacheWarmer?: Pick<CacheWarmer, "cancel" | "status" | "onAgentSettled" | "onModeChanged" | "onWarmed">;
	/** Initial active built-in tool names. Default: [read, bash, edit, write] */
	initialActiveToolNames?: string[];
	/**
	 * Whether the initial tools come from the `defaultTools` setting. When true, a resumed session
	 * replaces them with the loadout its transcript records, with `defaultToolModifiers` applied, and
	 * reload activates tools newly added to the setting. Tools removed from it stay active.
	 */
	usesDefaultTools?: boolean;
	/**
	 * `+name`/`-name` entries applied on top of the `defaultTools` setting, from `--tools`. Reload
	 * applies them to the reloaded setting too, so a removed tool stays removed.
	 */
	defaultToolModifiers?: string[];
	/**
	 * Optional allowlist of tool names or patterns (`*` matches any characters). When provided, only
	 * matching tools are exposed. A non-empty list without `mcp__` entries also keeps MCP tools
	 * registered for codemode and tool_search; only tool_search can declare them. An empty list
	 * exposes no tools.
	 */
	allowedToolNames?: string[];
	/** Optional denylist of tool names or patterns. When provided, matching tools are not exposed. */
	excludedToolNames?: string[];
	/**
	 * Override base tools (useful for custom runtimes).
	 *
	 * These are synthesized into minimal ToolDefinitions internally so AgentSession can keep
	 * a definition-first registry even when callers provide plain AgentTool instances.
	 */
	baseToolsOverride?: Record<string, AgentTool>;
	/** Mutable ref used by Agent to access the current ExtensionRunner */
	extensionRunnerRef?: { current?: ExtensionRunner };
	/** Session start event metadata emitted when extensions bind to this runtime. */
	sessionStartEvent?: SessionStartEvent;
	/** Optional resolver that supplies resolveProjectTrust during reload() when project resources appear. */
	resolveProjectTrustOnReload?: ReloadProjectTrustResolver;
}

export interface ExtensionBindings {
	uiContext?: ExtensionUIContext;
	mode?: ExtensionMode;
	commandContextActions?: ExtensionCommandContextActions;
	abortHandler?: () => void;
	shutdownHandler?: ShutdownHandler;
	onError?: ExtensionErrorListener;
}

export type QueuedInputDisposition = "handled" | "queued";
export type PromptDisposition = QueuedInputDisposition | "started";

/** Options for AgentSession.prompt() */
export interface PromptOptions {
	/** Whether to dispatch extension commands and expand skill commands and prompt templates (default: true) */
	expandPromptTemplates?: boolean;
	/** Image attachments */
	images?: ImageContent[];
	/** When streaming, how to queue the message: "steer" (interrupt) or "followUp" (wait). Required if streaming. */
	streamingBehavior?: "steer" | "followUp";
	/** Source of input for extension input event handlers. Defaults to "interactive". */
	source?: InputSource;
	/** Internal hook used by RPC mode to observe how an accepted prompt was dispatched. Not called if the prompt is rejected. */
	preflightResult?: (disposition: PromptDisposition) => void;
}

/** Options for model/thinking mutations. */
export interface ModelMutationOptions {
	/** Persist the new value to global defaults. Defaults to session-only. */
	persist?: boolean;
}

/** Result from cycleModel() */
export interface ModelCycleResult {
	model: Model<any>;
	thinkingLevel: ThinkingLevel;
	/** Whether cycling through scoped models (--models flag) or all available */
	isScoped: boolean;
}

/** Session statistics for /session command */
export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage?: ContextUsage;
}

interface ToolDefinitionEntry {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
}

function estimateMessagesTokens(messages: AgentMessage[]): number {
	let tokens = 0;
	for (const message of messages) {
		tokens += estimateTokens(message);
	}
	return tokens;
}

// ============================================================================
// AgentSession Class
// ============================================================================

/**
 * Index of the model to cycle to, or undefined when there is nothing to switch to.
 * When the current model is not in the list (currentIndex -1), forward picks the first
 * entry and backward the last, so a one-entry list still selects its only model.
 */
function getNextCycleIndex(
	currentIndex: number,
	length: number,
	direction: "forward" | "backward",
): number | undefined {
	if (length === 0) return undefined;
	if (currentIndex === -1) return direction === "forward" ? 0 : length - 1;
	if (length === 1) return undefined;
	return direction === "forward" ? (currentIndex + 1) % length : (currentIndex - 1 + length) % length;
}

interface DurableCompactionPlan {
	tokensBefore: number;
	provided?: CompactionResult;
	generated?: CompactionResult;
	declined?: Error;
	usage?: Usage;
}

type PendingBoundaryInput = {
	text: string;
	images: ImageContent[] | undefined;
	behavior: "steer" | "followUp";
	expand: boolean;
	source: InputSource;
	preflightResult?: (disposition: PromptDisposition) => void;
	done: PromiseWithResolvers<PromptDisposition>;
};

export class AgentSession {
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;

	private _scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	// Event subscription state
	private _unsubscribeAgent?: () => void;
	private _runCancellation?: ReturnType<typeof withCancel>;
	private _eventListeners: AgentSessionEventListener[] = [];
	private _promptPreflightCount = 0;
	private _idleWaitPromise: Promise<void> | undefined;
	private _resolveIdleWait: (() => void) | undefined;

	// Compaction state
	private _compactionAbortController: AbortController | undefined = undefined;
	private _manualCompactionPending = false;
	private _autoCompactionAbortController: AbortController | undefined = undefined;
	private readonly _manualCompactionPlans = new Map<TaskId, DurableCompactionPlan>();
	private readonly _durableCompactionEvents = new Map<TaskId<NativeCompactionResult>, Promise<void>>();
	private _overflowRecoveryAttempted = false;

	// Branch summarization state
	private _branchSummaryAbortController: AbortController | undefined = undefined;

	// Retry state
	private _retryAbortController: AbortController | undefined = undefined;
	private _retryAttempt = 0;
	/**
	 * Failed response that the next request repeats, set by auto-retry and overflow recovery. The
	 * retry is routed with it as `failed`, since the context no longer contains it.
	 */
	private _failedResponse: AssistantMessage | undefined;

	// Bash execution state
	private readonly _bashAbortControllers = new Set<AbortController>();
	private _pendingBashMessages: BashExecutionMessage[] = [];
	private _durableBashFlush?: Promise<void>;

	// Extension system
	private _extensionRunner!: ExtensionRunner;
	private _turnIndex = 0;
	private readonly _entryIdsByMessage = new WeakMap<object, string>();
	private readonly _boundaryDispatchedMessages = new WeakSet<object>();
	private _lastActivityOutcome: AgentActivityOutcome = "completed";

	private _resourceLoader: ResourceLoader;
	private _customTools: ToolDefinition[];
	private _baseToolDefinitions: Map<string, ToolDefinition> = new Map();
	private _cwd: string;
	private _extensionRunnerRef?: { current?: ExtensionRunner };
	private _initialActiveToolNames?: string[];
	/**
	 * Tools of the restored or reloaded loadout that are not registered yet, such as tools of MCP
	 * servers that are still connecting. They are activated when they are registered, and dropped when
	 * `setActiveToolsByName()` deactivates a tool of that loadout or the next agent run starts.
	 */
	private _pendingToolNames = new Set<string>();
	/** The restored or reloaded loadout that `_pendingToolNames` belongs to. */
	private _restoredToolNames = new Set<string>();
	private _usesDefaultTools: boolean;
	private _defaultToolModifiers: string[];
	/** Matches the `--tools` entries: tool names or patterns. */
	private _allowedTools?: (name: string) => boolean;
	/**
	 * Whether the allowlist filters MCP tools: it is empty (`--no-tools`) or names an MCP tool
	 * (`mcp__*`). Otherwise it keeps MCP tools registered for codemode and tool_search.
	 */
	private _allowlistFiltersMcp = false;
	private _excludedTools?: (name: string) => boolean;
	private _baseToolsOverride?: Record<string, AgentTool>;
	private _sessionStartEvent: SessionStartEvent;
	private _extensionUIContext?: ExtensionUIContext;
	private _extensionMode: ExtensionMode = "print";
	private _extensionCommandContextActions?: ExtensionCommandContextActions;
	private _extensionAbortHandler?: () => void;
	private _extensionShutdownHandler?: ShutdownHandler;
	private _extensionErrorListener?: ExtensionErrorListener;
	private _extensionErrorUnsubscriber?: () => void;
	// Set by bindExtensions(): reload() restarts extensions only if the host started them.
	private _extensionsBound = false;

	private _modelRuntime: ModelRuntime;
	private _durable?: DurableHost;
	private _durableId?: string;
	private readonly _openDurable?: (sessionId: string) => Promise<DurableHost>;
	private _durableRekey?: Promise<void>;
	private _durableClosing?: Promise<void>;
	private _durableConfigQueue: Promise<void> = Promise.resolve();
	/** Latest local intents, visible to synchronous readers until their queued writes settle. */
	private _pendingDurableToolLoadout?: PendingToolLoadout;
	private _pendingDurableThinking?: { level: ThinkingLevel };
	private _suppressInitialDurableLoadout = false;
	/** Tool description overrides produced by extension `prepareLoadout` hooks, bridged as durable tool wraps. */
	private _preparedToolDescriptions: Map<string, string> = new Map();
	/** Decisions captured in durable's `beforeTool` for blocked calls so `afterTool` applies exact reason and terminate control. */
	private readonly _blockedToolDecisions = new Map<string, { reason: string; terminate?: boolean }>();
	/** Call IDs terminated by a blocking `tool_call` handler so `tool_execution_end` exposes `result.terminate = true`. */
	private readonly _terminatedToolCallIds = new Set<string>();
	/** Call IDs whose `tool_call` handlers already ran before parking at a gate to refresh durable's registry snapshot. */
	private readonly _toolCallGatePassed = new Set<string>();
	/** Assistant `message_end` extension dispatches already executed in `afterResponse` before commit. */
	private _durableAssistantMessageEndHandled = 0;
	/** Whether `afterResponse` already dispatched `turn_start`/`message_start` before a fast response committed. */
	private _durablePreEmittedAssistantStart = false;
	/** Whether live provider stream forwarding already emitted `turn_start`/`message_start` for the active generation. */
	private _durableLiveAssistantActive = false;
	/** Provider-side partial, available before durable's throttled progress commit. */
	private _durableLiveAssistantPartial?: AssistantMessage;
	/** Whether turn 0 `turn_start` extension handlers already ran before durable request preparation. */
	private _durableTurnStartPreEmitted = false;
	/** Whether the durable presentation currently has an open turn. */
	private _durableTurnActive = false;
	/** Entry window the compatibility transcript (`agent.state.messages`) was last projected from. */
	private _legacyTranscriptKey = "";
	/** Usage commits this session started and the stats reader must join before it reports totals. */
	private readonly _durableUsageWrites = new Set<Promise<void>>();
	/** Serialized durable lifecycle event dispatch queue when extension handlers are present. */
	private _durableEventQueue: Promise<void> = Promise.resolve();
	private _durableEventPending = 0;
	/** Parallel model-tool preflights wait here before any call can execute. */
	private _durableToolPreflight?: {
		readonly callIds: ReadonlySet<string>;
		readonly completed: Set<string>;
		readonly done: PromiseWithResolvers<void>;
	};
	/** The conversation abort mark, exposed to the preflight barrier without waiting for task idle. */
	private _durableAbortMark?: Promise<unknown>;
	/** Caller intent consumed by the next settlement; separate from `_durableAbortMark`, which only spans `abort()`. */
	private _durableAbortIntent = false;
	/**
	 * Counts `abort()` calls, so an input intake can tell whether the caller stopped the run the input was meant for
	 * while the intake waited. The intent flag alone cannot: an abort before the intake must not keep its input queued.
	 */
	private _durableAbortEpoch = 0;
	/** Initial prompt callers with tool_call handlers wait until the first response either preflights or settles. */
	private _durablePromptToolGate?: PromiseWithResolvers<void>;
	private _durablePromptToolRoundStarted = false;
	/** Boundary drafts keyed by answer entry while durable post-run decisions are pending. */
	private readonly _durableTurnEndDrafts = new Map<string, SessionBoundaryDraft[]>();
	/** Starting input events wait for any system entries committed by request preparation. */
	private _durableStartingMessages?: AgentSessionEvent[];
	/** Suppresses presentation of the next durable write whose intent is a pre-generation abort record. */
	private _suppressNextDurableEntryPresentation = false;
	private _emittingAgentSettled = false;
	/** Set while the run-end events (an `agent_end` extension handler) are emitted. */
	private _emittingRunEnd = false;
	/** Resolvers waiting for every prompt intake in flight to finish admitting. */
	private readonly _preflightWaiters: Array<() => void> = [];
	private _deferredSettledActions: Array<() => Promise<void>> = [];
	/** A durable turn_end continuation waiting for the run's final boundary to release it. */
	private _durableTurnEndContinue = false;
	private _durableTurnEndRunId?: TaskId;
	private _durableTurnEndFollowUps: PendingBoundaryInput[] = [];
	/** Transient callback-scoped state while durable `turn_end` or `agent_before_settle` boundary hooks execute. */
	private _turnEndBoundaryActive = false;
	private _isBeforeSettle = false;
	private _abortDuringBeforeSettle = false;
	private _holdingPreSettleCustomMessages = false;
	private _suppressTurnEndRunEnd = 0;
	private _suppressTurnEndAgentStart = 0;
	private _pendingPreSettleWrites: Array<{ appMessage: CustomMessage<unknown>; done: PromiseWithResolvers<void> }> =
		[];
	private _pendingBoundaryInputs: PendingBoundaryInput[] = [];
	/** Guard state while `before_agent_start` runs before durable admission. */
	private _beforeAgentStartActive = false;
	private _beforeAgentStartAborted = false;
	private _beforeAgentStartDone?: Promise<void>;
	private _pendingPreStartWrites: Array<{ appMessage: CustomMessage<unknown>; done: PromiseWithResolvers<void> }> = [];
	private readonly _pendingNextTurnMessages: CustomMessage<unknown>[] = [];
	/** Durable retry tracking: attempt count of the active retry cycle and any cancelled retry task. */
	private _durableRetryAttempt = 0;
	private _cancelledRetryTaskId: TaskId | undefined;
	/** Last failed provider response on the durable path, passed as `failed` on the next virtual-model retry. */
	private _durableFailedResponse: AssistantMessage | undefined;
	/** Whether recoverable length-stop overflow compaction was already attempted for the current durable turn. */
	private _durableOverflowAttempted = false;
	/** Routed thinking level for the in-flight virtual-model request, applied in durable's `afterResponse` hook. */
	private _pendingRoutedThinkingLevel: ThinkingLevel | undefined;
	private _cacheWarmer?: Pick<CacheWarmer, "cancel" | "status" | "onAgentSettled" | "onModeChanged" | "onWarmed">;

	// Tool registry for extension getTools/setTools
	private _toolRegistry: Map<string, AgentTool> = new Map();
	/** Created on the first `ctx.executeTool()` call. */
	private _nestedToolCalls: NestedToolCallRunner | undefined;
	/** Declared tools whose declarations requests leave out, from `prepareLoadout` hooks. */
	private _hiddenDeclarations: ReadonlySet<string> = new Set();
	private _toolDefinitions: Map<string, ToolDefinitionEntry> = new Map();
	private _toolPromptSnippets: Map<string, string> = new Map();
	private _toolPromptGuidelines: Map<string, string[]> = new Map();

	private _baseSystemPromptOptions!: NormalizedBuildSystemPromptOptions;
	/** Prompt options after before_agent_start mutations for the active run. */
	private _runSystemPromptOptions?: NormalizedBuildSystemPromptOptions;
	private _resolveProjectTrustOnReload?: ReloadProjectTrustResolver;

	constructor(config: AgentSessionConfig) {
		this.agent = config.agent;
		this.sessionManager = config.sessionManager;
		this.settingsManager = config.settingsManager;
		this._scopedModels = config.scopedModels ?? [];
		this._resourceLoader = config.resourceLoader;
		this._customTools = config.customTools ?? [];
		this._cwd = config.cwd;
		this._modelRuntime = config.modelRuntime;
		this._durable = config.durable;
		this._durableId = config.durableReopen?.initialId;
		this._openDurable = config.durableReopen?.open;
		this._resolveProjectTrustOnReload = config.resolveProjectTrustOnReload;
		this._cacheWarmer = config.cacheWarmer;
		if (this._cacheWarmer) {
			this._cacheWarmer.onWarmed = (entry) => this._emit({ type: "entry_appended", entry });
		}
		this._extensionRunnerRef = config.extensionRunnerRef;
		this._initialActiveToolNames = config.initialActiveToolNames;
		this._usesDefaultTools = config.usesDefaultTools ?? false;
		this._defaultToolModifiers = config.defaultToolModifiers ?? [];
		if (config.allowedToolNames) {
			this._allowedTools = createToolNameMatcher(config.allowedToolNames);
			this._allowlistFiltersMcp =
				config.allowedToolNames.length === 0 || config.allowedToolNames.some((entry) => entry.startsWith("mcp__"));
		}
		this._excludedTools = config.excludedToolNames ? createToolNameMatcher(config.excludedToolNames) : undefined;
		this._baseToolsOverride = config.baseToolsOverride;
		this._sessionStartEvent = config.sessionStartEvent ?? { type: "session_start", reason: "startup" };

		// Always subscribe to agent events for internal handling
		// (session persistence, extensions, auto-compaction, retry logic)
		if (this._durable) this._bindDurableMirror(this._durable);
		else this._unsubscribeAgent = this.agent.subscribe(this._handleAgentEvent);
		this._installAgentToolHooks();
		this._installAgentNextTurnRefresh();
		this._installAgentRequestProjection();
		this._installAgentBoundaryHooks();
		this._installHiddenDeclarationsProjection();
		this._installAgentForcedPromptProjection();

		const hasExplicitLoadout =
			config.initialActiveToolNames !== undefined ||
			config.usesDefaultTools === true ||
			config.allowedToolNames !== undefined ||
			config.excludedToolNames !== undefined;
		this._suppressInitialDurableLoadout = this._durable !== undefined && !hasExplicitLoadout;
		try {
			this._buildRuntime({
				activeToolNames: this._initialActiveToolNames,
				includeAllExtensionTools: true,
			});
			if (this._usesDefaultTools) this._restoreToolsFromTranscript(this._defaultToolModifiers);
		} finally {
			this._suppressInitialDurableLoadout = false;
		}
	}

	/**
	 * Record a usage entry the session index received in the durable ledger, in the same unattributed bucket
	 * that already carries compaction and branch-summary spend. The cache warmer is the only such writer.
	 */
	private _recordDurableUsage(host: DurableHost, entry: UsageEntry): void {
		if (host !== this._durable) return;
		const conversationId = host.conversation.id;
		const recorded = copyJson(entry.usage, { omitUndefinedProperties: true }) as JsonRepresentation<Usage>;
		const write = host.conversation
			.commit(async (tx) => {
				const { tools } = await tx.doc(UsageDoc, conversationId);
				const key = `coding-agent.${entry.kind}`;
				const previous = tools[key];
				tools[key] = previous ? combineUsage(previous, entry.usage) : recorded;
			}, BACKGROUND_CONTEXT)
			.catch((error: unknown) => {
				console.error("Could not record session usage in the durable ledger", error);
			});
		this._durableUsageWrites.add(write);
		void write.finally(() => this._durableUsageWrites.delete(write));
	}

	/** Wait for usage commits this session queued, so a stats read includes spend it just published. */
	private async _flushDurableUsageWrites(): Promise<void> {
		while (this._durableUsageWrites.size > 0) await Promise.all([...this._durableUsageWrites]);
	}

	private _setDurableSessionProjection(host: DurableHost, enabled: boolean): void {
		this.sessionManager.setDurableSessionProjectionProvider(
			enabled
				? () => {
						if (this._durable !== host || host.mirror.ended) return undefined;
						const entries: SessionEntry[] = [];
						let parentId: string | null = null;
						for (const entry of historyEntries(this._historyIds(), host.mirror.entries)) {
							const projected: SessionEntry = { ...entry, parentId };
							entries.push(projected);
							parentId = projected.id;
							if (
								projected.type === "message" &&
								projected.message.role === "assistant" &&
								projected.message.thinkingLevel
							) {
								const levelEntry: SessionEntry = {
									type: "thinking_level_change",
									id: `${projected.id}:thinking-level`,
									parentId,
									timestamp: projected.timestamp,
									thinkingLevel: projected.message.thinkingLevel,
								};
								entries.push(levelEntry);
								parentId = levelEntry.id;
							}
						}
						return { entries, leafId: parentId };
					}
				: undefined,
		);
	}

	private _bindDurableMirror(host: DurableHost): void {
		this._setDurableSessionProjection(host, false);
		this.sessionManager.setUsageSink((entry) => this._recordDurableUsage(host, entry));
		this.sessionManager.setDurableCodemodeEntriesProvider(() =>
			historyEntries(this._historyIds(), host.mirror.entries).filter(
				(entry): entry is Extract<SessionEntry, { type: "custom" }> =>
					entry.type === "custom" && entry.customType === CODEMODE_STORE_ENTRY_TYPE,
			),
		);
		host.setVirtualModelRouter(
			async (model, messages, options) => {
				const route = await this._routeDurableVirtualModel(model, messages, options);
				this._pendingRoutedThinkingLevel = route.thinkingLevel;
				return route;
			},
			(model, messages, options) =>
				this._modelRuntime.resolveModel(model, messages, {
					reason: "direct",
					thinkingLevel: options?.reasoning ?? "off",
					signal: options?.signal,
				}),
		);
		host.setCompactionCompletion((model, context, options) =>
			this._completeDurableCompaction(host, model, context, options),
		);
		host.setStreamEventObserver((event) => this._handleDurableStreamEvent(event));
		const retryControl: DurableRetryControl = {
			getRetryPolicy: () => this.settingsManager.getRetrySettings(),
			get activeAttempt() {
				return self._durableRetryAttempt;
			},
			isCancelled: (taskId) => taskId !== undefined && this._cancelledRetryTaskId === taskId,
			onRetryStart: (attempt) => {
				this._durableRetryAttempt = attempt;
			},
			onRetryEnd: () => {
				this._durableRetryAttempt = 0;
			},
		};
		const self = this;
		let needsDurableLink = this.sessionManager.isPersisted() && !this.sessionManager.hasDurableTranscript();
		this._unsubscribeAgent = host.mirror.subscribe((update) => {
			if (this._durableId !== undefined && this._durableId !== this.sessionManager.getSessionId()) return;
			const { started, ended, replaced } = runTransition(update);
			if (ended) {
				this._cacheWarmer?.onAgentSettled();
				if (this.runFailure?.reason === "aborted") this._runCancellation?.cancel();
				this._runCancellation = undefined;
				if (!replaced) {
					this._runSystemPromptOptions = undefined;
					this._syncDurableBridge(host);
					queueMicrotask(() => {
						if (this._durable === host && !host.mirror.ended && !this.isStreaming)
							this._flushPendingBashMessages();
					});
				}
			}
			if (started) {
				// An idle abort must not poison the run that starts afterward; an active run's intent is consumed at settle.
				this._durableAbortIntent = false;
				this._runCancellation = withCancel(BACKGROUND_CONTEXT);
			}
			const previous = update.previous?.docs[LiveDoc.definition.kind] as LiveState | undefined;
			this._publishManualCompactionRetries(previous?.compactions, host.mirror.live?.compactions);
			const previousId = update.previous?.entries.at(-1)?.id ?? update.previous?.before ?? -1;
			const codemodeEntries = historyEntries(
				this._historyIds(),
				update.current.entries.filter((entry) => entry.id > previousId),
			).filter(
				(entry): entry is Extract<SessionEntry, { type: "custom" }> =>
					entry.type === "custom" && entry.customType === CODEMODE_STORE_ENTRY_TYPE,
			);
			for (const entry of codemodeEntries) this._emit({ type: "entry_appended", entry });
			const committedAssistant = update.current.entries.some(
				(entry) =>
					entry.id > previousId && projectEntryMessages(entry).some((message) => message.role === "assistant"),
			);
			const liveAssistantStarted = this._durableLiveAssistantActive;
			const suppressEntryPresentation = this._suppressNextDurableEntryPresentation;
			this._suppressNextDurableEntryPresentation = false;
			if (!ended) this._syncLegacyTranscript(host);
			publishMirrorAdvance(
				update,
				(event) => {
					if (
						needsDurableLink &&
						event.type === "message_end" &&
						(event.message.role === "user" || event.message.role === "assistant")
					) {
						try {
							this.sessionManager.markDurableTranscript();
							needsDurableLink = false;
						} catch (error) {
							console.error("Could not link the durable transcript from the session index", error);
						}
					}
					if (event.type === "agent_start") this._durableStartingMessages ??= [];
					if (
						this._durableStartingMessages &&
						(event.type === "message_start" || event.type === "message_end") &&
						(event.message.role === "user" || event.message.role === "custom")
					) {
						this._durableStartingMessages.push(event);
						return;
					}
					if (event.type === "agent_end" || (event.type === "message_start" && event.message.role === "assistant"))
						this._flushDurableStartingMessages();
					this._dispatchDurableEvent(event);
				},
				{ steering: this.getSteeringMessages(), followUp: this.getFollowUpMessages() },
				retryControl,
				liveAssistantStarted,
				suppressEntryPresentation,
				this._durableTurnActive,
			);
			if (committedAssistant || ended || host.mirror.live?.generation?.deferred !== undefined) {
				this._durableLiveAssistantActive = false;
				this._durableLiveAssistantPartial = undefined;
			}
			if (ended) {
				this._cancelledRetryTaskId = undefined;
				this._durableRetryAttempt = 0;
				this._durableOverflowAttempted = false;
				this._toolCallGatePassed.clear();
				this._durableAssistantMessageEndHandled = 0;
				this._durablePreEmittedAssistantStart = false;
				this._durableTurnStartPreEmitted = false;
				this._durableTurnActive = false;
			}
		});
		if (host.mirror.live?.run) this._runCancellation = withCancel(BACKGROUND_CONTEXT);
	}

	/** Forward raw provider stream events for the active durable generation before durable's partial interval fires. */
	private _handleDurableStreamEvent(event: AssistantMessageEvent): void {
		if (!this._durable || this._durable.mirror.ended) return;
		if (this._durableId !== undefined && this._durableId !== this.sessionManager.getSessionId()) return;
		if (!this.isStreaming) return;
		this._flushDurableStartingMessages();
		switch (event.type) {
			case "start":
				this._durableLiveAssistantPartial = event.partial;
				if (!this._durableLiveAssistantActive) {
					this._durableLiveAssistantActive = true;
					if (!this._durableTurnActive) this._dispatchDurableEvent({ type: "turn_start" });
					this._dispatchDurableEvent({ type: "message_start", message: { ...event.partial } });
				}
				return;
			case "text_start":
			case "text_delta":
			case "text_end":
			case "thinking_start":
			case "thinking_delta":
			case "thinking_end":
			case "toolcall_start":
			case "toolcall_delta":
			case "toolcall_end":
				this._durableLiveAssistantPartial = event.partial;
				if (!this._durableLiveAssistantActive) {
					this._durableLiveAssistantActive = true;
					if (!this._durableTurnActive) this._dispatchDurableEvent({ type: "turn_start" });
					this._dispatchDurableEvent({ type: "message_start", message: { ...event.partial } });
				}
				this._dispatchDurableEvent({
					type: "message_update",
					message: { ...event.partial },
					assistantMessageEvent: event,
				});
				return;
			case "done":
			case "error":
				return;
		}
	}

	/** Install or update the durable bridge extension carrying hooks, prompt sections, and prepareLoadout wraps. */
	private _syncDurableBridge(host: DurableHost | undefined = this._durable): void {
		if (!host || !this._baseSystemPromptOptions) return;
		const options = this._runSystemPromptOptions ?? this._baseSystemPromptOptions;
		const sections = buildSystemPromptSections(options);
		host.registry.install(
			createDurableHooksExtension({
				sections,
				preparedToolDescriptions: this._preparedToolDescriptions,
				suppressDurableCodemodeSection: this._toolDefinitions.has("codemode"),
				resolveRequestModel: (request, _api, context) => this._resolveDurableRequestModel(host, request, context),
				beforeRequest: (messages, head, compacted, context) =>
					this._durableBeforeRequest(messages, head, compacted, context),
				beforeProviderRequest: (payload) => this._durableBeforeProviderRequest(payload),
				afterResponse: (message) => this._durableAfterResponse(message),
				afterRun: (run, api, context) => this._durablePostRunCompaction(run, api, context),
				abortResponse: (api) => {
					if (
						host !== this._durable ||
						api.conversationId !== host.conversation.id ||
						host.mirror.ended ||
						host.mirror.live?.run?.taskId !== api.taskId
					)
						return undefined;
					return this._durableLiveAssistantPartial ?? this._emptyAbortedAssistant();
				},
				beforeCompact: (cut, api, context) => this._durableBeforeCompact(host, cut, api, context),
				beforeTool: (call, context) => this._durableBeforeTool(call, context),
				afterTool: (call, result, context) => this._durableAfterTool(call, result, context),
			}),
		);
	}

	private async _resolveDurableRequestModel(
		host: DurableHost,
		{ model, messages, thinkingLevel, attempt }: Parameters<NonNullable<GenerationHooks["resolveRequestModel"]>>[0],
		context: Context,
	): Promise<Awaited<ReturnType<NonNullable<GenerationHooks["resolveRequestModel"]>>>> {
		if (!isVirtualModel(model)) return undefined;
		const selection = host.resolveModel({ provider: model.provider, modelId: model.id }) ?? model;
		try {
			const route = await this._routeDurableVirtualModel(
				selection,
				messages,
				{ reasoning: thinkingLevel === "off" ? undefined : thinkingLevel, signal: context.abortSignal },
				attempt,
			);
			return {
				kind: "route",
				model: { provider: route.model.provider, modelId: route.model.id },
				thinkingLevel: route.thinkingLevel,
			};
		} catch (error) {
			context.abortSignal?.throwIfAborted();
			// Preserve the same virtual-model failure message as when routing happened at stream startup.
			return {
				kind: "error",
				message: await lazyStream(selection, async () => {
					throw error;
				}).result(),
			};
		}
	}

	/** Route a virtual model for one durable generation request, persisting router state on the branch. */
	private async _routeDurableVirtualModel(
		model: Model<Api>,
		messages: readonly Message[],
		options: ModelsSimpleStreamOptions | undefined,
		attempt = this._durable?.mirror.live?.generation?.attempt ?? 1,
	): Promise<ModelRoute> {
		const failed = this._durableFailedResponse;
		this._durableFailedResponse = undefined;
		const isRetry = attempt > 1 || failed !== undefined;
		// Only messages the user wrote start a turn; extension custom messages carry role "custom"
		// in the session transcript even though convertToLlm projects them as user messages.
		const transcript = this.messages;
		const lastResponse = transcript.findLastIndex(
			(message) =>
				message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted",
		);
		const userTurn = transcript.slice(lastResponse + 1).some((message) => message.role === "user");
		const state = getVirtualModelState(this.sessionManager.getBranch(), model.provider, model.id);
		const route = await this._modelRuntime.resolveModel(model, messages, {
			reason: isRetry ? "retry" : userTurn ? "user" : "continuation",
			thinkingLevel: options?.reasoning ?? "off",
			signal: options?.signal,
			failed,
			state,
		});
		if (route.state !== undefined && route.state !== state) {
			const data: VirtualModelStateData = { provider: model.provider, modelId: model.id, state: route.state };
			const entry = this.sessionManager.getEntry(
				this.sessionManager.appendCustomEntry(VIRTUAL_MODEL_STATE_ENTRY, data),
			);
			if (entry) this._emit({ type: "entry_appended", entry });
		}
		return route;
	}

	private async _durableAfterResponse(message: AssistantMessage): Promise<
		| {
				readonly kind: "overflow";
				readonly allowAfterCompaction?: true;
				readonly omit?: { readonly kind: string };
				readonly errorMessage?: string;
		  }
		| { readonly kind: "rejectCalls"; readonly reason: string }
		// biome-ignore lint/suspicious/noConfusingVoidType: hook may return nothing at all; `undefined` would reject void-returning callbacks
		| void
	> {
		const routedThinking = this._pendingRoutedThinkingLevel;
		this._pendingRoutedThinkingLevel = undefined;
		// Durable stamps the conversation's selected thinkingLevel before `afterResponse`; restore the
		// routed physical model's thinkingLevel before the AssistantEntry commits.
		if (routedThinking !== undefined && !isVirtualModel(message)) {
			message.thinkingLevel = routedThinking;
		}
		if (this._extensionRunner.hasHandlers("message_end")) {
			await this._durableEventQueue;
			// Fast responses can finish before durable flushes a partial; emit turn_start/message_start first
			// so extension handlers and public subscribers observe assistant start before assistant end.
			if (!this._durableLiveAssistantActive && this._durable?.mirror.live?.generation?.message === undefined) {
				this._flushDurableStartingMessages();
				if (!this._durableTurnActive) this._dispatchDurableEvent({ type: "turn_start" });
				this._dispatchDurableEvent({ type: "message_start", message });
				await this._durableEventQueue;
				this._durablePreEmittedAssistantStart = true;
			}
			const replacement = await this._extensionRunner.emitMessageEnd({ type: "message_end", message });
			this._durableAssistantMessageEndHandled++;
			if (replacement) {
				const normalized =
					(replacement.role === "user" ||
						replacement.role === "assistant" ||
						replacement.role === "toolResult" ||
						replacement.role === "custom") &&
					replacement.content == null
						? ({ ...replacement, content: [] } as AgentMessage)
						: replacement;
				if (normalized.role === "assistant") {
					const target = message as unknown as Record<string, unknown>;
					for (const key of Object.keys(target)) {
						if (!(key in normalized)) delete target[key];
					}
					Object.assign(target, normalized);
				}
			}
		}
		// As the pre-flip agent loop did: a truncated response's tool calls fail without running and the run takes its
		// natural next turn, a continuation rather than a retry. Recovery is judged on the run's later responses.
		if (isTruncatedToolRound(message)) {
			this._durableFailedResponse = undefined;
			return { kind: "rejectCalls", reason: TRUNCATED_TOOL_CALL_REASON };
		}
		this._durableFailedResponse =
			message.stopReason === "error" || message.stopReason === "length" ? message : undefined;
		if (message.stopReason === "stop" || message.stopReason === "toolUse") {
			this._durableOverflowAttempted = false;
			return undefined;
		}
		const messageModel = this._modelForMessage(message);
		const nativeOverflow = message.stopReason === "error" && isContextOverflow(message);
		const recoverableLength =
			message.stopReason === "length" &&
			messageModel !== undefined &&
			isRecoverableLength(message, messageModel.maxTokens);
		if (nativeOverflow || recoverableLength) {
			const settings = this.settingsManager.getCompactionSettings(this.model);
			if (settings.enabled) {
				if (this._durableOverflowAttempted) {
					await Promise.all(this._durableCompactionEvents.values());
					const errorMessage = nativeOverflow
						? "Context overflow recovery failed after one compact-and-retry attempt."
						: "Truncated response recovery failed after one compact-and-retry attempt.";
					this._emit({
						type: "compaction_end",
						reason: "overflow",
						result: undefined,
						aborted: false,
						willRetry: false,
						errorMessage,
					});
					await this._emitSessionCompactFailed({
						reason: "overflow",
						errorMessage,
						aborted: false,
						willRetry: false,
						fromExtension: false,
					});
					return undefined;
				}
				this._durableOverflowAttempted = true;
				return {
					kind: "overflow",
					...((this._durable?.mirror.live?.run?.inputs.length ?? 0) > 1 ? { allowAfterCompaction: true } : {}),
					omit: { kind: CONTEXT_EDIT_ENTRY_KIND },
					errorMessage: nativeOverflow ? "Context overflow recovery failed" : "Truncated response recovery failed",
				};
			}
		}
		return undefined;
	}

	private async _durablePostRunCompaction(
		run: Parameters<GenerationHooks["afterRun"]>[0],
		api: HookApi,
		context: Context,
	): Promise<Awaited<ReturnType<GenerationHooks["afterRun"]>>> {
		if (run.reason !== "answer" || this._manualCompactionPending || run.compacted !== undefined) return undefined;
		const entry = await api.entry(AssistantEntry, run.answer, context);
		const message = entry?.model?.find((item) => item.role === "assistant");
		if (
			!message ||
			message.stopReason === "aborted" ||
			this._manualCompactionPending ||
			this._runCancellation?.context.abortSignal?.aborted
		)
			return undefined;
		const model = this._modelForMessage(message);
		const settings = this.settingsManager.getCompactionSettings(this.model);
		if (!settings.enabled || !model || model.contextWindow <= 0) return undefined;
		const answerId = this._historyIds().format(run.answer);
		const boundaryDrafts = this._durableTurnEndDrafts.get(answerId);
		if (
			boundaryDrafts?.length === 1 &&
			boundaryDrafts[0]?.type === "context_edit" &&
			boundaryDrafts[0].replacement === null
		) {
			const preview = this._createBoundaryPreviewManager(boundaryDrafts);
			const projected = estimateProjectedContextTokens(preview.buildSessionProjection(), preview.getBranch());
			if (projected.tokens > model.contextWindow) return { tasks: [], compaction: "overflow" };
			if (shouldCompact(projected.tokens, model.contextWindow, settings)) {
				return { tasks: [], compaction: "threshold" };
			}
			return undefined;
		}
		// Durable providers may report prompt tokens in cacheWrite; those tokens still consume the context window.
		if (
			calculateContextTokens(message.usage) > model.contextWindow ||
			isContextOverflow(message, model.contextWindow)
		) {
			return { tasks: [], compaction: "overflow" };
		}
		if (shouldCompact(calculateContextTokens(message.usage), model.contextWindow, settings)) {
			return { tasks: [], compaction: "threshold" };
		}
		return undefined;
	}

	private async _durableBeforeRequest(
		messages: readonly Message[],
		head: EntryRecord | undefined,
		compacted: TaskId<NativeCompactionResult> | undefined,
		_context: Context,
	): Promise<readonly Message[]> {
		if (compacted !== undefined) await this._durableCompactionEvents.get(compacted);
		this._flushDurableStartingMessages();
		let current: AgentMessage[] = [...messages];
		const runner = this._extensionRunner;
		if (runner.hasHandlers("context") || runner.hasHandlers("context_with_system")) {
			const marker = head && readCompactionSummary(head);
			const summary = head && appCompactionSummary(head);
			const transformed = await runner.emitContext(
				summary ? current.map((message) => (message === marker?.message ? summary : message)) : current,
			);
			// D3 design gate: durable's beforeRequest carries LLM Message[] only.
			// Never silently drop a non-LLM custom message returned by a context handler.
			const unsupported = transformed.find(
				(message) =>
					message.role !== "system" &&
					message.role !== "user" &&
					message.role !== "assistant" &&
					message.role !== "toolResult" &&
					message.role !== "compactionSummary",
			);
			if (unsupported) {
				runner.emitError({
					extensionPath: "<durable-hooks>",
					event: "context",
					error: `Durable beforeRequest cannot carry custom message role "${unsupported.role}" (D3 design gate)`,
				});
			} else {
				current = convertToLlm(transformed);
			}
		}

		const hidden = this._hiddenDeclarations;
		if (hidden.size > 0) {
			current = current.map((message) => {
				if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved)) return message;
				const { toolsAdded, toolsRemoved, ...rest } = message;
				const added = toolsAdded?.filter((tool) => !hidden.has(tool.name)) ?? [];
				const removed = toolsRemoved?.filter((tool) => !hidden.has(tool.name)) ?? [];
				return {
					...rest,
					...(added.length > 0 ? { toolsAdded: added } : {}),
					...(removed.length > 0 ? { toolsRemoved: removed } : {}),
				};
			});
		}

		const forced = this._runSystemPromptOptions?.forceSystemPrompt;
		if (forced !== undefined) {
			const replayed = getCurrentSystemMessage(current);
			const head: SystemMessage = {
				role: "system",
				content: forced,
				...(replayed?.toolsAdded ? { toolsAdded: replayed.toolsAdded } : {}),
				timestamp: replayed?.timestamp ?? Date.now(),
			};
			current = [head, ...current.filter((message) => message.role !== "system")];
		}

		return current as Message[];
	}

	private async _durableBeforeProviderRequest(payload: unknown): Promise<unknown> {
		const runner = this._extensionRunner;
		if (!runner.hasHandlers("before_provider_request")) return payload;
		return runner.emitBeforeProviderRequest(payload);
	}

	private async _durableBeforeTool(
		call: ToolHookCall,
		context: Context,
	): Promise<{ arguments?: JsonObject; block?: string; sleep?: { readonly until?: number } } | undefined> {
		if (this._toolCallGatePassed.delete(call.id)) return undefined;
		const runner = this._extensionRunner;
		if (!runner.hasHandlers("tool_call")) return undefined;
		const preflight = this._durableToolPreflightFor(call, context);
		// Wait for any in-flight lifecycle extension events (e.g., assistant message_end) before firing tool_call.
		await this._durableEventQueue;

		const snapshotBefore = this._durable?.registry.snapshot();
		let result: BeforeToolCallResult | undefined;
		try {
			result = await runner.emitToolCall({
				type: "tool_call",
				toolName: call.name,
				toolCallId: call.id,
				...(call.parent ? { parentToolCallId: call.parent.callId } : {}),
				input: call.arguments as Record<string, unknown>,
			});
		} catch (err) {
			if (err instanceof Error) throw err;
			throw new Error(`Extension failed, blocking execution: ${String(err)}`);
		}

		if (result?.block) {
			const reason = result.reason || "Tool execution was blocked";
			this._blockedToolDecisions.set(call.id, { reason, terminate: result.terminate });
			await this._durableToolPreflightDone(preflight, call.id, context);
			return { block: reason };
		}

		// A parallel round must finish every tool_call preflight before one task can commit intent and execute. This keeps
		// later preflight aborts from allowing an earlier prepared call to run and keeps tool_call observers before results.
		await this._durableToolPreflightDone(preflight, call.id, context);
		if (this._durableAbortMark !== undefined) return { block: "Operation aborted" };

		// Commit any loadout or server tool registrations triggered inside tool_call (e.g. MCP waitForServers).
		await this.flushDurableConfig();
		// Durable pins the registry snapshot and resolved agent per ToolTask phase. If tool_call installed new
		// tools (for example a delayed MCP server connecting), park for an immediate wake so execute() resolves
		// against the refreshed registry snapshot.
		if (this._durable && snapshotBefore && this._durable.registry.snapshot() !== snapshotBefore) {
			this._toolCallGatePassed.add(call.id);
			return { sleep: { until: 0 } };
		}
		return undefined;
	}

	private _durableToolPreflightFor(call: ToolHookCall, _context: Context): typeof this._durableToolPreflight {
		if (call.parent !== undefined) return undefined;
		const liveTools = this._durable?.mirror.live?.tools ?? [];
		const callIds = new Set(
			liveTools.filter((slot) => slot.taskId !== undefined && slot.unoffered !== true).map((slot) => slot.callId),
		);
		if (!callIds.has(call.id) || callIds.size < 2) return undefined;
		this._durablePromptToolRoundStarted = true;
		const current = this._durableToolPreflight;
		if (
			current !== undefined &&
			current.callIds.size === callIds.size &&
			[...callIds].every((id) => current.callIds.has(id))
		) {
			return current;
		}
		const created = {
			callIds,
			completed: new Set<string>(),
			done: Promise.withResolvers<void>(),
		};
		this._durableToolPreflight = created;
		return created;
	}

	private async _durableToolPreflightDone(
		barrier: typeof this._durableToolPreflight,
		callId: string,
		context: Context,
	): Promise<void> {
		if (barrier === undefined || context.abortSignal?.aborted) return;
		barrier.completed.add(callId);
		if (barrier.completed.size === barrier.callIds.size || context.abortSignal?.aborted) barrier.done.resolve();
		await barrier.done.promise;
		if (this._durableToolPreflight === barrier) {
			this._durableToolPreflight = undefined;
			const gate = this._durablePromptToolGate;
			const abort = this._durableAbortMark;
			if (gate !== undefined) {
				if (abort === undefined) gate.resolve();
				else
					void abort.then(
						() => gate.resolve(),
						() => gate.resolve(),
					);
			}
		}
	}

	private async _durableAfterTool(
		call: ToolHookCall,
		result: ToolExecutionResult,
		_context: Context,
	): Promise<ToolExecutionResult | undefined> {
		this._toolCallGatePassed.delete(call.id);
		const diagnostics = result.diagnostics ?? [];
		if (diagnostics.some((diagnostic) => diagnostic.code === "blocked")) {
			const decision = this._blockedToolDecisions.get(call.id);
			this._blockedToolDecisions.delete(call.id);
			if (!decision) return undefined;
			if (decision.terminate) this._terminatedToolCallIds.add(call.id);
			return {
				...result,
				output: [{ type: "text", text: decision.reason }],
				diagnostics: call.parent
					? [
							...diagnostics.filter((diagnostic) => diagnostic.code !== "blocked"),
							{ severity: "error", code: "blocked", message: decision.reason },
						]
					: diagnostics.filter((diagnostic) => diagnostic.code !== "blocked"),
				...(decision.terminate ? { control: { ...result.control, terminate: true } } : {}),
			};
		}

		// The product's result for an aborted call is the text "Operation aborted" (the agent loop's, agent-loop.ts:626),
		// not the harness diagnostic. A nested call keeps the diagnostic: its script reads the error from it.
		if (!call.parent && diagnostics.some((diagnostic) => diagnostic.code === "aborted")) {
			return {
				...result,
				output: [{ type: "text", text: "Operation aborted" }],
				diagnostics: diagnostics.filter((diagnostic) => diagnostic.code !== "aborted"),
			};
		}

		// Harness rejections (unoffered/invalid/aborted/interrupted) never executed the tool and skip tool_result hooks.
		if (!call.parent && diagnostics.some((diagnostic) => diagnostic.code === "tool_unavailable")) {
			return {
				...result,
				output: [{ type: "text", text: `Tool ${call.name} not found` }],
				diagnostics: diagnostics.filter((diagnostic) => diagnostic.code !== "tool_unavailable"),
			};
		}
		if (
			diagnostics.some(
				(diagnostic) =>
					diagnostic.code === "invalid_arguments" ||
					diagnostic.code === "aborted" ||
					diagnostic.code === "abandoned" ||
					diagnostic.code === "interrupted" ||
					diagnostic.code === "restart_limit",
			)
		) {
			return undefined;
		}

		const content: (TextContent | ImageContent)[] =
			result.output && result.output.length > 0
				? [...result.output]
				: result.isError && diagnostics.length > 0
					? [{ type: "text", text: diagnostics.map((diagnostic) => diagnostic.message).join("\n") }]
					: [];

		const runner = this._extensionRunner;
		const hookResult = runner.hasHandlers("tool_result")
			? await runner.emitToolResult({
					type: "tool_result",
					toolName: call.name,
					toolCallId: call.id,
					...(call.parent ? { parentToolCallId: call.parent.callId } : {}),
					input: call.arguments as Record<string, unknown>,
					content,
					details: result.details,
					...(result.structuredOutput === undefined ? {} : { structuredContent: result.structuredOutput }),
					isError: result.isError === true,
					usage: result.usage,
				})
			: undefined;

		const nextContent = hookResult?.content ?? content;
		const resizeOptions = this._limitsModel()?.inputLimits?.images?.resize;
		const normalizedContent = await normalizeToolResultImages(nextContent, {
			autoResizeImages: this.settingsManager.getImageAutoResize(),
			...(resizeOptions ? { resizeOptions } : {}),
		});

		if (
			!call.parent &&
			result.isError === true &&
			(result.output ?? []).length === 0 &&
			diagnostics.length > 0 &&
			!hookResult
		) {
			return { ...result, output: normalizedContent, diagnostics: [] };
		}
		if (!hookResult && normalizedContent === content) return undefined;

		const nextDetails = hookResult?.details !== undefined ? this._toDurableJson(hookResult.details) : result.details;
		const nextStructured =
			hookResult !== undefined
				? hookResult.structuredContent === undefined
					? undefined
					: this._toDurableJson(hookResult.structuredContent)
				: result.structuredOutput;

		return {
			...result,
			output: normalizedContent,
			details: nextDetails,
			structuredOutput: nextStructured,
			isError: hookResult?.isError ?? result.isError,
			usage: hookResult?.usage ?? result.usage,
		};
	}

	private _toDurableJson(value: unknown): JsonValue | undefined {
		if (value === undefined) return undefined;
		try {
			return copyJson(value, { omitUndefinedProperties: true });
		} catch {
			return undefined;
		}
	}

	private _hasDurableExtensionHandlers(event: AgentSessionEvent): boolean {
		const runner = this._extensionRunner;
		switch (event.type) {
			case "agent_start":
			case "turn_start":
			case "turn_end":
			case "message_start":
			case "message_update":
			case "message_end":
			case "tool_execution_start":
			case "tool_execution_update":
			case "tool_execution_end":
				return runner.hasHandlers(event.type);
			case "agent_end":
				return runner.hasHandlers("agent_end") || runner.hasHandlers("agent_before_settle");
			case "agent_settled":
				// Every run settles through the queued dispatch: it also performs the settlement step that starts the next run
				// for input queued while this one ended, which is not an extension handler.
				return true;
			default:
				return false;
		}
	}

	private _flushDurableStartingMessages(): void {
		const pending = this._durableStartingMessages;
		this._durableStartingMessages = undefined;
		for (const event of pending ?? []) this._dispatchDurableEvent(event);
	}

	/** Emit durable-sourced events to extensions before public subscribers, preserving strict order. */
	private _dispatchDurableEvent(event: AgentSessionEvent): void {
		if (event.type === "turn_start") this._durableTurnActive = true;
		else if (event.type === "turn_end") this._durableTurnActive = false;
		if (
			(event.type === "message_end" &&
				event.message.role === "assistant" &&
				event.message.stopReason !== "toolUse") ||
			(event.type === "agent_settled" && !this._durablePromptToolRoundStarted)
		) {
			this._durablePromptToolGate?.resolve();
		}
		if (this._durablePreEmittedAssistantStart) {
			if (event.type === "turn_start") return;
			if (event.type === "message_start" && event.message.role === "assistant") {
				this._durablePreEmittedAssistantStart = false;
				return;
			}
		}
		let skipExtension = false;
		if (event.type === "turn_start" && this._durableTurnStartPreEmitted) {
			this._durableTurnStartPreEmitted = false;
			skipExtension = true;
		} else if (
			event.type === "message_end" &&
			event.message.role === "assistant" &&
			this._durableAssistantMessageEndHandled > 0
		) {
			this._durableAssistantMessageEndHandled--;
			skipExtension = true;
		}
		const enriched =
			event.type === "tool_execution_end" && this._terminatedToolCallIds.delete(event.toolCallId)
				? {
						...event,
						result:
							event.result && typeof event.result === "object"
								? { ...event.result, terminate: true }
								: { content: [], terminate: true },
					}
				: event;

		if (
			this._durableEventPending === 0 &&
			this._suppressTurnEndRunEnd === 0 &&
			this._suppressTurnEndAgentStart === 0 &&
			(skipExtension || !this._hasDurableExtensionHandlers(enriched))
		) {
			if (enriched.type === "agent_start") this._turnIndex = 0;
			else if (enriched.type === "turn_end") this._turnIndex++;
			this._emit(enriched);
			return;
		}

		this._durableEventPending++;
		const task = this._durableEventQueue
			.catch(() => {})
			.then(async () => {
				if (enriched.type === "agent_end" && this._suppressTurnEndRunEnd > 0) return;
				if (enriched.type === "agent_settled" && this._suppressTurnEndRunEnd > 0) {
					this._suppressTurnEndRunEnd--;
					return;
				}
				if (enriched.type === "agent_start" && this._suppressTurnEndAgentStart > 0) {
					this._suppressTurnEndAgentStart--;
					return;
				}
				const forwarded = skipExtension ? enriched : await this._emitDurableExtensionEvent(enriched);
				if (!forwarded) return;
				this._emit(forwarded);
				if (forwarded.type === "agent_settled") {
					await this._runDeferredSettledActions();
				}
			})
			.finally(() => {
				this._durableEventPending--;
			});
		this._durableEventQueue = task.catch(() => {});
	}

	private async _emitDurableExtensionEvent(event: AgentSessionEvent): Promise<AgentSessionEvent | undefined> {
		if (event.type === "agent_start") {
			this._turnIndex = 0;
			await this._extensionRunner.emit({ type: "agent_start" });
			return event;
		}
		if (event.type === "agent_end") {
			if (!event.willRetry && this._extensionRunner.hasHandlers("agent_before_settle")) {
				this._holdingPreSettleCustomMessages = true;
			}
			this._emittingRunEnd = true;
			try {
				await this._extensionRunner.emit({ type: "agent_end", messages: event.messages });
			} finally {
				this._emittingRunEnd = false;
			}
			return event;
		}
		if (event.type === "agent_settled") {
			const preSettle = await this._runDurableBeforeSettle(event.aborted);
			if (preSettle.continued) return undefined;
			const settledEvent = preSettle.aborted === event.aborted ? event : { ...event, aborted: preSettle.aborted };
			this._emittingAgentSettled = true;
			try {
				await this._extensionRunner.emit({ type: "agent_settled", aborted: settledEvent.aborted });
			} finally {
				this._emittingAgentSettled = false;
			}
			return settledEvent;
		}
		if (event.type === "turn_start") {
			const extensionEvent: TurnStartEvent = {
				type: "turn_start",
				turnIndex: this._turnIndex,
				timestamp: Date.now(),
			};
			await this._extensionRunner.emit(extensionEvent);
			return event;
		}
		if (event.type === "turn_end") {
			if (event.message.role === "assistant" && this._extensionRunner.hasHandlers("turn_end")) {
				await this._runDurableTurnEndBoundary(event.message, event.toolResults);
			}
			this._turnIndex++;
			return event;
		}
		if (event.type === "message_start") {
			const extensionEvent: MessageStartEvent = { type: "message_start", message: event.message };
			await this._extensionRunner.emit(extensionEvent);
			return event;
		}
		if (event.type === "message_update") {
			const extensionEvent: MessageUpdateEvent = {
				type: "message_update",
				message: event.message,
				assistantMessageEvent: event.assistantMessageEvent,
			};
			await this._extensionRunner.emit(extensionEvent);
			return event;
		}
		if (event.type === "message_end") {
			const extensionEvent: MessageEndEvent = { type: "message_end", message: event.message };
			const replacement = await this._extensionRunner.emitMessageEnd(extensionEvent);
			if (!replacement) return event;
			const normalized =
				(replacement.role === "user" ||
					replacement.role === "assistant" ||
					replacement.role === "toolResult" ||
					replacement.role === "custom") &&
				replacement.content == null
					? ({ ...replacement, content: [] } as AgentMessage)
					: replacement;
			// Never mutate durable's committed ConversationView message object in place.
			return { ...event, message: normalized };
		}
		if (event.type === "tool_execution_start") {
			const extensionEvent: ToolExecutionStartEvent = {
				type: "tool_execution_start",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
			};
			await this._extensionRunner.emit(extensionEvent);
			return event;
		}
		if (event.type === "tool_execution_update") {
			const extensionEvent: ToolExecutionUpdateEvent = {
				type: "tool_execution_update",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				partialResult: event.partialResult,
			};
			await this._extensionRunner.emit(extensionEvent);
			return event;
		}
		if (event.type === "tool_execution_end") {
			const extensionEvent: ToolExecutionEndEvent = {
				type: "tool_execution_end",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				result: event.result,
				isError: event.isError,
				...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
			};
			await this._extensionRunner.emit(extensionEvent);
			return event;
		}
		return event;
	}

	private async _runDeferredSettledActions(): Promise<void> {
		if (this._deferredSettledActions.length === 0) return;
		const actions = this._deferredSettledActions.splice(0);
		for (const action of actions) {
			await action();
		}
	}

	get modelRuntime(): ModelRuntime {
		return this._modelRuntime;
	}

	private async _getRequiredRequestAuth(
		model: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		let result: AuthResult | undefined;
		try {
			result = await this._modelRuntime.getAuth(model, { signal });
		} catch (error) {
			const cause = error instanceof Error ? error.cause : undefined;
			if (cause instanceof Error && cause.message === "authHeader requires a resolved API key") {
				throw new Error(formatNoApiKeyFoundMessage(model.provider));
			}
			throw error;
		}
		if (result && (result.auth.apiKey || result.auth.headers)) {
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		}

		const isOAuth = this._modelRuntime.isUsingOAuth(model.provider);
		if (isOAuth) {
			throw new Error(
				`Authentication failed for "${model.provider}". ` +
					`Credentials may have expired or network is unavailable. ` +
					`Run '/login ${model.provider}' to re-authenticate.`,
			);
		}
		throw new Error(formatNoApiKeyFoundMessage(model.provider));
	}

	private async _getSummarizationRequestAuth(
		selectedModel: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
		thinkingLevel: ThinkingLevel;
	}> {
		// Route a virtual model first: summaries size their input and output from the model they get.
		const { model, thinkingLevel } = isVirtualModel(selectedModel)
			? await this._modelRuntime.resolveModel(selectedModel, convertToLlm(this.messages), {
					reason: "direct",
					thinkingLevel: this.thinkingLevel,
					signal,
				})
			: { model: selectedModel, thinkingLevel: this.thinkingLevel };
		return { ...(await this._getSummarizationStreamAuth(model, this.agent.streamFunction, signal)), thinkingLevel };
	}

	private async _getSummarizationStreamAuth(model: Model<Api>, stream: StreamFn, signal?: AbortSignal) {
		if (stream === streamSimple) return this._getRequiredRequestAuth(model, signal);
		if (runtimeStreamFunctions.get(stream) === this._modelRuntime) return { model };

		try {
			const result = await this._modelRuntime.getAuth(model, { signal });
			if (!result) return { model };
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		} catch (error) {
			if (signal?.aborted) throw error;
			return { model };
		}
	}

	/**
	 * The model whose limits apply to `message`, or undefined when the message came from another
	 * model. Under a virtual selection, that is the physical model that produced it.
	 */
	private _modelForMessage(message: AssistantMessage): Model<any> | undefined {
		const model = this.model;
		if (model && isVirtualModel(model)) return this._modelRuntime.getPhysicalModel(message.provider, message.model);
		return model?.provider === message.provider && model.id === message.model ? model : undefined;
	}

	/** Record the live model and thinking level on the current branch, so a resume restores them. */
	private _recordSelection(): void {
		const branch = this.sessionManager.getBranch();
		this._recordModelSelection(branch);
		this._recordThinkingLevel(branch);
	}

	/**
	 * Record the model on the current branch when the branch implies another one. Tree navigation
	 * can leave the latest `model_change` on another branch; responses cannot record a virtual
	 * selection because they name physical models. Responses do record a physical selection unless
	 * the branch holds a virtual one; checking a physical selection against responses would record
	 * it on every prompt while `prepareRequest` redirects to another model.
	 */
	private _recordModelSelection(branch: SessionEntry[]): void {
		const model = this.model;
		if (!model) return;
		const getModel = (provider: string, modelId: string) => this._modelRuntime.getModel(provider, modelId);
		const recorded = getBranchSelection(branch, getModel);
		if (!recorded || (recorded.provider === model.provider && recorded.modelId === model.id)) return;
		const recordedModel = getModel(recorded.provider, recorded.modelId);
		if (!isVirtualModel(model) && !(recordedModel && isVirtualModel(recordedModel))) return;
		this.sessionManager.appendModelChange(model.provider, model.id);
	}

	/**
	 * Record the thinking level on the current branch when the branch implies another one (#11451).
	 * Tree navigation can leave the latest `thinking_level_change` on another branch. The recorded
	 * level is compared after clamping to the current model, so a level clamped on resume (e.g.
	 * `xhigh` running as `high`) is not recorded over the requested one.
	 */
	private _recordThinkingLevel(branch: SessionEntry[]): void {
		const recorded = branch.findLast((entry) => entry.type === "thinking_level_change");
		if (!recorded) return;
		const recordedLevel = recorded.thinkingLevel as ThinkingLevel;
		const availableLevels = this.getAvailableThinkingLevels();
		const effective = availableLevels.includes(recordedLevel)
			? recordedLevel
			: this._clampThinkingLevel(recordedLevel, availableLevels);
		if (effective === this.thinkingLevel) return;
		this.sessionManager.appendThinkingLevelChange(this.thinkingLevel);
	}

	/** The model whose limits apply to the conversation. */
	private _limitsModel(): Model<any> | undefined {
		return this.routedModel?.model ?? this.model;
	}

	/**
	 * Install tool hooks once on the Agent instance.
	 *
	 * The callbacks read `this._extensionRunner` at execution time, so extension reload swaps in the
	 * new runner without reinstalling hooks. Extension-specific tool wrappers are still used to adapt
	 * registered tool execution to the extension context. Tool call and tool result interception now
	 * happens here instead of in wrappers.
	 */
	private _installAgentToolHooks(): void {
		this.agent.beforeToolCall = (context) => this._beforeToolCall(context);
		this.agent.afterToolCall = (context) => this._afterToolCall(context);
	}

	/** `tool_call` handlers. `parentToolCallId` is set for calls another tool made. */
	private async _beforeToolCall(
		{ toolCall, args }: BeforeToolCallContext,
		parentToolCallId?: string,
	): Promise<BeforeToolCallResult | undefined> {
		const runner = this._extensionRunner;
		if (!runner.hasHandlers("tool_call")) {
			return undefined;
		}

		try {
			return await runner.emitToolCall({
				type: "tool_call",
				toolName: toolCall.name,
				toolCallId: toolCall.id,
				...(parentToolCallId ? { parentToolCallId } : {}),
				input: args as Record<string, unknown>,
			});
		} catch (err) {
			if (err instanceof Error) {
				throw err;
			}
			throw new Error(`Extension failed, blocking execution: ${String(err)}`);
		}
	}

	/** `tool_result` handlers and image normalization. `parentToolCallId` is set for calls another tool made. */
	private async _afterToolCall(
		{ toolCall, args, result, isError }: AfterToolCallContext,
		parentToolCallId?: string,
	): Promise<AfterToolCallResult | undefined> {
		const runner = this._extensionRunner;
		const hookResult = runner.hasHandlers("tool_result")
			? await runner.emitToolResult({
					type: "tool_result",
					toolName: toolCall.name,
					toolCallId: toolCall.id,
					...(parentToolCallId ? { parentToolCallId } : {}),
					input: args as Record<string, unknown>,
					content: result.content,
					details: result.details,
					...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
					isError,
					usage: result.usage,
				})
			: undefined;

		const content = hookResult?.content ?? result.content ?? [];
		// Runs after the extension hook so images injected or replaced by extensions are normalized too.
		const resizeOptions = this._limitsModel()?.inputLimits?.images?.resize;
		const normalizedContent = await normalizeToolResultImages(content, {
			autoResizeImages: this.settingsManager.getImageAutoResize(),
			...(resizeOptions ? { resizeOptions } : {}),
		});

		if (!hookResult && normalizedContent === content) {
			return undefined;
		}

		// The hook result already dropped structured content that replaced content no longer matches.
		return {
			content: normalizedContent,
			details: hookResult?.details,
			structuredContent: hookResult ? hookResult.structuredContent : result.structuredContent,
			isError: hookResult?.isError ?? isError,
			usage: hookResult?.usage,
		};
	}

	/**
	 * Run a call that the tool call `parentToolCallId` made through `ctx.executeTool()`. It goes
	 * through the agent's tool pipeline with the session's hooks, against the callable tools.
	 */
	private async _executeNestedToolCall(
		parentToolCallId: string,
		name: string,
		args: unknown,
		options: ExecuteToolOptions,
	): Promise<AgentToolCallOutcome> {
		this._nestedToolCalls ??= new NestedToolCallRunner({
			getTools: () => this._getCallableTools(),
			isSequential: () => this.agent.toolExecution === "sequential",
			runToolCall: (toolCall, parentId, signal, onUpdate) => {
				const assistantMessage = this._findLastAssistantMessage();
				if (!assistantMessage) {
					return Promise.resolve({
						toolCall,
						result: { content: [{ type: "text", text: "No assistant message issued this call" }], details: {} },
						isError: true,
					});
				}
				return runToolCall(toolCall, {
					tools: this._getCallableTools(),
					assistantMessage,
					context: { messages: this.agent.state.messages, tools: this.agent.state.tools },
					beforeToolCall: (context) => this._beforeToolCall(context, parentId),
					afterToolCall: (context) => this._afterToolCall(context, parentId),
					signal,
					onUpdate,
				});
			},
			emit: async (event) => {
				await this._extensionRunner.emit(event);
				this._emit(event);
			},
		});
		return this._nestedToolCalls.execute(parentToolCallId, name, args, options);
	}

	/** Whether `projection`, the current session projection, exceeds the compaction threshold of `model`. */
	private _exceedsCompactionThreshold(model: Model<any>, projection: SessionProjection): boolean {
		if (model.contextWindow <= 0) return false;
		return shouldCompact(
			estimateProjectedContextTokens(projection, this.sessionManager.getBranch()).tokens,
			model.contextWindow,
			this.settingsManager.getCompactionSettings(this.model),
		);
	}

	private async _compactBeforeNextAssistantResponse(context: AgentContext): Promise<AgentContext> {
		const projection = this.sessionManager.buildSessionProjection();
		// A virtual selection is checked in prepareRequest, against the model the request is routed to.
		const model = this.model;
		if (!model || isVirtualModel(model) || !this._exceedsCompactionThreshold(model, projection)) {
			return { ...context, messages: projection.messages };
		}
		await this._runAutoCompaction("threshold", false);
		return { ...context, messages: this.sessionManager.buildSessionProjection().messages };
	}

	private _installAgentRequestProjection(): void {
		const previousPrepareRequest = this.agent.prepareRequest;
		this.agent.prepareRequest = async (request, signal) => {
			const failed = this._failedResponse;
			this._failedResponse = undefined;
			const prepare = async () => {
				const projection = this.sessionManager.buildSessionProjection();
				const canonicalContext = {
					...request.context,
					messages: projection.messages,
					// Messages declare the provider-visible loadout; context.tools keeps executable implementations.
					tools: this.agent.state.tools.slice(),
				};
				const previous = await previousPrepareRequest?.(
					{
						...request,
						context: canonicalContext,
						model: this.agent.state.model,
						thinkingLevel: this.agent.state.thinkingLevel,
					},
					signal,
				);
				return { previous, context: previous?.context ?? canonicalContext, projection };
			};
			let { previous, context, projection } = await prepare();
			const model = previous?.model ?? this.agent.state.model;
			const thinkingLevel = previous?.thinkingLevel ?? this.agent.state.thinkingLevel;
			if (!isVirtualModel(model)) return { ...previous, context, model, thinkingLevel };

			// The selection stays in agent state; only this request uses the routed model. A routing
			// failure rejects, which ends the run with an error response. Only messages the user wrote
			// start a turn; extension messages can follow them, e.g. from before_agent_start.
			const lastResponse = context.messages.findLastIndex((message) => message.role === "assistant");
			const userTurn = context.messages.slice(lastResponse + 1).some((message) => message.role === "user");
			const state = getVirtualModelState(this.sessionManager.getBranch(), model.provider, model.id);
			const route = await this._modelRuntime.resolveModel(model, convertToLlm(context.messages), {
				reason: failed ? "retry" : userTurn ? "user" : "continuation",
				thinkingLevel,
				signal,
				failed,
				state,
			});
			if (route.state !== undefined && route.state !== state) {
				const data: VirtualModelStateData = { provider: model.provider, modelId: model.id, state: route.state };
				const entry = this.sessionManager.getEntry(
					this.sessionManager.appendCustomEntry(VIRTUAL_MODEL_STATE_ENTRY, data),
				);
				if (entry) this._emit({ type: "entry_appended", entry });
			}
			// The route stands: the router already decided this request. The state entry does not change
			// the projection.
			if (this._exceedsCompactionThreshold(route.model, projection)) {
				await this._runAutoCompaction("threshold", false);
				({ previous, context } = await prepare());
			}
			return { ...previous, context, model: route.model, thinkingLevel: route.thinkingLevel };
		};
	}

	private async _dispatchTurnEndBoundary(
		message: AssistantMessage,
		toolResults: ToolResultMessage[],
	): Promise<boolean> {
		this._lastActivityOutcome =
			message.stopReason === "aborted" ? "aborted" : message.stopReason === "error" ? "error" : "completed";
		const messageEntryId = this._findPersistedMessageEntryId(message);
		if (!this._extensionRunner.hasHandlers("turn_end")) return false;
		if (!messageEntryId) {
			this._extensionRunner.emitError({
				extensionPath: "<boundary>",
				event: "turn_end",
				error: "turn_end could not resolve the persisted assistant entry ID",
			});
			return false;
		}
		const toolResultEntryIds = toolResults.flatMap((result) => {
			const entryId = this._findPersistedMessageEntryId(result);
			return entryId ? [entryId] : [];
		});
		const boundary = await this._extensionRunner.emitBoundary(
			{
				type: "turn_end",
				turnIndex: this._turnIndex,
				message,
				toolResults,
				messageEntryId,
				toolResultEntryIds,
				outcome: this._lastActivityOutcome,
			},
			(entries) => this._buildBoundaryContext(entries, "turn_end"),
		);
		this._commitBoundaryDrafts(boundary.entries);
		if (boundary.continue && !this._buildBoundaryContext([], "turn_end").canContinue) {
			this._reportInvalidBoundaryContinuation("turn_end");
			return false;
		}
		return boundary.continue;
	}

	private _installAgentBoundaryHooks(): void {
		const previousFinishTurn = this.agent.finishTurn;
		this.agent.finishTurn = async (turn, signal) => {
			this._boundaryDispatchedMessages.add(turn.message);
			const extensionContinue = await this._dispatchTurnEndBoundary(turn.message, turn.toolResults);
			const previousDecision = await previousFinishTurn?.(turn, signal);
			if (previousDecision?.action === "end") return previousDecision;
			if (extensionContinue || previousDecision?.action === "continue") return { action: "continue" };
			return undefined;
		};
	}

	private _installAgentNextTurnRefresh(): void {
		const previousPrepareNextTurnWithContext =
			this.agent.prepareNextTurnWithContext ??
			(this.agent.prepareNextTurn
				? async (_turn: PrepareNextTurnContext, signal?: AbortSignal) => await this.agent.prepareNextTurn?.(signal)
				: undefined);
		this.agent.prepareNextTurnWithContext = async (turn, signal) => {
			const context = await this._compactBeforeNextAssistantResponse(turn.context);
			const previousSnapshot = await previousPrepareNextTurnWithContext?.({ ...turn, context }, signal);
			const nextContext = previousSnapshot?.context ?? context;
			const runOptions = this._runSystemPromptOptions ?? this._baseSystemPromptOptions;
			const options = normalizeBuildSystemPromptOptions({
				...runOptions,
				selectedTools: this._legacyActiveToolNames(),
				toolSnippets: { ...this._baseSystemPromptOptions.toolSnippets, ...runOptions.toolSnippets },
				toolGuidelines: { ...this._baseSystemPromptOptions.toolGuidelines, ...runOptions.toolGuidelines },
			});
			const updateMessage = this._preparePromptAndToolLoadout(options, nextContext.messages);
			// Keep session.systemPrompt and ctx.getSystemPrompt() in step with what the provider sees.
			this._runSystemPromptOptions = options;

			return {
				...previousSnapshot,
				context: {
					...nextContext,
					tools: this.agent.state.tools.slice(),
				},
				messages: updateMessage
					? [...(previousSnapshot?.messages ?? []), updateMessage]
					: previousSnapshot?.messages,
				model: this.agent.state.model,
				thinkingLevel: this.agent.state.thinkingLevel,
			};
		};
	}

	// =========================================================================
	// Event Subscription
	// =========================================================================

	/** Keep the compatibility transcript on the durable projection; the legacy index is not written for durable traffic. */
	private _syncLegacyTranscript(host: DurableHost): void {
		const entries = host.mirror.entries;
		const key = `${entries.length}:${entries.at(-1)?.id ?? ""}`;
		if (key === this._legacyTranscriptKey) return;
		this._legacyTranscriptKey = key;
		this.agent.state.messages = projectEntriesToMessages(entries);
	}

	private _refreshFinalizedContext(): void {
		const projection = this.sessionManager.buildSessionProjection();
		for (const entry of projection.entries) {
			for (const message of entry.messages) this._entryIdsByMessage.set(message, entry.sourceEntry.id);
		}
		this.agent.state.messages = projection.messages;
	}

	private _applyBoundaryDrafts(manager: SessionManager, drafts: SessionBoundaryDraft[]): SessionEntry[] {
		const appended: SessionEntry[] = [];
		for (const draft of drafts) {
			let entryId: string;
			switch (draft.type) {
				case "custom":
					entryId = manager.appendCustomEntry(draft.customType, draft.data);
					break;
				case "custom_message":
					entryId = manager.appendCustomMessageEntry(
						draft.customType,
						draft.content,
						draft.display,
						draft.details,
					);
					break;
				case "context_edit":
					entryId = manager.appendContextEdit(draft.targetId, draft.replacement);
					break;
				case "compaction": {
					const tokensBefore = estimateProjectedContextTokens(
						manager.buildSessionProjection(),
						manager.getBranch(),
					).tokens;
					entryId = manager.appendCompaction(
						draft.summary,
						draft.firstKeptEntryId,
						tokensBefore,
						draft.details,
						true,
						draft.usage,
					);
					break;
				}
			}
			const entry = manager.getEntry(entryId);
			if (entry) appended.push(entry);
		}
		return appended;
	}

	private _durableBranchEntries(): SessionEntry[] {
		const host = this._durable;
		if (host && !host.mirror.ended && host.mirror.entries.length > 0) {
			return historyEntries(this._historyIds(), host.mirror.entries);
		}
		return this.sessionManager.getBranch();
	}

	/** Notify listeners with the entry from the host mirror after its commit is observable. */
	private _emitDurableBoundaryEntry(host: DurableHost, id: string): void {
		if (this._durable !== host || host.mirror.ended) return;
		const entry = historyEntries(this._historyIds(), host.mirror.entries).find((candidate) => candidate.id === id);
		if (entry) this._emit({ type: "entry_appended", entry });
	}

	/** Commit durable boundary drafts (custom, custom_message, context_edit, compaction) and notify listeners after canonical context updates. */
	private async _commitDurableBoundaryDrafts(drafts: SessionBoundaryDraft[]): Promise<void> {
		const host = this._durable;
		if (!host || host.mirror.ended || drafts.length === 0) return;
		const ids = this._historyIds();
		const prepared: EntryDraft[] = [];
		for (const draft of drafts) {
			switch (draft.type) {
				case "custom":
					prepared.push({
						kind: draft.customType,
						...(draft.data === undefined
							? {}
							: { data: copyJson(draft.data, { omitUndefinedProperties: true }) }),
					});
					break;
				case "custom_message": {
					const appMessage: CustomMessage<unknown> = {
						role: "custom",
						customType: draft.customType,
						content: draft.content ?? [],
						display: draft.display,
						details: draft.details,
						timestamp: Date.now(),
					};
					prepared.push({
						kind: CUSTOM_ENTRY_KIND,
						data: copyJson(appMessage, { omitUndefinedProperties: true }),
						model: convertToLlm([appMessage]),
					});
					break;
				}
				case "context_edit": {
					const target = ids.parse(draft.targetId);
					if (target === undefined) break;
					let edit: ContextEdit | undefined;
					if (draft.replacement === null) {
						edit = { target, action: "omit" };
					} else {
						const entry =
							host.mirror.entries.find((candidate) => candidate.id === target) ??
							(await exactEntry(host.conversation, target));
						const original = entry?.model?.[0];
						if (
							original &&
							(original.role === "user" || original.role === "assistant" || original.role === "toolResult")
						) {
							const content =
								(original.role === "assistant" || original.role === "toolResult") &&
								typeof draft.replacement.content === "string"
									? [{ type: "text" as const, text: draft.replacement.content }]
									: draft.replacement.content;
							edit = {
								target,
								action: "replace",
								messages: [{ ...original, content } as Message],
							};
						}
					}
					if (edit) {
						prepared.push({ kind: CONTEXT_EDIT_ENTRY_KIND, edits: [edit] });
					}
					break;
				}
				case "compaction": {
					const head = draft.firstKeptEntryId === null ? ("self" as const) : ids.parse(draft.firstKeptEntryId);
					if (head === undefined) break;
					const summaryText = `${COMPACTION_SUMMARY_PREFIX}${draft.summary}${COMPACTION_SUMMARY_SUFFIX}`;
					prepared.push({
						kind: DurableCompactionEntry.kind,
						head,
						data: { reason: "manual" },
						model: [{ role: "user", content: summaryText, timestamp: Date.now() }],
					});
					break;
				}
			}
		}
		if (prepared.length === 0) return;

		const committedIds: string[] = [];
		const pending: Promise<SettledSubmissionRecord>[] = [];
		for (const entry of prepared) {
			const submission = await host.conversation.submit({ type: "write", entry }, BACKGROUND_CONTEXT);
			if (this.isStreaming) {
				pending.push(submission.wait(BACKGROUND_CONTEXT));
				continue;
			}
			const record = await submission.status(BACKGROUND_CONTEXT);
			if (record.type === "write" && record.status === "done") {
				committedIds.push(ids.format(record.entry));
			}
		}
		if (pending.length > 0) {
			void Promise.all(pending).then(
				(records) => {
					const pendingIds = records.flatMap((record) =>
						record.type === "write" && record.status === "done" ? [ids.format(record.entry)] : [],
					);
					for (const id of [...committedIds, ...pendingIds]) this._emitDurableBoundaryEntry(host, id);
				},
				(error: unknown) => {
					console.error("Could not observe durable boundary entries", error);
				},
			);
			return;
		}
		for (const id of committedIds) this._emitDurableBoundaryEntry(host, id);
	}

	private async _flushPendingPreSettleWrites(): Promise<void> {
		const pending = this._pendingPreSettleWrites.splice(0);
		if (pending.length === 0) return;
		try {
			await this._withCurrentDurable(async ({ conversation }) => {
				for (const item of pending) {
					await conversation.submit(
						{
							type: "write",
							entry: {
								kind: CUSTOM_ENTRY_KIND,
								data: copyJson(item.appMessage, { omitUndefinedProperties: true }),
								model: convertToLlm([item.appMessage]),
							},
						},
						BACKGROUND_CONTEXT,
					);
				}
			});
			for (const item of pending) item.done.resolve();
		} catch (error) {
			for (const item of pending) item.done.reject(error);
			throw error;
		}
	}

	private async _submitBoundaryInput(
		item: (typeof this._pendingBoundaryInputs)[number],
		whenIdle?: InputSubmissionDraft["whenIdle"],
	): Promise<void> {
		try {
			const input = await this._runInputHandlers(item.text, item.images, item.source, item.behavior);
			if (!input) {
				item.preflightResult?.("handled");
				item.done.resolve("handled");
				return;
			}
			const promptText = item.expand
				? expandPromptTemplate(this._expandSkillCommand(input.text), [...this.promptTemplates])
				: input.text;
			const queued = await this._submitInput(promptText, input.images, item.behavior, whenIdle, "keep");
			const disposition: PromptDisposition = queued ? "queued" : "started";
			item.preflightResult?.(disposition);
			item.done.resolve(disposition);
		} catch (error) {
			item.done.reject(error);
		}
	}

	private async _runDurableTurnEndBoundary(
		message: AssistantMessage,
		toolResults: ToolResultMessage[],
	): Promise<SessionBoundaryDraft[]> {
		const outcome: AgentActivityOutcome =
			message.stopReason === "aborted" ? "aborted" : message.stopReason === "error" ? "error" : "completed";
		this._lastActivityOutcome = outcome;
		const messageEntryId = this._findPersistedMessageEntryId(message) ?? "";
		const toolResultEntryIds = toolResults.flatMap((result) => {
			const entryId = this._findPersistedMessageEntryId(result);
			return entryId ? [entryId] : [];
		});
		this._turnEndBoundaryActive = true;
		let boundary: Awaited<ReturnType<ExtensionRunner["emitBoundary"]>>;
		try {
			boundary = await this._extensionRunner.emitBoundary(
				{
					type: "turn_end",
					turnIndex: this._turnIndex,
					message,
					toolResults,
					messageEntryId,
					toolResultEntryIds,
					outcome,
				},
				(entries) => this._buildBoundaryContext(entries, "turn_end"),
			);
			if (messageEntryId !== "") this._durableTurnEndDrafts.set(messageEntryId, boundary.entries);
		} finally {
			this._turnEndBoundaryActive = false;
		}
		if (boundary.valid && boundary.entries.length > 0) {
			await this._commitDurableBoundaryDrafts(boundary.entries);
			const retainedOverflowReplacement =
				message.stopReason === "error" &&
				isContextOverflow(message) &&
				boundary.entries.some(
					(entry) =>
						entry.type === "context_edit" && entry.targetId === messageEntryId && entry.replacement !== null,
				);
			if (retainedOverflowReplacement) {
				await this._commitDurableBoundaryDrafts([
					{ type: "context_edit", targetId: messageEntryId, replacement: null },
				]);
			}
		}
		const boundaryInputs = this._pendingBoundaryInputs.splice(0);
		if (this.isStreaming) {
			const steers = boundaryInputs.filter((item) => item.behavior === "steer");
			const followUps = boundaryInputs.filter((item) => item.behavior === "followUp");
			for (const item of steers) await this._submitBoundaryInput(item);
			if (followUps.length > 0) {
				if (steers.length > 0) {
					this._durableTurnEndRunId = this._durable?.mirror.live?.run?.taskId;
					this._durableTurnEndFollowUps.push(...followUps);
				} else {
					for (const item of followUps) await this._submitBoundaryInput(item);
				}
			} else if (boundary.valid && boundary.continue && boundaryInputs.length === 0) {
				this._durableTurnEndContinue = true;
				this._durableTurnEndRunId = this._durable?.mirror.live?.run?.taskId;
			}
			return boundary.entries;
		}
		const steers = boundaryInputs.filter((item) => item.behavior === "steer");
		const followUps = boundaryInputs.filter((item) => item.behavior === "followUp");
		if (boundary.valid && boundary.continue) {
			const finalPreview = this._buildBoundaryContext([], "turn_end");
			if (!finalPreview.canContinue && boundaryInputs.length === 0) {
				this._reportInvalidBoundaryContinuation("turn_end");
				return boundary.entries;
			}
			this._suppressTurnEndRunEnd++;
			this._suppressTurnEndAgentStart++;
			if (steers.length > 0) {
				await this._submitBoundaryInput(steers[0]!);
				for (const item of steers.slice(1)) await this._submitBoundaryInput(item);
				for (const item of followUps) await this._submitBoundaryInput(item);
			} else if (followUps.length > 0) {
				await this._submitBoundaryInput(followUps[0]!);
				for (const item of followUps.slice(1)) await this._submitBoundaryInput(item);
			} else if (this._durable) {
				await this._durable.conversation.submit({ type: "continue" }, BACKGROUND_CONTEXT);
			}
			return boundary.entries;
		}
		if (boundaryInputs.length > 0) {
			this._suppressTurnEndRunEnd++;
			this._suppressTurnEndAgentStart++;
			for (const item of steers) await this._submitBoundaryInput(item);
			for (const item of followUps) await this._submitBoundaryInput(item);
		}
		return boundary.entries;
	}

	private async _runDurableBeforeSettle(runAborted: boolean): Promise<{ continued: boolean; aborted: boolean }> {
		try {
			// A message an `agent_end` handler submitted is still being admitted when this settlement runs. Wait for it, so the
			// continuation below sees the input the handler queued and the run settles only after it has run.
			await this._awaitPromptPreflights();
			// Read the caller's intent after that wait: an abort that lands while this settlement waits for an intake to be
			// admitted must govern it too. Read at entry, it would be missed and the kept input would start a run.
			const aborted = runAborted || this._durableAbortIntent;
			if (!this._extensionRunner.hasHandlers("agent_before_settle")) {
				this._holdingPreSettleCustomMessages = false;
				await this._flushPendingPreSettleWrites();
				return { continued: await this._continueDurableTurnEnd(aborted), aborted };
			}
			this._isBeforeSettle = true;
			this._abortDuringBeforeSettle = false;
			this._holdingPreSettleCustomMessages = true;
			let boundary: Awaited<ReturnType<ExtensionRunner["emitBoundary"]>>;
			try {
				boundary = await this._extensionRunner.emitBoundary(
					{
						type: "agent_before_settle",
						outcome: aborted ? "aborted" : this._lastActivityOutcome,
					},
					(entries) => this._buildBoundaryContext(entries, "agent_before_settle"),
				);
			} finally {
				this._isBeforeSettle = false;
				this._holdingPreSettleCustomMessages = false;
			}
			if (boundary.valid && boundary.entries.length > 0) {
				await this._commitDurableBoundaryDrafts(boundary.entries);
			}
			await this._flushPendingPreSettleWrites();
			const boundaryInputs = this._pendingBoundaryInputs.splice(0);
			if (this._abortDuringBeforeSettle) {
				for (const item of boundaryInputs) item.done.resolve("handled");
				return { continued: false, aborted: true };
			}
			if (this.isStreaming) {
				for (const item of boundaryInputs) await this._submitBoundaryInput(item);
				return { continued: false, aborted };
			}
			const finalPreview = this._buildBoundaryContext([], "agent_before_settle");
			const llmMessages = finalPreview.llmMessages;
			const finalRole = llmMessages[llmMessages.length - 1]?.role;
			const hasNonSystemContext = llmMessages.some((message) => message.role !== "system");
			const contextCanContinue = hasNonSystemContext && finalRole !== "assistant";
			const host = this._durable;
			if (boundary.valid && boundary.continue) {
				if (contextCanContinue && host) {
					await host.conversation.submit({ type: "continue" }, BACKGROUND_CONTEXT);
					for (const item of boundaryInputs) await this._submitBoundaryInput(item);
					return { continued: true, aborted: false };
				}
				if (finalRole === "assistant" && boundaryInputs.length > 0) {
					for (const item of boundaryInputs) await this._submitBoundaryInput(item);
					return { continued: true, aborted: false };
				}
				this._reportInvalidBoundaryContinuation("agent_before_settle");
				// The queued input cannot run now: keep it queued for the next prompt instead of dropping it.
				for (const item of boundaryInputs) await this._submitBoundaryInput(item, "queue");
				return { continued: false, aborted };
			}
			if (boundaryInputs.length > 0) {
				if (contextCanContinue || finalRole === "assistant") {
					for (const item of boundaryInputs) await this._submitBoundaryInput(item);
					return { continued: true, aborted: false };
				}
				for (const item of boundaryInputs) await this._submitBoundaryInput(item, "queue");
				return { continued: false, aborted };
			}
			return { continued: await this._continueQueuedInputs(aborted), aborted };
		} finally {
			// The intent belongs to this settlement only; a later run starts with a clean flag as well.
			this._durableAbortIntent = false;
		}
	}

	/** Wait for every prompt intake in flight to finish admitting its input. */
	private async _awaitPromptPreflights(): Promise<void> {
		while (this._promptPreflightCount > 0) {
			await new Promise<void>((resolve) => this._preflightWaiters.push(resolve));
		}
	}

	/**
	 * Start the next run for input queued while the session settled. An input queues itself while the session is idle
	 * (a steer or follow-up reaches no run); the settlement of the run it was meant for places it by continuing.
	 *
	 * A run that was aborted starts nothing: input kept through an abort stays queued for the next user turn, it does
	 * not launch a run of its own. Without this, steering and then aborting submits a fresh `continue` after the abort
	 * and the session runs the work the user just stopped.
	 */
	private async _continueDurableTurnEnd(runAborted: boolean): Promise<boolean> {
		const force = this._durableTurnEndContinue;
		this._durableTurnEndContinue = false;
		const continued = await this._continueQueuedInputs(runAborted, force);
		const host = this._durable;
		const activeRunId = host?.mirror.live?.run?.taskId;
		const originalRunEnded = runAborted || activeRunId !== this._durableTurnEndRunId;
		if (originalRunEnded && this._durableTurnEndFollowUps.length > 0) {
			const followUps = this._durableTurnEndFollowUps.splice(0);
			for (const item of followUps) await this._submitBoundaryInput(item, runAborted ? "queue" : undefined);
		}
		if (originalRunEnded) this._durableTurnEndRunId = undefined;
		return continued;
	}

	private async _continueQueuedInputs(runAborted: boolean, force = false): Promise<boolean> {
		if (runAborted) return false;
		const host = this._durable;
		if (!host || host.mirror.ended || this.isStreaming) return false;
		if (!force && this.getSteeringMessages().length === 0 && this.getFollowUpMessages().length === 0) return false;
		try {
			await host.conversation.submit({ type: "continue" }, BACKGROUND_CONTEXT);
			return true;
		} catch (error) {
			if (!(error instanceof ConversationBusy)) throw error;
			return false;
		}
	}

	private _createBoundaryPreviewManager(drafts: SessionBoundaryDraft[]): SessionManager {
		const header = this.sessionManager.getHeader();
		if (!header) throw new Error("Session header is missing");
		const manager = SessionManager.inMemory(this._cwd, undefined, [header, ...this._durableBranchEntries()]);
		this._applyBoundaryDrafts(manager, drafts);
		return manager;
	}

	private _buildBoundaryContext(
		drafts: SessionBoundaryDraft[],
		boundary: "turn_end" | "agent_before_settle",
	): BoundaryContextPreview {
		const projection = this._createBoundaryPreviewManager(drafts).buildSessionProjection();
		const pendingMessages: AgentMessage[] = [
			...(this._durable?.mirror.inbox?.items ?? []).flatMap((item) =>
				item.mode === "write" ? [] : [{ role: "user" as const, content: item.content, timestamp: Date.now() }],
			),
			...this._pendingBoundaryInputs.map((item) => ({
				role: "user" as const,
				content: item.text,
				timestamp: Date.now(),
			})),
			...this._pendingPreSettleWrites.map((item) => item.appMessage),
		];
		const llmMessages = convertToLlm(projection.messages);
		const finalRole = llmMessages[llmMessages.length - 1]?.role;
		const hasNonSystemContext = llmMessages.some((message) => message.role !== "system");
		const contextCanContinue = hasNonSystemContext && finalRole !== "assistant";
		const pendingCustomContext =
			(this._durable?.mirror.inbox?.items.some((item) => item.mode === "write") ?? false) ||
			this._pendingPreSettleWrites.length > 0;
		const pendingCount = this.pendingMessageCount + this._pendingBoundaryInputs.length;
		return {
			contextEntries: projection.entries,
			contextMessages: projection.messages,
			llmMessages,
			pendingMessages,
			canContinue:
				contextCanContinue ||
				pendingCustomContext ||
				(boundary === "turn_end" ? pendingCount > 0 : finalRole === "assistant" && pendingCount > 0),
		};
	}

	private _commitBoundaryDrafts(drafts: SessionBoundaryDraft[]): void {
		const appended = this._applyBoundaryDrafts(this.sessionManager, drafts);
		this._refreshFinalizedContext();
		for (const entry of appended) this._emit({ type: "entry_appended", entry });
	}

	private _reportInvalidBoundaryContinuation(event: "turn_end" | "agent_before_settle"): void {
		this._extensionRunner.emitError({
			extensionPath: "<boundary>",
			event,
			error: `${event} requested continuation without runnable model context`,
		});
	}

	/** Emit an event to all listeners */
	private _emit(event: AgentSessionEvent): void {
		for (const l of this._eventListeners) {
			try {
				l(event);
			} catch (error) {
				// A presentation listener must never invalidate the durable observation.
				console.error("Session event listener failed", error);
			}
		}
	}

	private async _emitSessionCompactFailed(event: Omit<SessionCompactFailedEvent, "type">): Promise<void> {
		if (this._extensionRunner.hasHandlers("session_compact_failed")) {
			await this._extensionRunner.emit({ type: "session_compact_failed", ...event });
		}
	}

	private _getIdleWaitPromise(): Promise<void> {
		if (!this._idleWaitPromise) {
			this._idleWaitPromise = new Promise((resolve) => {
				this._resolveIdleWait = resolve;
			});
		}
		return this._idleWaitPromise;
	}

	private _resolveIdleWaitIfIdle(): void {
		if (
			this._compactionAbortController ||
			this._autoCompactionAbortController ||
			this._branchSummaryAbortController ||
			!this._resolveIdleWait
		) {
			return;
		}
		const resolve = this._resolveIdleWait;
		this._idleWaitPromise = undefined;
		this._resolveIdleWait = undefined;
		resolve();
	}

	/** Internal handler for agent events - shared by subscribe and reconnect */
	private _handleAgentEvent = async (event: AgentEvent): Promise<void> => {
		if (event.type === "agent_end") this._cacheWarmer?.onAgentSettled();
		// Record the calls a tool made through ctx.executeTool() and their usage on its result message.
		if (this._nestedToolCalls) {
			if (event.type === "message_start" && event.message.role === "toolResult") {
				const message = event.message;
				const summary = this._nestedToolCalls.takeRecord(message.toolCallId);
				if (summary?.calls) message.nestedCalls = summary.calls;
				if (summary?.usage) {
					message.usage = message.usage ? combineUsage(message.usage, summary.usage) : summary.usage;
				}
			} else if (event.type === "agent_end") {
				this._nestedToolCalls.clear();
			}
		}
		// Emit to extensions first, then notify public listeners.
		await this._emitExtensionEvent(event);
		this._emit(event.type === "agent_end" ? { ...event, willRetry: this._willRetryAfterAgentEnd(event) } : event);

		// Handle session persistence
		if (event.type === "message_end") {
			let entryId: string | undefined;
			// Check if this is a custom message from extensions
			if (event.message.role === "custom") {
				// Persist as CustomMessageEntry
				entryId = this.sessionManager.appendCustomMessageEntry(
					event.message.customType,
					event.message.content,
					event.message.display,
					event.message.details,
				);
			} else if (
				event.message.role === "system" ||
				event.message.role === "user" ||
				event.message.role === "assistant" ||
				event.message.role === "toolResult"
			) {
				// Regular LLM message - persist as SessionMessageEntry
				entryId = this.sessionManager.appendMessage(event.message);
			}
			if (entryId) this._entryIdsByMessage.set(event.message, entryId);
			// Other message types (bashExecution, compactionSummary, branchSummary) are persisted elsewhere

			if (event.message.role === "assistant") {
				const assistantMsg = event.message as AssistantMessage;
				if (assistantMsg.stopReason !== "error" && assistantMsg.stopReason !== "length") {
					this._overflowRecoveryAttempted = false;
				}

				// Reset retry counter immediately on successful assistant response
				// This prevents accumulation across multiple LLM calls within a turn
				if (assistantMsg.stopReason !== "error" && this._retryAttempt > 0) {
					this._emit({
						type: "auto_retry_end",
						success: true,
						attempt: this._retryAttempt,
					});
					this._retryAttempt = 0;
				}
			}
		}
	};

	private _willRetryAfterAgentEnd(event: Extract<AgentEvent, { type: "agent_end" }>): boolean {
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled || this._retryAttempt >= settings.maxRetries) {
			return false;
		}

		for (let i = event.messages.length - 1; i >= 0; i--) {
			const message = event.messages[i];
			if (message.role === "assistant") {
				return this._isRetryableError(message as AssistantMessage);
			}
		}
		return false;
	}

	private _findPersistedMessageEntryId(message: AgentMessage): string | undefined {
		const mapped = this._entryIdsByMessage.get(message);
		if (mapped) return mapped;
		const host = this._durable;
		if (host && !host.mirror.ended) {
			for (let i = host.mirror.entries.length - 1; i >= 0; i--) {
				const entry = host.mirror.entries[i]!;
				if (projectEntryMessages(entry).includes(message)) {
					const id = this._historyIds().format(entry.id);
					this._entryIdsByMessage.set(message, id);
					return id;
				}
			}
		}
		for (const entry of [...this.sessionManager.getBranch()].reverse()) {
			if (entry.type === "message" && entry.message === message) return entry.id;
		}

		const messageIndex = this.agent.state.messages.indexOf(message);
		if (messageIndex < 0) return undefined;
		const projection = this.sessionManager.buildSessionProjection();
		let projectedIndex = 0;
		for (const entry of projection.entries) {
			for (let i = 0; i < entry.messages.length; i++) {
				if (projectedIndex === messageIndex) {
					this._entryIdsByMessage.set(message, entry.sourceEntry.id);
					return entry.sourceEntry.id;
				}
				projectedIndex++;
			}
		}
		return undefined;
	}

	/**
	 * Persistently omit a failed attempt and its tool results from model context. Results are
	 * found in the projected context, so the pair stays together whether the attempt comes from
	 * the current run or a resumed session. An unpaired result fails the next request (#11227).
	 */
	private _omitRecoveryAttempt(message: AssistantMessage): void {
		const toolCallIds = new Set(message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])));
		// A context edit replaces the projected copy, so match it by source entry as well.
		const entryId = this._findPersistedMessageEntryId(message);
		const messages = this.agent.state.messages;
		const index = messages.findIndex(
			(m) => m === message || (entryId !== undefined && this._entryIdsByMessage.get(m) === entryId),
		);
		const toolResults: AgentMessage[] = [];
		for (const m of index < 0 ? [] : messages.slice(index + 1)) {
			if (m.role === "assistant") break;
			if (m.role === "toolResult" && toolCallIds.has(m.toolCallId)) toolResults.push(m);
		}
		const targets = [message, ...toolResults];
		const targetIds = targets.map((target) => this._findPersistedMessageEntryId(target));
		const unresolvedProjectedTarget = targets.some(
			(target, index) => targetIds[index] === undefined && this.agent.state.messages.includes(target),
		);
		if (unresolvedProjectedTarget) {
			throw new Error("Cannot persist recovery omission because a projected message has no source entry");
		}
		for (const targetId of targetIds) {
			if (!targetId) continue;
			const editId = this.sessionManager.appendContextEdit(targetId, null);
			const entry = this.sessionManager.getEntry(editId);
			if (entry) this._emit({ type: "entry_appended", entry });
		}
		this._refreshFinalizedContext();
	}

	/** Find the last assistant message in agent state (including aborted ones) */
	private _findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant") {
				return msg as AssistantMessage;
			}
		}
		return undefined;
	}

	private _replaceMessageInPlace(target: AgentMessage, replacement: AgentMessage): void {
		// Agent-core stores the finalized message object in its state before emitting message_end.
		// SessionManager persistence happens later in _handleAgentEvent() with event.message.
		// Mutating this object in place keeps agent state, later turn/agent events, listeners,
		// and the eventual SessionManager.appendMessage(event.message) persistence in sync.
		if (target === replacement) {
			return;
		}

		const targetRecord = target as unknown as Record<string, unknown>;
		for (const key of Object.keys(targetRecord)) {
			delete targetRecord[key];
		}
		Object.assign(targetRecord, replacement);
	}

	/** Emit extension events based on agent events */
	private async _emitExtensionEvent(event: AgentEvent): Promise<void> {
		if (event.type === "agent_start") {
			this._turnIndex = 0;
			await this._extensionRunner.emit({ type: "agent_start" });
		} else if (event.type === "agent_end") {
			await this._extensionRunner.emit({ type: "agent_end", messages: event.messages });
		} else if (event.type === "turn_start") {
			const extensionEvent: TurnStartEvent = {
				type: "turn_start",
				turnIndex: this._turnIndex,
				timestamp: Date.now(),
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "turn_end") {
			if (event.message.role === "assistant" && !this._boundaryDispatchedMessages.delete(event.message)) {
				await this._dispatchTurnEndBoundary(event.message, event.toolResults);
			}
			this._turnIndex++;
		} else if (event.type === "message_start") {
			const extensionEvent: MessageStartEvent = {
				type: "message_start",
				message: event.message,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_update") {
			const extensionEvent: MessageUpdateEvent = {
				type: "message_update",
				message: event.message,
				assistantMessageEvent: event.assistantMessageEvent,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_end") {
			const extensionEvent: MessageEndEvent = {
				type: "message_end",
				message: event.message,
			};
			const replacement = await this._extensionRunner.emitMessageEnd(extensionEvent);
			if (replacement) {
				// Untyped extension handlers can return messages with null/missing content;
				// normalize so it never enters agent state or session history.
				const normalized =
					(replacement.role === "user" ||
						replacement.role === "assistant" ||
						replacement.role === "toolResult" ||
						replacement.role === "custom") &&
					replacement.content == null
						? ({ ...replacement, content: [] } as AgentMessage)
						: replacement;
				this._replaceMessageInPlace(event.message, normalized);
			}
		} else if (event.type === "tool_execution_start") {
			const extensionEvent: ToolExecutionStartEvent = {
				type: "tool_execution_start",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_update") {
			const extensionEvent: ToolExecutionUpdateEvent = {
				type: "tool_execution_update",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				partialResult: event.partialResult,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_end") {
			const extensionEvent: ToolExecutionEndEvent = {
				type: "tool_execution_end",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				result: event.result,
				isError: event.isError,
				...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
			};
			await this._extensionRunner.emit(extensionEvent);
		}
	}

	/**
	 * Subscribe to agent events.
	 * Session persistence is handled internally (saves messages on message_end).
	 * Multiple listeners can be added. Returns unsubscribe function for this listener.
	 */
	subscribe(listener: AgentSessionEventListener, options?: { readonly conversationUpdates?: boolean }): () => void {
		// conversation_update is a durable mirror signal, not part of the legacy AgentSessionEvent stream; consumers that render live mirror state opt in.
		const registeredListener =
			options?.conversationUpdates === true
				? listener
				: (event: AgentSessionEvent) => {
						if (event.type !== "conversation_update") listener(event);
					};
		this._eventListeners.push(registeredListener);

		// Return unsubscribe function for this specific listener
		return () => {
			const index = this._eventListeners.indexOf(registeredListener);
			if (index !== -1) {
				this._eventListeners.splice(index, 1);
			}
		};
	}

	/** Disconnect from agent events during disposal. */
	private _disconnectFromAgent(): void {
		this._durable?.setStreamEventObserver(undefined);
		if (this._unsubscribeAgent) {
			this._unsubscribeAgent();
			this._unsubscribeAgent = undefined;
		}
		this._toolCallGatePassed.clear();
		this._durableAssistantMessageEndHandled = 0;
		this._durablePreEmittedAssistantStart = false;
		this._durableLiveAssistantActive = false;
		this._durableLiveAssistantPartial = undefined;
		this._durableTurnActive = false;
		this._durableTurnStartPreEmitted = false;
		this._durableStartingMessages = undefined;
		this._turnEndBoundaryActive = false;
		this._isBeforeSettle = false;
		this._abortDuringBeforeSettle = false;
		this._holdingPreSettleCustomMessages = false;
		this._suppressTurnEndRunEnd = 0;
		this._suppressTurnEndAgentStart = 0;
		for (const item of this._pendingPreSettleWrites.splice(0)) item.done.resolve();
		for (const item of this._pendingBoundaryInputs.splice(0)) item.done.resolve("handled");
	}

	/**
	 * Remove all listeners and disconnect from agent.
	 * Call this when completely done with the session.
	 */
	dispose(): void {
		if (this._durableClosing) return;
		try {
			this.abortRetry();
			this.abortCompaction();
			this.abortBranchSummary();
			this.abortBash();
			this._runCancellation?.cancel();
			if (!this._durable) this.agent.abort();
		} catch {
			// Dispose must succeed even if an abort hook throws.
		}

		this._extensionRunner.invalidate(
			"This extension ctx is stale after session replacement or reload. Do not use a captured Vertebral or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().",
		);
		this._disconnectFromAgent();
		this.sessionManager.setDurableCodemodeEntriesProvider(undefined);
		this.sessionManager.setDurableSessionProjectionProvider(undefined);
		this._eventListeners = [];
		if (this._cacheWarmer) {
			this._cacheWarmer.onWarmed = undefined;
			this._cacheWarmer.cancel();
		}
		try {
			cleanupSessionResources(this.sessionManager.getSessionId());
		} finally {
			// The claim must be released even if resource cleanup fails.
			this._durableClosing = (async () => {
				await this._durableRekey?.catch(() => {});
				await this._durable?.close();
			})();
			void this._durableClosing.catch((error: unknown) => console.error("Durable host close failed", error));
		}
	}

	/** Wait for durable shutdown after dispose(), before reopening the session directory. */
	async waitForDisposed(): Promise<void> {
		await this._durableClosing;
	}

	// =========================================================================
	// Read-only State Access
	// =========================================================================

	/** Refresh the public finalized transcript from the canonical session projection. */
	refreshContext(): void {
		this._refreshFinalizedContext();
	}

	/** Legacy configuration/transcript access for callers without a durable host. */
	private _legacyState(): AgentState {
		return this.agent.state;
	}

	/** Synchronous compatibility metadata, not derived model context. */
	get state(): Readonly<
		Pick<AgentState, "isStreaming" | "streamingMessage" | "thinkingLevel" | "errorMessage"> & {
			model: Model<Api> | undefined;
			tools: readonly Pick<AgentTool, "name" | "description" | "parameters" | "constrainedSampling">[];
			pendingToolCalls: ReadonlySet<string>;
		}
	> {
		const host = this._durable;
		if (!host) return { ...this._legacyState(), tools: this._legacyState().tools };
		const live = host.mirror.live;
		return {
			model: this.model,
			thinkingLevel: this.thinkingLevel,
			isStreaming: this.isStreaming,
			streamingMessage: live?.generation?.message,
			pendingToolCalls: new Set(live?.tools?.filter(({ status }) => status !== "done").map(({ callId }) => callId)),
			errorMessage: live?.runFailure?.detail,
			tools: this._readDurableToolLoadout(host).offered,
		};
	}

	/** Current cache-warming state and the policy inputs that produced it. */
	get cacheWarmingStatus(): CacheWarmingStatus | undefined {
		return this._cacheWarmer?.status;
	}

	/** Persist the cache-warming mode and immediately reconcile active warming. */
	setCacheWarmingMode(mode: CacheWarmingMode): void {
		this.settingsManager.setCacheWarmingMode(mode);
		this._cacheWarmer?.onModeChanged();
	}

	/** Current model (may be undefined if not yet selected) */
	get model(): Model<any> | undefined {
		const host = this._durable;
		if (!host) return this._legacyState().model;
		const ref = host.mirror.agent?.model;
		return ref && host.resolveModel(ref);
	}

	/** Current thinking level */
	get thinkingLevel(): ThinkingLevel {
		return this._durable
			? (this._pendingDurableThinking?.level ?? this._durable.mirror.agent?.thinkingLevel ?? "off")
			: this._legacyState().thinkingLevel;
	}

	/** Under a virtual selection, the physical model and thinking level of the latest successful response. */
	get routedModel(): { model: Model<any>; thinkingLevel?: ThinkingLevel } | undefined {
		if (!this.model || !isVirtualModel(this.model)) return undefined;
		const latest = this._durable
			? (findLatestResponse(this._durable.mirror.entries.flatMap((entry) => entry.model ?? [])) ??
				findLatestResponse(this.sessionManager.buildSessionContext().messages))
			: findLatestResponse(this.messages);
		const model = latest && this._modelRuntime.getPhysicalModel(latest.provider, latest.model);
		return model && { model, thinkingLevel: latest?.thinkingLevel };
	}

	/** Current transcript leaf, in the ID space of the active transcript store. */
	get activeLeafId(): string | null {
		const host = this._durable;
		if (!host) return this.sessionManager.getLeafId();
		const leaf = host.mirror.entries.at(-1);
		return leaf ? this._historyIds().format(leaf.id) : null;
	}

	/** Whether the session is currently processing an agent run or post-run continuation. */
	get isStreaming(): boolean {
		return this._durable?.mirror.live?.run !== undefined;
	}

	/** Whether the session has no active agent run, compaction, branch summary, retry, or queued continuation. */
	get isIdle(): boolean {
		return (
			!this.isStreaming &&
			!this._beforeAgentStartActive &&
			!this._isBeforeSettle &&
			!this._turnEndBoundaryActive &&
			!this.isCompacting
		);
	}

	/** Current effective system prompt, including changes not yet sent to the model. */
	get systemPrompt(): string {
		return buildSystemPrompt(this._runSystemPromptOptions ?? this._baseSystemPromptOptions);
	}

	/** Current retry attempt (0 if not retrying) */
	get retryAttempt(): number {
		return this._durable ? this._durableRetryAttempt : this._retryAttempt;
	}

	/**
	 * Get the names of currently active tools, which are the tools declared to the model.
	 * Tools with `codemode` or `deferred` exposure are callable from other tools without being active.
	 */
	getActiveToolNames(): string[] {
		const host = this._durable;
		return host ? this._readDurableToolLoadout(host).offered.map(({ name }) => name) : this._legacyActiveToolNames();
	}

	private _readDurableToolLoadout(host: DurableHost) {
		return readToolLoadout(host.registry, host.mirror.agent, this._pendingDurableToolLoadout);
	}

	private _legacyActiveToolNames(): string[] {
		return this._legacyState().tools.map(({ name }) => name);
	}

	/** Requested active names for writer-side diffing and ordering, before the registry projection. */
	private _currentWriterActiveToolNames(): string[] {
		const host = this._durable;
		if (!host) return this._legacyActiveToolNames();
		if (this._pendingDurableToolLoadout) return this._pendingDurableToolLoadout.activeNames;
		if (!Array.isArray(host.mirror.agent?.modelTools)) return [];
		return this.getActiveToolNames();
	}

	/** Get the names of the tools that tools can call through `ctx.executeTool()`. */
	getCallableToolNames(): string[] {
		const host = this._durable;
		return host
			? this._readDurableToolLoadout(host).callable.map(({ name }) => name)
			: this._getCallableTools().map((t) => t.name);
	}

	/**
	 * Get all configured tools with name, description, parameter schema, prompt guidelines, and source metadata.
	 */
	getAllTools(): ToolInfo[] {
		return Array.from(this._toolDefinitions.values()).map(({ definition, sourceInfo }) => ({
			name: definition.name,
			description: definition.description,
			parameters: definition.parameters,
			promptGuidelines: definition.promptGuidelines,
			exposure: this._getToolExposure(definition.name),
			...(definition.namespace ? { namespace: definition.namespace } : {}),
			...(definition.annotations ? { annotations: { ...definition.annotations } } : {}),
			...(definition.reachesTools ? { reachesTools: definition.reachesTools } : {}),
			sourceInfo,
		}));
	}

	getToolDefinition(name: string): ToolDefinition | undefined {
		return this._toolDefinitions.get(name)?.definition;
	}

	/**
	 * Set active tools by name.
	 * Only tools in the registry can be enabled. Unknown and hidden tool names are ignored.
	 * Also rebuilds the system prompt to reflect the new tool set.
	 * Changes take effect on the next agent turn.
	 */
	setActiveToolsByName(toolNames: string[]): void {
		const previous = this._currentWriterActiveToolNames();
		const tools = this._setActiveTools(toolNames);
		// A loadout that deactivates a tool of the restored one replaces it, and its pending tools are
		// dropped. One that only adds tools, like activating tool_search, keeps them, and so does one
		// that only deactivates tools outside the restored loadout, such as an extension's own tool that
		// the restore or reload activated as newly registered.
		const active = new Set(tools.map((tool) => tool.name));
		if (previous.some((name) => !active.has(name) && this._restoredToolNames.has(name))) {
			this._pendingToolNames.clear();
		}
	}

	private _setActiveTools(toolNames: string[]): AgentTool[] {
		const tools = this._applyToolLoadout(toolNames);
		for (const tool of tools) this._pendingToolNames.delete(tool.name);
		this._rebuildSystemPrompt(tools.map((tool) => tool.name));
		return tools;
	}

	/**
	 * Whether `--tools` and `--exclude-tools` keep the tool registered. MCP tools stay registered
	 * unless the allowlist filters them (see `_allowlistFiltersMcp`).
	 */
	private _isAllowedTool(name: string): boolean {
		if (this._excludedTools?.(name)) return false;
		if (!this._allowedTools || this._allowedTools(name)) return true;
		return !this._allowlistFiltersMcp && isMcpToolName(name);
	}

	/**
	 * Whether the tool may be active, which declares it to the model. MCP tools the allowlist keeps
	 * without matching them are only for codemode and tool_search: they may be declared only when
	 * tool_search can load them (non-`direct` exposure and tool_search registered). This also applies
	 * to tools restored from the transcript or set by extensions.
	 */
	private _isActivatable(name: string): boolean {
		if (!this._allowedTools || this._allowedTools(name) || !isMcpToolName(name)) return true;
		return this._getToolExposure(name) !== "direct" && this._toolRegistry.has("tool_search");
	}

	private _getToolExposure(name: string): ToolExposure {
		return this._toolDefinitions.get(name)?.definition.exposure ?? "direct";
	}

	/**
	 * Tools callable through `ctx.executeTool()`: the active `direct` tools and every registered
	 * `codemode` or `deferred` tool.
	 */
	private _getCallableTools(active: ReadonlySet<string> = new Set(this._legacyActiveToolNames())): AgentTool[] {
		return [...this._toolRegistry.values()].filter((tool) => {
			const exposure = this._getToolExposure(tool.name);
			return exposure === "codemode" || exposure === "deferred" || (exposure === "direct" && active.has(tool.name));
		});
	}

	/**
	 * Set the agent's tools for the given active tool names and return them. The active tools are
	 * the registered, non-hidden ones; they are declared to the model. Active tools with a
	 * `prepareLoadout` hook can change the declared descriptions and hide declarations from
	 * requests (see {@link _installHiddenDeclarationsProjection}).
	 *
	 * The active tools are a set: tools that stay active keep their current order and newly active
	 * ones are appended, so reordering the same names does not change the prompt (#11495).
	 */
	private _applyToolLoadout(toolNames: string[]): AgentTool[] {
		const requested = new Set(toolNames);
		const kept = this._currentWriterActiveToolNames().filter((name) => requested.has(name));
		const tools = [...new Set([...kept, ...requested])].flatMap((name) => {
			const tool = this._toolRegistry.get(name);
			return tool && this._getToolExposure(name) !== "hidden" && this._isActivatable(name) ? [tool] : [];
		});
		const hooks = tools.flatMap((tool) => {
			const entry = this._toolDefinitions.get(tool.name);
			return entry?.definition.prepareLoadout ? [entry] : [];
		});
		const hidden = new Set<string>();
		const descriptions = new Map<string, string>();
		let declared = tools;
		if (hooks.length > 0) {
			const loadout: ToolLoadout = {
				declared: tools,
				callable: this._getCallableTools(new Set(tools.map((tool) => tool.name))),
				registered: [...this._toolRegistry.values()],
				getExposure: (name) => this._getToolExposure(name),
				getNamespace: (name) => this._toolDefinitions.get(name)?.definition.namespace,
				getPromptGuidelines: (name) => this._toolPromptGuidelines.get(name) ?? [],
			};
			for (const { definition, sourceInfo } of hooks) {
				try {
					const changes = definition.prepareLoadout?.(loadout);
					for (const [name, description] of Object.entries(changes?.descriptions ?? {})) {
						descriptions.set(name, description);
					}
					for (const name of changes?.hiddenDeclarations ?? []) hidden.add(name);
				} catch (error) {
					this._extensionRunner.emitError({
						extensionPath: sourceInfo.path,
						event: "prepare_loadout",
						error: error instanceof Error ? error.message : String(error),
						stack: error instanceof Error ? error.stack : undefined,
					});
				}
			}
			declared = tools.map((tool) => {
				const description = descriptions.get(tool.name);
				return description === undefined ? tool : { ...tool, description };
			});
		}
		// Tools hidden from direct model declarations (for example under codemode.mode="only") are not
		// listed in the system prompt's guidelines, so carry their prompt guidelines into their durable
		// registration description for codemode's `describeTool()` / `searchTools()`.
		for (const name of hidden) {
			if (descriptions.has(name)) continue;
			const tool = this._toolRegistry.get(name);
			const guidelines = this._toolPromptGuidelines.get(name);
			if (!tool || !guidelines?.length) continue;
			const bullets = guidelines.flatMap((guideline) => (guideline.trim() ? [`- ${guideline.trim()}`] : []));
			if (bullets.length > 0) {
				descriptions.set(name, `${tool.description.trim()}\n\n${bullets.join("\n")}`);
			}
		}
		// If the session registered its own `codemode` tool without a `prepareLoadout` hook (e.g. a plain
		// `createCodemodeTool()` override), preserve its description instead of leaking durable's default
		// `models` declaration onto it.
		const codemodeDefinition = this._toolDefinitions.get("codemode")?.definition;
		if (codemodeDefinition && !descriptions.has("codemode")) {
			descriptions.set("codemode", codemodeDefinition.description);
		}
		this._hiddenDeclarations = hidden;
		this._preparedToolDescriptions = descriptions;
		if (this._durable) {
			this._syncDurableBridge();
			if (!this._suppressInitialDurableLoadout) {
				const activeNames = tools.map((tool) => tool.name);
				const enabledNames = new Set(activeNames);
				for (const name of this._toolRegistry.keys()) {
					const exposure = this._getToolExposure(name);
					if (exposure === "codemode" || exposure === "deferred") enabledNames.add(name);
				}
				this._configureDurableToolLoadout(activeNames, enabledNames);
			}
		} else {
			this.agent.state.tools = declared;
		}
		return declared;
	}

	private _configureDurableToolLoadout(activeNames: readonly string[], enabledNames: ReadonlySet<string>): void {
		const pending = { activeNames: [...activeNames], enabledNames };
		this._pendingDurableToolLoadout = pending;
		const clearPending = () => {
			// An older write can settle while a newer intent is still queued.
			if (this._pendingDurableToolLoadout === pending) this._pendingDurableToolLoadout = undefined;
		};
		void this._enqueueDurableConfigure((host) => {
			const byName = new Map<string, ToolRegistration>();
			for (const { tool } of host.registry.snapshot().tools()) byName.set(tool.name, tool);
			const modelTools = pending.activeNames.flatMap((name) => {
				const registration = byName.get(name);
				return registration ? [registration] : [];
			});
			const codemodeEnabled = pending.enabledNames.has("codemode");
			const removed = [...byName.values()].filter(
				(registration) =>
					!pending.enabledNames.has(registration.name) &&
					!(codemodeEnabled && registration.name.startsWith(CODEMODE_INTERNAL_PREFIX)),
			);
			return {
				tools: removed.length > 0 ? { remove: removed } : null,
				modelTools,
			};
		}).then(clearPending, clearPending);
	}

	/** Whether compaction or branch summarization is currently running */
	get isCompacting(): boolean {
		if (this._durable?.mirror.live?.compactions?.length) return true;
		return (
			this._autoCompactionAbortController !== undefined ||
			this._compactionAbortController !== undefined ||
			this._branchSummaryAbortController !== undefined
		);
	}

	/** Committed durable transcript projection, or legacy agent state when no durable host is present. */
	get messages(): AgentMessage[] {
		const host = this._durable;
		return host ? projectEntriesToMessages(host.mirror.entries) : this._legacyState().messages;
	}

	/** Full model context, never the synchronous entries window. */
	async getMessages(): Promise<readonly AgentMessage[]> {
		const host = this._durable;
		if (!host) return this.messages;
		// A tool_call preflight may await a session read while the durable line holds the round's pending tool tasks. Read the
		// synchronous mirror in that narrow window so observers see the settled assistant before any tool results.
		if (this._durableToolPreflight !== undefined) return projectEntriesToMessages(host.mirror.entries);
		return (await host.conversation.context(BACKGROUND_CONTEXT)).messages;
	}

	/** Render system sections against the current resolved durable agent and context. */
	async getSystemPrompt(): Promise<string> {
		return this._durable ? this._durable.getSystemPrompt() : this.systemPrompt;
	}

	/** Current steering mode */
	get steeringMode(): "all" | "one-at-a-time" {
		return this.agent.steeringMode;
	}

	/** Current follow-up mode */
	get followUpMode(): "all" | "one-at-a-time" {
		return this.agent.followUpMode;
	}

	/** Current session file path, or undefined if sessions are disabled */
	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	/** Current session ID, using durable's committed provider identity for generated in-memory sessions. */
	get sessionId(): string {
		const sessionId = this.sessionManager.getSessionId();
		if (!this._durable || this.sessionManager.isPersisted() || !GENERATED_SESSION_ID_PATTERN.test(sessionId))
			return sessionId;
		return this._durable.mirror.provider?.sessionId ?? sessionId;
	}

	/** Current session display name, if set */
	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	/** Scoped models for cycling (from --models flag) */
	get scopedModels(): ReadonlyArray<{ model: Model<any>; thinkingLevel?: ThinkingLevel }> {
		return this._scopedModels;
	}

	/** Update scoped models for cycling */
	setScopedModels(scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>): void {
		this._scopedModels = scopedModels;
	}

	/** File-based prompt templates */
	get promptTemplates(): ReadonlyArray<PromptTemplate> {
		return this._resourceLoader.getPrompts().prompts;
	}

	private _normalizePromptSnippet(text: string | undefined): string | undefined {
		if (!text) return undefined;
		const oneLine = text
			.replace(/[\r\n]+/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		return oneLine.length > 0 ? oneLine : undefined;
	}

	private _normalizePromptGuidelines(guidelines: string[] | undefined): string[] {
		if (!guidelines || guidelines.length === 0) {
			return [];
		}

		const unique = new Set<string>();
		for (const guideline of guidelines) {
			const normalized = guideline.trim();
			if (normalized.length > 0) {
				unique.add(normalized);
			}
		}
		return Array.from(unique);
	}

	private _rebuildSystemPrompt(toolNames: string[]): void {
		const validToolNames = toolNames.filter((name) => this._toolRegistry.has(name));
		const toolSnippets: Record<string, string> = {};
		for (const name of this._toolRegistry.keys()) {
			const snippet = this._toolPromptSnippets.get(name);
			// Tools without a snippet are not listed.
			if (snippet) toolSnippets[name] = snippet;
		}

		const loaderSystemPrompt = this._resourceLoader.getSystemPrompt();
		const loaderAppendSystemPrompt = this._resourceLoader.getAppendSystemPrompt();
		const appendSystemPrompt = loaderAppendSystemPrompt.length > 0 ? loaderAppendSystemPrompt.join("\n\n") : "";
		const loadedSkills = this._resourceLoader.getSkills().skills;
		const loadedContextFiles = this._resourceLoader.getAgentsFiles().agentsFiles;

		this._baseSystemPromptOptions = normalizeBuildSystemPromptOptions({
			cwd: this._cwd,
			skills: loadedSkills,
			contextFiles: loadedContextFiles,
			customPrompt: loaderSystemPrompt,
			appendSystemPrompt,
			selectedTools: validToolNames,
			hiddenTools: [...this._hiddenDeclarations],
			toolSnippets,
			toolGuidelines: Object.fromEntries(this._toolPromptGuidelines),
		});
		if (this._runSystemPromptOptions) {
			this._runSystemPromptOptions = normalizeBuildSystemPromptOptions({
				...this._runSystemPromptOptions,
				selectedTools: validToolNames,
				hiddenTools: [...this._hiddenDeclarations],
				toolSnippets: {
					...this._baseSystemPromptOptions.toolSnippets,
					...this._runSystemPromptOptions.toolSnippets,
				},
				toolGuidelines: {
					...this._baseSystemPromptOptions.toolGuidelines,
					...this._runSystemPromptOptions.toolGuidelines,
				},
			});
		}
		this._syncDurableBridge();
	}

	/**
	 * Apply a prompt and tool loadout for the next request. Sets the executable tools and
	 * returns a system message patching the prompt sections the model currently has (replayed
	 * from `messages`), or undefined when the prompt is unchanged. Tool changes are declared by
	 * the agent loop before the request.
	 *
	 * A forced prompt does not affect the transcript: the structured sections are still diffed
	 * and persisted, and the forced text is projected onto the request by
	 * {@link _installAgentForcedPromptProjection}.
	 */
	private _preparePromptAndToolLoadout(
		options: NormalizedBuildSystemPromptOptions,
		messages: AgentMessage[] = this.agent.state.messages,
	): SystemMessage | undefined {
		options.selectedTools = this._applyToolLoadout(options.selectedTools).map((tool) => tool.name);
		// The tool list and rules must match the declarations the request carries.
		options.hiddenTools = [...this._hiddenDeclarations];
		const sections = diffSystemPromptSections(
			getCurrentSystemMessage(messages)?.sections ?? {},
			buildSystemPromptSections(options),
		);
		return sections ? { role: "system", content: "", sections, timestamp: Date.now() } : undefined;
	}

	/**
	 * Send a forced prompt as the provider's leading system prompt without recording it.
	 *
	 * A `before_agent_start` handler that returns `systemPrompt` needs that exact text at the
	 * head of the request; a mid-conversation system message would leave the original prompt
	 * in place. The forced text is a rendering of the current prompt, so the transcript keeps
	 * its structured sections and the request is projected instead: the system messages
	 * collapse into one head holding the forced text and the current tools. Runs after the
	 * `context` extension handlers.
	 */
	/**
	 * Remove the declarations that `prepareLoadout` hooks hide from every request. The whole
	 * transcript is filtered with the current set, so the projected declarations stay consistent
	 * across requests and only change when the loadout does.
	 */
	private _installHiddenDeclarationsProjection(): void {
		const previousTransformContext = this.agent.transformContext;
		this.agent.transformContext = async (messages, signal) => {
			const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
			const hidden = this._hiddenDeclarations;
			if (hidden.size === 0) return transformed;
			return transformed.map((message) => {
				if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved)) return message;
				const { toolsAdded, toolsRemoved, ...rest } = message;
				const added = toolsAdded?.filter((tool) => !hidden.has(tool.name)) ?? [];
				const removed = toolsRemoved?.filter((tool) => !hidden.has(tool.name)) ?? [];
				return {
					...rest,
					...(added.length > 0 ? { toolsAdded: added } : {}),
					...(removed.length > 0 ? { toolsRemoved: removed } : {}),
				};
			});
		};
	}

	private _installAgentForcedPromptProjection(): void {
		const previousTransformContext = this.agent.transformContext;
		this.agent.transformContext = async (messages, signal) => {
			const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
			const forced = this._runSystemPromptOptions?.forceSystemPrompt;
			if (forced === undefined) return transformed;
			const current = getCurrentSystemMessage(transformed);
			const head: SystemMessage = {
				role: "system",
				content: forced,
				...(current?.toolsAdded ? { toolsAdded: current.toolsAdded } : {}),
				timestamp: current?.timestamp ?? Date.now(),
			};
			return [head, ...transformed.filter((message) => message.role !== "system")];
		};
	}

	/**
	 * Restore the active tool loadout declared by the session transcript, if it declares one.
	 * Tools reachable only from other tools are never declared, but they do not depend on the active
	 * set, so the transcript's declarations are the whole loadout.
	 * @param modifiers `+name`/`-name` entries applied to the restored loadout.
	 */
	private _restoreToolsFromTranscript(
		modifiers: readonly string[] = [],
		durableEntries?: readonly EntryRecord[],
	): void {
		this._pendingToolNames.clear();
		this._restoredToolNames.clear();
		const host = this._durable;
		// Durable's active projection includes the system baseline at the current head, followed by its patches.
		// On the legacy path, replay the branch's original system messages instead of its derived checkpoint.
		const systemMessages = host
			? projectEntriesToMessages(durableEntries ?? host.mirror.entries).filter(
					(message) => message.role === "system",
				)
			: this.sessionManager
					.getBranch()
					.flatMap((entry) =>
						entry.type === "message" && entry.message.role === "system" ? [entry.message] : [],
					);
		// No recorded loadout: keep the current tools.
		if (systemMessages.length === 0) return;
		// Tools the branch ever added or removed. Removed tools stay inactive.
		const mentioned = new Set(
			systemMessages
				.flatMap((message) => [...(message.toolsAdded ?? []), ...(message.toolsRemoved ?? [])])
				.map((tool) => tool.name),
		);
		// Extension tools the branch never mentioned were registered after it recorded its loadout, so
		// they are activated like newly registered tools. Built-in tools follow `defaultTools` instead.
		const newTools = [...this._toolRegistry.keys()].filter(
			(name) =>
				!mentioned.has(name) && !this._baseToolDefinitions.has(name) && this._isActivatedOnRegistration(name),
		);
		// The recorded loadout plus the new tools, with `--tools +name`/`-name` applied.
		const names = applyToolModifiers(
			[...getCurrentTools(systemMessages).map((tool) => tool.name), ...newTools],
			modifiers,
		);
		// Recorded tools that are not registered yet, such as MCP tools of servers still connecting, are
		// activated when they register. Excluded tools never register, so they are not kept pending.
		this._pendingToolNames = new Set(names.filter((name) => this._isAllowedTool(name)));
		this._restoredToolNames = new Set(
			applyToolModifiers(
				getCurrentTools(systemMessages).map((tool) => tool.name),
				modifiers,
			),
		);
		// Ignores names that are not registered.
		this._setActiveTools(names);
	}

	// =========================================================================
	// Prompting
	// =========================================================================

	/** Host cancellation carried by commands associated with the current durable run. */
	get runSignal(): AbortSignal | undefined {
		return this._runCancellation?.context.abortSignal;
	}

	/** Failure reported by durable even when the run did not commit an assistant message. */
	get runFailure(): RunFailure | undefined {
		return this._durable?.mirror.live?.runFailure;
	}

	/** Wait for any queued durable configuration writes (loadout, thinking level, model) to commit. */
	async flushDurableConfig(): Promise<void> {
		await this._durableConfigQueue;
	}

	private _enqueueDurableConfigure(buildChange: (host: DurableHost) => AgentChange | undefined): Promise<void> {
		if (!this._durable) return Promise.resolve();
		const task = this._durableConfigQueue
			.catch(() => {})
			.then(async () => {
				if (this._durableClosing || !this._durable) return;
				const host = await this._ensureCurrentDurable();
				const change = buildChange(host);
				if (!change) return;
				await host.conversation.configure(change, BACKGROUND_CONTEXT);
			});
		this._durableConfigQueue = task.catch(() => {});
		return task;
	}

	private async _ensureCurrentDurable(): Promise<DurableHost> {
		while (true) {
			if (this._durableClosing) throw new Error("This session is disposed");
			const host = this._durable;
			if (!host) throw new Error("This session has no durable conversation");
			const id = this.sessionManager.getSessionId();
			const open = this._openDurable;
			if (!open || (id === this._durableId && !this._durableRekey)) return host;
			this._durableRekey ??= (async () => {
				const previousAgent = host.mirror.ended ? undefined : host.mirror.agent;
				const previousModel = previousAgent?.model ? host.resolveModel(previousAgent.model) : undefined;
				this._disconnectFromAgent();
				this._runCancellation?.cancel();
				this._runCancellation = undefined;
				await host.close();
				const reopened = await open(id);
				this._durable = reopened;
				this._durableId = id;
				this._syncDurableExtensionTools(reopened);
				this._syncDurableBridge(reopened);
				if (previousModel) reopened.setSelectedModel(previousModel);
				if (previousAgent) {
					const byName = new Map<string, ToolRegistration>();
					for (const { tool } of reopened.registry.snapshot().tools()) byName.set(tool.name, tool);
					const toRegs = (names: readonly string[]) =>
						names.flatMap((name) => {
							const reg = byName.get(name);
							return reg ? [reg] : [];
						});
					const change: AgentChange = {
						...(previousAgent.model ? { model: previousAgent.model } : {}),
						...(previousAgent.thinkingLevel ? { thinkingLevel: previousAgent.thinkingLevel } : {}),
						...(previousAgent.tools !== undefined
							? {
									tools: Array.isArray(previousAgent.tools)
										? toRegs(previousAgent.tools)
										: { remove: toRegs(previousAgent.tools.remove) },
								}
							: {}),
						...(previousAgent.modelTools !== undefined
							? {
									modelTools: Array.isArray(previousAgent.modelTools)
										? toRegs(previousAgent.modelTools)
										: {
												...(previousAgent.modelTools.add
													? { add: toRegs(previousAgent.modelTools.add) }
													: {}),
												...(previousAgent.modelTools.remove
													? { remove: toRegs(previousAgent.modelTools.remove) }
													: {}),
											},
								}
							: {}),
					};
					if (Object.keys(change).length > 0) {
						await reopened.conversation.configure(change, BACKGROUND_CONTEXT);
					}
				}
				if (!this._durableClosing) this._bindDurableMirror(reopened);
			})().finally(() => {
				this._durableRekey = undefined;
			});
			await this._durableRekey;
		}
	}

	private async _withCurrentDurable<T>(use: (host: DurableHost) => Promise<T>): Promise<T> {
		await this.flushDurableConfig();
		const host = await this._ensureCurrentDurable();
		return use(host);
	}

	private async _runInputHandlers(
		text: string,
		images: ImageContent[] | undefined,
		source: InputSource,
		streamingBehavior?: "steer" | "followUp",
	): Promise<{ text: string; images: ImageContent[] | undefined } | undefined> {
		if (!this._extensionRunner.hasHandlers("input")) {
			return { text, images };
		}

		const inputResult = await this._extensionRunner.emitInput(text, images, source, streamingBehavior);
		if (inputResult.action === "handled") {
			return undefined;
		}
		if (inputResult.action === "transform") {
			return { text: inputResult.text, images: inputResult.images ?? images };
		}
		return { text, images };
	}

	private async _normalizePromptImages(
		images: ImageContent[] | undefined,
	): Promise<{ images: ImageContent[]; hints: string[] }> {
		if (!images) return { images: [], hints: [] };

		const normalizedImages: ImageContent[] = [];
		const hints: string[] = [];
		for (const image of images) {
			const processed = await processImage(Buffer.from(image.data, "base64"), image.mimeType, {
				autoResizeImages: this.settingsManager.getImageAutoResize(),
				resizeOptions: this._limitsModel()?.inputLimits?.images?.resize,
			});
			if (!processed.ok) {
				hints.push(processed.message);
				continue;
			}
			normalizedImages.push({ type: "image", data: processed.data, mimeType: processed.mimeType });
			hints.push(...processed.hints);
		}
		return { images: normalizedImages, hints };
	}

	/**
	 * Send a prompt to the agent.
	 * - Handles extension commands (registered via pi.registerCommand) immediately, even during streaming
	 * - Expands file-based prompt templates by default
	 * - During streaming, requires an explicit queue mode; extension-origin messages may default to a follow-up
	 * - Validates model and API key before sending (when not streaming)
	 * @throws Error if streaming and no streamingBehavior is specified
	 * @throws Error if no model selected or no API key available (when not streaming)
	 */
	async prompt(text: string, options?: PromptOptions): Promise<PromptDisposition> {
		return this._prompt(text, options, false);
	}

	private async _prompt(
		text: string,
		options: PromptOptions | undefined,
		allowImplicitFollowUp: boolean,
	): Promise<PromptDisposition> {
		const expand = options?.expandPromptTemplates ?? true;
		const streamingBehavior = options?.streamingBehavior ?? (allowImplicitFollowUp ? "followUp" : undefined);
		const abortEpoch = this._durableAbortEpoch;
		// A message an `agent_end` handler submits belongs to the run that is ending: decide that here, on the entry that
		// runs inside the handler, because the admission below happens after the handler already returned.
		const queuedIntake = streamingBehavior !== undefined && this._emittingRunEnd && !this.isStreaming;
		const respond = (disposition: PromptDisposition) => {
			options?.preflightResult?.(disposition);
			return disposition;
		};
		if (expand && text.startsWith("/") && (await this._tryExecuteExtensionCommand(text))) return respond("handled");
		if (this._compactionAbortController || this._branchSummaryAbortController) {
			throw new Error(
				"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
			);
		}
		if (this._emittingAgentSettled && !this.isStreaming) {
			const deferred = Promise.withResolvers<PromptDisposition>();
			this._deferredSettledActions.push(async () => {
				try {
					deferred.resolve(await this._prompt(text, options, allowImplicitFollowUp));
				} catch (error) {
					deferred.reject(error);
				}
			});
			return deferred.promise;
		}
		if ((this._turnEndBoundaryActive || this._isBeforeSettle) && streamingBehavior) {
			const done = Promise.withResolvers<PromptDisposition>();
			this._pendingBoundaryInputs.push({
				text,
				images: options?.images,
				behavior: streamingBehavior,
				expand,
				source: options?.source ?? "interactive",
				preflightResult: options?.preflightResult,
				done,
			});
			return done.promise;
		}
		this._promptPreflightCount++;
		try {
			const input = await this._runInputHandlers(
				text,
				options?.images,
				options?.source ?? "interactive",
				this.isStreaming ? streamingBehavior : undefined,
			);
			if (!input) return respond("handled");
			if (
				(this.isStreaming ||
					this._beforeAgentStartActive ||
					this._emittingRunEnd ||
					this._turnEndBoundaryActive ||
					this._isBeforeSettle) &&
				streamingBehavior === undefined
			) {
				throw new Error(
					"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
				);
			}
			const model = await this._withCurrentDurable(async () => this.model);
			if (!model) throw new Error(formatNoModelSelectedMessage());
			if (
				!this.isStreaming &&
				!this._modelRuntime.hasConfiguredAuth(model.provider) &&
				!(await this._modelRuntime.checkAuth(model.provider))
			) {
				if (this._modelRuntime.isUsingOAuth(model.provider)) {
					throw new Error(
						`Authentication failed for "${model.provider}". Credentials may have expired or network is unavailable. Run '/login ${model.provider}' to re-authenticate.`,
					);
				}
				throw new Error(formatNoApiKeyFoundMessage(model.provider));
			}
			const prompt = expand
				? expandPromptTemplate(this._expandSkillCommand(input.text), [...this.promptTemplates])
				: input.text;
			const whenBusy: InputSubmissionDraft["whenBusy"] = streamingBehavior ?? "reject";
			// The caller stopped the run this input was meant for while the intake was still admitting it, so admitting it
			// now finds an idle conversation. Keep it for the next user turn, as `onAbort: "keep"` promises on the engine
			// side; an idle input would otherwise start a run of its own. RPC and SDK callers abort mid-intake through the
			// same `abort()`, so the rule reads the caller's intent, not the engine's recorded outcome.
			const stoppedDuringIntake = streamingBehavior !== undefined && this._durableAbortEpoch !== abortEpoch;
			const whenIdle: InputSubmissionDraft["whenIdle"] = queuedIntake || stoppedDuringIntake ? "queue" : undefined;
			const onAbort: InputSubmissionDraft["onAbort"] = streamingBehavior === undefined ? undefined : "keep";
			if (!this.isStreaming && !this._beforeAgentStartActive) {
				let queued: boolean | undefined;
				const { aborted } = await this._runWithBeforeAgentStart(
					{ messageType: "user", prompt, images: input.images },
					async (beforeMessages) => {
						if (this._durable) this._setDurableSessionProjection(this._durable, false);
						this._recordSelection();
						this._durableFailedResponse = undefined;
						if (
							beforeMessages.length > 0 ||
							this._pendingPreStartWrites.length > 0 ||
							this._pendingNextTurnMessages.length > 0
						) {
							await this._writeUserInputAndStartRun(prompt, input.images, beforeMessages);
							queued = false;
						} else if (whenIdle !== "queue") {
							queued = await this._submitStartingInput(prompt, input.images, whenBusy, whenIdle, onAbort);
						} else {
							queued = await this._submitInput(prompt, input.images, whenBusy, whenIdle, onAbort);
						}
					},
				);
				if (aborted) return respond("handled");
				return respond(streamingBehavior !== undefined && queued ? "queued" : "started");
			}
			const queued = await this._submitInput(prompt, input.images, whenBusy, whenIdle, onAbort);
			return respond(streamingBehavior !== undefined && queued ? "queued" : "started");
		} catch (error) {
			if (error instanceof ConversationBusy) {
				throw new Error(
					"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
					{ cause: error },
				);
			}
			throw error;
		} finally {
			this._promptPreflightCount--;
			if (this._promptPreflightCount === 0) for (const resolve of this._preflightWaiters.splice(0)) resolve();
		}
	}

	/** Run turn_start extension handlers before durable request preparation so reconnected tools are declared. */
	private async _emitDurablePreTurnStart(): Promise<void> {
		if (!this._durable || !this._extensionRunner.hasHandlers("turn_start")) return;
		this._turnIndex = 0;
		const extensionEvent: TurnStartEvent = {
			type: "turn_start",
			turnIndex: 0,
			timestamp: Date.now(),
		};
		await this._extensionRunner.emit(extensionEvent);
		this._durableTurnStartPreEmitted = true;
	}

	private async _runWithBeforeAgentStart(
		trigger: Parameters<ExtensionRunner["emitBeforeAgentStart"]>[0],
		submitAfterStart: (messages: NonNullable<BeforeAgentStartEventResult["message"]>[]) => Promise<void>,
	): Promise<{ aborted: boolean }> {
		if (!this._extensionRunner.hasHandlers("before_agent_start")) {
			await this._emitDurablePreTurnStart();
			this._runSystemPromptOptions = normalizeBuildSystemPromptOptions(this._baseSystemPromptOptions);
			this._syncDurableBridge();
			await this.flushDurableConfig();
			this._pendingToolNames.clear();
			await submitAfterStart([]);
			return { aborted: false };
		}

		this._beforeAgentStartActive = true;
		this._beforeAgentStartAborted = false;
		const done = Promise.withResolvers<void>();
		this._beforeAgentStartDone = done.promise;
		try {
			const selectedToolsBefore = this._baseSystemPromptOptions.selectedTools;
			const result = await this._extensionRunner.emitBeforeAgentStart(trigger, this._baseSystemPromptOptions);
			if (this._beforeAgentStartAborted) {
				this._runSystemPromptOptions = undefined;
				this._syncDurableBridge();
				for (const pending of this._pendingPreStartWrites.splice(0)) pending.done.resolve();
				const message = this._emptyAbortedAssistant();
				if (message) {
					// No generation owns this run yet. Record the outcome as an ordinary durable entry, but do not present it as a turn.
					this._suppressNextDurableEntryPresentation = true;
					try {
						await this._withCurrentDurable(async ({ conversation }) => {
							await conversation.submit(
								{ type: "write", entry: { kind: AssistantEntry.kind, model: [message] } },
								BACKGROUND_CONTEXT,
							);
						});
					} finally {
						this._suppressNextDurableEntryPresentation = false;
					}
				}
				return { aborted: true };
			}
			await this._emitDurablePreTurnStart();
			const handlerEditedTools =
				result.systemPromptOptions.selectedTools.length !== selectedToolsBefore.length ||
				result.systemPromptOptions.selectedTools.some((name, index) => name !== selectedToolsBefore[index]);
			if (handlerEditedTools) {
				result.systemPromptOptions.selectedTools = this._applyToolLoadout(
					result.systemPromptOptions.selectedTools,
				).map((tool) => tool.name);
			} else {
				const liveActive = this._durable ? this._currentWriterActiveToolNames() : this.getActiveToolNames();
				result.systemPromptOptions.selectedTools =
					liveActive.length > 0 || !this._durable ? liveActive : this.getActiveToolNames();
			}
			result.systemPromptOptions.hiddenTools = [...this._hiddenDeclarations];
			this._runSystemPromptOptions = result.systemPromptOptions;
			this._syncDurableBridge();
			// Commit any model, thinking level, or tool loadout changes triggered inside before_agent_start.
			await this.flushDurableConfig();
			this._pendingToolNames.clear();
			await submitAfterStart(result.messages);
			return { aborted: false };
		} catch (error) {
			this._runSystemPromptOptions = undefined;
			this._syncDurableBridge();
			for (const pending of this._pendingPreStartWrites.splice(0)) pending.done.reject(error);
			throw error;
		} finally {
			this._beforeAgentStartActive = false;
			this._beforeAgentStartDone = undefined;
			done.resolve();
		}
	}

	private async _writeCustomMessagesToDurable(
		messages: readonly NonNullable<BeforeAgentStartEventResult["message"]>[],
	): Promise<void> {
		if (messages.length === 0) return;
		await this._withCurrentDurable(async ({ conversation }) => {
			for (const message of messages) {
				const appMessage: CustomMessage<unknown> = {
					role: "custom",
					customType: message.customType,
					content: message.content ?? [],
					display: message.display,
					details: message.details,
					timestamp: Date.now(),
				};
				await conversation.submit(
					{
						type: "write",
						entry: {
							kind: CUSTOM_ENTRY_KIND,
							data: copyJson(appMessage, { omitUndefinedProperties: true }),
							model: convertToLlm([appMessage]),
						},
					},
					BACKGROUND_CONTEXT,
				);
			}
		});
	}

	private async _flushPendingPreStartWrites(): Promise<void> {
		const pending = this._pendingPreStartWrites.splice(0);
		if (pending.length === 0) return;
		try {
			await this._withCurrentDurable(async ({ conversation }) => {
				for (const item of pending) {
					await conversation.submit(
						{
							type: "write",
							entry: {
								kind: CUSTOM_ENTRY_KIND,
								data: copyJson(item.appMessage, { omitUndefinedProperties: true }),
								model: convertToLlm([item.appMessage]),
							},
						},
						BACKGROUND_CONTEXT,
					);
				}
			});
			for (const item of pending) item.done.resolve();
		} catch (error) {
			for (const item of pending) item.done.reject(error);
			throw error;
		}
	}

	private async _writeUserInputAndStartRun(
		text: string,
		images: ImageContent[] | undefined,
		beforeMessages: readonly NonNullable<BeforeAgentStartEventResult["message"]>[],
	): Promise<void> {
		const normalized = await this._normalizePromptImages(images);
		const content: InputSubmissionDraft["content"] = [
			{ type: "text", text: normalized.hints.length ? `${text}\n\n${normalized.hints.join("\n")}` : text },
			...normalized.images,
		];
		await this._startDurableWithWrites(
			{ kind: UserEntry.kind, model: [{ role: "user", content, timestamp: Date.now() }] },
			beforeMessages,
		);
	}

	private async _submitStartingInput(
		text: string,
		images: ImageContent[] | undefined,
		whenBusy: InputSubmissionDraft["whenBusy"],
		whenIdle?: InputSubmissionDraft["whenIdle"],
		onAbort?: InputSubmissionDraft["onAbort"],
	): Promise<boolean> {
		const normalized = await this._normalizePromptImages(images);
		const content: InputSubmissionDraft["content"] = [
			{ type: "text", text: normalized.hints.length ? `${text}\n\n${normalized.hints.join("\n")}` : text },
			...normalized.images,
		];
		const draft: InputSubmissionDraft = {
			type: "input",
			content,
			whenBusy,
			whenIdle,
			...(onAbort === undefined ? {} : { onAbort }),
		};
		const toolGate = this._extensionRunner.hasHandlers("tool_call") ? Promise.withResolvers<void>() : undefined;
		this._durablePromptToolRoundStarted = false;
		this._durablePromptToolGate = toolGate;
		try {
			return await this._withCurrentDurable(async (host) => {
				const started = await host.submitStartingInput(draft);
				if (started !== undefined) {
					if (toolGate !== undefined) await toolGate.promise;
					return false;
				}
				const submission = await host.conversation.submit(draft, BACKGROUND_CONTEXT);
				if (toolGate !== undefined) await toolGate.promise;
				return host.mirror.inbox?.items.some((item) => item.id === submission.id) ?? false;
			});
		} finally {
			if (this._durablePromptToolGate === toolGate) this._durablePromptToolGate = undefined;
			this._durablePromptToolRoundStarted = false;
		}
	}

	private async _startDurableWithWrites(
		entry: EntryDraft,
		beforeMessages: readonly NonNullable<BeforeAgentStartEventResult["message"]>[],
	): Promise<void> {
		const nextTurnCount = this._pendingNextTurnMessages.length;
		const preStartCount = this._pendingPreStartWrites.length;
		const customEntries = [
			...this._pendingNextTurnMessages.slice(0, nextTurnCount),
			...beforeMessages,
		].map<EntryDraft>((message) => {
			const appMessage: CustomMessage<unknown> = {
				role: "custom",
				customType: message.customType,
				content: message.content ?? [],
				display: message.display,
				details: message.details,
				timestamp: Date.now(),
			};
			return {
				kind: CUSTOM_ENTRY_KIND,
				data: copyJson(appMessage, { omitUndefinedProperties: true }),
				model: convertToLlm([appMessage]),
			};
		});
		const preStartEntries = this._pendingPreStartWrites.slice(0, preStartCount).map<EntryDraft>((item) => ({
			kind: CUSTOM_ENTRY_KIND,
			data: copyJson(item.appMessage, { omitUndefinedProperties: true }),
			model: convertToLlm([item.appMessage]),
		}));
		try {
			const started = await this._withCurrentDurable((host) =>
				host.startWithWrites([entry, ...customEntries, ...preStartEntries]),
			);
			if (started) {
				this._pendingNextTurnMessages.splice(0, nextTurnCount);
				for (const item of this._pendingPreStartWrites.splice(0, preStartCount)) item.done.resolve();
				return;
			}
			await this._withCurrentDurable(async ({ conversation }) => {
				this._durableStartingMessages ??= [];
				await conversation.submit({ type: "write", entry }, BACKGROUND_CONTEXT);
			});
			await this._writeCustomMessagesToDurable([...this._pendingNextTurnMessages.splice(0), ...beforeMessages]);
			await this._flushPendingPreStartWrites();
			await this._withCurrentDurable(async ({ conversation }) => {
				await conversation.submit({ type: "continue" }, BACKGROUND_CONTEXT);
			});
		} catch (error) {
			this._flushDurableStartingMessages();
			if (!(error instanceof ConversationBusy)) throw error;
		}
	}

	private async _submitInput(
		text: string,
		images: ImageContent[] | undefined,
		whenBusy: InputSubmissionDraft["whenBusy"],
		whenIdle?: InputSubmissionDraft["whenIdle"],
		onAbort?: InputSubmissionDraft["onAbort"],
	) {
		const normalized = await this._normalizePromptImages(images);
		const content: InputSubmissionDraft["content"] = [
			{ type: "text", text: normalized.hints.length ? `${text}\n\n${normalized.hints.join("\n")}` : text },
			...normalized.images,
		];
		return this._withCurrentDurable(async ({ conversation, mirror }) => {
			const submission = await conversation.submit(
				{ type: "input", content, whenBusy, whenIdle, ...(onAbort === undefined ? {} : { onAbort }) },
				BACKGROUND_CONTEXT,
			);
			return mirror.inbox?.items.some((item) => item.id === submission.id);
		});
	}

	/**
	 * Try to execute an extension command. Returns true if command was found and executed.
	 */
	private async _tryExecuteExtensionCommand(text: string): Promise<boolean> {
		// Parse command name and args
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

		const command = this._extensionRunner.getCommand(commandName);
		if (!command) return false;

		// Get command context from extension runner (includes session control methods)
		const ctx = this._extensionRunner.createCommandContext();

		try {
			await command.handler(args, ctx);
			return true;
		} catch (err) {
			// Emit error via extension runner
			this._extensionRunner.emitError({
				extensionPath: `command:${commandName}`,
				event: "command",
				error: err instanceof Error ? err.message : String(err),
			});
			return true;
		}
	}

	/**
	 * Expand skill commands (/skill:name args) to their full content.
	 * Returns the expanded text, or the original text if not a skill command or skill not found.
	 * Emits errors via extension runner if file read fails.
	 */
	private _expandSkillCommand(text: string): string {
		if (!text.startsWith("/skill:")) return text;

		const spaceIndex = text.indexOf(" ");
		const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();

		const skill = this.resourceLoader.getSkills().skills.find((s) => s.name === skillName);
		if (!skill) return text; // Unknown skill, pass through

		try {
			const content = readFileSync(skill.filePath, "utf-8");
			const body = stripFrontmatter(content).trim();
			const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
			return args ? `${skillBlock}\n\n${args}` : skillBlock;
		} catch (err) {
			// Emit error like extension commands do
			this._extensionRunner.emitError({
				extensionPath: skill.filePath,
				event: "skill_expansion",
				error: err instanceof Error ? err.message : String(err),
			});
			return text; // Return original on error
		}
	}

	private async _queueUserInput(
		text: string,
		images: ImageContent[] | undefined,
		behavior: "steer" | "followUp",
		source: InputSource,
	): Promise<QueuedInputDisposition> {
		if (text.startsWith("/")) {
			this._throwIfExtensionCommand(text);
		}

		const processedInput = await this._runInputHandlers(
			text,
			images,
			source,
			this.isStreaming ? behavior : undefined,
		);
		if (!processedInput) return "handled";

		let expandedText = this._expandSkillCommand(processedInput.text);
		expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);

		await this._submitInput(expandedText, processedInput.images, behavior, "queue", "keep");
		return "queued";
	}

	/**
	 * Queue a steering message while the agent is running.
	 * Delivered after the current assistant turn finishes executing its tool calls,
	 * before the next LLM call.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @param options Input source; defaults to interactive
	 * @throws Error if text is an extension command
	 */
	async steer(
		text: string,
		images?: ImageContent[],
		options?: { source?: InputSource },
	): Promise<QueuedInputDisposition> {
		return this._queueUserInput(text, images, "steer", options?.source ?? "interactive");
	}

	/**
	 * Queue a follow-up message to be processed after the agent finishes.
	 * Delivered only when agent has no more tool calls or steering messages.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @param options Input source; defaults to interactive
	 * @throws Error if text is an extension command
	 */
	async followUp(
		text: string,
		images?: ImageContent[],
		options?: { source?: InputSource },
	): Promise<QueuedInputDisposition> {
		return this._queueUserInput(text, images, "followUp", options?.source ?? "interactive");
	}

	/**
	 * Throw an error if the text is an extension command.
	 */
	private _throwIfExtensionCommand(text: string): void {
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const command = this._extensionRunner.getCommand(commandName);

		if (command) {
			throw new Error(
				`Extension command "/${commandName}" cannot be queued. Use prompt() or execute the command when not streaming.`,
			);
		}
	}

	/**
	 * Send a custom message to the session. Creates a CustomMessageEntry.
	 *
	 * Handles four cases:
	 * - Streaming: queues message, processed when loop pulls from queue
	 * - Streaming + triggerTurn false: appended to state/session once the current turn ends
	 * - Not streaming + triggerTurn: appends to state/session, starts new turn
	 * - Not streaming + no trigger: appends to state/session, no turn
	 *
	 * @param message Custom message with customType, content, display, details
	 * @param options.triggerTurn If true and not streaming, triggers a new LLM turn
	 * @param options.deliverAs Delivery mode: "steer", "followUp", or "nextTurn"
	 */
	async sendCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void> {
		const appMessage = {
			role: "custom" as const,
			customType: message.customType,
			// Untyped extensions can pass null/missing content; normalize at ingestion.
			content: message.content ?? [],
			display: message.display,
			details: message.details,
			timestamp: Date.now(),
		} satisfies CustomMessage<T>;
		if (options?.deliverAs === "nextTurn") {
			this._pendingNextTurnMessages.push(appMessage);
			return;
		}
		if (this._beforeAgentStartActive) {
			const done = Promise.withResolvers<void>();
			this._pendingPreStartWrites.push({ appMessage, done });
			return done.promise;
		}
		if (this._holdingPreSettleCustomMessages && options?.triggerTurn !== true) {
			const done = Promise.withResolvers<void>();
			this._pendingPreSettleWrites.push({ appMessage, done });
			return done.promise;
		}
		const triggerWhenIdle = options?.triggerTurn === true && !this.isStreaming;
		if (this._emittingAgentSettled && triggerWhenIdle) {
			const deferred = Promise.withResolvers<void>();
			this._deferredSettledActions.push(async () => {
				try {
					await this.sendCustomMessage(message, options);
					deferred.resolve();
				} catch (error) {
					deferred.reject(error);
				}
			});
			return deferred.promise;
		}
		if (triggerWhenIdle) {
			await this._runWithBeforeAgentStart({ messageType: "custom", message: appMessage }, async (beforeMessages) => {
				await this._startDurableWithWrites(
					{
						kind: CUSTOM_ENTRY_KIND,
						data: copyJson(appMessage, { omitUndefinedProperties: true }),
						model: convertToLlm([appMessage]),
					},
					beforeMessages,
				);
			});
			return;
		}
		if (this.isStreaming && (options?.deliverAs === "steer" || options?.deliverAs === "followUp")) {
			const [llmMessage] = convertToLlm([appMessage]);
			if (llmMessage?.role === "user") {
				await this._withCurrentDurable(async ({ conversation }) => {
					await conversation.submit(
						{
							type: "input",
							content: llmMessage.content,
							whenBusy: options.deliverAs === "steer" ? "steer" : "followUp",
							entry: {
								kind: CUSTOM_ENTRY_KIND,
								data: copyJson(appMessage, { omitUndefinedProperties: true }),
							},
						},
						BACKGROUND_CONTEXT,
					);
				});
				return;
			}
		}
		await this._withCurrentDurable(async ({ conversation }) => {
			await conversation.submit(
				{
					type: "write",
					entry: {
						kind: CUSTOM_ENTRY_KIND,
						data: copyJson(appMessage, { omitUndefinedProperties: true }),
						model: convertToLlm([appMessage]),
					},
				},
				BACKGROUND_CONTEXT,
			);
		});
	}

	/**
	 * Send a user message to the agent. Always triggers a turn.
	 * When the agent is streaming, use deliverAs to specify how to queue the message.
	 *
	 * @param content User message content (string or content array)
	 * @param options.deliverAs Delivery mode when streaming: "steer" or "followUp"
	 * @param options.expandPromptTemplates Whether to dispatch extension commands and expand skill commands and prompt templates. Default: false.
	 */
	async sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
	): Promise<void> {
		// Normalize content to text string + optional images
		let text: string;
		let images: ImageContent[] | undefined;

		if (typeof content === "string") {
			text = content;
		} else {
			const textParts: string[] = [];
			images = [];
			for (const part of content) {
				if (part.type === "text") {
					textParts.push(part.text);
				} else {
					images.push(part);
				}
			}
			text = textParts.join("\n");
			if (images.length === 0) images = undefined;
		}

		await this._prompt(
			text,
			{
				expandPromptTemplates: options?.expandPromptTemplates ?? false,
				streamingBehavior: options?.deliverAs,
				images,
				source: "extension",
			},
			true,
		);
	}

	/**
	 * Clear all queued messages and return them.
	 * Useful for restoring to editor when user aborts.
	 * @returns Object with steering and followUp arrays
	 */
	async clearQueue(): Promise<{ steering: string[]; followUp: string[] }> {
		const cleared = { steering: [] as string[], followUp: [] as string[] };
		const host = this._durable;
		if (!host) return cleared;
		for (const item of host.mirror.inbox?.items ?? []) {
			if (item.mode === "write") continue;
			if ((await host.harness.abortSubmission(item.id, BACKGROUND_CONTEXT, host.conversation.id)) === "aborted") {
				cleared[item.mode === "steer" ? "steering" : "followUp"].push(contentText(item.content, ""));
			}
		}
		return cleared;
	}

	/** All committed pending submissions, including context-affecting writes. */
	get pendingMessageCount(): number {
		return this._durable?.mirror.inbox?.items.length ?? 0;
	}

	getSteeringMessages(): readonly string[] {
		return this._readInbox("steer");
	}

	getFollowUpMessages(): readonly string[] {
		return this._readInbox("followUp");
	}

	private _readInbox(mode: "steer" | "followUp"): string[] {
		return (this._durable?.mirror.inbox?.items ?? []).flatMap((item) =>
			item.mode === mode ? [contentText(item.content, "")] : [],
		);
	}

	get resourceLoader(): ResourceLoader {
		return this._resourceLoader;
	}

	private _emptyAbortedAssistant(): AssistantMessage | undefined {
		const model = this.model;
		if (!model) return undefined;
		return {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "aborted",
			errorMessage: "Operation aborted",
			timestamp: Date.now(),
		};
	}

	/**
	 * Abort current operation and wait for agent to become idle.
	 */
	async abort(): Promise<void> {
		// Record caller intent for settlement; `_durableAbortMark` is only the short-lived preflight gate.
		this._durableAbortEpoch++;
		this._durableAbortIntent = true;
		if (this._beforeAgentStartActive) {
			this._beforeAgentStartAborted = true;
		}
		if (this._isBeforeSettle) {
			this._abortDuringBeforeSettle = true;
		}
		this._runCancellation?.cancel();
		this.abortRetry();
		this.abortCompaction();
		this.abortBranchSummary();
		if (this._beforeAgentStartDone) {
			await this._beforeAgentStartDone;
		}
		const mark = this._durable?.conversation.abort(BACKGROUND_CONTEXT);
		this._durableAbortMark = mark;
		try {
			await mark;
			await this.waitForIdle();
		} finally {
			if (this._durableAbortMark === mark) this._durableAbortMark = undefined;
		}
	}

	async waitForIdle(): Promise<void> {
		while (true) {
			if (this._beforeAgentStartDone) {
				await this._beforeAgentStartDone;
			}
			await this._durable?.conversation.waitForIdle(BACKGROUND_CONTEXT);
			await Promise.all(this._durableCompactionEvents.values());
			await this._durableEventQueue;
			await this._durableBashFlush;
			// The parked branch-summary and legacy manual compaction paths still own their controllers.
			if (
				this._compactionAbortController ||
				this._autoCompactionAbortController ||
				this._branchSummaryAbortController
			) {
				await this._getIdleWaitPromise();
			}
			if (
				!this._beforeAgentStartActive &&
				!this._isBeforeSettle &&
				!this._turnEndBoundaryActive &&
				!this.isStreaming &&
				this._durableEventPending === 0 &&
				!this._compactionAbortController &&
				!this._autoCompactionAbortController &&
				!this._branchSummaryAbortController
			) {
				return;
			}
		}
	}

	// =========================================================================
	// Model Management
	// =========================================================================

	private async _emitModelSelect(
		nextModel: Model<any>,
		previousModel: Model<any> | undefined,
		source: "set" | "cycle" | "restore",
	): Promise<void> {
		if (modelsAreEqual(previousModel, nextModel)) return;
		await this._extensionRunner.emit({
			type: "model_select",
			model: nextModel,
			previousModel,
			source,
		});
	}

	private async _applyModelSwitch(
		model: Model<any>,
		thinkingLevel: ThinkingLevel,
		source: "set" | "cycle",
		options: ModelMutationOptions,
	): Promise<void> {
		const previousModel = this.model;
		const previousLevel = this.thinkingLevel;
		const availableLevels = getSupportedThinkingLevels(model) as ThinkingLevel[];
		const effectiveLevel = availableLevels.includes(thinkingLevel)
			? thinkingLevel
			: (clampThinkingLevel(model, thinkingLevel) as ThinkingLevel);

		if (this._durable) {
			this._durableFailedResponse = undefined;
			this._pendingRoutedThinkingLevel = undefined;
			this._durable.setSelectedModel(model);
			await this._enqueueDurableConfigure((host) => {
				host.setSelectedModel(model);
				return {
					model: { provider: model.provider, modelId: model.id },
					thinkingLevel: effectiveLevel === "off" ? null : effectiveLevel,
				};
			});
		} else {
			this.agent.state.model = model;
			this.agent.state.thinkingLevel = effectiveLevel;
		}

		this.sessionManager.appendModelChange(model.provider, model.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
			this._addPersistedDefaultToNonEmptyScope(model);
		}

		if (effectiveLevel !== previousLevel) {
			this.sessionManager.appendThinkingLevelChange(effectiveLevel);
			this._emit({ type: "thinking_level_changed", level: effectiveLevel });
			void this._extensionRunner.emit({
				type: "thinking_level_select",
				level: effectiveLevel,
				previousLevel,
			});
		}

		await this._emitModelSelect(model, previousModel, source);
	}

	/**
	 * Set model directly.
	 * Validates that auth is configured and saves to the session transcript.
	 * Persists to global defaults only when options.persist is true.
	 * @throws Error if no auth is configured for the model
	 */
	async setModel(model: Model<any>, options: ModelMutationOptions = {}): Promise<void> {
		if (!(await this._modelRuntime.checkAuth(model.provider))) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}
		await this.flushDurableConfig();
		const thinkingLevel = this._getThinkingLevelForModelSwitch(model);
		await this._applyModelSwitch(model, thinkingLevel, "set", options);
	}

	private _addPersistedDefaultToNonEmptyScope(model: Model<any>): void {
		if (this._scopedModels.length === 0) return;
		if (this._scopedModels.some((scoped) => modelsAreEqual(scoped.model, model))) return;

		this._scopedModels = [...this._scopedModels, { model }];

		const enabledModels = this.settingsManager.getEnabledModels();
		if (!enabledModels?.length) return;

		const modelReference = `${model.provider}/${model.id}`;
		if (enabledModels.some((pattern) => pattern.toLowerCase() === modelReference.toLowerCase())) return;
		this.settingsManager.setEnabledModels([...enabledModels, modelReference]);
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(
		direction: "forward" | "backward" = "forward",
		options: ModelMutationOptions = {},
	): Promise<ModelCycleResult | undefined> {
		await this.flushDurableConfig();
		if (this._scopedModels.length > 0) {
			return this._cycleScopedModel(direction, options);
		}
		return this._cycleAvailableModel(direction, options);
	}

	private async _cycleScopedModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableIds = new Set(
			this._modelRuntime.getAvailableSnapshot().map((model) => `${model.provider}\0${model.id}`),
		);
		const scopedModels = this._scopedModels.filter((scoped) =>
			availableIds.has(`${scoped.model.provider}\0${scoped.model.id}`),
		);
		const currentModel = this.model;
		const currentIndex = scopedModels.findIndex((sm) => modelsAreEqual(sm.model, currentModel));
		const nextIndex = getNextCycleIndex(currentIndex, scopedModels.length, direction);
		if (nextIndex === undefined) return undefined;
		const next = scopedModels[nextIndex];
		const thinkingLevel = this._getThinkingLevelForModelSwitch(next.model, next.thinkingLevel);

		await this._applyModelSwitch(next.model, thinkingLevel, "cycle", options);

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	private async _cycleAvailableModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableModels = this._modelRuntime.getAvailableSnapshot();
		const currentModel = this.model;
		const currentIndex = availableModels.findIndex((m) => modelsAreEqual(m, currentModel));
		const nextIndex = getNextCycleIndex(currentIndex, availableModels.length, direction);
		if (nextIndex === undefined) return undefined;
		const nextModel = availableModels[nextIndex];

		const thinkingLevel = this._getThinkingLevelForModelSwitch(nextModel);
		await this._applyModelSwitch(nextModel, thinkingLevel, "cycle", options);

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	/**
	 * Set thinking level.
	 * Clamps to model capabilities based on available thinking levels.
	 * Saves the clamped level to the session transcript only if the level actually changes.
	 * Persists the requested level to global defaults only when options.persist is true.
	 */
	setThinkingLevel(level: ThinkingLevel, options: ModelMutationOptions = {}): void {
		const availableLevels = this.getAvailableThinkingLevels();
		const effectiveLevel = availableLevels.includes(level) ? level : this._clampThinkingLevel(level, availableLevels);

		// Only persist if actually changing
		const previousLevel = this.thinkingLevel;
		const isChanging = effectiveLevel !== previousLevel;

		if (this._durable) {
			const pending = { level: effectiveLevel };
			this._pendingDurableThinking = pending;
			const clearPending = () => {
				if (this._pendingDurableThinking === pending) this._pendingDurableThinking = undefined;
			};
			void this._enqueueDurableConfigure(() => ({
				thinkingLevel: effectiveLevel === "off" ? null : effectiveLevel,
			})).then(clearPending, clearPending);
		} else {
			this.agent.state.thinkingLevel = effectiveLevel;
		}

		if (options.persist) {
			this.settingsManager.setDefaultThinkingLevel(level);
		}

		if (isChanging) {
			this.sessionManager.appendThinkingLevelChange(effectiveLevel);
			this._emit({ type: "thinking_level_changed", level: effectiveLevel });
			void this._extensionRunner.emit({
				type: "thinking_level_select",
				level: effectiveLevel,
				previousLevel,
			});
		}
	}

	/**
	 * Cycle to next thinking level.
	 * @returns New level, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(options: ModelMutationOptions = {}): ThinkingLevel | undefined {
		if (!this.supportsThinking()) return undefined;

		const levels = this.getAvailableThinkingLevels();
		const currentIndex = levels.indexOf(this.thinkingLevel);
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];

		this.setThinkingLevel(nextLevel, options);
		return nextLevel;
	}

	/**
	 * Get available thinking levels for current model.
	 * The provider will clamp to what the specific model supports internally.
	 */
	getAvailableThinkingLevels(): ThinkingLevel[] {
		if (!this.model) return [...THINKING_LEVEL_OPTIONS];
		return getSupportedThinkingLevels(this.model) as ThinkingLevel[];
	}

	/**
	 * Check if current model supports thinking/reasoning.
	 */
	supportsThinking(): boolean {
		return !!this.model?.reasoning;
	}

	private _getThinkingLevelForModelSwitch(targetModel?: Model<any>, explicitLevel?: ThinkingLevel): ThinkingLevel {
		if (explicitLevel !== undefined) {
			return explicitLevel;
		}
		// Per-model default takes priority when switching to a model that has one
		if (targetModel) {
			const perModel = this.settingsManager.getModelThinkingLevel(targetModel.provider, targetModel.id);
			if (perModel !== undefined) {
				return perModel;
			}
		}
		return this.settingsManager.getDefaultThinkingLevel() ?? this.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
	}

	private _clampThinkingLevel(level: ThinkingLevel, _availableLevels: ThinkingLevel[]): ThinkingLevel {
		return this.model ? (clampThinkingLevel(this.model, level) as ThinkingLevel) : "off";
	}

	// =========================================================================
	// Queue Mode Management
	// =========================================================================

	private syncQueueModesFromSettings(): void {
		this.agent.steeringMode = this.settingsManager.getSteeringMode();
		this.agent.followUpMode = this.settingsManager.getFollowUpMode();
	}

	/**
	 * Set steering message mode.
	 * Saves to settings.
	 */
	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.agent.steeringMode = mode;
		this.settingsManager.setSteeringMode(mode);
	}

	/**
	 * Set follow-up message mode.
	 * Saves to settings.
	 */
	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.agent.followUpMode = mode;
		this.settingsManager.setFollowUpMode(mode);
	}

	// =========================================================================
	// Compaction
	// =========================================================================

	private async _completeDurableCompaction(
		host: DurableHost,
		model: Model<Api>,
		context: ModelContext,
		options: ModelsSimpleStreamOptions | undefined,
	): Promise<AssistantMessage> {
		const statuses = host.mirror.ended ? undefined : host.mirror.live?.compactions;
		// Manual admission drains the prior run and gates new prompts. Never attribute an ambiguous request.
		const status = statuses?.length === 1 ? statuses[0] : undefined;
		const plan = status?.trigger === "manual" ? this._manualCompactionPlans.get(status.taskId) : undefined;
		if (!plan || host !== this._durable) return this._modelRuntime.completeSimple(model, context, options);

		const stream = this.agent.streamFunction;
		const response = await lazyStream(
			model,
			async () => {
				const { model: requestModel, ...auth } = await this._getSummarizationStreamAuth(
					model,
					stream,
					options?.signal,
				);
				return stream(requestModel, manualCompactionTranscript(context), { ...options, ...auth });
			},
			undefined,
			options?.signal,
		).result();
		if (response.stopReason === "stop") plan.usage = response.usage;
		return response;
	}

	private _publishManualCompactionRetries(before: LiveState["compactions"], after: LiveState["compactions"]): void {
		const old = before?.find((status) => this._manualCompactionPlans.has(status.taskId));
		const now = after?.find((status) => this._manualCompactionPlans.has(status.taskId));
		if (now?.retry && old?.retry === undefined) {
			const policy = this.settingsManager.getRetrySettings();
			this._emit({
				type: "summarization_retry_scheduled",
				attempt: now.attempt,
				maxAttempts: policy.maxRetries,
				delayMs: retryDelayMs(policy, now.attempt),
				errorMessage: now.retry.error,
			});
		} else if (now && old?.retry && !now.retry) {
			this._emit({ type: "summarization_retry_attempt_start", source: "compaction", reason: "manual" });
		} else if (!now && old && (old.attempt > 1 || old.retry)) {
			this._emit({ type: "summarization_retry_finished" });
		}
	}

	private async _durableBeforeCompact(
		host: DurableHost,
		cut: Parameters<CompactionHooks["beforeCompact"]>[0],
		api: HookApi,
		context: Context,
	): Promise<Awaited<ReturnType<CompactionHooks["beforeCompact"]>>> {
		if (this._durable !== host || host.mirror.ended || host.conversation.id !== api.conversationId) return undefined;
		const status = host.mirror.live?.compactions?.find(({ taskId }) => taskId === api.taskId);
		if (!status) return undefined;
		const willRetry = status.trigger === "overflow" && status.blocking && !host.mirror.live?.run?.afterRun;
		const plan: DurableCompactionPlan = { tokensBefore: 0 };
		if (cut.reason === "manual") {
			if (!this._compactionAbortController) return undefined;
			this._manualCompactionPlans.set(status.taskId, plan);
		} else {
			this._emit({ type: "compaction_start", reason: cut.reason });
			const observed = this._observeDurableCompaction(host, status.taskId, cut.reason, willRetry, plan)
				.catch((error: unknown) => console.error("Could not observe compaction", error))
				.finally(() => this._durableCompactionEvents.delete(status.taskId));
			this._durableCompactionEvents.set(status.taskId, observed);
		}
		const view = await host.conversation.context(context);
		const preparation = durableCompactionPreparation(
			cut,
			view,
			this._historyIds(),
			this.settingsManager.getCompactionSettings(this.model),
		);
		plan.tokensBefore = preparation.tokensBefore;
		const signal = context.abortSignal ?? new AbortController().signal;
		const result = this._extensionRunner.hasHandlers("session_before_compact")
			? ((await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: historyEntries(this._historyIds(), await scanHistory(host.conversation)),
					customInstructions: cut.instructions,
					reason: cut.reason,
					willRetry,
					signal,
				})) as SessionBeforeCompactResult | undefined)
			: undefined;
		if (result?.cancel) {
			plan.declined = new Error("Compaction cancelled");
			return { kind: "decline" };
		}
		if (!result?.compaction) {
			const model = this.model;
			if (!model || !isVirtualModel(model)) return undefined;
			try {
				// Pi's split-turn summarizer uses one routed model and that model's output budget for both calls.
				const request = await this._getSummarizationRequestAuth(model, signal);
				const generated = await this._generateCompaction(
					preparation,
					request,
					cut.instructions,
					signal,
					cut.reason,
				);
				plan.generated = generated;
				return {
					kind: "summary",
					summary: generated.summary,
					...(generated.usage
						? {
								modelUsage: {
									model: { provider: request.model.provider, modelId: request.model.id },
									usage: generated.usage,
								},
							}
						: {}),
				};
			} catch (error) {
				plan.declined = error instanceof Error ? error : new Error(String(error));
				return { kind: "decline" };
			}
		}
		plan.provided = result.compaction;
		const parsedFirstKept = this._historyIds().parse(result.compaction.firstKeptEntryId);
		if (parsedFirstKept === undefined) {
			plan.declined = new Error("Durable compaction does not support changing the first kept entry");
			return { kind: "decline" };
		}
		return {
			kind: "summary",
			summary: result.compaction.summary,
			...(parsedFirstKept !== cut.firstKept ? { firstKept: parsedFirstKept } : {}),
		};
	}

	private async _finishDurableCompaction(
		host: DurableHost,
		marker: NonNullable<Awaited<ReturnType<typeof committedCompaction>>>,
		plan: DurableCompactionPlan,
		reason: CompactionReason,
		willRetry: boolean,
	): Promise<CompactionResult> {
		const ids = this._historyIds();
		const firstKeptEntryId = ids.format(marker.firstKept);
		const usage = (plan.provided ?? plan.generated)?.usage ?? plan.usage;
		const tokensBefore = plan.provided?.tokensBefore ?? plan.tokensBefore;
		if (reason === "manual" && usage) {
			const metadata = {
				usage: copyJson(usage, { omitUndefinedProperties: true }) as JsonRepresentation<Usage>,
				tokensBefore,
			};
			await host.conversation.commit(async (tx) => {
				const { entries } = await tx.doc(ManualCompactionMetadata);
				if (Object.hasOwn(entries, marker.entry.id)) return;
				entries[marker.entry.id] = metadata;
				// Native calls are already counted. Hook summaries have no model identity, so count their
				// reported usage once under the hook name in the unattributed (tools/summaries) bucket.
				if (plan.provided) {
					const { tools } = await tx.doc(UsageDoc, host.conversation.id);
					const key = "coding-agent.session_before_compact";
					const previous = tools[key];
					tools[key] = previous ? combineUsage(previous, usage) : metadata.usage;
				}
			}, BACKGROUND_CONTEXT);
		}
		const result: CompactionResult = {
			...(plan.provided ?? plan.generated),
			usage,
			summary: marker.summary,
			firstKeptEntryId,
			tokensBefore,
			estimatedTokensAfter: this.messages.reduce((sum, message) => sum + estimateTokens(message), 0),
		};
		const fromExtension = plan.provided !== undefined;
		if (this._extensionRunner.hasHandlers("session_compact")) {
			const previous = (
				await host.conversation.entries(
					{ maxEntryId: (marker.entry.id - 1) as EntryId },
					1,
					undefined,
					BACKGROUND_CONTEXT,
				)
			).items[0];
			await this._extensionRunner.emit({
				type: "session_compact",
				compactionEntry: {
					...result,
					type: "compaction",
					id: ids.format(marker.entry.id),
					parentId: previous ? ids.format(previous.id) : null,
					timestamp: new Date(marker.message.timestamp).toISOString(),
					fromHook: fromExtension,
				},
				fromExtension,
				reason,
				willRetry,
			});
		}
		return result;
	}

	private async _observeDurableCompaction(
		host: DurableHost,
		id: TaskId<NativeCompactionResult>,
		reason: CompactionReason,
		willRetry: boolean,
		plan: DurableCompactionPlan,
	): Promise<void> {
		try {
			const receipt = await host.harness.waitForTask(id, BACKGROUND_CONTEXT);
			if (plan.declined) throw plan.declined;
			const marker = await committedCompaction(host, receipt);
			const result = marker && (await this._finishDurableCompaction(host, marker, plan, reason, willRetry));
			this._emit({
				type: "compaction_end",
				reason,
				result,
				aborted: false,
				willRetry: result !== undefined && willRetry,
			});
		} catch (error) {
			await this._failDurableCompaction(reason, willRetry, plan, error);
		}
	}

	private async _failDurableCompaction(
		reason: CompactionReason,
		willRetry: boolean,
		plan: DurableCompactionPlan | undefined,
		error: unknown,
	): Promise<void> {
		const message = error instanceof Error ? error.message : String(error);
		const aborted = message === "Compaction cancelled";
		const errorMessage = aborted ? undefined : `Compaction failed: ${message}`;
		this._emit({ type: "compaction_end", reason, aborted, willRetry: false, result: undefined, errorMessage });
		await this._emitSessionCompactFailed({
			reason,
			willRetry,
			aborted,
			errorMessage,
			fromExtension: plan?.provided !== undefined,
		});
	}

	private async _compactDurable(instructions?: string): Promise<CompactionResult> {
		if (this._compactionAbortController || this._manualCompactionPending) {
			throw new Error("Compaction is already in progress");
		}
		// Own the handoff before abort yields: the response may finish while the abort is being admitted.
		this._manualCompactionPending = true;
		try {
			await this.abort();
		} finally {
			this._manualCompactionPending = false;
		}
		const controller = new AbortController();
		this._compactionAbortController = controller;
		this._emit({ type: "compaction_start", reason: "manual" });
		let taskId: TaskId<NativeCompactionResult> | undefined;
		try {
			const host = await this._withCurrentDurable(async (host) => host);
			if (!this.model) throw new Error(formatNoModelSelectedMessage());
			const id = await host.conversation.compact(instructions, BACKGROUND_CONTEXT);
			taskId = id;
			const cancel = () => {
				void host.harness.abortTask(id, BACKGROUND_CONTEXT).catch((error: unknown) => {
					console.error("Could not abort compaction", error);
				});
			};
			controller.signal.addEventListener("abort", cancel, { once: true });
			try {
				if (controller.signal.aborted) cancel();
				const receipt = await host.harness.waitForTask(id, BACKGROUND_CONTEXT);
				const plan = this._manualCompactionPlans.get(id);
				if (plan?.declined) throw plan.declined;
				const marker = await committedCompaction(host, receipt);
				if (!marker || !plan) throw new Error("Nothing to compact (session too small)");
				const result = await this._finishDurableCompaction(host, marker, plan, "manual", false);
				this._clearManualCompactionState();
				this._emit({ type: "compaction_end", reason: "manual", result, aborted: false, willRetry: false });
				return result;
			} finally {
				controller.signal.removeEventListener("abort", cancel);
			}
		} catch (error) {
			const plan = taskId === undefined ? undefined : this._manualCompactionPlans.get(taskId);
			this._clearManualCompactionState();
			const failure = controller.signal.aborted ? new Error("Compaction cancelled") : error;
			await this._failDurableCompaction("manual", false, plan, failure);
			throw failure;
		} finally {
			if (taskId !== undefined) this._manualCompactionPlans.delete(taskId);
			if (this._compactionAbortController === controller) this._clearManualCompactionState();
		}
	}

	/** Generate Pi's built-in compaction summary for manual and automatic compaction. */
	private async _runDefaultCompaction(
		preparation: CompactionPreparation,
		model: Model<any>,
		customInstructions: string | undefined,
		signal: AbortSignal,
		reason: "manual" | "threshold" | "overflow",
	): Promise<CompactionResult> {
		// Resolve the request only when Pi summarizes itself: routing may call models or fail.
		const request = await this._getSummarizationRequestAuth(model, signal);
		return this._generateCompaction(preparation, request, customInstructions, signal, reason);
	}

	private _generateCompaction(
		preparation: CompactionPreparation,
		request: Awaited<ReturnType<AgentSession["_getSummarizationRequestAuth"]>>,
		customInstructions: string | undefined,
		signal: AbortSignal,
		reason: CompactionReason,
	): Promise<CompactionResult> {
		return compact(
			preparation,
			request.model,
			request.apiKey,
			request.headers,
			customInstructions,
			signal,
			request.thinkingLevel,
			this.agent.streamFunction,
			request.env,
			this.settingsManager.getRetrySettings(),
			this._summarizationRetryCallbacks({ source: "compaction", reason }),
			undefined, // sessionId
		);
	}

	private _clearManualCompactionState(): void {
		this._compactionAbortController = undefined;
		this._resolveIdleWaitIfIdle();
	}

	/**
	 * Manually compact the session context.
	 *
	 * This is the manual entry point used by `/compact`, RPC, and extensions.
	 * Durable sessions admit a conversation-owned task; the generation owns its
	 * automatic threshold and overflow decisions. Without a durable host, use the legacy path.
	 *
	 * Aborts the current agent operation first. Manual compaction never retries or
	 * continues the interrupted agent turn.
	 *
	 * @param customInstructions Optional instructions for the compaction summary
	 */
	async compact(customInstructions?: string): Promise<CompactionResult> {
		if (this._durable) return this._compactDurable(customInstructions);
		await this.abort();
		this._compactionAbortController = new AbortController();
		this._emit({ type: "compaction_start", reason: "manual" });
		let fromExtension = false;
		let cancelledByExtension = false;

		try {
			const model = this.model;
			if (!model) {
				throw new Error(formatNoModelSelectedMessage());
			}

			const settings = this.settingsManager.getCompactionSettings(model);
			const pathEntries = this.sessionManager.getBranch();

			const preparation = prepareCompaction(pathEntries, settings);
			if (!preparation) {
				// Check why we can't compact
				const lastEntry = pathEntries[pathEntries.length - 1];
				if (lastEntry?.type === "compaction") {
					throw new Error("Already compacted");
				}
				throw new Error("Nothing to compact (session too small)");
			}

			let extensionCompaction: CompactionResult | undefined;

			if (this._extensionRunner.hasHandlers("session_before_compact")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					customInstructions,
					reason: "manual",
					willRetry: false,
					signal: this._compactionAbortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (result?.cancel) {
					cancelledByExtension = true;
					throw new Error("Compaction cancelled");
				}

				if (result?.compaction) {
					extensionCompaction = result.compaction;
					fromExtension = true;
				}
			}

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
			} else {
				// Shared default summary generator, also used by automatic compaction.
				const result = await this._runDefaultCompaction(
					preparation,
					model,
					customInstructions,
					this._compactionAbortController.signal,
					"manual",
				);
				summary = result.summary;
				firstKeptEntryId = result.firstKeptEntryId;
				tokensBefore = result.tokensBefore;
				usage = result.usage;
				details = result.details;
			}

			if (this._compactionAbortController.signal.aborted) {
				throw new Error("Compaction cancelled");
			}

			this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage);
			const newEntries = this.sessionManager.getEntries();
			this._refreshFinalizedContext();
			const estimatedTokensAfter = estimateMessagesTokens(this.sessionManager.buildSessionProjection().messages);

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
					reason: "manual",
					willRetry: false,
				});
			}

			const compactionResult: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			// compaction_end listeners may submit queued prompts, so expose idle state before notifying them.
			this._clearManualCompactionState();
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: compactionResult,
				aborted: false,
				willRetry: false,
			});
			return compactionResult;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const aborted = this._compactionAbortController.signal.aborted || cancelledByExtension;
			const errorMessage = aborted ? undefined : `Compaction failed: ${message}`;
			this._clearManualCompactionState();
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: undefined,
				aborted,
				willRetry: false,
				errorMessage,
			});
			await this._emitSessionCompactFailed({
				reason: "manual",
				errorMessage,
				aborted,
				willRetry: false,
				fromExtension,
			});
			throw error;
		} finally {
			this._clearManualCompactionState();
		}
	}

	/**
	 * Cancel in-progress compaction (manual or auto).
	 */
	abortCompaction(): void {
		this._compactionAbortController?.abort();
		this._autoCompactionAbortController?.abort();
		const host = this._durable;
		if (!host || host.mirror.ended) return;
		for (const compaction of host.mirror.live?.compactions ?? []) {
			if (compaction.trigger === "manual") continue;
			void host.harness.abortTask(compaction.taskId, BACKGROUND_CONTEXT).catch((error: unknown) => {
				console.error("Could not abort compaction", error);
			});
		}
	}

	/**
	 * Cancel in-progress branch summarization.
	 */
	abortBranchSummary(): void {
		this._branchSummaryAbortController?.abort();
	}

	/**
	 * Dispatch automatic compaction after `agent_end` or before prompt submission.
	 * Manual compaction does not call this method; it enters through `compact()`.
	 *
	 * Automatic cases:
	 * 1. Overflow with retry: a context-overflow error or recoverable length stop;
	 *    remove the failed assistant message, compact, and retry the turn once.
	 * 2. Overflow without retry: a successful response exceeded the configured
	 *    context window; compact but preserve the completed response.
	 * 3. Threshold without retry: valid or estimated context usage crossed the
	 *    configured threshold; compact without retrying the completed response.
	 *
	 * Each case calls `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, that method calls the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * @param assistantMessage The assistant message to check
	 * @param skipAbortedCheck If false, include aborted messages (for pre-prompt check). Default: true
	 * @returns Whether the post-run loop should call `agent.continue()` for overflow recovery or queued messages
	 */
	// biome-ignore lint/correctness/noUnusedPrivateClassMembers: Retained for the scheduled P7b/P8 migration; not called by durable runs.
	private async _checkCompaction(assistantMessage: AssistantMessage, skipAbortedCheck = true): Promise<boolean> {
		const settings = this.settingsManager.getCompactionSettings(this.model);
		if (!settings.enabled) return false;

		// Skip if message was aborted (user cancelled) - unless skipAbortedCheck is false
		if (skipAbortedCheck && assistantMessage.stopReason === "aborted") return false;

		// Skip overflow check if the message came from a different model.
		// This handles the case where user switched from a smaller-context model (e.g. opus)
		// to a larger-context model (e.g. codex) - the overflow error from the old model
		// shouldn't trigger compaction for the new model. Under a virtual selection, the
		// physical model that produced the message supplies the limits.
		const messageModel = this._modelForMessage(assistantMessage);
		const sameModel = messageModel !== undefined;
		const contextWindow = (messageModel ?? this.model)?.contextWindow ?? 0;

		// Skip compaction checks if this assistant message is older than the latest
		// compaction boundary. This prevents a stale pre-compaction usage/error
		// from retriggering compaction on the first prompt after compaction.
		const compactionEntry = getLatestCompactionEntry(this.sessionManager.getBranch());
		const assistantIsFromBeforeCompaction =
			compactionEntry !== null && assistantMessage.timestamp <= new Date(compactionEntry.timestamp).getTime();
		if (assistantIsFromBeforeCompaction) {
			return false;
		}

		// Automatic cases 1 and 2: context overflow.
		// A length stop is recoverable when output ended below the model's original desired limit,
		// independent of the configured context size or any context-clamped provider request limit.
		const currentProjection = this.sessionManager.buildSessionProjection();
		const assistantEntryId = this._findPersistedMessageEntryId(assistantMessage);
		const assistantIsProjected =
			assistantEntryId === undefined ||
			currentProjection.entries.some(
				(entry) =>
					entry.sourceEntry.id === assistantEntryId &&
					entry.messages.some((message) => message.role === "assistant"),
			);
		const branch = this.sessionManager.getBranch();
		const assistantIndex = assistantEntryId ? branch.findIndex((entry) => entry.id === assistantEntryId) : -1;
		const entriesAfterAssistant = assistantIndex >= 0 ? branch.slice(assistantIndex + 1) : [];
		const hasPostAssistantContextEdit = entriesAfterAssistant.some((entry) => entry.type === "context_edit");
		const latestAssistantEdit = entriesAfterAssistant
			.filter(
				(entry): entry is ContextEditEntry => entry.type === "context_edit" && entry.targetId === assistantEntryId,
			)
			.at(-1);
		const assistantRetainedForExplicitRecovery =
			assistantEntryId === undefined ||
			(!entriesAfterAssistant.some((entry) => entry.type === "compaction") &&
				latestAssistantEdit?.replacement !== null);
		const assistantUsageMatchesProjection = assistantIsProjected && !hasPostAssistantContextEdit;
		const explicitOverflow = assistantMessage.stopReason === "error" && isContextOverflow(assistantMessage);
		const contextOverflow =
			sameModel &&
			((explicitOverflow && assistantRetainedForExplicitRecovery) ||
				(assistantUsageMatchesProjection && isContextOverflow(assistantMessage, contextWindow)));
		const recoverableLength =
			sameModel && assistantIsProjected && isRecoverableLength(assistantMessage, messageModel.maxTokens);
		if (contextOverflow || recoverableLength) {
			const willRetry = assistantMessage.stopReason !== "stop";

			// Case 2: the response completed successfully. Compact, but do not retry because
			// agent.continue() cannot continue from a completed assistant response.
			if (!willRetry) {
				return await this._runAutoCompaction("overflow", false);
			}

			if (this._overflowRecoveryAttempted) {
				const errorMessage = contextOverflow
					? "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model."
					: "Truncated response recovery failed after one compact-and-retry attempt.";
				this._emit({
					type: "compaction_end",
					reason: "overflow",
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage,
				});
				await this._emitSessionCompactFailed({
					reason: "overflow",
					errorMessage,
					aborted: false,
					willRetry: false,
					fromExtension: false,
				});
				return false;
			}

			// Persistently omit the selected final attempt before post-run recovery compaction.
			this._overflowRecoveryAttempted = true;
			this._omitRecoveryAttempt(assistantMessage);
			const retry = await this._runAutoCompaction("overflow", willRetry);
			if (retry) this._failedResponse = assistantMessage;
			return retry;
		}

		// Case 3: threshold compaction without retry.
		// For error messages or all-zero usage messages, estimate from the last valid response.
		// This ensures sessions that hit persistent API errors (e.g. 529) or malformed zero-usage
		// responses can still compact and do not reset context accounting.
		let contextTokens: number;
		const projection = currentProjection;
		const hasContextEdits = projection.entries.some((entry) => entry.sourceEntry.type === "context_edit");
		const directContextTokens = assistantMessage.usage ? calculateContextTokens(assistantMessage.usage) : 0;
		if (hasContextEdits) {
			contextTokens = estimateProjectedContextTokens(projection, branch).tokens;
		} else if (assistantMessage.stopReason === "error" || directContextTokens === 0) {
			const messages = this.agent.state.messages;
			const estimate = estimateContextTokens(messages);
			if (assistantMessage.stopReason === "error" && directContextTokens === 0 && estimate.lastUsageIndex === null) {
				return false;
			}
			// Without provider usage, estimate.tokens is the pure message-size estimate.
			// Only usage-backed estimates need the stale pre-compaction check.
			if (estimate.lastUsageIndex !== null) {
				// Verify the usage source is post-compaction. Kept pre-compaction messages
				// have stale usage reflecting the old (larger) context and would falsely
				// trigger compaction right after one just finished.
				const usageMsg = messages[estimate.lastUsageIndex];
				if (
					compactionEntry &&
					usageMsg.role === "assistant" &&
					(usageMsg as AssistantMessage).timestamp <= new Date(compactionEntry.timestamp).getTime()
				) {
					return false;
				}
			}
			contextTokens = estimate.tokens;
		} else {
			contextTokens = directContextTokens;
		}
		if (shouldCompact(contextTokens, contextWindow, settings)) {
			return await this._runAutoCompaction("threshold", false);
		}
		return false;
	}

	/**
	 * Execute threshold or overflow compaction. Manual compaction uses
	 * `AgentSession.compact()` instead. Both paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts` after preparation and extension
	 * interception.
	 *
	 * @param reason Automatic trigger selected by `_checkCompaction()`
	 * @param willRetry Whether to continue the interrupted turn after overflow compaction
	 * @returns Whether the post-run loop should call `agent.continue()`
	 */
	private async _runAutoCompaction(reason: "overflow" | "threshold", willRetry: boolean): Promise<boolean> {
		const model = this.model;
		const settings = this.settingsManager.getCompactionSettings(model);
		let abortController: AbortController | undefined;
		let started = false;
		let fromExtension = false;
		let cancelledByExtension = false;

		try {
			if (!model) {
				return false;
			}

			const pathEntries = this.sessionManager.getBranch();
			const preparation = prepareCompaction(pathEntries, settings);
			if (!preparation) {
				return false;
			}

			abortController = new AbortController();
			this._autoCompactionAbortController = abortController;
			started = true;
			this._emit({ type: "compaction_start", reason });
			abortController.signal.throwIfAborted();

			let extensionCompaction: CompactionResult | undefined;

			if (this._extensionRunner.hasHandlers("session_before_compact")) {
				const extensionResult = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					customInstructions: undefined,
					reason,
					willRetry,
					signal: abortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (extensionResult?.cancel) {
					cancelledByExtension = true;
					throw new Error("Compaction cancelled");
				}

				if (extensionResult?.compaction) {
					extensionCompaction = extensionResult.compaction;
					fromExtension = true;
				}
			}
			abortController.signal.throwIfAborted();

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
			} else {
				// Shared default summary generator, also used by manual compaction.
				const compactResult = await this._runDefaultCompaction(
					preparation,
					model,
					undefined,
					abortController.signal,
					reason,
				);
				summary = compactResult.summary;
				firstKeptEntryId = compactResult.firstKeptEntryId;
				tokensBefore = compactResult.tokensBefore;
				usage = compactResult.usage;
				details = compactResult.details;
			}
			abortController.signal.throwIfAborted();

			this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage);
			const newEntries = this.sessionManager.getEntries();
			this._refreshFinalizedContext();
			const estimatedTokensAfter = estimateMessagesTokens(this.sessionManager.buildSessionProjection().messages);

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
					reason,
					willRetry,
				});
			}

			const result: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			this._emit({ type: "compaction_end", reason, result, aborted: false, willRetry });

			if (willRetry) return true;

			// The legacy caller must resume for items queued directly on Agent. Durable generations
			// instead consume their own inbox; never count or drain the legacy queue for them.
			return this._durable ? this.pendingMessageCount > 0 : this.agent.hasQueuedMessages();
		} catch (error) {
			const message = error instanceof Error ? error.message : "compaction failed";
			const aborted = abortController?.signal.aborted === true || cancelledByExtension;
			if (started) {
				const errorMessage = aborted
					? undefined
					: reason === "overflow"
						? `Context overflow recovery failed: ${message}`
						: `Auto-compaction failed: ${message}`;
				this._emit({
					type: "compaction_end",
					reason,
					result: undefined,
					aborted,
					willRetry: false,
					errorMessage,
				});
				await this._emitSessionCompactFailed({
					reason,
					errorMessage,
					aborted,
					willRetry: false,
					fromExtension,
				});
			}
			return false;
		} finally {
			if (this._autoCompactionAbortController === abortController) {
				this._autoCompactionAbortController = undefined;
			}
			this._resolveIdleWaitIfIdle();
		}
	}

	/**
	 * Toggle auto-compaction setting.
	 */
	setAutoCompactionEnabled(enabled: boolean): void {
		this.settingsManager.setCompactionEnabled(enabled);
	}

	/** Whether auto-compaction is enabled */
	get autoCompactionEnabled(): boolean {
		return this.settingsManager.getCompactionEnabled();
	}

	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		if (bindings.uiContext !== undefined) {
			this._extensionUIContext = bindings.uiContext;
		}
		if (bindings.mode !== undefined) {
			this._extensionMode = bindings.mode;
		}
		if (bindings.commandContextActions !== undefined) {
			this._extensionCommandContextActions = bindings.commandContextActions;
		}
		if (bindings.abortHandler !== undefined) {
			this._extensionAbortHandler = bindings.abortHandler;
		}
		if (bindings.shutdownHandler !== undefined) {
			this._extensionShutdownHandler = bindings.shutdownHandler;
		}
		if (bindings.onError !== undefined) {
			this._extensionErrorListener = bindings.onError;
		}

		this._extensionsBound = true;
		this._applyExtensionBindings(this._extensionRunner);
		await this._extensionRunner.emit(this._sessionStartEvent);
		this._extensionRunner.reportUnhandledMcpServers();
		await this.extendResourcesFromExtensions(this._sessionStartEvent.reason === "reload" ? "reload" : "startup");
		await this.flushDurableConfig();
	}

	private async extendResourcesFromExtensions(reason: "startup" | "reload"): Promise<void> {
		if (!this._extensionRunner.hasHandlers("resources_discover")) {
			return;
		}

		const { skillPaths, promptPaths, themePaths } = await this._extensionRunner.emitResourcesDiscover(
			this._cwd,
			reason,
		);

		if (skillPaths.length === 0 && promptPaths.length === 0 && themePaths.length === 0) {
			return;
		}

		const extensionPaths: ResourceExtensionPaths = {
			skillPaths: this.buildExtensionResourcePaths(skillPaths),
			promptPaths: this.buildExtensionResourcePaths(promptPaths),
			themePaths: this.buildExtensionResourcePaths(themePaths),
		};

		this._resourceLoader.extendResources(extensionPaths);
		this._rebuildSystemPrompt(this._currentWriterActiveToolNames());
	}

	private buildExtensionResourcePaths(entries: Array<{ path: string; extensionPath: string }>): Array<{
		path: string;
		metadata: { source: string; scope: "temporary"; origin: "top-level"; baseDir?: string };
	}> {
		return entries.map((entry) => {
			const source = this.getExtensionSourceLabel(entry.extensionPath);
			const baseDir = isSyntheticPath(entry.extensionPath) ? undefined : dirname(entry.extensionPath);
			return {
				path: entry.path,
				metadata: {
					source,
					scope: "temporary",
					origin: "top-level",
					baseDir,
				},
			};
		});
	}

	private getExtensionSourceLabel(extensionPath: string): string {
		if (isSyntheticPath(extensionPath)) {
			return `extension:${extensionPath.replace(/[<>]/g, "")}`;
		}
		const base = basename(extensionPath);
		const name = base.replace(/\.(ts|js)$/, "");
		return `extension:${name}`;
	}

	private _applyExtensionBindings(runner: ExtensionRunner): void {
		runner.setUIContext(this._extensionUIContext, this._extensionMode);
		runner.bindCommandContext(this._extensionCommandContextActions);

		this._extensionErrorUnsubscriber?.();
		this._extensionErrorUnsubscriber = this._extensionErrorListener
			? runner.onError(this._extensionErrorListener)
			: undefined;
	}

	private _refreshCurrentModelFromRegistry(): void {
		const currentModel = this.model;
		if (!currentModel) {
			return;
		}

		const refreshedModel = this._modelRuntime.getModel(currentModel.provider, currentModel.id);
		if (!refreshedModel || refreshedModel === currentModel) {
			return;
		}

		if (this._durable) {
			this._durable.setSelectedModel(refreshedModel);
		} else {
			this.agent.state.model = refreshedModel;
		}
	}

	private _bindExtensionCore(runner: ExtensionRunner): void {
		const getCommands = (): SlashCommandInfo[] => {
			const extensionCommands: SlashCommandInfo[] = runner.getRegisteredCommands().map((command) => ({
				name: command.invocationName,
				description: command.description,
				source: "extension",
				sourceInfo: command.sourceInfo,
			}));

			const templates: SlashCommandInfo[] = this.promptTemplates.map((template) => ({
				name: template.name,
				description: template.description,
				source: "prompt",
				sourceInfo: template.sourceInfo,
			}));

			const skills: SlashCommandInfo[] = this._resourceLoader.getSkills().skills.map((skill) => ({
				name: `skill:${skill.name}`,
				description: skill.description,
				source: "skill",
				sourceInfo: skill.sourceInfo,
			}));

			return [...extensionCommands, ...templates, ...skills];
		};

		runner.bindCore(
			{
				sendMessage: (message, options) => {
					this.sendCustomMessage(message, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				sendUserMessage: (content, options) => {
					this.sendUserMessage(content, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_user_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				appendEntry: (customType, data) => {
					const entryId = this.sessionManager.appendCustomEntry(customType, data);
					const entry = this.sessionManager.getEntry(entryId);
					if (entry) {
						this._emit({ type: "entry_appended", entry });
					}
				},
				setSessionName: (name) => {
					this.setSessionName(name);
				},
				getSessionName: () => {
					return this.sessionManager.getSessionName();
				},
				setLabel: (entryId, label) => {
					this.sessionManager.appendLabelChange(entryId, label);
				},
				getActiveTools: () => this.getActiveToolNames(),
				getAllTools: () => this.getAllTools(),
				getSettings: () => this.settingsManager.getSettings(),
				setActiveTools: (toolNames) => this.setActiveToolsByName(toolNames),
				refreshTools: () => this._refreshToolRegistry(),
				getCommands,
				setModel: async (model) => {
					if (!this._modelRuntime.hasConfiguredAuth(model.provider)) return false;
					await this.setModel(model);
					return true;
				},
				getThinkingLevel: () => this.thinkingLevel,
				setThinkingLevel: (level) => this.setThinkingLevel(level),
			},
			{
				getModel: () => this.model,
				getScopedModels: () => this._scopedModels,
				isIdle: () => this.isIdle,
				isProjectTrusted: () => this.settingsManager.isProjectTrusted(),
				getSignal: () => this.runSignal,
				abort: () => {
					if (this._extensionAbortHandler) {
						this._extensionAbortHandler();
						return;
					}
					void this.abort().catch(() => {});
				},
				hasPendingMessages: () => this.pendingMessageCount > 0,
				shutdown: () => {
					this._extensionShutdownHandler?.();
				},
				getContextUsage: () => this.getContextUsageSnapshot(),
				compact: (options) => {
					void (async () => {
						try {
							const result = await this.compact(options?.customInstructions);
							options?.onComplete?.(result);
						} catch (error) {
							const err = error instanceof Error ? error : new Error(String(error));
							options?.onError?.(err);
						}
					})();
				},
				getSystemPrompt: () => this.systemPrompt,
				getSystemPromptOptions: () => this._baseSystemPromptOptions,
				executeTool: (callerId, name, args, options) => this._executeNestedToolCall(callerId, name, args, options),
				getCallableTools: () => this._getCallableTools(),
			},
			{
				registerProvider: (name, config) => {
					this._modelRuntime.registerProvider(name, config);
					this._refreshCurrentModelFromRegistry();
				},
				registerNativeProvider: (provider) => {
					this._modelRuntime.registerNativeProvider(provider);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterProvider: (name) => {
					this._modelRuntime.unregisterProvider(name);
					this._refreshCurrentModelFromRegistry();
				},
				registerVirtualModel: (definition) => {
					this._modelRuntime.registerVirtualModel(definition);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterVirtualModel: (provider, id) => {
					this._modelRuntime.unregisterVirtualModel(provider, id);
					this._refreshCurrentModelFromRegistry();
				},
			},
		);
	}

	private _refreshToolRegistry(options?: { activeToolNames?: string[]; includeAllExtensionTools?: boolean }): void {
		// Tools that were already activated on registration. A tool whose exposure changes to
		// `direct` or `model-only` (for example from `hidden`) is activated like a new tool.
		const previousActivatedOnRegistration = new Set(
			[...this._toolRegistry.keys()].filter((name) => this._isActivatedOnRegistration(name)),
		);
		const previousActiveToolNames = this._currentWriterActiveToolNames();
		const allowedTools = this._allowedTools;

		const registeredTools = this._extensionRunner.getAllRegisteredTools();
		const allCustomTools = [
			...registeredTools,
			...this._customTools.map((definition) => ({
				definition,
				sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
			})),
		].filter((tool) => this._isAllowedTool(tool.definition.name));
		const definitionRegistry = new Map<string, ToolDefinitionEntry>(
			Array.from(this._baseToolDefinitions.entries())
				.filter(([name]) => this._isAllowedTool(name))
				.map(([name, definition]) => [
					name,
					{
						definition,
						sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${name}`, { source: "builtin" }),
					},
				]),
		);
		for (const tool of allCustomTools) {
			definitionRegistry.set(tool.definition.name, {
				definition: tool.definition,
				sourceInfo: tool.sourceInfo,
			});
		}
		this._toolDefinitions = definitionRegistry;
		this._toolPromptSnippets = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const snippet = this._normalizePromptSnippet(definition.promptSnippet);
					return snippet ? ([definition.name, snippet] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string] => entry !== undefined),
		);
		this._toolPromptGuidelines = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const guidelines = this._normalizePromptGuidelines(definition.promptGuidelines);
					return guidelines.length > 0 ? ([definition.name, guidelines] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string[]] => entry !== undefined),
		);
		const runner = this._extensionRunner;
		const wrappedExtensionTools = wrapRegisteredTools(allCustomTools, runner);
		const wrappedBuiltInTools = wrapRegisteredTools(
			Array.from(this._baseToolDefinitions.values())
				.filter((definition) => this._isAllowedTool(definition.name))
				.map((definition) => ({
					definition,
					sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${definition.name}`, {
						source: "builtin",
					}),
				})),
			runner,
		);

		const toolRegistry = new Map(wrappedBuiltInTools.map((tool) => [tool.name, tool]));
		for (const tool of wrappedExtensionTools as AgentTool[]) {
			toolRegistry.set(tool.name, tool);
		}
		this._toolRegistry = toolRegistry;
		this._syncDurableExtensionTools();

		const nextActiveToolNames = (
			options?.activeToolNames ? [...options.activeToolNames] : [...previousActiveToolNames]
		).filter((name) => this._isAllowedTool(name));

		if (allowedTools) {
			for (const toolName of this._toolRegistry.keys()) {
				// Naming or matching a tool activates it even when it is not active by default. MCP tools
				// kept registered without being named stay inactive.
				if (allowedTools(toolName) && this._isDeclarable(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		} else if (options?.includeAllExtensionTools) {
			for (const tool of wrappedExtensionTools) {
				if (this._isActivatedOnRegistration(tool.name)) nextActiveToolNames.push(tool.name);
			}
		} else if (!options?.activeToolNames) {
			for (const toolName of this._toolRegistry.keys()) {
				if (!previousActivatedOnRegistration.has(toolName) && this._isActivatedOnRegistration(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		}
		// Pending tools that are registered now become active.
		nextActiveToolNames.push(...this._pendingToolNames);

		this._setActiveTools([...new Set(nextActiveToolNames)]);
	}

	/** Sync allowed extension-registered tools (including MCP) into durable's registry. */
	private _syncDurableExtensionTools(host: DurableHost | undefined = this._durable): void {
		if (!host) return;
		// SDK custom tools live in the base durable extension and take precedence over extensions.
		const sdkCustomNames = new Set(this._customTools.map((definition) => definition.name));
		const definitions = this._extensionRunner
			.getAllRegisteredTools()
			.map(({ definition }) => definition)
			.filter((definition) => this._isAllowedTool(definition.name) && !sdkCustomNames.has(definition.name));
		syncDurableExtensionTools(
			host.registry,
			definitions,
			() => this._extensionRunner.createContext(),
			() => this.flushDurableConfig(),
		);
	}

	/** Whether activating the tool declares it to the model. */
	private _isDeclarable(name: string): boolean {
		const exposure = this._getToolExposure(name);
		return exposure === "direct" || exposure === "model-only";
	}

	/** Whether registering the tool activates it, which declares it to the model. */
	private _isActivatedOnRegistration(name: string): boolean {
		return this._isDeclarable(name) && this._toolDefinitions.get(name)?.definition.defaultActive !== false;
	}

	/** Read-only session facade for extensions, returning the active durable leaf ID when durable owns history. */
	private _extensionSessionManager(): ReadonlySessionManager {
		const sessionManager = this.sessionManager;
		return {
			getCwd: () => sessionManager.getCwd(),
			getSessionDir: () => sessionManager.getSessionDir(),
			getSessionId: () => this.sessionId,
			getSessionFile: () => sessionManager.getSessionFile(),
			getLeafId: () => this.activeLeafId,
			getLeafEntry: () => {
				const host = this._durable;
				if (host && !host.mirror.ended && host.mirror.entries.length > 0) {
					return historyEntries(this._historyIds(), host.mirror.entries).at(-1);
				}
				return sessionManager.getLeafEntry();
			},
			getEntry: (id) => {
				const host = this._durable;
				if (host && !host.mirror.ended && host.mirror.entries.length > 0) {
					const found = historyEntries(this._historyIds(), host.mirror.entries).find((entry) => entry.id === id);
					if (found) return found;
				}
				return sessionManager.getEntry(id);
			},
			getLabel: (id) => sessionManager.getLabel(id),
			getBranch: (fromId) => {
				const host = this._durable;
				if (host && !host.mirror.ended && host.mirror.entries.length > 0) {
					const entries = historyEntries(this._historyIds(), host.mirror.entries);
					if (fromId === undefined) return entries;
					const index = entries.findIndex((entry) => entry.id === fromId);
					if (index >= 0) return entries.slice(0, index + 1);
				}
				return sessionManager.getBranch(fromId);
			},
			buildContextEntries: () => sessionManager.buildContextEntries(),
			buildSessionProjection: () => sessionManager.buildSessionProjection(),
			getHeader: () => sessionManager.getHeader(),
			getEntries: () => sessionManager.getEntries(),
			getTree: () => sessionManager.getTree(),
			getSessionName: () => sessionManager.getSessionName(),
		};
	}

	private _buildRuntime(options: {
		activeToolNames?: string[];
		flagValues?: Map<string, boolean | string>;
		includeAllExtensionTools?: boolean;
	}): void {
		const autoResizeImages = this.settingsManager.getImageAutoResize();
		const shellCommandPrefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const baseToolDefinitions = this._baseToolsOverride
			? Object.fromEntries(
					Object.entries(this._baseToolsOverride).map(([name, tool]) => [
						name,
						createToolDefinitionFromAgentTool(tool),
					]),
				)
			: createAllToolDefinitions(this._cwd, {
					read: { autoResizeImages },
					bash: { commandPrefix: shellCommandPrefix, shellPath },
				});

		this._baseToolDefinitions = new Map(
			Object.entries(baseToolDefinitions).map(([name, tool]) => [name, tool as ToolDefinition]),
		);

		const extensionsResult = this._resourceLoader.getExtensions();
		if (options.flagValues) {
			for (const [name, value] of options.flagValues) {
				extensionsResult.runtime.flagValues.set(name, value);
			}
		}

		this._extensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			this._cwd,
			this._extensionSessionManager(),
			new ModelRegistry(this._modelRuntime),
		);
		if (this._extensionRunnerRef) {
			this._extensionRunnerRef.current = this._extensionRunner;
		}
		this._bindExtensionCore(this._extensionRunner);
		this._applyExtensionBindings(this._extensionRunner);

		const defaultActiveToolNames = this._baseToolsOverride
			? Object.keys(this._baseToolsOverride)
			: ["read", "bash", "edit", "write"];
		const baseActiveToolNames = options.activeToolNames ?? defaultActiveToolNames;
		this._refreshToolRegistry({
			activeToolNames: baseActiveToolNames,
			includeAllExtensionTools: options.includeAllExtensionTools,
		});
	}

	async reload(options?: {
		beforeSessionStart?: () => void | Promise<void>;
		resolveProjectTrust?: ResourceLoaderReloadOptions["resolveProjectTrust"];
		projectTrustContext?: ProjectTrustContext;
		projectTrustContextFactory?: (cwd: string) => ProjectTrustContext;
	}): Promise<void> {
		if (this.isStreaming) {
			throw new Error("Wait for the current response to finish before reloading.");
		}
		if (this.isCompacting) {
			throw new Error("Wait for compaction to finish before reloading.");
		}

		const oldRunner = this._extensionRunner;
		const previousFlagValues = oldRunner.getFlagValues();
		await emitSessionShutdownEvent(oldRunner, { type: "session_shutdown", reason: "reload" });
		oldRunner.invalidate();
		const resolveProjectTrust =
			options?.resolveProjectTrust ??
			this._resolveProjectTrustOnReload?.({
				projectTrustContext: options?.projectTrustContext,
				projectTrustContextFactory: options?.projectTrustContextFactory,
			});
		const getDefaultTools = () =>
			this._usesDefaultTools
				? applyToolModifiers(
						this.settingsManager.getDefaultTools() ?? DEFAULT_TOOL_NAMES,
						this._defaultToolModifiers,
					)
				: [];
		const previousDefaultTools = new Set(getDefaultTools());
		if (!resolveProjectTrust) {
			await this.settingsManager.reload();
		}
		resetApiProviders();
		await this._resourceLoader.reload(resolveProjectTrust ? { resolveProjectTrust } : undefined);
		this.syncQueueModesFromSettings();
		await this.flushDurableConfig();
		const activeBeforeReload = this.getActiveToolNames();
		// Activate tools newly added to defaultTools. Removed ones stay active, and tools disabled
		// during the session stay disabled unless the setting newly adds them.
		const addedDefaultTools = getDefaultTools().filter((name) => !previousDefaultTools.has(name));
		// Tools the new extensions register later, such as MCP tools, are pending until then.
		for (const name of activeBeforeReload) this._pendingToolNames.add(name);
		this._restoredToolNames = new Set(activeBeforeReload);
		this._buildRuntime({
			activeToolNames: [...activeBeforeReload, ...addedDefaultTools],
			flagValues: previousFlagValues,
			includeAllExtensionTools: true,
		});
		await this.flushDurableConfig();

		if (this._extensionsBound) {
			await options?.beforeSessionStart?.();
			await this._extensionRunner.emit({ type: "session_start", reason: "reload" });
			this._extensionRunner.reportUnhandledMcpServers();
			await this.extendResourcesFromExtensions("reload");
			await this.flushDurableConfig();
		}
	}

	// =========================================================================
	// Auto-Retry
	// =========================================================================

	/**
	 * Check if an error is retryable (overloaded, rate limit, server errors).
	 * Context overflow errors are NOT retryable (handled by compaction instead).
	 */
	private _isRetryableError(message: AssistantMessage): boolean {
		// Context overflow is handled by compaction, not retry.
		if (isContextOverflow(message, (this._modelForMessage(message) ?? this.model)?.contextWindow ?? 0)) return false;
		return isRetryableAssistantError(message);
	}

	/**
	 * Retry policy + callbacks shared by compaction and branch-summary summarization calls.
	 * Uses the same `settings.retry` budget/backoff as agent-turn retries so a single transient
	 * stream drop no longer fails the whole operation. `source` carries the context
	 * the TUI needs to render the retry and recreate the underlying indicator.
	 */
	private _summarizationRetryCallbacks(
		source: { source: "branchSummary" } | { source: "compaction"; reason: "manual" | "threshold" | "overflow" },
	): RetryCallbacks {
		return {
			onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) => {
				this._emit({
					type: "summarization_retry_scheduled",
					attempt,
					maxAttempts,
					delayMs,
					errorMessage,
				});
			},
			onRetryAttemptStart: () => {
				this._emit({
					type: "summarization_retry_attempt_start",
					...source,
				});
			},
			onRetryFinished: () => {
				this._emit({ type: "summarization_retry_finished" });
			},
		};
	}

	private _finishCancelledRetry(): void {
		if (this._retryAttempt === 0) return;
		const attempt = this._retryAttempt;
		this._retryAttempt = 0;
		this._emit({
			type: "auto_retry_end",
			success: false,
			attempt,
			finalError: "Retry cancelled",
		});
	}

	/**
	 * Prepare a retryable error for continuation with exponential backoff.
	 * @returns true if the caller should continue the agent, false otherwise
	 */
	// biome-ignore lint/correctness/noUnusedPrivateClassMembers: Retained for the scheduled P7b/P8 migration; not called by durable runs.
	private async _prepareRetry(message: AssistantMessage): Promise<boolean> {
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled) {
			return false;
		}

		this._retryAttempt++;

		if (this._retryAttempt > settings.maxRetries) {
			// Preserve the completed attempt count so post-run handling can emit the final failure.
			this._retryAttempt--;
			return false;
		}

		const delayMs = retryDelayMs(settings, this._retryAttempt);

		this._emit({
			type: "auto_retry_start",
			attempt: this._retryAttempt,
			maxAttempts: settings.maxRetries,
			delayMs,
			errorMessage: message.errorMessage || "Unknown error",
		});

		// Keep the failed attempt in raw history while durably omitting it from model projection.
		this._omitRecoveryAttempt(message);

		// Wait with exponential backoff (abortable)
		this._retryAbortController = new AbortController();
		try {
			await sleep(delayMs, this._retryAbortController.signal);
		} catch {
			// Aborted during sleep - emit end event so UI can clean up
			this._finishCancelledRetry();
			return false;
		} finally {
			this._retryAbortController = undefined;
		}

		return true;
	}

	/**
	 * Cancel in-progress retry.
	 */
	abortRetry(): void {
		const host = this._durable;
		if (host) {
			const live = host.mirror.ended ? undefined : host.mirror.live;
			const taskId = live?.run?.taskId;
			const isRetryActive = this._durableRetryAttempt > 0 || live?.generation?.retry !== undefined;
			if (taskId !== undefined && isRetryActive && this._cancelledRetryTaskId !== taskId) {
				this._cancelledRetryTaskId = taskId;
				const attempt = this._durableRetryAttempt || live?.generation?.attempt || 0;
				this._durableRetryAttempt = 0;
				if (attempt > 0) {
					this._dispatchDurableEvent({
						type: "auto_retry_end",
						success: false,
						attempt,
						finalError: "Retry cancelled",
					});
				}
				void host.harness.abortTask(taskId, BACKGROUND_CONTEXT).catch(() => {});
			}
			return;
		}
		this._retryAbortController?.abort();
	}

	/** Whether auto-retry is currently in progress */
	get isRetrying(): boolean {
		if (!this._durable) return this._retryAbortController !== undefined;
		const live = this._durable.mirror.ended ? undefined : this._durable.mirror.live;
		if (!live?.generation?.retry) return false;
		return live.run?.taskId !== this._cancelledRetryTaskId;
	}

	/** Whether auto-retry is enabled */
	get autoRetryEnabled(): boolean {
		return this.settingsManager.getRetryEnabled();
	}

	/**
	 * Toggle auto-retry setting.
	 */
	setAutoRetryEnabled(enabled: boolean): void {
		this.settingsManager.setRetryEnabled(enabled);
	}

	// =========================================================================
	// Bash Execution
	// =========================================================================

	/**
	 * Execute a bash command.
	 * Adds result to agent context and session.
	 * @param command The bash command to execute
	 * @param onChunk Optional streaming callback for output
	 * @param options.excludeFromContext If true, command output won't be sent to LLM (!! prefix)
	 * @param options.id Optional identifier included in bash execution update events
	 * @param options.operations Custom BashOperations for remote execution
	 */
	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; id?: string; operations?: BashOperations },
	): Promise<BashResult> {
		const abortController = new AbortController();
		this._bashAbortControllers.add(abortController);

		// Apply command prefix if configured (e.g., "shopt -s expand_aliases" for alias support)
		const prefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const resolvedCommand = prefix ? `${prefix}\n${command}` : command;

		try {
			const result = await executeBashWithOperations(
				resolvedCommand,
				this.sessionManager.getCwd(),
				options?.operations ?? createLocalBashOperations({ shellPath }),
				{
					onChunk: (delta) => {
						onChunk?.(delta);
						this._emit({ type: "bash_execution_update", id: options?.id, delta });
					},
					signal: abortController.signal,
				},
			);

			await this.recordBashResult(command, result, options);
			return result;
		} finally {
			this._bashAbortControllers.delete(abortController);
		}
	}

	/**
	 * Record a bash execution result in session history.
	 * Used by executeBash and by extensions that handle bash execution themselves.
	 * Resolves once the result is committed to the durable transcript, or at once when it is deferred.
	 */
	async recordBashResult(
		command: string,
		result: BashResult,
		options?: { excludeFromContext?: boolean },
	): Promise<void> {
		const bashMessage: BashExecutionMessage = {
			role: "bashExecution",
			command,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			fullOutputPath: result.fullOutputPath,
			...(result.fullOutputError === undefined ? {} : { fullOutputError: result.fullOutputError }),
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};

		// If agent is streaming, defer adding to avoid breaking tool_use/tool_result ordering
		if (this.isStreaming) {
			// Queue for later - will be flushed on agent_end
			this._pendingBashMessages.push(bashMessage);
		} else if (this._durable) {
			await this._writeDurableBashMessages([bashMessage]);
		} else {
			this.sessionManager.appendMessage(bashMessage);
			this._refreshFinalizedContext();
		}
	}

	/** Commit user bash results to the durable transcript, which is what the model and `messages` read. */
	private async _writeDurableBashMessages(messages: readonly BashExecutionMessage[]): Promise<void> {
		await this._withCurrentDurable(async ({ conversation }) => {
			for (const message of messages) {
				await conversation.submit(
					{
						type: "write",
						entry: {
							kind: CUSTOM_ENTRY_KIND,
							data: copyJson(message, { omitUndefinedProperties: true }),
							model: convertToLlm([message]),
						},
					},
					BACKGROUND_CONTEXT,
				);
			}
		});
	}

	/**
	 * Cancel running bash command.
	 */
	abortBash(): void {
		for (const abortController of [...this._bashAbortControllers]) {
			abortController.abort();
		}
	}

	/** Whether a bash command is currently running */
	get isBashRunning(): boolean {
		return this._bashAbortControllers.size > 0;
	}

	/** Whether there are pending bash messages waiting to be flushed */
	get hasPendingBashMessages(): boolean {
		return this._pendingBashMessages.length > 0;
	}

	/**
	 * Flush pending bash messages to agent state and session.
	 * Called after agent turn completes to maintain proper message ordering.
	 */
	private _flushPendingBashMessages(): void {
		if (this._pendingBashMessages.length === 0) return;

		const messages = this._pendingBashMessages;
		this._pendingBashMessages = [];
		if (!this._durable) {
			for (const bashMessage of messages) this.sessionManager.appendMessage(bashMessage);
			this._refreshFinalizedContext();
			return;
		}
		// Runs from the mirror observer, which must not throw; waitForIdle also joins this write.
		this._durableBashFlush = this._writeDurableBashMessages(messages).catch((error: unknown) => {
			console.error("Could not record deferred bash results in the durable transcript", error);
		});
	}

	// =========================================================================
	// Session Management
	// =========================================================================

	/**
	 * Set a display name for the current session.
	 */
	setSessionName(name: string): void {
		this.sessionManager.appendSessionInfo(name);
		const event = { type: "session_info_changed", name: this.sessionManager.getSessionName() } as const;
		this._emit(event);
		void this._extensionRunner.emit(event);
	}

	// =========================================================================
	// Tree Navigation
	// =========================================================================

	get hasDurableHistory(): boolean {
		return this._durable !== undefined;
	}

	private _historyIds() {
		return entryIds(this.sessionManager.getDurableLocation()?.storageId ?? this.sessionManager.getSessionId());
	}

	private async _historyBranches(host: DurableHost): Promise<Conversation[]> {
		const location = this.sessionManager.getDurableLocation();
		const branches = [host.conversation];
		for (const id of location?.branches ?? []) {
			if (id === host.conversation.id) continue;
			const branch = await host.harness.conversation(id, BACKGROUND_CONTEXT);
			if (!branch) throw new Error(`Missing linked durable conversation: ${id}`);
			branches.push(branch);
		}
		return branches;
	}

	async getSessionLeafId(): Promise<string | null> {
		if (!this._durable) return this.sessionManager.getLeafId();
		return this._withCurrentDurable(async ({ conversation }) => {
			const leaf = (await conversation.entries({}, 1, undefined, BACKGROUND_CONTEXT)).items[0];
			return leaf ? this._historyIds().format(leaf.id) : null;
		});
	}

	async getSessionEntries(): Promise<{ entries: SessionEntry[]; leafId: string | null }> {
		if (!this._durable) return { entries: this.sessionManager.getEntries(), leafId: this.sessionManager.getLeafId() };
		return this._withCurrentDurable(async (host) => {
			const ids = this._historyIds();
			const paths = await Promise.all((await this._historyBranches(host)).map((branch) => scanHistory(branch)));
			const metadata = await host.harness.snapshot(ManualCompactionMetadata, BACKGROUND_CONTEXT);
			const entries = new Map<EntryId, SessionEntry>();
			for (const path of paths) {
				historyEntries(ids, path, metadata?.entries).forEach((entry, i) => {
					entries.set(path[i]!.id, entry);
				});
			}
			const leaf = paths[0]?.at(-1);
			return {
				entries: [...entries.keys()].sort((a, b) => a - b).map((id) => entries.get(id)!),
				leafId: leaf ? ids.format(leaf.id) : null,
			};
		});
	}

	async getSessionTree(): Promise<{ tree: ReturnType<SessionManager["getTree"]>; leafId: string | null }> {
		if (!this._durable) return { tree: this.sessionManager.getTree(), leafId: this.sessionManager.getLeafId() };
		const { entries, leafId } = await this.getSessionEntries();
		return { tree: historyTree(entries), leafId };
	}

	/** Fork the active durable history without copying its entries into the session index. */
	async forkDurableHistory(
		entryId: string,
		position: "before" | "at",
		index: SessionManager,
	): Promise<string | undefined> {
		return this._withCurrentDurable(async (host) => {
			const ctx = BACKGROUND_CONTEXT;
			const { conversation } = host;
			const ids = this._historyIds();
			const id = ids.parse(entryId);
			// For `before`, read the requested record and its visible predecessor in one scan.
			// The upper bound alone can return an older record when the requested ID is not visible.
			const [target, predecessor] =
				id === undefined
					? []
					: position === "before"
						? (await conversation.entries({ maxEntryId: id }, 2, undefined, ctx)).items
						: [await exactEntry(conversation, id)];
			if (!target || target.id !== id) {
				const unsaved =
					position === "at" && this.sessionManager.isPersisted() && !this.sessionManager.hasDurableTranscript();
				const hint = unsaved
					? ". This session has not been saved yet. Send a message before cloning or forking it."
					: "";
				throw new Error(`Invalid entry ID for forking: ${entryId}${hint}`);
			}
			let at: EntryId | undefined = target.id;
			let text: string | undefined;
			if (position === "before") {
				// Use the same entry semantics as the selector; a synthetic LLM user message (e.g.
				// a compaction summary) is not a selectable user entry.
				const entry = historyEntries(ids, [target])[0]!;
				if (entry.type !== "message" || entry.message.role !== "user") {
					throw new Error(`Invalid entry ID for forking: ${entryId}`);
				}
				text = contentText(entry.message.content, "");
				at = predecessor?.id;
			}
			await this.abort();
			const child =
				at === undefined
					? await host.harness.createConversation(
							{ ownership: { kind: "ownerless" }, agent: this._navigationAgent(host) },
							ctx,
						)
					: await conversation.fork(at, { ownership: { kind: "ownerless" } }, ctx);
			inheritSessionMemory(this.sessionManager, index);
			index.setDurableLocation({
				storageId: this.sessionManager.getDurableLocation()?.storageId ?? this.sessionManager.getSessionId(),
				active: child.id,
				branches: [child.id],
			});
			return text;
		});
	}

	/** Tree navigation changes history, not the operator's selected model or thinking level. */
	private _navigationAgent(host: DurableHost): AgentChange {
		const agent = host.mirror.agent;
		return { model: agent?.model ?? null, thinkingLevel: agent?.thinkingLevel ?? null, cwd: agent?.cwd };
	}

	private async _resolveDurableTreeTarget(host: DurableHost, targetId: string) {
		const ids = this._historyIds();
		const id = ids.parse(targetId);
		if (id === undefined) throw new Error(`Entry ${targetId} not found`);
		for (const source of await this._historyBranches(host)) {
			if (!(await exactEntry(source, id))) continue;
			const prefix = await scanHistory(source, id);
			if (prefix.at(-1)?.id === id) {
				return { source, prefix, target: historyEntries(ids, prefix).at(-1)! };
			}
		}
		throw new Error(`Entry ${targetId} not found`);
	}

	/**
	 * Navigate to a different node in the session tree.
	 * Unlike fork() which creates a new session file, this stays in the same file.
	 *
	 * @param targetId The entry ID to navigate to
	 * @param options.summarize Whether user wants to summarize abandoned branch
	 * @param options.customInstructions Custom instructions for summarizer
	 * @param options.replaceInstructions If true, customInstructions replaces the default prompt
	 * @param options.label Label to attach to the branch summary entry
	 * @returns Result with editorText (if user message) and cancelled status
	 */
	async navigateTree(
		targetId: string,
		options: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string } = {},
	): Promise<{ editorText?: string; cancelled: boolean; aborted?: boolean; summaryEntry?: BranchSummaryEntry }> {
		if (this.isStreaming || this._promptPreflightCount > 0 || this._beforeAgentStartActive) {
			throw new Error("Wait for the current response to finish before navigating the session tree.");
		}
		if (this.isCompacting) {
			throw new Error(
				"Wait for the current compaction or tree navigation to finish before navigating the session tree.",
			);
		}

		const abortController = new AbortController();
		this._branchSummaryAbortController = abortController;
		try {
			await this.flushDurableConfig();
			const host = this._durable && (await this._ensureCurrentDurable());
			const durableTarget = host && (await this._resolveDurableTreeTarget(host, targetId));
			const oldPath = host && historyEntries(this._historyIds(), await scanHistory(host.conversation));
			const oldLeafId = oldPath ? (oldPath.at(-1)?.id ?? null) : this.sessionManager.getLeafId();

			// No-op if already at target
			if (targetId === oldLeafId) {
				return { cancelled: false };
			}

			// Model required for summarization
			if (options.summarize && !this.model) {
				throw new Error("No model available for summarization");
			}

			const targetEntry = durableTarget?.target ?? this.sessionManager.getEntry(targetId);
			if (!targetEntry) {
				throw new Error(`Entry ${targetId} not found`);
			}

			let entriesToSummarize: SessionEntry[];
			let commonAncestorId: string | null;
			if (durableTarget && oldPath) {
				const targetPath = new Set(durableTarget.prefix.map(({ id }) => this._historyIds().format(id)));
				const common = oldPath.findLastIndex(({ id }) => targetPath.has(id));
				commonAncestorId = oldPath[common]?.id ?? null;
				entriesToSummarize = oldPath.slice(common + 1);
			} else {
				({ entries: entriesToSummarize, commonAncestorId } = collectEntriesForBranchSummary(
					this.sessionManager,
					oldLeafId,
					targetId,
				));
			}

			// Prepare event data - mutable so extensions can override
			let customInstructions = options.customInstructions;
			let replaceInstructions = options.replaceInstructions;
			let label = options.label;

			const preparation: TreePreparation = {
				targetId,
				oldLeafId,
				commonAncestorId,
				entriesToSummarize,
				userWantsSummary: options.summarize ?? false,
				customInstructions,
				replaceInstructions,
				label,
			};

			let extensionSummary: { summary: string; details?: unknown; usage?: Usage } | undefined;
			let fromExtension = false;

			// Emit session_before_tree event
			if (this._extensionRunner.hasHandlers("session_before_tree")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_tree",
					preparation,
					signal: abortController.signal,
				})) as SessionBeforeTreeResult | undefined;

				if (result?.cancel) {
					return { cancelled: true };
				}

				if (result?.summary && options.summarize) {
					extensionSummary = result.summary;
					fromExtension = true;
				}

				// Allow extensions to override instructions and label
				if (result?.customInstructions !== undefined) {
					customInstructions = result.customInstructions;
				}
				if (result?.replaceInstructions !== undefined) {
					replaceInstructions = result.replaceInstructions;
				}
				if (result?.label !== undefined) {
					label = result.label;
				}
			}

			// Run default summarizer if needed
			let summaryText: string | undefined;
			let summaryDetails: unknown;
			let summaryUsage: Usage | undefined;
			if (options.summarize && entriesToSummarize.length > 0 && !extensionSummary) {
				const signal = abortController.signal;
				const branchSummarySettings = this.settingsManager.getBranchSummarySettings();
				const result = await generateBranchSummary(entriesToSummarize, {
					...(await this._getSummarizationRequestAuth(this.model!, signal)),
					signal,
					customInstructions,
					replaceInstructions,
					reserveTokens: branchSummarySettings.reserveTokens,
					streamFn: this.agent.streamFunction,
					retry: this.settingsManager.getRetrySettings(),
					callbacks: this._summarizationRetryCallbacks({ source: "branchSummary" }),
				});
				if (result.aborted) {
					return { cancelled: true, aborted: true };
				}
				if (result.error) {
					throw new Error(result.error);
				}
				summaryText = result.summary;
				summaryUsage = result.usage;
				summaryDetails = {
					readFiles: result.readFiles || [],
					modifiedFiles: result.modifiedFiles || [],
				};
			} else if (extensionSummary) {
				summaryText = extensionSummary.summary;
				summaryDetails = extensionSummary.details;
				summaryUsage = extensionSummary.usage;
			}

			// Determine the new leaf position based on target type
			let newLeafId: string | null;
			let editorText: string | undefined;

			if (targetEntry.type === "message" && targetEntry.message.role === "user") {
				// User message: leaf = parent (null if root), text goes to editor.
				// When the target is a conversation's first live `pi.user` preceded only by its initial
				// `pi.system` baseline, rewinding before that prompt returns to the root (`null`).
				const precededOnlyByInitialSystem =
					durableTarget !== undefined &&
					durableTarget.prefix.length === 2 &&
					SystemEntry.is(durableTarget.prefix[0]!) &&
					UserEntry.is(durableTarget.prefix[1]!);
				newLeafId = precededOnlyByInitialSystem ? null : targetEntry.parentId;
				editorText = contentText(targetEntry.message.content, "");
			} else if (targetEntry.type === "custom_message") {
				// Custom message: leaf = parent (null if root), text goes to editor
				newLeafId = targetEntry.parentId;
				editorText = contentText(targetEntry.content, "");
			} else {
				// Non-user message: leaf = selected node
				newLeafId = targetId;
			}

			// Switch leaf (with or without summary)
			// Summary is attached at the navigation target position (newLeafId), not the old branch
			let summaryEntry: BranchSummaryEntry | undefined;
			if (host && durableTarget) {
				const ctx = BACKGROUND_CONTEXT;
				const ids = this._historyIds();
				const at = newLeafId === null ? undefined : ids.parse(newLeafId)!;
				const { source } = durableTarget;
				const contextAt = at === undefined ? undefined : await source.context(ctx, { at });
				const agent = this._navigationAgent(host);
				const child =
					at === undefined
						? await host.harness.createConversation({ ownership: { kind: "ownerless" }, agent }, ctx)
						: await source.fork(at, { ownership: { kind: "ownerless" }, agent }, ctx);
				if (summaryText) {
					const timestamp = new Date().toISOString();
					const fromId = oldLeafId ?? targetId;
					const message = createBranchSummaryMessage(summaryText, fromId, timestamp);
					await child.submit(
						{
							type: "write",
							entry: {
								kind: CUSTOM_ENTRY_KIND,
								data: copyJson(message, { omitUndefinedProperties: true }),
								model: convertToLlm([message]),
							},
						},
						ctx,
					);
					if (summaryUsage) {
						const recorded = copyJson(summaryUsage, {
							omitUndefinedProperties: true,
						}) as JsonRepresentation<Usage>;
						await child.commit(async (tx) => {
							const doc = await tx.doc(UsageDoc, child.id);
							if (fromExtension || !this.model) {
								const key = "coding-agent.session_before_tree";
								const previous = doc.tools[key];
								doc.tools[key] = previous ? combineUsage(previous, summaryUsage) : recorded;
							} else {
								const key = `${this.model.provider}/${this.model.id}`;
								const previous = doc.models[key];
								doc.models[key] = previous ? combineUsage(previous, summaryUsage) : recorded;
							}
						}, ctx);
					}
					const record = (await child.entries({}, 1, undefined, ctx)).items[0]!;
					summaryEntry = {
						type: "branch_summary",
						id: ids.format(record.id),
						parentId: newLeafId,
						fromId,
						timestamp,
						summary: summaryText,
						details: summaryDetails,
						usage: summaryUsage,
						fromHook: fromExtension,
					};
				}
				if (label) {
					await child.submit(
						{
							type: "write",
							entry: { kind: TREE_LABEL_KIND, data: { targetId: summaryEntry?.id ?? targetId, label } },
						},
						ctx,
					);
				}
				const previous = this.sessionManager.getDurableLocation();
				this.sessionManager.setDurableLocation({
					storageId: previous?.storageId ?? this.sessionManager.getSessionId(),
					active: child.id,
					branches: [...(previous?.branches ?? [host.conversation.id]), child.id],
					// A fork keeps its parent's record directory; dropping the field here would make the fork's index
					// the one header that has to guess where its own record lives.
					...(previous?.directory === undefined ? {} : { directory: previous.directory }),
				});
				await host.selectConversation(child);
				this._disconnectFromAgent();
				this._bindDurableMirror(host);
				this._restoreToolsFromTranscript([], contextAt?.entries ?? []);
				this._setDurableSessionProjection(host, true);
			} else if (summaryText) {
				// Create summary at target position (can be null for root)
				const summaryId = this.sessionManager.branchWithSummary(
					newLeafId,
					summaryText,
					summaryDetails,
					fromExtension,
					summaryUsage,
				);
				summaryEntry = this.sessionManager.getEntry(summaryId) as BranchSummaryEntry;

				// Attach label to the summary entry
				if (label) {
					this.sessionManager.appendLabelChange(summaryId, label);
				}
			} else if (newLeafId === null) {
				// No summary, navigating to root - reset leaf
				this.sessionManager.resetLeaf();
			} else {
				// No summary, navigating to non-root
				this.sessionManager.branch(newLeafId);
			}

			// Attach label to target entry when not summarizing (no summary entry to label)
			if (!host && label && !summaryText) {
				this.sessionManager.appendLabelChange(targetId, label);
			}

			// Update finalized context from the canonical session projection.
			if (!host) {
				this._refreshFinalizedContext();
				this._restoreToolsFromTranscript();
			}
			await this.flushDurableConfig();

			// The selected context is installed; session_tree handlers may now prompt or navigate again.
			this._branchSummaryAbortController = undefined;
			await this._extensionRunner.emit({
				type: "session_tree",
				newLeafId: await this.getSessionLeafId(),
				oldLeafId,
				summaryEntry,
				fromExtension: summaryText ? fromExtension : undefined,
			});

			// Emit to custom tools

			return { editorText, cancelled: false, summaryEntry };
		} finally {
			// A navigation started from session_tree owns the controller now; do not clear it.
			if (this._branchSummaryAbortController === abortController) {
				this._branchSummaryAbortController = undefined;
			}
			this._resolveIdleWaitIfIdle();
		}
	}

	/**
	 * Get all user messages from session for fork selector.
	 */
	async getUserMessagesForForking(): Promise<Array<{ entryId: string; text: string }>> {
		const entries = this._durable
			? await this._withCurrentDurable(async ({ conversation }) =>
					historyEntries(this._historyIds(), await scanHistory(conversation)),
				)
			: this.sessionManager.getEntries();
		const result: Array<{ entryId: string; text: string }> = [];

		for (const entry of entries) {
			if (entry.type !== "message") continue;
			if (entry.message.role !== "user") continue;

			const text = contentText(entry.message.content, "");
			if (text) {
				result.push({ entryId: entry.id, text });
			}
		}

		return result;
	}

	/**
	 * Get session statistics. Aggregates over ALL session entries (including
	 * history that was compacted away), so token/cost totals reflect what was
	 * actually billed across the session.
	 */
	async getSessionStats(): Promise<SessionStats> {
		const host = this._durable;
		if (!host) return this._getLegacySessionStats();
		let userMessages = 0,
			assistantMessages = 0,
			toolCalls = 0,
			toolResults = 0,
			totalMessages = 0;
		let cursor: Cursor | undefined;
		do {
			const page = await host.conversation.entries({}, 100, cursor, BACKGROUND_CONTEXT);
			for (const entry of page.items)
				for (const message of entry.model ?? []) {
					totalMessages++;
					if (message.role === "user") userMessages++;
					if (message.role === "toolResult") toolResults++;
					if (message.role === "assistant") {
						assistantMessages++;
						toolCalls += message.content.filter((block) => block.type === "toolCall").length;
					}
				}
			cursor = page.next;
		} while (cursor !== undefined);
		await this._flushDurableUsageWrites();
		const usage = await host.harness.usage(BACKGROUND_CONTEXT);
		const totals = createUsageTotals();
		for (const bucket of [usage.models, usage.tools]) {
			for (const used of Object.values(bucket)) addUsageToTotals(totals, used);
		}
		const { input, output, cacheRead, cacheWrite, cost } = totals;
		return {
			sessionFile: this.sessionFile,
			sessionId: this.sessionId,
			userMessages,
			assistantMessages,
			toolResults,
			toolCalls,
			totalMessages,
			tokens: { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite },
			cost,
			contextUsage: await this.getContextUsage(),
		};
	}

	/** Cache hit rate for the latest measured reply in the committed window. */
	getLatestCacheHitRate(): number | undefined {
		const entries = this._durable?.mirror.entries;
		const latest = findLatestResponse(entries ? entries.flatMap((entry) => entry.model ?? []) : this.messages);
		if (!latest) return undefined;
		const { input, cacheRead, cacheWrite } = latest.usage;
		const promptTokens = input + cacheRead + cacheWrite;
		return promptTokens > 0 ? (cacheRead / promptTokens) * 100 : undefined;
	}

	/** Cumulative committed usage, suitable for synchronous rendering. */
	getUsageTotals() {
		const host = this._durable;
		if (!host) {
			const { tokens, cost } = this._getLegacySessionStats();
			return { ...tokens, cost };
		}
		const totals = createUsageTotals();
		const usage = host.mirror.usage;
		for (const bucket of [usage?.models, usage?.tools]) {
			for (const used of Object.values(bucket ?? {})) addUsageToTotals(totals, used);
		}
		return totals;
	}

	private _getLegacySessionStats(): SessionStats {
		let userMessages = 0;
		let assistantMessages = 0;
		let toolResults = 0;
		let totalMessages = 0;
		let toolCalls = 0;
		const usageTotals = createUsageTotals();

		for (const entry of this.sessionManager.getEntries()) {
			if (entry.type === "usage") {
				addUsageToTotals(usageTotals, entry.usage);
			} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
				addUsageToTotals(usageTotals, entry.usage);
			}
			if (entry.type !== "message") continue;
			totalMessages++;
			const message = entry.message;
			if (message.role === "user") {
				userMessages++;
			} else if (message.role === "toolResult") {
				toolResults++;
				if (message.usage) {
					addUsageToTotals(usageTotals, message.usage);
				}
			} else if (message.role === "assistant") {
				assistantMessages++;
				const assistantMsg = message as AssistantMessage;
				if (Array.isArray(assistantMsg.content)) {
					toolCalls += assistantMsg.content.filter((c) => c.type === "toolCall").length;
				}
				addUsageToTotals(usageTotals, assistantMsg.usage);
			}
		}

		return {
			sessionFile: this.sessionFile,
			sessionId: this.sessionId,
			userMessages,
			assistantMessages,
			toolCalls,
			toolResults,
			totalMessages,
			tokens: {
				input: usageTotals.input,
				output: usageTotals.output,
				cacheRead: usageTotals.cacheRead,
				cacheWrite: usageTotals.cacheWrite,
				total: usageTotals.input + usageTotals.output + usageTotals.cacheRead + usageTotals.cacheWrite,
			},
			cost: usageTotals.cost,
			contextUsage: this.getContextUsageSnapshot(),
		};
	}

	async getContextUsage(): Promise<ContextUsage | undefined> {
		const host = this._durable;
		if (!host) return this.getContextUsageSnapshot();
		const contextWindow = this._limitsModel()?.contextWindow ?? 0;
		if (contextWindow <= 0) return undefined;
		const view = await host.conversation.context(BACKGROUND_CONTEXT);
		// Do not trust assistant usage captured before a compaction head marker or a later context edit.
		const latestEditId =
			view.entries.findLast((entry) => !SystemEntry.is(entry) && (entry.edits?.length ?? 0) > 0)?.id ?? -1;
		const usageAfterId = Math.max(view.head?.id ?? -1, latestEditId);
		const measured = view.contributions
			.flatMap((messages, index) => (view.entries[index]!.id > usageAfterId ? messages : []))
			.findLast(
				(message): message is AssistantMessage =>
					message.role === "assistant" && calculateContextTokens(message.usage) > 0,
			);
		// After compaction, retained pre-compaction assistant usage is stale; context tokens stay unknown until a new response.
		if (measured === undefined && view.head !== undefined && DurableCompactionEntry.is(view.head)) {
			return { tokens: null, contextWindow, percent: null };
		}
		const from = measured === undefined ? 0 : view.messages.lastIndexOf(measured) + 1;
		const tokens = view.messages
			.slice(from)
			.reduce(
				(sum, message) => sum + estimateMessageTokens(message),
				measured ? calculateContextTokens(measured.usage) : 0,
			);
		return { tokens, contextWindow, percent: (tokens / contextWindow) * 100 };
	}

	/** Last measured request size for synchronous render and the legacy extension ABI. */
	getContextUsageSnapshot(): ContextUsage | undefined {
		if (this._durable) {
			const contextWindow = this._limitsModel()?.contextWindow ?? 0;
			if (contextWindow <= 0) return undefined;
			const entries = this._durable.mirror.entries;
			const head = entries.findLast((entry) => entry.head !== undefined);
			const latestEdit = entries.findLast((entry) => !SystemEntry.is(entry) && (entry.edits?.length ?? 0) > 0);
			const usageAfterId = Math.max(head?.id ?? -1, latestEdit?.id ?? -1);
			const response = findLatestResponse(
				entries.filter((entry) => entry.id > usageAfterId).flatMap((entry) => entry.model ?? []),
			);
			const tokens = response ? calculateContextTokens(response.usage) || null : null;
			return { tokens, contextWindow, percent: tokens === null ? null : (tokens / contextWindow) * 100 };
		}
		const model = this._limitsModel();
		if (!model) return undefined;

		const contextWindow = model.contextWindow ?? 0;
		if (contextWindow <= 0) return undefined;

		// After compaction, the last assistant usage reflects pre-compaction context size.
		// We can only trust usage from an assistant that responded after the latest compaction.
		// If no such assistant exists, context token count is unknown until the next LLM response.
		const projection = this.sessionManager.buildSessionProjection();
		const branch = this.sessionManager.getBranch();
		const latestCompaction = getLatestCompactionEntry(branch);

		if (latestCompaction) {
			const projectedAssistants = new Set(
				projection.entries.flatMap((entry) =>
					entry.messages.some(
						(message) =>
							message.role === "assistant" &&
							message.stopReason !== "aborted" &&
							message.stopReason !== "error" &&
							calculateContextTokens(message.usage) > 0,
					)
						? [entry.sourceEntry.id]
						: [],
				),
			);
			const compactionIndex = branch.findIndex((entry) => entry.id === latestCompaction.id);
			const hasPostCompactionUsage = branch
				.slice(compactionIndex + 1)
				.some((entry) => projectedAssistants.has(entry.id));
			if (!hasPostCompactionUsage) return { tokens: null, contextWindow, percent: null };
		}

		const estimate = estimateProjectedContextTokens(projection, branch);
		const percent = (estimate.tokens / contextWindow) * 100;

		return {
			tokens: estimate.tokens,
			contextWindow,
			percent,
		};
	}

	/**
	 * Export session to HTML.
	 * @param outputPath Optional output path (defaults to session directory)
	 * @param options Optional export presentation settings
	 * @returns Path to exported file
	 */
	async exportToHtml(outputPath?: string, options: { themeName?: string } = {}): Promise<string> {
		const themeName = [options.themeName, this.settingsManager.getTheme()].find(
			(candidate) => candidate !== undefined && getThemeByName(candidate) !== undefined,
		);

		// Create tool renderer if we have an extension runner (for custom tool HTML rendering)
		const toolRenderer: ToolHtmlRenderer = createToolHtmlRenderer({
			getToolRenderers: (name) =>
				this._extensionRunner.resolveToolRenderers(name, () => this.getToolDefinition(name)),
			theme,
			cwd: this.sessionManager.getCwd(),
		});

		return await exportSessionToHtml(
			this.sessionManager,
			{ ...this._legacyState(), systemPrompt: await this.getSystemPrompt() },
			{
				outputPath,
				themeName,
				toolRenderer,
			},
		);
	}

	/**
	 * Export the current session branch to a JSONL file.
	 * Writes the session header followed by all entries on the current branch path.
	 * @param outputPath Target file path. If omitted, generates a timestamped file in cwd.
	 * @returns The resolved output file path.
	 */
	exportToJsonl(outputPath?: string): string {
		return exportSessionToJsonl(this.sessionManager, outputPath);
	}

	/**
	 * Ask the current model to describe what went wrong in this session for a bug report.
	 * Used when the user declines to share the transcript itself.
	 */
	async summarizeForBugReport(options: { hint?: string; signal: AbortSignal }): Promise<string> {
		const model = this.model;
		if (!model) {
			throw new Error("No model selected");
		}
		return generateBugReportSummary({
			...(await this._getSummarizationRequestAuth(model, options.signal)),
			messages: [...(await this.getMessages())],
			hint: options.hint,
			signal: options.signal,
			streamFn: this.agent.streamFunction,
			retry: this.settingsManager.getRetrySettings(),
			sessionId: this.sessionId,
		});
	}

	// =========================================================================
	// Utilities
	// =========================================================================

	/**
	 * Get text content of the last assistant reply.
	 * Useful for /copy command.
	 * @returns Text content, or undefined if no assistant message exists or the last reply has no text
	 */
	async getLastAssistantText(): Promise<string | undefined> {
		const lastAssistant = (await this.getMessages())
			.slice()
			.reverse()
			.find((m) => {
				if (m.role !== "assistant") return false;
				const msg = m as AssistantMessage;
				// Skip messages without text from a turn that did not end normally: aborted, failed or only
				// calling tools (#12119). A reply that ended normally stays the last reply even without text.
				if (msg.stopReason !== "stop" && !msg.content.some((c) => c.type === "text" && c.text.trim())) return false;
				return true;
			});

		if (!lastAssistant) return undefined;

		let text = "";
		for (const content of (lastAssistant as AssistantMessage).content) {
			if (content.type === "text") {
				text += content.text;
			}
		}

		return text.trim() || undefined;
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	createReplacedSessionContext(): ReplacedSessionContext {
		const context = Object.defineProperties(
			{},
			Object.getOwnPropertyDescriptors(this._extensionRunner.createCommandContext()),
		) as ReplacedSessionContext;
		context.sendMessage = (message, options) => this.sendCustomMessage(message, options);
		context.sendUserMessage = (content, options) => this.sendUserMessage(content, options);
		return context;
	}

	/**
	 * Check if extensions have handlers for a specific event type.
	 */
	hasExtensionHandlers(eventType: string): boolean {
		return this._extensionRunner.hasHandlers(eventType);
	}

	/**
	 * Get the extension runner (for setting UI context and error handlers).
	 */
	get extensionRunner(): ExtensionRunner {
		return this._extensionRunner;
	}
}
