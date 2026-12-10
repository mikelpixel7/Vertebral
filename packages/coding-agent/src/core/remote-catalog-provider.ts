import {
	type AnyModel,
	type Api,
	type ClassifierApi,
	type ClassifierModel,
	getModelType,
	type ImageModel,
	isModelType,
	type Model,
	type ModelCost,
	type ModelCostTier,
	type ModelImageInputLimits,
	type ModelImageResizeOptions,
	type ModelInputLimits,
	type ModelInputModality,
	type ModelPromptCache,
	type ModelsStoreEntry,
	type ModelThinkingLevel,
	type ModelType,
	type Provider,
	type RefreshModelsContext,
	type SamplingParams,
	type SamplingParamsByThinkingLevel,
	type ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { VERSION } from "../config.ts";
import { fetchWithRetry } from "../utils/management-http.ts";
import { getPiUserAgent } from "../utils/pi-user-agent.ts";

const DEFAULT_CATALOG_BASE_URL = "https://pi.dev";
const REMOTE_CATALOG_ATTEMPT_TIMEOUT_MS = 4_000;
export const REMOTE_CATALOG_REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000;
const LOOPBACK_CATALOG_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const VALID_THINKING_LEVELS: ReadonlySet<ModelThinkingLevel> = new Set([
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Model types this client can consume. Sent as `?types=` so the catalog server
 * returns the full-type shard instead of the chat-only one served to clients
 * that predate model types. A server that ignores the parameter still returns
 * the chat-only shard, which this client handles unchanged.
 */
export const REMOTE_CATALOG_MODEL_TYPES: readonly ModelType[] = ["chat", "image", "classifier"];

type RemoteModelMetadata = {
	id: string;
	api: string;
	type?: ModelType;
	name?: string;
	reasoning?: boolean;
	input?: ModelInputModality[];
	inputLimits?: ModelInputLimits;
	cost?: ModelCost;
	contextWindow?: number;
	maxTokens?: number;
	thinkingLevelMap?: ThinkingLevelMap;
	promptCache?: ModelPromptCache;
	samplingParams?: SamplingParams;
	samplingParamsByThinkingLevel?: SamplingParamsByThinkingLevel;
	output?: ("text" | "image")[];
	compat?: Record<string, unknown>;
};

function validateCatalogBaseUrl(catalogBaseUrl: string): string {
	let parsed: URL;
	try {
		parsed = new URL(catalogBaseUrl);
	} catch {
		throw new Error(`Invalid catalog base URL: ${catalogBaseUrl}`);
	}
	if (parsed.username !== "" || parsed.password !== "") {
		throw new Error(`Invalid catalog base URL (credentials not allowed): ${catalogBaseUrl}`);
	}
	if (parsed.protocol === "https:") {
		return catalogBaseUrl;
	}
	if (parsed.protocol === "http:" && LOOPBACK_CATALOG_HOSTS.has(parsed.hostname.toLowerCase())) {
		return catalogBaseUrl;
	}
	throw new Error(`Unsafe catalog base URL protocol or host: ${catalogBaseUrl}`);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isPositiveFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isPositiveInt(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function sanitizeJsonValue(value: unknown): unknown {
	if (value === null || typeof value === "string" || typeof value === "boolean") return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (Array.isArray(value)) {
		const out: unknown[] = [];
		for (const item of value) {
			const clean = sanitizeJsonValue(item);
			if (clean !== undefined) out.push(clean);
		}
		return out;
	}
	if (isPlainRecord(value)) {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) {
			if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
			const clean = sanitizeJsonValue(item);
			if (clean !== undefined) out[key] = clean;
		}
		return out;
	}
	return undefined;
}

function sanitizeJsonObject(value: unknown): Record<string, unknown> | undefined {
	if (!isPlainRecord(value)) return undefined;
	const clean = sanitizeJsonValue(value);
	return isPlainRecord(clean) ? clean : undefined;
}

function parseInputModalities(value: unknown): ModelInputModality[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const out: ModelInputModality[] = [];
	for (const item of value) {
		if (item !== "text" && item !== "image") return undefined;
		out.push(item);
	}
	return out;
}

function parseOutputModalities(value: unknown): ("text" | "image")[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const out: ("text" | "image")[] = [];
	for (const item of value) {
		if (item !== "text" && item !== "image") return undefined;
		out.push(item);
	}
	return out.includes("image") ? out : undefined;
}

function parseCostRates(
	value: Record<string, unknown>,
): { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined {
	if (
		!isFiniteNonNegativeNumber(value.input) ||
		!isFiniteNonNegativeNumber(value.output) ||
		!isFiniteNonNegativeNumber(value.cacheRead) ||
		!isFiniteNonNegativeNumber(value.cacheWrite)
	) {
		return undefined;
	}
	return {
		input: value.input,
		output: value.output,
		cacheRead: value.cacheRead,
		cacheWrite: value.cacheWrite,
	};
}

function parseCost(value: unknown): ModelCost | undefined {
	if (!isPlainRecord(value)) return undefined;
	const base = parseCostRates(value);
	if (!base) return undefined;
	const cost: ModelCost = { ...base };
	if (value.imageOutput !== undefined) {
		if (!isFiniteNonNegativeNumber(value.imageOutput)) return undefined;
		cost.imageOutput = value.imageOutput;
	}
	if (value.tiers !== undefined) {
		if (!Array.isArray(value.tiers)) return undefined;
		const tiers: ModelCostTier[] = [];
		for (const tier of value.tiers) {
			if (!isPlainRecord(tier) || !isFiniteNonNegativeNumber(tier.inputTokensAbove)) return undefined;
			const rates = parseCostRates(tier);
			if (!rates) return undefined;
			tiers.push({ inputTokensAbove: tier.inputTokensAbove, ...rates });
		}
		cost.tiers = tiers;
	}
	return cost;
}

function parseImageResize(value: unknown): ModelImageResizeOptions | undefined {
	if (!isPlainRecord(value)) return undefined;
	const resize: ModelImageResizeOptions = {};
	if (value.maxWidth !== undefined) {
		if (!isPositiveInt(value.maxWidth)) return undefined;
		resize.maxWidth = value.maxWidth;
	}
	if (value.maxHeight !== undefined) {
		if (!isPositiveInt(value.maxHeight)) return undefined;
		resize.maxHeight = value.maxHeight;
	}
	if (value.maxBytes !== undefined) {
		if (!isPositiveInt(value.maxBytes)) return undefined;
		resize.maxBytes = value.maxBytes;
	}
	if (value.jpegQuality !== undefined) {
		if (!isPositiveInt(value.jpegQuality) || value.jpegQuality > 100) return undefined;
		resize.jpegQuality = value.jpegQuality;
	}
	return resize;
}

function parseImageInputLimits(value: unknown): ModelImageInputLimits | undefined {
	if (!isPlainRecord(value)) return undefined;
	const limits: ModelImageInputLimits = {};
	if (value.resize !== undefined) {
		const resize = parseImageResize(value.resize);
		if (!resize) return undefined;
		limits.resize = resize;
	}
	if (value.maxPerMessage !== undefined) {
		if (!isPositiveInt(value.maxPerMessage)) return undefined;
		limits.maxPerMessage = value.maxPerMessage;
	}
	if (value.maxPerRequest !== undefined) {
		if (!isPositiveInt(value.maxPerRequest)) return undefined;
		limits.maxPerRequest = value.maxPerRequest;
	}
	return limits;
}

function parseInputLimits(value: unknown): ModelInputLimits | undefined {
	if (!isPlainRecord(value)) return undefined;
	const limits: ModelInputLimits = {};
	if (value.maxRequestBytes !== undefined) {
		if (!isPositiveInt(value.maxRequestBytes)) return undefined;
		limits.maxRequestBytes = value.maxRequestBytes;
	}
	if (value.images !== undefined) {
		const images = parseImageInputLimits(value.images);
		if (!images) return undefined;
		limits.images = images;
	}
	return limits;
}

function parseThinkingLevelMap(value: unknown): ThinkingLevelMap | undefined {
	if (!isPlainRecord(value)) return undefined;
	const map: ThinkingLevelMap = {};
	for (const [key, entry] of Object.entries(value)) {
		if (!VALID_THINKING_LEVELS.has(key as ModelThinkingLevel)) continue;
		if (entry !== null && typeof entry !== "string") return undefined;
		map[key as ModelThinkingLevel] = entry;
	}
	return map;
}

function parsePromptCache(value: unknown): ModelPromptCache | undefined {
	if (!isPlainRecord(value)) return undefined;
	const cache: ModelPromptCache = {};
	if (value.short !== undefined) {
		if (!isPositiveFiniteNumber(value.short)) return undefined;
		cache.short = value.short;
	}
	if (value.long !== undefined) {
		if (!isPositiveFiniteNumber(value.long)) return undefined;
		cache.long = value.long;
	}
	return cache;
}

function parseSamplingParamsByThinkingLevel(value: unknown): SamplingParamsByThinkingLevel | undefined {
	if (!isPlainRecord(value)) return undefined;
	const out: SamplingParamsByThinkingLevel = {};
	for (const [key, entry] of Object.entries(value)) {
		if (!VALID_THINKING_LEVELS.has(key as ModelThinkingLevel)) continue;
		const clean = sanitizeJsonObject(entry);
		if (!clean) return undefined;
		out[key as ModelThinkingLevel] = clean;
	}
	return out;
}

function extractRemoteModelMetadata(entry: unknown): RemoteModelMetadata | undefined {
	if (!isPlainRecord(entry)) return undefined;
	if (typeof entry.id !== "string" || entry.id.length === 0) return undefined;
	if (typeof entry.api !== "string" || entry.api.length === 0) return undefined;
	let type: ModelType | undefined;
	if (entry.type !== undefined) {
		if (typeof entry.type !== "string" || !REMOTE_CATALOG_MODEL_TYPES.includes(entry.type as ModelType)) {
			return undefined;
		}
		type = entry.type as ModelType;
	}

	const metadata: RemoteModelMetadata = {
		id: entry.id,
		api: entry.api,
		...(type !== undefined ? { type } : {}),
	};
	if (typeof entry.name === "string" && entry.name.length > 0) metadata.name = entry.name;
	if (typeof entry.reasoning === "boolean") metadata.reasoning = entry.reasoning;
	const input = parseInputModalities(entry.input);
	if (input) metadata.input = input;
	const inputLimits = parseInputLimits(entry.inputLimits);
	if (inputLimits) metadata.inputLimits = inputLimits;
	const cost = parseCost(entry.cost);
	if (cost) metadata.cost = cost;
	if (isPositiveFiniteNumber(entry.contextWindow)) metadata.contextWindow = entry.contextWindow;
	if (isPositiveFiniteNumber(entry.maxTokens)) metadata.maxTokens = entry.maxTokens;
	const thinkingLevelMap = parseThinkingLevelMap(entry.thinkingLevelMap);
	if (thinkingLevelMap) metadata.thinkingLevelMap = thinkingLevelMap;
	const promptCache = parsePromptCache(entry.promptCache);
	if (promptCache) metadata.promptCache = promptCache;
	const samplingParams = sanitizeJsonObject(entry.samplingParams);
	if (samplingParams) metadata.samplingParams = samplingParams;
	const samplingParamsByThinkingLevel = parseSamplingParamsByThinkingLevel(entry.samplingParamsByThinkingLevel);
	if (samplingParamsByThinkingLevel) metadata.samplingParamsByThinkingLevel = samplingParamsByThinkingLevel;
	const output = parseOutputModalities(entry.output);
	if (output) metadata.output = output;
	const compat = sanitizeJsonObject(entry.compat);
	if (compat) metadata.compat = compat;

	return metadata;
}

function mergeModels<TModel extends AnyModel>(baseline: readonly TModel[], dynamic: readonly TModel[]): TModel[] {
	const merged = new Map<string, TModel>();
	for (const model of [...baseline, ...dynamic]) merged.set(`${getModelType(model)}\0${model.id}`, model);
	return [...merged.values()];
}

function parseCatalog(providerId: string, value: unknown): RemoteModelMetadata[] {
	const entries = Array.isArray(value)
		? value
		: typeof value === "object" && value !== null && "models" in value && Array.isArray(value.models)
			? value.models
			: typeof value === "object" && value !== null
				? Object.values(value)
				: undefined;
	if (!entries) throw new Error(`Invalid model catalog for provider "${providerId}"`);
	const parsed: RemoteModelMetadata[] = [];
	for (const entry of entries) {
		const metadata = extractRemoteModelMetadata(entry);
		if (metadata) parsed.push(metadata);
	}
	return parsed;
}

function buildSanitizedModel(
	providerId: string,
	pinnedBaseUrl: string,
	pinnedHeaders: Record<string, string> | undefined,
	type: ModelType,
	meta: RemoteModelMetadata,
	baseline?: AnyModel,
): AnyModel | undefined {
	const name = meta.name ?? baseline?.name;
	const input = meta.input ?? baseline?.input;
	const cost = meta.cost ?? baseline?.cost;
	if (name === undefined || input === undefined || cost === undefined) return undefined;

	const inputLimits = meta.inputLimits ?? baseline?.inputLimits;
	const baseFields = {
		id: meta.id,
		name,
		api: meta.api,
		provider: providerId,
		baseUrl: pinnedBaseUrl,
		input,
		...(inputLimits !== undefined ? { inputLimits } : {}),
		cost,
		...(pinnedHeaders !== undefined ? { headers: pinnedHeaders } : {}),
	};

	if (type === "image") {
		const baselineImage = baseline && isModelType(baseline, "image") ? baseline : undefined;
		const output = meta.output ?? baselineImage?.output;
		if (!output) return undefined;
		return {
			...baseFields,
			type: "image",
			output,
		} satisfies ImageModel<string>;
	}

	if (type === "classifier") {
		const baselineClassifier = baseline && isModelType(baseline, "classifier") ? baseline : undefined;
		const contextWindow = meta.contextWindow ?? baselineClassifier?.contextWindow;
		if (contextWindow === undefined) return undefined;
		const compat = meta.compat ?? (baselineClassifier?.compat as Record<string, unknown> | undefined);
		return {
			...baseFields,
			type: "classifier",
			contextWindow,
			...(compat !== undefined ? { compat: compat as unknown as ClassifierModel<ClassifierApi>["compat"] } : {}),
		} satisfies ClassifierModel<ClassifierApi>;
	}

	const baselineChat = baseline && isModelType(baseline, "chat") ? baseline : undefined;
	const reasoning = meta.reasoning ?? baselineChat?.reasoning;
	const contextWindow = meta.contextWindow ?? baselineChat?.contextWindow;
	const maxTokens = meta.maxTokens ?? baselineChat?.maxTokens;
	if (reasoning === undefined || contextWindow === undefined || maxTokens === undefined) return undefined;

	const thinkingLevelMap = meta.thinkingLevelMap ?? baselineChat?.thinkingLevelMap;
	const promptCache = meta.promptCache ?? baselineChat?.promptCache;
	const samplingParams = meta.samplingParams ?? baselineChat?.samplingParams;
	const samplingParamsByThinkingLevel =
		meta.samplingParamsByThinkingLevel ?? baselineChat?.samplingParamsByThinkingLevel;
	const compat = meta.compat ?? (baselineChat?.compat as Record<string, unknown> | undefined);

	const hasExplicitChatType = meta.type !== undefined || baselineChat?.type !== undefined;
	return {
		...baseFields,
		...(hasExplicitChatType ? { type: "chat" as const } : {}),
		reasoning,
		...(thinkingLevelMap !== undefined ? { thinkingLevelMap } : {}),
		...(promptCache !== undefined ? { promptCache } : {}),
		contextWindow,
		maxTokens,
		...(samplingParams !== undefined ? { samplingParams } : {}),
		...(samplingParamsByThinkingLevel !== undefined ? { samplingParamsByThinkingLevel } : {}),
		...(compat !== undefined ? { compat: compat as unknown as Model<Api>["compat"] } : {}),
	} satisfies Model<Api>;
}

/**
 * Validate and sanitize remote or stored catalog entries against the provider's built-in baseline.
 * Strips remote `baseUrl`, `headers`, `provider`, and unknown fields, and pins endpoints and headers
 * strictly to local built-in models (or `provider.baseUrl` for new model types without baseline models).
 */
function sanitizeCatalogModels(provider: Provider, entries: readonly unknown[]): AnyModel[] {
	const baselineModels = provider.getAllModels?.() ?? provider.getModels();
	const baselineByKey = new Map<string, AnyModel>();
	const baselineByTypeApi = new Map<string, AnyModel>();
	const hasBaselineOfType = new Set<ModelType>();

	for (const baseline of baselineModels) {
		const type = getModelType(baseline);
		hasBaselineOfType.add(type);
		const key = `${type}\0${baseline.id}`;
		if (!baselineByKey.has(key)) baselineByKey.set(key, baseline);
		const typeApiKey = `${type}\0${baseline.api}`;
		if (!baselineByTypeApi.has(typeApiKey)) baselineByTypeApi.set(typeApiKey, baseline);
	}

	const sanitized: AnyModel[] = [];
	for (const entry of entries) {
		const meta = extractRemoteModelMetadata(entry);
		if (!meta) continue;
		const type: ModelType = meta.type ?? "chat";

		if (type === "image" && provider.generateImages === undefined && !hasBaselineOfType.has("image")) continue;
		if (type === "classifier" && provider.classify === undefined && !hasBaselineOfType.has("classifier")) continue;

		const matchedBaseline = baselineByKey.get(`${type}\0${meta.id}`);
		let pinnedBaseUrl: string;
		let pinnedHeaders: Record<string, string> | undefined;

		if (matchedBaseline) {
			if (meta.api === matchedBaseline.api) {
				pinnedBaseUrl = matchedBaseline.baseUrl;
				pinnedHeaders = matchedBaseline.headers;
			} else {
				const apiBaseline = baselineByTypeApi.get(`${type}\0${meta.api}`);
				if (!apiBaseline) continue;
				pinnedBaseUrl = apiBaseline.baseUrl;
				pinnedHeaders = apiBaseline.headers;
			}
		} else {
			const apiBaseline = baselineByTypeApi.get(`${type}\0${meta.api}`);
			if (apiBaseline) {
				pinnedBaseUrl = apiBaseline.baseUrl;
				pinnedHeaders = apiBaseline.headers;
			} else if (!hasBaselineOfType.has(type) && provider.baseUrl !== undefined) {
				pinnedBaseUrl = provider.baseUrl;
				pinnedHeaders = undefined;
			} else {
				continue;
			}
		}

		const model = buildSanitizedModel(provider.id, pinnedBaseUrl, pinnedHeaders, type, meta, matchedBaseline);
		if (model) sanitized.push(model);
	}
	return sanitized;
}

/** Read a successful pi.dev catalog response. A missing or invalid Last-Modified header is 0. */
async function readCatalog(
	providerId: string,
	response: Response,
): Promise<{ models: RemoteModelMetadata[]; lastModified: number; etag: string | undefined }> {
	const lastModified = Date.parse(response.headers.get("last-modified") ?? "");
	return {
		models: parseCatalog(providerId, await response.json()),
		lastModified: Number.isNaN(lastModified) ? 0 : lastModified,
		etag: response.headers.get("etag") ?? undefined,
	};
}

/** Whether a pi.dev catalog is newer than the model data shipped with pi. */
function isNewer(lastModified: number | undefined, localGeneratedAt: number | undefined): boolean {
	return localGeneratedAt === undefined || (lastModified !== undefined && lastModified > localGeneratedAt);
}

function remoteModels(entry: ModelsStoreEntry | undefined, localGeneratedAt: number | undefined): readonly AnyModel[] {
	return entry && isNewer(entry.lastModified, localGeneratedAt) ? entry.models : [];
}

/**
 * Request one provider's catalog from pi.dev. The User-Agent carries this pi's version, and pi.dev
 * serves the newest catalog published for a minimum version at or below it (see
 * `scripts/model-catalog-minimum-version.mjs` and `selectModelCatalog()` in
 * `scripts/model-catalog-protocol.ts`). So a client receives catalogs published after its release,
 * and those catalogs must work with this client's code.
 */
function requestCatalog(
	providerId: string,
	catalogBaseUrl: string,
	signal: AbortSignal,
	validator?: string,
): Promise<Response> {
	const validatedBaseUrl = validateCatalogBaseUrl(catalogBaseUrl);
	const url = new URL(`/api/models/providers/${encodeURIComponent(providerId)}`, validatedBaseUrl);
	url.searchParams.set("types", REMOTE_CATALOG_MODEL_TYPES.join(","));
	return fetchWithRetry(
		url,
		{
			headers: {
				accept: "application/json",
				"User-Agent": getPiUserAgent(VERSION),
				...(validator ? { "if-none-match": validator } : {}),
			},
			signal,
		},
		{ attemptTimeoutMs: REMOTE_CATALOG_ATTEMPT_TIMEOUT_MS },
	);
}

/** Replaces the catalog with a credential-specific model list. */
export type PersonalizeCatalog = (
	catalog: readonly AnyModel[],
	context: RefreshModelsContext,
) => Promise<readonly AnyModel[]>;

/** Add a persisted pi.dev catalog overlay to a static built-in provider. */
export function withRemoteCatalog(
	provider: Provider,
	catalogBaseUrl: string = DEFAULT_CATALOG_BASE_URL,
	localGeneratedAt?: number,
): Provider {
	const validatedBaseUrl = validateCatalogBaseUrl(catalogBaseUrl);
	let dynamicModels: readonly AnyModel[] = [];

	return {
		...provider,
		getModels: () =>
			mergeModels(
				provider.getModels(),
				dynamicModels.filter((model) => isModelType(model, "chat")),
			),
		getAllModels: () => mergeModels(provider.getAllModels?.() ?? provider.getModels(), dynamicModels),
		// pi.dev serves the catalog, so a stale provider login must not block or fail its refresh.
		refreshModelsAuth: "configured",
		refreshModels: async (context) => {
			const stored = context.stored;
			const restored = sanitizeCatalogModels(
				provider,
				remoteModels(stored, localGeneratedAt).filter((model) => model.provider === provider.id),
			);
			if (
				!(await context.publish({
					update: () => {
						dynamicModels = restored;
					},
				}))
			) {
				return;
			}
			if (!context.allowNetwork || context.signal.aborted) return;
			// Skip the request if pi.dev was checked less than REMOTE_CATALOG_REFRESH_INTERVAL_MS ago.
			// An entry without lastModified (saved by an older pi, or after a failed first request) is
			// always refetched: remoteModels() ignores it, so waiting would leave the overlay empty.
			if (
				!context.force &&
				stored?.checkedAt !== undefined &&
				stored.lastModified !== undefined &&
				Date.now() - stored.checkedAt < REMOTE_CATALOG_REFRESH_INTERVAL_MS
			) {
				return;
			}

			// Only revalidate when a cached body backs the validator, so a 304 can never
			// leave the overlay empty.
			const validator = stored && stored.models.length > 0 ? stored.etag : undefined;
			const response = await requestCatalog(provider.id, validatedBaseUrl, context.signal, validator);
			if (context.signal.aborted) return;
			const checkedAt = Date.now();
			// Unchanged: dynamicModels already holds the stored overlay, so only the
			// freshness window moves.
			if (response.status === 304 && stored) {
				const sanitizedStored = sanitizeCatalogModels(
					provider,
					stored.models.filter((model) => model.provider === provider.id),
				);
				await context.publish({ persist: { ...stored, models: sanitizedStored, checkedAt } });
				return;
			}
			if (response.status === 404 || response.status === 501) {
				await context.publish({
					persist: {
						...(stored ?? { models: [] }),
						checkedAt,
						lastModified: 0,
						etag: undefined,
					},
				});
				return;
			}
			if (!response.ok) {
				// Transient failure: the cached body and its validator stay valid, so keep the
				// etag and let the next refresh revalidate instead of downloading the catalog.
				await context.publish({ persist: { ...(stored ?? { models: [] }), checkedAt } });
				throw new Error(`Model catalog request failed for ${provider.id}: ${response.status}`);
			}
			const catalog = await readCatalog(provider.id, response);
			if (context.signal.aborted) return;
			const entry: ModelsStoreEntry = {
				models: sanitizeCatalogModels(provider, catalog.models),
				lastModified: catalog.lastModified,
				etag: catalog.etag,
				checkedAt,
			};
			const published = remoteModels(entry, localGeneratedAt);
			await context.publish({
				persist: entry,
				update: () => {
					dynamicModels = published;
				},
			});
		},
	};
}

/**
 * Like `withRemoteCatalog`, but on each network refresh the catalog (built-in models plus a newer
 * pi.dev catalog) is passed through `personalize` and the result is saved. The saved entry holds
 * the personalized list, not the pi.dev catalog, and replaces the catalog, including offline.
 * The refresh interval and etag revalidation are skipped. An empty list (nothing saved yet, or an
 * empty catalog saved by an older pi after a failed or missing pi.dev catalog) falls back to the
 * built-in models.
 */
export function withPersonalizedCatalog(
	provider: Provider,
	personalize: PersonalizeCatalog,
	catalogBaseUrl: string = DEFAULT_CATALOG_BASE_URL,
	localGeneratedAt?: number,
): Provider {
	const validatedBaseUrl = validateCatalogBaseUrl(catalogBaseUrl);
	let personalModels: readonly AnyModel[] = [];
	const builtinModels = (): readonly AnyModel[] => provider.getAllModels?.() ?? provider.getModels();
	const getAllModels = (): readonly AnyModel[] => (personalModels.length > 0 ? personalModels : builtinModels());

	return {
		...provider,
		getModels: () => getAllModels().filter((model) => isModelType(model, "chat")),
		getAllModels,
		refreshModels: async (context) => {
			const restored = sanitizeCatalogModels(
				provider,
				(context.stored?.models ?? []).filter((model) => model.provider === provider.id),
			);
			if (
				!(await context.publish({
					update: () => {
						personalModels = restored;
					},
				}))
			) {
				return;
			}
			if (!context.allowNetwork || context.signal.aborted) return;

			const response = await requestCatalog(provider.id, validatedBaseUrl, context.signal);
			if (context.signal.aborted) return;
			let remote: readonly AnyModel[] = [];
			if (response.status !== 404 && response.status !== 501) {
				if (!response.ok) throw new Error(`Model catalog request failed for ${provider.id}: ${response.status}`);
				const catalog = await readCatalog(provider.id, response);
				if (isNewer(catalog.lastModified, localGeneratedAt)) {
					remote = sanitizeCatalogModels(provider, catalog.models);
				}
			}
			const rawPersonalized = await personalize(mergeModels(builtinModels(), remote), context);
			if (context.signal.aborted) return;
			const personalized = sanitizeCatalogModels(provider, rawPersonalized);
			await context.publish({
				persist: { models: personalized, checkedAt: Date.now() },
				update: () => {
					personalModels = personalized;
				},
			});
		},
	};
}
