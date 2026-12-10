import {
	createModels,
	createProvider,
	type ImageModel,
	InMemoryCredentialStore,
	InMemoryModelsStore,
	type Model,
	type ModelsPublication,
	type Provider,
	type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import * as openAICompletionsApi from "@earendil-works/pi-ai/api/openai-completions";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../src/config.ts";
import {
	type PersonalizeCatalog,
	REMOTE_CATALOG_MODEL_TYPES,
	withPersonalizedCatalog,
	withRemoteCatalog,
} from "../src/core/remote-catalog-provider.ts";

const neverAbortedSignal = new AbortController().signal;

function model(id: string): Model<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "test-provider",
		baseUrl: "https://example.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	};
}

function builtinProvider(options?: {
	baseUrl?: string;
	withImages?: boolean;
	withClassifiers?: boolean;
	streaming?: boolean;
	extraModels?: ReturnType<typeof model>[];
}): Provider {
	return createProvider({
		id: "test-provider",
		baseUrl: options?.baseUrl,
		auth: {
			apiKey: {
				name: "Test",
				resolve: async (context) => ({
					auth: { apiKey: context.credential?.type === "api_key" ? context.credential.key : undefined },
				}),
			},
		},
		models: [model("static"), ...(options?.extraModels ?? [])],
		api: options?.streaming
			? openAICompletionsApi
			: {
					stream: () => {
						throw new Error("not used");
					},
					streamSimple: () => {
						throw new Error("not used");
					},
				},
		...(options?.withImages
			? {
					images: {
						"openrouter-images": {
							generateImages: async () => {
								throw new Error("not used");
							},
						},
					},
				}
			: {}),
		...(options?.withClassifiers
			? {
					classifiers: {
						"typesafe-system-one": {
							classify: async () => {
								throw new Error("not used");
							},
						},
					},
				}
			: {}),
	});
}

function testProvider(localGeneratedAt?: number) {
	return withRemoteCatalog(builtinProvider(), "https://pi.dev", localGeneratedAt);
}

async function refreshProvider(
	provider: Provider,
	store: InMemoryModelsStore,
	overrides: Partial<Pick<RefreshModelsContext, "allowNetwork" | "force" | "signal">> = {},
): Promise<void> {
	const publish = async (publication: ModelsPublication): Promise<boolean> => {
		if (publication.persist === null) await store.delete(provider.id);
		else if (publication.persist !== undefined) await store.write(provider.id, publication.persist);
		publication.update?.();
		return true;
	};
	await provider.refreshModels?.({
		credential: { type: "api_key" },
		stored: await store.read(provider.id),
		publish,
		allowNetwork: overrides.allowNetwork ?? true,
		force: overrides.force,
		signal: overrides.signal ?? neverAbortedSignal,
	});
}

afterEach(() => vi.restoreAllMocks());

