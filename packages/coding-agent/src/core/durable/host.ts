/**
 * The durable wire (packet P1).
 *
 * Opens exactly one durable `Harness` beside a coding-agent session and hands back its root conversation.
 * The durable conversation owns run admission, the inbox, and the adopted presentation state.
 *
 * Kept deliberately small. Every capability here is durable's; this file only selects, adapts and owns lifecycle.
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getCurrentSystemMessage, getSystemMessageText, type Model, type ThinkingLevel } from "@earendil-works/pi-ai";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import {
	type AgentState,
	type Conversation,
	createRegistry,
	type Extension,
	Harness,
	type HarnessSettings,
	type Harness as HarnessType,
	type Registry,
	type ToolNamespace,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import type { ModelRuntime } from "../model-runtime.ts";
import type { Settings, SettingsManager } from "../settings-manager.ts";
import { ConversationMirror } from "./mirror.ts";
import { lockDurableStorage } from "./storage-lock.ts";
import { adaptToolDefinition, createDurableBuiltinTools } from "./tools.ts";

/** `Harness.open`'s first parameter, without importing durable's whole storage surface. */
type StorageArg = Parameters<typeof Harness.open>[0];

/** Default budget for a codemode sandbox, matching the p2 worker's conservative choice. */
const DEFAULT_CODEMODE_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;

const BASE_TOOLS_EXTENSION = "pi-coding-agent-tools";
const EXTENSION_TOOLS_NAME = "pi-coding-agent-extension-tools";
const NAMESPACED_TOOLS_PREFIX = "pi-coding-agent-tools:";

export interface DurableHostOptions {
	/**
	 * pi's model/auth runtime. It already implements the `Models` interface durable's `HarnessOptions.models`
	 * requires, so it is passed through as-is rather than wrapped in an adapter.
	 */
	readonly modelRuntime: ModelRuntime;
	/** Supply current pi settings whenever the harness reads its settings. */
	readonly settingsManager?: Pick<SettingsManager, "getSettings">;
	/** Model recorded as the root conversation's initial choice. */
	readonly model?: Model<any>;
	readonly thinkingLevel?: ThinkingLevel;
	/** Working directory the root conversation starts in, and the cwd its execution environment sees. */
	readonly cwd: string;
	/** Tools collected by the SDK; standalone hosts default to pi's built-ins. */
	readonly toolDefinitions?: readonly ToolDefinition[];
	/** Supplies the legacy session fields used by SDK and extension tool definitions. */
	readonly createToolContext?: () => ExtensionContext | undefined;
	/**
	 * Install durable's codemode extension. Defaults to `true`, which is the product decision for this release:
	 * codemode is a tool exposure plus a durable extension, not a run mode.
	 */
	readonly codemode?: boolean;
	/** Test seam: pass `MemoryStorage` to keep the filesystem untouched. */
	readonly storage?: StorageArg;
	/** Directory for the default JSONL storage when `storage` is not supplied. */
	readonly storageDirectory?: string;
	readonly codemodeMemoryLimitBytes?: number;
}

export interface DurableHost {
	readonly harness: HarnessType;
	readonly conversation: Conversation;
	readonly mirror: ConversationMirror;
	readonly registry: Registry;
	/** Resolve and render the current system sections without advancing the conversation. */
	getSystemPrompt(): Promise<string>;
	/** Closes the sandbox then the harness. Idempotent; a second call resolves without doing anything. */
	close(): Promise<void>;
}

/**
 * Open a durable host; a conversation without a model can be configured later.
 *
 * Failures propagate: a harness that cannot open is a real defect and must be visible, not swallowed into a
 * silently-absent wire.
 */
export async function openDurableHost(options: DurableHostOptions): Promise<DurableHost> {
	if (options.storage !== undefined) return openHost(options, options.storage);
	const directory = options.storageDirectory;
	if (directory === undefined) {
		throw new Error("openDurableHost: either `storage` or `storageDirectory` must be provided");
	}
	const release = await lockDurableStorage(directory);
	try {
		const storage = await openNodeJsonlStorage(directory, BACKGROUND_CONTEXT);
		try {
			const host = await openHost(options, storage);
			let closing: Promise<void> | undefined;
			return {
				...host,
				close() {
					closing ??= host.close().finally(release);
					return closing;
				},
			};
		} catch (error) {
			await storage.close(BACKGROUND_CONTEXT);
			throw error;
		}
	} catch (error) {
		await release();
		throw error;
	}
}

