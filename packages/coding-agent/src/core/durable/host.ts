/**
 * The durable wire (packet P1).
 *
 * Opens exactly one durable `Harness` beside a coding-agent session and hands back its root conversation.
 * The SDK's normal run path still uses pi-agent-core. Direct callers of the durable conversation can execute tools
 * through its registry. Later packets feed a mirror from this conversation and migrate the session surface onto it.
 *
 * Kept deliberately small. Every capability here is durable's; this file only selects, adapts and owns lifecycle.
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import {
	type Conversation,
	createRegistry,
	Harness,
	type HarnessSettings,
	type Harness as HarnessType,
} from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import type { ModelRuntime } from "../model-runtime.ts";
import type { Settings, SettingsManager } from "../settings-manager.ts";
import { adaptToolDefinition, createDurableBuiltinTools } from "./tools.ts";

/** `Harness.open`'s first parameter, without importing durable's whole storage surface. */
type StorageArg = Parameters<typeof Harness.open>[0];

/** Default budget for a codemode sandbox, matching the p2 worker's conservative choice. */
const DEFAULT_CODEMODE_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;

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
	/** Closes the sandbox then the harness. Idempotent; a second call resolves without doing anything. */
	close(): Promise<void>;
}

/**
 * Open a durable host, or answer `undefined` when durability is not configured for this session.
 *
 * Failures propagate: a harness that cannot open is a real defect and must be visible, not swallowed into a
 * silently-absent wire.
 */
export async function openDurableHost(options: DurableHostOptions): Promise<DurableHost | undefined> {
	// Without a model there is no root conversation worth recording; the caller keeps the pi path alone.
	if (options.model === undefined) {
		return undefined;
	}

	const storage =
		options.storage ??
		(options.storageDirectory === undefined
			? undefined
			: await openNodeJsonlStorage(options.storageDirectory, BACKGROUND_CONTEXT));

	if (storage === undefined) {
		throw new Error("openDurableHost: either `storage` or `storageDirectory` must be provided");
	}

	const sandbox = new CodemodeSandbox({
		memoryLimitBytes: options.codemodeMemoryLimitBytes ?? DEFAULT_CODEMODE_MEMORY_LIMIT_BYTES,
	});

	const registry = createRegistry();
	registry.install({
		name: "pi-coding-agent-tools",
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

	const harness = await Harness.open(
		storage,
		{
			models: options.modelRuntime,
			registry,
			env: () => new NodeExecutionEnv({ cwd: options.cwd }),
			settings: () => {
				const s = options.settingsManager?.getSettings();
				return s ? toHarnessSettings(s) : undefined;
			},
		},
		BACKGROUND_CONTEXT,
	);

	const conversation = await harness.root(BACKGROUND_CONTEXT, {
		agent: {
			model: { provider: options.model.provider, modelId: options.model.id },
			thinkingLevel: options.thinkingLevel,
			cwd: options.cwd,
		},
	});

	let closing: Promise<void> | undefined;
	return {
		harness,
		conversation,
		close(): Promise<void> {
			closing ??= (async () => {
				await sandbox.close().catch(() => {});
				await harness.close(BACKGROUND_CONTEXT).catch(() => {});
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