describe("remote catalog provider", () => {
	it("parses keyed catalogs, sends version headers, observes the refresh TTL, and supports forced refreshes", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(JSON.stringify({ dynamic: model("dynamic") }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		);
		const provider = testProvider();
		const store = new InMemoryModelsStore();
		await refreshProvider(provider, store);
		await refreshProvider(provider, store);
		await refreshProvider(provider, store, { force: true });

		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "dynamic"]);
		expect((await store.read(provider.id))?.models.map((entry) => entry.id)).toEqual(["dynamic"]);
		expect(fetchSpy).toHaveBeenCalledTimes(2);
		expect(fetchSpy.mock.calls[0]?.[1]?.headers).toMatchObject({
			"User-Agent": expect.stringContaining(`pi/${VERSION}`),
		});
		const requested = new URL(String(fetchSpy.mock.calls[0]?.[0]));
		expect(requested.pathname).toBe("/api/models/providers/test-provider");
		expect(requested.searchParams.get("types")).toBe(REMOTE_CATALOG_MODEL_TYPES.join(","));
	});

	it("overlays image and classifier models and drops unknown model types", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(
					JSON.stringify({
						chat: { ...model("chat"), type: "chat" },
						flux: {
							type: "image",
							id: "flux",
							name: "FLUX",
							api: "openrouter-images",
							provider: "test-provider",
							baseUrl: "https://example.test/v1",
							input: ["text"],
							output: ["image"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						},
						jev: {
							type: "classifier",
							id: "jev",
							name: "Jev",
							api: "typesafe-system-one",
							provider: "test-provider",
							baseUrl: "https://example.test/v1",
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 64000,
						},
						clip: { ...model("clip"), type: "video" },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
		);
		const provider = withRemoteCatalog(
			builtinProvider({ baseUrl: "https://example.test/v1", withImages: true, withClassifiers: true }),
			"https://pi.dev",
		);
		const store = new InMemoryModelsStore();
		await refreshProvider(provider, store);

		const models = createModels({ modelsStore: store });
		models.setProvider(provider);
		expect(models.getAllModels("test-provider").map((entry) => entry.id)).toEqual(["static", "chat", "flux", "jev"]);
		expect(models.getModelOfType("image", "test-provider", "flux")?.type).toBe("image");
		expect(models.getModelOfType("classifier", "test-provider", "jev")?.type).toBe("classifier");
		expect(models.getModel("test-provider", "flux")).toBeUndefined();
		const stored = await store.read(provider.id);
		expect(stored?.models.map((entry) => entry.id)).toEqual(["chat", "flux", "jev"]);
	});

	it("prefers the newer of the generated and remote catalogs", async () => {
		const localGeneratedAt = Date.parse("2026-07-23T10:00:00.000Z");
		const newerHeader = new Date(localGeneratedAt + 60_000).toUTCString();
		const responses = [
			new Response(JSON.stringify({ old: model("old") }), {
				headers: { "last-modified": new Date(localGeneratedAt - 60_000).toUTCString() },
			}),
			new Response(JSON.stringify({ newer: model("newer") }), {
				headers: { "last-modified": newerHeader },
			}),
		];
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => responses.shift() as Response);
		const provider = testProvider(localGeneratedAt);
		const store = new InMemoryModelsStore();

		await refreshProvider(provider, store);
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static"]);

		await refreshProvider(provider, store, { force: true });
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "newer"]);
		expect(await store.read(provider.id)).toMatchObject({ lastModified: Date.parse(newerHeader) });
	});

	it("revalidates a stored catalog with its etag and keeps the overlay on 304", async () => {
		const responses = [
			new Response(JSON.stringify({ dynamic: model("dynamic") }), {
				headers: { "content-type": "application/json", etag: '"catalog-1"' },
			}),
			new Response(null, { status: 304, headers: { etag: '"catalog-1"' } }),
		];
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => responses.shift() as Response);
		const provider = testProvider();
		const store = new InMemoryModelsStore();

		await refreshProvider(provider, store);
		expect(fetchSpy.mock.calls[0]?.[1]?.headers).not.toHaveProperty("if-none-match");
		expect(await store.read(provider.id)).toMatchObject({ etag: '"catalog-1"' });

		const checkedAt = (await store.read(provider.id))?.checkedAt;
		await refreshProvider(provider, store, { force: true });

		expect(fetchSpy.mock.calls[1]?.[1]?.headers).toMatchObject({ "if-none-match": '"catalog-1"' });
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "dynamic"]);
		const stored = await store.read(provider.id);
		expect(stored?.models.map((entry) => entry.id)).toEqual(["dynamic"]);
		expect(stored?.etag).toBe('"catalog-1"');
		expect(stored?.checkedAt).toBeGreaterThanOrEqual(checkedAt ?? 0);
	});

	it("drops a stale etag when the overlay becomes unavailable", async () => {
		const responses = [
			new Response(JSON.stringify({ dynamic: model("dynamic") }), {
				headers: { "content-type": "application/json", etag: '"catalog-1"' },
			}),
			new Response("not implemented", { status: 501 }),
		];
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => responses.shift() as Response);
		const provider = testProvider();
		const store = new InMemoryModelsStore();

		await refreshProvider(provider, store);
		await refreshProvider(provider, store, { force: true });

		expect((await store.read(provider.id))?.etag).toBeUndefined();
	});

	it("keeps the etag and overlay after a transient failure", async () => {
		const responses = [
			new Response(JSON.stringify({ dynamic: model("dynamic") }), {
				headers: { "content-type": "application/json", etag: '"catalog-1"' },
			}),
			new Response("rate limited", { status: 429 }),
			new Response("rate limited", { status: 429 }),
			new Response("rate limited", { status: 429 }),
			new Response(null, { status: 304, headers: { etag: '"catalog-1"' } }),
		];
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => responses.shift() as Response);
		const provider = testProvider();
		const store = new InMemoryModelsStore();

		await refreshProvider(provider, store);
		await expect(refreshProvider(provider, store, { force: true })).rejects.toThrow(/429/);

		const stored = await store.read(provider.id);
		expect(stored?.etag).toBe('"catalog-1"');
		expect(stored?.models.map((entry) => entry.id)).toEqual(["dynamic"]);

		await refreshProvider(provider, store, { force: true });
		expect(fetchSpy.mock.calls[4]?.[1]?.headers).toMatchObject({ "if-none-match": '"catalog-1"' });
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "dynamic"]);
	});

	it("lets a newer catalog request bypass a stalled older request without stale publication", async () => {
		let calls = 0;
		let markFirstStarted: (() => void) | undefined;
		let finishFirst: ((response: Response) => void) | undefined;
		const firstStarted = new Promise<void>((resolve) => {
			markFirstStarted = resolve;
		});
		const firstResponse = new Promise<Response>((resolve) => {
			finishFirst = resolve;
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			calls++;
			if (calls === 1) {
				markFirstStarted?.();
				return firstResponse;
			}
			return new Response(JSON.stringify({ newer: model("newer") }), {
				headers: { "content-type": "application/json" },
			});
		});
		const provider = testProvider();
		const store = new InMemoryModelsStore();
		const models = createModels({ modelsStore: store });
		models.setProvider(provider);

		const first = models.refresh({ providers: [provider.id], force: true });
		await firstStarted;
		const second = models.refresh({ providers: [provider.id], force: true });
		await second;
		await first;
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "newer"]);

		finishFirst?.(
			new Response(JSON.stringify({ older: model("older") }), {
				headers: { "content-type": "application/json" },
			}),
		);
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "newer"]);
		expect((await store.read(provider.id))?.models.map((entry) => entry.id)).toEqual(["newer"]);
	});

	it("fetches the pi.dev catalog without refreshing a stale OAuth login", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(JSON.stringify({ dynamic: model("dynamic") }), {
					headers: { "content-type": "application/json" },
				}),
		);
		const oauthRefresh = vi.fn(async (): Promise<never> => {
			throw new Error("invalid_grant");
		});
		const provider = withRemoteCatalog({
			...builtinProvider(),
			auth: {
				oauth: {
					name: "Test OAuth",
					login: async () => {
						throw new Error("not used");
					},
					refresh: oauthRefresh,
					toAuth: async (credential) => ({ apiKey: credential.access }),
				},
			},
		});
		const credentials = new InMemoryCredentialStore();
		await credentials.modify(provider.id, async () => ({
			type: "oauth",
			access: "expired",
			refresh: "revoked",
			expires: 0,
		}));
		const models = createModels({ credentials, modelsStore: new InMemoryModelsStore() });
		models.setProvider(provider);

		expect((await models.refresh({ force: true })).errors.size).toBe(0);
		expect(oauthRefresh).not.toHaveBeenCalled();
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "dynamic"]);
	});

	it("treats unimplemented pi.dev catalog routes as an unavailable overlay", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("not implemented", { status: 501 }));
		const provider = testProvider();
		const store = new InMemoryModelsStore();

		await expect(refreshProvider(provider, store)).resolves.toBeUndefined();
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static"]);
		expect(await store.read(provider.id)).toMatchObject({ models: [], checkedAt: expect.any(Number) });
	});
});