async function openHost(options: DurableHostOptions, storage: StorageArg): Promise<DurableHost> {
	const sandbox = new CodemodeSandbox({
		memoryLimitBytes: options.codemodeMemoryLimitBytes ?? DEFAULT_CODEMODE_MEMORY_LIMIT_BYTES,
	});

	const registry = createRegistry();
	registry.install({
		name: BASE_TOOLS_EXTENSION,
		// Durable owns the `codemode` name, even when the SDK loads pi's legacy codemode extension.
		tools: (options.toolDefinitions ?? createDurableBuiltinTools(options.cwd))
			.filter((definition) => definition.name !== "codemode")
			.map((definition) => adaptToolDefinition(definition, options.createToolContext)),
	});
	// "codemode on by default": installed unless explicitly switched off. Absent the extension the model is never
	// offered the `codemode` tool, which is the only mechanism this release needs.
	if (options.codemode !== false) {
		registry.install(
			createCodemodeExtension({
				get sandbox() {
					return sandbox;
				},
			}),
		);
	}

	const env = () => new NodeExecutionEnv({ cwd: options.cwd });
	const harness = await Harness.open(
		storage,
		{
			models: options.modelRuntime,
			registry,
			env,
			settings: () => {
				const s = options.settingsManager?.getSettings();
				return s ? toHarnessSettings(s) : undefined;
			},
		},
		BACKGROUND_CONTEXT,
	);

	const { conversation, mirror } = await (async () => {
		try {
			const conversation = await harness.root(BACKGROUND_CONTEXT, {
				agent: {
					model: options.model && { provider: options.model.provider, modelId: options.model.id },
					thinkingLevel: options.thinkingLevel,
					cwd: options.cwd,
				},
			});
			const mirror = await ConversationMirror.attach(harness, conversation.id, BACKGROUND_CONTEXT);
			return { conversation, mirror };
		} catch (error) {
			await harness.close(BACKGROUND_CONTEXT);
			throw error;
		}
	})();
	let closing: Promise<void> | undefined;
	return {
		harness,
		conversation,
		mirror,
		registry,
		async getSystemPrompt(): Promise<string> {
			const ctx = BACKGROUND_CONTEXT;
			const agent = await conversation.agent(ctx);
			const view = await conversation.context(ctx);
			const replayed = getCurrentSystemMessage(view.messages);
			// Replaying a transcript has already consumed all section deletions.
			const shown = Object.fromEntries(
				Object.entries(replayed?.sections ?? {}).flatMap(([key, text]) => (text === null ? [] : [[key, text]])),
			);
			const input = { conversationId: conversation.id, agent, env: env(), shown, read: harness };
			const sections: [string, string][] = [];
			for (const section of agent.sections) {
				let text: string | undefined;
				try {
					const rendered = await section.render(input, ctx);
					text =
						rendered === undefined || section.tag === false
							? rendered
							: `<${section.key}>\n${rendered}\n</${section.key}>`;
				} catch (error) {
					console.error(`Could not render system prompt section ${section.key}`, error);
					text = shown[section.key];
				}
				if (text !== undefined) sections.push([section.key, text]);
			}
			return getSystemMessageText({
				role: "system",
				content: replayed?.content ?? "",
				timestamp: replayed?.timestamp ?? 0,
				sections: Object.fromEntries(sections),
			});
		},
		close(): Promise<void> {
			closing ??= (async () => {
				await sandbox.close().catch(() => {});
				await harness.close(BACKGROUND_CONTEXT);
			})();
			return closing;
		},
	};
}

/** Map only settings shared by pi and durable; absent values retain durable's defaults. */
export function toHarnessSettings(settings: Settings): HarnessSettings {
	const { steeringMode, followUpMode, retry, compaction } = settings;
	// Durable merges policy fields over its defaults, so omit undefined fields rather than overwriting defaults.
	return {
		...(steeringMode === undefined ? {} : { steeringMode }),
		...(followUpMode === undefined ? {} : { followUpMode }),
		...(retry === undefined
			? {}
			: {
					retry: {
						...(retry.enabled === undefined ? {} : { enabled: retry.enabled }),
						...(retry.maxRetries === undefined ? {} : { maxRetries: retry.maxRetries }),
						...(retry.baseDelayMs === undefined ? {} : { baseDelayMs: retry.baseDelayMs }),
						...(retry.maxAgentDelayMs === undefined ? {} : { maxAgentDelayMs: retry.maxAgentDelayMs }),
					},
				}),
		...(compaction === undefined
			? {}
			: {
					compaction: {
						...(compaction.enabled === undefined ? {} : { enabled: compaction.enabled }),
						...(compaction.reserveTokens === undefined ? {} : { reserveTokens: compaction.reserveTokens }),
						...(compaction.keepRecentTokens === undefined
							? {}
							: { keepRecentTokens: compaction.keepRecentTokens }),
						...(compaction.modelOverrides === undefined ? {} : { modelOverrides: compaction.modelOverrides }),
					},
				}),
	};
}