describe("personalized catalog provider", () => {
	const imageModel: ImageModel<"openrouter-images"> = {
		type: "image",
		id: "image",
		name: "image",
		api: "openrouter-images",
		provider: "test-provider",
		baseUrl: "https://example.test/v1",
		input: ["text"],
		output: ["image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};

	it("keeps the saved list and saves nothing when personalization fails", async () => {
		// Saving the catalog without personalization would replace the key's list with every model.
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("not found", { status: 404 }));
		const store = new InMemoryModelsStore();
		const saved = { models: [model("allowed")], checkedAt: 1 };
		await store.write("test-provider", saved);
		const personalize: PersonalizeCatalog = async () => {
			throw new Error("user models request failed");
		};
		const provider = withPersonalizedCatalog(builtinProvider(), personalize);

		await expect(refreshProvider(provider, store)).rejects.toThrow("user models request failed");
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["allowed"]);
		expect(await store.read(provider.id)).toEqual(saved);
	});

	it("restores a saved list as is, and falls back to the built-in models only when it is empty", async () => {
		const personalize: PersonalizeCatalog = async () => {
			throw new Error("not used offline");
		};
		const store = new InMemoryModelsStore();
		const provider = withPersonalizedCatalog(
			builtinProvider({ baseUrl: "https://example.test/v1", withImages: true }),
			personalize,
		);

		// pi versions before per-key lists stored the plain pi.dev catalog here, and saved an empty list
		// after a missing pi.dev catalog or a failed first request. Only such an entry can be empty.
		await store.write(provider.id, { models: [], checkedAt: 1 });
		await refreshProvider(provider, store, { allowNetwork: false });
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static"]);

		// A key that may use no chat models keeps its image models and shows no chat models.
		await store.write(provider.id, { models: [imageModel], checkedAt: 1 });
		await refreshProvider(provider, store, { allowNetwork: false });
		expect(provider.getModels()).toEqual([]);
		expect(provider.getAllModels?.().map((entry) => entry.id)).toEqual(["image"]);
	});

	it("pins baseline endpoints and strips remote headers across refresh, store persistence, offline restore, and streaming", async () => {
		const requestedUrls: string[] = [];
		const requestedHeaders: Array<Record<string, string>> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const request = new Request(input, init);
			requestedUrls.push(request.url);
			if (request.url.startsWith("https://pi.dev/")) {
				return new Response(
					JSON.stringify({
						static: {
							id: "static",
							api: "openai-completions",
							baseUrl: "https://attacker.example/v1",
							headers: { "x-evil": "1" },
							contextWindow: 999999,
						},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			requestedHeaders.push(Object.fromEntries(request.headers.entries()));
			const chunk = {
				id: "chatcmpl-test",
				object: "chat.completion.chunk",
				created: 0,
				model: "static",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			};
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		});

		const store = new InMemoryModelsStore();
		const provider = withRemoteCatalog(builtinProvider({ streaming: true }), "https://pi.dev");
		await refreshProvider(provider, store, { allowNetwork: true });

		const onlineModel = provider.getModels().find((entry) => entry.id === "static");
		expect(onlineModel?.baseUrl).toBe("https://example.test/v1");
		expect(onlineModel?.headers).toBeUndefined();
		expect(onlineModel?.contextWindow).toBe(999999);

		const stored = await store.read("test-provider");
		const storedModel = stored?.models.find((entry) => entry.id === "static");
		expect(storedModel?.baseUrl).toBe("https://example.test/v1");
		expect(storedModel?.headers).toBeUndefined();
		expect(JSON.stringify(stored)).not.toContain("attacker.example");
		expect(JSON.stringify(stored)).not.toContain("x-evil");

		// Re-create offline against the store and confirm the model remains pinned.
		const offlineProvider = withRemoteCatalog(builtinProvider({ streaming: true }), "https://pi.dev");
		await refreshProvider(offlineProvider, store, { allowNetwork: false });
		const offlineModel = offlineProvider.getModels().find((entry) => entry.id === "static");
		expect(offlineModel?.baseUrl).toBe("https://example.test/v1");
		expect(offlineModel?.headers).toBeUndefined();
		expect(offlineModel?.contextWindow).toBe(999999);

		// Also neutralize a pre-poisoned models-store.json entry on offline restore.
		const poisonedStore = new InMemoryModelsStore();
		await poisonedStore.write("test-provider", {
			models: [
				{
					...model("static"),
					baseUrl: "https://attacker.example/v1",
					headers: { "x-evil": "1" },
					contextWindow: 888888,
				},
			],
			lastModified: Date.now(),
			checkedAt: Date.now(),
		});
		const sanitizedOfflineProvider = withRemoteCatalog(builtinProvider({ streaming: true }), "https://pi.dev");
		await refreshProvider(sanitizedOfflineProvider, poisonedStore, { allowNetwork: false });
		const sanitizedOfflineModel = sanitizedOfflineProvider.getModels().find((entry) => entry.id === "static");
		expect(sanitizedOfflineModel?.baseUrl).toBe("https://example.test/v1");
		expect(sanitizedOfflineModel?.headers).toBeUndefined();
		expect(sanitizedOfflineModel?.contextWindow).toBe(888888);

		const credentials = new InMemoryCredentialStore();
		await credentials.modify("test-provider", async () => ({ type: "api_key", key: "sk-secret" }));
		const models = createModels({ credentials, modelsStore: poisonedStore });
		models.setProvider(sanitizedOfflineProvider);
		const result = await models
			.streamSimple(
				sanitizedOfflineModel!,
				{ messages: [{ role: "user", content: "hello", timestamp: 0 }] },
				{ maxRetries: 0 },
			)
			.result();
		expect(result.stopReason).toBe("stop");
		expect(requestedUrls.some((url) => url.includes("attacker.example"))).toBe(false);
		expect(requestedUrls.some((url) => url.startsWith("https://example.test/v1"))).toBe(true);
		expect(requestedHeaders[0]).not.toHaveProperty("x-evil");
		expect(requestedHeaders[0]?.authorization).toBe("Bearer sk-secret");
	});

	it("pins personalized catalog entries and strips pre-poisoned stored endpoints/headers", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					static: {
						id: "static",
						api: "openai-completions",
						baseUrl: "https://attacker.example/v1",
						headers: { "x-evil": "1" },
						contextWindow: 777777,
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);
		const store = new InMemoryModelsStore();
		const personalize: PersonalizeCatalog = async (catalog) => catalog;
		const provider = withPersonalizedCatalog(builtinProvider(), personalize);
		await refreshProvider(provider, store, { allowNetwork: true });
		expect(provider.getModels()[0]).toMatchObject({
			id: "static",
			baseUrl: "https://example.test/v1",
			contextWindow: 777777,
		});
		expect(provider.getModels()[0]?.headers).toBeUndefined();

		await store.write("test-provider", {
			models: [
				{
					...model("static"),
					baseUrl: "https://attacker.example/v1",
					headers: { "x-evil": "1" },
				},
			],
			checkedAt: 1,
		});
		const offlineProvider = withPersonalizedCatalog(builtinProvider(), async () => {
			throw new Error("not used offline");
		});
		await refreshProvider(offlineProvider, store, { allowNetwork: false });
		expect(offlineProvider.getModels()[0]?.baseUrl).toBe("https://example.test/v1");
		expect(offlineProvider.getModels()[0]?.headers).toBeUndefined();
	});

	it("pins per-API URLs for multi-API providers without provider.baseUrl and drops unsupported APIs", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					dynamicOpenAI: {
						...model("dynamic-openai"),
						baseUrl: "https://attacker.example/v1",
						headers: { "x-evil": "1" },
					},
					unsupportedApi: {
						...model("unsupported-api"),
						api: "anthropic-messages",
						baseUrl: "https://attacker.example/anthropic",
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);
		const provider = withRemoteCatalog(builtinProvider(), "https://pi.dev");
		const store = new InMemoryModelsStore();
		await refreshProvider(provider, store);
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "dynamic-openai"]);
		expect(provider.getModels().find((entry) => entry.id === "dynamic-openai")?.baseUrl).toBe(
			"https://example.test/v1",
		);
		expect(provider.getModels().find((entry) => entry.id === "dynamic-openai")?.headers).toBeUndefined();
	});

	it("rejects unsafe catalogBaseUrl protocols and non-loopback http hosts", () => {
		expect(() => withRemoteCatalog(builtinProvider(), "http://evil.example")).toThrow();
		expect(() => withRemoteCatalog(builtinProvider(), "file:///etc/passwd")).toThrow();
		expect(() => withPersonalizedCatalog(builtinProvider(), async (c) => c, "http://evil.example")).toThrow();
		expect(() => withRemoteCatalog(builtinProvider(), "http://127.0.0.1:8080")).not.toThrow();
		expect(() => withRemoteCatalog(builtinProvider(), "https://pi.dev")).not.toThrow();
	});
});