/** Read the named tool selections against the registrations installed by this host. */
export function readToolLoadout(registry: Registry, state: Readonly<AgentState> | undefined) {
	const snapshot = registry.snapshot();
	const selection = state?.extensions;
	const extensionNames = Array.isArray(selection)
		? selection
		: [...snapshot.installed().map(({ name }) => name), ...(selection?.add ?? [])].filter(
				(name) => !selection?.remove?.includes(name),
			);
	// P1/P2 install concrete registrations, not wrappers or host setting overrides.
	const tools = new Map<string, ToolRegistration>();
	for (const name of new Set(extensionNames)) {
		for (const tool of snapshot.extension(name)?.tools ?? []) tools.set(tool.name, tool);
	}
	const select = (candidates: readonly ToolRegistration[], names: readonly string[]) =>
		[...new Set(names)].flatMap((name) => candidates.find((tool) => tool.name === name) ?? []);
	const enabled = state?.tools;
	const candidates = Array.isArray(enabled)
		? select([...tools.values()], enabled)
		: [...tools.values()].filter((tool) => !enabled?.remove.includes(tool.name));
	const callable = candidates.filter((tool) => tool.callers?.includes("tools") ?? true);
	const model = candidates.filter((tool) => tool.callers?.includes("model") ?? true);
	const filter = state?.modelTools;
	if (Array.isArray(filter)) return { offered: select(model, filter), callable };
	const available = model.filter((tool) => !filter?.remove?.includes(tool.name));
	return {
		offered: [
			...available.filter((tool) => !tool.deferred),
			...select(
				available.filter((tool) => tool.deferred),
				filter?.add ?? [],
			),
		],
		callable,
	};
}

/**
 * Synchronize extension-registered tools (including MCP tools) into durable's registry.
 *
 * Non-namespaced tools live in one durable extension and each tool namespace gets its own extension so
 * durable's codemode sees namespace metadata and disconnecting or withdrawing a server uninstalls it
 * cleanly without leaving stale definitions behind.
 */
export function syncDurableExtensionTools(
	registry: Registry,
	definitions: readonly ToolDefinition[],
	createToolContext?: () => ExtensionContext | undefined,
): void {
	const snapshot = registry.snapshot();
	const baseNames = new Set(snapshot.extension(BASE_TOOLS_EXTENSION)?.tools?.map((tool) => tool.name) ?? []);
	const ungrouped: ToolRegistration[] = [];
	const byNamespace = new Map<string, { namespace: ToolNamespace; tools: ToolRegistration[] }>();

	for (const definition of definitions) {
		if (definition.name === "codemode") continue;
		// Withdrawn/disconnected tools are re-registered as `hidden`; omit them unless they hide a base tool.
		if (definition.exposure === "hidden" && !baseNames.has(definition.name)) continue;
		const adapted = adaptToolDefinition(definition, createToolContext);
		if (definition.namespace && definition.exposure !== "hidden") {
			const { name, description, instructions } = definition.namespace;
			let group = byNamespace.get(name);
			if (!group) {
				group = {
					namespace: {
						name,
						description: description ?? "",
						...(instructions ? { instructions } : {}),
					},
					tools: [],
				};
				byNamespace.set(name, group);
			}
			group.tools.push(adapted);
		} else {
			ungrouped.push(adapted);
		}
	}

	const desired = new Map<string, Extension>();
	if (ungrouped.length > 0) {
		desired.set(EXTENSION_TOOLS_NAME, { name: EXTENSION_TOOLS_NAME, tools: ungrouped });
	}
	for (const [namespaceName, group] of byNamespace) {
		const extensionName = `${NAMESPACED_TOOLS_PREFIX}${namespaceName}`;
		desired.set(extensionName, { name: extensionName, namespace: group.namespace, tools: group.tools });
	}

	for (const installed of snapshot.installed()) {
		if (
			(installed.name === EXTENSION_TOOLS_NAME || installed.name.startsWith(NAMESPACED_TOOLS_PREFIX)) &&
			!desired.has(installed.name)
		) {
			registry.uninstall(installed);
		}
	}
	for (const extension of desired.values()) {
		registry.install(extension);
	}
}
